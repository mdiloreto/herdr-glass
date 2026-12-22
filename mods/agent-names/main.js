// Names panes and tabs after their agent's session, as the herdr TUI did.
// The Claude statusline labels each herdr-core terminal with claude.title (the
// session name) and claude.ctx (context used); an agent without labels yet
// falls back to the title it set on its terminal. Pane headers are drawn by
// better-changes from shared "pane-heads", so this fills entries there and
// marks them as its own. Tabs are named from what their panes are doing by
// the chain in namer.js, at most every 10 minutes per tab; a name a person
// typed is kept at least that long and becomes a hint for the next name.
// Empty shell tabs are handled by cleanup.js. Runs as a zero-size block in the
// layout.
import { View, div } from "gpui-kit";
import {
  panes, spaces, terminals, shared, setShared, run, home, appHome, exec, hc, focused,
  readTextFile, writeTextFile, checking,
} from "herdr";
import {
  buildPrompt, canApplyInferredName, cleanAgentTitle, createNamer, detectTabRole,
  extractScreenExcerpt, FINGERPRINT_VERSION, formatTabName, homeMachineForPane, isAgyProgram, isClaudeProgram, isToolName, nameFingerprint, paneTerminalInfo, resolvePaneTerminal, rolePrefixChanged, ruleName,
  shouldKeepTypedTabName, shouldSkipNaming, stripRoleGlyph, typedName,
} from "./namer.js";
import { anchorsOf, nameProblems } from "./check.js";
import { CLEANUP_EVERY_MS, isQuiet, runCleanup, STALE_KEY, STALE_MS, STALE_SUFFIX } from "./cleanup.js";
import { cloneDefaults, loadModSettings, parseDuration } from "./settings.js";

const OWNED_TABS = "agent-names.tabs";
const TYPED_TABS = "agent-names.typed";
// { tabId: { fp, at } }: what each tab was last named from and when. Shared, so a
// reload, layout switch or restart does not re-name every tab at once.
const NAMED_TABS = "agent-names.named";
// { tabId: [names, oldest first] }: renames sent but not yet seen in spaces(), plus the last
// name that landed so a stale shared() read on the next render still knows it as ours.
const SENT_KEY = "agent-names.sent";
const BY = "agent-names";
const RENAME_WINDOW_MS = 10 * 60 * 1000;
const QUEUE_POLL_MS = 3000;
const MAX_FIXES = 2;
const RULE_RETRY_MS = 60 * 60 * 1000;
const LANDING_MS = 60 * 1000;

function machineOf(address) {
  if (!address) return null;
  const separator = address.search(/[/:]/);
  return separator > 0 ? address.slice(0, separator) : null;
}

function terminalMachine(term) {
  if (term?.machine != null || term?.machine_id != null) return String(term.machine ?? term.machine_id);
  return machineOf(term?.address) ?? "";
}

function terminalKey(machine, address) {
  return `${machine ?? ""}\0${address ?? ""}`;
}

function labelsForPane(p, labels) {
  const machine = p.machine ?? p.machine_id ?? machineOf(p.terminal) ?? "";
  return labels.get(terminalKey(machine, p.terminal)) ?? labels.get(p.terminal) ?? {};
}

function bareId(address) {
  if (!address) return null;
  const slash = address.indexOf("/");
  return slash >= 0 ? address.slice(slash + 1) : address;
}

function shortFolder(cwd, userHome) {
  if (!cwd) return "";
  if (userHome && cwd === userHome) return "~";
  return userHome && cwd.startsWith(`${userHome}/`) ? `~${cwd.slice(userHome.length)}` : cwd;
}

function folderName(cwd, userHome) {
  if (!cwd) return null;
  if (userHome && cwd === userHome) return "~";
  return cwd.split("/").filter(Boolean).pop() ?? null;
}

const CLI_COMMANDS = new Set([
  "agy", "antigravity", "claude", "codex", "opencode", "pi", "omp", "oh-my-pi",
  "gemini", "aider", "amp", "goose", "cursor", "droid", "copilot", "qwen",
]);

function isCliInvocation(title, program) {
  const s = String(title ?? "").trim().replace(/^[^\p{L}\p{N}~/.\\]+/u, "").trim();
  if (!s) return false;
  const tokens = s.split(/\s+/);
  if (tokens.length < 2) return false;
  const first = tokens[0].replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
  if (!first) return false;
  const known = new Set(CLI_COMMANDS);
  if (program?.key) known.add(program.key.toLowerCase());
  if (program?.name) {
    known.add(program.name.toLowerCase());
    const firstWord = program.name.trim().split(/\s+/)[0]?.toLowerCase();
    if (firstWord) known.add(firstWord);
  }
  if (!known.has(first)) return false;
  return tokens.slice(1).some((t) => /^--?[A-Za-z0-9][A-Za-z0-9_-]*(?:=.*)?$/.test(t));
}

function turnBucket(turn) {
  const n = Number(turn) || 0;
  if (n <= 0) return 0;
  if (n === 1) return 1;
  return Math.floor(Math.log2(n)) + 1;
}

function isPiProgram(program) {
  const key = program?.key?.toLowerCase();
  const name = program?.name?.toLowerCase();
  return key === "pi" || key === "oh-my-pi" || name === "pi" || name === "oh-my-pi";
}

// What the agent called its session: explicit session labels, else a terminal
// title that says more than the terminal's own address, program name, path,
// user@host, or raw CLI invocation.
function sessionName(p, labels, terminal) {
  if (!p.program?.agent) return null;
  const tlabels = terminal?.labels ?? labelsForPane(p, labels);
  if (tlabels) {
    const keys = [
      "agent.title",
      "session.title",
      ...(isAgyProgram(p.program) ? ["agy.title"] : []),
      "claude.title",
      ...(isPiProgram(p.program) ? ["pi.session"] : []),
    ];
    for (const k of keys) {
      const val = cleanAgentTitle(tlabels[k], p.program, folderName(p.cwd));
      if (val && !isCliInvocation(val, p.program)) return val;
    }
  }
  const raw = (p.title ?? "").trim();
  const bare = bareId(p.terminal);
  if (!raw || raw === p.terminal || (bare && raw === bare) || isCliInvocation(raw, p.program)) return null;
  const title = cleanAgentTitle(raw, p.program, folderName(p.cwd));
  if (
    !title ||
    title === p.program.name ||
    title.toLowerCase() === p.program.key?.toLowerCase() ||
    title === p.terminal ||
    (bare && title === bare) ||
    /^[~/]|^[A-Za-z]:\\/.test(title) ||
    title.includes("@") ||
    isCliInvocation(title, p.program)
  ) return null;
  return title;
}

function sessionCwd(p, labels, terminal) {
  if (!p.program?.agent) return p.cwd;
  const tlabels = terminal?.labels ?? labelsForPane(p, labels);
  if (isAgyProgram(p.program)) return tlabels?.["agy.cwd"]?.trim() || p.cwd;
  if (isClaudeProgram(p.program)) return tlabels?.["claude.cwd"]?.trim() || p.cwd;
  return p.cwd;
}

function sessionCtx(p, labels) {
  if (!p.program?.agent || !isClaudeProgram(p.program)) return null;
  return labelsForPane(p, labels)["claude.ctx"]?.trim() || null;
}

function same(a, b) {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
}

export default class AgentNames extends View {
  init(_props, cx) {
    this.sent = shared(SENT_KEY) ?? {}; // the working copy: renames can follow each other faster than shared() updates
    this.sentAt = new Map(); // tab id -> time of the last rename() call
    this.queue = new Map(); // tab id -> { info, prompt, fp, fallback, gen, screenPanes, machine, fixes, correction }
    this.inflight = new Set(); // tabs with a namer job running now
    this.seen = new Map(); // tab id -> name on the previous render, to tell a live rename from first sight
    this.gen = new Map(); // tab id -> bumped on each person's rename, so older namer results are dropped
    this.restoring = new Map(); // tab id -> typed name whose restore was sent by this instance
    this.busyShells = new Set(); // quiet tabs cleanup found in use; only those are named
    this.namedLocal = new Map(); // record written by apply() but maybe not visible in shared() yet
    this.typedLocal = new Map(); // typed name accepted from a live rename but maybe not visible yet
    // Per-machine $HOME: undefined = lookup in flight, string = resolved, null = unavailable.
    this.homes = new Map();
    this.busy = false;
    this.cleaning = false;
    this.nextCheckAt = null; // earliest time-only retry; cleared once it fires
    this.settings = cloneDefaults();
    this.loaded = false; // nothing is named or published until mod.json settings are in
    this.modDir = `${appHome()}/mods/agent-names`;
    this.lastCleanupAt = Date.now();
    if (checking()) return;
    this.inferName = createNamer({
      exec,
      home,
      modDir: () => this.modDir,
      config: () => this.settings.tabs,
      readTextFile,
      now: () => Date.now(),
      log: (m) => console.log(`agent-names: ${m}`),
    });
    cx.spawn(async (cx) => {
      try {
        const { modDir, settings, problems } = await loadModSettings({
          readTextFile,
          appHome,
          metaUrl: import.meta.url,
        });
        this.modDir = modDir;
        this.settings = settings;
        for (const problem of problems) console.log(`agent-names: ${problem}`);
      } catch (e) {
        console.log(`agent-names: settings not loaded, using defaults: ${e?.message ?? e}`);
      } finally {
        this.loaded = true;
      }
      if (this.settings.cleanup.enabled) this.cleanup(cx);
      cx.notify();
    });
    cx.timer.every(QUEUE_POLL_MS, (cx) => {
      this.drainQueue(cx);
      const due = this.nextCheckAt;
      if (due != null && Date.now() >= due) {
        this.nextCheckAt = null;
        cx.notify();
      }
      if (this.settings.cleanup.enabled) {
        const every = Math.max(QUEUE_POLL_MS, parseDuration(this.settings.cleanup.check_every, CLEANUP_EVERY_MS));
        if (Date.now() - this.lastCleanupAt >= every) this.cleanup(cx);
      }
    });
  }

  homeFor(address, cx, machineHint) {
    const machine = homeMachineForPane({ terminal: address, machine: machineHint }, {});
    if (!machine) return home();
    if (this.homes.has(machine)) return this.homes.get(machine);
    if (checking()) {
      this.homes.set(machine, null);
      return null;
    }
    this.homes.set(machine, undefined);
    cx.spawn(async (cx) => {
      let dir = null;
      try {
        const result = await exec("sh", ["-c", 'printf %s "$HOME"'], { on: machine, timeout: 5000 });
        const out = result.code === 0 ? result.stdout.trim().replace(/\\/g, "/") : "";
        if (out) dir = out;
      } catch {
        // Offline or non-POSIX shell; fall back to raw path / basename.
      }
      this.homes.set(machine, dir);
      cx.notify();
    });
    return undefined;
  }

  render(cx) {
    const terminalList = terminals();
    const labels = new Map();
    const byAddress = new Map();
    for (const term of terminalList) {
      labels.set(terminalKey(terminalMachine(term), term.address), term.labels ?? {});
      const group = byAddress.get(term.address) ?? [];
      group.push(term);
      byAddress.set(term.address, group);
    }
    for (const [address, group] of byAddress) {
      if (group.length === 1) labels.set(address, group[0].labels ?? {});
    }
    const machineByTab = new Map(spaces().flatMap((space) =>
      space.tabs.map((tab) => [tab.id, space.machine ?? space.machine_id ?? null])));
    const every = panes().map((p) => ({
      ...p,
      machine: p.machine ?? p.machine_id ?? machineByTab.get(p.tab) ?? undefined,
    }));
    if (this.loaded && this.settings.pane_heads.enabled) {
      this.syncPaneHeads(every.filter((p) => p.terminal), labels, cx);
    }
    if (this.loaded && this.settings.tabs.enabled) {
      this.syncTabNames(every, labels, cx);
    }
    return div().id("agent-names").size(0);
  }

  syncPaneHeads(all, labels, cx) {
    const heads = shared("pane-heads") ?? {};
    const next = Object.fromEntries(Object.entries(heads).filter(([, head]) => head?.by !== BY));
    for (const p of all) {
      const name = sessionName(p, labels);
      if (!name || next[p.pane]) continue;
      const ctx = sessionCtx(p, labels);
      const cwd = sessionCwd(p, labels);
      const userHome = this.homeFor(p.terminal, cx, homeMachineForPane(p, {}));
      next[p.pane] = { by: BY, title: name, detail: [ctx, shortFolder(cwd, userHome)].filter(Boolean).join(" · ") };
    }
    if (!same(heads, next)) setShared("pane-heads", next);
  }

  rename(id, name) {
    const sent = { ...this.sent };
    if (name) {
      sent[id] = [...(sent[id] ?? []).filter((n) => n !== name), name].slice(-4);
      this.sentAt.set(id, Date.now());
    } else {
      delete sent[id];
      this.sentAt.delete(id);
    }
    this.sent = sent;
    setShared(SENT_KEY, sent);
    run("tab.rename", { id, name });
  }

  namedMap() {
    const base = shared(NAMED_TABS) ?? {};
    if (!this.namedLocal.size) return base;
    let out = null;
    for (const [id, rec] of [...this.namedLocal]) {
      const seen = base[id];
      // Two records can carry the same time, so only the whole record says it was seen.
      if (seen && (seen.at > rec.at || same(seen, rec))) {
        this.namedLocal.delete(id);
        continue;
      }
      if (!out) out = { ...base };
      out[id] = rec;
    }
    return out ?? base;
  }

  typedMap() {
    const base = shared(TYPED_TABS) ?? {};
    if (!this.typedLocal.size) return base;
    let out = null;
    for (const [id, name] of [...this.typedLocal]) {
      if (name === null) {
        if (!(id in base)) { this.typedLocal.delete(id); continue; }
        if (!out) out = { ...base };
        delete out[id];
        continue;
      }
      if (base[id] === name) {
        this.typedLocal.delete(id);
        continue;
      }
      if (!out) out = { ...base };
      out[id] = name;
    }
    return out ?? base;
  }

  rememberNamed(id, rec) {
    this.namedLocal.set(id, rec);
  }

  namedRecord(prev, patch) {
    const rec = { ...(prev ?? {}), ...(patch ?? {}) };
    const out = {};
    if (typeof rec.fp === "string" || rec.fp === null) out.fp = rec.fp;
    if (typeof rec.at === "number") out.at = rec.at;
    if (typeof rec.by === "string" && rec.by) out.by = rec.by;
    if (typeof rec.fixes === "number" && rec.fixes > 0) out.fixes = rec.fixes;
    if (rec.rejected && typeof rec.rejected === "object" && typeof rec.rejected.name === "string") {
      out.rejected = { name: rec.rejected.name, reason: rec.rejected.reason ?? "" };
      if (typeof rec.rejected.kind === "string" && rec.rejected.kind) out.rejected.kind = rec.rejected.kind;
    }
    return out;
  }

  otherTabNames(spaceTabs, tabId, tabIndex, typed, { forPrompt = false } = {}) {
    const out = [];
    for (let j = 0; j < (spaceTabs?.length ?? 0); j++) {
      const other = spaceTabs[j];
      if (!other || other.id === tabId || j === tabIndex) continue;
      if (!other.named || !other.name) continue;
      if (!forPrompt) {
        const otherHuman = !!typed?.[other.id] && other.name === typed[other.id];
        if (!otherHuman && j > tabIndex) continue;
      }
      out.push(other.name);
    }
    return out;
  }

  renamePending(id, tabName) {
    const list = this.sent[id];
    if (!list?.length) return false;
    const last = list[list.length - 1];
    if (last === tabName) return false;
    const at = this.sentAt.get(id);
    return typeof at === "number" && Date.now() - at < LANDING_MS;
  }

  scheduleCheckAt(at) {
    if (typeof at !== "number") return;
    if (this.nextCheckAt == null || at < this.nextCheckAt) this.nextCheckAt = at;
  }

  tabInfo(space, mine, typed, labels, cx, allTerminals) {
    const paneInfos = mine.map((p) => paneTerminalInfo(p, space, allTerminals));
    const paneTerminals = paneInfos.map((info) => info.terminal);
    const paneRoles = paneInfos.map((info) => info.role);
    const role = detectTabRole(paneRoles);
    const coordinator = paneRoles.find((r) => r.coordinator)?.coordinator;
    const coordinatorTerm = coordinator ? resolvePaneTerminal({ terminal: coordinator }, {}, allTerminals) : null;
    const coordinatorTitle = coordinatorTerm
      ? cleanAgentTitle(
        coordinatorTerm.labels?.["agent.title"] ?? coordinatorTerm.labels?.["session.title"] ??
          coordinatorTerm.labels?.["claude.title"] ?? coordinatorTerm.labels?.["agy.title"] ?? coordinatorTerm.title,
      )
      : null;
    return {
      space: space.name,
      typed: typed ?? null,
      role,
      panes: mine.map((p, index) => {
        const terminal = paneTerminals[index];
        const session = sessionName(p, labels, terminal);
        const cwd = sessionCwd(p, labels, terminal);
        const userHome = this.homeFor(p.terminal, cx, homeMachineForPane(p, space));
        const rawTitle = (p.title ?? "").trim();
        const cleanTitle = cleanAgentTitle(rawTitle, p.program, folderName(cwd));
        const bare = bareId(p.terminal);
        const dropTitle =
          session ||
          p.program?.agent ||
          !rawTitle ||
          !cleanTitle ||
          rawTitle === p.terminal ||
          (bare && rawTitle === bare) ||
          cleanTitle === p.terminal ||
          (bare && cleanTitle === bare) ||
          cleanTitle === p.program?.name ||
          (p.program?.key && cleanTitle.toLowerCase() === p.program.key.toLowerCase()) ||
          isCliInvocation(rawTitle, p.program);
        return {
          program: p.program?.name ?? "",
          shell: !!p.program?.shell,
          status: p.status ?? null,
          role: paneRoles[index].role,
          session,
          laneName: paneRoles[index].laneName,
          laneOf: paneRoles[index].coordinator ? coordinatorTitle : null,
          laneState: paneRoles[index].laneState,
          laneNote: paneRoles[index].laneNote,
          step: terminal?.report?.msg ?? null,
          folder: shortFolder(cwd, userHome),
          folderName: folderName(cwd, userHome),
          branch: p.branch ?? null,
          // A terminal's fallback title is its own address, program name, or raw CLI invocation.
          title: dropTitle ? null : rawTitle,
        };
      }),
    };
  }

  syncTabNames(every, labels, cx) {
    const spaceList = spaces();
    const tlist = terminals();
    // Before terminals load a prompt would lack session and step, and name the tab from that.
    if (!spaceList.some((s) => s.tabs.length) || !every.some((p) => p.terminal) || !tlist.length) return;
    const now = Date.now();
    const renameWindowMs = parseDuration(this.settings.tabs.rename_window, RENAME_WINDOW_MS);
    const owned = shared(OWNED_TABS) ?? {};
    const typed = this.typedMap();
    const stale = shared(STALE_KEY) ?? {};
    const named = this.namedMap();
    const tmap = new Map(tlist.map((t) => [t.address, t]));
    const live = new Set(spaceList.flatMap((s) => s.tabs.map((t) => t.id)));
    const keep = (m) => Object.fromEntries(Object.entries(m).filter(([id]) => live.has(id)));
    const nextOwned = keep(owned);
    const nextTyped = keep(typed);
    const nextNamed = keep(named);
    const nextSent = keep(this.sent);
    const restores = []; // sent once the maps below are stored
    this.nextCheckAt = null;

    for (const space of spaceList) {
      if (space.machine != null && !this.settings.tabs.remote) continue;
      for (let tabIndex = 0; tabIndex < space.tabs.length; tabIndex++) {
        const tab = space.tabs[tabIndex];
        const landed = nextSent[tab.id]?.indexOf(tab.name) ?? -1;
        if (landed >= 0) {
          nextOwned[tab.id] = tab.name;
          nextSent[tab.id] = nextSent[tab.id].slice(landed);
          if (this.restoring.get(tab.id) === tab.name) this.restoring.delete(tab.id);
        }
        const inTab = every.filter((p) => p.tab === tab.id);
        const mine = inTab.filter((p) => p.terminal);
        if (!mine.length) continue;
        const paneRoles = mine.map((p) => paneTerminalInfo(p, space, tlist).role);
        const paneLaneNames = paneRoles.map((r) => r.laneName).filter(Boolean);
        const found = typedName(tab, {
          owned: nextOwned[tab.id], typed: typed[tab.id], seen: this.seen.get(tab.id), paneLaneNames,
        });
        this.seen.set(tab.id, tab.name);
        if (found) {
          nextTyped[tab.id] = tab.name;
          this.typedLocal.set(tab.id, tab.name);
          if (found.restart) {
            nextNamed[tab.id] = this.namedRecord(nextNamed[tab.id], { fp: nextNamed[tab.id]?.fp ?? null, at: now, by: null, fixes: 0, rejected: null });
            this.rememberNamed(tab.id, nextNamed[tab.id]);
            this.queue.delete(tab.id);
            this.gen.set(tab.id, (this.gen.get(tab.id) ?? 0) + 1);
          }
        }
        // A person who clears a tab's name drops their hint with it.
        if (!tab.named) {
          delete nextTyped[tab.id];
          this.typedLocal.set(tab.id, null);
        }

        // Drop a tool's lane slug stored as typed once, when the record is from an older version.
        const lastBefore = nextNamed[tab.id];
        const oldFp = typeof lastBefore?.fp === "string" && !lastBefore.fp.startsWith(FINGERPRINT_VERSION);
        if (oldFp && !found && nextTyped[tab.id] && isToolName(nextTyped[tab.id], paneLaneNames)) {
          delete nextTyped[tab.id];
          this.typedLocal.set(tab.id, null);
        }

        // Empty shell tabs belong to cleanup.js (local only); quiet remote shells wait for activity.
        if (stale[tab.id] || (isQuiet(inTab, tmap) && !this.busyShells.has(tab.id))) {
          this.queue.delete(tab.id);
          continue;
        }
        // Wait for remote $HOME lookup before fingerprinting folders for the namer.
        if (mine.some((p) => this.homeFor(p.terminal, cx, homeMachineForPane(p, space)) === undefined)) continue;
        const info = this.tabInfo(space, mine, nextTyped[tab.id], labels, cx, tlist);
        const humanOwned = !!nextTyped[tab.id] && tab.name === nextTyped[tab.id];
        info.typedCurrent = humanOwned;
        const isProgramName = mine.some((p) => p.program?.name === tab.name);
        const roleChanged = rolePrefixChanged(tab.name, info.role, humanOwned);
        const anchorChanged = !humanOwned && info.panes.some((p) => {
          const noteAnchors = anchorsOf(p.laneNote, { required: true });
          return noteAnchors.length > 0 && !anchorsOf(tab.name).some((a) => noteAnchors.includes(a));
        });
        const immediate = !humanOwned && (isProgramName || roleChanged || anchorChanged);

        // Idle shells tell a namer nothing: a name a person typed stands as it is.
        if (shouldKeepTypedTabName(info)) {
          this.queue.delete(tab.id);
          if (tab.name !== info.typed && this.restoring.get(tab.id) !== info.typed) {
            this.restoring.set(tab.id, info.typed);
            restores.push({ id: tab.id, name: info.typed });
          }
          continue;
        }

        // Agent panes with no session or title have nothing lasting to fingerprint, so a turn
        // bucket stands in for it. With no step either, the namer gets to read their screen.
        const screenPanes = [];
        const turns = [];
        mine.forEach((p, index) => {
          const pi = info.panes[index];
          if (pi.shell || !(p.program?.agent || p.status != null) || pi.session || pi.title) return;
          turns.push(`${p.terminal}:${turnBucket(tmap.get(p.terminal)?.turn)}`);
          if (this.settings.tabs.read_screen && !pi.step && screenPanes.length < 2) screenPanes.push({ index, terminal: p.terminal });
        });
        const fp = nameFingerprint(info) + (turns.length ? `\n#screen:${turns.join(",")}` : "");
        let last = nextNamed[tab.id];
        const oldVersion = typeof last?.fp === "string" && !last.fp.startsWith(FINGERPRINT_VERSION);

        // v2 -> v3: human-owned names adopt the new fingerprint; others get one evaluation.
        if (oldVersion && humanOwned) {
          last = nextNamed[tab.id] = this.namedRecord(last, { fp, fixes: 0, rejected: null });
          this.rememberNamed(tab.id, last);
        }

        const sameFp = last?.fp === fp;
        const others = this.otherTabNames(space.tabs, tab.id, tabIndex, nextTyped);
        const nameCheck = (humanOwned || !tab.named) ? [] : nameProblems(tab.name, { info, humanOwned, others });
        const needsCorrection = !humanOwned && nameCheck.length > 0;
        const currentRejected = needsCorrection ? { name: tab.name, reason: nameCheck[0].reason, kind: nameCheck[0].kind } : null;
        const rejected = currentRejected ?? (sameFp ? last?.rejected ?? null : null);
        const rejectedReply = (sameFp && last?.rejected && last.rejected.name !== rejected?.name) ? last.rejected : null;

        const isCurrentName = tab.named && tab.name === nextOwned[tab.id] && tab.name !== nextTyped[tab.id] && !isProgramName;
        if (isCurrentName && !needsCorrection && !rejected) info.current = stripRoleGlyph(tab.name);
        if (rejected) info.rejected = rejected;
        if (rejectedReply) info.rejectedReply = rejectedReply;
        if (rejected?.kind === "duplicate" || rejectedReply?.kind === "duplicate" || nameCheck.some((p) => p.kind === "duplicate")) {
          info.otherNames = [...new Set(this.otherTabNames(space.tabs, tab.id, tabIndex, nextTyped, { forPrompt: true }))].slice(0, 8);
        }

        if (this.inflight.has(tab.id)) {
          this.queue.delete(tab.id);
          continue;
        }
        if (this.renamePending(tab.id, tab.name)) {
          this.scheduleCheckAt((this.sentAt.get(tab.id) ?? 0) + LANDING_MS);
          this.queue.delete(tab.id);
          continue;
        }

        const fixes = sameFp ? (last?.fixes ?? 0) : 0;
        const ruleRetry = sameFp && last?.by === "rule";
        const correctionDue = needsCorrection || (!!rejected && sameFp);
        const correction = sameFp && correctionDue;
        // A rule-made name or a refused reply is not hurried past the window by each change of evidence.
        const hurry = immediate && !last?.rejected && last?.by !== "rule";

        if (ruleRetry) {
          const due = (last?.at ?? 0) + RULE_RETRY_MS;
          if (now < due) {
            this.scheduleCheckAt(due);
            this.queue.delete(tab.id);
            continue;
          }
        } else if (!correctionDue) {
          // A record from an older version is evaluated once, whatever its age.
          const evaluateOnce = oldVersion && !humanOwned;
          if (!evaluateOnce && shouldSkipNaming({ last, fp, genericName: hurry, now, windowMs: renameWindowMs })) {
            // Changed evidence waits for the rename window (even after a job on the old fp).
            if (last && fp !== last.fp) this.scheduleCheckAt((last?.at ?? 0) + renameWindowMs);
            this.queue.delete(tab.id);
            continue;
          }
        } else {
          // Correction due: at most 3 model calls per fp; the second correction waits.
          if (last && !oldVersion && !sameFp && !hurry && now - (last.at ?? 0) < renameWindowMs) {
            this.scheduleCheckAt((last.at ?? 0) + renameWindowMs);
            this.queue.delete(tab.id);
            continue;
          }
          if (fixes >= MAX_FIXES) {
            this.queue.delete(tab.id);
            continue;
          }
          if (fixes >= 1 && now - (last?.at ?? 0) < renameWindowMs) {
            this.scheduleCheckAt((last?.at ?? 0) + renameWindowMs);
            this.queue.delete(tab.id);
            continue;
          }
        }

        const machine = space.machine ?? space.machine_id ??
          mine.map((p) => homeMachineForPane(p, space)).find(Boolean) ?? null;
        this.queue.set(tab.id, {
          info,
          prompt: buildPrompt(info),
          fp,
          fallback: ruleName(info),
          gen: this.gen.get(tab.id) ?? 0,
          screenPanes,
          machine,
          fixes,
          correction,
        });
      }
    }
    for (const map of [this.queue, this.seen, this.gen, this.restoring, this.sentAt, this.namedLocal, this.typedLocal]) {
      for (const id of [...map.keys()]) if (!live.has(id)) map.delete(id);
    }
    for (const id of [...this.busyShells]) if (!live.has(id)) this.busyShells.delete(id);
    if (!same(owned, nextOwned)) setShared(OWNED_TABS, nextOwned);
    if (!same(typed, nextTyped)) setShared(TYPED_TABS, nextTyped);
    if (!same(named, nextNamed)) setShared(NAMED_TABS, nextNamed);
    if (!same(this.sent, nextSent)) setShared(SENT_KEY, (this.sent = nextSent));
    for (const r of restores) this.rename(r.id, r.name);
  }

  // One namer call at a time; render() only queues.
  drainQueue(cx) {
    if (this.busy || !this.queue.size) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        while (this.queue.size) {
          const [id, job] = this.queue.entries().next().value;
          this.queue.delete(id);
          this.inflight.add(id);
          let shouldNotify = false;
          try {
            let prompt = job.prompt;
            if (job.screenPanes.length > 0) {
              const enrichedPanes = job.info.panes.map((p) => ({ ...p }));
              let anyScreen = false;
              for (const sp of job.screenPanes) {
                const res = await hc(["read", sp.terminal, "--json", "--lines", "40"]).catch(() => null);
                await cx.sleep(0); // throws once this build was replaced, ending the loop
                const excerpt = extractScreenExcerpt(res);
                if (excerpt) {
                  enrichedPanes[sp.index].screen = excerpt;
                  anyScreen = true;
                }
              }
              if ((this.gen.get(id) ?? 0) !== job.gen) { shouldNotify = true; continue; }
              if (anyScreen) prompt = buildPrompt({ ...job.info, panes: enrichedPanes });
            }
            const { name, by } = await this.inferName(prompt, job.fallback, { on: job.machine });
            await cx.sleep(0); // throws once this build was replaced, ending the loop
            this.apply(id, job, name, by);
            shouldNotify = true;
          } finally {
            this.inflight.delete(id);
            if (shouldNotify) cx.notify();
          }
        }
      } catch (e) {
        console.log(`agent-names: naming failed: ${e?.message ?? e}`);
      } finally {
        this.busy = false;
      }
    });
  }

  apply(id, job, name, by) {
    // A person renamed the tab while the namer ran: their name stands.
    if ((this.gen.get(id) ?? 0) !== job.gen) return;
    const tab = spaces().flatMap((s) => s.tabs).find((t) => t.id === id);
    const stale = shared(STALE_KEY) ?? {};
    const named = this.namedMap();
    const prev = named[id];
    let formatted = formatTabName(name, job.info.role);
    const spaceTabs = spaces().find((s) => s.tabs.some((t) => t.id === id))?.tabs ?? [];
    const tabIndex = spaceTabs.findIndex((t) => t.id === id);
    const typedNow = this.typedMap();
    const others = this.otherTabNames(spaceTabs, id, tabIndex, typedNow);
    const problemOf = (n) => nameProblems(n, { info: { ...job.info, typedCurrent: false }, humanOwned: false, others })[0] ?? null;
    const problem = problemOf(formatted);
    const sameFp = prev?.fp === job.fp;
    const baseFixes = job.fixes ?? 0;
    const fixes = (by === "rule" || !job.correction) ? baseFixes : baseFixes + 1;

    let rejected = null;
    if (problem) {
      // A rule fallback does not replace what the model was told is wrong.
      rejected = by === "rule"
        ? (sameFp ? prev?.rejected ?? null : null)
        : { name: formatted, reason: problem.reason, kind: problem.kind };
    }
    const rec = this.namedRecord(prev, { fp: job.fp, at: Date.now(), by, fixes, rejected });
    this.rememberNamed(id, rec);
    setShared(NAMED_TABS, { ...named, [id]: rec });
    if (problem) {
      if (!tab) return;
      // Changed since the last render: it may be a name a person just typed.
      if (tab.named && tab.name !== this.seen.get(id)) return;
      const isProgramName = tab.name !== typedNow[id] && job.info.panes.some((p) => p.program === tab.name);
      const nameless = !tab.named || isProgramName;
      // For a tab without a name of its own, even another tab's name says more than "1".
      const usable = (n) => {
        const kind = problemOf(n)?.kind;
        return !kind || (nameless && kind === "duplicate");
      };
      if (by !== "rule") {
        // Out of corrections: the rule-made name is better than none or a wrong one.
        if (fixes < MAX_FIXES) return;
        if (!nameless && (tab.name === typedNow[id] || !problemOf(tab.name))) return;
        formatted = job.fallback;
        by = "rule";
      }
      if (!usable(formatted)) return;
    }
    if (!canApplyInferredName(tab, formatted, stale[id])) return;
    const owned = shared(OWNED_TABS) ?? {};
    if (tab.name === formatted) {
      if (owned[id] !== formatted) setShared(OWNED_TABS, { ...owned, [id]: formatted });
      return;
    }
    console.log(`agent-names: tab ${id} -> "${formatted}" by ${by}`);
    this.rename(id, formatted);
  }

  cleanup(cx) {
    if (this.cleaning || !this.settings.cleanup.enabled) return;
    this.cleaning = true;
    this.lastCleanupAt = Date.now();
    cx.spawn(async (cx) => {
      try {
        const { notEmpty } = await runCleanup({
          spaces, panes, terminals, focused, shared, setShared, run, hc, home, readTextFile, writeTextFile,
          staleMs: parseDuration(this.settings.cleanup.stale_after, STALE_MS),
          checkEveryMs: Math.max(QUEUE_POLL_MS, parseDuration(this.settings.cleanup.check_every, CLEANUP_EVERY_MS)),
          logPath: this.settings.cleanup.log_path,
          rename: (id, name) => this.rename(id, name),
          now: () => Date.now(),
          log: (m) => console.log(`agent-names: ${m}`),
          touch: () => cx.sleep(0),
        });
        this.busyShells = notEmpty;
      } catch (e) {
        console.log(`agent-names: cleanup failed: ${e?.message ?? e}`);
      } finally {
        this.cleaning = false;
      }
    });
  }
}
