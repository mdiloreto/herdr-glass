"""Find the local store for the selected terminal, without writing agent state."""

import json
import os
import re
import sqlite3
import subprocess
import time
from collections import defaultdict
from contextlib import closing, nullcontext
from pathlib import Path

SESSION_ID = re.compile(r"[A-Za-z0-9-]+\Z")
OC_ID = re.compile(r"ses_[a-zA-Z0-9]+\Z")
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\Z")
PROCESS_ENV = {
    "HC_TERMINAL_ID", "CLAUDE_CONFIG_DIR", "XDG_DATA_HOME", "XDG_STATE_HOME", "OPENCODE_DB",
    "CODEX_HOME", "CODEX_SQLITE_HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE",
    "HOME", "OMP_XDG",
}


def mapping(value: object) -> dict:
    return value if isinstance(value, dict) else {}


def decode(value: str | bytes | None) -> dict:
    try:
        return mapping(json.loads(value)) if value else {}
    except (ValueError, UnicodeError):
        return {}


def command(*args: str) -> bytes:
    try:
        return subprocess.run(args, capture_output=True, timeout=2, check=False).stdout
    except (OSError, subprocess.TimeoutExpired):
        return b""


def process_env(pid: int) -> dict[str, str]:
    try:
        fields = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
    except OSError:
        if Path("/proc").is_dir():
            return {}
        # macOS exposes the same fields in the printable ps environment.
        output = command("ps", "-wwE", "-p", str(pid), "-o", "command=").decode(errors="replace")
        keys = "|".join(PROCESS_ENV)
        return dict(re.findall(rf"(?:^|\s)({keys})=(\S+)", output))
    env = {}
    for field in fields:
        key, sep, value = os.fsdecode(field).partition("=")
        if sep and key in PROCESS_ENV:
            env[key] = value
    return env


def agent_processes(pid: int, terminal: str, app: str) -> list[tuple[int, dict]]:
    names = {
        "claude-code": {"claude", "claude-code"},
        "opencode": {"opencode"},
        "pi": {"omp", "pi", "pi-coding-agent"},
        "codex": {"codex", "codex-app-server"},
    }[app]
    children = defaultdict(list)
    processes = {}
    for line in command("ps", "-axo", "pid=,ppid=,comm=").decode(errors="replace").splitlines():
        fields = line.split(maxsplit=2)
        if len(fields) != 3 or not all(n.isdecimal() for n in fields[:2]):
            continue
        owner, parent = map(int, fields[:2])
        processes[owner] = Path(fields[2]).name
        children[parent].append(owner)

    found = []
    pending = [pid]
    for owner in pending:
        pending.extend(children[owner])
        name = processes.get(owner, "")
        # Interpreted launchers can have a node/bun process name; inspect only
        # argv[0:2] for an executable or JS entry point, never a shell script body.
        if name in {"bun", "node", "nodejs", "exe"} or owner == pid:
            argv = process_argv(owner)
            if argv and Path(argv[0]).name in names:
                name = Path(argv[0]).name
            elif name in {"bun", "node", "nodejs"} and len(argv) > 1:
                name = Path(argv[1]).stem
        if name not in names:
            continue
        env = process_env(owner)
        term = env.get("HC_TERMINAL_ID")
        if term == terminal or (owner == pid and not term):
            found.append((owner, env))
    return found


def process_argv(pid: int) -> list[str]:
    try:
        return [os.fsdecode(arg) for arg in Path(f"/proc/{pid}/cmdline").read_bytes().rstrip(b"\0").split(b"\0")]
    except OSError:
        return []


def process_option(pid: int, name: str) -> str | None:
    argv = process_argv(pid)
    for i, arg in enumerate(argv[1:], 1):
        if arg == "--":
            break
        if arg.startswith(name + "="):
            return arg.split("=", 1)[1]
        if arg == name and i + 1 < len(argv):
            return argv[i + 1]
    return None


def process_cwd(pid: int, fallback: str) -> str:
    try:
        return os.readlink(f"/proc/{pid}/cwd")
    except OSError:
        return fallback


def process_started(pid: int) -> float | None:
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        ticks = int(fields[19])
        return time.time() - time.clock_gettime(time.CLOCK_BOOTTIME) + ticks / os.sysconf("SC_CLK_TCK")
    except (AttributeError, OSError, IndexError, ValueError):
        elapsed = command("ps", "-o", "etimes=", "-p", str(pid)).strip()
        return time.time() - int(elapsed) - 1 if elapsed.isdigit() else None


def home_of(env: dict) -> Path:
    return Path(env.get("HOME") or Path.home())


def unique(items):
    distinct = list(dict.fromkeys(items))
    return distinct[0] if len(distinct) == 1 else None


def json_header(path: Path, *, allow_title: bool = False) -> dict:
    try:
        with path.open("rb") as file:
            header = decode(file.readline())
            # OMP can reserve a fixed-width title slot before its session header.
            return decode(file.readline()) if allow_title and header.get("type") == "title" else header
    except OSError:
        return {}


def claude_source(processes: list[tuple[int, dict]], foreground: int | None = None) -> Path | None:
    candidates = []
    for pid, env in processes:
        root = Path(env.get("CLAUDE_CONFIG_DIR") or os.environ.get("CLAUDE_CONFIG_DIR") or home_of(env) / ".claude")
        if not root.is_absolute():
            root = Path(process_cwd(pid, "")) / root
        try:
            data = decode((root / "sessions" / f"{pid}.json").read_bytes())
        except OSError:
            continue
        session = data.get("sessionId")
        if not isinstance(session, str) or not SESSION_ID.fullmatch(session) or data.get("pid", pid) != pid or data.get("kind") == "bg":
            continue
        cwd = data.get("cwd")
        exact = root / "projects" / re.sub(r"[^A-Za-z0-9]", "-", cwd) / f"{session}.jsonl" if isinstance(cwd, str) else None
        path = exact if exact and exact.is_file() else unique((root / "projects").glob(f"*/{session}.jsonl"))
        if pid == foreground:
            return path
        candidates.append(path)
    return unique(candidates)


def writable_files(pid: int) -> set[Path]:
    proc = Path(f"/proc/{pid}")
    if Path("/proc").is_dir():
        files = set()
        for fd in (proc / "fd").glob("*"):
            try:
                path = Path(os.readlink(fd))
                if not path.is_absolute() or not (path.suffix == ".jsonl" or path.parent.name == "thread-writer-locks"):
                    continue
                flags = re.search(r"^flags:\s+([0-7]+)$", (proc / "fdinfo" / fd.name).read_text(), re.M)
                if flags and int(flags[1], 8) & os.O_ACCMODE:
                    files.add(path)
            except OSError:
                continue
        return files
    files = set()
    access = b""
    for line in command("lsof", "-nP", "-p", str(pid), "-Fan").splitlines():
        if line.startswith(b"a"):
            access = line[1:]
        elif line.startswith(b"n") and access in (b"w", b"u"):
            name = re.sub(rb"\\(\\|x[0-9a-fA-F]{2})",
                          lambda m: b"\\" if m[1] == b"\\" else bytes([int(m[1][1:], 16)]), line[1:])
            files.add(Path(os.fsdecode(name)))
    return files


def omp_breadcrumb(state_dirs: list[Path], pid: int, cwd: str, started: float | None) -> tuple[bool, Path | None]:
    try:
        tty = os.readlink(f"/proc/{pid}/fd/0")
    except OSError:
        return False, None
    if not tty.startswith("/dev/") or started is None:
        return False, None
    name = tty.removeprefix("/dev/").replace("/", "-")
    paths = []
    for directory in state_dirs:
        file = directory / "terminal-sessions" / name
        try:
            if file.stat().st_mtime < started:
                continue
            recorded_cwd, session, *metadata = file.read_text().splitlines()
        except (OSError, ValueError):
            continue
        path = Path(recorded_cwd) / session
        if recorded_cwd != cwd or path.suffix != ".jsonl":
            continue
        if json_header(path, allow_title=True).get("type") == "session":
            paths.append(path)
        elif any(entry.strip() == "fresh" for entry in metadata):
            paths.append(None)
    return bool(paths), unique(paths)


def pi_source(processes: list[tuple[int, dict]], target: dict) -> Path | None:
    if len(processes) != 1:
        return None
    pid, env = processes[0]
    cwd = process_cwd(pid, target.get("cwd") or "")
    if not os.path.isabs(cwd):
        return None
    label = target.get("session")
    exact = label if isinstance(label, str) and UUID.fullmatch(label) else None
    exact = exact or process_option(pid, "--session-id")
    paths = [p for p in writable_files(pid) if json_header(p, allow_title=True).get("type") == "session"]
    if paths:
        return unique(paths)
    started = process_started(pid)
    home = home_of(env)
    profile = process_option(pid, "--profile") or env.get("OMP_PROFILE")
    if profile and not re.fullmatch(r"[A-Za-z0-9_-]+", profile):
        return None
    profile_dir = Path("profiles") / profile if profile else Path()
    override = env.get("PI_CODING_AGENT_DIR")
    omp = Path(cwd) / override if override else home / ".omp" / profile_dir / "agent"
    xdg_data = Path(env.get("XDG_DATA_HOME") or home / ".local" / "share") / "omp" / profile_dir
    xdg_state = Path(env.get("XDG_STATE_HOME") or home / ".local" / "state") / "omp" / profile_dir
    recorded, breadcrumb = omp_breadcrumb([omp, xdg_state] if not override else [omp], pid, cwd, started)
    if recorded:
        return breadcrumb
    restore = process_option(pid, "--resume") or process_option(pid, "--restore") or process_option(pid, "--session")
    if restore:
        path = Path(cwd) / restore
        if path.suffix == ".jsonl" and json_header(path, allow_title=True).get("type") == "session":
            return path
        if UUID.fullmatch(restore):
            exact = exact or restore
    custom = process_option(pid, "--session-dir")
    if custom:
        directories = [Path(cwd) / custom]
    else:
        roots = [omp] if override else [omp, xdg_data]
        if not (override or profile):
            roots.extend([home / ".pi" / "agent", home / ".pi"])
        slugs = ["--" + re.sub(r"[/\\:]", "-", cwd.lstrip("/\\")) + "--"]
        if cwd.startswith(f"{home}/"):
            slugs.append("-" + re.sub(r"[/\\:]", "-", cwd[len(str(home)) + 1:]))
        if cwd.startswith("/tmp/"):
            slugs.append("-tmp-" + re.sub(r"[/\\:]", "-", cwd.removeprefix("/tmp/")))
        directories = [p / "sessions" / slug for p in roots for slug in slugs]
    candidates = []
    for directory in directories:
        for path in directory.glob("*.jsonl"):
            stamped = path.stat().st_mtime
            if not exact and (started is None or stamped < started):
                continue
            header = json_header(path, allow_title=True)
            if header.get("type") == "session" and header.get("cwd") == cwd and (not exact or header.get("id") == exact):
                candidates.append(path)
    return unique(candidates)


def read_db(path: Path) -> sqlite3.Connection:
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.25)
    db.execute("BEGIN")
    return db


def codex_subagent(path: Path | None, source=None) -> bool:
    if isinstance(source, str):
        source = decode(source) or source
    if not source and path:
        source = mapping(json_header(path).get("payload")).get("source")
    return isinstance(source, dict) and ("subagent" in source or "sub_agent" in source)


def codex_paths(db: sqlite3.Connection | None, where: str, value: str) -> list[Path]:
    if db is None:
        return []
    # `where` is chosen from the two fixed queries at the call sites.
    files = []
    for thread, rollout, source in db.execute(f"SELECT id, rollout_path, source FROM threads WHERE {where}", (value,)):
        if not isinstance(thread, str) or not isinstance(rollout, str):
            continue
        path = Path(rollout)
        if UUID.fullmatch(thread) and path.name.endswith(f"-{thread}.jsonl") and path.is_file() and not codex_subagent(path, source):
            files.append(path)
    return files


def codex_source(processes: list[tuple[int, dict]], target: dict) -> Path | None:
    if not processes:
        return None
    pid, env = processes[0]
    root = Path(env.get("CODEX_HOME") or os.environ.get("CODEX_HOME") or home_of(env) / ".codex")
    db_home = Path(env.get("CODEX_SQLITE_HOME") or os.environ.get("CODEX_SQLITE_HOME") or root)
    files = [p for p in db_home.glob("state_*.sqlite") if re.fullmatch(r"state_[0-9]+", p.stem)]
    db_path = max(files, key=lambda p: int(p.stem.removeprefix("state_")), default=None)
    with (closing(read_db(db_path)) if db_path else nullcontext()) as db:
        opened = set().union(*(writable_files(owner) for owner, _ in processes))
        rollouts = [p for p in opened if p.name.startswith("rollout-") and p.suffix == ".jsonl" and
                    UUID.fullmatch(p.stem[-36:]) and p.is_file() and not codex_subagent(p)]
        locks = set()
        for p in opened:
            if p.parent.name != "thread-writer-locks" or not UUID.fullmatch(p.stem):
                continue
            source = db.execute("SELECT source FROM threads WHERE id = ?", (p.stem,)).fetchone() if db else None
            if not codex_subagent(None, source[0] if source else None):
                locks.add(p.stem)
        if locks:
            thread = unique(locks)
            if not thread:
                return None
            return unique([*codex_paths(db, "id = ?", thread), *(p for p in rollouts if p.stem.endswith(thread))])
        if rollouts:
            return unique(rollouts)
        # A unique cwd match is the weakest association; a historical rollout
        # predating this client is not evidence for a newly started thread.
        cwd = process_cwd(pid, target.get("cwd") or "")
        path = unique(codex_paths(db, "cwd = ? AND archived = 0", cwd)) if cwd else None
        started = process_started(pid) if path else None
        return path if path and started is not None and path.stat().st_mtime >= started else None


def opencode_db(processes: list[tuple[int, dict]]) -> Path:
    env = processes[0][1] if processes else {}
    explicit = env.get("OPENCODE_DB") or os.environ.get("HERDR_USAGE_OPENCODE_DB")
    if explicit:
        return Path(explicit)
    data = env.get("XDG_DATA_HOME") or os.environ.get("XDG_DATA_HOME") or home_of(env) / ".local" / "share"
    return Path(data) / "opencode" / "opencode.db"
