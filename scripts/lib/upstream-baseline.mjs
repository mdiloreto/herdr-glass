// Normalized Herdr App baseline analysis, pack classification and safe key
// adoption. Reads never mutate the pack; snapshot and apply are explicit.
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import {
  createItem, createReport, readJson, sortKeys, stableStringify,
  writeFileAtomic, writeJsonAtomic,
} from "./sync-common.mjs";
import { fetchPinnedCheckout, resolveRef } from "./git-pin.mjs";

export const BASELINE_SCHEMA_VERSION = 1;
export const BASELINE_DIR = "sync/baselines";
export const PACK_LAYOUT = "layouts/glass-insights.json";
export const REPO_DEFAULT = "herdrdev/herdr-app";

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const SHA_RE = /^[0-9a-f]{40}$/;
const BLOCKING = new Set(["missing", "pending", "blocked", "unverified", "failed"]);
const RELEVANT_API = [
  "layout", "layoutOptions", "layouts", "panes", "PaneInfo", "PaneScroll",
  "keys", "settings", "props", "shared", "setShared", "commands",
  "openOverlay", "closeOverlay", "notify", "theme", "themes", "terminalRows",
  "agents", "spaces", "LinkClick", "HandleLink", "watchFolder",
];

function runtimeError(message) {
  const err = new Error(message);
  err.exitCode = 2;
  return err;
}

function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(value ?? ""));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function versionNewer(version, floor) {
  const a = parseVersion(version);
  const b = parseVersion(floor);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

function featureVersion(feature) {
  const match = /^feature\.changelog\.(\d+(?:\.\d+)*)\./.exec(feature.id);
  return match ? match[1] : null;
}

// Baseline-vs-pack feature checklist: only CHANGELOG features newer than the
// pack layout's cloned_from.version. Historical CHANGELOG bullets and doc/API
// references stay in the snapshot as evidence, not as blocking items.
function featureInChecklist(feature, cloneVersion) {
  const version = featureVersion(feature);
  if (!version) return false;
  if (!parseVersion(cloneVersion)) return true;
  return versionNewer(version, cloneVersion);
}

function insideRoot(root, target) {
  const base = resolve(root) + sep;
  const abs = resolve(target);
  return abs === resolve(root) || abs.startsWith(base);
}

// ---- data sources ---------------------------------------------------------

export function createFsSource(dir) {
  const root = resolve(dir);
  const listCache = new Map();
  const compareEntries = (a, b) => compare(a.name, b.name);
  return {
    kind: "fs",
    root,
    list(prefix = "") {
      const normalized = prefix.replace(/\/+$/, "");
      if (listCache.has(normalized)) return listCache.get(normalized);
      const out = [];
      const walk = (abs, rel) => {
        let entries;
        try {
          entries = readdirSync(abs, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort(compareEntries);
        for (const entry of entries) {
          const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
          if (entry.isDirectory()) walk(join(abs, entry.name), nextRel);
          else if (entry.isFile()) out.push(nextRel);
        }
      };
      const start = normalized ? join(root, normalized) : root;
      walk(start, normalized);
      out.sort(compare);
      listCache.set(normalized, out);
      return out;
    },
    exists(rel) {
      try {
        return statSync(join(root, rel)).isFile();
      } catch {
        return false;
      }
    },
    read(rel) {
      return readFileSync(join(root, rel));
    },
  };
}

function gitBuffer(root, args) {
  try {
    return execFileSync("git", args, {
      cwd: root,
      maxBuffer: 128 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const detail = (err.stderr ? err.stderr.toString() : err.message || "").trim();
    throw new Error(`git ${args[0]} failed${detail ? `: ${detail.split("\n").slice(-2).join(" ")}` : ""}`);
  }
}

export function createGitSource(repoDir, commit) {
  const root = resolve(repoDir);
  if (!SHA_RE.test(commit ?? "")) throw new Error(`bad commit: ${commit}`);
  gitBuffer(root, ["cat-file", "-e", `${commit}^{commit}`]);
  return {
    kind: "git",
    root,
    commit,
    list(prefix = "") {
      const args = ["ls-tree", "-r", "--name-only", commit];
      if (prefix) args.push("--", prefix.replace(/\/+$/, ""));
      return gitBuffer(root, args).toString("utf8").split(/\r?\n/).filter(Boolean).sort(compare);
    },
    exists(rel) {
      try {
        gitBuffer(root, ["cat-file", "-e", `${commit}:${rel}`]);
        return true;
      } catch {
        return false;
      }
    },
    read(rel) {
      return gitBuffer(root, ["show", `${commit}:${rel}`]);
    },
  };
}

// ---- normalization --------------------------------------------------------

function plainText(text) {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function slugify(text, max = 56) {
  const slug = String(text).toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
  return slug || "item";
}

function normalizeKeysFile(value) {
  const out = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [section, bindings] of Object.entries(value)) {
    if (bindings && typeof bindings === "object" && !Array.isArray(bindings)) {
      out[section] = sortKeys({ ...bindings });
    }
  }
  return sortKeys(out);
}

function normalizeOption(opt) {
  const out = { kind: opt.kind, label: opt.label, default: opt.default };
  if (opt.description !== undefined) out.description = opt.description;
  if (opt.choices !== undefined) {
    out.choices = (opt.choices ?? []).map((choice) => ({ value: choice.value, label: choice.label }));
  }
  if (opt.set && typeof opt.set === "object" && !Array.isArray(opt.set)) {
    const targets = new Set();
    for (const patch of Object.values(opt.set)) {
      if (patch && typeof patch === "object" && !Array.isArray(patch)) {
        for (const target of Object.keys(patch)) targets.add(target);
      }
    }
    out.setTargets = [...targets].sort(compare);
    out.setValues = Object.keys(opt.set).sort(compare);
  }
  return sortKeys(out);
}

function optionMetadata(option) {
  const normalized = normalizeOption(option);
  delete normalized.setTargets;
  delete normalized.setValues;
  return normalized;
}

function optionSetTargets(option) {
  return normalizeOption(option).setTargets ?? [];
}

const PANE_FEATURES = [
  ["pane_gap", "gap"],
  ["pane_border", "border"],
  ["pane_focus", "focus"],
  ["pane_background", "background"],
  ["pane_lone", "lone"],
  ["veil", "veil"],
  ["focus_lone", "focus_lone"],
  ["pane_corners", "corners"],
  ["pane_header", "header"],
];

function normalizeSchema(layout) {
  const nodeFields = new Map();
  const features = {};
  const addField = (type, keys) => {
    if (!nodeFields.has(type)) nodeFields.set(type, new Set());
    for (const key of keys) nodeFields.get(type).add(key);
  };
  const record = (key, path, sample) => {
    if (!(key in features)) features[key] = sortKeys({ path, sample: sample ?? null });
  };
  const walk = (value, path) => {
    if (Array.isArray(value)) {
      value.forEach((entry, index) => walk(entry, `${path}[${index}]`));
      return;
    }
    if (!value || typeof value !== "object") return;
    if (typeof value.type === "string" && ("id" in value || "children" in value || "content" in value)) {
      addField(value.type, Object.keys(value));
    }
    if (Object.prototype.hasOwnProperty.call(value, "corners")) record("corners", `${path}.corners`, value.corners);
    if (Object.prototype.hasOwnProperty.call(value, "divider")) record("divider", `${path}.divider`, value.divider);
    if (Object.prototype.hasOwnProperty.call(value, "padding")) record("padding", `${path}.padding`, value.padding);
    if (Object.prototype.hasOwnProperty.call(value, "hidden")) record("hidden", `${path}.hidden`, value.hidden);
    if (Object.prototype.hasOwnProperty.call(value, "window_drag")) record("window_drag", `${path}.window_drag`, value.window_drag);
    if (Object.prototype.hasOwnProperty.call(value, "resizable")) record("resizable", `${path}.resizable`, value.resizable);
    if ((value.min !== undefined || value.max !== undefined) && !("min_max" in features)) {
      record("min_max", path, { min: value.min ?? null, max: value.max ?? null });
    }
    if (value.type === "stack" && Object.prototype.hasOwnProperty.call(value, "active")) {
      record("stack_active", `${path}.active`, value.active);
    }
    if (value.content && typeof value.content === "object"
      && value.content.pane && typeof value.content.pane === "object") {
      const pane = value.content.pane;
      const panePath = `${path}.content.pane`;
      record("pane_frame", `${path}.content`, { tab: value.content.tab ?? null, header: Boolean(pane.header) });
      for (const [featureKey, paneKey] of PANE_FEATURES) {
        if (Object.prototype.hasOwnProperty.call(pane, paneKey)) {
          record(featureKey, `${panePath}.${paneKey}`, pane[paneKey]);
        }
      }
      if (pane.header && typeof pane.header === "object"
        && Object.prototype.hasOwnProperty.call(pane.header, "program_background")) {
        record("program_background", `${panePath}.header.program_background`, pane.header.program_background);
      }
    }
    for (const key of Object.keys(value).sort(compare)) {
      walk(value[key], path ? `${path}.${key}` : key);
    }
  };
  walk(layout, "root");
  const fieldsOut = {};
  for (const type of [...nodeFields.keys()].sort(compare)) {
    fieldsOut[type] = [...nodeFields.get(type)].sort(compare);
  }
  return sortKeys({ nodeFields: fieldsOut, features });
}

function normalizeLayout(main) {
  const root = {};
  for (const key of Object.keys(main).sort(compare)) {
    if (["children", "options", "preview"].includes(key)) continue;
    root[key] = main[key];
  }
  const options = {};
  for (const [name, option] of Object.entries(main.options ?? {}).sort(([a], [b]) => compare(a, b))) {
    options[name] = normalizeOption(option);
  }
  return sortKeys({
    root,
    options,
    preview: main.preview ?? null,
    schema: normalizeSchema(main),
  });
}

function inventoryMods(source) {
  const files = source.list("defaults/mods");
  const prefix = "defaults/mods/";
  const byMod = new Map();
  for (const file of files) {
    if (!file.startsWith(prefix)) continue;
    const rest = file.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash <= 0) continue;
    const id = rest.slice(0, slash);
    const path = rest.slice(slash + 1);
    const sha256 = crypto.createHash("sha256").update(source.read(file)).digest("hex");
    if (!byMod.has(id)) byMod.set(id, []);
    byMod.get(id).push({ path, sha256 });
  }
  return [...byMod.entries()]
    .sort(([a], [b]) => compare(a, b))
    .map(([id, entries]) => ({
      id,
      files: entries.sort((a, b) => compare(a.path, b.path)),
    }));
}

function extractFeatures(source) {
  const features = [];
  const usedIds = new Map();
  const push = (id, ref, summary) => {
    const count = usedIds.get(id) ?? 0;
    usedIds.set(id, count + 1);
    const uniqueId = count === 0 ? id : `${id}-${count + 1}`;
    features.push({ id: uniqueId, ref, summary });
  };

  if (source.exists("CHANGELOG.md")) {
    const lines = source.read("CHANGELOG.md").toString("utf8").split(/\r?\n/);
    let version = null;
    let section = null;
    for (const line of lines) {
      const versionMatch = /^## \[([^\]]+)\]/.exec(line);
      if (versionMatch) {
        version = versionMatch[1];
        section = null;
        continue;
      }
      const sectionMatch = /^### (\w+)/.exec(line);
      if (sectionMatch) {
        section = sectionMatch[1];
        continue;
      }
      const bullet = /^- (.+)$/.exec(line);
      if (!bullet || !version || section !== "New") continue;
      const summary = plainText(bullet[1]);
      if (!summary) continue;
      push(`feature.changelog.${version}.${slugify(summary)}`, `CHANGELOG.md#${version}`, summary);
    }
  }

  if (source.exists("defaults/AGENTS.md")) {
    const lines = source.read("defaults/AGENTS.md").toString("utf8").split(/\r?\n/);
    const selected = /layout|look|pane|keys|mods|mod author|link handler|check before/i;
    for (const line of lines) {
      const heading = /^(#{2,3}) (.+)$/.exec(line);
      if (!heading) continue;
      const title = plainText(heading[2]);
      if (!selected.test(title)) continue;
      push(`feature.agents.${slugify(title, 48)}`, `defaults/AGENTS.md#${slugify(title, 80)}`, title);
    }
  }

  if (source.exists("defaults/herdr.d.ts")) {
    const lines = source.read("defaults/herdr.d.ts").toString("utf8").split(/\r?\n/);
    for (const line of lines) {
      const match = /^export (?:async )?(?:function|const|interface|type|class) (\w+)/.exec(line);
      if (!match || !RELEVANT_API.includes(match[1])) continue;
      push(`feature.api.${match[1]}`, `defaults/herdr.d.ts#${match[1]}`, plainText(line).slice(0, 200));
    }
  }

  return features.sort((a, b) => compare(a.id, b.id));
}

export function analyzeHerdrApp(source, { repo = REPO_DEFAULT, tag, commit } = {}) {
  void repo;
  if (!tag || !commit) throw new Error("tag and commit are required to analyze a Herdr App checkout");
  if (!source.exists("defaults/layouts/main.json")) {
    throw runtimeError("Herdr App checkout is missing defaults/layouts/main.json");
  }
  const main = JSON.parse(source.read("defaults/layouts/main.json").toString("utf8"));
  const keys = {
    default: normalizeKeysFile(source.exists("defaults/keys.json") ? JSON.parse(source.read("defaults/keys.json").toString("utf8")) : {}),
    macos: normalizeKeysFile(source.exists("defaults/keys.macos.json") ? JSON.parse(source.read("defaults/keys.macos.json").toString("utf8")) : {}),
  };
  return sortKeys({
    schemaVersion: BASELINE_SCHEMA_VERSION,
    herdrApp: { tag, commit },
    layout: normalizeLayout(main),
    keys,
    mods: inventoryMods(source),
    features: extractFeatures(source),
  });
}

// ---- manifests, baselines and dispositions --------------------------------

export function loadHerdrAppManifest(root) {
  let raw;
  try {
    raw = readJson(join(root, "sync", "herdr-app.json"));
  } catch (err) {
    throw runtimeError(`sync/herdr-app.json: ${err.message}`);
  }
  const pin = raw?.herdrApp;
  if (raw?.schema !== 1 || !pin || typeof pin !== "object"
    || typeof pin.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(pin.repo)
    || typeof pin.tag !== "string" || !pin.tag
    || !SHA_RE.test(pin.commit ?? "")) {
    throw runtimeError("sync/herdr-app.json must contain schema 1 and herdrApp { repo, tag, commit }");
  }
  return { repo: pin.repo, tag: pin.tag, commit: pin.commit };
}

export function baselinePath(root, tag) {
  return join(root, BASELINE_DIR, `${tag}.json`);
}

export function loadPinnedBaseline(root, manifest = loadHerdrAppManifest(root)) {
  const file = baselinePath(root, manifest.tag);
  if (!existsSync(file)) {
    throw runtimeError(`pinned baseline ${BASELINE_DIR}/${manifest.tag}.json is missing; run "node scripts/upstream.mjs snapshot" to generate it`);
  }
  let baseline;
  try {
    baseline = readJson(file);
  } catch (err) {
    throw runtimeError(`pinned baseline ${BASELINE_DIR}/${manifest.tag}.json is unreadable: ${err.message}`);
  }
  if (baseline?.schemaVersion !== BASELINE_SCHEMA_VERSION) {
    throw runtimeError(`pinned baseline ${BASELINE_DIR}/${manifest.tag}.json has unsupported schemaVersion ${baseline?.schemaVersion}`);
  }
  if (baseline.herdrApp?.tag !== manifest.tag || baseline.herdrApp?.commit !== manifest.commit) {
    throw runtimeError(`pinned baseline ${BASELINE_DIR}/${manifest.tag}.json does not match sync/herdr-app.json; rerun "node scripts/upstream.mjs snapshot"`);
  }
  return baseline;
}

export function loadDispositions(root) {
  const file = join(root, "sync", "dispositions.json");
  if (!existsSync(file)) return {};
  const data = readJson(file);
  if (!data || typeof data !== "object" || Array.isArray(data)
    || data.schema !== 1 || !data.items || typeof data.items !== "object" || Array.isArray(data.items)) {
    throw runtimeError("sync/dispositions.json must be { schema: 1, items: {} }");
  }
  return data.items;
}

export function loadShippedModMap(root) {
  const file = join(root, "sync", "shipped-mod-map.json");
  if (!existsSync(file)) throw runtimeError("sync/shipped-mod-map.json is missing");
  const data = readJson(file);
  if (!data || typeof data !== "object" || data.schema !== 1
    || !data.shipped || typeof data.shipped !== "object" || Array.isArray(data.shipped)) {
    throw runtimeError("sync/shipped-mod-map.json must be { schema: 1, shipped: {} }");
  }
  return data.shipped;
}

export async function createSnapshot({ root, appDir = null, out = null } = {}) {
  const manifest = loadHerdrAppManifest(root);
  let source;
  let cleanup = () => {};
  if (appDir) {
    const appRoot = resolve(root, appDir);
    if (existsSync(join(appRoot, ".git"))) {
      try {
        execFileSync("git", ["-C", appRoot, "cat-file", "-e", `${manifest.commit}^{commit}`], {
          stdio: ["ignore", "ignore", "ignore"],
        });
      } catch {
        throw runtimeError(`pinned commit ${manifest.commit} (${manifest.tag}) was not found in ${appRoot}`);
      }
      source = createGitSource(appRoot, manifest.commit);
    } else {
      if (!existsSync(join(appRoot, "defaults", "layouts", "main.json"))) {
        throw runtimeError(`${appRoot} does not look like a Herdr App checkout (missing defaults/layouts/main.json)`);
      }
      source = createFsSource(appRoot);
    }
  } else {
    const fetched = fetchPinnedCheckout({ repo: manifest.repo, commit: manifest.commit, prefix: "upstream-baseline-" });
    source = createFsSource(fetched.checkout);
    cleanup = fetched.cleanup;
  }
  try {
    const baseline = analyzeHerdrApp(source, {
      repo: manifest.repo, tag: manifest.tag, commit: manifest.commit,
    });
    const data = stableStringify(baseline);
    const file = out ? resolve(root, out) : baselinePath(root, manifest.tag);
    writeFileAtomic(file, data);
    return { baseline, file, data };
  } finally {
    cleanup();
  }
}

export async function loadCandidateBaseline({
  root, manifest, candidate, offline = false, appDir = null,
}) {
  const safe = String(candidate).replace(/[^A-Za-z0-9_.-]+/g, "_");
  for (const dir of [BASELINE_DIR, ".herdr-glass/baselines"]) {
    const file = join(root, dir, `${safe}.json`);
    if (existsSync(file)) {
      const baseline = readJson(file);
      if (baseline?.schemaVersion !== BASELINE_SCHEMA_VERSION) {
        throw runtimeError(`cached baseline ${dir}/${safe}.json has unsupported schemaVersion ${baseline?.schemaVersion}`);
      }
      return baseline;
    }
  }
  if (candidate === manifest.tag || candidate === manifest.commit) {
    return loadPinnedBaseline(root, manifest);
  }
  if (offline) {
    throw runtimeError(`candidate baseline for ${candidate} is not cached and --offline was requested; omit --offline or provide ${BASELINE_DIR}/${safe}.json`);
  }
  if (appDir) {
    const appRoot = resolve(root, appDir);
    if (existsSync(join(appRoot, ".git"))) {
      let commit;
      try {
        commit = execFileSync("git", ["-C", appRoot, "rev-parse", `${candidate}^{commit}`], {
          encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
        }).trim();
      } catch {
        throw runtimeError(`candidate ${candidate} was not found in ${appRoot}`);
      }
      return analyzeHerdrApp(createGitSource(appRoot, commit), {
        repo: manifest.repo, tag: candidate, commit,
      });
    }
    throw runtimeError(`--candidate ${candidate} needs a git --app-dir or a cached ${BASELINE_DIR}/${safe}.json`);
  }
  const commit = SHA_RE.test(candidate)
    ? candidate
    : resolveRef({ repo: manifest.repo, ref: candidate });
  const fetched = fetchPinnedCheckout({ repo: manifest.repo, commit, prefix: "upstream-baseline-" });
  try {
    return analyzeHerdrApp(createFsSource(fetched.checkout), {
      repo: manifest.repo, tag: candidate, commit,
    });
  } finally {
    fetched.cleanup();
  }
}

// ---- classification -------------------------------------------------------

function collectNodeIds(layout) {
  const ids = new Set();
  const walk = (value) => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (typeof value.id === "string") ids.add(value.id);
    for (const entry of Object.values(value)) walk(entry);
  };
  walk(layout);
  return ids;
}

function finalizeItem(base, dispositions, targetCommit) {
  const disposition = dispositions?.[base.id];
  let classification = base.classification;
  let status = base.status;
  const evidence = [...(base.evidence ?? [])];
  let suggestedAction = base.suggestedAction ?? "";
  let dispositionApplied = false;
  if (disposition) {
    if (disposition.status === "deliberately-different") {
      if (base.scopeToChange && disposition.reviewedCommit
        && disposition.reviewedCommit !== targetCommit) {
        evidence.push(`disposition deliberately-different reviewedCommit ${disposition.reviewedCommit} does not match ${targetCommit}`);
      } else {
        evidence.push(`disposition: deliberately-different — ${disposition.rationale}`);
        for (const entry of disposition.evidence ?? []) evidence.push(`evidence: ${entry}`);
        if (disposition.reviewedCommit) evidence.push(`reviewedCommit: ${disposition.reviewedCommit}`);
        classification = "deliberately-different";
        status = "ok";
        dispositionApplied = true;
        suggestedAction = "Recorded deliberately-different; no port required.";
      }
    } else if (disposition.status === "deferred") {
      if (disposition.reviewedCommit !== targetCommit) {
        evidence.push(`deferred disposition reviewedCommit ${disposition.reviewedCommit} does not match current baseline ${targetCommit}`);
      } else {
        evidence.push(`disposition: deferred — ${disposition.rationale}`, `reviewedCommit: ${disposition.reviewedCommit}`);
        classification = "pending-review";
        status = "deferred";
        dispositionApplied = true;
        suggestedAction = `Deferred at ${disposition.reviewedCommit}; review again later.`;
      }
    } else if (disposition.status === "adopted") {
      const canAdopt = (base.actualMatch === true || base.allowEvidenceAdoption === true)
        && Array.isArray(disposition.evidence) && disposition.evidence.length > 0;
      if (canAdopt) {
        evidence.push(`disposition: adopted — ${disposition.rationale ?? "recorded adopted"}`);
        for (const entry of disposition.evidence ?? []) evidence.push(`evidence: ${entry}`);
        classification = "adopted";
        status = "ok";
        dispositionApplied = true;
      } else {
        evidence.push(`disposition adopted requires actual match or verified evidence; pack does not satisfy ${base.id}`);
      }
    }
  }
  return createItem({
    id: base.id,
    kind: "baseline",
    status,
    classification,
    upstreamRef: base.upstreamRef ?? {},
    affectedPackFiles: base.affectedPackFiles ?? [],
    evidence,
    suggestedAction,
    acceptance: base.acceptance,
    applyable: Boolean(base.applyable) && !dispositionApplied && status === "missing",
  });
}

function baselineMeta(baseline, repo) {
  return {
    repo,
    tag: baseline.herdrApp.tag,
    commit: baseline.herdrApp.commit,
  };
}

function upstreamRefFor(meta, path, extra = {}) {
  return sortKeys({ repo: meta.repo, tag: meta.tag, commit: meta.commit, path, ...extra });
}

function packModFiles(root, modIds) {
  const out = [];
  for (const id of modIds) {
    const rel = `mods/${id}`;
    if (existsSync(join(root, rel))) out.push(rel);
  }
  return out;
}

export function comparePackToBaseline({
  root, baseline, dispositions = {}, shippedModMap, repo = REPO_DEFAULT,
}) {
  const meta = baselineMeta(baseline, repo);
  const layoutFile = join(root, PACK_LAYOUT);
  if (!existsSync(layoutFile)) throw runtimeError(`${PACK_LAYOUT} is missing`);
  const packLayout = readJson(layoutFile);
  const fragmentFile = join(root, "keys.fragment.json");
  const fragment = existsSync(fragmentFile) ? readJson(fragmentFile) : {};
  const map = shippedModMap ?? loadShippedModMap(root);
  const packFeatures = normalizeSchema(packLayout).features ?? {};
  const packNodeIds = collectNodeIds(packLayout);
  const sourcePath = "defaults/layouts/main.json";
  const items = [];
  const add = (base) => items.push(finalizeItem(base, dispositions, meta.commit));

  // Root schema fields (presence; values are evidence and glass look is explicit).
  for (const field of Object.keys(baseline.layout?.root ?? {}).sort(compare)) {
    const shippedValue = baseline.layout.root[field];
    const present = Object.prototype.hasOwnProperty.call(packLayout, field);
    add({
      id: `layout.root.${field}`,
      classification: present ? "adopted" : "missing",
      status: present ? "ok" : "missing",
      actualMatch: present,
      upstreamRef: upstreamRefFor(meta, sourcePath, { ref: `root.${field}` }),
      affectedPackFiles: [PACK_LAYOUT],
      evidence: [
        `shipped root.${field}: ${JSON.stringify(shippedValue)}`,
        present ? `pack root.${field}: ${JSON.stringify(packLayout[field])}` : `pack layout has no root.${field}`,
      ],
      suggestedAction: present ? "" : `Add root field ${field} to ${PACK_LAYOUT}`,
      acceptance: [
        `${PACK_LAYOUT} defines root.${field}`,
        "node scripts/upstream.mjs check --json reports layout.root." + field + " adopted",
      ],
    });
  }

  // Preview.
  if (baseline.layout?.preview != null) {
    const shippedPreview = baseline.layout.preview;
    const hasPreview = Object.prototype.hasOwnProperty.call(packLayout, "preview");
    const packPreview = packLayout.preview;
    const matches = hasPreview && packPreview === shippedPreview;
    add({
      id: "layout.root.preview",
      classification: matches ? "adopted" : hasPreview ? "pending-review" : "missing",
      status: matches ? "ok" : hasPreview ? "pending" : "missing",
      actualMatch: matches,
      upstreamRef: upstreamRefFor(meta, sourcePath, { ref: "preview" }),
      affectedPackFiles: [PACK_LAYOUT],
      evidence: [
        `shipped preview: ${shippedPreview}`,
        hasPreview ? `pack preview: ${JSON.stringify(packPreview)}` : "pack layout has no preview",
      ],
      suggestedAction: matches ? "" : `Adopt preview ${shippedPreview} or adapt it for glass`,
      acceptance: [
        `${PACK_LAYOUT} sets preview to ${shippedPreview} or records an explicit adaptation`,
        "node scripts/upstream.mjs check --json reports layout.root.preview adopted",
      ],
    });
  }

  // Layout options.
  for (const name of Object.keys(baseline.layout?.options ?? {}).sort(compare)) {
    const shippedOption = baseline.layout.options[name];
    const packOption = packLayout.options?.[name];
    let classification;
    let status;
    let actualMatch = false;
    const evidence = [`shipped option ${name}: ${stableStringify(shippedOption).trim()}`];
    let suggestedAction;
    if (!packOption) {
      classification = "missing";
      status = "missing";
      evidence.push(`pack layout does not declare options.${name}`);
      suggestedAction = `Adopt options.${name} metadata and adapt its behavior in glass layout/mods`;
    } else {
      const shippedMeta = optionMetadata(shippedOption);
      const packMeta = optionMetadata(packOption);
      if (stableStringify(shippedMeta) !== stableStringify(packMeta)) {
        classification = "pending-review";
        status = "pending";
        evidence.push(`pack option ${name} metadata differs from shipped main`);
        evidence.push(`pack option metadata: ${stableStringify(packMeta).trim()}`);
        suggestedAction = `Preserve shipped metadata (kind, label, description, default, choices) for options.${name}`;
      } else {
        const targets = packOption.set ? optionSetTargets(packOption) : [];
        const missingTargets = targets.filter((target) => !packNodeIds.has(target));
        if (missingTargets.length > 0) {
          classification = "pending-review";
          status = "pending";
          evidence.push(`pack option set patch targets absent glass node ids: ${missingTargets.join(", ")}`);
          suggestedAction = `Rewrite options.${name} set targets to glass node ids or implement behavior in pack mods via layoutOptions()/props`;
        } else {
          classification = "adopted";
          status = "ok";
          actualMatch = true;
          evidence.push(packOption.set
            ? `pack option matches metadata and set targets: ${targets.join(", ")}`
            : "pack option matches metadata; behavior must be provided by pack mods (layoutOptions()/props)");
        }
      }
    }
    add({
      id: `layout.option.${name}`,
      classification,
      status,
      actualMatch,
      upstreamRef: upstreamRefFor(meta, sourcePath, { ref: `options.${name}` }),
      affectedPackFiles: [PACK_LAYOUT],
      evidence,
      suggestedAction,
      acceptance: [
        `${PACK_LAYOUT} declares options.${name} with shipped metadata and working behavior`,
        "node --test tests/*.test.cjs",
        `node scripts/upstream.mjs check --json reports layout.option.${name} adopted`,
      ],
    });
  }

  // Layout schema features (frames, corners, pane fields, headers).
  for (const featureKey of Object.keys(baseline.layout?.schema?.features ?? {}).sort(compare)) {
    const shipped = baseline.layout.schema.features[featureKey];
    const pack = packFeatures[featureKey];
    const present = Boolean(pack);
    add({
      id: `layout.node.${featureKey}`,
      classification: present ? "adopted" : "missing",
      status: present ? "ok" : "missing",
      actualMatch: present,
      upstreamRef: upstreamRefFor(meta, sourcePath, { ref: shipped.path }),
      affectedPackFiles: [PACK_LAYOUT],
      evidence: [
        `shipped ${featureKey}: ${shipped.path} = ${JSON.stringify(shipped.sample)}`,
        present ? `pack ${featureKey}: ${pack.path} = ${JSON.stringify(pack.sample)}` : `pack layout has no ${featureKey} field`,
      ],
      suggestedAction: present ? "" : `Support layout schema feature ${featureKey} in ${PACK_LAYOUT} or pack mods`,
      acceptance: [
        `${PACK_LAYOUT} or pack mods implement ${featureKey}`,
        "node --test tests/*.test.cjs",
        `node scripts/upstream.mjs check --json reports layout.node.${featureKey} adopted`,
      ],
    });
  }

  // Default keybindings from shipped keys.json, add-only against keys.fragment.json.
  for (const section of Object.keys(baseline.keys?.default ?? {}).sort(compare)) {
    const bindings = baseline.keys.default[section];
    if (!bindings || typeof bindings !== "object" || Array.isArray(bindings)) continue;
    const packSection = fragment[section] && typeof fragment[section] === "object" && !Array.isArray(fragment[section])
      ? fragment[section]
      : {};
    for (const key of Object.keys(bindings).sort(compare)) {
      const action = bindings[key];
      const hasKey = Object.prototype.hasOwnProperty.call(packSection, key);
      const sameAction = hasKey && stableStringify(packSection[key]) === stableStringify(action);
      const id = `keys.${section}.${key}`;
      let classification;
      let status;
      let suggestedAction;
      const evidence = [
        `shipped default ${section}.${key}: ${JSON.stringify(action)}`,
        hasKey ? `keys.fragment.json ${section}.${key}: ${JSON.stringify(packSection[key])}` : `keys.fragment.json lacks ${section}.${key}`,
      ];
      if (!hasKey) {
        classification = "missing";
        status = "missing";
        suggestedAction = `Add ${section}.${key} add-only to keys.fragment.json (node scripts/upstream.mjs apply)`;
      } else if (sameAction) {
        classification = "adopted";
        status = "ok";
        suggestedAction = "";
      } else {
        classification = "pending-review";
        status = "pending";
        suggestedAction = `Resolve conflicting binding for ${section}.${key} or record a reviewed disposition`;
      }
      add({
        id,
        classification,
        status,
        actualMatch: sameAction,
        applyable: !hasKey,
        upstreamRef: upstreamRefFor(meta, "defaults/keys.json", { section, key, action }),
        affectedPackFiles: ["keys.fragment.json"],
        evidence,
        suggestedAction,
        acceptance: [
          `keys.fragment.json binds ${section}.${key} to ${JSON.stringify(action)} without overwriting existing bindings`,
          `node scripts/upstream.mjs check --json reports ${id} adopted`,
        ],
      });
    }
  }

  // Shipped mod inventory mapped through sync/shipped-mod-map.json.
  for (const mod of baseline.mods ?? []) {
    const mapping = map[mod.id];
    const fileCount = mod.files?.length ?? 0;
    if (!mapping) {
      add({
        id: `mods.${mod.id}`,
        classification: "missing",
        status: "missing",
        actualMatch: false,
        upstreamRef: upstreamRefFor(meta, `defaults/mods/${mod.id}`),
        affectedPackFiles: ["sync/shipped-mod-map.json"],
        evidence: [`shipped mod ${mod.id} (${fileCount} files) has no shipped-mod-map entry`],
        suggestedAction: `Map shipped mod ${mod.id} as replaced, used-as-is or not-used in sync/shipped-mod-map.json`,
        acceptance: [
          `sync/shipped-mod-map.json covers ${mod.id}`,
          `node scripts/upstream.mjs check --json reports mods.${mod.id} resolved`,
        ],
      });
      continue;
    }
    if (mapping.status === "used-as-is") {
      add({
        id: `mods.${mod.id}`,
        classification: "adopted",
        status: "ok",
        actualMatch: true,
        upstreamRef: upstreamRefFor(meta, `defaults/mods/${mod.id}`),
        affectedPackFiles: ["sync/shipped-mod-map.json"],
        evidence: [`shipped mod ${mod.id} (${fileCount} files) used as-is`, mapping.notes ?? ""].filter(Boolean),
        suggestedAction: "",
        acceptance: [`Herdr App at the pinned release provides ${mod.id}`],
      });
    } else if (mapping.status === "replaced") {
      const replacements = mapping.replacedBy ?? [];
      add({
        id: `mods.${mod.id}`,
        classification: "deliberately-different",
        status: "ok",
        actualMatch: false,
        upstreamRef: upstreamRefFor(meta, `defaults/mods/${mod.id}`),
        affectedPackFiles: packModFiles(root, replacements),
        evidence: [
          `shipped mod ${mod.id} (${fileCount} files) replaced by ${replacements.join(", ")}`,
          `sync/shipped-mod-map.json: ${mapping.notes ?? mapping.status}`,
        ],
        suggestedAction: "",
        acceptance: [
          `sync/shipped-mod-map.json keeps ${mod.id} mapped to ${replacements.join(", ")}`,
          `upstream changes to ${mod.id} are surfaced for review or porting`,
        ],
      });
    } else {
      add({
        id: `mods.${mod.id}`,
        classification: "deliberately-different",
        status: "ok",
        actualMatch: false,
        upstreamRef: upstreamRefFor(meta, `defaults/mods/${mod.id}`),
        affectedPackFiles: ["sync/shipped-mod-map.json"],
        evidence: [
          `shipped mod ${mod.id} (${fileCount} files) is ${mapping.status}`,
          `sync/shipped-mod-map.json: ${mapping.notes ?? mapping.status}`,
        ],
        suggestedAction: "",
        acceptance: [`upstream changes to ${mod.id} remain tracked and are not suppressed`],
      });
    }
  }

  // Feature checklist: CHANGELOG features newer than the pack layout's
  // cloned_from.version; AGENTS/API refs remain snapshot references only.
  const cloneVersion = packLayout.cloned_from?.version;
  for (const feature of (baseline.features ?? []).filter((entry) => featureInChecklist(entry, cloneVersion))) {
    const refPath = feature.ref.split("#")[0];
    add({
      id: feature.id,
      classification: "pending-review",
      status: "pending",
      actualMatch: false,
      allowEvidenceAdoption: true,
      upstreamRef: upstreamRefFor(meta, refPath, { ref: feature.ref }),
      affectedPackFiles: [],
      evidence: [feature.summary, `ref ${feature.ref}`],
      suggestedAction: `Review upstream feature ${feature.id} against the pack; port it or record a reviewed disposition with evidence`,
      acceptance: [
        `Feature reviewed against layouts and mods (${feature.ref})`,
        "node --test tests/*.test.cjs",
        `node scripts/upstream.mjs check --json reports ${feature.id} resolved`,
      ],
    });
  }

  return items.sort((a, b) => compare(a.id, b.id));
}

export function diffUpstreamBaselineItems({
  oldBaseline, newBaseline, shippedModMap, dispositions = {}, repo = REPO_DEFAULT,
}) {
  const meta = baselineMeta(newBaseline, repo);
  const map = shippedModMap ?? {};
  const targetCommit = meta.commit;
  const bases = [];

  const oldMods = new Map((oldBaseline.mods ?? []).map((mod) => [mod.id, mod]));
  const newMods = new Map((newBaseline.mods ?? []).map((mod) => [mod.id, mod]));
  const modIds = [...new Set([...oldMods.keys(), ...newMods.keys()])].sort(compare);
  for (const modId of modIds) {
    const oldMod = oldMods.get(modId);
    const newMod = newMods.get(modId);
    const mapping = map[modId];
    const affectedPackFiles = mapping?.status === "replaced"
      ? (mapping.replacedBy ?? []).map((replacement) => `mods/${replacement}`)
      : [];
    if (oldMod && !newMod) {
      bases.push({
        id: `mods.${modId}`,
        classification: "pending-review",
        status: "pending",
        scopeToChange: true,
        allowEvidenceAdoption: true,
        upstreamRef: upstreamRefFor(meta, `defaults/mods/${modId}`),
        affectedPackFiles,
        evidence: [`shipped mod ${modId} was removed in ${meta.tag}`],
        suggestedAction: `Review removal of shipped mod ${modId} and update sync/shipped-mod-map.json or disposition`,
        acceptance: [
          `sync/shipped-mod-map.json handles removed mod ${modId}`,
          `node scripts/upstream.mjs check --candidate ${meta.tag} --json reports mods.${modId} resolved`,
        ],
      });
      continue;
    }
    if (!oldMod && newMod) continue; // pack comparison against candidate reports missing map entry.

    const oldFiles = new Map(oldMod.files.map((file) => [file.path, file.sha256]));
    const newFiles = new Map(newMod.files.map((file) => [file.path, file.sha256]));
    const paths = [...new Set([...oldFiles.keys(), ...newFiles.keys()])].sort(compare);
    for (const path of paths) {
      const oldHash = oldFiles.get(path);
      const newHash = newFiles.get(path);
      if (oldHash === newHash) continue;
      const change = !oldHash ? "added" : !newHash ? "removed" : "changed";
      const id = `mods.${modId}.${path.replaceAll("/", ".")}`;
      const replacements = mapping?.status === "replaced" ? mapping.replacedBy ?? [] : [];
      const target = replacements.length > 0
        ? `port it into ${replacements.join(", ")}`
        : "review it against the pack";
      bases.push({
        id,
        classification: "pending-review",
        status: "pending",
        scopeToChange: true,
        allowEvidenceAdoption: true,
        upstreamRef: upstreamRefFor(meta, `defaults/mods/${modId}/${path}`, {
          ref: `${oldHash ?? "absent"}..${newHash ?? "removed"}`,
        }),
        affectedPackFiles,
        evidence: [
          `${change} defaults/mods/${modId}/${path}`,
          oldHash ? `old sha256 ${oldHash}` : "no previous file",
          newHash ? `new sha256 ${newHash}` : "file removed",
          mapping
            ? `shipped-mod-map: ${mapping.status}${mapping.notes ? ` (${mapping.notes})` : ""}`
            : "shipped-mod-map: missing entry",
        ],
        suggestedAction: `Review upstream ${modId} change and ${target}, or record a reviewed disposition with evidence`,
        acceptance: [
          `Upstream change defaults/mods/${modId}/${path} is ported or explicitly declined with evidence`,
          "node --test tests/*.test.cjs",
          `node scripts/upstream.mjs check --candidate ${meta.tag} --json reports ${id} resolved`,
        ],
      });
    }
  }

  // Newly added feature references between the old pinned baseline and the
  // candidate (CHANGELOG, AGENTS.md, herdr.d.ts), keyed by stable feature id.
  const oldFeatures = new Map((oldBaseline.features ?? []).map((feature) => [feature.id, feature]));
  for (const feature of newBaseline.features ?? []) {
    if (oldFeatures.has(feature.id)) continue;
    const refPath = feature.ref.split("#")[0];
    bases.push({
      id: feature.id,
      classification: "pending-review",
      status: "pending",
      scopeToChange: true,
      allowEvidenceAdoption: true,
      upstreamRef: upstreamRefFor(meta, refPath, { ref: feature.ref }),
      affectedPackFiles: [],
      evidence: [feature.summary, `new upstream feature ref ${feature.ref}`],
      suggestedAction: `Review new upstream feature ${feature.id} and port it or record a reviewed disposition with evidence`,
      acceptance: [
        `New feature reviewed against layouts and mods (${feature.ref})`,
        "node --test tests/*.test.cjs",
        `node scripts/upstream.mjs check --candidate ${meta.tag} --json reports ${feature.id} resolved`,
      ],
    });
  }

  // macOS key defaults are platform references; surface added/changed defaults
  // for review even though keys.fragment.json is cross-platform.
  const oldMac = oldBaseline.keys?.macos ?? {};
  const newMac = newBaseline.keys?.macos ?? {};
  const sections = [...new Set([...Object.keys(oldMac), ...Object.keys(newMac)])].sort(compare);
  for (const section of sections) {
    const oldSec = oldMac[section] && typeof oldMac[section] === "object" ? oldMac[section] : {};
    const newSec = newMac[section] && typeof newMac[section] === "object" ? newMac[section] : {};
    const keys = [...new Set([...Object.keys(oldSec), ...Object.keys(newSec)])].sort(compare);
    for (const key of keys) {
      const oldAction = oldSec[key];
      const newAction = newSec[key];
      if (stableStringify(oldAction) === stableStringify(newAction)) continue;
      const id = `keys.macos.${section}.${key}`;
      bases.push({
        id,
        classification: "pending-review",
        status: "pending",
        scopeToChange: true,
        allowEvidenceAdoption: true,
        upstreamRef: upstreamRefFor(meta, "defaults/keys.macos.json", {
          section, key, action: newAction ?? null,
        }),
        affectedPackFiles: ["keys.fragment.json"],
        evidence: [
          `macOS default ${section}.${key} changed`,
          `old: ${JSON.stringify(oldAction)}`,
          `new: ${JSON.stringify(newAction)}`,
        ],
        suggestedAction: `Review macOS key change ${section}.${key} and record a disposition or adapt keys.fragment.json`,
        acceptance: [
          `macOS key change ${section}.${key} is reviewed with evidence`,
          `node scripts/upstream.mjs check --candidate ${meta.tag} --json reports ${id} resolved`,
        ],
      });
    }
  }

  return bases.map((base) => finalizeItem(base, dispositions, targetCommit));
}

export function buildReport({
  root, baseline, oldBaseline = null, dispositions = null,
  shippedModMap = null, repo = REPO_DEFAULT,
} = {}) {
  const disp = dispositions ?? loadDispositions(root);
  const map = shippedModMap ?? loadShippedModMap(root);
  const itemsById = new Map();
  for (const item of comparePackToBaseline({
    root, baseline, dispositions: disp, shippedModMap: map, repo,
  })) itemsById.set(item.id, item);
  if (oldBaseline) {
    for (const item of diffUpstreamBaselineItems({
      oldBaseline, newBaseline: baseline, shippedModMap: map, dispositions: disp, repo,
    })) {
      if (!itemsById.has(item.id)) itemsById.set(item.id, item);
    }
  }
  const metadata = {
    herdrApp: {
      repo,
      tag: baseline.herdrApp.tag,
      commit: baseline.herdrApp.commit,
    },
  };
  if (oldBaseline) {
    metadata.previous = {
      tag: oldBaseline.herdrApp.tag,
      commit: oldBaseline.herdrApp.commit,
    };
  }
  return createReport({
    title: oldBaseline
      ? `Herdr App baseline: ${oldBaseline.herdrApp.tag} → ${baseline.herdrApp.tag}`
      : `Herdr App baseline: ${baseline.herdrApp.tag}`,
    command: "scripts/upstream.mjs check",
    items: [...itemsById.values()],
    metadata,
  });
}

export async function runBaselineCheck({
  root, offline = false, candidate = null, appDir = null,
} = {}) {
  const manifest = loadHerdrAppManifest(root);
  const pinnedBaseline = loadPinnedBaseline(root, manifest);
  let candidateBaseline = null;
  if (candidate && candidate !== manifest.tag && candidate !== manifest.commit) {
    candidateBaseline = await loadCandidateBaseline({
      root, manifest, candidate, offline, appDir,
    });
  }
  const baseline = candidateBaseline ?? pinnedBaseline;
  const report = buildReport({
    root,
    baseline,
    oldBaseline: candidateBaseline ? pinnedBaseline : null,
    repo: manifest.repo,
  });
  return { manifest, pinnedBaseline, candidateBaseline, report };
}

// ---- dispositions and safe apply ------------------------------------------

export function validateDispositionInput(root, input = {}) {
  const { id, status, rationale, evidence, reviewedCommit } = input;
  if (typeof id !== "string" || !id.trim() || /\s/.test(id)) {
    throw runtimeError("disposition item id is required and must not contain whitespace");
  }
  if (!["deliberately-different", "deferred"].includes(status)) {
    throw runtimeError("disposition --status must be deliberately-different or deferred");
  }
  if (typeof rationale !== "string" || !rationale.trim()) {
    throw runtimeError("disposition --rationale is required");
  }
  if (!SHA_RE.test(reviewedCommit ?? "")) {
    throw runtimeError("disposition --commit must be a 40-hex commit");
  }
  const rawEvidence = Array.isArray(evidence) ? evidence : evidence === undefined ? [] : [evidence];
  if (rawEvidence.length === 0) throw runtimeError("disposition requires at least one --evidence");
  const normalized = rawEvidence.map((raw) => {
    if (typeof raw !== "string" || !raw.trim()) {
      throw runtimeError("disposition evidence must be a non-empty path or upstream reference");
    }
    const value = raw.trim();
    if (/^(?:https?:\/\/|upstream:|commit:)/.test(value)) return value;
    const target = resolve(root, value);
    if (!insideRoot(root, target)) throw runtimeError(`evidence path escapes repository: ${value}`);
    if (!existsSync(target)) throw runtimeError(`evidence path does not exist: ${value}`);
    return relative(resolve(root), target).split(sep).join("/");
  });
  return {
    status,
    rationale: rationale.trim(),
    evidence: [...new Set(normalized)].sort(compare),
    reviewedCommit,
  };
}

export function recordDisposition(root, id, input) {
  const entry = validateDispositionInput(root, { id, ...input });
  const file = join(root, "sync", "dispositions.json");
  let data = { schema: 1, items: {} };
  if (existsSync(file)) {
    data = readJson(file);
    if (!data || typeof data !== "object" || Array.isArray(data)
      || data.schema !== 1 || !data.items || typeof data.items !== "object" || Array.isArray(data.items)) {
      throw runtimeError("sync/dispositions.json must be { schema: 1, items: {} }");
    }
  }
  data.items[id] = entry;
  writeJsonAtomic(file, data);
  return entry;
}

export function applySafeKeyAdoptions(root, report) {
  const keyItems = report.items.filter((item) =>
    item.applyable && item.status === "missing" && item.id.startsWith("keys."));
  const refused = report.items
    .filter((item) => !item.applyable && BLOCKING.has(item.status))
    .map((item) => item.id)
    .sort(compare);
  if (keyItems.length === 0) return { applied: [], refused };
  const file = join(root, "keys.fragment.json");
  let fragment = {};
  if (existsSync(file)) fragment = readJson(file);
  if (!fragment || typeof fragment !== "object" || Array.isArray(fragment)) {
    throw runtimeError("keys.fragment.json must be a JSON object");
  }
  const applied = [];
  for (const item of keyItems) {
    const { section, key, action } = item.upstreamRef ?? {};
    if (typeof section !== "string" || typeof key !== "string" || action === undefined) continue;
    if (fragment[section] === undefined) fragment[section] = {};
    if (!fragment[section] || typeof fragment[section] !== "object" || Array.isArray(fragment[section])) {
      throw runtimeError(`keys.fragment.json section ${section} must be an object`);
    }
    if (Object.prototype.hasOwnProperty.call(fragment[section], key)) continue;
    fragment[section][key] = typeof action === "object" && action !== null
      ? JSON.parse(JSON.stringify(action))
      : action;
    applied.push({ itemId: item.id, section, key, action: fragment[section][key] });
  }
  if (applied.length > 0) writeJsonAtomic(file, fragment);
  applied.sort((a, b) => compare(a.section, b.section) || compare(a.key, b.key));
  return { applied, refused };
}
