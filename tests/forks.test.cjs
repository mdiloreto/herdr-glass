const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync, execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const repo = path.resolve(__dirname, "..");
const cli = path.join(repo, "scripts", "forks.mjs");
const lib = (name) => import(pathToFileURL(path.join(repo, "scripts", "lib", name)).href);

function tempDir(t, prefix = "glass-forks-") {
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
  git(dir, "config", "uploadpack.allowAnySHA1InWant", "true");
  git(dir, "config", "uploadpack.allowReachableSHA1InWant", "true");
}

function applyFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.rmSync(full, { recursive: true, force: true });
    if (content !== null) fs.writeFileSync(full, content);
  }
}

function makeSourceRepo(t, files) {
  const work = tempDir(t, "forks-work-");
  initGit(work);
  applyFiles(work, files);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "base");
  const c1 = git(work, "rev-parse", "HEAD").trim();
  const branch = git(work, "rev-parse", "--abbrev-ref", "HEAD").trim();
  const bare = path.join(tempDir(t, "forks-bare-"), "repo.git");
  git(work, "clone", "--bare", work, bare);
  git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
  git(bare, "config", "uploadpack.allowReachableSHA1InWant", "true");
  return {
    work,
    bare,
    c1,
    commit(changes, message = "upstream change") {
      applyFiles(work, changes);
      git(work, "add", "-A");
      git(work, "commit", "-q", "-m", message);
      const sha = git(work, "rev-parse", "HEAD").trim();
      git(work, "push", "-q", bare, `HEAD:${branch}`);
      return sha;
    },
  };
}

function makePack(t, { forks, mods = {}, tests = {} }) {
  const root = tempDir(t, "forks-pack-");
  write(path.join(root, "sync/forks.json"), JSON.stringify({ schema: 1, forks }, null, 2));
  for (const [forkId, files] of Object.entries(mods)) {
    for (const [rel, content] of Object.entries(files)) {
      write(path.join(root, "mods", forkId, rel), content);
    }
  }
  for (const [name, content] of Object.entries(tests)) write(path.join(root, "tests", name), content);
  return root;
}

function forkEntry(id, repoName, upstreamPath, baseCommit, extra = {}) {
  return {
    id,
    mod: `mods/${id}`,
    upstream: { repo: repoName, path: upstreamPath },
    baseCommit,
    license: "MIT",
    notes: `Local fork ${id}.`,
    ...extra,
  };
}

function mapper(map) {
  return (repoName) => {
    if (!Object.prototype.hasOwnProperty.call(map, repoName)) {
      throw new Error(`no local repo mapping for ${repoName}`);
    }
    return map[repoName];
  };
}

function initPackGit(root) {
  initGit(root);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "pack fixture");
  return git(root, "rev-parse", "HEAD").trim();
}

function fakeHerdrApp(t, exitCode = 0) {
  const dir = tempDir(t, "forks-bin-");
  const file = path.join(dir, "herdr-app");
  fs.writeFileSync(file, `#!/bin/sh\nexit ${exitCode}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

function treeDigest(dir) {
  const out = {};
  const walk = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(abs, entry.name);
      if (entry.isDirectory()) walk(full, nextRel);
      else if (entry.isFile()) out[nextRel] = fs.readFileSync(full).toString("base64");
    }
  };
  walk(dir, "");
  return out;
}

function runCli(args, { env } = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: repo,
    encoding: "utf8",
    env: env ?? process.env,
  });
}

test("check discovers commits touching the path, shared repo dedupe, up-to-date, unreachable and offline", async (t) => {
  const { runForksCheck } = await lib("forks.mjs");
  const { computeExitCode, stableStringify } = await lib("sync-common.mjs");
  const shared = makeSourceRepo(t, {
    "mods/a/main.js": "a1\n",
    "mods/b/main.js": "b1\n",
  });
  const c2 = shared.commit({ "mods/a/main.js": "a2\n", "mods/b/main.js": "b2\n" });
  const repoUrlFor = mapper({ "example/shared": shared.bare, "example/missing": path.join(tempDir(t), "missing.git") });
  const root = makePack(t, {
    forks: [
      forkEntry("fork-a", "example/shared", "mods/a", shared.c1),
      forkEntry("fork-b", "example/shared", "mods/b", shared.c1),
      forkEntry("fork-missing", "example/missing", "mods/x", "1".repeat(40)),
    ],
    mods: {
      "fork-a": { "main.js": "a1 local\n" },
      "fork-b": { "main.js": "b1\n" },
      "fork-missing": { "main.js": "x\n" },
    },
  });
  let sharedCalls = 0;
  const counted = (repoName) => {
    if (repoName === "example/shared") sharedCalls++;
    return repoUrlFor(repoName);
  };
  const digestBefore = treeDigest(root);
  const report = await runForksCheck({ root, repoUrlFor: counted });
  assert.deepEqual(treeDigest(root), digestBefore, "check is read-only");
  assert.equal(sharedCalls, 1, "shared repo is fetched once per check");
  assert.equal(computeExitCode(report), 1);
  const byId = new Map(report.items.map((item) => [item.id, item]));
  assert.equal(byId.get("forks.provenance").status, "ok");
  const a = byId.get("forks.fork-a");
  assert.equal(a.status, "pending");
  assert.equal(a.classification, "update-available");
  assert.ok(a.evidence.some((e) => e.includes(c2)));
  assert.ok(a.evidence.some((e) => e.includes("local divergence")));
  assert.ok(a.upstreamRef.commits.includes(c2));
  assert.equal(byId.get("forks.fork-b").status, "pending");
  const missing = byId.get("forks.fork-missing");
  assert.equal(missing.status, "blocked");
  assert.equal(missing.classification, "unreachable");
  assert.equal(stableStringify(report), stableStringify(await runForksCheck({ root, repoUrlFor })));

  // Up-to-date fork.
  const upRoot = makePack(t, {
    forks: [forkEntry("fork-up", "example/shared", "mods/a", shared.c1)],
    mods: { "fork-up": { "main.js": "a1\n" } },
  });
  // Advance head back? Shared repo head is c2, so create a fresh source for up-to-date.
  const fresh = makeSourceRepo(t, { "mods/a/main.js": "a1\n" });
  const upRoot2 = makePack(t, {
    forks: [forkEntry("fork-up", "example/fresh", "mods/a", fresh.c1)],
    mods: { "fork-up": { "main.js": "a1\n" } },
  });
  const upReport = await runForksCheck({ root: upRoot2, repoUrlFor: mapper({ "example/fresh": fresh.bare }) });
  assert.equal(computeExitCode(upReport), 0);
  assert.equal(upReport.items.find((item) => item.id === "forks.fork-up").status, "ok");
  assert.equal(upReport.items.find((item) => item.id === "forks.fork-up").classification, "up-to-date");
  assert.ok(upRoot);

  const offline = await runForksCheck({
    root,
    offline: true,
    repoUrlFor: () => { throw new Error("offline must not call repoUrlFor"); },
  });
  assert.equal(computeExitCode(offline), 1);
  for (const item of offline.items.filter((entry) => entry.id.startsWith("forks.fork-"))) {
    assert.equal(item.status, "unverified");
    assert.equal(item.classification, "offline");
  }
});

test("check detects moved upstream paths and sync follows the moved path", async (t) => {
  const { runForksCheck, runForksSync } = await lib("forks.mjs");
  const src = makeSourceRepo(t, {
    "mods/foo/main.js": "upstream one\n",
    "mods/foo/other.js": "other\n",
  });
  const c2 = src.commit({
    "mods/foo/main.js": null,
    "mods/foo/other.js": null,
    "mods/bar/main.js": "upstream moved\n",
    "mods/bar/other.js": "other moved\n",
  }, "move path");
  const root = makePack(t, {
    forks: [forkEntry("fork-move", "example/vendor", "mods/foo", src.c1)],
    mods: { "fork-move": { "main.js": "upstream one\n", "other.js": "other\n" } },
  });
  const repoUrlFor = mapper({ "example/vendor": src.bare });
  const report = await runForksCheck({ root, repoUrlFor });
  const item = report.items.find((entry) => entry.id === "forks.fork-move");
  assert.equal(item.status, "pending");
  assert.equal(item.upstreamRef.movedTo, "mods/bar");
  const evidence = item.evidence.join("\n");
  assert.ok(evidence.includes("upstream path moved: mods/foo -> mods/bar"));
  assert.ok(evidence.includes(c2));
  assert.ok(evidence.includes("mods/bar/main.js"));

  const app = fakeHerdrApp(t);
  const result = await runForksSync({ root, id: "fork-move", repoUrlFor, herdrApp: app });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report.items));
  assert.equal(fs.readFileSync(path.join(root, "mods/fork-move/main.js"), "utf8"), "upstream moved\n");
  assert.equal(fs.readFileSync(path.join(root, "mods/fork-move/other.js"), "utf8"), "other moved\n");
  const manifest = readJson(path.join(root, "sync/forks.json"));
  assert.equal(manifest.forks[0].baseCommit, c2);
});

test("clean three-way sync preserves local edits, bumps versions, updates base, and never commits", async (t) => {
  const { runForksSync } = await lib("forks.mjs");
  const { computeExitCode } = await lib("sync-common.mjs");
  const src = makeSourceRepo(t, {
    "mods/tabs/main.js": "line1\nline2\nline3\nline4\nline5\n",
  });
  const c2 = src.commit({
    "mods/tabs/main.js": "line1\nline2\nline3\nline4-upstream\nline5\n",
    "mods/tabs/new-upstream.txt": "new\n",
  });
  const root = makePack(t, {
    forks: [forkEntry("better-tabs", "example/vendor", "mods/tabs", src.c1)],
    mods: {
      "better-tabs": {
        "main.js": "line1\nline2-local\nline3\nline4\nline5\n",
        "local-extra.txt": "keep\n",
        "mod.json": JSON.stringify({ version: "3.0.0", place: "none" }, null, 2),
      },
    },
  });
  const headBefore = initPackGit(root);
  const repoUrlFor = mapper({ "example/vendor": src.bare });
  const app = fakeHerdrApp(t);
  const result = await runForksSync({ root, id: "better-tabs", repoUrlFor, herdrApp: app });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report.items));
  assert.equal(result.failed, false);
  assert.equal(fs.readFileSync(path.join(root, "mods/better-tabs/main.js"), "utf8"), "line1\nline2-local\nline3\nline4-upstream\nline5\n");
  assert.equal(fs.readFileSync(path.join(root, "mods/better-tabs/local-extra.txt"), "utf8"), "keep\n");
  assert.equal(fs.readFileSync(path.join(root, "mods/better-tabs/new-upstream.txt"), "utf8"), "new\n");
  assert.equal(readJson(path.join(root, "mods/better-tabs/mod.json")).version, "3.0.1");
  const manifest = readJson(path.join(root, "sync/forks.json"));
  assert.equal(manifest.forks[0].baseCommit, c2);
  assert.equal(git(root, "rev-parse", "HEAD").trim(), headBefore, "sync never commits");
  const syncItem = result.report.items.find((item) => item.id === "forks.better-tabs.sync");
  assert.equal(syncItem.status, "ok");
  assert.equal(syncItem.classification, "synced");
  assert.ok(syncItem.evidence.some((e) => e.includes("version bumped mods/better-tabs/mod.json: 3.0.0 -> 3.0.1")));
  assert.equal(result.report.items.find((item) => item.id === "forks.better-tabs.verify.tests").status, "ok");
  assert.equal(result.report.items.find((item) => item.id === "forks.better-tabs.verify.herdr-app").status, "ok");
  assert.equal(computeExitCode(result.report), 0);

  // Dirty tree guard refuses before doing any work.
  const dirtyRoot = makePack(t, {
    forks: [forkEntry("better-tabs", "example/vendor", "mods/tabs", src.c1)],
    mods: { "better-tabs": { "main.js": "line1\nline2\nline3\n" } },
  });
  initPackGit(dirtyRoot);
  write(path.join(dirtyRoot, "unrelated.txt"), "dirty\n");
  await assert.rejects(
    () => runForksSync({ root: dirtyRoot, id: "better-tabs", repoUrlFor, herdrApp: app }),
    /working tree is not clean/,
  );
});

test("preview-plus version bump follows the -glass.<n> convention", async (t) => {
  const { runForksSync, bumpModVersion } = await lib("forks.mjs");
  assert.equal(bumpModVersion("preview-plus", "1.0.1-glass.1", "1.0.0"), "1.0.1-glass.2");
  assert.equal(bumpModVersion("preview-plus", "1.0.1-glass.1", null), "1.0.1-glass.2");
  assert.equal(bumpModVersion("preview-plus", "1.0.1-glass.1", "2.3.0"), "2.3.1-glass.1");
  assert.equal(bumpModVersion("better-tabs", "3.0.0"), "3.0.1");

  const src = makeSourceRepo(t, { "mods/preview/main.js": "one\n" });
  src.commit({ "mods/preview/main.js": "two\n" });
  const root = makePack(t, {
    forks: [forkEntry("preview-plus", "example/vendor", "mods/preview", src.c1)],
    mods: {
      "preview-plus": {
        "main.js": "one\n",
        "mod.json": JSON.stringify({ version: "1.0.1-glass.1", place: "none" }, null, 2),
      },
    },
  });
  const result = await runForksSync({
    root,
    id: "preview-plus",
    repoUrlFor: mapper({ "example/vendor": src.bare }),
    herdrApp: fakeHerdrApp(t),
  });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report.items));
  assert.equal(readJson(path.join(root, "mods/preview-plus/mod.json")).version, "1.0.1-glass.2");
});

test("conflicts write markers and resumable state; resume finalizes after resolution", async (t) => {
  const { runForksSync, runForksResume } = await lib("forks.mjs");
  const src = makeSourceRepo(t, { "mods/tabs/main.js": "base line\n" });
  const c2 = src.commit({ "mods/tabs/main.js": "upstream line\n" });
  const root = makePack(t, {
    forks: [forkEntry("better-tabs", "example/vendor", "mods/tabs", src.c1)],
    mods: {
      "better-tabs": {
        "main.js": "local line\n",
        "mod.json": JSON.stringify({ version: "3.0.0" }, null, 2),
      },
    },
  });
  const repoUrlFor = mapper({ "example/vendor": src.bare });
  const app = fakeHerdrApp(t);
  const conflict = await runForksSync({ root, id: "better-tabs", repoUrlFor, herdrApp: app });
  assert.equal(conflict.exitCode, 1);
  assert.equal(conflict.failed, true);
  assert.equal(conflict.conflicts.length, 1);
  const conflictItem = conflict.report.items.find((item) => item.id === "forks.better-tabs.conflict.main.js");
  assert.ok(conflictItem);
  assert.equal(conflictItem.status, "failed");
  assert.ok(conflictItem.evidence.some((e) => e.includes(c2)));
  const conflictedContent = fs.readFileSync(path.join(root, "mods/better-tabs/main.js"), "utf8");
  assert.ok(conflictedContent.includes("<<<<<<<"));
  assert.ok(conflictedContent.includes("======="));
  assert.ok(conflictedContent.includes(">>>>>>>"));
  const state = readJson(path.join(root, ".herdr-glass/state/forks.json"));
  assert.equal(state.syncs["better-tabs"].candidateCommit, c2);
  assert.equal(state.syncs["better-tabs"].conflicts[0].file, "main.js");
  assert.equal(readJson(path.join(root, "sync/forks.json")).forks[0].baseCommit, src.c1, "base unchanged on conflict");
  assert.equal(readJson(path.join(root, "mods/better-tabs/mod.json")).version, "3.0.0", "no version bump on conflict");

  const unresolved = await runForksResume({ root, id: "better-tabs", herdrApp: app });
  assert.equal(unresolved.exitCode, 1);
  assert.equal(unresolved.report.items.find((item) => item.id === "forks.better-tabs.sync").status, "failed");
  assert.ok(fs.existsSync(path.join(root, ".herdr-glass/state/forks.json")));

  write(path.join(root, "mods/better-tabs/main.js"), "resolved line\n");
  const resumed = await runForksResume({ root, id: "better-tabs", herdrApp: app });
  assert.equal(resumed.exitCode, 0, JSON.stringify(resumed.report.items));
  assert.equal(resumed.failed, false);
  assert.equal(fs.readFileSync(path.join(root, "mods/better-tabs/main.js"), "utf8"), "resolved line\n");
  assert.equal(readJson(path.join(root, "sync/forks.json")).forks[0].baseCommit, c2);
  assert.equal(readJson(path.join(root, "mods/better-tabs/mod.json")).version, "3.0.1");
  assert.equal(fs.existsSync(path.join(root, ".herdr-glass/state/forks.json")), false);
});

test("verification failure rolls back the sync and leaves baseCommit unchanged", async (t) => {
  const { runForksSync } = await lib("forks.mjs");
  const src = makeSourceRepo(t, { "mods/tabs/main.js": "one\n" });
  src.commit({ "mods/tabs/main.js": "two\n" });
  const root = makePack(t, {
    forks: [forkEntry("failing-fork", "example/vendor", "mods/tabs", src.c1)],
    mods: {
      "failing-fork": {
        "main.js": "one\n",
        "mod.json": JSON.stringify({ version: "1.0.0" }, null, 2),
      },
    },
    tests: {
      "failing-fork.test.cjs": [
        "const { test } = require('node:test');",
        "const assert = require('node:assert/strict');",
        "test('fails', () => { assert.equal(1, 2); });",
        "// mods/failing-fork",
        "",
      ].join("\n"),
    },
  });
  const result = await runForksSync({
    root,
    id: "failing-fork",
    repoUrlFor: mapper({ "example/vendor": src.bare }),
    herdrApp: fakeHerdrApp(t),
  });
  assert.equal(result.exitCode, 1, JSON.stringify(result.report.items.map((item) => [item.id, item.status, item.evidence])));
  assert.equal(result.failed, true);
  assert.equal(result.report.items.find((item) => item.id === "forks.failing-fork.verify.tests").status, "failed");
  assert.equal(result.report.items.find((item) => item.id === "forks.failing-fork.sync").status, "failed");
  assert.equal(fs.readFileSync(path.join(root, "mods/failing-fork/main.js"), "utf8"), "one\n", "local mod restored");
  assert.equal(readJson(path.join(root, "sync/forks.json")).forks[0].baseCommit, src.c1);
  assert.equal(readJson(path.join(root, "mods/failing-fork/mod.json")).version, "1.0.0");
  assert.equal(fs.existsSync(path.join(root, ".herdr-glass/state/forks.json")), false);
});

test("verify reports herdr-app unverified when absent and honors fake app exit status", async (t) => {
  const { runForksVerify } = await lib("forks.mjs");
  const { computeExitCode } = await lib("sync-common.mjs");
  const src = makeSourceRepo(t, { "mods/foo/main.js": "one\n" });
  const root = makePack(t, {
    forks: [forkEntry("fork-one", "example/vendor", "mods/foo", src.c1)],
    mods: { "fork-one": { "main.js": "one\n" } },
    tests: {
      "fork-one.test.cjs": [
        "const { test } = require('node:test');",
        "test('passes', () => {});",
        "// mods/fork-one",
        "",
      ].join("\n"),
    },
  });
  const missing = await runForksVerify({ root, id: "fork-one", herdrApp: "missing-herdr-app-binary-xyz" });
  const appMissing = missing.items.find((item) => item.id === "forks.fork-one.verify.herdr-app");
  assert.equal(appMissing.status, "unverified");
  assert.equal(appMissing.classification, "unverified");
  assert.ok(appMissing.evidence.some((e) => e.includes("not available")));
  assert.equal(missing.items.find((item) => item.id === "forks.fork-one.verify.tests").status, "ok");
  assert.equal(computeExitCode(missing), 1);

  const okApp = fakeHerdrApp(t, 0);
  const ok = await runForksVerify({ root, id: "fork-one", herdrApp: okApp });
  assert.equal(ok.items.find((item) => item.id === "forks.fork-one.verify.herdr-app").status, "ok");
  assert.equal(computeExitCode(ok), 0);

  const failApp = fakeHerdrApp(t, 1);
  const failed = await runForksVerify({ root, id: "fork-one", herdrApp: failApp });
  assert.equal(failed.items.find((item) => item.id === "forks.fork-one.verify.herdr-app").status, "failed");
  assert.equal(computeExitCode(failed), 1);
});

test("fork deferrals match the reviewed upstream commit and reopen when upstream advances", async (t) => {
  const { runForksCheck, recordForkDeferral } = await lib("forks.mjs");
  const { computeExitCode } = await lib("sync-common.mjs");
  const src = makeSourceRepo(t, { "mods/foo/main.js": "one\n" });
  const c2 = src.commit({ "mods/foo/main.js": "two\n" });
  const root = makePack(t, {
    forks: [forkEntry("fork-defer", "example/vendor", "mods/foo", src.c1)],
    mods: { "fork-defer": { "main.js": "one\n" } },
  });
  const repoUrlFor = mapper({ "example/vendor": src.bare });
  let report = await runForksCheck({ root, repoUrlFor });
  assert.equal(report.items.find((item) => item.id === "forks.fork-defer").status, "pending");
  const recorded = recordForkDeferral(root, "fork-defer", {
    commit: c2, rationale: "Wait for next release", reviewer: "tester", reviewedAt: "2026-12-17",
  });
  assert.equal(recorded.deferral.reviewedCommit, c2);
  assert.equal(readJson(path.join(root, "sync/forks.json")).forks[0].deferral.reviewedCommit, c2);
  report = await runForksCheck({ root, repoUrlFor });
  const deferredItem = report.items.find((item) => item.id === "forks.fork-defer");
  assert.equal(deferredItem.status, "deferred");
  assert.equal(deferredItem.classification, "deferred");
  assert.ok(deferredItem.evidence.some((e) => e.includes("Wait for next release")));
  assert.equal(computeExitCode(report), 0);

  const c3 = src.commit({ "mods/foo/main.js": "three\n" });
  report = await runForksCheck({ root, repoUrlFor });
  const staleItem = report.items.find((item) => item.id === "forks.fork-defer");
  assert.equal(staleItem.status, "pending");
  assert.ok(staleItem.evidence.some((e) => e.includes("stale deferral")));
  assert.ok(staleItem.evidence.some((e) => e.includes(c2) && e.includes(c3)));
  assert.equal(computeExitCode(report), 1);
  assert.throws(() => recordForkDeferral(root, "fork-defer", { commit: "bad", rationale: "x" }), /40-hex/);
  assert.throws(() => recordForkDeferral(root, "fork-defer", { commit: c3, rationale: "" }), /rationale/);
  assert.throws(() => recordForkDeferral(root, "no-such-fork", { commit: c3, rationale: "x" }), /unknown fork/);
});

test("CLI check/sync/verify/defer use local repo maps, honest unverified verify, and match docs", async (t) => {
  const src = makeSourceRepo(t, {
    "mods/tabs/main.js": "one\n",
  });
  const c2 = src.commit({ "mods/tabs/main.js": "two\n" });
  const root = makePack(t, {
    forks: [forkEntry("better-tabs", "example/vendor", "mods/tabs", src.c1)],
    mods: {
      "better-tabs": {
        "main.js": "one\n",
        "mod.json": JSON.stringify({ version: "3.0.0" }, null, 2),
      },
    },
  });
  const headBefore = initPackGit(root);
  const mapFile = path.join(tempDir(t, "forks-map-"), "repo-map.json");
  write(mapFile, JSON.stringify({ "example/vendor": src.bare }));
  const fakeBin = tempDir(t, "forks-fakebin-");
  const fakeApp = path.join(fakeBin, "herdr-app");
  fs.writeFileSync(fakeApp, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(fakeApp, 0o755);
  const env = { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` };

  const help = runCli(["--help"]);
  assert.equal(help.status, 0);
  for (const needle of ["check", "sync", "resume", "verify", "defer", "--offline", "--repo-map", "--herdr-app", "Exit codes:"]) {
    assert.ok(help.stdout.includes(needle), needle);
  }
  const docs = fs.readFileSync(path.join(repo, "docs/upstream-sync.md"), "utf8");
  for (const needle of [
    "node scripts/forks.mjs check", "node scripts/forks.mjs sync", "node scripts/forks.mjs resume",
    "node scripts/forks.mjs verify", "node scripts/forks.mjs defer", "--repo-map", "--herdr-app",
    "Exit codes:",
  ]) assert.ok(docs.includes(needle), `docs mention ${needle}`);

  const check = runCli(["check", "--root", root, "--repo-map", mapFile, "--json"], { env });
  assert.equal(check.status, 1, check.stderr);
  assert.equal(JSON.parse(check.stdout).items.find((item) => item.id === "forks.better-tabs").status, "pending");

  const offline = runCli(["check", "--root", root, "--offline", "--json"], { env });
  assert.equal(offline.status, 1, offline.stderr);
  assert.equal(JSON.parse(offline.stdout).items.find((item) => item.id === "forks.better-tabs").status, "unverified");

  const sync = runCli(["sync", "better-tabs", "--root", root, "--repo-map", mapFile, "--json"], { env });
  assert.equal(sync.status, 0, sync.stderr);
  const syncReport = JSON.parse(sync.stdout);
  assert.equal(syncReport.metadata.candidateCommit, c2);
  assert.equal(readJson(path.join(root, "sync/forks.json")).forks[0].baseCommit, c2);
  assert.equal(git(root, "rev-parse", "HEAD").trim(), headBefore, "CLI sync never commits");

  const verify = runCli(["verify", "better-tabs", "--root", root, "--herdr-app", fakeApp, "--json"], { env });
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(JSON.parse(verify.stdout).items.find((item) => item.id.endsWith(".verify.herdr-app")).status, "ok");

  const emptyPath = tempDir(t, "forks-empty-path-");
  const missingVerify = runCli(["verify", "better-tabs", "--root", root, "--json"], {
    env: { ...process.env, PATH: emptyPath },
  });
  assert.equal(missingVerify.status, 1, missingVerify.stderr);
  assert.equal(JSON.parse(missingVerify.stdout).items.find((item) => item.id.endsWith(".verify.herdr-app")).status, "unverified");

  const c3 = src.commit({ "mods/tabs/main.js": "three\n" });
  const defer = runCli([
    "defer", "better-tabs", "--commit", c3, "--rationale", "Hold", "--reviewer", "tester",
    "--root", root, "--json",
  ]);
  assert.equal(defer.status, 0, defer.stderr);
  assert.equal(JSON.parse(defer.stdout).deferral.reviewedCommit, c3);
  const deferredCheck = runCli(["check", "--root", root, "--repo-map", mapFile, "--json"], { env });
  assert.equal(deferredCheck.status, 0, deferredCheck.stderr);
  assert.equal(JSON.parse(deferredCheck.stdout).items.find((item) => item.id === "forks.better-tabs").status, "deferred");

  assert.equal(runCli([]).status, 2);
  assert.equal(runCli(["nope"]).status, 2);
  assert.equal(runCli(["check", "--bogus"]).status, 2);
  assert.equal(runCli(["sync", "--offline", "better-tabs", "--root", root]).status, 2);
  assert.equal(runCli(["sync", "--root", root]).status, 2);
  assert.equal(runCli(["resume", "no-such", "--root", root]).status, 2);
  assert.equal(runCli(["defer", "better-tabs", "--commit", "bad", "--rationale", "x", "--root", root]).status, 2);
});
