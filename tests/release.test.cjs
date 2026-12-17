const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync, execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const repo = path.resolve(__dirname, "..");
const cli = path.join(repo, "scripts", "release.mjs");
const lib = (name) => import(pathToFileURL(path.join(repo, "scripts", "lib", name)).href);
const SHA1 = "1".repeat(40);

function tempDir(t, prefix = "glass-release-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function initGit(dir) {
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
}

function commitAll(root, message) {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message);
  return git(root, "rev-parse", "HEAD").trim();
}

function minimalLayout(extra = {}) {
  return {
    id: "root",
    type: "row",
    background: "chrome",
    titlebar: "none",
    version: "1.0.0",
    children: [{
      id: "main",
      type: "block",
      content: { tab: "active", pane: { gap: 1 } },
    }],
    ...extra,
  };
}

async function makeFixture(t, {
  layout = minimalLayout(),
  mods = {},
  tests = {},
  tag = true,
  gitRepo = true,
  minVersion = "0.1.16",
} = {}) {
  const root = tempDir(t, "release-fixture-");
  write(path.join(root, "sync/herdr-app.json"), JSON.stringify({
    schema: 1,
    herdrApp: { repo: "herdrdev/herdr-app", tag: "v9.9.9", commit: SHA1 },
    shippedLayouts: ["main"],
    shippedMods: ["defaults/mods/*"],
  }));
  write(path.join(root, "sync/baselines/v9.9.9.json"), JSON.stringify({
    schemaVersion: 1,
    herdrApp: { tag: "v9.9.9", commit: SHA1 },
    layout: {
      root: { id: "root", type: "row", background: "chrome", titlebar: "none" },
      options: {},
      preview: null,
      schema: { nodeFields: {}, features: {} },
    },
    keys: { default: { global: {}, terminal: {} }, macos: { global: {}, terminal: {} } },
    mods: [],
    features: [],
  }, null, 2));
  write(path.join(root, "sync/forks.json"), JSON.stringify({ schema: 1, forks: [] }, null, 2));
  write(path.join(root, "sync/shipped-mod-map.json"), JSON.stringify({ schema: 1, shipped: {} }, null, 2));
  write(path.join(root, "sync/dispositions.json"), JSON.stringify({ schema: 1, items: {} }, null, 2));
  write(path.join(root, "vendor.json"), "[]\n");
  write(path.join(root, "requirements.json"), JSON.stringify({
    herdrApp: { minVersion },
    system: [],
    programs: {},
    helpers: {},
  }, null, 2));
  write(path.join(root, "layouts/glass-insights.json"), JSON.stringify(layout, null, 2));
  write(path.join(root, "keys.fragment.json"), JSON.stringify({ $comment: "keep", global: {} }, null, 2));
  for (const [modId, files] of Object.entries(mods)) {
    for (const [rel, content] of Object.entries(files)) {
      write(path.join(root, "mods", modId, rel), content);
    }
  }
  for (const [name, content] of Object.entries(tests)) write(path.join(root, "tests", name), content);
  write(path.join(root, "docs/upstream-sync.md"), [
    "# Upstream sync",
    "node scripts/upstream.mjs check",
    "node scripts/deps.mjs check",
    "node scripts/forks.mjs check",
    "node scripts/release.mjs check",
    "Exit codes: 0 clean, 1 pending, 2 error",
    "",
  ].join("\n"));
  write(path.join(root, "AGENTS.md"), "# Instructions\nSee docs/upstream-sync.md. Evidence is required before marking work done.\n");
  write(path.join(root, "README.md"), "# herdr-glass\nWorkflow: docs/upstream-sync.md\n");
  write(path.join(root, "RECIPE.md"), "# Recipe\nWorkflow: docs/upstream-sync.md\n");
  write(path.join(root, "LICENSE"), "MIT\n");
  write(path.join(root, "NOTICE"), "");
  fs.mkdirSync(path.join(root, "LICENSES"), { recursive: true });
  write(path.join(root, "PROVENANCE.md"), [
    "# Mod provenance", "",
    "<!-- generated:originals begin -->", "<!-- generated:originals end -->", "",
    "<!-- generated:forks begin -->", "<!-- generated:forks end -->", "",
    "<!-- generated:vendored begin -->", "<!-- generated:vendored end -->", "",
    "<!-- generated:helpers begin -->", "<!-- generated:helpers end -->", "",
  ].join("\n"));
  const provenance = await lib("provenance.mjs");
  provenance.updateProvenanceFile(root, { write: true });
  if (gitRepo) {
    initGit(root);
    commitAll(root, "fixture");
    if (tag) git(root, "tag", "v0.1.0");
  }
  return { root, tag: tag ? "v0.1.0" : null };
}

function fakeHerdrApp(t, exitCode = 0) {
  const file = path.join(tempDir(t, "release-bin-"), "herdr-app");
  fs.writeFileSync(file, `#!/bin/sh\nexit ${exitCode}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

function fakeRunner({ version = {}, check = {} } = {}) {
  const calls = [];
  const makeResult = (command, args, spec) => {
    const exitCode = spec.exitCode ?? 0;
    const error = spec.error ?? null;
    return {
      command: [command, ...args].join(" "),
      exitCode,
      signal: null,
      ok: exitCode === 0 && !error,
      error,
      stdout: spec.stdout ?? "",
      stderr: spec.stderr ?? "",
    };
  };
  const runner = (command, args, options) => {
    calls.push({ command, args: [...args], cwd: options?.cwd });
    if (args[0] === "--version") return makeResult(command, args, version);
    if (args[0] === "check") return makeResult(command, args, check);
    return {
      command: [command, ...args].join(" "),
      exitCode: 1,
      signal: null,
      ok: false,
      error: { code: "ERROR", message: "unexpected command" },
      stdout: "",
      stderr: "",
    };
  };
  return { runner, calls };
}

function runCli(args, { env } = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: repo,
    encoding: "utf8",
    env: env ?? process.env,
  });
}

function gitState(root) {
  return {
    head: git(root, "rev-parse", "HEAD").trim(),
    refs: git(root, "for-each-ref", "--format=%(refname) %(objectname)"),
    remotes: git(root, "remote", "-v"),
  };
}

test("release check combines all dimensions and exits clean on a clean fixture", async (t) => {
  const { root } = await makeFixture(t);
  const { runReleaseCheck } = await lib("release.mjs");
  const { computeExitCode, validateItem, stableStringify } = await lib("sync-common.mjs");
  const report = await runReleaseCheck({
    root, offline: true, herdrApp: "missing-herdr-app-xyz",
  });
  assert.equal(computeExitCode(report), 0);
  for (const dimension of ["baseline", "dependencies", "forks", "versions", "provenance", "docs", "tests", "live"]) {
    assert.ok(report.metadata.dimensions[dimension], `dimension ${dimension}`);
  }
  const kinds = new Set(report.items.map((item) => item.kind));
  for (const kind of ["baseline", "dependency", "fork", "version", "legal", "docs", "test", "live"]) {
    assert.ok(kinds.has(kind), `kind ${kind}`);
  }
  for (const item of report.items) assert.equal(validateItem(item), true);
  assert.deepEqual(report.metadata.pinnedBaseline, {
    repo: "herdrdev/herdr-app", tag: "v9.9.9", commit: SHA1,
  });
  assert.equal(report.items.find((item) => item.id === "release.version.layout").status, "ok");
  assert.equal(report.items.find((item) => item.id === "release.live").classification, "not-applicable");
  assert.equal(stableStringify(report), stableStringify(await runReleaseCheck({
    root, offline: true, herdrApp: "missing-herdr-app-xyz",
  })));
});

test("version checks require layout and versioned mod bumps when changed since last tag", async (t) => {
  const { root } = await makeFixture(t, {
    mods: {
      "preview-plus": {
        "main.js": "v1\n",
        "mod.json": JSON.stringify({ version: "1.0.1-glass.1", place: "none" }, null, 2),
      },
      "plain-mod": {
        "main.js": "plain\n",
      },
    },
  });
  const { runReleaseCheck } = await lib("release.mjs");
  const { computeExitCode } = await lib("sync-common.mjs");
  const app = fakeHerdrApp(t);

  // Changed files with no version bumps fail.
  write(path.join(root, "layouts/glass-insights.json"), JSON.stringify(minimalLayout({ extra: true }), null, 2));
  write(path.join(root, "mods/preview-plus/main.js"), "v2\n");
  let report = await runReleaseCheck({ root, offline: true, herdrApp: app });
  assert.equal(computeExitCode(report), 1);
  const layoutMissing = report.items.find((item) => item.id === "release.version.layout");
  assert.equal(layoutMissing.status, "failed");
  assert.equal(layoutMissing.classification, "missing-bump");
  const previewMissing = report.items.find((item) => item.id === "release.version.mods.preview-plus");
  assert.equal(previewMissing.status, "failed");
  assert.equal(previewMissing.classification, "missing-bump");
  assert.equal(report.metadata.changedVersions.some((entry) => entry.path === "mods/preview-plus/mod.json"), true);

  // Present bumps pass; preview-plus follows the -glass.<n> convention.
  write(path.join(root, "layouts/glass-insights.json"), JSON.stringify(minimalLayout({ extra: true, version: "1.0.1" }), null, 2));
  write(path.join(root, "mods/preview-plus/main.js"), "v2\n");
  write(path.join(root, "mods/preview-plus/mod.json"), JSON.stringify({ version: "1.0.1-glass.2", place: "none" }, null, 2));
  report = await runReleaseCheck({ root, offline: true, herdrApp: app });
  assert.equal(computeExitCode(report), 0);
  assert.equal(report.items.find((item) => item.id === "release.version.layout").status, "ok");
  assert.equal(report.items.find((item) => item.id === "release.version.mods.preview-plus").status, "ok");
  assert.equal(report.items.find((item) => item.id === "release.version.mods.preview-plus").upstreamRef.previousVersion, "1.0.1-glass.1");
  assert.equal(report.items.find((item) => item.id === "release.version.mods.preview-plus").upstreamRef.currentVersion, "1.0.1-glass.2");
});

test("live herdr-app absence is unverified for mods, layout is statically validated, can be waived, and waivers do not clear failures", async (t) => {
  const { root } = await makeFixture(t, {
    mods: { alpha: { "main.js": "v1\n" } },
  });
  const { runReleaseCheck, recordReleaseWaiver } = await lib("release.mjs");
  const { computeExitCode } = await lib("sync-common.mjs");
  const missingApp = "missing-herdr-app-xyz";
  write(path.join(root, "layouts/glass-insights.json"), JSON.stringify(minimalLayout({ version: "1.0.1", extra: true }), null, 2));
  write(path.join(root, "mods/alpha/main.js"), "v2\n");

  const unwaived = await runReleaseCheck({ root, offline: true, herdrApp: missingApp });
  assert.equal(computeExitCode(unwaived), 1);
  const layoutItem = unwaived.items.find((item) => item.id === "release.live.layout");
  assert.equal(layoutItem.status, "ok");
  assert.equal(layoutItem.classification, "ok");
  assert.ok(layoutItem.evidence.some((entry) => entry.includes("herdr-app check accepts mod folders only")));
  assert.ok(layoutItem.evidence.some((entry) => entry.includes("statically validated")));
  assert.ok(!unwaived.metadata.commands.some((entry) => entry.itemId === "release.live.layout"));
  const liveItem = unwaived.items.find((item) => item.id === "release.live.mod.alpha");
  assert.equal(liveItem.status, "unverified");
  assert.equal(liveItem.classification, "unverified");
  assert.ok(liveItem.evidence.some((entry) => entry.includes("command:")));
  assert.ok(liveItem.evidence.some((entry) => entry.includes("not available")));
  assert.ok(unwaived.metadata.commands.some((entry) => entry.itemId === "release.live.mod.alpha" && entry.status === "unverified"));

  recordReleaseWaiver(root, "release.live.mod.alpha", {
    rationale: "CI runner has no Herdr App binary",
    acceptBy: ["maintainer", "release-approver"],
  });
  const waived = await runReleaseCheck({ root, offline: true, herdrApp: missingApp });
  assert.equal(computeExitCode(waived), 0);
  const waivedItem = waived.items.find((item) => item.id === "release.live.mod.alpha");
  assert.equal(waivedItem.status, "waived");
  assert.equal(waivedItem.classification, "waived");
  assert.ok(waivedItem.evidence.some((entry) => entry.includes("waiver: CI runner")));
  assert.equal(waived.metadata.waivers.applied[0].id, "release.live.mod.alpha");

  // Waiver cannot clear a failed static test or a missing version bump.
  write(path.join(root, "tests/fail.test.cjs"), "const { test } = require('node:test'); test('bad', () => { throw new Error('fail'); });\n");
  recordReleaseWaiver(root, "release.tests", { rationale: "try to waive failure", acceptBy: ["nobody"] });
  write(path.join(root, "layouts/glass-insights.json"), JSON.stringify(minimalLayout({ extra: true }), null, 2));
  recordReleaseWaiver(root, "release.version.layout", { rationale: "try to waive gap", acceptBy: ["nobody"] });
  const failed = await runReleaseCheck({ root, offline: true, herdrApp: fakeHerdrApp(t) });
  assert.equal(computeExitCode(failed), 1);
  assert.equal(failed.items.find((item) => item.id === "release.tests").status, "failed");
  assert.equal(failed.items.find((item) => item.id === "release.version.layout").status, "failed");
  assert.ok(failed.metadata.waivers.ignored.some((entry) => entry.id === "release.tests"));
  assert.ok(failed.metadata.waivers.ignored.some((entry) => entry.id === "release.version.layout"));
});

test("live mod checks are unverified and waivable when installed Herdr App is older than requirements minimum", async (t) => {
  const { root } = await makeFixture(t, {
    mods: { alpha: { "main.js": "v1\n" } },
    minVersion: "0.1.19",
  });
  write(path.join(root, "mods/alpha/main.js"), "v2\n");
  const { runReleaseCheck, recordReleaseWaiver } = await lib("release.mjs");
  const { computeExitCode } = await lib("sync-common.mjs");
  const { runner, calls } = fakeRunner({ version: { stdout: "herdr-app 0.1.18\n" } });
  const report = await runReleaseCheck({ root, offline: true, runner });
  assert.equal(computeExitCode(report), 1);
  const item = report.items.find((entry) => entry.id === "release.live.mod.alpha");
  assert.equal(item.status, "unverified");
  assert.equal(item.classification, "unverified");
  assert.ok(item.evidence.some((entry) => entry.includes("herdr-app --version")));
  assert.ok(item.evidence.some((entry) => entry.includes("0.1.18") && entry.includes("0.1.19")));
  assert.ok(item.evidence.some((entry) => entry.includes("skipped herdr-app check mods/alpha")));
  assert.match(item.suggestedAction, /Update Herdr App/);
  assert.match(item.suggestedAction, /waiver/);
  assert.ok(calls.some((call) => call.args[0] === "--version"));
  assert.ok(!calls.some((call) => call.args[0] === "check" && call.args[1] === "mods/alpha"));
  assert.ok(report.metadata.commands.some((entry) => entry.command.includes("--version") && entry.status === "unverified"));

  recordReleaseWaiver(root, "release.live.mod.alpha", {
    rationale: "Local Herdr App is 0.1.18",
    acceptBy: ["maintainer"],
  });
  const waived = await runReleaseCheck({ root, offline: true, runner });
  assert.equal(computeExitCode(waived), 0);
  assert.equal(waived.items.find((entry) => entry.id === "release.live.mod.alpha").status, "waived");
});

test("live mod checks run when Herdr App version is sufficient or unknown", async (t) => {
  const { root } = await makeFixture(t, {
    mods: { alpha: { "main.js": "v1\n" } },
    minVersion: "0.1.19",
  });
  write(path.join(root, "mods/alpha/main.js"), "v2\n");
  const { runReleaseCheck } = await lib("release.mjs");
  const { computeExitCode } = await lib("sync-common.mjs");

  for (const stdout of ["herdr-app 0.1.19\n", "herdr-app 0.2.0\n"]) {
    const { runner, calls } = fakeRunner({ version: { stdout } });
    const report = await runReleaseCheck({ root, offline: true, runner });
    assert.equal(computeExitCode(report), 0, stdout);
    const item = report.items.find((entry) => entry.id === "release.live.mod.alpha");
    assert.equal(item.status, "ok");
    assert.ok(calls.some((call) => call.args[0] === "--version"));
    assert.ok(calls.some((call) => call.args[0] === "check" && call.args[1] === "mods/alpha"));
    assert.ok(report.metadata.commands.some((entry) => entry.itemId === "release.live.mod.alpha" && entry.command.includes("check mods/alpha")));
  }

  for (const version of [
    { stdout: "herdr-app dev-build\n", exitCode: 0 },
    { stdout: "", exitCode: 0 },
    { stdout: "", exitCode: 1 },
  ]) {
    const { runner, calls } = fakeRunner({ version });
    const report = await runReleaseCheck({ root, offline: true, runner });
    assert.equal(computeExitCode(report), 0, JSON.stringify(version));
    assert.ok(calls.some((call) => call.args[0] === "check" && call.args[1] === "mods/alpha"), JSON.stringify(version));
    assert.equal(report.items.find((entry) => entry.id === "release.live.mod.alpha").status, "ok");
  }

  const failing = fakeRunner({
    version: { stdout: "herdr-app 0.1.19\n" },
    check: { exitCode: 1, stderr: "check failed" },
  });
  const report = await runReleaseCheck({ root, offline: true, runner: failing.runner });
  assert.equal(computeExitCode(report), 1);
  const item = report.items.find((entry) => entry.id === "release.live.mod.alpha");
  assert.equal(item.status, "failed");
  assert.equal(item.classification, "failed");
});

test("layout live verification statically validates layout JSON without invoking herdr-app", async (t) => {
  const { root } = await makeFixture(t);
  const { runReleaseCheck, layoutLiveCheck } = await lib("release.mjs");
  const { computeExitCode } = await lib("sync-common.mjs");
  write(path.join(root, "layouts/glass-insights.json"), JSON.stringify(minimalLayout({ version: "1.0.1", extra: true }), null, 2));
  const valid = layoutLiveCheck(root);
  assert.equal(valid.status, "ok");
  assert.equal(valid.classification, "ok");
  assert.ok(valid.evidence.some((entry) => entry.includes("herdr-app check accepts mod folders only")));
  assert.ok(valid.evidence.some((entry) => entry.includes("statically validated")));

  const report = await runReleaseCheck({ root, offline: true, herdrApp: "missing-herdr-app-xyz" });
  assert.equal(computeExitCode(report), 0);
  const item = report.items.find((entry) => entry.id === "release.live.layout");
  assert.equal(item.status, "ok");
  assert.equal(item.classification, "ok");
  assert.ok(!report.metadata.commands.some((entry) => entry.itemId === "release.live.layout"));

  write(path.join(root, "layouts/glass-insights.json"), "{ not json\n");
  const invalid = layoutLiveCheck(root);
  assert.equal(invalid.status, "failed");
  assert.equal(invalid.classification, "failed");
  assert.ok(invalid.evidence.some((entry) => entry.includes("static validation failed")));
  assert.ok(invalid.evidence.some((entry) => entry.includes("herdr-app check accepts mod folders only")));

  write(path.join(root, "layouts/glass-insights.json"), JSON.stringify({ version: "1.0.1" }));
  const structural = layoutLiveCheck(root);
  assert.equal(structural.status, "failed");
  assert.equal(structural.classification, "failed");
  assert.ok(structural.evidence.some((entry) => entry.includes("root id")));
});

test("static tests run, record command/results, and failing tests block release", async (t) => {
  const { root } = await makeFixture(t);
  const { runReleaseCheck } = await lib("release.mjs");
  const { computeExitCode } = await lib("sync-common.mjs");
  write(path.join(root, "tests/pass.test.cjs"), "const { test } = require('node:test'); test('ok', () => {});\n");
  let report = await runReleaseCheck({ root, offline: true, herdrApp: "missing-herdr-app-xyz" });
  assert.equal(computeExitCode(report), 0);
  const passItem = report.items.find((item) => item.id === "release.tests");
  assert.equal(passItem.status, "ok");
  assert.ok(passItem.evidence.some((entry) => entry.includes("--test tests/pass.test.cjs")));
  assert.ok(passItem.evidence.some((entry) => entry.includes("exit code: 0")));
  assert.ok(report.metadata.commands.some((entry) => entry.itemId === "release.tests" && entry.exitCode === 0));

  write(path.join(root, "tests/fail.test.cjs"), "const { test } = require('node:test'); test('bad', () => { throw new Error('boom'); });\n");
  report = await runReleaseCheck({ root, offline: true, herdrApp: "missing-herdr-app-xyz" });
  assert.equal(computeExitCode(report), 1);
  const failItem = report.items.find((item) => item.id === "release.tests");
  assert.equal(failItem.status, "failed");
  assert.ok(failItem.evidence.some((entry) => entry.includes("exit code: 1")));
});

test("docs check fails when workflow documentation is missing or incomplete", async (t) => {
  const { root } = await makeFixture(t);
  const { runReleaseCheck } = await lib("release.mjs");
  fs.rmSync(path.join(root, "AGENTS.md"));
  const report = await runReleaseCheck({ root, offline: true, herdrApp: "missing-herdr-app-xyz" });
  const docs = report.items.find((item) => item.id === "release.docs");
  assert.equal(docs.status, "failed");
  assert.ok(docs.evidence.some((entry) => entry.includes("AGENTS.md is missing")));
});

test("prepare bumps missing versions, writes audit/PR artifacts, and performs no git or remote mutations", async (t) => {
  const { root } = await makeFixture(t, {
    mods: {
      "preview-plus": {
        "main.js": "v1\n",
        "mod.json": JSON.stringify({ version: "1.0.1-glass.1", place: "none" }, null, 2),
      },
    },
  });
  const { runReleasePrepare } = await lib("release.mjs");
  const { computeExitCode } = await lib("sync-common.mjs");
  write(path.join(root, "layouts/glass-insights.json"), JSON.stringify(minimalLayout({ extra: true }), null, 2));
  write(path.join(root, "mods/preview-plus/main.js"), "v2\n");
  commitAll(root, "changed layout and preview mod without bumps");
  const before = gitState(root);
  const app = fakeHerdrApp(t);
  const out = path.join(root, "release-out");
  const result = await runReleasePrepare({
    root, out, offline: true, herdrApp: app,
  });
  assert.equal(computeExitCode(result.report), 0, JSON.stringify(result.report.items.map((i) => [i.id, i.status])));
  assert.equal(readJson(path.join(root, "layouts/glass-insights.json")).version, "1.0.1");
  assert.equal(readJson(path.join(root, "mods/preview-plus/mod.json")).version, "1.0.1-glass.2");
  assert.ok(result.preparedUpdates.some((update) => update.path === "layouts/glass-insights.json"));
  assert.ok(result.preparedUpdates.some((update) => update.path === "mods/preview-plus/mod.json"));
  assert.equal(result.branchName, "chore/release-v0.1.1");
  assert.ok(Array.isArray(result.commitSplit) && result.commitSplit.length >= 1);
  const prepared = result.report.metadata.prepared;
  assert.equal(prepared.branchName, "chore/release-v0.1.1");
  assert.ok(prepared.commitSplit.some((commit) => commit.message.includes("chore(release)")));
  assert.equal(readJson(path.join(out, "release-report.json")).metadata.prepared.branchName, "chore/release-v0.1.1");

  const reportText = fs.readFileSync(path.join(out, "release-report.md"), "utf8");
  const prBody = fs.readFileSync(path.join(out, "pr-body.md"), "utf8");
  for (const needle of [
    "Pinned Herdr App baseline", "v9.9.9", "Changed versions",
    "Commands and results", "Preparation plan", "chore/release-v0.1.1",
  ]) assert.ok(reportText.includes(needle), needle);
  for (const needle of [
    "Release preparation v0.1.1", "Planned branch", "chore/release-v0.1.1",
    "Prepared local updates", "layout version bumped", "preview-plus",
  ]) assert.ok(prBody.includes(needle), needle);
  assert.ok(fs.existsSync(path.join(out, "work-order.json")));
  assert.ok(fs.existsSync(path.join(out, "work-order.md")));

  const after = gitState(root);
  assert.deepEqual(after, before, "prepare must not commit, tag, branch or touch remotes");
  assert.equal(git(root, "status", "--porcelain").trim().length > 0, true);

  // Dirty tree guard refuses before writing.
  const dirty = await makeFixture(t);
  write(path.join(dirty.root, "unrelated.txt"), "dirty\n");
  await assert.rejects(
    () => runReleasePrepare({ root: dirty.root, offline: true, herdrApp: app }),
    /working tree is not clean/,
  );
});

test("CLI check, waive, prepare, usage and runtime errors follow deterministic exit codes", async (t) => {
  const { root } = await makeFixture(t, {
    mods: { alpha: { "main.js": "v1\n" } },
  });
  const app = fakeHerdrApp(t);
  const env = { ...process.env };

  const help = runCli(["--help"]);
  assert.equal(help.status, 0);
  for (const needle of ["check", "prepare", "waive", "--offline", "--last-tag", "--accept-by", "--herdr-app", "Exit codes:"]) {
    assert.ok(help.stdout.includes(needle), needle);
  }
  const docs = fs.readFileSync(path.join(repo, "docs/upstream-sync.md"), "utf8");
  for (const needle of [
    "node scripts/release.mjs check", "node scripts/release.mjs prepare", "node scripts/release.mjs waive",
    "--last-tag", "--accept-by", "sync/waivers.json", "Exit codes:",
  ]) assert.ok(docs.includes(needle), `docs mention ${needle}`);

  const check = runCli(["check", "--root", root, "--offline", "--herdr-app", app, "--json"], { env });
  assert.equal(check.status, 0, check.stderr);
  const report = JSON.parse(check.stdout);
  assert.equal(report.schema, 1);
  assert.ok(report.items.length > 0);

  // Unverified live check -> waive -> clean pass.
  write(path.join(root, "layouts/glass-insights.json"), JSON.stringify(minimalLayout({ version: "1.0.1", extra: true }), null, 2));
  write(path.join(root, "mods/alpha/main.js"), "v2\n");
  const unwaived = runCli(["check", "--root", root, "--offline", "--herdr-app", "missing-herdr-app-xyz", "--json"], { env });
  assert.equal(unwaived.status, 1, unwaived.stderr);
  const liveId = "release.live.mod.alpha";
  assert.equal(JSON.parse(unwaived.stdout).items.find((item) => item.id === liveId).status, "unverified");
  const waive = runCli([
    "waive", liveId, "--rationale", "No app in CI", "--accept-by", "tester", "--accept-by", "release-owner",
    "--root", root, "--json",
  ], { env });
  assert.equal(waive.status, 0, waive.stderr);
  assert.deepEqual(readJson(path.join(root, "sync/waivers.json")).waivers[liveId].acceptedBy, ["release-owner", "tester"]);
  const waived = runCli(["check", "--root", root, "--offline", "--herdr-app", "missing-herdr-app-xyz", "--json"], { env });
  assert.equal(waived.status, 0, waived.stderr);
  assert.equal(JSON.parse(waived.stdout).items.find((item) => item.id === liveId).status, "waived");

  // CLI prepare writes artifacts without git mutations.
  const prepFixture = await makeFixture(t, {
    mods: {
      "preview-plus": {
        "main.js": "v1\n",
        "mod.json": JSON.stringify({ version: "1.0.1-glass.1" }, null, 2),
      },
    },
  });
  write(path.join(prepFixture.root, "layouts/glass-insights.json"), JSON.stringify(minimalLayout({ extra: true }), null, 2));
  write(path.join(prepFixture.root, "mods/preview-plus/main.js"), "v2\n");
  commitAll(prepFixture.root, "changed files without bumps");
  const prepBefore = gitState(prepFixture.root);
  const outDir = path.join(prepFixture.root, "release-out");
  const prep = runCli([
    "prepare", "--root", prepFixture.root, "--out", outDir, "--offline", "--herdr-app", app, "--json",
  ], { env });
  assert.equal(prep.status, 0, prep.stderr);
  const prepReport = JSON.parse(prep.stdout);
  assert.equal(prepReport.metadata.prepared.branchName, "chore/release-v0.1.1");
  assert.equal(readJson(path.join(prepFixture.root, "layouts/glass-insights.json")).version, "1.0.1");
  assert.equal(readJson(path.join(prepFixture.root, "mods/preview-plus/mod.json")).version, "1.0.1-glass.2");
  assert.ok(fs.existsSync(path.join(outDir, "pr-body.md")));
  assert.deepEqual(gitState(prepFixture.root), prepBefore);

  assert.equal(runCli([]).status, 2);
  assert.equal(runCli(["nope"]).status, 2);
  assert.equal(runCli(["check", "--bogus"]).status, 2);
  assert.equal(runCli(["waive", "release.live.layout", "--rationale", "x", "--root", root]).status, 2);
  assert.equal(runCli(["waive", "release.live.layout", "--accept-by", "x", "--root", root]).status, 2);
  assert.equal(runCli(["check", "--root", path.join(root, "missing-root"), "--offline"]).status, 2);

  // Runtime error: missing pinned baseline.
  const broken = await makeFixture(t);
  fs.rmSync(path.join(broken.root, "sync/baselines/v9.9.9.json"));
  const runtime = runCli(["check", "--root", broken.root, "--offline", "--json"], { env });
  assert.equal(runtime.status, 2);
  assert.ok(runtime.stderr.includes("pinned baseline"));
});

test("documented scripts and help outputs stay consistent", () => {
  const docs = fs.readFileSync(path.join(repo, "docs/upstream-sync.md"), "utf8");
  for (const script of ["upstream", "deps", "forks", "release"]) {
    assert.ok(fs.existsSync(path.join(repo, "scripts", `${script}.mjs`)), `script ${script}`);
    assert.ok(docs.includes(`scripts/${script}.mjs`), `docs mention ${script}`);
    const res = spawnSync(process.execPath, [path.join(repo, "scripts", `${script}.mjs`), "--help"], {
      cwd: repo,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, `${script} --help`);
    assert.ok(res.stdout.includes("Usage: node scripts/"), `${script} help`);
  }
  assert.ok(fs.existsSync(path.join(repo, "AGENTS.md")));
  const agents = fs.readFileSync(path.join(repo, "AGENTS.md"), "utf8");
  assert.ok(agents.includes("docs/upstream-sync.md"));
  assert.ok(agents.toLowerCase().includes("evidence"));
  const readme = fs.readFileSync(path.join(repo, "README.md"), "utf8");
  const recipe = fs.readFileSync(path.join(repo, "RECIPE.md"), "utf8");
  assert.ok(readme.includes("docs/upstream-sync.md"));
  assert.ok(recipe.includes("docs/upstream-sync.md"));
});
