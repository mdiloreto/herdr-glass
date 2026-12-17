// Unified provenance model for forks, vendored mods, helper builds and
// original mods. Validates manifests and legal outputs, and generates or
// checks the manifest-backed tables in PROVENANCE.md.
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEST_PATTERNS, validateVendorEntry,
} from "./vendor-core.mjs";
import {
  EXIT, readJson, stableStringify, writeFileAtomic,
} from "./sync-common.mjs";

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const MOD_PATH_RE = /^mods\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const DISPOSITION_STATUSES = ["adopted", "deliberately-different", "deferred"];
const SHIPPED_STATUSES = ["replaced", "used-as-is", "not-used"];
const SECTION_NAMES = ["originals", "forks", "vendored", "helpers"];
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export const PROVENANCE_SECTIONS = SECTION_NAMES;

export function markerLines(name) {
  return {
    begin: `<!-- generated:${name} begin -->`,
    end: `<!-- generated:${name} end -->`,
  };
}

function insideRoot(root, target) {
  const base = resolve(root) + sep;
  const abs = resolve(target);
  return abs === resolve(root) || abs.startsWith(base);
}

function safeRelPath(value) {
  return typeof value === "string" && value.length > 0 && !value.startsWith("/")
    && !value.split(/[\\/]/).includes("..");
}

function listModDirs(root) {
  const dir = join(root, "mods");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort(compare);
}

function readManifests(root) {
  return {
    herdrApp: readJson(join(root, "sync", "herdr-app.json")),
    forks: readJson(join(root, "sync", "forks.json")),
    shippedModMap: readJson(join(root, "sync", "shipped-mod-map.json")),
    dispositions: readJson(join(root, "sync", "dispositions.json")),
    vendor: readJson(join(root, "vendor.json")),
    requirements: readJson(join(root, "requirements.json")),
  };
}

function sortErrors(errors) {
  const seen = new Map();
  for (const error of errors) {
    const key = `${error.code}\u0000${error.message}`;
    if (!seen.has(key)) seen.set(key, { code: String(error.code), message: String(error.message) });
  }
  return [...seen.values()].sort((a, b) => compare(a.code, b.code) || compare(a.message, b.message));
}

function validateDeferral(deferral, label, push) {
  if (deferral === undefined) return;
  if (!deferral || typeof deferral !== "object" || Array.isArray(deferral)) {
    push("manifest.deferral", `${label}: deferral must be an object`);
    return;
  }
  if (!SHA_RE.test(deferral.reviewedCommit ?? "")) {
    push("manifest.deferral", `${label}: deferral.reviewedCommit must be a 40-hex commit`);
  }
  if (typeof deferral.rationale !== "string" || !deferral.rationale.trim()) {
    push("manifest.deferral", `${label}: deferral.rationale is required`);
  }
  for (const key of ["reviewer", "reviewedAt"]) {
    if (deferral[key] !== undefined && (typeof deferral[key] !== "string" || !deferral[key].trim())) {
      push("manifest.deferral", `${label}: deferral.${key} must be a non-empty string`);
    }
  }
  if (deferral.evidence !== undefined
    && (!Array.isArray(deferral.evidence) || deferral.evidence.some((entry) => typeof entry !== "string" || !entry.trim()))) {
    push("manifest.deferral", `${label}: deferral.evidence must be a string array`);
  }
}

function validateManifestsInternal(root, { shippedModIds, checkPaths = true } = {}) {
  const errors = [];
  const push = (code, message) => errors.push({ code, message });
  const raw = {};

  const readRel = (rel, key, code) => {
    try {
      raw[key] = readJson(join(root, rel));
    } catch (err) {
      push(code, `${rel}: ${err.message}`);
      raw[key] = null;
    }
  };
  readRel("sync/herdr-app.json", "herdrApp", "manifest.herdr-app");
  readRel("sync/forks.json", "forks", "manifest.forks");
  readRel("sync/shipped-mod-map.json", "shippedModMap", "manifest.shipped-mod-map");
  readRel("sync/dispositions.json", "dispositions", "manifest.dispositions");
  readRel("vendor.json", "vendor", "manifest.vendor");
  readRel("requirements.json", "requirements", "manifest.requirements");

  const fatal = errors.length > 0;
  if (fatal) return { raw, errors, fatal };

  let manifestsOk = true;
  const structural = (code, message) => {
    push(code, message);
    manifestsOk = false;
  };

  // sync/herdr-app.json
  const app = raw.herdrApp;
  if (!app || typeof app !== "object" || Array.isArray(app)) {
    structural("manifest.herdr-app", "sync/herdr-app.json must be an object");
  } else {
    if (app.schema !== 1) structural("manifest.herdr-app", "sync/herdr-app.json: schema must be 1");
    const pin = app.herdrApp;
    if (!pin || typeof pin !== "object" || Array.isArray(pin)) {
      structural("manifest.herdr-app", "sync/herdr-app.json: herdrApp is required");
    } else {
      if (!REPO_RE.test(pin.repo ?? "")) structural("manifest.herdr-app", "sync/herdr-app.json: bad herdrApp.repo");
      if (typeof pin.tag !== "string" || !pin.tag.trim()) structural("manifest.herdr-app", "sync/herdr-app.json: herdrApp.tag is required");
      if (!SHA_RE.test(pin.commit ?? "")) structural("manifest.herdr-app", "sync/herdr-app.json: herdrApp.commit must be a 40-hex commit");
    }
    if (!Array.isArray(app.shippedLayouts) || app.shippedLayouts.length === 0 || app.shippedLayouts.some((x) => typeof x !== "string" || !x)) {
      structural("manifest.herdr-app", "sync/herdr-app.json: shippedLayouts must be a non-empty string array");
    }
    if (!Array.isArray(app.shippedMods) || app.shippedMods.length === 0 || app.shippedMods.some((x) => typeof x !== "string" || !x)) {
      structural("manifest.herdr-app", "sync/herdr-app.json: shippedMods must be a non-empty string array");
    }
  }

  // sync/forks.json
  const forks = raw.forks;
  const destinations = new Map();
  const packMods = new Set(listModDirs(root));
  if (!forks || typeof forks !== "object" || Array.isArray(forks)) {
    structural("manifest.forks", "sync/forks.json must be an object");
  } else {
    if (forks.schema !== 1) structural("manifest.forks", "sync/forks.json: schema must be 1");
    if (!Array.isArray(forks.forks)) {
      structural("manifest.forks", "sync/forks.json: forks must be an array");
    } else {
      const forkIds = new Set();
      for (const fork of forks.forks) {
        const id = fork?.id ?? "(unknown)";
        if (!fork || typeof fork !== "object" || Array.isArray(fork)) {
          structural("manifest.forks", "sync/forks.json: each fork must be an object");
          continue;
        }
        if (typeof fork.id !== "string" || !/^[a-z0-9][a-z0-9_.-]*$/.test(fork.id)) {
          structural("manifest.forks", `${id}: invalid fork id`);
        } else if (forkIds.has(fork.id)) {
          structural("duplicate.fork", `duplicate fork id: ${fork.id}`);
        } else {
          forkIds.add(fork.id);
        }
        if (!MOD_PATH_RE.test(fork.mod ?? "")) {
          structural("manifest.forks", `${id}: mod must be mods/<name>`);
        } else {
          const existing = destinations.get(fork.mod);
          if (existing) {
            push("duplicate.pin", `destination ${fork.mod} pinned by both ${existing} and fork ${id}`);
          } else {
            destinations.set(fork.mod, `fork ${id}`);
          }
          if (checkPaths && !existsSync(join(root, fork.mod))) {
            push("missing.fork-mod", `fork ${id}: ${fork.mod} does not exist`);
          }
        }
        if (!fork.upstream || typeof fork.upstream !== "object") {
          structural("manifest.forks", `${id}: upstream is required`);
        } else {
          if (!REPO_RE.test(fork.upstream.repo ?? "")) structural("manifest.forks", `${id}: bad upstream.repo`);
          if (!safeRelPath(fork.upstream.path)) structural("manifest.forks", `${id}: bad upstream.path`);
        }
        if (!SHA_RE.test(fork.baseCommit ?? "")) structural("manifest.forks", `${id}: baseCommit must be a 40-hex commit`);
        if (typeof fork.license !== "string" || !fork.license.trim()) structural("manifest.forks", `${id}: license is required`);
        if (typeof fork.notes !== "string" || !fork.notes.trim()) structural("manifest.forks", `${id}: notes are required`);
        if (fork.baseNote !== undefined && typeof fork.baseNote !== "string") structural("manifest.forks", `${id}: baseNote must be a string`);
        if (fork.licenseDetail !== undefined && typeof fork.licenseDetail !== "string") structural("manifest.forks", `${id}: licenseDetail must be a string`);
        validateDeferral(fork.deferral, `fork ${id}`, push);
      }
    }
  }

  // vendor.json
  const vendor = raw.vendor;
  if (!Array.isArray(vendor)) {
    structural("manifest.vendor", "vendor.json must be an array");
  } else {
    const sourcePins = new Map();
    for (const entry of vendor) {
      const label = entry?.repo ?? "(unknown repo)";
      try {
        validateVendorEntry(entry);
      } catch (err) {
        structural("manifest.vendor", `vendor.json: ${err.message}`);
        continue;
      }
      if (typeof entry.license !== "string" || !entry.license.trim()) {
        structural("manifest.vendor", `vendor.json: ${label} license is required`);
      }
      validateDeferral(entry.deferral, `vendor ${label}`, push);
      for (const dest of Object.keys(entry.paths)) {
        const existing = destinations.get(dest);
        if (existing) {
          push("duplicate.pin", `destination ${dest} pinned by both ${existing} and vendor ${label}@${entry.commit.slice(0, 7)}`);
        } else {
          destinations.set(dest, `vendor ${label}@${entry.commit.slice(0, 7)}`);
        }
        if (checkPaths && dest.startsWith("mods/") && !existsSync(join(root, dest))) {
          push("missing.vendor-mod", `vendor ${label}@${entry.commit.slice(0, 7)}: ${dest} does not exist`);
        }
      }
      for (const src of Object.values(entry.paths)) {
        const key = `${entry.repo}:${src}`;
        const previous = sourcePins.get(key);
        if (previous && previous.commit !== entry.commit) {
          push("duplicate.pin", `source ${key} pinned to conflicting commits ${previous.commit} and ${entry.commit}`);
        } else if (!previous) {
          sourcePins.set(key, { commit: entry.commit });
        }
      }
      if (entry.notices !== undefined) {
        if (!Array.isArray(entry.notices) || entry.notices.some((n) => !safeRelPath(n))) {
          structural("manifest.vendor", `vendor.json: ${label} notices must be relative paths`);
        }
      }
    }
  }

  // requirements.json helpers
  const req = raw.requirements;
  if (!req || typeof req !== "object" || Array.isArray(req)) {
    structural("manifest.requirements", "requirements.json must be an object");
  } else {
    const helpers = req.helpers ?? {};
    if (!helpers || typeof helpers !== "object" || Array.isArray(helpers)) {
      structural("manifest.requirements", "requirements.json: helpers must be an object");
    } else {
      const helperDestinations = new Set();
      for (const [id, helper] of Object.entries(helpers)) {
        if (!helper || typeof helper !== "object" || Array.isArray(helper)) {
          structural("manifest.requirements", `helper ${id} must be an object`);
          continue;
        }
        if (typeof helper.mod !== "string" || !helper.mod) structural("manifest.requirements", `helper ${id}: mod is required`);
        if (!REPO_RE.test(helper.repo ?? "")) structural("manifest.requirements", `helper ${id}: bad repo`);
        if (!SHA_RE.test(helper.commit ?? "")) structural("manifest.requirements", `helper ${id}: commit must be a 40-hex commit`);
        if (typeof helper.package !== "string" || !safeRelPath(helper.package)) structural("manifest.requirements", `helper ${id}: bad package`);
        for (const key of ["binary", "stamp"]) {
          if (!safeRelPath(helper[key])) structural("manifest.requirements", `helper ${id}: bad ${key}`);
          else if (helperDestinations.has(helper[key])) structural("manifest.requirements", `helper ${id}: duplicate ${key} ${helper[key]}`);
          else helperDestinations.add(helper[key]);
        }
        if (!Array.isArray(helper.needs) || helper.needs.some((n) => typeof n !== "string")) {
          structural("manifest.requirements", `helper ${id}: needs must be a string array`);
        }
        if (helper.mod && !packMods.has(helper.mod)) {
          push("missing.helper-mod", `helper ${id}: mod ${helper.mod} does not exist`);
        }
        validateDeferral(helper.deferral, `helper ${id}`, push);
      }
    }
  }

  // sync/shipped-mod-map.json
  const map = raw.shippedModMap;
  if (!map || typeof map !== "object" || Array.isArray(map)) {
    structural("manifest.shipped-mod-map", "sync/shipped-mod-map.json must be an object");
  } else {
    if (map.schema !== 1) structural("manifest.shipped-mod-map", "sync/shipped-mod-map.json: schema must be 1");
    if (!map.shipped || typeof map.shipped !== "object" || Array.isArray(map.shipped)) {
      structural("manifest.shipped-mod-map", "sync/shipped-mod-map.json: shipped must be an object");
    } else {
      for (const [id, entry] of Object.entries(map.shipped)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          structural("manifest.shipped-mod-map", `shipped mod ${id} must be an object`);
          continue;
        }
        if (!SHIPPED_STATUSES.includes(entry.status)) {
          structural("manifest.shipped-mod-map", `shipped mod ${id}: unknown status ${entry.status}`);
        }
        if (entry.status === "replaced") {
          if (!Array.isArray(entry.replacedBy) || entry.replacedBy.length === 0
            || entry.replacedBy.some((x) => typeof x !== "string" || !x)) {
            structural("manifest.shipped-mod-map", `shipped mod ${id}: replacedBy must be a non-empty string array`);
          } else {
            for (const replacement of entry.replacedBy) {
              if (!packMods.has(replacement)) {
                push("unknown.replacement", `shipped mod ${id}: replacement ${replacement} is not a pack mod`);
              }
            }
          }
        } else if (entry.replacedBy !== undefined && (!Array.isArray(entry.replacedBy) || entry.replacedBy.length > 0)) {
          structural("manifest.shipped-mod-map", `shipped mod ${id}: replacedBy is only allowed for replaced`);
        }
        if (entry.notes !== undefined && typeof entry.notes !== "string") {
          structural("manifest.shipped-mod-map", `shipped mod ${id}: notes must be a string`);
        }
      }
      if (shippedModIds) {
        for (const id of [...shippedModIds].sort(compare)) {
          if (!(id in map.shipped)) push("missing.shipped-mod", `shipped mod ${id} is missing from sync/shipped-mod-map.json`);
        }
      }
    }
  }

  // sync/dispositions.json
  const dispositions = raw.dispositions;
  if (!dispositions || typeof dispositions !== "object" || Array.isArray(dispositions)) {
    structural("manifest.dispositions", "sync/dispositions.json must be an object");
  } else {
    if (dispositions.schema !== 1) structural("manifest.dispositions", "sync/dispositions.json: schema must be 1");
    if (!dispositions.items || typeof dispositions.items !== "object" || Array.isArray(dispositions.items)) {
      structural("manifest.dispositions", "sync/dispositions.json: items must be an object");
    } else {
      for (const [id, entry] of Object.entries(dispositions.items)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          structural("manifest.dispositions", `disposition ${id} must be an object`);
          continue;
        }
        if (!DISPOSITION_STATUSES.includes(entry.status)) {
          structural("manifest.dispositions", `disposition ${id}: unknown status ${entry.status}`);
        }
        if (entry.rationale !== undefined && typeof entry.rationale !== "string") {
          structural("manifest.dispositions", `disposition ${id}: rationale must be a string`);
        }
        if (entry.evidence !== undefined
          && (!Array.isArray(entry.evidence) || entry.evidence.some((e) => typeof e !== "string"))) {
          structural("manifest.dispositions", `disposition ${id}: evidence must be a string array`);
        }
        if (entry.reviewedCommit !== undefined && !SHA_RE.test(entry.reviewedCommit ?? "")) {
          structural("manifest.dispositions", `disposition ${id}: reviewedCommit must be a 40-hex commit`);
        }
        if (entry.status === "deliberately-different") {
          if (typeof entry.rationale !== "string" || !entry.rationale.trim()) {
            structural("manifest.dispositions", `disposition ${id}: deliberately-different requires rationale`);
          }
          if (!Array.isArray(entry.evidence) || entry.evidence.length === 0) {
            structural("manifest.dispositions", `disposition ${id}: deliberately-different requires evidence`);
          }
        }
        if (entry.status === "adopted" && (!Array.isArray(entry.evidence) || entry.evidence.length === 0)) {
          structural("manifest.dispositions", `disposition ${id}: adopted requires evidence`);
        }
        if (entry.status === "deferred") {
          if (typeof entry.rationale !== "string" || !entry.rationale.trim()) {
            structural("manifest.dispositions", `disposition ${id}: deferred requires rationale`);
          }
          if (!SHA_RE.test(entry.reviewedCommit ?? "")) {
            structural("manifest.dispositions", `disposition ${id}: deferred requires reviewedCommit`);
          }
        }
      }
    }
  }

  return { raw, errors, fatal: !manifestsOk || fatal };
}

export function validateManifests(root, options = {}) {
  const result = validateManifestsInternal(root, options);
  const errors = sortErrors(result.errors);
  return { ok: errors.length === 0, errors, manifests: result.raw };
}

function buildModel(root, raw) {
  const forkModNames = new Set(raw.forks.forks.map((fork) => fork.mod.slice("mods/".length)));
  const vendoredModNames = new Set(
    raw.vendor.flatMap((entry) => Object.keys(entry.paths)
      .filter((dest) => dest.startsWith("mods/"))
      .map((dest) => dest.slice("mods/".length))),
  );
  const originals = listModDirs(root)
    .filter((id) => !forkModNames.has(id) && !vendoredModNames.has(id))
    .map((id) => ({ id, mod: `mods/${id}`, origin: "original" }));
  const forks = raw.forks.forks
    .map((fork) => ({ ...fork, origin: "fork" }))
    .sort((a, b) => compare(a.id, b.id));
  const vendored = raw.vendor
    .map((entry) => ({
      repo: entry.repo,
      commit: entry.commit,
      license: entry.license,
      ...(entry.deferral ? { deferral: entry.deferral } : {}),
      ...(entry.notices ? { notices: [...entry.notices] } : {}),
      mods: Object.entries(entry.paths)
        .filter(([dest]) => dest.startsWith("mods/"))
        .map(([dest, source]) => ({ id: dest.slice("mods/".length), path: dest, source }))
        .sort((a, b) => compare(a.path, b.path)),
      paths: Object.entries(entry.paths)
        .map(([dest, source]) => ({ dest, source }))
        .sort((a, b) => compare(a.dest, b.dest)),
    }))
    .sort((a, b) => compare(a.repo, b.repo) || compare(a.commit, b.commit));
  const helpers = Object.entries(raw.requirements.helpers ?? {})
    .map(([id, helper]) => ({ id, ...helper, origin: "helper" }))
    .sort((a, b) => compare(a.id, b.id));
  return {
    schema: 1,
    herdrApp: raw.herdrApp.herdrApp,
    originals,
    forks,
    vendored,
    helpers,
    dispositions: raw.dispositions.items,
    shippedModMap: raw.shippedModMap.shipped,
  };
}

export function loadProvenance(root) {
  const raw = readManifests(root);
  return buildModel(root, raw);
}

function referencedMods(root) {
  const dir = join(root, "layouts");
  const names = new Set();
  if (!existsSync(dir)) return names;
  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
    } else if (value && typeof value === "object") {
      if (typeof value.mod === "string" && value.mod) names.add(value.mod);
      for (const item of Object.values(value)) visit(item);
    }
  };
  for (const file of readdirSync(dir).sort(compare)) {
    if (!file.endsWith(".json")) continue;
    try {
      visit(JSON.parse(readFileSync(join(dir, file), "utf8")));
    } catch {
      // A broken layout is reported elsewhere; provenance only reads mod ids.
    }
  }
  return names;
}

function cell(value) {
  return String(value).replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function wrapBlock(name, lines) {
  const { begin, end } = markerLines(name);
  return [begin, ...lines, end].join("\n");
}

export function expectedProvenanceBlocks(root, model) {
  const referenced = referencedMods(root);

  const originals = wrapBlock("originals", [
    "| Mod | Origin |",
    "| --- | --- |",
    ...model.originals.map((mod) => `| \`${mod.id}\` | Original (MIT) |`),
  ]);

  const forks = wrapBlock("forks", [
    "| Mod | Upstream (repo:path) | Base commit | License | What we changed |",
    "| --- | --- | --- | --- | --- |",
    ...model.forks.map((fork) => {
      const base = `\`${fork.baseCommit}\`${fork.baseNote ? ` (${fork.baseNote})` : ""}`;
      const license = fork.licenseDetail ? `${fork.license} — ${fork.licenseDetail}` : fork.license;
      return `| \`${fork.id}\` | \`${fork.upstream.repo}:${fork.upstream.path}\` | ${base} | ${cell(license)} | ${cell(fork.notes)} |`;
    }),
  ]);

  const vendored = wrapBlock("vendored", [
    "| Repo | Commit | License | Mods |",
    "| --- | --- | --- | --- |",
    ...model.vendored.map((entry) => {
      const mods = entry.mods.length === 0 ? "—" : entry.mods
        .map((mod) => `\`${mod.id}\`${referenced.has(mod.id) ? "*" : ""}`).join(", ");
      return `| \`${entry.repo}\` | \`${entry.commit}\` | ${cell(entry.license)} | ${mods} |`;
    }),
  ]);

  const helpers = wrapBlock("helpers", [
    "| Helper | Mod | Repo | Commit | Package | Binary | Stamp | Needs |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...model.helpers.map((helper) => `| \`${helper.id}\` | \`${helper.mod}\` | \`${helper.repo}\` | \`${helper.commit}\` | \`${helper.package}\` | \`${helper.binary}\` | \`${helper.stamp}\` | ${helper.needs.map((n) => `\`${n}\``).join(", ")} |`),
  ]);

  return { originals, forks, vendored, helpers };
}

function findBlock(text, name) {
  const { begin, end } = markerLines(name);
  const beginCount = text.split(begin).length - 1;
  const endCount = text.split(end).length - 1;
  if (beginCount !== 1 || endCount !== 1) {
    return { error: `${name} markers must appear exactly once (begin=${beginCount}, end=${endCount})` };
  }
  const start = text.indexOf(begin);
  const stop = text.indexOf(end);
  if (stop < start) return { error: `${name} end marker precedes begin marker` };
  return {
    start,
    stop: stop + end.length,
    actual: text.slice(start, stop + end.length),
  };
}

export function updateProvenanceFile(root, { write = false, model = loadProvenance(root) } = {}) {
  const file = join(root, "PROVENANCE.md");
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    throw new Error(`cannot read PROVENANCE.md: ${err.message}`);
  }
  const blocks = expectedProvenanceBlocks(root, model);
  const edits = [];
  for (const name of SECTION_NAMES) {
    const found = findBlock(text, name);
    if (found.error) throw new Error(`PROVENANCE.md: ${found.error}`);
    edits.push({ start: found.start, stop: found.stop, text: blocks[name] });
  }
  let updated = text;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    updated = updated.slice(0, edit.start) + edit.text + updated.slice(edit.stop);
  }
  if (write) writeFileAtomic(file, updated);
  return updated;
}

function validateProvenanceDoc(root, model, push) {
  const file = join(root, "PROVENANCE.md");
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    push("provenance.missing", "PROVENANCE.md is missing");
    return;
  }
  const blocks = expectedProvenanceBlocks(root, model);
  for (const name of SECTION_NAMES) {
    const found = findBlock(text, name);
    if (found.error) {
      push("provenance.missing-block", `PROVENANCE.md: ${found.error}`);
      continue;
    }
    if (found.actual.trimEnd() !== blocks[name].trimEnd()) {
      push("provenance.drift", `PROVENANCE.md: generated ${name} table is out of date with the manifests`);
    }
  }
}

function licenseFileExists(dir, repo, commit) {
  const slug = repo.replace("/", "-");
  const exact = `${slug}-${commit.slice(0, 7)}.txt`;
  const plain = `${slug}.txt`;
  for (const name of [exact, plain]) {
    const file = join(dir, name);
    if (existsSync(file)) {
      const st = lstatSync(file);
      if (st.isFile() && !st.isSymbolicLink() && st.size > 0) return true;
    }
  }
  return false;
}

function noticeMentions(notice, needle) {
  return notice.includes(needle);
}

function validateLegal(root, model, push) {
  for (const rel of ["LICENSE", "NOTICE"]) {
    if (!existsSync(join(root, rel))) push("legal.missing-license", `${rel} is missing`);
  }
  const licensesDir = join(root, "LICENSES");
  if (!existsSync(licensesDir) || !statSync(licensesDir).isDirectory()) {
    push("legal.missing-license", "LICENSES/ is missing");
  }

  const repoPins = [
    ...model.vendored.map((entry) => ({ repo: entry.repo, commit: entry.commit, kind: "vendored" })),
    ...model.helpers.map((helper) => ({ repo: helper.repo, commit: helper.commit, kind: `helper ${helper.id}` })),
  ];
  for (const pin of repoPins) {
    if (!licenseFileExists(licensesDir, pin.repo, pin.commit)) {
      const slug = pin.repo.replace("/", "-");
      push(
        "legal.missing-license",
        `${pin.kind} ${pin.repo}@${pin.commit.slice(0, 7)}: expected LICENSES/${slug}.txt or LICENSES/${slug}-${pin.commit.slice(0, 7)}.txt`,
      );
    }
  }

  for (const fork of model.forks) {
    const detail = fork.licenseDetail ?? "";
    for (const match of detail.matchAll(/\]\(([^)]+)\)/g)) {
      const target = match[1].trim();
      if (/^[a-z]+:/i.test(target) || target.startsWith("#")) continue;
      if (!safeRelPath(target.replace(/^\.\//, ""))) continue;
      const file = resolve(root, target.replace(/^\.\//, ""));
      if (!insideRoot(root, file) || !existsSync(file)) {
        push("legal.missing-link", `fork ${fork.id}: license link target does not exist: ${target}`);
      }
    }
  }

  const noticeFile = join(root, "NOTICE");
  if (!existsSync(noticeFile)) return;
  const notice = readFileSync(noticeFile, "utf8");
  const repos = new Set([
    ...model.vendored.map((entry) => entry.repo),
    ...model.helpers.map((helper) => helper.repo),
    ...model.forks.map((fork) => fork.upstream.repo),
  ]);
  for (const repo of [...repos].sort(compare)) {
    if (!noticeMentions(notice, repo)) {
      push("legal.notice-missing-repo", `NOTICE does not mention ${repo}`);
    }
  }
}

export function validateProvenance(root, options = {}) {
  const internal = validateManifestsInternal(root, options);
  const errors = [...internal.errors];
  let model = null;
  if (!internal.fatal) {
    try {
      model = buildModel(root, internal.raw);
      validateProvenanceDoc(root, model, (code, message) => errors.push({ code, message }));
      if (options.checkLegal !== false) {
        validateLegal(root, model, (code, message) => errors.push({ code, message }));
      }
    } catch (err) {
      errors.push({ code: "provenance.model", message: err.message });
    }
  }
  const sorted = sortErrors(errors);
  return { ok: sorted.length === 0, errors: sorted, ...(model ? { model } : {}) };
}

const USAGE = `Usage: node scripts/lib/provenance.mjs check [--json] [--root DIR] [--upstream-dir DIR] [--no-legal]
       node scripts/lib/provenance.mjs write [--root DIR]

check  Validate manifests, PROVENANCE.md generated tables and legal outputs. Exit 0 clean, 1 errors, 2 usage/runtime.
write  Rewrite the generated PROVENANCE.md tables from the manifests.
`;

function listShippedModIds(upstreamDir) {
  const dir = join(upstreamDir, "defaults", "mods");
  if (!existsSync(dir)) throw new Error(`no defaults/mods in ${upstreamDir}`);
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

async function main(argv) {
  const [command, ...rest] = argv;
  if (!command || command === "-h" || command === "--help") {
    process.stdout.write(USAGE);
    return command ? EXIT.OK : EXIT.ERROR;
  }
  let root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  let json = false;
  let upstreamDir = null;
  let checkLegal = true;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--json") json = true;
    else if (arg === "--no-legal") checkLegal = false;
    else if (arg === "--root" && i + 1 < rest.length) root = resolve(rest[++i]);
    else if (arg === "--upstream-dir" && i + 1 < rest.length) upstreamDir = resolve(rest[++i]);
    else {
      process.stderr.write(`Unknown option: ${arg}\n${USAGE}`);
      return EXIT.ERROR;
    }
  }
  if (command === "check") {
    const options = { checkLegal };
    if (upstreamDir) options.shippedModIds = listShippedModIds(upstreamDir);
    const result = validateProvenance(root, options);
    if (json) {
      process.stdout.write(stableStringify({ ok: result.ok, errors: result.errors }));
    } else if (result.ok) {
      process.stdout.write("provenance: ok\n");
    } else {
      process.stdout.write(`${result.errors.map((error) => `${error.code}: ${error.message}`).join("\n")}\n`);
    }
    return result.ok ? EXIT.OK : EXIT.PENDING;
  }
  if (command === "write") {
    updateProvenanceFile(root, { write: true });
    process.stdout.write("PROVENANCE.md: generated tables updated\n");
    return EXIT.OK;
  }
  process.stderr.write(`Unknown command: ${command}\n${USAGE}`);
  return EXIT.ERROR;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    if (code !== undefined) process.exitCode = code;
  }).catch((err) => {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = EXIT.ERROR;
  });
}
