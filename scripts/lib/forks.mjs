// Fork upstream discovery, three-way integration, resumable conflicts,
// verification, version bumps and reviewed deferrals. Never commits or pushes.
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import {
  assertCleanTree, createItem, createReport, isMissingCommand, readJson,
  runCommand, stableStringify, writeFileAtomic, writeJsonAtomic,
} from "./sync-common.mjs";
import { defaultRepoUrl, git, resolveRef } from "./git-pin.mjs";
import { updateProvenanceFile, validateProvenance } from "./provenance.mjs";

export const FORK_STATE_FILE = ".herdr-glass/state/forks.json";
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const MOD_PATH_RE = /^mods\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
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

function gitBuffer(cwd, args) {
  try {
    return spawnSync("git", args, {
      cwd,
      maxBuffer: 128 * 1024 * 1024,
      encoding: "buffer",
    });
  } catch (err) {
    throw new Error(`git ${args[0] ?? ""} failed: ${err.message}`);
  }
}

function gitBufferOk(cwd, args) {
  const res = gitBuffer(cwd, args);
  if (res.error) throw new Error(`git ${args[0] ?? ""} failed: ${res.error.message}`);
  if (res.status !== 0) {
    const detail = (res.stderr || Buffer.alloc(0)).toString("utf8").trim();
    throw new Error(`git ${args[0] ?? ""} failed${detail ? `: ${detail.split("\n").slice(-2).join(" ")}` : ""}`);
  }
  return res.stdout;
}

function normalizeRepoUrlFor(repoUrlFor) {
  if (typeof repoUrlFor === "function") return repoUrlFor;
  if (repoUrlFor && typeof repoUrlFor === "object") {
    return (repo) => repoUrlFor[repo] ?? defaultRepoUrl(repo);
  }
  return (repo) => defaultRepoUrl(repo);
}

// ---- manifest and state ---------------------------------------------------

export function loadForks(root) {
  const forksPath = join(root, "sync", "forks.json");
  let data;
  try {
    data = readJson(forksPath);
  } catch (err) {
    throw runtimeError(`sync/forks.json: ${err.message}`);
  }
  if (!data || typeof data !== "object" || data.schema !== 1 || !Array.isArray(data.forks)) {
    throw runtimeError("sync/forks.json must be { schema: 1, forks: [...] }");
  }
  return { forksPath, data, forks: data.forks };
}

function validateDeferral(deferral, label, push) {
  if (deferral === undefined) return;
  if (!deferral || typeof deferral !== "object" || Array.isArray(deferral)) {
    push("forks.deferral", `${label}: deferral must be an object`);
    return;
  }
  if (!SHA_RE.test(deferral.reviewedCommit ?? "")) {
    push("forks.deferral", `${label}: deferral.reviewedCommit must be a 40-hex commit`);
  }
  if (typeof deferral.rationale !== "string" || !deferral.rationale.trim()) {
    push("forks.deferral", `${label}: deferral.rationale is required`);
  }
  for (const key of ["reviewer", "reviewedAt"]) {
    if (deferral[key] !== undefined && (typeof deferral[key] !== "string" || !deferral[key].trim())) {
      push("forks.deferral", `${label}: deferral.${key} must be a non-empty string`);
    }
  }
}

export function validateForkState(root, { loaded = loadForks(root) } = {}) {
  const errors = [];
  const push = (code, message) => errors.push({ code, message });
  const ids = new Set();
  const mods = new Set();
  for (const fork of loaded.forks) {
    const label = fork?.id ?? "(unknown)";
    if (!fork || typeof fork !== "object" || Array.isArray(fork)) {
      push("forks.manifest", `${label}: fork entry must be an object`);
      continue;
    }
    if (typeof fork.id !== "string" || !/^[a-z0-9][a-z0-9_.-]*$/.test(fork.id)) {
      push("forks.manifest", `${label}: invalid fork id`);
    } else if (ids.has(fork.id)) {
      push("forks.manifest", `duplicate fork id: ${fork.id}`);
    } else {
      ids.add(fork.id);
    }
    if (!MOD_PATH_RE.test(fork.mod ?? "")) {
      push("forks.manifest", `${label}: mod must be mods/<name>`);
    } else {
      if (mods.has(fork.mod)) push("forks.manifest", `duplicate fork mod path: ${fork.mod}`);
      mods.add(fork.mod);
      if (!existsSync(join(root, fork.mod))) push("forks.missing-mod", `${label}: ${fork.mod} does not exist`);
    }
    if (!fork.upstream || typeof fork.upstream !== "object" || Array.isArray(fork.upstream)) {
      push("forks.manifest", `${label}: upstream is required`);
    } else {
      if (!REPO_RE.test(fork.upstream.repo ?? "")) push("forks.manifest", `${label}: bad upstream.repo`);
      if (!safeRelPath(fork.upstream.path)) push("forks.manifest", `${label}: bad upstream.path`);
    }
    if (!SHA_RE.test(fork.baseCommit ?? "")) push("forks.manifest", `${label}: baseCommit must be a 40-hex commit`);
    if (typeof fork.license !== "string" || !fork.license.trim()) push("forks.manifest", `${label}: license is required`);
    if (typeof fork.notes !== "string" || !fork.notes.trim()) push("forks.manifest", `${label}: notes are required`);
    validateDeferral(fork.deferral, `fork ${label}`, push);
  }
  if (existsSync(join(root, "PROVENANCE.md"))) {
    const provenance = validateProvenance(root, { checkLegal: true });
    for (const error of provenance.errors) push(error.code, error.message);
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

function forkEntry(root, id) {
  const loaded = loadForks(root);
  const fork = loaded.forks.find((entry) => entry.id === id);
  if (!fork) throw runtimeError(`unknown fork id: ${id}`);
  return { loaded, fork };
}

function stateFile(root) {
  return join(root, FORK_STATE_FILE);
}

function readState(root) {
  const file = stateFile(root);
  if (!existsSync(file)) return { schema: 1, syncs: {} };
  let data;
  try {
    data = readJson(file);
  } catch (err) {
    throw runtimeError(`${FORK_STATE_FILE}: ${err.message}`);
  }
  if (!data || data.schema !== 1 || !data.syncs || typeof data.syncs !== "object") {
    throw runtimeError(`${FORK_STATE_FILE} must be { schema: 1, syncs: {} }`);
  }
  return data;
}

function writeState(root, state) {
  const file = stateFile(root);
  if (Object.keys(state.syncs).length === 0) {
    rmSync(file, { force: true });
  } else {
    writeJsonAtomic(file, state);
  }
}

// ---- upstream mirror ------------------------------------------------------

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

function hasCommit(mirror, sha) {
  try {
    gitBufferOk(mirror.tmp, ["cat-file", "-e", `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

function createMirror(url) {
  const tmp = mkdtempSync(join(tmpdir(), "forks-repo-"));
  const cleanup = () => rmSync(tmp, { recursive: true, force: true });
  try {
    const head = remoteHead(url);
    git(tmp, ["init", "-q"]);
    git(tmp, ["remote", "add", "origin", url]);
    git(tmp, ["fetch", "-q", "--filter=blob:none", "origin", head]);
    const mirror = {
      tmp,
      url,
      head,
      cleanup,
      ensure(commit) {
        if (hasCommit(mirror, commit)) return;
        git(tmp, ["fetch", "-q", "--filter=blob:none", "origin", commit]);
        if (!hasCommit(mirror, commit)) throw new Error(`commit not found upstream: ${commit}`);
      },
    };
    return mirror;
  } catch (err) {
    cleanup();
    throw err;
  }
}

function parseNameStatus(output) {
  const files = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length >= 3) files.push({ status: parts[0], oldPath: parts[1], path: parts[2] });
    else if (parts.length === 2) files.push({ status: parts[0], path: parts[1] });
  }
  return files;
}

function parseLog(output) {
  const commits = [];
  for (const chunk of output.split("\x1e")) {
    if (!chunk.trim()) continue;
    const [header, ...rest] = chunk.split("\n");
    const [commit, subject = ""] = header.split("\x1f");
    if (!commit) continue;
    commits.push({ commit, subject, files: parseNameStatus(rest.join("\n")) });
  }
  return commits;
}

function listCommitsTouching(mirror, from, to, paths) {
  if (from === to) return [];
  const args = ["log", "--format=%x1e%H%x1f%s", "--name-status", "--find-renames", `${from}..${to}`];
  if (paths.length > 0) args.push("--", ...paths);
  return parseLog(gitBufferOk(mirror.tmp, args).toString("utf8"));
}

function listCommitFiles(mirror, commit) {
  const out = gitBufferOk(mirror.tmp, ["show", "--format=", "--name-status", "--find-renames", commit]).toString("utf8");
  return parseNameStatus(out);
}

function listTreePaths(mirror, commit, prefixPath) {
  const out = gitBufferOk(mirror.tmp, ["ls-tree", "-r", "--name-only", commit, "--", prefixPath]).toString("utf8");
  return out.split(/\r?\n/).filter(Boolean);
}

function deriveMovedPrefix(oldBase, files) {
  const counts = new Map();
  const addCandidate = (prefix) => {
    if (!prefix) return;
    counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
  };
  for (const file of files) {
    if (file.status.startsWith("R") || file.status.startsWith("C")) {
      const oldPath = file.oldPath ?? "";
      const newPath = file.path ?? "";
      if (oldPath === oldBase) return newPath;
      if (!oldPath.startsWith(`${oldBase}/`)) continue;
      const suffix = oldPath.slice(oldBase.length + 1);
      if (newPath === suffix) return newPath;
      if (newPath.endsWith(`/${suffix}`)) {
        addCandidate(newPath.slice(0, newPath.length - suffix.length - 1));
      }
    }
  }
  if (counts.size === 0) {
    const deleted = [];
    const added = [];
    for (const file of files) {
      if (file.path?.startsWith(`${oldBase}/`)) deleted.push(file.path.slice(oldBase.length + 1));
      else if (!file.path?.startsWith(oldBase)) added.push(file.path ?? "");
    }
    for (const suffix of deleted) {
      for (const addedPath of added) {
        if (addedPath.endsWith(`/${suffix}`)) addCandidate(addedPath.slice(0, addedPath.length - suffix.length - 1));
        else if (addedPath === suffix) return addedPath;
      }
    }
  }
  if (counts.size === 0) return null;
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || compare(a[0], b[0]))[0][0];
}

function detectPathMove(mirror, base, head, oldPath) {
  const oldHeadPaths = listTreePaths(mirror, head, oldPath);
  if (oldHeadPaths.length > 0) return { path: oldPath, moved: false, disappeared: false };
  const oldBasePaths = listTreePaths(mirror, base, oldPath);
  if (oldBasePaths.length === 0) return { path: oldPath, moved: false, disappeared: false };
  const commits = listCommitsTouching(mirror, base, head, [oldPath]);
  for (const commit of commits) {
    const files = listCommitFiles(mirror, commit.commit);
    const moved = deriveMovedPrefix(oldPath, files);
    if (moved && moved !== oldPath && listTreePaths(mirror, head, moved).length > 0) {
      return { path: moved, moved: true, disappeared: false };
    }
  }
  return { path: oldPath, moved: false, disappeared: true };
}

function discoverForkChanges(mirror, fork) {
  const base = fork.baseCommit;
  const head = mirror.head;
  mirror.ensure(base);
  if (base === head) {
    return {
      head, candidatePath: fork.upstream.path, moved: false, disappeared: false,
      commits: [], changedFiles: [],
    };
  }
  const move = detectPathMove(mirror, base, head, fork.upstream.path);
  const candidatePath = move.path;
  const paths = candidatePath === fork.upstream.path
    ? [fork.upstream.path]
    : [fork.upstream.path, candidatePath];
  const commits = listCommitsTouching(mirror, base, head, paths);
  const seen = new Map();
  for (const commit of commits) {
    for (const file of commit.files) {
      const key = `${file.status}|${file.oldPath ?? ""}|${file.path}`;
      if (!seen.has(key)) seen.set(key, file);
    }
  }
  const changedFiles = [...seen.values()].sort((a, b) => compare(a.path, b.path));
  return {
    head, candidatePath, moved: move.moved, disappeared: move.disappeared,
    commits, changedFiles,
  };
}

function listTree(mirror, commit, path) {
  mirror.ensure(commit);
  const out = gitBufferOk(mirror.tmp, ["ls-tree", "-r", commit, "--", path]).toString("utf8");
  const files = new Map();
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^(\d+) \w+ ([0-9a-f]+)\t(.+)$/.exec(line);
    if (!match) continue;
    const [, mode, blob, filePath] = match;
    let rel;
    if (filePath === path) rel = basename(path);
    else if (filePath.startsWith(`${path}/`)) rel = filePath.slice(path.length + 1);
    else continue;
    files.set(rel, {
      content: gitBufferOk(mirror.tmp, ["cat-file", "blob", blob]),
      mode,
      symlink: mode === "120000",
    });
  }
  return files;
}

function readLocalTree(dir) {
  const files = new Map();
  if (!existsSync(dir)) return files;
  const walk = (abs, rel) => {
    for (const entry of readdirSync(abs, { withFileTypes: true }).sort((a, b) => compare(a.name, b.name))) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      const full = join(abs, entry.name);
      if (entry.isDirectory()) walk(full, nextRel);
      else if (entry.isFile()) files.set(nextRel, readFileSync(full));
    }
  };
  walk(dir, "");
  return files;
}

function bufferEqual(a, b) {
  if (a === undefined || b === undefined) return a === b;
  return Buffer.compare(a, b) === 0;
}

function diffTrees(local, base) {
  const modified = [];
  const added = [];
  const removed = [];
  for (const rel of [...new Set([...local.keys(), ...base.keys()])].sort(compare)) {
    const localEntry = local.get(rel);
    const baseEntry = base.get(rel);
    const localBuf = localEntry?.content ?? localEntry;
    const baseBuf = baseEntry?.content ?? baseEntry;
    if (!baseEntry && localBuf !== undefined) added.push(rel);
    else if (baseEntry && localBuf === undefined) removed.push(rel);
    else if (!bufferEqual(localBuf, baseBuf)) modified.push(rel);
  }
  return { modified, added, removed };
}

function divergenceSummary(diff) {
  return `local divergence: modified ${diff.modified.length}, added ${diff.added.length}, removed ${diff.removed.length}`;
}

// ---- check ----------------------------------------------------------------

function sourceItem(fork, {
  status, classification, head = null, evidence = [], suggestedAction = "", applyable = false, movedTo = null, commits = [],
}) {
  return createItem({
    id: `forks.${fork.id}`,
    kind: "fork",
    status,
    classification,
    upstreamRef: {
      repo: fork.upstream.repo,
      commit: head ?? fork.baseCommit,
      currentCommit: fork.baseCommit,
      path: fork.upstream.path,
      ...(movedTo ? { movedTo } : {}),
      ...(commits.length > 0 ? { commits: commits.map((entry) => entry.commit) } : {}),
    },
    affectedPackFiles: [fork.mod],
    evidence: [`base commit ${fork.baseCommit}`, ...evidence],
    suggestedAction,
    acceptance: [
      `node scripts/forks.mjs check --json reports forks.${fork.id} up-to-date or deferred`,
      `node scripts/forks.mjs verify ${fork.id} passes or reports herdr-app unverified`,
    ],
    applyable,
  });
}

function buildCheckItem({ fork, mirror, repoError, offline }) {
  if (offline) {
    return sourceItem(fork, {
      status: "unverified",
      classification: "offline",
      evidence: ["offline: fork discovery was not fetched"],
      suggestedAction: "Run without --offline to fetch and compare upstream commits",
    });
  }
  if (repoError) {
    return sourceItem(fork, {
      status: "blocked",
      classification: "unreachable",
      evidence: [repoError.message],
      suggestedAction: "Check network or repo mapping and rerun check",
    });
  }
  try {
    mirror.ensure(fork.baseCommit);
    const discovery = discoverForkChanges(mirror, fork);
    const baseTree = listTree(mirror, fork.baseCommit, fork.upstream.path);
    const localTree = readLocalTree(join(mirror.root, fork.mod));
    const diff = diffTrees(localTree, baseTree);
    const movedEvidence = discovery.moved ? [`upstream path moved: ${fork.upstream.path} -> ${discovery.candidatePath}`] : [];
    if (discovery.disappeared) movedEvidence.push(`upstream path disappeared at head: ${fork.upstream.path}`);
    const commonEvidence = [
      `upstream head ${discovery.head}`,
      ...movedEvidence,
      divergenceSummary(diff),
    ];
    if (discovery.commits.length === 0) {
      return sourceItem(fork, {
        status: "ok",
        classification: "up-to-date",
        head: discovery.head,
        movedTo: discovery.moved ? discovery.candidatePath : null,
        evidence: [
          ...commonEvidence,
          fork.baseCommit === discovery.head
            ? "pinned base matches upstream head"
            : "no commits touching the upstream path since base",
        ],
        suggestedAction: "",
      });
    }
    const commitsEvidence = discovery.commits.map((commit) => `commit ${commit.commit}: ${commit.subject}`);
    const changedEvidence = discovery.changedFiles.length > 0
      ? `changed files: ${discovery.changedFiles.map((file) =>
        (file.oldPath ? `${file.status} ${file.oldPath} -> ${file.path}` : `${file.status} ${file.path}`)).join(", ")}`
      : "changed files: none under tracked path";
    const evidence = [...commonEvidence, ...commitsEvidence, changedEvidence];
    if (fork.deferral) {
      if (fork.deferral.reviewedCommit === discovery.head) {
        evidence.push(`deferral rationale: ${fork.deferral.rationale}`);
        if (fork.deferral.reviewer) evidence.push(`deferral reviewer: ${fork.deferral.reviewer}`);
        if (fork.deferral.reviewedAt) evidence.push(`deferral reviewedAt: ${fork.deferral.reviewedAt}`);
        return sourceItem(fork, {
          status: "deferred",
          classification: "deferred",
          head: discovery.head,
          movedTo: discovery.moved ? discovery.candidatePath : null,
          commits: discovery.commits,
          evidence,
          suggestedAction: `Recorded deferral matches upstream head ${discovery.head}; no sync required.`,
        });
      }
      evidence.push(`stale deferral reviewedCommit ${fork.deferral.reviewedCommit ?? "missing"} does not match upstream head ${discovery.head}`);
    }
    return sourceItem(fork, {
      status: "pending",
      classification: "update-available",
      head: discovery.head,
      movedTo: discovery.moved ? discovery.candidatePath : null,
      commits: discovery.commits,
      evidence,
      suggestedAction: `Run "node scripts/forks.mjs sync ${fork.id}" or record a reviewed deferral with --commit ${discovery.head}`,
      applyable: true,
    });
  } catch (err) {
    return sourceItem(fork, {
      status: "blocked",
      classification: "unreachable",
      evidence: [err.message],
      suggestedAction: "Check network, base commit availability or repo mapping and rerun check",
    });
  }
}

export async function runForksCheck({
  root, offline = false, repoUrlFor = null,
} = {}) {
  const loaded = loadForks(root);
  const validation = validateForkState(root, { loaded });
  const urlFor = normalizeRepoUrlFor(repoUrlFor);
  const items = [
    createItem({
      id: "forks.provenance",
      kind: "legal",
      status: validation.ok ? "ok" : "failed",
      classification: validation.ok ? "ok" : "invalid",
      upstreamRef: { path: "sync/forks.json, PROVENANCE.md" },
      affectedPackFiles: ["sync/forks.json", "PROVENANCE.md"],
      evidence: validation.ok
        ? ["fork manifest and generated provenance validation passed"]
        : validation.errors.map((error) => `${error.code}: ${error.message}`),
      suggestedAction: validation.ok ? "" : "Fix the fork manifest or PROVENANCE.md validation errors",
      acceptance: [
        "node scripts/forks.mjs check --json reports forks.provenance ok",
        "node scripts/lib/provenance.mjs check --json",
      ],
      applyable: false,
    }),
  ];
  const repoCache = new Map();
  const mirrors = [];
  const urlCalls = new Map();
  const getRepo = (repo) => {
    if (repoCache.has(repo)) return repoCache.get(repo);
    let record;
    try {
      if (!urlCalls.has(repo)) {
        urlCalls.set(repo, urlFor(repo));
      }
      const url = urlCalls.get(repo);
      const mirror = createMirror(url);
      mirror.root = root;
      mirrors.push(mirror);
      record = { mirror };
    } catch (err) {
      record = { error: err };
    }
    repoCache.set(repo, record);
    return record;
  };
  try {
    for (const fork of loaded.forks) {
      if (offline) {
        items.push(buildCheckItem({ fork, mirror: null, repoError: null, offline: true }));
        continue;
      }
      const repo = getRepo(fork.upstream.repo);
      if (repo.error) {
        items.push(sourceItem(fork, {
          status: "blocked",
          classification: "unreachable",
          evidence: [repo.error.message],
          suggestedAction: "Check network or repo mapping and rerun check",
        }));
        continue;
      }
      // A mirror is rooted at the pack root for local divergence; fork mod paths
      // are resolved relative to root by buildCheckItem.
      const item = buildCheckItem({ fork, mirror: { ...repo.mirror, root }, repoError: null, offline: false });
      items.push(item);
    }
  } finally {
    for (const mirror of mirrors) mirror.cleanup();
  }
  return createReport({
    title: "Fork upstream sync check",
    command: "scripts/forks.mjs check",
    items,
    metadata: { offline, forks: loaded.forks.length },
  });
}

// ---- verification ---------------------------------------------------------

function discoverForkTests(root, forkId) {
  const dir = join(root, "tests");
  if (!existsSync(dir)) return [];
  const matches = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => compare(a.name, b.name))) {
    if (!entry.isFile() || !/\.test\.(?:c|m)?js$/.test(entry.name)) continue;
    const rel = `tests/${entry.name}`;
    const full = join(dir, entry.name);
    let text = "";
    try {
      text = readFileSync(full, "utf8");
    } catch {
      continue;
    }
    if (entry.name.includes(forkId) || text.includes(`mods/${forkId}`) || text.includes(`"${forkId}"`) || text.includes(`'${forkId}'`)) {
      matches.push(rel);
    }
  }
  return matches;
}

export function verifyFork({ root, fork, herdrApp = "herdr-app", runner = runCommand } = {}) {
  const items = [];
  const tests = discoverForkTests(root, fork.id);
  if (tests.length === 0) {
    items.push(createItem({
      id: `forks.${fork.id}.verify.tests`,
      kind: "test",
      status: "ok",
      classification: "ok",
      upstreamRef: { repo: fork.upstream.repo, commit: fork.baseCommit, path: fork.upstream.path },
      affectedPackFiles: [fork.mod],
      evidence: ["no mod-specific tests found under tests/"],
      suggestedAction: "",
      acceptance: [`node --test tests/*.test.cjs`],
      applyable: false,
    }));
  } else {
    const childEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (!key.startsWith("NODE_TEST_CONTEXT") && !key.startsWith("NODE_TEST_WORKER")) childEnv[key] = value;
    }
    const res = runner(process.execPath, ["--test", ...tests], { cwd: root, env: childEnv });
    const evidence = [`command: ${res.command}`, `exit code: ${res.exitCode}`];
    if (!res.ok) {
      const detail = `${res.stderr || ""}${res.stdout || ""}`.trim().split("\n").slice(-4).join(" | ");
      if (detail) evidence.push(`output: ${detail}`);
    }
    items.push(createItem({
      id: `forks.${fork.id}.verify.tests`,
      kind: "test",
      status: res.ok ? "ok" : "failed",
      classification: res.ok ? "ok" : "failed",
      upstreamRef: { repo: fork.upstream.repo, commit: fork.baseCommit, path: fork.upstream.path },
      affectedPackFiles: [fork.mod],
      evidence,
      suggestedAction: res.ok ? "" : "Fix the failing fork tests before finalizing the sync",
      acceptance: [`node --test ${tests.join(" ")}`],
      applyable: false,
    }));
  }
  const app = runner(herdrApp, ["check", fork.mod], { cwd: root });
  let appStatus = "ok";
  let appClassification = "ok";
  let appEvidence = [`command: ${app.command}`, `exit code: ${app.exitCode}`];
  let appSuggested = "";
  if (isMissingCommand(app)) {
    appStatus = "unverified";
    appClassification = "unverified";
    appEvidence = [`command: ${app.command}`, "herdr-app is not available in this environment"];
    appSuggested = "Run herdr-app check on a machine with Herdr App installed or record a release waiver";
  } else if (!app.ok) {
    appStatus = "failed";
    appClassification = "failed";
    const detail = `${app.stderr || ""}${app.stdout || ""}`.trim().split("\n").slice(-4).join(" | ");
    if (detail) appEvidence.push(`output: ${detail}`);
    appSuggested = "Fix the herdr-app check failure before finalizing the sync";
  }
  items.push(createItem({
    id: `forks.${fork.id}.verify.herdr-app`,
    kind: "live",
    status: appStatus,
    classification: appClassification,
    upstreamRef: { repo: fork.upstream.repo, commit: fork.baseCommit, path: fork.upstream.path },
    affectedPackFiles: [fork.mod],
    evidence: appEvidence,
    suggestedAction: appSuggested,
    acceptance: [`herdr-app check ${fork.mod}`],
    applyable: false,
  }));
  const failed = items.some((item) => item.id.endsWith(".verify.tests") && item.status === "failed")
    || appStatus === "failed";
  return { items, failed, unverified: appStatus === "unverified" };
}

export async function runForksVerify({
  root, id, herdrApp = "herdr-app", runner = runCommand,
} = {}) {
  const { fork } = forkEntry(root, id);
  const verification = verifyFork({ root, fork, herdrApp, runner });
  return createReport({
    title: `Fork verification: ${id}`,
    command: "scripts/forks.mjs verify",
    items: verification.items,
    metadata: { fork: id, failed: verification.failed, unverified: verification.unverified },
  });
}

// ---- merge / sync ---------------------------------------------------------

const CONFLICT_MARKER_RE = /^(<{7}|={7}|>{7})(?:\s|$)/m;

function hasConflictMarkers(buffer) {
  if (!buffer) return false;
  return CONFLICT_MARKER_RE.test(buffer.toString("utf8"));
}

function isBinaryBuffer(buffer) {
  return buffer?.includes(0) ?? false;
}

function mergeText(ours, base, theirs, tmpDir, seq) {
  const oursPath = join(tmpDir, `ours-${seq}`);
  const basePath = join(tmpDir, `base-${seq}`);
  const theirsPath = join(tmpDir, `theirs-${seq}`);
  writeFileSync(oursPath, ours ?? Buffer.alloc(0));
  writeFileSync(basePath, base ?? Buffer.alloc(0));
  writeFileSync(theirsPath, theirs ?? Buffer.alloc(0));
  const res = spawnSync("git", [
    "merge-file", "-p", "-L", "local", "-L", "base", "-L", "upstream",
    oursPath, basePath, theirsPath,
  ], { maxBuffer: 128 * 1024 * 1024 });
  if (res.error) throw res.error;
  if (res.status === null || res.status >= 128) {
    const detail = (res.stderr || Buffer.alloc(0)).toString("utf8").trim();
    throw new Error(`git merge-file failed${detail ? `: ${detail}` : ""}`);
  }
  return {
    content: res.stdout,
    conflict: res.status > 0,
    markers: res.status > 0,
  };
}

function decideMerge({ base, theirs, ours, tmpDir, seq }) {
  const hasBase = base !== undefined;
  const hasTheirs = theirs !== undefined;
  const hasOurs = ours !== undefined;
  if (!hasBase && !hasTheirs) return { action: "keep" };
  if (!hasBase && hasTheirs) {
    if (!hasOurs) return { action: "write", content: theirs };
    if (bufferEqual(ours, theirs)) return { action: "keep" };
    if (isBinaryBuffer(ours) || isBinaryBuffer(theirs)) {
      return { action: "keep", conflict: { kind: "binary", markers: false } };
    }
    const merged = mergeText(ours, Buffer.alloc(0), theirs, tmpDir, seq);
    return merged.conflict
      ? { action: "write", content: merged.content, conflict: { kind: "content", markers: true } }
      : { action: "write", content: merged.content };
  }
  if (hasBase && hasTheirs) {
    if (!hasOurs) {
      if (bufferEqual(base, theirs)) return { action: "keep" };
      return { action: "keep", conflict: { kind: "delete-modify", markers: false } };
    }
    if (bufferEqual(base, theirs)) return { action: "keep" };
    if (bufferEqual(base, ours)) return { action: "write", content: theirs };
    if (bufferEqual(ours, theirs)) return { action: "keep" };
    if (isBinaryBuffer(ours) || isBinaryBuffer(base) || isBinaryBuffer(theirs)) {
      return { action: "keep", conflict: { kind: "binary", markers: false } };
    }
    const merged = mergeText(ours, base, theirs, tmpDir, seq);
    return merged.conflict
      ? { action: "write", content: merged.content, conflict: { kind: "content", markers: true } }
      : { action: "write", content: merged.content };
  }
  // base exists, theirs absent (upstream deletion)
  if (!hasOurs) return { action: "keep" };
  if (bufferEqual(base, ours)) return { action: "delete" };
  return { action: "keep", conflict: { kind: "delete-modify", markers: false } };
}

function backupWorkspace(root, paths) {
  const tmp = mkdtempSync(join(tmpdir(), "forks-backup-"));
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

function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(.*)$/.exec(String(version ?? ""));
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), suffix: match[4] };
}

export function bumpModVersion(id, currentVersion, upstreamVersion = null) {
  if (id === "preview-plus") {
    const match = /^(\d+)\.(\d+)\.(\d+)-glass\.(\d+)$/.exec(String(currentVersion ?? ""));
    if (match) {
      const [, major, minor, patch, glass] = match;
      const oldUpstream = `${major}.${minor}.${Math.max(0, Number(patch) - 1)}`;
      if (upstreamVersion && upstreamVersion !== oldUpstream) {
        const up = parseVersion(upstreamVersion);
        if (up) return `${up.major}.${up.minor}.${up.patch + 1}-glass.1`;
      }
      return `${major}.${minor}.${patch}-glass.${Number(glass) + 1}`;
    }
  }
  const parsed = parseVersion(currentVersion);
  if (!parsed) return null;
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}${parsed.suffix ?? ""}`;
}

function applyVersionBump(root, fork, upstreamVersion = null) {
  const modJson = join(root, fork.mod, "mod.json");
  if (!existsSync(modJson)) return null;
  const data = readJson(modJson);
  if (typeof data.version !== "string") return null;
  const oldVersion = data.version;
  const newVersion = bumpModVersion(fork.id, oldVersion, upstreamVersion);
  if (!newVersion || newVersion === oldVersion) return null;
  data.version = newVersion;
  writeJsonAtomic(modJson, data);
  return { file: `mods/${fork.id}/mod.json`, from: oldVersion, to: newVersion };
}

function unifiedWorkspaceReport({ root, fork, mirror, command, summaryItem, verification, metadata = {} }) {
  const items = [summaryItem, ...(verification?.items ?? [])];
  return createReport({
    title: `Fork sync: ${fork.id}`,
    command,
    items,
    metadata: { fork: fork.id, ...metadata },
  });
}

function syncItem(fork, {
  status, classification, evidence, suggestedAction = "", fromCommit = null, toCommit = null,
}) {
  return createItem({
    id: `forks.${fork.id}.sync`,
    kind: "fork",
    status,
    classification,
    upstreamRef: {
      repo: fork.upstream.repo,
      commit: toCommit ?? fork.baseCommit,
      currentCommit: fromCommit ?? fork.baseCommit,
      path: fork.upstream.path,
    },
    affectedPackFiles: [fork.mod, "sync/forks.json"],
    evidence: [`base commit ${fromCommit ?? fork.baseCommit}`, ...(toCommit ? [`candidate commit ${toCommit}`] : []), ...evidence],
    suggestedAction,
    acceptance: [
      `node scripts/forks.mjs check --json reports forks.${fork.id} up-to-date or deferred`,
      `node --test tests/*.test.cjs`,
    ],
    applyable: false,
  });
}

function conflictItems(fork, conflicts, candidateCommit) {
  return conflicts.map((conflict) => createItem({
    id: conflict.id,
    kind: "fork",
    status: "failed",
    classification: "conflict",
    upstreamRef: {
      repo: fork.upstream.repo,
      commit: candidateCommit,
      path: fork.upstream.path,
      file: conflict.file,
      conflictKind: conflict.kind,
    },
    affectedPackFiles: [`${fork.mod}/${conflict.file}`],
    evidence: [
      `conflict in ${conflict.file} (${conflict.kind})`,
      `base commit ${fork.baseCommit}`,
      `candidate commit ${candidateCommit}`,
      conflict.markers ? "conflict markers written to the local file" : "manual resolution required",
      `state recorded in ${FORK_STATE_FILE}`,
    ],
    suggestedAction: `Resolve ${fork.mod}/${conflict.file}, remove conflict markers, then run "node scripts/forks.mjs resume ${fork.id}"`,
    acceptance: [
      `no conflict markers remain in ${fork.mod}/${conflict.file}`,
      `node scripts/forks.mjs resume ${fork.id}`,
    ],
    applyable: false,
  }));
}

function commitFilesForFork(root, fork, mergeOutput) {
  const modAbs = join(root, fork.mod);
  const tmpDir = mergeOutput.tmpDir;
  const conflicts = [];
  const changedFiles = [];
  let seq = 0;
  const relPaths = [...new Set([
    ...mergeOutput.base.keys(),
    ...mergeOutput.theirs.keys(),
    ...mergeOutput.ours.keys(),
  ])].sort(compare);
  const decisions = [];
  for (const rel of relPaths) {
    const baseEntry = mergeOutput.base.get(rel);
    const theirsEntry = mergeOutput.theirs.get(rel);
    const ours = mergeOutput.ours.get(rel);
    if (baseEntry?.symlink || theirsEntry?.symlink) {
      decisions.push({ rel, action: "keep", conflict: { kind: "symlink", markers: false } });
      conflicts.push(makeConflict(fork, rel, { kind: "symlink", markers: false }));
      continue;
    }
    const decision = decideMerge({
      base: baseEntry?.content,
      theirs: theirsEntry?.content,
      ours,
      tmpDir,
      seq: ++seq,
    });
    decisions.push({ rel, ...decision });
    if (decision.conflict) conflicts.push(makeConflict(fork, rel, decision.conflict));
    if (decision.action === "write") {
      const target = join(modAbs, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileAtomic(target, decision.content);
      if (!bufferEqual(ours, decision.content)) changedFiles.push(rel);
    } else if (decision.action === "delete") {
      rmSync(join(modAbs, rel), { force: true });
      if (ours !== undefined) changedFiles.push(rel);
    }
  }
  return { decisions, conflicts: conflicts.sort((a, b) => compare(a.file, b.file)), changedFiles: [...new Set(changedFiles)].sort(compare) };
}

function makeConflict(fork, rel, conflict) {
  return {
    id: `forks.${fork.id}.conflict.${rel.replace(/[^A-Za-z0-9._-]+/g, "-")}`,
    file: rel,
    kind: conflict.kind,
    markers: Boolean(conflict.markers),
  };
}

function candidateModVersion(theirs) {
  const entry = theirs.get("mod.json");
  if (!entry?.content) return null;
  try {
    const parsed = JSON.parse(entry.content.toString("utf8"));
    return typeof parsed.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

function headRefForState(root) {
  if (!existsSync(join(root, ".git"))) return null;
  try {
    return git(root, ["rev-parse", "HEAD"]).trim();
  } catch {
    return null;
  }
}

function refreshProvenance(root) {
  if (existsSync(join(root, "PROVENANCE.md"))) updateProvenanceFile(root, { write: true });
}

function finalizeForkState(root, fork, {
  candidateCommit, changedFiles, upstreamVersion = null, backupPaths = null,
}) {
  const backup = backupWorkspace(root, backupPaths ?? [
    join(root, fork.mod), join(root, "sync/forks.json"), join(root, "PROVENANCE.md"),
  ]);
  try {
    const versionBump = applyVersionBump(root, fork, upstreamVersion);
    const loaded = loadForks(root);
    const entry = loaded.forks.find((item) => item.id === fork.id);
    entry.baseCommit = candidateCommit;
    delete entry.deferral;
    writeJsonAtomic(loaded.forksPath, loaded.data);
    refreshProvenance(root);
    const state = readState(root);
    delete state.syncs[fork.id];
    writeState(root, state);
    backup.cleanup();
    return versionBump;
  } catch (err) {
    backup.restore();
    backup.cleanup();
    throw err;
  }
}

export async function runForksSync({
  root, id, to = null, repoUrlFor = null, herdrApp = "herdr-app", runner = runCommand,
} = {}) {
  const { loaded, fork } = forkEntry(root, id);
  const validation = validateForkState(root, { loaded });
  if (!validation.ok) throw runtimeError(validation.errors[0].message);
  if (existsSync(join(root, ".git"))) assertCleanTree(root, { allow: [".herdr-glass"] });
  const state = readState(root);
  if (state.syncs[fork.id]) {
    throw runtimeError(`an unfinished sync exists for ${fork.id}; resolve conflicts and run "node scripts/forks.mjs resume ${fork.id}"`);
  }
  const urlFor = normalizeRepoUrlFor(repoUrlFor);
  let mirror;
  let tmpDir;
  try {
    mirror = createMirror(urlFor(fork.upstream.repo));
    mirror.root = root;
    mirror.ensure(fork.baseCommit);
    let candidate = mirror.head;
    if (to) {
      if (SHA_RE.test(to)) {
        candidate = to;
        mirror.ensure(candidate);
      } else {
        candidate = resolveRef({ repo: fork.upstream.repo, ref: to, repoUrl: urlFor(fork.upstream.repo) });
        mirror.ensure(candidate);
      }
    }
    const discovery = discoverForkChanges(mirror, { ...fork, baseCommit: fork.baseCommit });
    // discoverForkChanges uses mirror.head; rebuild for the requested candidate.
    let candidatePath = fork.upstream.path;
    let moved = false;
    if (candidate !== mirror.head) {
      const headMove = detectPathMove(mirror, fork.baseCommit, candidate, fork.upstream.path);
      candidatePath = headMove.path;
      moved = headMove.moved;
    } else {
      candidatePath = discovery.candidatePath;
      moved = discovery.moved;
    }
    const baseTree = listTree(mirror, fork.baseCommit, fork.upstream.path);
    const theirsTree = listTree(mirror, candidate, candidatePath);
    const oursTree = readLocalTree(join(root, fork.mod));
    const upstreamVersion = candidateModVersion(theirsTree);
    tmpDir = mkdtempSync(join(tmpdir(), "forks-merge-"));
    const mergeOutput = { base: baseTree, theirs: theirsTree, ours: oursTree, tmpDir };
    const backup = backupWorkspace(root, [
      join(root, fork.mod), join(root, "sync/forks.json"), join(root, "PROVENANCE.md"), stateFile(root),
    ]);
    let applied;
    try {
      applied = commitFilesForFork(root, fork, mergeOutput);
      if (applied.conflicts.length > 0) {
        const nextState = readState(root);
        nextState.syncs[fork.id] = {
          id: fork.id,
          mod: fork.mod,
          fromCommit: fork.baseCommit,
          candidateCommit: candidate,
          basePath: fork.upstream.path,
          candidatePath,
          moved,
          upstreamRepo: fork.upstream.repo,
          localRef: { mod: fork.mod, repoHead: headRefForState(root) },
          files: applied.changedFiles,
          conflicts: applied.conflicts,
          candidateModVersion: upstreamVersion,
          status: "conflicts",
        };
        writeState(root, nextState);
        backup.cleanup();
        const conflicts = conflictItems(fork, applied.conflicts, candidate);
        const summary = syncItem(fork, {
          status: "failed",
          classification: "conflict",
          fromCommit: fork.baseCommit,
          toCommit: candidate,
          evidence: [
            `conflicts in: ${applied.conflicts.map((entry) => entry.file).join(", ")}`,
            ...(moved ? [`upstream path moved: ${fork.upstream.path} -> ${candidatePath}`] : []),
            `state recorded in ${FORK_STATE_FILE}`,
          ],
          suggestedAction: `Resolve conflict markers in mods/${fork.id}, then run "node scripts/forks.mjs resume ${fork.id}"`,
        });
        const report = createReport({
          title: `Fork sync: ${fork.id}`,
          command: "scripts/forks.mjs sync",
          items: [summary, ...conflicts],
          metadata: {
            fork: fork.id,
            fromCommit: fork.baseCommit,
            candidateCommit: candidate,
            conflicts: applied.conflicts.map((entry) => entry.id),
            stateFile: FORK_STATE_FILE,
          },
        });
        return { report, exitCode: 1, failed: true, conflicts: applied.conflicts };
      }
    } catch (err) {
      backup.restore();
      backup.cleanup();
      throw err;
    }
    const verification = verifyFork({ root, fork, herdrApp, runner });
    if (verification.failed) {
      backup.restore();
      backup.cleanup();
      const summary = syncItem(fork, {
        status: "failed",
        classification: "verification-failed",
        fromCommit: fork.baseCommit,
        toCommit: candidate,
        evidence: [
          ...(moved ? [`upstream path moved: ${fork.upstream.path} -> ${candidatePath}`] : []),
          `integrated files: ${applied.changedFiles.join(", ") || "none"}`,
          "verification failed; local mod restored and base commit left unchanged",
        ],
        suggestedAction: "Fix the failing verification, then rerun sync",
      });
      const report = unifiedWorkspaceReport({
        root, fork, mirror, command: "scripts/forks.mjs sync", summaryItem: summary, verification,
        metadata: { fork: fork.id, fromCommit: fork.baseCommit, candidateCommit: candidate, failed: true },
      });
      return { report, exitCode: 1, failed: true, conflicts: [] };
    }
    let versionBump = null;
    try {
      versionBump = applyVersionBump(root, fork, upstreamVersion);
      const loadedForUpdate = loadForks(root);
      const entry = loadedForUpdate.forks.find((item) => item.id === fork.id);
      entry.baseCommit = candidate;
      delete entry.deferral;
      writeJsonAtomic(loadedForUpdate.forksPath, loadedForUpdate.data);
      refreshProvenance(root);
      backup.cleanup();
    } catch (err) {
      backup.restore();
      backup.cleanup();
      const report = unifiedWorkspaceReport({
        root, fork, mirror, command: "scripts/forks.mjs sync",
        summaryItem: syncItem(fork, {
          status: "failed",
          classification: "finalize-failed",
          fromCommit: fork.baseCommit,
          toCommit: candidate,
          evidence: [`finalize failed: ${err.message}`, "base commit left unchanged"],
          suggestedAction: "Fix the finalize error and rerun sync",
        }),
        verification: null,
        metadata: { fork: fork.id, fromCommit: fork.baseCommit, candidateCommit: candidate, failed: true },
      });
      return { report, exitCode: 1, failed: true, conflicts: [] };
    }
    const evidence = [
      ...(moved ? [`upstream path moved: ${fork.upstream.path} -> ${candidatePath}`] : []),
      `integrated files: ${applied.changedFiles.join(", ") || "none"}`,
      ...(versionBump ? [`version bumped ${versionBump.file}: ${versionBump.from} -> ${versionBump.to}`] : ["no versioned mod.json version bump needed"]),
      `baseCommit updated to ${candidate}`,
      verification.unverified ? "herdr-app check reported unverified" : "verification passed",
    ];
    const summary = syncItem(fork, {
      status: "ok",
      classification: "synced",
      fromCommit: fork.baseCommit,
      toCommit: candidate,
      evidence,
    });
    const report = unifiedWorkspaceReport({
      root, fork, mirror, command: "scripts/forks.mjs sync", summaryItem: summary, verification,
      metadata: {
        fork: fork.id,
        fromCommit: fork.baseCommit,
        candidateCommit: candidate,
        changedFiles: applied.changedFiles,
        versionBump,
        movedTo: moved ? candidatePath : null,
        failed: false,
      },
    });
    return { report, exitCode: 0, failed: false, conflicts: [], versionBump };
  } finally {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    if (mirror) mirror.cleanup();
  }
}

export async function runForksResume({
  root, id, herdrApp = "herdr-app", runner = runCommand,
} = {}) {
  const { loaded, fork } = forkEntry(root, id);
  const state = readState(root);
  const active = state.syncs[fork.id];
  if (!active) throw runtimeError(`no unfinished sync for fork ${fork.id}; run "node scripts/forks.mjs sync ${fork.id}" first`);
  if (existsSync(join(root, ".git"))) {
    const allowed = [".herdr-glass", fork.mod, "sync/forks.json", "PROVENANCE.md"];
    assertCleanTree(root, { allow: allowed });
  }
  const unresolved = [];
  for (const conflict of active.conflicts) {
    const file = join(root, active.mod, conflict.file);
    if (!existsSync(file)) continue;
    const content = readFileSync(file);
    if (hasConflictMarkers(content)) unresolved.push(conflict);
  }
  if (unresolved.length > 0) {
    const conflicts = conflictItems({ ...fork, baseCommit: active.fromCommit }, unresolved, active.candidateCommit);
    const summary = syncItem({ ...fork, baseCommit: active.fromCommit }, {
      status: "failed",
      classification: "conflict",
      fromCommit: active.fromCommit,
      toCommit: active.candidateCommit,
      evidence: [
        `conflict markers remain in: ${unresolved.map((entry) => entry.file).join(", ")}`,
        `state recorded in ${FORK_STATE_FILE}`,
      ],
      suggestedAction: `Resolve conflict markers in mods/${fork.id}, then rerun "node scripts/forks.mjs resume ${fork.id}"`,
    });
    const report = createReport({
      title: `Fork sync: ${fork.id}`,
      command: "scripts/forks.mjs resume",
      items: [summary, ...conflicts],
      metadata: {
        fork: fork.id,
        fromCommit: active.fromCommit,
        candidateCommit: active.candidateCommit,
        conflicts: unresolved.map((entry) => entry.id),
        stateFile: FORK_STATE_FILE,
      },
    });
    return { report, exitCode: 1, failed: true, conflicts: unresolved };
  }
  const verification = verifyFork({ root, fork, herdrApp, runner });
  if (verification.failed) {
    const summary = syncItem({ ...fork, baseCommit: active.fromCommit }, {
      status: "failed",
      classification: "verification-failed",
      fromCommit: active.fromCommit,
      toCommit: active.candidateCommit,
      evidence: [
        `resolved conflicts and reran verification`,
        "verification failed; base commit left unchanged and state kept for retry",
      ],
      suggestedAction: "Fix the failing verification, then rerun resume",
    });
    const report = unifiedWorkspaceReport({
      root, fork: { ...fork, baseCommit: active.fromCommit }, mirror: null,
      command: "scripts/forks.mjs resume", summaryItem: summary, verification,
      metadata: {
        fork: fork.id, fromCommit: active.fromCommit, candidateCommit: active.candidateCommit, failed: true,
      },
    });
    return { report, exitCode: 1, failed: true, conflicts: [] };
  }
  let versionBump = null;
  try {
    versionBump = finalizeForkState(root, { ...fork, baseCommit: active.fromCommit }, {
      candidateCommit: active.candidateCommit,
      changedFiles: active.files ?? [],
      upstreamVersion: active.candidateModVersion ?? null,
      backupPaths: [join(root, fork.mod), join(root, "sync/forks.json"), join(root, "PROVENANCE.md")],
    });
  } catch (err) {
    const summary = syncItem({ ...fork, baseCommit: active.fromCommit }, {
      status: "failed",
      classification: "finalize-failed",
      fromCommit: active.fromCommit,
      toCommit: active.candidateCommit,
      evidence: [`finalize failed: ${err.message}`, "base commit left unchanged"],
      suggestedAction: "Fix the finalize error and rerun resume",
    });
    const report = unifiedWorkspaceReport({
      root, fork: { ...fork, baseCommit: active.fromCommit }, mirror: null,
      command: "scripts/forks.mjs resume", summaryItem: summary, verification: null,
      metadata: {
        fork: fork.id, fromCommit: active.fromCommit, candidateCommit: active.candidateCommit, failed: true,
      },
    });
    return { report, exitCode: 1, failed: true, conflicts: [] };
  }
  const evidence = [
    ...(active.moved ? [`upstream path moved: ${active.basePath} -> ${active.candidatePath}`] : []),
    "conflicts resolved and conflict markers validated",
    `integrated files: ${(active.files ?? []).join(", ") || "none"}`,
    ...(versionBump ? [`version bumped ${versionBump.file}: ${versionBump.from} -> ${versionBump.to}`] : ["no versioned mod.json version bump needed"]),
    `baseCommit updated to ${active.candidateCommit}`,
    verification.unverified ? "herdr-app check reported unverified" : "verification passed",
  ];
  const summary = syncItem({ ...fork, baseCommit: active.fromCommit }, {
    status: "ok",
    classification: "synced",
    fromCommit: active.fromCommit,
    toCommit: active.candidateCommit,
    evidence,
  });
  const report = unifiedWorkspaceReport({
    root, fork: { ...fork, baseCommit: active.fromCommit }, mirror: null,
    command: "scripts/forks.mjs resume", summaryItem: summary, verification,
    metadata: {
      fork: fork.id,
      fromCommit: active.fromCommit,
      candidateCommit: active.candidateCommit,
      changedFiles: active.files ?? [],
      versionBump,
      movedTo: active.moved ? active.candidatePath : null,
      failed: false,
    },
  });
  return { report, exitCode: 0, failed: false, conflicts: [], versionBump };
}

// ---- deferrals ------------------------------------------------------------

export function recordForkDeferral(root, id, {
  commit, rationale, reviewer = null, reviewedAt = null,
} = {}) {
  const { loaded, fork } = forkEntry(root, id);
  if (!SHA_RE.test(commit ?? "")) throw runtimeError("defer --commit must be a 40-hex commit");
  if (typeof rationale !== "string" || !rationale.trim()) throw runtimeError("defer --rationale is required");
  const deferral = { reviewedCommit: commit, rationale: rationale.trim() };
  for (const [key, value] of [["reviewer", reviewer], ["reviewedAt", reviewedAt]]) {
    if (value !== null && value !== undefined) {
      if (typeof value !== "string" || !value.trim()) throw runtimeError(`defer --${key} must be non-empty`);
      deferral[key] = value.trim();
    }
  }
  fork.deferral = deferral;
  writeJsonAtomic(loaded.forksPath, loaded.data);
  return { item: `forks.${fork.id}`, deferral };
}
