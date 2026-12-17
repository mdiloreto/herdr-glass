// Unified release check, waivers and local-only release preparation.
// Combines baseline, dependencies, forks, versions, provenance, docs, static
// tests and live herdr-app checks without commits, pushes or remote writes.
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  assertCleanTree, createItem, createReport, formatCommand, isMissingCommand,
  readJson, runCommand, sortKeys, stableStringify, writeFileAtomic, writeJsonAtomic,
} from "./sync-common.mjs";
import { git } from "./git-pin.mjs";
import {
  bumpModVersion, runForksCheck,
} from "./forks.mjs";
import { runDepsCheck } from "./deps.mjs";
import {
  loadDispositions, runBaselineCheck,
} from "./upstream-baseline.mjs";
import { updateProvenanceFile, validateProvenance } from "./provenance.mjs";

export const RELEASE_WAIVERS_FILE = "sync/waivers.json";
export const RELEASE_OUT_DEFAULT = ".herdr-glass/release";
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const PACK_LAYOUT = "layouts/glass-insights.json";
const VERSION_SCRIPT_PATHS = [
  "scripts/upstream.mjs", "scripts/deps.mjs", "scripts/forks.mjs", "scripts/release.mjs",
];

function runtimeError(message) {
  const err = new Error(message);
  err.exitCode = 2;
  return err;
}

function summarizeItems(items) {
  const summary = {};
  for (const item of items) summary[item.status] = (summary[item.status] || 0) + 1;
  return sortKeys(summary);
}

function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-glass\.(\d+))?(.*)$/.exec(String(value ?? ""));
  if (!match) return null;
  return {
    nums: [Number(match[1]), Number(match[2]), Number(match[3])],
    glass: match[4] !== undefined ? Number(match[4]) : 0,
    rest: match[5] ?? "",
  };
}

function isVersionNewer(current, previous) {
  const a = parseVersion(current);
  const b = parseVersion(previous);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a.nums[i] !== b.nums[i]) return a.nums[i] > b.nums[i];
  }
  return a.glass > b.glass;
}

// ---- waivers --------------------------------------------------------------

export function loadReleaseWaivers(root) {
  const file = join(root, RELEASE_WAIVERS_FILE);
  if (!existsSync(file)) return {};
  const data = readJson(file);
  if (!data || typeof data !== "object" || data.schema !== 1
    || !data.waivers || typeof data.waivers !== "object" || Array.isArray(data.waivers)) {
    throw runtimeError("sync/waivers.json must be { schema: 1, waivers: {} }");
  }
  for (const [id, waiver] of Object.entries(data.waivers)) {
    if (!waiver || typeof waiver !== "object" || Array.isArray(waiver)) {
      throw runtimeError(`waiver ${id} must be an object`);
    }
    if (typeof waiver.rationale !== "string" || !waiver.rationale.trim()) {
      throw runtimeError(`waiver ${id}: rationale is required`);
    }
    if (!Array.isArray(waiver.acceptedBy) || waiver.acceptedBy.length === 0
      || waiver.acceptedBy.some((entry) => typeof entry !== "string" || !entry.trim())) {
      throw runtimeError(`waiver ${id}: acceptedBy must be a non-empty string array`);
    }
  }
  return data.waivers;
}

export function recordReleaseWaiver(root, item, { rationale, acceptBy } = {}) {
  if (typeof item !== "string" || !item.trim() || /\s/.test(item)) {
    throw runtimeError("waive requires a non-empty item id without whitespace");
  }
  if (typeof rationale !== "string" || !rationale.trim()) {
    throw runtimeError("waive --rationale is required");
  }
  const accepted = Array.isArray(acceptBy) ? acceptBy : acceptBy === undefined ? [] : [acceptBy];
  const acceptedBy = [...new Set(accepted.map((entry) => {
    if (typeof entry !== "string" || !entry.trim()) throw runtimeError("waive --accept-by must be non-empty");
    return entry.trim();
  }))].sort(compare);
  if (acceptedBy.length === 0) throw runtimeError("waive requires at least one --accept-by");
  const file = join(root, RELEASE_WAIVERS_FILE);
  let data = { schema: 1, waivers: {} };
  if (existsSync(file)) {
    data = readJson(file);
    if (!data || typeof data !== "object" || data.schema !== 1
      || !data.waivers || typeof data.waivers !== "object" || Array.isArray(data.waivers)) {
      throw runtimeError("sync/waivers.json must be { schema: 1, waivers: {} }");
    }
  }
  const waiver = { rationale: rationale.trim(), acceptedBy };
  data.waivers[item] = waiver;
  writeJsonAtomic(file, data);
  return { item, waiver };
}

// ---- versions -------------------------------------------------------------

function changedFilesSinceTag(root, tag) {
  const files = new Set();
  const tracked = git(root, ["diff", "--name-only", tag, "--"]).split(/\r?\n/).filter(Boolean);
  for (const file of tracked) files.add(file);
  try {
    const untracked = git(root, ["ls-files", "--others", "--exclude-standard"]).split(/\r?\n/).filter(Boolean);
    for (const file of untracked) files.add(file);
  } catch {
    // git ls-files is best-effort for untracked files.
  }
  return [...files].sort(compare);
}

function readFileJson(root, rel) {
  try {
    return readJson(join(root, rel));
  } catch {
    return null;
  }
}

function readGitJson(root, tag, rel) {
  try {
    return JSON.parse(git(root, ["show", `${tag}:${rel}`]));
  } catch {
    return null;
  }
}

function resolveReleaseState(root, { lastTag = null, released = null } = {}) {
  if (released) {
    const changedFiles = Array.isArray(released.changedFiles) ? [...released.changedFiles].sort(compare) : [];
    return {
      kind: "injected",
      tag: released.tag ?? "injected-release",
      changedFiles,
      previousLayoutVersion: released.layoutVersion ?? null,
      previousModVersion: (id) => released.mods?.[id] ?? null,
    };
  }
  let tag = lastTag;
  if (!tag && existsSync(join(root, ".git"))) {
    try {
      tag = git(root, ["describe", "--tags", "--abbrev=0"]).trim() || null;
    } catch {
      tag = null;
    }
  }
  if (!tag) return null;
  try {
    git(root, ["rev-parse", `${tag}^{commit}`]);
  } catch {
    throw runtimeError(`release --last-tag not found: ${tag}`);
  }
  return {
    kind: "git",
    tag,
    changedFiles: changedFilesSinceTag(root, tag),
    previousFileJson: (rel) => readGitJson(root, tag, rel),
  };
}

function discoverVersionedMods(root) {
  const dir = join(root, "mods");
  if (!existsSync(dir)) return [];
  const mods = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => compare(a.name, b.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const data = readFileJson(root, `mods/${entry.name}/mod.json`);
    if (data && typeof data.version === "string") {
      mods.push({ id: entry.name, version: data.version });
    }
  }
  return mods;
}

function versionItem({
  id, path: filePath, changed, previous, current, status, classification, evidence, suggestedAction, releaseTag,
}) {
  return createItem({
    id,
    kind: "version",
    status,
    classification,
    upstreamRef: {
      path: filePath,
      releaseTag,
      previousVersion: previous,
      currentVersion: current,
      changed,
    },
    affectedPackFiles: [filePath],
    evidence,
    suggestedAction,
    acceptance: [
      `${filePath} version is greater than ${releaseTag} when changed`,
      "node scripts/release.mjs check --json reports " + id + " ok",
    ],
    applyable: false,
  });
}

function validateVersions(root, state) {
  const items = [];
  const details = [];
  const layout = readFileJson(root, PACK_LAYOUT) ?? {};
  const layoutVersion = typeof layout.version === "string" ? layout.version : null;

  if (!state) {
    items.push(versionItem({
      id: "release.version.layout",
      path: PACK_LAYOUT,
      changed: false,
      previous: null,
      current: layoutVersion,
      status: "ok",
      classification: "not-applicable",
      releaseTag: null,
      evidence: ["no release tag or released snapshot available; version bump validation skipped"],
      suggestedAction: "",
    }));
    return { items, details };
  }

  const layoutChanged = state.changedFiles.includes(PACK_LAYOUT);
  let previousLayout = null;
  if (state.kind === "injected") previousLayout = state.previousLayoutVersion ?? null;
  else previousLayout = readGitJson(root, state.tag, PACK_LAYOUT)?.version ?? null;
  let layoutStatus = "ok";
  let layoutClass = "ok";
  let layoutSuggestion = "";
  const layoutEvidence = [`release reference ${state.tag}`];
  if (!layoutChanged) {
    layoutEvidence.push(`layout unchanged since ${state.tag}`);
  } else {
    const bumped = layoutVersion !== null && (previousLayout === null || isVersionNewer(layoutVersion, previousLayout));
    if (!bumped) {
      layoutStatus = "failed";
      layoutClass = "missing-bump";
      layoutEvidence.push(`layout changed since ${state.tag} but version was not bumped (previous ${previousLayout ?? "none"}, current ${layoutVersion ?? "none"})`);
      layoutSuggestion = `Bump the version at ${PACK_LAYOUT} before release`;
    } else {
      layoutEvidence.push(`layout version bumped ${previousLayout ?? "none"} -> ${layoutVersion}`);
    }
  }
  items.push(versionItem({
    id: "release.version.layout",
    path: PACK_LAYOUT,
    changed: layoutChanged,
    previous: previousLayout,
    current: layoutVersion,
    status: layoutStatus,
    classification: layoutClass,
    releaseTag: state.tag,
    evidence: layoutEvidence,
    suggestedAction: layoutSuggestion,
  }));
  details.push({
    id: "release.version.layout", path: PACK_LAYOUT, kind: "layout",
    changed: layoutChanged, previous: previousLayout, current: layoutVersion, status: layoutStatus,
  });

  for (const mod of discoverVersionedMods(root)) {
    const rel = `mods/${mod.id}/mod.json`;
    const changed = state.changedFiles.some((file) => file === rel || file.startsWith(`mods/${mod.id}/`));
    const previous = state.kind === "injected"
      ? (state.previousModVersion(mod.id) ?? null)
      : (readGitJson(root, state.tag, rel)?.version ?? null);
    let status = "ok";
    let classification = "ok";
    let suggestedAction = "";
    const evidence = [`release reference ${state.tag}`];
    if (!changed) {
      evidence.push(`mods/${mod.id} unchanged since ${state.tag}`);
    } else {
      const bumped = mod.version && (previous === null || isVersionNewer(mod.version, previous));
      if (!bumped) {
        status = "failed";
        classification = "missing-bump";
        evidence.push(`mods/${mod.id} changed since ${state.tag} but version was not bumped (previous ${previous ?? "none"}, current ${mod.version ?? "none"})`);
        suggestedAction = `Bump ${rel} version per repository convention`;
      } else {
        evidence.push(`mods/${mod.id} version bumped ${previous ?? "none"} -> ${mod.version}`);
      }
    }
    const id = `release.version.mods.${mod.id}`;
    items.push(versionItem({
      id,
      path: rel,
      changed,
      previous,
      current: mod.version,
      status,
      classification,
      releaseTag: state.tag,
      evidence,
      suggestedAction,
    }));
    details.push({
      id, path: rel, kind: "mod", modId: mod.id,
      changed, previous, current: mod.version, status,
    });
  }
  return { items, details };
}

// ---- docs, tests, live checks --------------------------------------------

function docsItem(root) {
  const errors = [];
  const upstreamDoc = join(root, "docs/upstream-sync.md");
  if (!existsSync(upstreamDoc)) {
    errors.push("docs/upstream-sync.md is missing");
  } else {
    const text = readFileSync(upstreamDoc, "utf8");
    for (const script of VERSION_SCRIPT_PATHS) {
      if (!text.includes(script)) errors.push(`docs/upstream-sync.md does not document ${script}`);
    }
    if (!text.includes("Exit codes")) errors.push("docs/upstream-sync.md does not document exit codes");
  }
  const agents = join(root, "AGENTS.md");
  if (!existsSync(agents)) {
    errors.push("AGENTS.md is missing");
  } else {
    const text = readFileSync(agents, "utf8");
    if (!text.includes("docs/upstream-sync.md")) errors.push("AGENTS.md does not link docs/upstream-sync.md");
    if (!text.toLowerCase().includes("evidence")) errors.push("AGENTS.md does not state the evidence requirement");
  }
  for (const rel of ["README.md", "RECIPE.md"]) {
    const file = join(root, rel);
    if (existsSync(file)) {
      const text = readFileSync(file, "utf8");
      if (!text.includes("docs/upstream-sync.md")) errors.push(`${rel} does not reference docs/upstream-sync.md`);
    }
  }
  const ok = errors.length === 0;
  return createItem({
    id: "release.docs",
    kind: "docs",
    status: ok ? "ok" : "failed",
    classification: ok ? "ok" : "failed",
    upstreamRef: { path: "docs/upstream-sync.md, AGENTS.md" },
    affectedPackFiles: ["docs/upstream-sync.md", "AGENTS.md", "README.md", "RECIPE.md"],
    evidence: ok
      ? ["workflow docs present and cover scripts, exit codes and AI evidence loop"]
      : errors,
    suggestedAction: ok ? "" : "Update workflow documentation before release",
    acceptance: [
      "node scripts/release.mjs check --json reports release.docs ok",
      "docs/upstream-sync.md and AGENTS.md document all workflow commands and evidence rules",
    ],
    applyable: false,
  });
}

function childTestEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("NODE_TEST_CONTEXT") && !key.startsWith("NODE_TEST_WORKER")) env[key] = value;
  }
  return env;
}

function discoverTestFiles(root) {
  const dir = join(root, "tests");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.test\.(?:c|m)?js$/.test(entry.name))
    .map((entry) => `tests/${entry.name}`)
    .sort(compare);
}

function staticTestsItem(root, runner) {
  const files = discoverTestFiles(root);
  if (files.length === 0) {
    return {
      item: createItem({
        id: "release.tests",
        kind: "test",
        status: "ok",
        classification: "skipped",
        upstreamRef: { path: "tests/" },
        affectedPackFiles: ["tests/"],
        evidence: ["no tests/*.test.cjs files found; static test run skipped with evidence"],
        suggestedAction: "",
        acceptance: ["node --test tests/*.test.cjs"],
        applyable: false,
      }),
      commandRecord: null,
    };
  }
  const args = ["--test", ...files];
  const res = runner(process.execPath, args, { cwd: root, env: childTestEnv() });
  const command = res.command ?? formatCommand(process.execPath, args);
  const evidence = [`command: ${command}`, `exit code: ${res.exitCode}`];
  if (!res.ok) {
    const detail = `${res.stderr || ""}${res.stdout || ""}`.trim().split("\n").slice(-6).join(" | ");
    if (detail) evidence.push(`output: ${detail}`);
  }
  const ok = Boolean(res.ok);
  return {
    item: createItem({
      id: "release.tests",
      kind: "test",
      status: ok ? "ok" : "failed",
      classification: ok ? "ok" : "failed",
      upstreamRef: { path: "tests/" },
      affectedPackFiles: files,
      evidence,
      suggestedAction: ok ? "" : "Fix failing static tests before release",
      acceptance: ["node --test tests/*.test.cjs"],
      applyable: false,
    }),
    commandRecord: {
      itemId: "release.tests",
      command,
      exitCode: res.exitCode ?? null,
      ok,
      status: ok ? "ok" : "failed",
    },
  };
}

function parseLooseVersion(value) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(value ?? ""));
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

// herdr-app check accepts mod folders only, so layouts are validated statically.
export function layoutLiveCheck(root) {
  const target = PACK_LAYOUT;
  const evidence = [];
  let layout = null;
  let error = null;
  try {
    layout = JSON.parse(readFileSync(join(root, target), "utf8"));
  } catch (err) {
    error = err?.message ?? String(err);
  }
  if (!error && (!layout || typeof layout !== "object" || Array.isArray(layout)
    || typeof layout.id !== "string" || !layout.id || !Array.isArray(layout.children))) {
    error = "layout JSON must be an object with a non-empty root id and a children array";
  }
  if (error) {
    evidence.push(`static validation failed: ${error}`);
    evidence.push("herdr-app check accepts mod folders only; layout JSON statically validated; runtime layout rendering is covered by upstream baseline/check");
    return createItem({
      id: "release.live.layout",
      kind: "live",
      status: "failed",
      classification: "failed",
      upstreamRef: { path: target },
      affectedPackFiles: [target],
      evidence,
      suggestedAction: `Fix ${target} so it is valid layout JSON before release`,
      acceptance: [`${target} is readable valid layout JSON with root id and children`],
      applyable: false,
    });
  }
  evidence.push(`static validation: ${target} is valid JSON with root id and children`);
  evidence.push("herdr-app check accepts mod folders only; layout JSON statically validated; runtime layout rendering is covered by upstream baseline/check");
  return createItem({
    id: "release.live.layout",
    kind: "live",
    status: "ok",
    classification: "ok",
    upstreamRef: { path: target },
    affectedPackFiles: [target],
    evidence,
    suggestedAction: "",
    acceptance: [
      `${target} is readable valid layout JSON with root id and children`,
      "node scripts/upstream.mjs check --json reports layout items ok",
    ],
    applyable: false,
  });
}

function liveCheckItem({ id, target, commandLabel, runner, herdrApp, root }) {
  const args = ["check", target];
  const res = runner(herdrApp, args, { cwd: root });
  const command = res.command ?? formatCommand(herdrApp, args);
  let status = "ok";
  let classification = "ok";
  let evidence = [`command: ${command}`, `exit code: ${res.exitCode}`];
  let suggestedAction = "";
  if (isMissingCommand(res)) {
    status = "unverified";
    classification = "unverified";
    evidence = [`command: ${command}`, "herdr-app is not available in this environment"];
    suggestedAction = "Run herdr-app check on a machine with Herdr App installed or record a waiver";
  } else if (!res.ok) {
    status = "failed";
    classification = "failed";
    const detail = `${res.stderr || ""}${res.stdout || ""}`.trim().split("\n").slice(-6).join(" | ");
    if (detail) evidence.push(`output: ${detail}`);
    suggestedAction = "Fix the failing herdr-app check before release";
  }
  return {
    item: createItem({
      id,
      kind: "live",
      status,
      classification,
      upstreamRef: { path: target },
      affectedPackFiles: [target],
      evidence,
      suggestedAction,
      acceptance: [`herdr-app check ${target}`],
      applyable: false,
    }),
    commandRecord: {
      itemId: id,
      command,
      exitCode: res.exitCode ?? null,
      ok: Boolean(res.ok),
      status,
    },
    label: commandLabel,
  };
}

function herdrAppVersionState({ root, runner, herdrApp }) {
  const args = ["--version"];
  const res = runner(herdrApp, args, { cwd: root });
  if (isMissingCommand(res)) return { missing: true, res };
  const command = res.command ?? formatCommand(herdrApp, args);
  const output = `${res.stdout || ""}${res.stderr || ""}`.trim();
  const installed = parseLooseVersion(output);
  const requirements = readFileJson(root, "requirements.json");
  const minVersion = requirements?.herdrApp?.minVersion;
  const minimum = parseLooseVersion(minVersion);
  if (res.ok && installed && minimum && compareVersions(installed, minimum) < 0) {
    return { outdated: true, res, command, output, installed, minVersion };
  }
  return { outdated: false, res, command, output };
}

function liveItems({ root, state, runner, herdrApp }) {
  const items = [];
  const commands = [];
  const modsDir = join(root, "mods");
  const allMods = existsSync(modsDir)
    ? readdirSync(modsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort(compare)
    : [];
  let affectedMods;
  let layoutAffected;
  if (!state) {
    affectedMods = allMods;
    layoutAffected = existsSync(join(root, PACK_LAYOUT));
  } else {
    affectedMods = allMods.filter((id) => state.changedFiles.some((file) => file.startsWith(`mods/${id}/`)));
    layoutAffected = state.changedFiles.includes(PACK_LAYOUT);
  }
  if (affectedMods.length === 0 && !layoutAffected) {
    items.push(createItem({
      id: "release.live",
      kind: "live",
      status: "ok",
      classification: "not-applicable",
      upstreamRef: { path: "mods/, " + PACK_LAYOUT },
      affectedPackFiles: [],
      evidence: [`no changed mods or layouts since ${state?.tag ?? "pack state"}; live herdr-app check not required`],
      suggestedAction: "",
      acceptance: ["herdr-app check mods/<id> when affected mods or layouts exist"],
      applyable: false,
    }));
    return { items, commands };
  }
  const version = affectedMods.length > 0
    ? herdrAppVersionState({ root, runner, herdrApp })
    : null;
  if (version?.outdated) {
    const installedLabel = version.installed.join(".");
    const detail = version.output.split("\n").slice(-4).join(" | ");
    for (const modId of affectedMods) {
      const id = `release.live.mod.${modId}`;
      const target = `mods/${modId}`;
      const evidence = [
        `command: ${version.command}`,
        `exit code: ${version.res.exitCode}`,
      ];
      if (detail) evidence.push(`output: ${detail}`);
      evidence.push(`installed Herdr App ${installedLabel} is older than required minimum ${version.minVersion} from requirements.json`);
      evidence.push(`skipped herdr-app check ${target}: installed Herdr App is older than the required minimum and may lack host exports used by pack mods`);
      items.push(createItem({
        id,
        kind: "live",
        status: "unverified",
        classification: "unverified",
        upstreamRef: { path: target },
        affectedPackFiles: [target],
        evidence,
        suggestedAction: `Update Herdr App to ${version.minVersion} or newer and run herdr-app check ${target}, or record a waiver`,
        acceptance: [`herdr-app --version reports >= ${version.minVersion}`, `herdr-app check ${target}`],
        applyable: false,
      }));
    }
    commands.push({
      itemId: "release.live",
      command: version.command,
      exitCode: version.res.exitCode ?? null,
      ok: Boolean(version.res.ok),
      status: "unverified",
    });
  } else {
    for (const modId of affectedMods) {
      const result = liveCheckItem({
        id: `release.live.mod.${modId}`,
        target: `mods/${modId}`,
        commandLabel: modId,
        runner,
        herdrApp,
        root,
      });
      items.push(result.item);
      commands.push(result.commandRecord);
    }
  }
  if (layoutAffected) items.push(layoutLiveCheck(root));
  return { items, commands };
}

// ---- release check --------------------------------------------------------

export async function runReleaseCheck({
  root, offline = false, repoUrlFor = null, herdrApp = "herdr-app",
  runner = runCommand, lastTag = null, released = null,
} = {}) {
  const rootAbs = resolve(root);
  const releaseState = resolveReleaseState(rootAbs, { lastTag, released });

  const items = [];
  const dimensions = {};
  const commands = [];

  // Baseline.
  const baselineResult = await runBaselineCheck({ root: rootAbs, offline });
  const baselineItems = baselineResult.report.items;
  items.push(...baselineItems);
  dimensions.baseline = summarizeItems(baselineItems);
  const baselinePin = {
    repo: baselineResult.manifest.repo,
    tag: baselineResult.manifest.tag,
    commit: baselineResult.manifest.commit,
  };
  const dispositionMap = loadDispositions(rootAbs);
  const baselineDispositions = Object.keys(dispositionMap).sort(compare).map((id) => ({
    id,
    status: dispositionMap[id].status,
    rationale: dispositionMap[id].rationale ?? "",
    evidence: dispositionMap[id].evidence ?? [],
    reviewedCommit: dispositionMap[id].reviewedCommit ?? null,
  }));

  // Dependencies.
  const depsReport = await runDepsCheck({ root: rootAbs, offline, repoUrlFor });
  const depsItems = depsReport.items;
  if (!depsItems.some((item) => item.kind === "dependency")) {
    depsItems.push(createItem({
      id: "release.dependencies",
      kind: "dependency",
      status: "ok",
      classification: "ok",
      upstreamRef: { path: "vendor.json, requirements.json" },
      affectedPackFiles: ["vendor.json", "requirements.json"],
      evidence: ["no vendored sources or helper pins declared"],
      suggestedAction: "",
      acceptance: ["node scripts/deps.mjs check --json reports no pending sources"],
      applyable: false,
    }));
  }
  items.push(...depsItems);
  dimensions.dependencies = summarizeItems(depsItems);
  const dependencyItems = depsItems.filter((item) => item.kind === "dependency");
  const dependencyUpdates = dependencyItems.map((item) => ({
    id: item.id,
    status: item.status,
    classification: item.classification ?? "",
    commit: item.upstreamRef.commit ?? null,
    currentCommit: item.upstreamRef.currentCommit ?? null,
    evidence: item.evidence,
  }));
  const dependencyDeferrals = dependencyItems
    .filter((item) => item.status === "deferred" || item.evidence.some((e) => /deferral/i.test(e)))
    .map((item) => ({
      id: item.id,
      status: item.status,
      classification: item.classification ?? "",
      commit: item.upstreamRef.commit ?? null,
      evidence: item.evidence,
    }));

  // Forks.
  const forksReport = await runForksCheck({ root: rootAbs, offline, repoUrlFor });
  const forkItemsAll = forksReport.items;
  if (!forkItemsAll.some((item) => item.kind === "fork")) {
    forkItemsAll.push(createItem({
      id: "release.forks",
      kind: "fork",
      status: "ok",
      classification: "ok",
      upstreamRef: { path: "sync/forks.json" },
      affectedPackFiles: ["sync/forks.json"],
      evidence: ["no forked mods declared"],
      suggestedAction: "",
      acceptance: ["node scripts/forks.mjs check --json reports no pending forks"],
      applyable: false,
    }));
  }
  items.push(...forkItemsAll);
  dimensions.forks = summarizeItems(forkItemsAll);
  const forkItems = forkItemsAll.filter((item) => item.kind === "fork");
  const forkStates = forkItems.map((item) => ({
    id: item.id,
    status: item.status,
    classification: item.classification ?? "",
    commit: item.upstreamRef.commit ?? null,
    currentCommit: item.upstreamRef.currentCommit ?? null,
    movedTo: item.upstreamRef.movedTo ?? null,
    evidence: item.evidence,
  }));
  const forkDeferrals = forkItems
    .filter((item) => item.status === "deferred" || item.evidence.some((e) => /deferral/i.test(e)))
    .map((item) => ({
      id: item.id,
      status: item.status,
      classification: item.classification ?? "",
      commit: item.upstreamRef.commit ?? null,
      evidence: item.evidence,
    }));

  // Provenance and licenses.
  const provenanceResult = validateProvenance(rootAbs, { checkLegal: true });
  const provenanceItems = [createItem({
    id: "release.provenance",
    kind: "legal",
    status: provenanceResult.ok ? "ok" : "failed",
    classification: provenanceResult.ok ? "ok" : "failed",
    upstreamRef: { path: "PROVENANCE.md, vendor.json, sync/forks.json, requirements.json" },
    affectedPackFiles: ["PROVENANCE.md", "NOTICE", "LICENSES/", "vendor.json", "sync/forks.json", "requirements.json"],
    evidence: provenanceResult.ok
      ? ["manifest, PROVENANCE.md and license outputs validated"]
      : provenanceResult.errors.map((error) => `${error.code}: ${error.message}`),
    suggestedAction: provenanceResult.ok ? "" : "Fix provenance or license validation errors before release",
    acceptance: ["node scripts/lib/provenance.mjs check --json"],
    applyable: false,
  })];
  items.push(...provenanceItems);
  dimensions.provenance = summarizeItems(provenanceItems);

  // Versions.
  const versionResult = validateVersions(rootAbs, releaseState);
  items.push(...versionResult.items);
  dimensions.versions = summarizeItems(versionResult.items);
  const changedVersions = versionResult.details
    .filter((entry) => entry.changed)
    .map((entry) => ({
      id: entry.id,
      path: entry.path,
      previous: entry.previous,
      current: entry.current,
      status: entry.status,
    }));

  // Documentation.
  const docItem = docsItem(rootAbs);
  items.push(docItem);
  dimensions.docs = summarizeItems([docItem]);

  // Static tests.
  const staticResult = staticTestsItem(rootAbs, runner);
  items.push(staticResult.item);
  dimensions.tests = summarizeItems([staticResult.item]);
  if (staticResult.commandRecord) commands.push(staticResult.commandRecord);

  // Live checks.
  const liveResult = liveItems({
    root: rootAbs, state: releaseState, runner, herdrApp,
  });
  items.push(...liveResult.items);
  dimensions.live = summarizeItems(liveResult.items);
  commands.push(...liveResult.commands);

  // Apply explicit waivers only to unverified or blocked items.
  const waiverMap = loadReleaseWaivers(rootAbs);
  const appliedWaivers = [];
  const ignoredWaivers = [];
  const waivedItems = [];
  for (const item of items) {
    const waiver = waiverMap[item.id];
    if (!waiver) {
      waivedItems.push(item);
      continue;
    }
    if (["unverified", "blocked"].includes(item.status)) {
      waivedItems.push(createItem({
        ...item,
        status: "waived",
        classification: "waived",
        evidence: [
          ...item.evidence,
          `waiver: ${waiver.rationale}`,
          `acceptedBy: ${waiver.acceptedBy.join(", ")}`,
        ],
        suggestedAction: "Explicitly waived; revisit when the environment limitation no longer applies.",
      }));
      appliedWaivers.push({ id: item.id, previousStatus: item.status, ...waiver });
    } else {
      ignoredWaivers.push({
        id: item.id,
        status: item.status,
        reason: "only unverified or blocked items can be waived",
      });
      waivedItems.push(item);
    }
  }

  const metadata = {
    pinnedBaseline: baselinePin,
    herdrApp: baselinePin,
    lastTag: releaseState?.tag ?? null,
    baselineDispositions,
    dependencyUpdates,
    dependencyDeferrals,
    forkStates,
    forkDeferrals,
    changedVersions,
    commands: commands.sort((a, b) => compare(a.itemId, b.itemId) || compare(a.command, b.command)),
    waivers: {
      applied: appliedWaivers,
      ignored: ignoredWaivers,
    },
    dimensions,
    offline,
  };
  return createReport({
    title: "Herdr App release check",
    command: "scripts/release.mjs check",
    items: waivedItems,
    metadata,
  });
}

// ---- reports and prepare --------------------------------------------------

export function renderReleaseMarkdown(report) {
  const lines = [`# ${report.title}`, ""];
  const counts = Object.keys(report.summary ?? {}).sort(compare)
    .map((status) => `${status}: ${report.summary[status]}`);
  lines.push(`Summary: ${counts.length ? counts.join(", ") : "no items"}`, "");
  const meta = report.metadata ?? {};
  const pin = meta.pinnedBaseline ?? meta.herdrApp;
  if (pin) {
    lines.push("## Pinned Herdr App baseline", "");
    lines.push(`- ${pin.repo} ${pin.tag} @ ${pin.commit}`, "");
  }
  if (meta.lastTag) lines.push(`Last release reference: ${meta.lastTag}`, "");
  if (Array.isArray(meta.baselineDispositions) && meta.baselineDispositions.length > 0) {
    lines.push("## Baseline dispositions", "");
    for (const entry of meta.baselineDispositions) {
      lines.push(`- ${entry.id}: ${entry.status} — ${entry.rationale}${entry.evidence?.length ? ` [${entry.evidence.join(", ")}]` : ""}`);
    }
    lines.push("");
  }
  if (Array.isArray(meta.dependencyUpdates) && meta.dependencyUpdates.length > 0) {
    lines.push("## Dependency updates", "");
    for (const entry of meta.dependencyUpdates) {
      lines.push(`- ${entry.id}: ${entry.status}/${entry.classification} (${entry.currentCommit ?? "?"} -> ${entry.commit ?? "?"})`);
    }
    lines.push("");
  }
  if (Array.isArray(meta.dependencyDeferrals) && meta.dependencyDeferrals.length > 0) {
    lines.push("## Dependency deferrals", "");
    for (const entry of meta.dependencyDeferrals) lines.push(`- ${entry.id}: ${entry.status} (${entry.commit ?? "?"})`);
    lines.push("");
  }
  if (Array.isArray(meta.forkStates) && meta.forkStates.length > 0) {
    lines.push("## Fork states", "");
    for (const entry of meta.forkStates) {
      lines.push(`- ${entry.id}: ${entry.status}/${entry.classification} (${entry.currentCommit ?? "?"} -> ${entry.commit ?? "?"}${entry.movedTo ? `, moved to ${entry.movedTo}` : ""})`);
    }
    lines.push("");
  }
  if (Array.isArray(meta.forkDeferrals) && meta.forkDeferrals.length > 0) {
    lines.push("## Fork deferrals", "");
    for (const entry of meta.forkDeferrals) lines.push(`- ${entry.id}: ${entry.status} (${entry.commit ?? "?"})`);
    lines.push("");
  }
  if (Array.isArray(meta.changedVersions) && meta.changedVersions.length > 0) {
    lines.push("## Changed versions", "");
    for (const entry of meta.changedVersions) {
      lines.push(`- ${entry.path}: ${entry.previous ?? "none"} -> ${entry.current ?? "none"} (${entry.status})`);
    }
    lines.push("");
  } else if (meta.lastTag) {
    lines.push("## Changed versions", "", `- no layout or versioned mod changes since ${meta.lastTag}`, "");
  }
  if (Array.isArray(meta.commands) && meta.commands.length > 0) {
    lines.push("## Commands and results", "");
    for (const entry of meta.commands) {
      lines.push(`- ${entry.itemId}: \`${entry.command}\` -> exit ${entry.exitCode} (${entry.status})`);
    }
    lines.push("");
  }
  const applied = meta.waivers?.applied ?? [];
  if (applied.length > 0) {
    lines.push("## Waivers", "");
    for (const entry of applied) lines.push(`- ${entry.id}: ${entry.rationale} (accepted by ${entry.acceptedBy.join(", ")})`);
    lines.push("");
  }
  if (meta.prepared) {
    lines.push("## Preparation plan", "");
    lines.push(`- planned branch: ${meta.prepared.branchName}`);
    lines.push(`- planned release tag: ${meta.prepared.releaseTag}`);
    if (meta.prepared.preparedUpdates?.length) {
      for (const update of meta.prepared.preparedUpdates) {
        lines.push(`- prepared ${update.path}: ${update.from ?? "none"} -> ${update.to ?? "updated"}`);
      }
    }
    if (meta.prepared.commitSplit?.length) {
      for (const commit of meta.prepared.commitSplit) {
        lines.push(`- commit: ${commit.message} (${commit.files.length ? commit.files.join(", ") : "no files"})`);
      }
    }
    lines.push("");
  }
  lines.push("## Checklist", "");
  for (const item of report.items) {
    lines.push(`- [${item.status}] \`${item.id}\` (${item.kind}): ${item.suggestedAction || "no action"}`);
    for (const evidence of item.evidence) lines.push(`  - ${evidence}`);
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function renderPrBody(report, plan) {
  const lines = [
    `# Release preparation ${plan.releaseTag}`,
    "",
    `Planned branch: \`${plan.branchName}\``,
    "",
    "## Planned commits",
    "",
  ];
  for (const commit of plan.commitSplit) {
    lines.push(`- \`${commit.message}\` — ${commit.files.length ? commit.files.join(", ") : "no prepared file updates"}`);
  }
  lines.push("", "## Prepared local updates", "");
  if (plan.preparedUpdates.length === 0) lines.push("- none");
  else for (const update of plan.preparedUpdates) {
    lines.push(`- ${update.path}: ${update.from ?? "none"} -> ${update.to ?? "updated"}`);
  }
  lines.push("", "## Audit report", "", renderReleaseMarkdown(report).trimEnd(), "");
  return `${lines.join("\n")}\n`;
}

function backupFiles(paths) {
  const tmp = mkdtempSync(join(tmpdir(), "release-backup-"));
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

function bumpReleaseFileVersion(id, current) {
  if (!current) return id === "layout" ? "1.0.0" : "0.0.1";
  return bumpModVersion(id, current, null);
}

function prepareLocalUpdates(root, report) {
  const updates = [];
  for (const item of report.items) {
    if (item.kind !== "version" || item.status !== "failed" || item.classification !== "missing-bump") continue;
    const filePath = item.upstreamRef?.path;
    if (filePath === PACK_LAYOUT) {
      const file = join(root, PACK_LAYOUT);
      const data = readJson(file);
      const from = data.version ?? item.upstreamRef.currentVersion ?? null;
      const to = bumpReleaseFileVersion("layout", from);
      data.version = to;
      writeJsonAtomic(file, data);
      updates.push({ path: PACK_LAYOUT, from, to });
    } else if (item.id.startsWith("release.version.mods.")) {
      const modId = item.id.slice("release.version.mods.".length);
      const rel = `mods/${modId}/mod.json`;
      const file = join(root, rel);
      if (!existsSync(file)) continue;
      const data = readJson(file);
      const from = data.version ?? item.upstreamRef.currentVersion ?? null;
      const to = bumpReleaseFileVersion(modId, from);
      if (!to) continue;
      data.version = to;
      writeJsonAtomic(file, data);
      updates.push({ path: rel, from, to });
    }
  }
  if (existsSync(join(root, "PROVENANCE.md"))) {
    const before = readFileSync(join(root, "PROVENANCE.md"), "utf8");
    updateProvenanceFile(root, { write: true });
    const after = readFileSync(join(root, "PROVENANCE.md"), "utf8");
    if (before !== after) updates.push({ path: "PROVENANCE.md", from: "generated tables", to: "refreshed" });
  }
  return updates.sort((a, b) => compare(a.path, b.path));
}

function planReleaseTag(state, layoutVersion) {
  const tag = state?.tag ?? null;
  const match = /^(v?)(\d+)\.(\d+)\.(\d+)$/.exec(tag ?? "");
  if (match) return `${match[1]}${match[2]}.${match[3]}.${Number(match[4]) + 1}`;
  const parsed = parseVersion(layoutVersion);
  if (parsed) return `v${parsed.nums.join(".")}`;
  return "v0.0.1";
}

export async function runReleasePrepare({
  root, out = null, offline = false, repoUrlFor = null, herdrApp = "herdr-app",
  runner = runCommand, lastTag = null, released = null,
} = {}) {
  const rootAbs = resolve(root);
  if (existsSync(join(rootAbs, ".git"))) assertCleanTree(rootAbs);
  const checkOptions = { root: rootAbs, offline, repoUrlFor, herdrApp, runner, lastTag, released };
  const initialReport = await runReleaseCheck(checkOptions);
  const backup = backupFiles([
    join(rootAbs, PACK_LAYOUT),
    join(rootAbs, "PROVENANCE.md"),
    ...discoverVersionedMods(rootAbs).map((mod) => join(rootAbs, `mods/${mod.id}/mod.json`)),
  ]);
  let finalReport;
  let preparedUpdates;
  try {
    preparedUpdates = prepareLocalUpdates(rootAbs, initialReport);
    finalReport = await runReleaseCheck(checkOptions);
  } catch (err) {
    backup.restore();
    backup.cleanup();
    throw err;
  }
  backup.cleanup();

  const layout = readFileJson(rootAbs, PACK_LAYOUT) ?? {};
  const releaseTag = planReleaseTag(resolveReleaseState(rootAbs, { lastTag, released }), layout.version);
  const branchName = `chore/release-${releaseTag}`;
  const outDir = out ? resolve(rootAbs, out) : join(rootAbs, RELEASE_OUT_DEFAULT);
  const outDisplay = relative(rootAbs, outDir).split(sep).join("/") || ".";
  const commitSplit = [
    {
      message: `chore(release): prepare ${releaseTag} version bumps and provenance`,
      files: preparedUpdates.map((update) => update.path),
    },
    {
      message: `docs(release): record ${releaseTag} release report and PR body`,
      files: ["release-report.md", "release-report.json", "pr-body.md"],
    },
  ];
  const plan = {
    branchName,
    releaseTag,
    commitSplit,
    preparedUpdates,
    outDir: outDisplay,
  };
  const report = {
    ...finalReport,
    command: "scripts/release.mjs prepare",
    metadata: sortKeys({ ...finalReport.metadata, prepared: plan }),
  };
  const files = {
    "release-report.json": stableStringify(report),
    "release-report.md": renderReleaseMarkdown(report),
    "report.json": stableStringify(report),
    "report.md": renderReleaseMarkdown(report),
    "pr-body.md": renderPrBody(report, plan),
    "work-order.json": stableStringify({
      schema: 1, title: report.title, command: report.command, items: report.items, summary: report.summary,
    }),
    "work-order.md": `# Work order: ${report.title}\n\n${renderReleaseMarkdown(report)}`,
  };
  for (const [name, content] of Object.entries(files)) {
    writeFileAtomic(join(outDir, name), content);
  }
  return {
    report,
    branchName,
    releaseTag,
    commitSplit,
    preparedUpdates,
    files: Object.keys(files).map((name) => join(outDir, name)),
  };
}
