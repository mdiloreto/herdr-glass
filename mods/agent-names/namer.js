// Tab naming: a chain of namers, each tried only when the one before failed.
// Pure helpers plus a factory that takes the host functions (exec, home, ...)
// as `env`, so this module imports nothing from "herdr" and loads under node.
// The tab's panes carry text other programs wrote, so it reaches every namer
// as data: the agents are tool-less and the prompt is flattened to plain lines.

import { STALE_SUFFIX } from "./cleanup.js";
import { anchorsOf } from "./check.js";

export const MAX_NAME = 36;
const MAX_REPLY_LINE = 48;
export const ROLE_GLYPHS = { coordinator: "◈", driver: "↳", unit: "·" };
const FREE_MODELS_TRIED = 2;
const MODEL_FAILED_MS = 60 * 60 * 1000;
const FIELD_MAX = 200;
const AGY_MODEL = "gemini-4-hydrogen-low";
// agy switches from OS keyring to file-based token storage when it sees SSH_*
// in the environment, which breaks auth if Herdr App inherited SSH vars.
const AGY_ENV = ["-u", "SSH_CLIENT", "-u", "SSH_CONNECTION", "-u", "SSH_TTY"];

// The free models get only the tab-namer agent. A private, hidden config dir
// (.xdg: opencode writes into a config dir it loads, and a visible file there
// would reload the mod) replaces the global instructions, MCP servers, plugins
// and agents; project and ~/.claude instruction discovery are off; inherited
// config variables are cleared; --standalone makes the server read this env.
// ~/.agents skills are still discovered whatever XDG_CONFIG_HOME is, so the
// agent's deny-all permission is what keeps them, and every tool, out.
const OPENCODE_ENV = (namerDir) => [
  "-u", "OPENCODE_CONFIG", "-u", "OPENCODE_CONFIG_DIR", "-u", "OPENCODE_CONFIG_CONTENT",
  `XDG_CONFIG_HOME=${namerDir}/.xdg`,
  "OPENCODE_DISABLE_CLAUDE_CODE=1",
  "OPENCODE_DISABLE_PROJECT_CONFIG=1",
];

const EDGE = /^[\s"'`“”‘’]+|[\s"'`“”‘’.,;:!?…]+$/g;
// Controls (not whitespace, which collapses), zero-width, bidi and tag characters: a name is shown in a tab bar, so none may reach it.
const INVISIBLE = /[\u0000-\u0008\u000E-\u001F\u007F-\u009F\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;
const ANSI_OSC = /\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;
const ANSI_CSI = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const ANSI_ESC = /\x1B(?:[()][0-9A-Za-z]|[@-Z\\-_])/g;
const PUA = /[\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/gu;
const BOX_EDGE = /^[\s─━═│┃┌┐└┘├┤┬┴┼╭╮╰╯·•]+|[\s─━═│┃┌┐└┘├┤┬┴┼╭╮╰╯·•]+$/g;
const TIMESTAMP_ONLY = /^(?:[\u2800-\u28FF✳✶✻✽✢◐◓◑◒]\s*)*[\[(]?(?:\d{4}[-/]\d{2}[-/]\d{2}(?:[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?|\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*[AP]M)?|\d+(?:\.\d+)?\s*(?:ms|s|m|h)(?:\s+\d+\s*(?:ms|s|m))*)[\])]?$/i;

// Cut to n UTF-16 units without leaving half a surrogate pair.
function cut(s, n) {
  const out = s.slice(0, n);
  return /[\uD800-\uDBFF]$/.test(out) ? out.slice(0, -1) : out;
}

// Parse `hc read <addr> --json` ({ text }) into a compact excerpt of the last
// informative screen lines, stripped of ANSI escapes, nerd-font PUA icons,
// box borders, spinners, timestamps and consecutive duplicates.
export function extractScreenExcerpt(result, maxChars = 480) {
  if (!result || maxChars <= 0) return "";
  let text = "";
  if (typeof result.text === "string") {
    text = result.text;
  } else if (result.code === 0 && typeof result.stdout === "string") {
    const out = parseObject(result.stdout);
    if (typeof out?.text === "string") text = out.text;
  }
  if (!text) return "";

  const stripped = text.replace(ANSI_OSC, "").replace(ANSI_CSI, "").replace(ANSI_ESC, "");
  const lines = [];
  for (const rawLine of stripped.split(/\r?\n/)) {
    const line = rawLine
      .replace(INVISIBLE, "")
      .replace(PUA, "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(BOX_EDGE, "")
      .trim();
    if (!line || !/[\p{L}\p{N}]/u.test(line) || TIMESTAMP_ONLY.test(line)) continue;
    if (lines.length && lines[lines.length - 1] === line) continue;
    lines.push(line);
  }
  if (!lines.length) return "";

  const kept = [];
  let len = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const sep = kept.length ? 3 : 0;
    if (len + sep + line.length <= maxChars) {
      kept.push(line);
      len += sep + line.length;
    } else if (!kept.length) {
      kept.push(cut(line, maxChars).trim());
      break;
    } else {
      break;
    }
  }
  return kept.reverse().join(" | ");
}

// A trailing " · stale" is the cleanup mark, never part of a name.
function unmark(s) {
  while (s.endsWith(STALE_SUFFIX)) s = s.slice(0, -STALE_SUFFIX.length).replace(EDGE, "");
  return s;
}

export function sanitize(raw) {
  if (typeof raw !== "string") return "";
  let s = raw.split(/\r?\n/).find((l) => l.trim()) ?? "";
  s = unmark(s.replace(INVISIBLE, "").replace(/\s+/g, " ").replace(EDGE, ""));
  if (s.length > MAX_NAME) {
    const head = s.slice(0, MAX_NAME + 1);
    const at = head.lastIndexOf(" ");
    s = unmark((at > 0 ? head.slice(0, at) : cut(s, MAX_NAME)).replace(EDGE, ""));
  }
  return s;
}

// A model reply that explains itself, runs long or carries markup is not a
// name; the chain moves on instead of cutting it down to a fragment.
export function cleanReply(raw) {
  if (typeof raw !== "string") return "";
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());
  const first = lines[0]?.trim() ?? "";
  // A heading, markup, or a "name:" / "title:" label is a reply about the name, not a name.
  if (lines.length !== 1 || first.length > MAX_REPLY_LINE || /[<*]/.test(raw) || /^#+\s/.test(first) || /\b(?:name|title)\s*:/i.test(first)) return "";
  return sanitize(raw);
}

// Pane text is untrusted. "@" becomes a fullwidth lookalike because the claude
// and agy CLIs turn "@path" in a prompt into a file attachment.
function flat(v, max = FIELD_MAX) {
  return cut(String(v).replace(/\s+/g, " ").trim(), max).replaceAll("@", "＠");
}

const ACRONYMS = new Set("API CI UI CLI SSH DNS APM PDF UTN ISW JPDM AGC ARCA GYM ISP WA WP RTK PR PRs".split(" "));
const ROLE_GLYPH_RE = /^[◈↳·]\s*/;
export function stripRoleGlyph(name) {
  return typeof name === "string" ? name.replace(ROLE_GLYPH_RE, "") : "";
}
function machineOf(term) {
  if (term?.machine != null || term?.machine_id != null) return String(term.machine ?? term.machine_id);
  const match = /^([^/:]+)[/:]/.exec(term?.address ?? "");
  return match?.[1] ?? "";
}

function addressPart(address, machine) {
  if (typeof address !== "string") return "";
  return machine && (address.startsWith(`${machine}/`) || address.startsWith(`${machine}:`))
    ? address.slice(machine.length + 1)
    : address;
}

function referenceParts(ref) {
  const value = typeof ref === "string" ? ref : ref?.address ?? ref?.terminal ?? ref?.id ?? "";
  const explicitMachine = ref && typeof ref === "object" ? ref.machine ?? ref.machine_id : null;
  const match = /^([^/:]+)[/:](.*)$/.exec(value);
  return {
    address: match?.[2] ?? value,
    machine: match?.[1] ?? (explicitMachine != null ? String(explicitMachine) : ""),
  };
}

// One index per terminal list, keyed by the array: every call in a pass shares the array from one
// terminals() call, and nothing edits it afterwards. Edit an array after passing it here and its
// stale index comes back.
const indexCache = new WeakMap();
const EMPTY_INDEX = { byMachineAddr: new Map(), byRawAddress: new Map(), childrenByParent: new Map() };

function termIdentity(term) {
  const machine = machineOf(term);
  return `${machine}\0${addressPart(term?.address, machine)}`;
}

function resolveFromIndex(parts, machine, idx) {
  const candidates = idx.byMachineAddr.get(`${machine}\0${parts.address}`) ?? [];
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1 || parts.machine || machine) return null;
  const exact = idx.byRawAddress.get(parts.address) ?? [];
  return exact.length === 1 ? exact[0] : null;
}

function resolveRefWithIndex(ref, owner, idx) {
  const parts = referenceParts(ref);
  if (!parts.address) return null;
  const machine = parts.machine || machineOf(owner);
  return resolveFromIndex(parts, machine, idx);
}

function buildIndex(allTerminals) {
  const byMachineAddr = new Map();
  const byRawAddress = new Map();
  for (const t of allTerminals) {
    const machine = machineOf(t);
    const addr = addressPart(t?.address, machine);
    const k = `${machine}\0${addr}`;
    let list = byMachineAddr.get(k);
    if (!list) { list = []; byMachineAddr.set(k, list); }
    list.push(t);

    const raw = t?.address;
    if (typeof raw === "string") {
      let rlist = byRawAddress.get(raw);
      if (!rlist) { rlist = []; byRawAddress.set(raw, rlist); }
      rlist.push(t);
    }
  }

  const childrenByParent = new Map();
  for (const other of allTerminals) {
    const ref = other.labels?.lane_of || other.parent;
    if (!ref) continue;
    const parts = referenceParts(ref);
    if (!parts.address) continue;
    const machine = parts.machine || machineOf(other);
    const parentTerm = resolveFromIndex(parts, machine, { byMachineAddr, byRawAddress });
    if (parentTerm == null) continue;
    const pk = termIdentity(parentTerm);
    let list = childrenByParent.get(pk);
    if (!list) { list = []; childrenByParent.set(pk, list); }
    list.push(other);
  }
  return { byMachineAddr, byRawAddress, childrenByParent };
}

function getIndex(allTerminals) {
  if (!Array.isArray(allTerminals) || allTerminals.length === 0) return EMPTY_INDEX;
  let idx = indexCache.get(allTerminals);
  if (!idx) {
    idx = buildIndex(allTerminals);
    indexCache.set(allTerminals, idx);
  }
  return idx;
}

function resolveTerminalReference(ref, owner, allTerminals) {
  return resolveRefWithIndex(ref, owner, getIndex(allTerminals));
}

function sameTerminal(a, b) {
  return machineOf(a) === machineOf(b) &&
    addressPart(a?.address, machineOf(a)) === addressPart(b?.address, machineOf(b));
}

function qualifiedAddress(term) {
  const machine = machineOf(term);
  const address = addressPart(term?.address, machine);
  return machine ? `${machine}/${address}` : address;
}

export function resolvePaneTerminal(pane, space, allTerminals) {
  const address = pane?.terminal;
  const machine = pane?.machine ?? pane?.machine_id ?? space?.machine ?? space?.machine_id;
  return resolveTerminalReference({ address, machine }, { address, machine }, allTerminals);
}

export function homeMachineForPane(pane, space) {
  const address = pane?.terminal;
  const qualified = /^([^/:]+)[/:]/.exec(address ?? "");
  if (qualified) return qualified[1];
  const machine = pane?.machine ?? pane?.machine_id ?? space?.machine ?? space?.machine_id;
  return machine ? String(machine) : null;
}

export function paneTerminalInfo(pane, space, allTerminals) {
  const terminal = resolvePaneTerminal(pane, space, allTerminals);
  return {
    terminal,
    role: terminal
      ? detectTerminalRole(terminal, allTerminals)
      : { role: null, coordinator: null, childCount: 0, laneName: null, laneState: null, laneNote: null },
  };
}

export function detectTerminalRole(term, allTerminals) {
  const labels = term.labels ?? {};
  const laneOf = labels.lane_of || null;
  const parent = term.parent || null;
  const idx = getIndex(allTerminals);
  const coordinatorTerm = resolveRefWithIndex(laneOf ?? parent, term, idx);
  const children = (idx.childrenByParent.get(termIdentity(term)) ?? []).filter((other) => !sameTerminal(other, term));
  const result = { role: null, coordinator: coordinatorTerm ? qualifiedAddress(coordinatorTerm) : null, childCount: 0, laneName: labels.lane_name ?? null,
    laneState: labels.lane_state ?? null, laneNote: labels.lane_note ?? null };
  if (labels.lane_mode === "unit") result.role = "unit";
  else if (labels.lane_mode === "driver" || laneOf || parent) result.role = "driver";
  else if (children.length) {
    result.role = "coordinator";
    result.childCount = children.length;
  } else if (["agent.title", "session.title", "claude.title", "agy.title"]
    .some((key) => /\bcoord(?:inador|inator)?\b/i.test(labels[key] ?? ""))) result.role = "coordinator";
  return result;
}

export function detectTabRole(paneInfos) {
  for (const role of ["coordinator", "driver", "unit"]) if (paneInfos.some((pane) => pane.role === role)) return role;
  return null;
}

export function rolePrefixChanged(name, role, humanOwned = false) {
  if (humanOwned) return false;
  const current = ROLE_GLYPH_RE.exec(name)?.[0]?.trim() ?? null;
  const expected = ROLE_GLYPHS[role] ?? null;
  return current !== expected;
}

export function shouldSkipNaming({ last, fp, genericName, now, windowMs }) {
  if (!last) return false;
  if (fp === last.fp) return true;
  return !genericName && now - last.at < windowMs;
}

export function shouldKeepTypedTabName(info) {
  return Boolean(info.typed && !info.typed.endsWith(STALE_SUFFIX) &&
    info.panes.every((pane) => pane.shell && !pane.session && !pane.step));
}

export function canApplyInferredName(tab, name, stale) {
  return Boolean(tab && name && !stale && !tab.name.endsWith(STALE_SUFFIX));
}

export function formatTabName(raw, role = null) {
  if (typeof raw !== "string") return "";
  let text = sanitize(raw).replace(/^(?:[◈↳·]\s*)+/, "").trim();
  // herdr-spawn names lane sessions lane-<name>, and namers copy that word; the glyph already says it.
  if (role === "driver" || role === "unit") text = text.replace(/^lane(?:\s*[:-]\s*|\s+)(?=\S)/i, "");
  text = text.replace(/\bpr\s*#?\s*(\d+)\b/gi, "PR#$1").replace(/\b([a-z]{2,6})-(\d+)\b/gi, (_, p, n) => `${p.toUpperCase()}-${n}`);
  const title = text.split(/\s+/).map((word) => word.split("-").map((part) => {
    if (!part) return part;
    if (ACRONYMS.has(part.toUpperCase()) || part.toLowerCase() === "prs") return part.toUpperCase() === "PRS" ? "PRs" : part.toUpperCase();
    if (/^(?:[A-Z0-9]{2,}|[A-Za-z]\d+[A-Za-z0-9]*)$/.test(part)) return part.toUpperCase();
    const lower = part.toLowerCase();
    if (["oauth", "macos", "ios"].includes(lower)) return ({ oauth: "OAuth", macos: "macOS", ios: "iOS" })[lower];
    if (/^[\p{L}\p{M}\d]+$/u.test(part)) {
      const first = [...part][0];
      return first.toLocaleUpperCase() + part.slice(first.length).toLocaleLowerCase();
    }
    return part;
  }).join("-")).join(" ");
  if (!title) return "";
  const prefix = ROLE_GLYPHS[role] ? `${ROLE_GLYPHS[role]} ` : "";
  const max = MAX_NAME - prefix.length;
  const words = [];
  for (const word of title.split(" ")) {
    const next = [...words, word].join(" ");
    if (next.length > max) break;
    words.push(word);
  }
  return words.length ? `${prefix}${words.join(" ")}` : "";
}

export function isAgyProgram(program) {
  const key = program?.key?.toLowerCase();
  const name = program?.name?.toLowerCase();
  return key === "antigravity" || key === "agy" || name === "antigravity" || name === "agy";
}

export function isClaudeProgram(program) {
  const key = program?.key?.toLowerCase();
  const name = program?.name?.toLowerCase();
  return key === "claude" || key === "claude-code" || name === "claude" || name === "claude code";
}

export function cleanAgentTitle(raw, program, folder) {
  if (typeof raw !== "string") return "";
  let title = raw.replace(/^[^\p{L}\p{N}]+/u, "").trim();
  title = title.replace(/^OC\s*\|\s*/i, "").replace(/^π\s*-\s*/i, "");
  if (folder) title = title.replace(new RegExp(`\\s+-\\s+${folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), "");
  if (!program?.key || program.key.toLowerCase() === "codex") title = title.replace(/\s+\|\s+[^|]+$/, "").trim();
  return title;
}

// info: { space, typed, role, panes: [{ program, shell, session, step, screen, folder, folderName, branch, title }] }
export function buildPrompt(info) {
  const lines = [`Space: ${flat(info.space)}`];
  if (info.role) lines.push(`Role: ${flat(info.role)}`);
  if (info.typed) lines.push(`Typed name: ${flat(info.typed)}`);
  if (info.current) lines.push(`Current name: ${flat(info.current)}`);
  for (const rej of [info.rejected, info.rejectedReply]) {
    if (!rej?.name) continue;
    const reason = flat(rej.reason ?? "failed the name check", 120);
    lines.push(`Rejected name: ${flat(rej.name)} (${reason})`);
  }
  if (info.otherNames?.length) {
    lines.push(`Other tabs: ${flat(info.otherNames.join(", "), 240)}`);
  }
  info.panes.forEach((p, i) => {
    const parts = [p.shell ? "shell" : flat(p.program)];
    if (p.session) parts.push(`session "${flat(p.session)}"`);
    else if (p.title) parts.push(`title "${flat(p.title)}"`);
    if (p.step) parts.push(`step "${flat(p.step)}"`);
    if (p.laneName) parts.push(`lane "${flat(p.laneName)}"`);
    if (p.laneOf) parts.push(`of "${flat(p.laneOf)}"`);
    if (p.laneNote) parts.push(`note "${flat(p.laneNote, 160)}"`);
    if (p.screen) parts.push(`screen "${flat(p.screen, 480)}"`);
    if (p.folder) parts.push(`folder ${flat(p.folder)}`);
    if (p.branch) parts.push(`branch ${flat(p.branch)}`);
    lines.push(`Pane ${i + 1}: ${parts.join(", ")}`);
  });
  return lines.join("\n");
}

export const FINGERPRINT_VERSION = "v3\n";

// What decides whether a tab is named again: the prompt without what changes while the task
// stays the same, or an agent going idle would cost the tab its name.
export function nameFingerprint(info) {
  return FINGERPRINT_VERSION + buildPrompt({
    ...info,
    current: null,
    rejected: null,
    rejectedReply: null,
    otherNames: null,
    panes: info.panes.map((p) => ({ ...p, status: null, step: null, laneState: null })),
  });
}

// Last resort: what the panes already say about themselves.
export function ruleName(info) {
  const names = info.panes.map((p) => p.session || (p.shell ? null : p.program)).filter(Boolean);
  let joined = [...new Set(names)].join(" · ");
  const anchor = info.panes.flatMap((p) => anchorsOf(p.laneNote))[0] ?? null;
  if (anchor && !anchorsOf(joined).length) joined = `${anchor} ${joined}`;
  joined ||= info.panes.find((p) => p.folderName)?.folderName ?? "";
  return formatTabName(joined, info.role);
}

function parseObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

// Only a reply that is JSON as a whole, or whose last `{` line is: nothing that
// could be quoted out of prompt or model text.
function strictJsonObject(stdout) {
  const text = stdout.trim();
  return parseObject(text) ?? parseObject(text.split("\n").reverse().find((l) => l.trim().startsWith("{")) ?? "");
}

// The JSON object a CLI printed, tolerating text around it; null when there is none.
function lastJsonObject(stdout) {
  const text = stdout.trim();
  return strictJsonObject(text) ?? parseObject(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
}

export function parseAgy(stdout) {
  const out = lastJsonObject(stdout);
  return out?.status === "SUCCESS" ? cleanReply(out.response) : "";
}

export function parseOpencode(stdout) {
  let text = "";
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev?.type === "text" && typeof ev.part?.text === "string") text = ev.part.text;
  }
  return cleanReply(text);
}

export function parseClaude(stdout) {
  const out = lastJsonObject(stdout);
  return out && !out.is_error ? cleanReply(out.result) : "";
}

export function isToolName(name, paneLaneNames) {
  const raw = String(name ?? "");
  const stripped = stripRoleGlyph(raw);
  if (stripped !== raw) return true; // role glyph prefix
  for (const lane of paneLaneNames ?? []) {
    if (typeof lane !== "string" || !lane) continue;
    if (raw === lane || stripped === lane || raw === `lane-${lane}`) return true;
  }
  return false;
}

// Did a person type this tab's name? `seen` is the name the mod saw on the
// previous render (undefined at first sight). A name that is not ours counts
// when it changed live (restart: the person's name stands for the rename
// window, whatever it is, even an earlier hint typed again), or when it is new
// at load and differs from what we last set. A name first seen at load and
// never owned is only stored as a hint (restart false). Tool names (lane slugs
// set by the terminal) are ignored so they don't cancel a running job.
export function typedName(tab, { owned, typed, seen, paneLaneNames }) {
  if (!tab.named || tab.name === owned) return null;
  const lanes = paneLaneNames ?? [];
  if (seen !== undefined && seen !== tab.name) {
    // Live rename: only the exact lane-<name> form is a tool rename.
    if (lanes.some((lane) => typeof lane === "string" && lane && tab.name === `lane-${lane}`)) return null;
    return { restart: true };
  }
  if (isToolName(tab.name, lanes)) return null;
  if (tab.name === typed) return null;
  return { restart: owned != null };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// agy keeps every call as a conversation; these are the paths keyed by its id,
// the dir under brain/ and annotations/<id>.pbtxt included, which hold the full
// prompt. agy's conversation_summaries.db keeps a row per call whose preview is
// the prompt's first line (the space name); it is left alone on purpose. The id
// feeds `rm -rf`, so it comes from a strict parse only.
export function agyConversationPaths(home, stdout) {
  const id = strictJsonObject(stdout)?.conversation_id;
  if (typeof id !== "string" || !UUID.test(id)) return [];
  const base = `${home}/.gemini/antigravity-cli`;
  return [
    ...[".db", ".db-wal", ".db-shm"].map((e) => `${base}/conversations/${id}${e}`),
    `${base}/presence/${id}.lock`,
    `${base}/brain/${id}`,
    `${base}/annotations/${id}.pbtxt`,
  ];
}

export function stripFrontmatter(md) {
  const m = md.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  return (m ? md.slice(m[0].length) : md).trim();
}

// The reply was unusable, as opposed to the namer failing to run.
class NoName extends Error {}

export function createNamer(env) {
  const failedUntil = new Map(); // namer or model id -> ms until it is tried again
  let rules = null;
  const dir = () => `${env.modDir()}/namer`;
  const config = () => env.config?.() ?? {};

  // after(result) runs on every finished process, ahead of the checks; it must not throw.
  async function run(command, args, timeout, parse, { after, on } = {}) {
    const r = await env.exec(command, args, on ? { on, timeout } : { cwd: dir(), timeout });
    await after?.(r);
    if (r.code !== 0) throw new Error(`exit ${r.code}`);
    const name = parse(r.stdout);
    if (!name) throw new NoName("no name");
    return name;
  }

  async function forgetConversation(r) {
    const paths = agyConversationPaths(env.home(), r.stdout);
    if (!paths.length) {
      if (r.code === 0) env.log?.("agy conversation id not found; files kept");
      return;
    }
    try {
      await env.exec("rm", ["-rf", "--", ...paths], { timeout: 5000 });
    } catch (e) {
      env.log?.(`agy conversation not deleted: ${e?.message ?? e}`);
    }
  }

  // agy reports its own failures (auth, quota) as a status in JSON with exit 0.
  function parseAgyOrFail(stdout) {
    const name = parseAgy(stdout);
    if (!name && lastJsonObject(stdout)?.status !== "SUCCESS") throw new Error("agy status not SUCCESS");
    return name;
  }

  const agy = (prompt) =>
    run(
      "env",
      [...AGY_ENV, "agy", "--agent", "tab-namer", "--model", config().agy_model || AGY_MODEL, "--disable-slash-commands", "--print-timeout", "40s",
        "--output-format", "json", "-p", prompt],
      45000,
      parseAgyOrFail,
      { after: forgetConversation },
    );

  const cooling = (id) => (failedUntil.get(id) ?? 0) > env.now();
  const cool = (id) => failedUntil.set(id, env.now() + MODEL_FAILED_MS);

  async function freeModels() {
    const file = config().opencode_free_models_file || ".local/state/hierarchical-implementation/free-models.json";
    const path = file.startsWith("/") ? file : `${env.home()}/${file}`;
    const text = await env.readTextFile(path);
    const models = JSON.parse(text ?? "{}").models ?? {};
    const nowSec = env.now() / 1000;
    return Object.entries(models)
      .filter(([id, m]) => (m?.cooldown_until ?? 0) <= nowSec && !cooling(id))
      .sort(([, a], [, b]) => (b?.last_ok ?? 0) - (a?.last_ok ?? 0))
      .map(([id]) => id)
      .slice(0, FREE_MODELS_TRIED);
  }

  async function opencode(prompt) {
    const configured = config().opencode_models ?? [];
    const models = configured.length ? configured.filter((id) => id && !cooling(id)) : await freeModels();
    for (const model of models) {
      try {
        return await run("env", [...OPENCODE_ENV(dir()), "opencode", "run", "--standalone", "--agent", "tab-namer",
          "--title", "tab-namer", "-m", model, "--format", "json", prompt], 40000, parseOpencode);
      } catch (e) {
        if (!(e instanceof NoName)) cool(model);
      }
    }
    throw new Error("no free model answered");
  }

  async function claude(prompt, on) {
    rules ??= stripFrontmatter((await env.readTextFile(`${dir()}/.agents/agents/tab-namer.md`)) ?? "");
    if (!rules) throw new Error("no rules");
    return run(
      "claude",
      ["-p", "--safe-mode", "--tools", "", "--strict-mcp-config", "--no-chrome", "--no-session-persistence",
        "--setting-sources", "", "--settings", '{"disableAllHooks":true}',
        "--model", config().claude_model || "haiku", "--output-format", "json",
        "--system-prompt", rules, prompt],
      45000,
      parseClaude,
      { on },
    );
  }

  const chain = [["agy", agy], ["opencode", opencode], ["claude", claude]];
  const namers = Object.fromEntries(chain);

  // fallback: the rule namer's result, computed by the caller from the same info.
  return async function inferName(prompt, fallback, { on } = {}) {
    const order = (config().namers ?? chain.map(([by]) => by)).filter((by) => Object.hasOwn(namers, by));
    for (const by of order) {
      const namer = namers[by];
      if (cooling(by)) continue;
      try {
        return { name: await namer(prompt), by };
      } catch (e) {
        // A rejected reply may be a one-off; only a namer that fails to run is benched.
        // opencode cools per model (again only for a failed run), so the rest stay available.
        if (!(e instanceof NoName) && by !== "opencode") cool(by);
      }
    }
    if (on && order.length) {
      const by = `${on}:claude`;
      if (!cooling(by)) {
        try {
          return { name: await claude(prompt, on), by };
        } catch (e) {
          if (!(e instanceof NoName)) cool(by);
        }
      }
    }
    return { name: fallback, by: "rule" };
  };
}
