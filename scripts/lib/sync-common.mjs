// Shared deterministic report, work-order, write and git helpers for the sync
// and release scripts. Node built-ins only.
import { spawnSync } from "node:child_process";
import {
  chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

export const EXIT = { OK: 0, PENDING: 1, ERROR: 2 };

export const ITEM_KINDS = [
  "baseline", "dependency", "fork", "version", "legal", "test", "live", "docs",
];

export const ITEM_STATUSES = [
  "ok", "pending", "missing", "blocked", "unverified", "deferred", "waived", "failed",
];

const NON_BLOCKING = new Set(["ok", "deferred", "waived"]);
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort(compare)) out[key] = sortKeys(value[key]);
    return out;
  }
  return value;
}

export function stableStringify(value, { space = 2 } = {}) {
  return `${JSON.stringify(sortKeys(value), null, space)}\n`;
}

export function readJson(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    throw new Error(`cannot read ${file}: ${err.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`invalid JSON in ${file}: ${err.message}`);
  }
}

export function stableId(...parts) {
  return parts
    .filter((part) => part !== undefined && part !== null && String(part) !== "")
    .map((part) => String(part).trim().toLowerCase()
      .replace(/\s+/g, "-")
      .replace(/[^a-z0-9_.:-]+/g, "-")
      .replace(/^-+|-+$/g, ""))
    .filter(Boolean)
    .join(".");
}

function uniqueSorted(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  const out = [];
  for (const entry of value) {
    if (typeof entry !== "string") throw new Error(`${label} entries must be strings`);
    if (entry) out.push(entry);
  }
  return [...new Set(out)].sort(compare);
}

export function createItem(input = {}) {
  const {
    id,
    kind,
    status = "pending",
    classification,
    upstreamRef = {},
    affectedPackFiles = [],
    evidence = [],
    suggestedAction = "",
    acceptance = [],
    applyable = false,
  } = input;
  if (typeof id !== "string" || !id) throw new Error("item id is required");
  if (!ITEM_KINDS.includes(kind)) throw new Error(`item ${id}: unknown kind ${kind}`);
  if (!ITEM_STATUSES.includes(status)) throw new Error(`item ${id}: unknown status ${status}`);
  if (classification !== undefined && typeof classification !== "string") {
    throw new Error(`item ${id}: classification must be a string`);
  }
  if (!upstreamRef || typeof upstreamRef !== "object" || Array.isArray(upstreamRef)) {
    throw new Error(`item ${id}: upstreamRef must be an object`);
  }
  if (typeof suggestedAction !== "string") throw new Error(`item ${id}: suggestedAction must be a string`);
  const checks = uniqueSorted(acceptance, `item ${id}: acceptance`);
  if (checks.length === 0) throw new Error(`item ${id}: acceptance must contain at least one check`);
  const item = {
    id,
    kind,
    status,
    upstreamRef: sortKeys(upstreamRef),
    affectedPackFiles: uniqueSorted(affectedPackFiles, `item ${id}: affectedPackFiles`),
    evidence: uniqueSorted(evidence, `item ${id}: evidence`),
    suggestedAction,
    acceptance: checks,
    applyable: Boolean(applyable),
  };
  if (classification !== undefined) item.classification = classification;
  return item;
}

export function validateItem(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("item must be an object");
  const required = [
    "id", "kind", "status", "upstreamRef", "affectedPackFiles",
    "evidence", "suggestedAction", "acceptance", "applyable",
  ];
  for (const key of required) {
    if (!(key in item)) throw new Error(`item ${item.id ?? "?"}: missing ${key}`);
  }
  const normalized = createItem(item);
  const expected = { ...item };
  if (expected.classification === undefined) delete expected.classification;
  if (stableStringify(normalized) !== stableStringify(expected)) {
    throw new Error(`item ${item.id}: fields are not normalized`);
  }
  return true;
}

export function createReport({ title = "Report", command = "", items = [], metadata = {} } = {}) {
  if (typeof title !== "string" || !title) throw new Error("report title is required");
  if (!Array.isArray(items)) throw new Error("report items must be an array");
  const normalized = items.map(createItem).sort((a, b) => compare(a.id, b.id));
  const seen = new Set();
  for (const item of normalized) {
    if (seen.has(item.id)) throw new Error(`duplicate report item id: ${item.id}`);
    seen.add(item.id);
  }
  const summary = {};
  for (const item of normalized) summary[item.status] = (summary[item.status] ?? 0) + 1;
  return {
    schema: 1,
    title,
    command: String(command ?? ""),
    items: normalized,
    summary: sortKeys(summary),
    metadata: sortKeys(metadata && typeof metadata === "object" ? metadata : {}),
  };
}

export function computeExitCode(reportOrItems) {
  const items = Array.isArray(reportOrItems) ? reportOrItems : reportOrItems?.items ?? [];
  return items.some((item) => !NON_BLOCKING.has(item.status)) ? EXIT.PENDING : EXIT.OK;
}

export function createWorkOrder(report) {
  return {
    schema: 1,
    title: report.title,
    command: report.command ?? "",
    items: report.items,
    summary: report.summary,
  };
}

function renderRef(ref) {
  const keys = Object.keys(ref ?? {});
  if (keys.length === 0) return "—";
  return keys.map((key) => `${key}=${ref[key]}`).join(" ");
}

function renderList(values) {
  return values.length === 0 ? "—" : values.join("; ");
}

function renderItems(report) {
  const lines = [];
  for (const item of report.items) {
    lines.push(`## ${item.id} — ${item.status} (${item.kind})`, "");
    lines.push(`- Upstream: ${renderRef(item.upstreamRef)}`);
    lines.push(`- Files: ${renderList(item.affectedPackFiles)}`);
    lines.push(`- Evidence: ${renderList(item.evidence)}`);
    lines.push(`- Action: ${item.suggestedAction || "—"}`);
    lines.push(`- Acceptance: ${renderList(item.acceptance)}`);
    if (item.applyable) lines.push("- Applyable: yes");
    lines.push("");
  }
  return lines;
}

export function renderReportMarkdown(report) {
  const lines = [`# ${report.title}`, ""];
  if (report.command) lines.push(`Command: \`${report.command}\``, "");
  const counts = Object.keys(report.summary ?? {}).sort(compare)
    .map((status) => `${status}: ${report.summary[status]}`);
  lines.push(`Summary: ${counts.length ? counts.join(", ") : "no items"}`, "");
  lines.push(...renderItems(report));
  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderWorkOrderMarkdown(report) {
  const workOrder = createWorkOrder(report);
  return renderReportMarkdown({ ...workOrder, title: `Work order: ${report.title}` });
}

let tempSeq = 0;

export function writeFileAtomic(file, data, { mode } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${++tempSeq}`;
  try {
    writeFileSync(tmp, data);
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function writeJsonAtomic(file, value, { space = 2 } = {}) {
  writeFileAtomic(file, stableStringify(value, { space }));
}

export function formatCommand(command, args = []) {
  const parts = [command, ...args].map((part) => {
    const text = String(part);
    return /^[A-Za-z0-9_./:=@+-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
  });
  return parts.join(" ");
}

export function runCommand(command, args = [], { cwd, env, input, timeout } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env: env ?? process.env,
    input,
    timeout,
    encoding: "utf8",
  });
  const error = result.error
    ? { code: result.error.code ?? "ERROR", message: result.error.message }
    : null;
  return {
    command: formatCommand(command, args),
    exitCode: typeof result.status === "number" ? result.status : null,
    signal: result.signal ?? null,
    ok: !error && result.status === 0,
    error,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

export function isMissingCommand(result) {
  return result?.error?.code === "ENOENT";
}

export function gitStatus(root) {
  const result = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: root,
    encoding: "utf8",
  });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message || (result.stderr || "").trim() || "git status failed";
    throw new Error(`cannot read git status: ${detail}`);
  }
  return result.stdout.split("\n").filter(Boolean).map((line) => ({
    code: line.slice(0, 2),
    path: line.slice(3),
  }));
}

function statusPaths(entry) {
  if (!entry.path.includes(" -> ")) return [entry.path];
  return entry.path.split(" -> ").map((part) => part.replace(/^"|"$/g, ""));
}

export function assertCleanTree(root, { allow = [] } = {}) {
  const allowed = allow.map((path) => String(path).replace(/\/+$/, ""));
  const dirty = gitStatus(root).filter((entry) => {
    const paths = statusPaths(entry);
    return !paths.some((path) => allowed.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)));
  });
  if (dirty.length > 0) {
    const err = new Error(`working tree is not clean:\n${dirty.map((entry) => `  ${entry.code} ${entry.path}`).join("\n")}`);
    err.code = "DIRTY_TREE";
    throw err;
  }
  return true;
}
