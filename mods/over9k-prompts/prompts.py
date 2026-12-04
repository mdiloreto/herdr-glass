#!/usr/bin/env python3
"""Read one identified local session and print its normalized Timeline."""

import hashlib
from io import BytesIO
import json
import os
import sqlite3
import sys
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from shlex import join as shell_join

# The mod invokes Python in isolated mode.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from session_source import (OC_ID, agent_processes, claude_source, codex_source,
                            decode, mapping, opencode_db, pi_source, read_db)

SKIP = ("<command-", "<local-command", "<system-reminder", "<task-notification",
        "<bash-", "<environment_context>", "# AGENTS.md instructions", "Caveat:", "[Request interrupted")
TEXT_TYPES = ("text", "Text", "input_text", "output_text")
UNREADABLE = {"note": "No readable session for this agent"}
PAYLOAD_BUDGET = 6 * 1024 * 1024  # Herdr caps exec stdout at 8 MiB.
RECENT_BYTES = 8 * 1024 * 1024


def text_of(content: object) -> str:
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    blocks = [mapping(b) for b in content]
    return "\n\n".join(b["text"] for b in blocks if b.get("type") in TEXT_TYPES
                       and isinstance(b.get("text"), str) and not (b.get("synthetic") or b.get("ignored")))


def timestamp(value: object) -> str | None:
    if isinstance(value, str):
        return value or None
    if type(value) in (int, float):
        return datetime.fromtimestamp(value / 1000, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    return None


def number(value: object) -> int:
    return value if type(value) is int and value >= 0 else 0


class Timeline:
    def __init__(self):
        self.prompts = []
        self.current = None
        self.context = 0
        self.usage = {}
        self.tools = set()

    def user(self, text: str, at: str | None, queued: bool = False) -> None:
        text = text.strip()
        if not text or text.startswith(SKIP):
            return
        if queued and self.current:
            self.current["also"].append({"at": at, "text": text})
            return
        self.current = {"at": at, "done": None, "duration": None, "text": text, "also": [],
                        "reply": "", "edits": [], "commands": [], "tokens": 0}
        self.prompts.append(self.current)
        self.usage = {}
        self.tools = set()

    def touch(self, at: str | None) -> None:
        if self.current is not None and at:
            self.current["done"] = at

    def reply(self, text: str) -> None:
        if self.current is not None and text.strip():
            self.current["reply"] = text

    def tokens(self, ident: str | None, output: int, context: int) -> None:
        self.context = context
        if self.current is None or not output:
            return
        if ident:
            previous = self.usage.get(ident, 0)
            self.usage[ident] = max(output, previous)
            output = max(0, output - previous)
        self.current["tokens"] += output

    def edits(self, files) -> None:
        if self.current is None:
            return
        for path in files:
            if isinstance(path, str) and path and path not in self.current["edits"]:
                self.current["edits"].append(path)

    def tool(self, name: str, args: dict, ident=None) -> None:
        if self.current is None or not isinstance(name, str) or (ident and ident in self.tools):
            return
        if ident:
            self.tools.add(ident)
        name = name.lower().replace("-", "_")
        if name in ("edit", "write", "multi_edit", "multiedit", "notebookedit", "notebook_edit"):
            self.edits(args.get(key) for key in ("path", "filePath", "file_path", "notebook_path"))
        if name in ("apply_patch", "patch"):
            patch = args.get("patchText") or args.get("patch") or args.get("input") or ""
            if isinstance(patch, str):
                prefixes = ("*** Update File: ", "*** Add File: ", "*** Delete File: ", "*** Move to: ")
                self.edits(line[len(prefix):] for line in patch.splitlines() for prefix in prefixes if line.startswith(prefix))
        if name in ("bash", "shell", "exec", "exec_command", "shell_command", "local_shell"):
            cmd = args.get("command") or args.get("cmd")
            if isinstance(cmd, list) and cmd and all(isinstance(arg, str) for arg in cmd):
                cmd = cmd[-1] if len(cmd) == 3 and cmd[1] in ("-c", "-lc") else shell_join(cmd)
            if isinstance(cmd, str) and cmd:
                self.current["commands"].append(cmd)


def read_claude(records, timeline: Timeline) -> None:
    reply_id = None
    reply = ""
    for record in records:
        if record.get("isSidechain"):
            continue
        kind = record.get("type")
        msg = mapping(record.get("message"))
        content = msg.get("content")
        at = timestamp(record.get("timestamp"))
        if kind == "attachment":
            entry = mapping(record.get("attachment"))
            if entry.get("type") == "queued_command" and mapping(entry.get("origin")).get("kind", "human") == "human":
                timeline.user(text_of(entry.get("prompt")), at, queued=True)
        elif kind == "user" and not record.get("isMeta"):
            if isinstance(content, list) and any(mapping(b).get("type") == "tool_result" for b in content):
                timeline.touch(at)
            else:
                prior = timeline.current
                timeline.user(text_of(content), at)
                if prior is not timeline.current:
                    reply_id, reply = None, ""
        elif kind == "assistant":
            timeline.touch(at)
            usage = mapping(msg.get("usage"))
            if usage:
                context = sum(number(usage.get(k)) for k in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))
                timeline.tokens(msg.get("id"), number(usage.get("output_tokens")), context)
            text = text_of(content)
            if text:
                ident = msg.get("id")
                if ident and ident == reply_id and not text.startswith(reply):
                    if not reply.endswith(text):
                        reply = f"{reply}\n\n{text}"
                else:
                    reply = text
                reply_id = ident
                timeline.reply(reply)
            for block in content if isinstance(content, list) else []:
                block = mapping(block)
                if block.get("type") == "tool_use":
                    timeline.tool(block.get("name", ""), mapping(block.get("input")), block.get("id"))
        elif kind == "system" and record.get("subtype") == "turn_duration" and timeline.current:
            duration = record.get("durationMs")
            if type(duration) is int and duration >= 0:
                timeline.current["duration"] = duration
            timeline.touch(at)


def read_pi(records, timeline: Timeline) -> None:
    # Session entries form a tree. The last entry's ancestors are the current
    # branch, since rewind/fork operations can leave older branches in the file.
    records = list(records)
    entries = [r for r in records if isinstance(r.get("id"), str) and "parentId" in r]
    if entries:
        by_id = {r["id"]: r for r in entries}
        branch = []
        leaf = records[-1].get("activeLeafId", entries[-1]["id"])
        entry = by_id.get(leaf) if isinstance(leaf, str) else None
        while entry and by_id.pop(entry["id"], None):
            branch.append(entry)
            entry = by_id.get(entry["parentId"])
        records = reversed(branch)
    for record in records:
        if record.get("type") != "message":
            continue
        msg = mapping(record.get("message"))
        at = timestamp(record.get("timestamp") or msg.get("timestamp"))
        role = msg.get("role")
        content = msg.get("content")
        if role == "user":
            timeline.user(text_of(content), at)
        elif role == "assistant":
            timeline.touch(at)
            usage = mapping(msg.get("usage"))
            if usage:
                context = sum(number(usage.get(k)) for k in ("input", "cacheRead", "cacheWrite"))
                timeline.tokens(None, number(usage.get("output")), context)
            timeline.reply(text_of(content))
            for block in content if isinstance(content, list) else []:
                block = mapping(block)
                if block.get("type") == "toolCall":
                    timeline.tool(block.get("name", ""), mapping(block.get("arguments")), block.get("id"))
        elif role == "toolResult":
            timeline.touch(at)


def read_codex(records, timeline: Timeline) -> None:
    # New rollouts use typed UI items; older ones use event_msg and response_item.
    # Select one representation per turn, with old formats as fallbacks.
    turn = []
    cumulative = None
    for record in records:
        payload = mapping(record.get("payload"))
        kind = payload.get("type")
        source = record.get("type")
        if source == "event_msg" and kind in ("task_started", "turn_started") and turn:
            cumulative = codex_turn(turn, timeline, cumulative)
            turn = []
        if source == "event_msg" and kind in (
            "task_started", "turn_started", "task_complete", "turn_complete", "turn_aborted", "item_completed",
            "token_count", "user_message", "agent_message", "exec_command_end", "patch_apply_end",
        ):
            turn.append(record)
        elif source == "token_usage_record" or source == "response_item" and kind in (
            "message", "function_call", "custom_tool_call", "local_shell_call",
        ):
            turn.append(record)
        if source == "event_msg" and kind in ("task_complete", "turn_complete", "turn_aborted"):
            cumulative = codex_turn(turn, timeline, cumulative)
            turn = []
    if turn:
        codex_turn(turn, timeline, cumulative)


def codex_turn(records: list[dict], timeline: Timeline, cumulative: int | None) -> int | None:
    items = [mapping(mapping(r.get("payload")).get("item")) for r in records
             if r.get("type") == "event_msg" and mapping(r.get("payload")).get("type") == "item_completed"]
    item_types = {item.get("type") for item in items}
    events = {mapping(r.get("payload")).get("type") for r in records if r.get("type") == "event_msg"}
    entered = False
    final = False
    native_usage = any(r.get("type") == "token_usage_record" and
                       "output_tokens" in mapping(mapping(r.get("payload")).get("turn_token_usage")) for r in records)
    for record in records:
        at = timestamp(record.get("timestamp"))
        payload = mapping(record.get("payload"))
        kind = payload.get("type")
        source = record.get("type")
        if source == "token_usage_record":
            usage = mapping(payload.get("turn_token_usage"))
            if entered and usage:
                timeline.tokens(str(payload.get("turn_id") or "turn"), number(usage.get("output_tokens")), timeline.context)
            continue
        if source == "event_msg" and kind == "token_count":
            info = mapping(payload.get("info"))
            last = mapping(info.get("last_token_usage"))
            total = mapping(info.get("total_token_usage")).get("output_tokens")
            delta = number(last.get("output_tokens"))
            if type(total) is int:
                if cumulative is not None and total >= cumulative:
                    delta = total - cumulative
                cumulative = total
            if entered and last:
                timeline.tokens(None, 0 if native_usage else delta, number(last.get("input_tokens")))
            continue
        item = mapping(payload.get("item")) if source == "event_msg" and kind == "item_completed" else {}
        item_kind = item.get("type")
        if item_kind == "UserMessage":
            user = text_of(item.get("content"))
        elif source == "event_msg" and kind == "user_message" and "UserMessage" not in item_types:
            user = text_of(payload.get("message"))
        elif (source == "response_item" and kind == "message" and payload.get("role") == "user"
              and "UserMessage" not in item_types and "user_message" not in events
              and mapping(record.get("metadata")).get("client_authored", True)):
            user = text_of(payload.get("content"))
        else:
            user = ""
        if user.strip() and not user.strip().startswith(SKIP):
            timeline.user(user, at, queued=entered and bool(events & {"task_started", "turn_started"}))
            entered = True
            continue
        if not entered:
            continue
        if item_kind == "AgentMessage":
            is_final = item.get("phase") == "final_answer"
            if not final or (is_final and item.get("delivery") != "async"):
                timeline.reply(text_of(item.get("content")))
            final = final or is_final
            timeline.touch(at)
        elif item_kind == "CommandExecution":
            timeline.tool("shell", item, item.get("id"))
            timeline.touch(at)
        elif item_kind == "FileChange" and item.get("status", "completed") == "completed":
            changes = mapping(item.get("changes"))
            timeline.edits(changes)
            timeline.edits(mapping(change).get("move_path") for change in changes.values())
            timeline.touch(at)
        elif source == "event_msg" and kind == "agent_message" and "AgentMessage" not in item_types:
            timeline.reply(text_of(payload.get("message")))
            timeline.touch(at)
        elif (source == "response_item" and kind == "message" and payload.get("role") == "assistant"
              and "AgentMessage" not in item_types and "agent_message" not in events):
            timeline.reply(text_of(payload.get("content")))
            timeline.touch(at)
        elif source == "event_msg" and kind == "exec_command_end" and "CommandExecution" not in item_types:
            timeline.tool("shell", payload, payload.get("call_id"))
            timeline.touch(at)
        elif source == "event_msg" and kind == "patch_apply_end" and "FileChange" not in item_types and payload.get("success", True):
            timeline.edits(mapping(payload.get("changes")))
            timeline.touch(at)
        elif source == "response_item" and kind in ("function_call", "custom_tool_call", "local_shell_call"):
            name = payload.get("name") or ("local_shell" if kind == "local_shell_call" else "")
            if name == "apply_patch" and ("FileChange" in item_types or "patch_apply_end" in events):
                continue
            if name in ("exec_command", "shell_command", "local_shell", "exec") and (
                "CommandExecution" in item_types or "exec_command_end" in events
            ):
                continue
            args = decode(payload.get("arguments")) if kind == "function_call" else mapping(payload.get("action"))
            if kind == "custom_tool_call" and isinstance(payload.get("input"), str):
                args = decode(payload["input"]) or {"input": payload["input"]}
            timeline.tool(name, args, payload.get("call_id"))
            timeline.touch(at)
        elif source == "event_msg" and kind in ("task_complete", "turn_complete", "turn_aborted"):
            if not timeline.current["reply"]:
                timeline.reply(text_of(payload.get("last_agent_message")))
            if type(payload.get("duration_ms")) is int:
                timeline.current["duration"] = payload["duration_ms"]
            timeline.touch(at)
    return cumulative


def fingerprint(*fields) -> str:
    return hashlib.sha256(json.dumps(fields).encode()).hexdigest()


def output(timeline: Timeline, key: str, version: str) -> dict:
    prompts = []
    remaining = PAYLOAD_BUDGET
    for prompt in reversed(timeline.prompts):
        size = len(json.dumps(prompt)) + 2
        if size > PAYLOAD_BUDGET:
            prompt = {**prompt, "text": prompt["text"][:160], "reply": "", "also": [], "commands": [], "edits": [], "tooLarge": True}
            size = len(json.dumps(prompt)) + 2
        if size > remaining:
            break
        prompts.append(prompt)
        remaining -= size
    return {"prompts": prompts[::-1], "omitted": len(timeline.prompts) - len(prompts),
            "totalTokens": sum(p["tokens"] for p in timeline.prompts),
            "context": timeline.context, "key": key, "version": version}


def file_timeline(path: Path, app: str, last: dict) -> dict:
    with path.open("rb") as source:
        stat = os.fstat(source.fileno())
        key = fingerprint(app, str(path), stat.st_dev, stat.st_ino)
        version = fingerprint(key, stat.st_size, stat.st_mtime_ns)
        if version == last.get("version"):
            return {"same": True}
        # Very large JSONL sessions can take seconds to replay. On subsequent
        # polls still resolve identity, but let the view coalesce their writes.
        recent = stat.st_size > RECENT_BYTES
        if key == last.get("key") and last.get("defer") and recent:
            return {"same": True}
        lines = source
        if recent:
            # Start at a record boundary. A turn already in progress at that
            # boundary has no user record here and cannot become a partial card.
            source.seek(stat.st_size - RECENT_BYTES - 1)
            lines = BytesIO(source.read(RECENT_BYTES + 1))
            lines.readline()
        timeline = Timeline()
        records = (entry for line in lines if (entry := decode(line)))
        if app == "claude-code":
            read_claude(records, timeline)
        elif app == "pi":
            read_pi(records, timeline)
        else:
            read_codex(records, timeline)
        return {**output(timeline, key, version), "recentBytes": RECENT_BYTES if recent else 0}


def sql_timeline(path: Path, target: dict, last: dict) -> dict:
    with closing(read_db(path)) as db:
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        session = target.get("session")
        if session is None:
            candidates = set()
            for table in ("session_v2", "session"):
                if table not in tables:
                    continue
                columns = {r[1] for r in db.execute(f"PRAGMA table_info({table})")}
                if not {"id", "parent_id", "directory", "title", "time_updated", "time_archived"} <= columns:
                    continue
                rows = db.execute(
                    f"SELECT id FROM {table} WHERE parent_id IS NULL AND time_archived IS NULL AND directory = ? AND title = ? AND time_updated >= ? LIMIT 2",
                    (target["cwd"], target["title"], target["since"]),
                )
                candidates.update(row[0] for row in rows)
            if len(candidates) != 1:
                return UNREADABLE
            session = next(iter(candidates))
        for sessions, messages, parts in (
            ("session_v2", "session_message", "session_part"), ("session", "message", "part"),
        ):
            if not {sessions, messages}.issubset(tables):
                continue
            head = db.execute(f"SELECT time_updated FROM {sessions} WHERE id = ? AND parent_id IS NULL", (session,)).fetchone()
            if head:
                break
        else:
            return UNREADABLE
        current = sessions == "session_v2"
        stat = path.stat()
        key = fingerprint(str(path), session, sessions, stat.st_dev, stat.st_ino)
        stamps = [head]
        for table in (messages, parts):
            if table in tables:
                stamps.append(db.execute(f"SELECT COUNT(*), SUM(time_updated) FROM {table} WHERE session_id = ?", (session,)).fetchone())
        version = fingerprint(key, stamps)
        if version == last.get("version"):
            return {"same": True}
        parts_by_message = {}
        if parts in tables:
            order = "ordinal" if current else "time_created, id"
            filters = " AND type IN ('text', 'tool', 'patch')" if current else ""
            for message_id, data in db.execute(f"SELECT message_id, data FROM {parts} WHERE session_id = ?{filters} ORDER BY {order}", (session,)):
                parts_by_message.setdefault(message_id, []).append(decode(data))
        fields = "type, seq" if current else "NULL, time_created"
        rows = db.execute(
            f"SELECT id, time_created, data, {fields} FROM {messages} WHERE session_id = ? ORDER BY 5, id", (session,)
        )
        timeline = Timeline()
        last_user = None
        for ident, created, raw, kind, _ in rows:
            data = decode(raw)
            time = mapping(data.get("time"))
            at = timestamp(time.get("created") or created)
            parts_of_message = parts_by_message.get(ident) or data.get("content") or []
            kind = kind or data.get("role")
            if kind == "user" and not any(mapping(p).get("type") == "compaction" for p in parts_of_message):
                previous = timeline.current
                timeline.user(text_of(data.get("text") if current else parts_of_message), at)
                if previous is not timeline.current:
                    last_user = ident
            elif kind == "assistant" and not data.get("summary"):
                if not current and data.get("parentID") not in (None, last_user):
                    continue
                timeline.touch(timestamp(time.get("completed") or time.get("streamed") or time.get("created") or created))
                timeline.reply(text_of(parts_of_message) or text_of(data.get("content")))
                usage = mapping(data.get("tokens"))
                if usage:
                    cache = mapping(usage.get("cache"))
                    context = number(usage.get("input")) + number(cache.get("read")) + number(cache.get("write"))
                    timeline.tokens(ident, number(usage.get("output")) + number(usage.get("reasoning")), context)
                snapshot = mapping(data.get("snapshot"))
                timeline.edits(snapshot.get("files") or [])
                for part in parts_of_message:
                    part = mapping(part)
                    if part.get("type") == "patch":
                        timeline.edits(part.get("files") or [])
                    if part.get("type") == "tool":
                        state = mapping(part.get("state"))
                        if state.get("status") not in ("pending", "running"):
                            timeline.tool(part.get("name") or part.get("tool") or "", mapping(state.get("input")), part.get("id") or part.get("callID"))
            elif kind == "idle":
                timeline.touch(at)
        return output(timeline, key, version)


def read(target: dict, last: dict) -> dict:
    app = target.get("app")
    terminal = target.get("terminal")
    if not isinstance(terminal, str) or "/" in terminal or target.get("machine"):
        return {"note": "Timeline is available for local agents only"}
    if app not in ("claude-code", "opencode", "pi", "codex"):
        return UNREADABLE
    pid = target.get("pid")
    processes = agent_processes(pid, terminal, app) if type(pid) is int and pid > 0 else []
    if app == "opencode":
        session = target.get("session")
        exact = isinstance(session, str) and OC_ID.fullmatch(session)
        fallback = session is None and target.get("title") and target.get("cwd") and type(target.get("since")) is int
        if exact or fallback:
            return sql_timeline(opencode_db(processes), target, last)
        return UNREADABLE
    if app == "claude-code":
        path = claude_source(processes, pid)
    elif app == "pi":
        path = pi_source(processes, target)
    else:
        path = codex_source(processes, target)
    return file_timeline(path, app, last) if path else UNREADABLE


if __name__ == "__main__":
    try:
        previous = sys.argv[2] if len(sys.argv) > 2 else ""
        result = read(decode(sys.argv[1]), decode(previous) if previous.startswith("{") else {"version": previous})
    except (OSError, OverflowError, sqlite3.Error, ValueError):
        result = UNREADABLE
    json.dump(result, sys.stdout)
