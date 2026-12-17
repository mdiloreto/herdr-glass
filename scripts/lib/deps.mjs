// Third-party source discovery, safe updates and deferrals for vendor.json
// entries and requirements.json helper source pins. Never commits or pushes.
import crypto from "node:crypto";
import {
  copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  assertCleanTree, createItem, createReport, readJson, stableId,
  stableStringify, writeJsonAtomic,
} from "./sync-common.mjs";
import { defaultRepoUrl, fetchPinnedCheckout, git } from "./git-pin.mjs";
import {
  LICENSE_NAMES, NOTICE_NAMES, assertNotSymlink, findFile, licenseSlug,
  safeSource, validateVendorEntry,
} from "./vendor-core.mjs";
import { updateProvenanceFile, validateManifests, validateProvenance } from "./provenance.mjs";

export const DEPS_CACHE_FILE = ".herdr-glass/deps-cache.json";
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function runtimeError(message) {
  const err = new Error(message);
  err.exitCode = 2;
  return err;
}

function safeRelPath(value) {
  return typeof value === "string" && value.length > 0 && !value.startsWith("/")
    && !value.split(/[\\/]/).includes("..");
}

function loadRawManifest(root, rel) {
  const file = join(root, rel);
  try {
    return readJson(file);
  } catch (err) {
    throw runtimeError(`${rel}: ${err.message}`);
  }
}

function validateDeferral(deferral, label, push) {
  if (deferral === undefined) return;
  if (!deferral || typeof deferral !== "object" || Array.isArray(deferral)) {
    push("deps.deferral", `${label}: deferral must be an object`);
    return;
  }
  if (!SHA_RE.test(deferral.reviewedCommit ?? "")) {
    push("deps.deferral", `${label}: deferral.reviewedCommit must be a 40-hex commit`);
  }
  if (typeof deferral.rationale !== "string" || !deferral.rationale.trim()) {
    push("deps.deferral", `${label}: deferral.rationale is required`);
  }
  for (const key of ["reviewer", "reviewedAt"]) {
    if (deferral[key] !== undefined && (typeof deferral[key] !== "string" || !deferral[key].trim())) {
      push("deps.deferral", `${label}: deferral.${key} must be a non-empty string`);
    }
  }
  if (deferral.evidence !== undefined
    && (!Array.isArray(deferral.evidence) || deferral.evidence.some((entry) => typeof entry !== "string" || !entry.trim()))) {
    push("deps.deferral", `${label}: deferral.evidence must be a string array`);
  }
}

export function loadDependencySources(root) {
  const vendorPath = join(root, "vendor.json");
  const requirementsPath = join(root, "requirements.json");
  const vendor = loadRawManifest(root, "vendor.json");
  if (!Array.isArray(vendor)) throw runtimeError("vendor.json must be an array");
  const requirements = loadRawManifest(root, "requirements.json");
  if (!requirements || typeof requirements !== "object" || Array.isArray(requirements)) {
    throw runtimeError("requirements.json must be an object");
  }
  const helpers = requirements.helpers ?? {};
  if (!helpers || typeof helpers !== "object" || Array.isArray(helpers)) {
    throw runtimeError("requirements.json helpers must be an object");
  }

  const sources = [];
  const usedIds = new Map();
  const uniqueId = (base) => {
    const count = usedIds.get(base) ?? 0;
    usedIds.set(base, count + 1);
    return count === 0 ? base : `${base}.${count + 1}`;
  };
  vendor.forEach((entry, index) => {
    const destinations = Object.keys(entry?.paths ?? {}).sort(compare);
    const firstDest = destinations[0] ?? "unknown";
    sources.push({
      id: uniqueId(stableId("deps", "vendor", entry?.repo ?? "unknown", firstDest)),
      kind: "vendor",
      repo: entry?.repo,
      commit: entry?.commit,
      paths: entry?.paths ?? {},
      notices: entry?.notices ?? [],
      license: entry?.license,
      destinations,
      trackedPaths: Object.values(entry?.paths ?? {}).sort(compare),
      deferral: entry?.deferral,
      index,
    });
  });
  for (const helperId of Object.keys(helpers).sort(compare)) {
    const helper = helpers[helperId];
    sources.push({
      id: uniqueId(stableId("deps", "helper", helperId)),
      kind: "helper",
      helperId,
      repo: helper?.repo,
      commit: helper?.commit,
      package: helper?.package,
      binary: helper?.binary,
      stamp: helper?.stamp,
      mod: helper?.mod,
      needs: helper?.needs ?? [],
      destinations: [],
      trackedPaths: typeof helper?.package === "string" ? [helper.package] : [],
      deferral: helper?.deferral,
    });
  }
  sources.sort((a, b) => compare(a.id, b.id));
  return { sources, vendor, requirements, helpers, vendorPath, requirementsPath };
}

function licenseFileExists(dir, repo, commit) {
  const slug = String(repo ?? "").replace("/", "-");
  for (const name of [`${slug}-${String(commit ?? "").slice(0, 7)}.txt`, `${slug}.txt`]) {
    const file = join(dir, name);
    if (existsSync(file)) {
      const st = lstatSync(file);
      if (st.isFile() && !st.isSymbolicLink() && st.size > 0) return true;
    }
  }
  return false;
}

export function validateDependencyState(root, { loaded = loadDependencySources(root) } = {}) {
  const errors = [];
  const push = (code, message) => errors.push({ code, message });
  const seenDestinations = new Set();
  const sourcePins = new Map();

  loaded.vendor.forEach((entry, index) => {
    const label = entry?.repo ?? `vendor.json[${index}]`;
    try {
      validateVendorEntry(entry, { seen: seenDestinations });
    } catch (err) {
      push("deps.vendor", `vendor.json: ${err.message}`);
      return;
    }
    if (typeof entry.license !== "string" || !entry.license.trim()) {
      push("deps.vendor", `vendor.json: ${label} license is required`);
    }
    validateDeferral(entry.deferral, `vendor ${label}`, push);
    for (const sourcePath of Object.values(entry.paths)) {
      if (!safeRelPath(sourcePath)) {
        push("deps.vendor", `vendor ${label}: source path must be relative without ..: ${sourcePath}`);
        continue;
      }
      const key = `${entry.repo}:${sourcePath}`;
      const previous = sourcePins.get(key);
      if (previous && previous.commit !== entry.commit) {
        push("deps.pin", `source ${key} pinned to conflicting commits ${previous.commit} and ${entry.commit}`);
      } else if (!previous) {
        sourcePins.set(key, { commit: entry.commit });
      }
    }
  });

  const helperDestinations = new Set();
  for (const helperId of Object.keys(loaded.helpers).sort(compare)) {
    const helper = loaded.helpers[helperId];
    const label = `helper ${helperId}`;
    if (!helper || typeof helper !== "object" || Array.isArray(helper)) {
      push("deps.helper", `${label}: must be an object`);
      continue;
    }
    if (!REPO_RE.test(helper.repo ?? "")) push("deps.helper", `${label}: bad repo`);
    if (!SHA_RE.test(helper.commit ?? "")) push("deps.helper", `${label}: commit must be a 40-hex commit`);
    if (!safeRelPath(helper.package)) push("deps.helper", `${label}: bad package path`);
    for (const key of ["binary", "stamp"]) {
      if (!safeRelPath(helper[key])) push("deps.helper", `${label}: bad ${key}`);
      else if (helperDestinations.has(helper[key])) push("deps.helper", `${label}: duplicate ${key} ${helper[key]}`);
      else helperDestinations.add(helper[key]);
    }
    if (!Array.isArray(helper.needs) || helper.needs.some((need) => typeof need !== "string")) {
      push("deps.helper", `${label}: needs must be a string array`);
    }
    validateDeferral(helper.deferral, label, push);
  }

  const syncFiles = [
    "sync/herdr-app.json", "sync/forks.json", "sync/shipped-mod-map.json", "sync/dispositions.json",
  ];
  if (syncFiles.every((file) => existsSync(join(root, file)))) {
    const manifests = validateManifests(root);
    for (const error of manifests.errors) push(error.code, error.message);
  }

  const licensesDir = join(root, "LICENSES");
  const provenanceFile = join(root, "PROVENANCE.md");
  if (existsSync(provenanceFile)) {
    const provenance = validateProvenance(root, { checkLegal: true });
    for (const error of provenance.errors) push(error.code, error.message);
  } else if (existsSync(licensesDir)) {
    for (const source of loaded.sources) {
      if (!licenseFileExists(licensesDir, source.repo, source.commit)) {
        push("deps.license", `no license file in LICENSES for ${source.repo}@${String(source.commit).slice(0, 7)}`);
      }
    }
  }

  const deduped = [];
  const seen = new Set();
  for (const error of errors.sort((a, b) => compare(a.code, b.code) || compare(a.message, b.message))) {
    const key = `${error.code}\u0000${error.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(error);
    }
  }
  return { ok: deduped.length === 0, errors: deduped };
}

function normalizeRepoUrlFor(repoUrlFor) {
  if (typeof repoUrlFor === "function") return repoUrlFor;
  if (repoUrlFor && typeof repoUrlFor === "object") {
    return (repo) => repoUrlFor[repo] ?? defaultRepoUrl(repo);
  }
  return (repo) => defaultRepoUrl(repo);
}

function loadCache(root, cacheFile) {
  const file = cacheFile ? resolve(root, cacheFile) : join(root, DEPS_CACHE_FILE);
  if (!existsSync(file)) return null;
  try {
    const data = readJson(file);
    if (data?.schema !== 1 || !data.sources || typeof data.sources !== "object") return null;
    return data.sources;
  } catch {
    return null;
  }
}

function remoteHead(url) {
  let out;
  try {
    out = git(process.cwd(), ["ls-remote", url, "HEAD"]);
  } catch (err) {
    throw new Error(`unreachable: ${err.message}`);
  }
  let rows = out.split("\n").filter(Boolean).map((line) => line.split("\t"));
  if (rows.length === 0) {
    try {
      const fallback = git(process.cwd(), ["ls-remote", url, "refs/heads/main", "refs/heads/master"]);
      rows = fallback.split("\n").filter(Boolean).map((line) => line.split("\t"));
    } catch (err) {
      throw new Error(`unreachable: ${err.message}`);
    }
  }
  const row = rows.find(([sha]) => SHA_RE.test(sha ?? ""));
  if (!row) throw new Error("unreachable: remote has no HEAD commit");
  return row[0];
}

function parseNameStatus(output) {
  const files = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length >= 3) files.push({ status: parts[0], oldPath: parts[1], path: parts[2] });
    else if (parts.length === 2) files.push({ status: parts[0], path: parts[1] });
  }
  return files.sort((a, b) => compare(a.path, b.path));
}

function inspectChanges({ repoUrl, currentCommit, candidateCommit, trackedPaths }) {
  if (currentCommit === candidateCommit) return [];
  const tmp = mkdtempSync(join(tmpdir(), "deps-diff-"));
  try {
    git(tmp, ["init", "-q"]);
    git(tmp, ["remote", "add", "origin", repoUrl]);
    for (const commit of [currentCommit, candidateCommit]) {
      git(tmp, ["fetch", "-q", "--filter=blob:none", "--depth=1", "origin", commit]);
    }
    const args = ["diff", "--name-status", "--find-renames", currentCommit, candidateCommit];
    if (trackedPaths.length > 0) args.push("--", ...trackedPaths);
    return parseNameStatus(git(tmp, args));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function sourceAffectedFiles(source) {
  if (source.kind === "vendor") return source.destinations;
  return ["requirements.json"];
}

function sourcePathLabel(source) {
  return source.kind === "vendor"
    ? source.trackedPaths.join(", ")
    : source.package;
}

function dependencyItem(source, {
  status, classification, candidateCommit = null, evidence = [], suggestedAction = "", applyable = false,
}) {
  return createItem({
    id: source.id,
    kind: "dependency",
    status,
    classification,
    upstreamRef: {
      repo: source.repo,
      commit: candidateCommit ?? source.commit,
      currentCommit: source.commit,
      path: sourcePathLabel(source),
    },
    affectedPackFiles: sourceAffectedFiles(source),
    evidence: [`current pin ${source.repo}@${source.commit}`, ...evidence],
    suggestedAction,
    acceptance: [
      `node scripts/deps.mjs check --json reports ${source.id} up-to-date or deferred`,
      "node --test tests/*.test.cjs",
    ],
    applyable,
  });
}

function evaluateCandidate(source, { candidateCommit, changedFiles, fromCache = false }) {
  if (candidateCommit === source.commit) {
    return dependencyItem(source, {
      status: "ok",
      classification: "up-to-date",
      candidateCommit,
      evidence: [`candidate ${candidateCommit} matches pinned commit`, ...(fromCache ? ["from local cache"] : [])],
      suggestedAction: "",
    });
  }
  if (changedFiles.length === 0) {
    return dependencyItem(source, {
      status: "ok",
      classification: "up-to-date",
      candidateCommit,
      evidence: [
        `upstream HEAD ${candidateCommit} has no changes under tracked paths`,
        ...(fromCache ? ["from local cache"] : []),
      ],
      suggestedAction: "",
    });
  }
  const changeList = changedFiles.map((entry) => `${entry.status} ${entry.path}`).join(", ");
  const evidence = [
    `candidate commit ${candidateCommit}`,
    `tracked changes: ${changeList}`,
    ...(fromCache ? ["from local cache"] : []),
  ];
  if (source.deferral) {
    if (source.deferral.reviewedCommit === candidateCommit) {
      evidence.push(`deferral rationale: ${source.deferral.rationale}`);
      if (source.deferral.reviewer) evidence.push(`deferral reviewer: ${source.deferral.reviewer}`);
      if (source.deferral.reviewedAt) evidence.push(`deferral reviewedAt: ${source.deferral.reviewedAt}`);
      return dependencyItem(source, {
        status: "deferred",
        classification: "deferred",
        candidateCommit,
        evidence,
        suggestedAction: `Recorded deferral matches candidate ${candidateCommit}; no update required.`,
      });
    }
    evidence.push(`stale deferral reviewedCommit ${source.deferral.reviewedCommit ?? "missing"} does not match candidate ${candidateCommit}`);
  }
  return dependencyItem(source, {
    status: "pending",
    classification: "update-available",
    candidateCommit,
    evidence,
    suggestedAction: `Run "node scripts/deps.mjs update ${source.id}" or record a reviewed deferral with --commit ${candidateCommit}`,
    applyable: true,
  });
}

function checkItemForSource(source, { repoUrlFor, offline, cacheSources }) {
  if (offline) {
    const cached = cacheSources?.[source.id];
    if (cached && SHA_RE.test(cached.candidateCommit ?? "")) {
      const changedFiles = Array.isArray(cached.changedFiles) ? cached.changedFiles : [];
      return evaluateCandidate(source, {
        candidateCommit: cached.candidateCommit,
        changedFiles,
        fromCache: true,
      });
    }
    return dependencyItem(source, {
      status: "unverified",
      classification: "offline",
      evidence: ["offline: no cached discovery available for this source"],
      suggestedAction: "Run without --offline or provide cached discovery in .herdr-glass/deps-cache.json",
    });
  }

  let candidate;
  try {
    candidate = remoteHead(repoUrlFor(source.repo));
  } catch (err) {
    return dependencyItem(source, {
      status: "blocked",
      classification: "unreachable",
      evidence: [err.message],
      suggestedAction: "Check network or repo mapping and rerun check",
    });
  }
  if (candidate === source.commit) {
    return evaluateCandidate(source, { candidateCommit: candidate, changedFiles: [] });
  }
  let changedFiles;
  try {
    changedFiles = inspectChanges({
      repoUrl: repoUrlFor(source.repo),
      currentCommit: source.commit,
      candidateCommit: candidate,
      trackedPaths: source.trackedPaths,
    });
  } catch (err) {
    return dependencyItem(source, {
      status: "blocked",
      classification: "unreachable",
      candidateCommit: candidate,
      evidence: [`candidate commit ${candidate}`, `could not inspect changes: ${err.message}`],
      suggestedAction: "Check network or commit availability and rerun check",
    });
  }
  return evaluateCandidate(source, { candidateCommit: candidate, changedFiles });
}

export async function runDepsCheck({
  root, offline = false, repoUrlFor = null, cacheFile = null,
} = {}) {
  const loaded = loadDependencySources(root);
  const validation = validateDependencyState(root, { loaded });
  const urlFor = normalizeRepoUrlFor(repoUrlFor);
  const cacheSources = loadCache(root, cacheFile);
  const items = [
    createItem({
      id: "deps.provenance",
      kind: "legal",
      status: validation.ok ? "ok" : "failed",
      classification: validation.ok ? "ok" : "invalid",
      upstreamRef: { path: "vendor.json, requirements.json, PROVENANCE.md" },
      affectedPackFiles: ["vendor.json", "requirements.json", "PROVENANCE.md", "NOTICE", "LICENSES"],
      evidence: validation.ok
        ? ["manifest, provenance and license validation passed"]
        : validation.errors.map((error) => `${error.code}: ${error.message}`),
      suggestedAction: validation.ok ? "" : "Fix manifest, provenance or license validation errors",
      acceptance: [
        "node scripts/deps.mjs check --json reports deps.provenance ok",
        "node scripts/lib/provenance.mjs check --json",
      ],
      applyable: false,
    }),
  ];
  for (const source of loaded.sources) {
    items.push(checkItemForSource(source, { repoUrlFor: urlFor, offline, cacheSources }));
  }
  return createReport({
    title: "Dependency update check",
    command: "scripts/deps.mjs check",
    items,
    metadata: { offline, sources: loaded.sources.length },
  });
}

// ---- updates --------------------------------------------------------------

function sha256File(file) {
  return crypto.createHash("sha256").update(readFileSync(file)).digest("hex");
}

function treeSnapshot(path) {
  let st;
  try {
    st = lstatSync(path);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  if (st.isSymbolicLink()) return { type: "symlink" };
  if (st.isFile()) return { type: "file", sha256: sha256File(path) };
  if (st.isDirectory()) {
    const entries = {};
    for (const name of readdirSync(path).sort(compare)) {
      entries[name] = treeSnapshot(join(path, name));
    }
    return { type: "dir", entries };
  }
  return { type: "other" };
}

function differingTrees(localPath, upstreamPath) {
  return stableStringify(treeSnapshot(localPath)) !== stableStringify(treeSnapshot(upstreamPath));
}

function backupPaths(paths) {
  const tmp = mkdtempSync(join(tmpdir(), "deps-backup-"));
  const records = [];
  for (const path of [...new Set(paths)]) {
    let exists = true;
    try {
      lstatSync(path);
    } catch (err) {
      if (err.code === "ENOENT") exists = false;
      else throw err;
    }
    if (exists) {
      const backup = join(tmp, String(records.length));
      cpSync(path, backup, { recursive: true, verbatimSymlinks: true });
      records.push({ path, existed: true, backup });
    } else {
      records.push({ path, existed: false });
    }
  }
  return {
    restore() {
      for (const record of [...records].reverse()) {
        rmSync(record.path, { recursive: true, force: true });
        if (record.existed) {
          mkdirSync(dirname(record.path), { recursive: true });
          cpSync(record.backup, record.path, { recursive: true, verbatimSymlinks: true });
        }
      }
    },
    cleanup() {
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

function existingLicenseName(root, repo, commit) {
  const dir = join(root, "LICENSES");
  const slug = repo.replace("/", "-");
  for (const name of [`${slug}-${commit.slice(0, 7)}.txt`, `${slug}.txt`]) {
    if (existsSync(join(dir, name))) return name;
  }
  return null;
}

function planLegalFiles({
  root, repo, oldCommit, newCommit, checkout,
  sharedVendor = false, helper = false, notices = [],
}) {
  const license = findFile(checkout, LICENSE_NAMES);
  if (!license) throw new Error(`no license file in ${repo}@${newCommit}`);
  const slug = licenseSlug(repo, newCommit, { shared: sharedVendor });
  let licenseName;
  if (helper) {
    const oldName = existingLicenseName(root, repo, oldCommit);
    if (oldName && oldName.startsWith(`${slug}-${oldCommit.slice(0, 7)}`)) {
      licenseName = `${slug}-${newCommit.slice(0, 7)}.txt`;
    } else if (oldName === `${slug}.txt`) {
      licenseName = `${slug}.txt`;
    } else {
      licenseName = `${slug}-${newCommit.slice(0, 7)}.txt`;
    }
  } else {
    licenseName = `${slug}.txt`;
  }
  const files = [{ from: license, to: join(root, "LICENSES", licenseName) }];
  const notice = findFile(checkout, NOTICE_NAMES);
  if (notice) {
    const noticeName = licenseName.endsWith(".txt")
      ? `${licenseName.slice(0, -4)}.NOTICE.txt`
      : `${licenseName}.NOTICE.txt`;
    files.push({ from: notice, to: join(root, "LICENSES", noticeName) });
  }
  for (const rel of notices) {
    const from = safeSource(checkout, rel);
    const st = lstatSync(from);
    if (!st.isFile()) throw new Error(`notice is not a regular file: ${rel}`);
    files.push({ from, to: join(root, "LICENSES", `${slug}.${basename(rel)}`) });
  }
  for (const file of files) assertNotSymlink(file.to);
  return files;
}

function refreshProvenanceIfPresent(root) {
  if (existsSync(join(root, "PROVENANCE.md"))) updateProvenanceFile(root, { write: true });
}

function applyVendorSourceUpdate({ root, source, loaded, candidate, urlFor }) {
  const entry = loaded.vendor[source.index];
  const pinned = fetchPinnedCheckout({
    repo: source.repo, commit: source.commit,
    repoUrl: urlFor(source.repo), prefix: "deps-pinned-",
  });
  let candidateCheckout;
  try {
    candidateCheckout = fetchPinnedCheckout({
      repo: source.repo, commit: candidate,
      repoUrl: urlFor(source.repo), prefix: "deps-candidate-",
    });
    const copies = Object.entries(entry.paths).map(([dest, src]) => {
      assertNotSymlink(join(root, dest));
      const upstreamPinned = safeSource(pinned.checkout, src);
      if (differingTrees(join(root, dest), upstreamPinned)) {
        throw new Error(`local edits detected in ${dest}; refusing to overwrite. Convert ${dest} to a fork entry in sync/forks.json`);
      }
      const from = safeSource(candidateCheckout.checkout, src);
      return { from, to: join(root, dest), dest };
    });
    const sharedVendor = loaded.vendor.filter((vendorEntry) => vendorEntry.repo === source.repo).length > 1;
    const legalFiles = planLegalFiles({
      root, repo: source.repo, oldCommit: source.commit, newCommit: candidate,
      checkout: candidateCheckout.checkout, sharedVendor, notices: entry.notices ?? [],
    });
    const backup = backupPaths([
      ...copies.map((copy) => copy.to),
      ...legalFiles.map((file) => file.to),
      loaded.vendorPath,
      join(root, "PROVENANCE.md"),
    ]);
    try {
      for (const copy of copies) {
        rmSync(copy.to, { recursive: true, force: true });
        mkdirSync(dirname(copy.to), { recursive: true });
        cpSync(copy.from, copy.to, { recursive: true });
      }
      mkdirSync(join(root, "LICENSES"), { recursive: true });
      for (const file of legalFiles) {
        mkdirSync(dirname(file.to), { recursive: true });
        copyFileSync(file.from, file.to);
      }
      entry.commit = candidate;
      delete entry.deferral;
      writeJsonAtomic(loaded.vendorPath, loaded.vendor);
      refreshProvenanceIfPresent(root);
      return {
        applied: {
          id: source.id,
          kind: "vendor",
          repo: source.repo,
          oldCommit: source.commit,
          newCommit: candidate,
          destinations: source.destinations,
          legalFiles: legalFiles.map((file) => relative(root, file.to).split(sep).join("/")),
        },
        evidence: [
          `candidate commit ${candidate}`,
          `updated ${source.destinations.join(", ")}`,
          `refreshed legal files: ${legalFiles.map((file) => relative(root, file.to).split(sep).join("/")).join(", ")}`,
        ],
      };
    } catch (err) {
      backup.restore();
      throw err;
    } finally {
      backup.cleanup();
    }
  } finally {
    pinned.cleanup();
    if (candidateCheckout) candidateCheckout.cleanup();
  }
}

function applyHelperSourceUpdate({ root, source, loaded, candidate, urlFor }) {
  const helper = loaded.requirements.helpers[source.helperId];
  const fetched = fetchPinnedCheckout({
    repo: source.repo, commit: candidate,
    repoUrl: urlFor(source.repo), prefix: "deps-candidate-",
  });
  try {
    const packageAbs = safeSource(fetched.checkout, source.package);
    const st = lstatSync(packageAbs);
    if (!st.isDirectory() && !st.isFile()) throw new Error(`helper source is not a file or directory: ${source.package}`);
    const legalFiles = planLegalFiles({
      root, repo: source.repo, oldCommit: source.commit, newCommit: candidate,
      checkout: fetched.checkout, helper: true,
    });
    const backup = backupPaths([
      ...legalFiles.map((file) => file.to),
      loaded.requirementsPath,
      join(root, "PROVENANCE.md"),
    ]);
    try {
      mkdirSync(join(root, "LICENSES"), { recursive: true });
      for (const file of legalFiles) {
        mkdirSync(dirname(file.to), { recursive: true });
        copyFileSync(file.from, file.to);
      }
      helper.commit = candidate;
      delete helper.deferral;
      writeJsonAtomic(loaded.requirementsPath, loaded.requirements);
      refreshProvenanceIfPresent(root);
      return {
        applied: {
          id: source.id,
          kind: "helper",
          repo: source.repo,
          oldCommit: source.commit,
          newCommit: candidate,
          legalFiles: legalFiles.map((file) => relative(root, file.to).split(sep).join("/")),
        },
        evidence: [
          `candidate commit ${candidate}`,
          `validated helper source ${source.package}`,
          `updated requirements.json helpers.${source.helperId}.commit`,
        ],
      };
    } catch (err) {
      backup.restore();
      throw err;
    } finally {
      backup.cleanup();
    }
  } finally {
    fetched.cleanup();
  }
}

export async function runDepsUpdate({
  root, ids = [], all = false, repoUrlFor = null, offline = false,
} = {}) {
  if (offline) throw runtimeError("update requires upstream access; --offline is not supported for update");
  const loaded = loadDependencySources(root);
  const byId = new Map(loaded.sources.map((source) => [source.id, source]));
  let selected;
  if (all) {
    selected = loaded.sources;
  } else {
    if (!Array.isArray(ids) || ids.length === 0) throw runtimeError("update requires one or more source ids or --all");
    for (const id of ids) {
      if (!byId.has(id)) throw runtimeError(`unknown dependency id: ${id}`);
    }
    const chosen = new Set(ids);
    selected = loaded.sources.filter((source) => chosen.has(source.id));
  }
  if (existsSync(join(root, ".git"))) assertCleanTree(root);
  const urlFor = normalizeRepoUrlFor(repoUrlFor);
  const items = [];
  const applied = [];
  const failed = [];
  for (const source of selected) {
    try {
      for (const path of source.trackedPaths) {
        if (!safeRelPath(path)) throw new Error(`source escapes checkout: ${path}`);
      }
      const candidate = remoteHead(urlFor(source.repo));
      if (candidate === source.commit) {
        items.push(dependencyItem(source, {
          status: "ok",
          classification: "up-to-date",
          candidateCommit: candidate,
          evidence: [`candidate ${candidate} matches pinned commit`],
        }));
        continue;
      }
      const changedFiles = inspectChanges({
        repoUrl: urlFor(source.repo),
        currentCommit: source.commit,
        candidateCommit: candidate,
        trackedPaths: source.trackedPaths,
      });
      if (changedFiles.length === 0) {
        items.push(dependencyItem(source, {
          status: "ok",
          classification: "up-to-date",
          candidateCommit: candidate,
          evidence: [`upstream HEAD ${candidate} has no changes under tracked paths`],
        }));
        continue;
      }
      const result = source.kind === "vendor"
        ? applyVendorSourceUpdate({ root, source, loaded, candidate, urlFor })
        : applyHelperSourceUpdate({ root, source, loaded, candidate, urlFor });
      applied.push(result.applied);
      items.push(dependencyItem(source, {
        status: "ok",
        classification: "updated",
        candidateCommit: candidate,
        evidence: result.evidence,
      }));
    } catch (err) {
      failed.push({ id: source.id, error: err.message });
      items.push(dependencyItem(source, {
        status: "failed",
        classification: "failed",
        evidence: [`update failed: ${err.message}`],
        suggestedAction: "Fix the problem or record a reviewed deferral with the candidate commit",
      }));
    }
  }
  const report = createReport({
    title: "Dependency updates",
    command: "scripts/deps.mjs update",
    items,
    metadata: { applied, failed },
  });
  return { report, applied, failed };
}

// ---- deferrals ------------------------------------------------------------

export function recordDependencyDeferral(root, id, {
  commit, rationale, reviewedAt = null, reviewer = null,
} = {}) {
  const loaded = loadDependencySources(root);
  const source = loaded.sources.find((entry) => entry.id === id);
  if (!source) throw runtimeError(`unknown dependency id: ${id}`);
  if (!SHA_RE.test(commit ?? "")) throw runtimeError("defer --commit must be a 40-hex commit");
  if (typeof rationale !== "string" || !rationale.trim()) throw runtimeError("defer --rationale is required");
  const deferral = { reviewedCommit: commit, rationale: rationale.trim() };
  for (const [key, value] of [["reviewer", reviewer], ["reviewedAt", reviewedAt]]) {
    if (value !== null && value !== undefined) {
      if (typeof value !== "string" || !value.trim()) throw runtimeError(`defer --${key} must be non-empty`);
      deferral[key] = value.trim();
    }
  }
  if (source.kind === "vendor") {
    loaded.vendor[source.index].deferral = deferral;
    writeJsonAtomic(loaded.vendorPath, loaded.vendor);
  } else {
    loaded.requirements.helpers[source.helperId].deferral = deferral;
    writeJsonAtomic(loaded.requirementsPath, loaded.requirements);
  }
  return { item: id, kind: source.kind, deferral };
}
