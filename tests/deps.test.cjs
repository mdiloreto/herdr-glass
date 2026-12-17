const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync, execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const repo = path.resolve(__dirname, "..");
const cli = path.join(repo, "scripts", "deps.mjs");
const lib = (name) => import(pathToFileURL(path.join(repo, "scripts", "lib", name)).href);

function tempDir(t, prefix = "glass-deps-") {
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
    if (content === null) continue;
    if (content && typeof content === "object" && content.symlink) {
      fs.symlinkSync(content.symlink, full);
    } else {
      fs.writeFileSync(full, content);
    }
  }
}

function makeSourceRepo(t, files) {
  const work = tempDir(t, "deps-work-");
  initGit(work);
  applyFiles(work, files);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "v1");
  const c1 = git(work, "rev-parse", "HEAD").trim();
  const branch = git(work, "rev-parse", "--abbrev-ref", "HEAD").trim();
  const bare = path.join(tempDir(t, "deps-bare-"), "repo.git");
  git(work, "clone", "--bare", work, bare);
  git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
  git(bare, "config", "uploadpack.allowReachableSHA1InWant", "true");
  return {
    work,
    bare,
    c1,
    branch,
    commit(changes, message = "update") {
      applyFiles(work, changes);
      git(work, "add", "-A");
      git(work, "commit", "-q", "-m", message);
      const sha = git(work, "rev-parse", "HEAD").trim();
      git(work, "push", "-q", bare, `HEAD:${branch}`);
      return sha;
    },
  };
}

function makePack(t, { vendor, helpers = {}, files = {}, licenses = {} }) {
  const root = tempDir(t, "deps-pack-");
  write(path.join(root, "vendor.json"), JSON.stringify(vendor, null, 2));
  write(path.join(root, "requirements.json"), JSON.stringify({
    herdrApp: { minVersion: "0.1.16" },
    system: ["git"],
    programs: {},
    helpers,
  }, null, 2));
  for (const [rel, content] of Object.entries(files)) write(path.join(root, rel), content);
  for (const [name, content] of Object.entries(licenses)) write(path.join(root, "LICENSES", name), content);
  return root;
}

function initPackGit(root) {
  initGit(root);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "pack fixture");
  return git(root, "rev-parse", "HEAD").trim();
}

function mapper(map) {
  return (repoName) => {
    if (!Object.prototype.hasOwnProperty.call(map, repoName)) {
      throw new Error(`no local repo mapping for ${repoName}`);
    }
    return map[repoName];
  };
}

function treeDigest(dir) {
  const out = {};
  const walk = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(abs, entry.name);
      if (entry.isDirectory()) walk(full, nextRel);
      else if (entry.isFile()) out[nextRel] = fs.readFileSync(full).toString("base64");
      else if (entry.isSymbolicLink()) out[nextRel] = `symlink:${fs.readlinkSync(full)}`;
    }
  };
  walk(dir, "");
  return out;
}

function runCli(args, { cwd = repo } = {}) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
}

test("discovery reports newer commits with tracked paths, up-to-date sources, and offline behavior", async (t) => {
  const { runDepsCheck } = await lib("deps.mjs");
  const { computeExitCode, stableStringify } = await lib("sync-common.mjs");
  const src = makeSourceRepo(t, {
    "mods/foo/main.js": "v1\n",
    "mods/foo/mod.json": "{}\n",
    "README.md": "readme v1\n",
    "LICENSE": "MIT v1\n",
  });
  const entry = {
    repo: "example/vendor", commit: src.c1, license: "MIT",
    paths: { "mods/foo": "mods/foo" },
  };
  const root = makePack(t, {
    vendor: [entry],
    files: { "mods/foo/main.js": "v1\n", "mods/foo/mod.json": "{}\n" },
    licenses: { "example-vendor.txt": "MIT v1\n" },
  });
  const repoUrlFor = mapper({ "example/vendor": src.bare });
  const sourceId = "deps.vendor.example-vendor.mods-foo";

  const upToDate = await runDepsCheck({ root, repoUrlFor });
  assert.equal(computeExitCode(upToDate), 0);
  assert.equal(upToDate.items.find((item) => item.id === "deps.provenance").status, "ok");
  const okSource = upToDate.items.find((item) => item.id === sourceId);
  assert.equal(okSource.status, "ok");
  assert.equal(okSource.classification, "up-to-date");

  // An unrelated default-branch commit does not mark tracked paths stale.
  const c2 = src.commit({ "README.md": "readme v2\n" }, "unrelated");
  const unrelated = await runDepsCheck({ root, repoUrlFor });
  const unrelatedItem = unrelated.items.find((item) => item.id === sourceId);
  assert.equal(unrelatedItem.status, "ok");
  assert.equal(unrelatedItem.classification, "up-to-date");
  assert.ok(unrelatedItem.evidence.some((e) => e.includes(c2) && e.includes("no changes under tracked paths")));

  const c3 = src.commit({
    "mods/foo/main.js": "v2\n",
    "mods/foo/extra.js": "extra\n",
    "LICENSE": "MIT v2\n",
    "README.md": "readme v3\n",
  }, "tracked changes");
  const digestBefore = treeDigest(root);
  const report = await runDepsCheck({ root, repoUrlFor });
  assert.equal(computeExitCode(report), 1);
  assert.deepEqual(treeDigest(root), digestBefore, "check is read-only");
  const item = report.items.find((entryItem) => entryItem.id === sourceId);
  assert.equal(item.status, "pending");
  assert.equal(item.classification, "update-available");
  assert.equal(item.applyable, true);
  const evidence = item.evidence.join("\n");
  assert.ok(evidence.includes(c3));
  assert.ok(evidence.includes("mods/foo/main.js"));
  assert.ok(evidence.includes("mods/foo/extra.js"));
  assert.ok(!evidence.includes("README.md"), "changes outside tracked paths are omitted");
  assert.equal(stableStringify(report), stableStringify(await runDepsCheck({ root, repoUrlFor })));

  const offline = await runDepsCheck({
    root, offline: true, repoUrlFor: () => { throw new Error("offline must not call repoUrlFor"); },
  });
  assert.equal(computeExitCode(offline), 1);
  const offlineItem = offline.items.find((entryItem) => entryItem.id === sourceId);
  assert.equal(offlineItem.status, "unverified");
  assert.equal(offlineItem.classification, "offline");
  assert.ok(offlineItem.evidence.some((e) => e.includes("offline")));
  assert.equal(offline.items.find((entryItem) => entryItem.id === "deps.provenance").status, "ok");

  write(path.join(root, ".herdr-glass/deps-cache.json"), JSON.stringify({
    schema: 1,
    sources: {
      [sourceId]: { candidateCommit: c3, changedFiles: [{ status: "M", path: "mods/foo/main.js" }] },
    },
  }));
  const cached = await runDepsCheck({ root, offline: true });
  const cachedItem = cached.items.find((entryItem) => entryItem.id === sourceId);
  assert.equal(cachedItem.status, "pending");
  assert.ok(cachedItem.evidence.some((e) => e.includes("from local cache")));
});

test("unreachable and offline sources are isolated per source", async (t) => {
  const { runDepsCheck } = await lib("deps.mjs");
  const { computeExitCode } = await lib("sync-common.mjs");
  const good = makeSourceRepo(t, { "mods/foo/main.js": "v1\n", "LICENSE": "MIT\n" });
  const c2 = good.commit({ "mods/foo/main.js": "v2\n" });
  const root = makePack(t, {
    vendor: [
      { repo: "example/good", commit: good.c1, license: "MIT", paths: { "mods/good": "mods/foo" } },
      { repo: "example/missing", commit: good.c1, license: "MIT", paths: { "mods/bad": "mods/foo" } },
    ],
    files: { "mods/good/main.js": "v1\n", "mods/bad/main.js": "v1\n" },
    licenses: { "example-good.txt": "MIT\n", "example-missing.txt": "MIT\n" },
  });
  const report = await runDepsCheck({
    root,
    repoUrlFor: mapper({
      "example/good": good.bare,
      "example/missing": path.join(root, "does-not-exist.git"),
    }),
  });
  assert.equal(computeExitCode(report), 1);
  const byId = new Map(report.items.map((item) => [item.id, item]));
  assert.equal(byId.get("deps.vendor.example-good.mods-good").status, "pending");
  assert.ok(byId.get("deps.vendor.example-good.mods-good").evidence.some((e) => e.includes(c2)));
  const missing = byId.get("deps.vendor.example-missing.mods-bad");
  assert.equal(missing.status, "blocked");
  assert.equal(missing.classification, "unreachable");
  assert.ok(missing.evidence.some((e) => e.toLowerCase().includes("unreachable")));
  assert.equal(byId.get("deps.provenance").status, "ok");
});

test("update applies validated content and legal files atomically, updates pin last, and never commits", async (t) => {
  const { runDepsCheck, runDepsUpdate } = await lib("deps.mjs");
  const { computeExitCode } = await lib("sync-common.mjs");
  const src = makeSourceRepo(t, {
    "mods/foo/main.js": "v1\n",
    "mods/foo/mod.json": "{}\n",
    "LICENSE": "MIT v1\n",
    "NOTICE": "Notice v1\n",
  });
  const entry = {
    repo: "example/vendor", commit: src.c1, license: "MIT",
    paths: { "mods/foo": "mods/foo" },
  };
  const root = makePack(t, {
    vendor: [entry],
    files: { "mods/foo/main.js": "v1\n", "mods/foo/mod.json": "{}\n" },
    licenses: { "example-vendor.txt": "MIT v1\n", "example-vendor.NOTICE.txt": "Notice v1\n" },
  });
  const headBefore = initPackGit(root);
  const c2 = src.commit({
    "mods/foo/main.js": "v2\n",
    "mods/foo/extra.js": "extra\n",
    "LICENSE": "MIT v2\n",
    "NOTICE": "Notice v2\n",
  });
  const repoUrlFor = mapper({ "example/vendor": src.bare });
  const sourceId = "deps.vendor.example-vendor.mods-foo";
  const result = await runDepsUpdate({ root, ids: [sourceId], repoUrlFor });
  assert.deepEqual(result.failed, []);
  assert.equal(result.applied.length, 1);
  assert.equal(result.applied[0].oldCommit, src.c1);
  assert.equal(result.applied[0].newCommit, c2);
  assert.equal(computeExitCode(result.report), 0);
  const item = result.report.items.find((entryItem) => entryItem.id === sourceId);
  assert.equal(item.status, "ok");
  assert.equal(item.classification, "updated");
  assert.equal(fs.readFileSync(path.join(root, "mods/foo/main.js"), "utf8"), "v2\n");
  assert.equal(fs.readFileSync(path.join(root, "mods/foo/extra.js"), "utf8"), "extra\n");
  assert.equal(fs.readFileSync(path.join(root, "LICENSES/example-vendor.txt"), "utf8"), "MIT v2\n");
  assert.equal(fs.readFileSync(path.join(root, "LICENSES/example-vendor.NOTICE.txt"), "utf8"), "Notice v2\n");
  const manifest = readJson(path.join(root, "vendor.json"));
  assert.equal(manifest[0].commit, c2);
  assert.equal(existsDeferral(manifest[0]), false);
  assert.equal(git(root, "rev-parse", "HEAD").trim(), headBefore, "update never commits");
  const recheck = await runDepsCheck({ root, repoUrlFor });
  assert.equal(computeExitCode(recheck), 0);
  assert.equal(recheck.items.find((entryItem) => entryItem.id === sourceId).status, "ok");

  // Dirty tree guard refuses before any work when the pack is a git repo.
  write(path.join(root, "mods/foo/main.js"), "v2 local dirty\n");
  await assert.rejects(
    () => runDepsUpdate({ root, ids: [sourceId], repoUrlFor }),
    /working tree is not clean/,
  );
});

function existsDeferral(entry) {
  return Object.prototype.hasOwnProperty.call(entry, "deferral");
}

test("update refuses locally edited vendored content and suggests a fork", async (t) => {
  const { runDepsUpdate } = await lib("deps.mjs");
  const { computeExitCode } = await lib("sync-common.mjs");
  const src = makeSourceRepo(t, { "mods/foo/main.js": "v1\n", "LICENSE": "MIT v1\n" });
  const root = makePack(t, {
    vendor: [{ repo: "example/vendor", commit: src.c1, license: "MIT", paths: { "mods/foo": "mods/foo" } }],
    files: { "mods/foo/main.js": "local tweak\n" },
    licenses: { "example-vendor.txt": "MIT v1\n" },
  });
  const c2 = src.commit({ "mods/foo/main.js": "v2\n", "LICENSE": "MIT v2\n" });
  const id = "deps.vendor.example-vendor.mods-foo";
  const result = await runDepsUpdate({ root, ids: [id], repoUrlFor: mapper({ "example/vendor": src.bare }) });
  assert.equal(result.applied.length, 0);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].error, /local edits detected/);
  assert.match(result.failed[0].error, /fork/i);
  assert.equal(computeExitCode(result.report), 1);
  assert.equal(result.report.items[0].status, "failed");
  assert.equal(fs.readFileSync(path.join(root, "mods/foo/main.js"), "utf8"), "local tweak\n");
  assert.equal(readJson(path.join(root, "vendor.json"))[0].commit, src.c1);
  assert.notEqual(readJson(path.join(root, "vendor.json"))[0].commit, c2);
  assert.equal(fs.readFileSync(path.join(root, "LICENSES/example-vendor.txt"), "utf8"), "MIT v1\n");
});

test("update refuses symlinked or escaping sources and missing candidate licenses", async (t) => {
  const { runDepsUpdate } = await lib("deps.mjs");
  const src = makeSourceRepo(t, { "mods/foo/main.js": "v1\n", "LICENSE": "MIT v1\n" });
  const entry = { repo: "example/vendor", commit: src.c1, license: "MIT", paths: { "mods/foo": "mods/foo" } };
  const root = makePack(t, {
    vendor: [entry],
    files: { "mods/foo/main.js": "v1\n" },
    licenses: { "example-vendor.txt": "MIT v1\n" },
  });
  const id = "deps.vendor.example-vendor.mods-foo";
  const repoUrlFor = mapper({ "example/vendor": src.bare });
  src.commit({ "mods/foo/link.js": { symlink: "/etc/hosts" } }, "symlink");
  const symlinkResult = await runDepsUpdate({ root, ids: [id], repoUrlFor });
  assert.equal(symlinkResult.failed.length, 1);
  assert.match(symlinkResult.failed[0].error, /symlink refused/);
  assert.equal(fs.readFileSync(path.join(root, "mods/foo/main.js"), "utf8"), "v1\n");
  assert.equal(readJson(path.join(root, "vendor.json"))[0].commit, src.c1);
  assert.equal(fs.readFileSync(path.join(root, "LICENSES/example-vendor.txt"), "utf8"), "MIT v1\n");

  // Missing license in the candidate fails before touching destination or pin.
  const srcNoLicense = makeSourceRepo(t, { "mods/foo/main.js": "v1\n", "LICENSE": "MIT v1\n" });
  const missingLicenseRoot = makePack(t, {
    vendor: [{ repo: "example/vendor2", commit: srcNoLicense.c1, license: "MIT", paths: { "mods/foo": "mods/foo" } }],
    files: { "mods/foo/main.js": "v1\n" },
    licenses: { "example-vendor2.txt": "MIT v1\n" },
  });
  const id2 = "deps.vendor.example-vendor2.mods-foo";
  srcNoLicense.commit({ "mods/foo/main.js": "v2\n", "LICENSE": null }, "drop license");
  const missingResult = await runDepsUpdate({
    root: missingLicenseRoot,
    ids: [id2],
    repoUrlFor: mapper({ "example/vendor2": srcNoLicense.bare }),
  });
  assert.equal(missingResult.failed.length, 1);
  assert.match(missingResult.failed[0].error, /no license file/);
  assert.equal(fs.readFileSync(path.join(missingLicenseRoot, "mods/foo/main.js"), "utf8"), "v1\n");
  assert.equal(readJson(path.join(missingLicenseRoot, "vendor.json"))[0].commit, srcNoLicense.c1);

  // Path escape in the manifest is refused before any network access.
  const escapeRoot = makePack(t, {
    vendor: [{ repo: "example/vendor", commit: src.c1, license: "MIT", paths: { "mods/foo": "../outside" } }],
    files: { "mods/foo/main.js": "keep\n" },
    licenses: { "example-vendor.txt": "MIT v1\n" },
  });
  const escapeResult = await runDepsUpdate({
    root: escapeRoot,
    ids: [id],
    repoUrlFor: () => { throw new Error("must not fetch"); },
  });
  assert.equal(escapeResult.failed.length, 1);
  assert.match(escapeResult.failed[0].error, /escapes checkout/);
  assert.equal(fs.readFileSync(path.join(escapeRoot, "mods/foo/main.js"), "utf8"), "keep\n");
});

test("update failure leaves that source unchanged while another source updates", async (t) => {
  const { runDepsUpdate } = await lib("deps.mjs");
  const { computeExitCode } = await lib("sync-common.mjs");
  const good = makeSourceRepo(t, { "mods/a/main.js": "a1\n", "LICENSE": "MIT a1\n" });
  const badCommit = "f".repeat(40);
  const root = makePack(t, {
    vendor: [
      { repo: "example/good", commit: good.c1, license: "MIT", paths: { "mods/a": "mods/a" } },
      { repo: "example/bad", commit: badCommit, license: "MIT", paths: { "mods/b": "mods/b" } },
    ],
    files: { "mods/a/main.js": "a1\n", "mods/b/main.js": "b local\n" },
    licenses: { "example-good.txt": "MIT a1\n", "example-bad.txt": "MIT b1\n" },
  });
  const a2 = good.commit({ "mods/a/main.js": "a2\n", "LICENSE": "MIT a2\n" });
  const result = await runDepsUpdate({
    root,
    all: true,
    repoUrlFor: mapper({ "example/good": good.bare, "example/bad": good.bare }),
  });
  assert.equal(result.applied.length, 1);
  assert.equal(result.applied[0].newCommit, a2);
  assert.equal(result.failed.length, 1);
  assert.equal(computeExitCode(result.report), 1);
  const manifest = readJson(path.join(root, "vendor.json"));
  assert.equal(manifest.find((entry) => entry.repo === "example/good").commit, a2);
  assert.equal(manifest.find((entry) => entry.repo === "example/bad").commit, badCommit);
  assert.equal(fs.readFileSync(path.join(root, "mods/a/main.js"), "utf8"), "a2\n");
  assert.equal(fs.readFileSync(path.join(root, "mods/b/main.js"), "utf8"), "b local\n");
  assert.equal(fs.readFileSync(path.join(root, "LICENSES/example-bad.txt"), "utf8"), "MIT b1\n");
});

test("helper pins update and deferrals distinguish matching from stale candidates", async (t) => {
  const { runDepsCheck, runDepsUpdate, recordDependencyDeferral } = await lib("deps.mjs");
  const { computeExitCode } = await lib("sync-common.mjs");
  const src = makeSourceRepo(t, {
    "helper/main.go": "package main // v1\n",
    "LICENSE": "MIT helper v1\n",
  });
  const helper = {
    why: "Test helper.", mod: "foo", repo: "example/helper", commit: src.c1,
    package: "helper", binary: "bin/hp", stamp: "bin/.hp.rev", needs: ["git"],
  };
  const c1License = `example-helper-${src.c1.slice(0, 7)}.txt`;
  const root = makePack(t, {
    vendor: [],
    helpers: { "helper-one": helper },
    files: { "mods/foo/main.js": "foo\n" },
    licenses: { [c1License]: "MIT helper v1\n" },
  });
  const id = "deps.helper.helper-one";
  const repoUrlFor = mapper({ "example/helper": src.bare });

  const c2 = src.commit({ "helper/main.go": "package main // v2\n", "LICENSE": "MIT helper v2\n" });
  let report = await runDepsCheck({ root, repoUrlFor });
  assert.equal(report.items.find((item) => item.id === id).status, "pending");
  assert.equal(computeExitCode(report), 1);

  const deferred = recordDependencyDeferral(root, id, {
    commit: c2, rationale: "Wait for next release", reviewer: "reviewer", reviewedAt: "2026-12-17",
  });
  assert.equal(deferred.kind, "helper");
  assert.equal(readJson(path.join(root, "requirements.json")).helpers["helper-one"].deferral.reviewedCommit, c2);
  report = await runDepsCheck({ root, repoUrlFor });
  const deferredItem = report.items.find((item) => item.id === id);
  assert.equal(deferredItem.status, "deferred");
  assert.equal(deferredItem.classification, "deferred");
  assert.ok(deferredItem.evidence.some((e) => e.includes("Wait for next release")));
  assert.equal(computeExitCode(report), 0);

  const c3 = src.commit({ "helper/main.go": "package main // v3\n", "LICENSE": "MIT helper v3\n" });
  report = await runDepsCheck({ root, repoUrlFor });
  const staleItem = report.items.find((item) => item.id === id);
  assert.equal(staleItem.status, "pending");
  assert.ok(staleItem.evidence.some((e) => e.includes("stale deferral")));
  assert.equal(computeExitCode(report), 1);

  const updated = await runDepsUpdate({ root, ids: [id], repoUrlFor });
  assert.deepEqual(updated.failed, []);
  assert.equal(updated.applied.length, 1);
  const requirements = readJson(path.join(root, "requirements.json"));
  assert.equal(requirements.helpers["helper-one"].commit, c3);
  assert.equal("deferral" in requirements.helpers["helper-one"], false);
  const newLicense = `LICENSES/example-helper-${c3.slice(0, 7)}.txt`;
  assert.equal(fs.readFileSync(path.join(root, newLicense), "utf8"), "MIT helper v3\n");
  report = await runDepsCheck({ root, repoUrlFor });
  assert.equal(report.items.find((item) => item.id === id).status, "ok");
  assert.equal(computeExitCode(report), 0);
});

test("vendor deferrals match the reviewed candidate but reopen on a newer candidate", async (t) => {
  const { runDepsCheck, recordDependencyDeferral } = await lib("deps.mjs");
  const { computeExitCode } = await lib("sync-common.mjs");
  const src = makeSourceRepo(t, { "mods/foo/main.js": "v1\n", "LICENSE": "MIT v1\n" });
  const root = makePack(t, {
    vendor: [{ repo: "example/vendor", commit: src.c1, license: "MIT", paths: { "mods/foo": "mods/foo" } }],
    files: { "mods/foo/main.js": "v1\n" },
    licenses: { "example-vendor.txt": "MIT v1\n" },
  });
  const id = "deps.vendor.example-vendor.mods-foo";
  const repoUrlFor = mapper({ "example/vendor": src.bare });
  const c2 = src.commit({ "mods/foo/main.js": "v2\n" });
  recordDependencyDeferral(root, id, { commit: c2, rationale: "Hold v2" });
  let report = await runDepsCheck({ root, repoUrlFor });
  assert.equal(report.items.find((item) => item.id === id).status, "deferred");
  assert.equal(computeExitCode(report), 0);
  assert.equal(readJson(path.join(root, "vendor.json"))[0].deferral.reviewedCommit, c2);

  const c3 = src.commit({ "mods/foo/main.js": "v3\n" });
  report = await runDepsCheck({ root, repoUrlFor });
  const item = report.items.find((entryItem) => entryItem.id === id);
  assert.equal(item.status, "pending");
  assert.ok(item.evidence.some((e) => e.includes("stale deferral")));
  assert.ok(item.evidence.some((e) => e.includes(c2) && e.includes(c3)));
  assert.equal(computeExitCode(report), 1);
});

test("duplicate and conflicting pins fail provenance validation", async (t) => {
  const { runDepsCheck } = await lib("deps.mjs");
  const { computeExitCode } = await lib("sync-common.mjs");
  const c1 = "1".repeat(40);
  const c2 = "2".repeat(40);
  const duplicateRoot = makePack(t, {
    vendor: [
      { repo: "example/vendor", commit: c1, license: "MIT", paths: { "mods/foo": "mods/foo" } },
      { repo: "example/vendor", commit: c2, license: "MIT", paths: { "mods/foo": "mods/foo" } },
    ],
    files: { "mods/foo/main.js": "foo\n" },
    licenses: { "example-vendor.txt": "MIT\n" },
  });
  const duplicate = await runDepsCheck({ root: duplicateRoot, offline: true });
  assert.equal(computeExitCode(duplicate), 1);
  const prov = duplicate.items.find((item) => item.id === "deps.provenance");
  assert.equal(prov.status, "failed");
  assert.ok(prov.evidence.some((e) => /duplicate destination/.test(e)));

  const conflictRoot = makePack(t, {
    vendor: [
      { repo: "example/vendor", commit: c1, license: "MIT", paths: { "mods/foo": "mods/foo" } },
      { repo: "example/vendor", commit: c2, license: "MIT", paths: { "mods/bar": "mods/foo" } },
    ],
    files: { "mods/foo/main.js": "foo\n", "mods/bar/main.js": "bar\n" },
    licenses: { "example-vendor.txt": "MIT\n" },
  });
  const conflict = await runDepsCheck({ root: conflictRoot, offline: true });
  assert.equal(computeExitCode(conflict), 1);
  const conflictProv = conflict.items.find((item) => item.id === "deps.provenance");
  assert.equal(conflictProv.status, "failed");
  assert.ok(conflictProv.evidence.some((e) => /conflicting commits/.test(e)));
});

test("CLI check/update/defer uses local repo maps, deterministic exit codes, and matches docs", async (t) => {
  const src = makeSourceRepo(t, {
    "mods/foo/main.js": "v1\n",
    "LICENSE": "MIT v1\n",
  });
  const root = makePack(t, {
    vendor: [{ repo: "example/vendor", commit: src.c1, license: "MIT", paths: { "mods/foo": "mods/foo" } }],
    files: { "mods/foo/main.js": "v1\n" },
    licenses: { "example-vendor.txt": "MIT v1\n" },
  });
  initPackGit(root);
  const mapFile = path.join(tempDir(t, "deps-map-"), "repo-map.json");
  write(mapFile, JSON.stringify({ "example/vendor": src.bare }));
  const id = "deps.vendor.example-vendor.mods-foo";
  const c2 = src.commit({ "mods/foo/main.js": "v2\n", "LICENSE": "MIT v2\n" });

  const help = runCli(["--help"]);
  assert.equal(help.status, 0);
  for (const needle of ["check", "update", "defer", "--offline", "--repo-map", "Exit codes: 0 clean/up-to-date"]) {
    assert.ok(help.stdout.includes(needle), needle);
  }
  const docs = fs.readFileSync(path.join(repo, "docs/upstream-sync.md"), "utf8");
  for (const needle of [
    "node scripts/deps.mjs check", "node scripts/deps.mjs update", "node scripts/deps.mjs defer",
    "--offline", "--repo-map", "Exit codes:",
  ]) assert.ok(docs.includes(needle), `docs mention ${needle}`);

  const headBefore = git(root, "rev-parse", "HEAD").trim();
  const check = runCli(["check", "--root", root, "--repo-map", mapFile, "--json"]);
  assert.equal(check.status, 1, check.stderr);
  const checkReport = JSON.parse(check.stdout);
  assert.equal(checkReport.items.find((item) => item.id === id).status, "pending");
  assert.equal(checkReport.items.find((item) => item.id === "deps.provenance").status, "ok");

  const update = runCli(["update", id, "--root", root, "--repo-map", mapFile, "--json"]);
  assert.equal(update.status, 0, update.stderr);
  const updateReport = JSON.parse(update.stdout);
  assert.equal(updateReport.metadata.applied.length, 1);
  assert.equal(readJson(path.join(root, "vendor.json"))[0].commit, c2);
  assert.equal(git(root, "rev-parse", "HEAD").trim(), headBefore, "CLI update never commits");

  const c3 = src.commit({ "mods/foo/main.js": "v3\n", "LICENSE": "MIT v3\n" });
  const defer = runCli([
    "defer", id, "--commit", c3, "--rationale", "Wait", "--reviewer", "tester",
    "--root", root, "--json",
  ]);
  assert.equal(defer.status, 0, defer.stderr);
  assert.equal(JSON.parse(defer.stdout).deferral.reviewedCommit, c3);
  const deferredCheck = runCli(["check", "--root", root, "--repo-map", mapFile, "--json"]);
  assert.equal(deferredCheck.status, 0, deferredCheck.stderr);
  assert.equal(JSON.parse(deferredCheck.stdout).items.find((item) => item.id === id).status, "deferred");

  const offlineCheck = runCli(["check", "--root", root, "--offline", "--json"]);
  assert.equal(offlineCheck.status, 1, offlineCheck.stderr);
  assert.equal(JSON.parse(offlineCheck.stdout).items.find((item) => item.id === id).status, "unverified");

  assert.equal(runCli([]).status, 2);
  assert.equal(runCli(["nope"]).status, 2);
  assert.equal(runCli(["check", "--bogus"]).status, 2);
  assert.equal(runCli(["update", "--offline", "--all", "--root", root]).status, 2);
  assert.equal(runCli(["update", "--root", root]).status, 2);
  assert.equal(runCli(["update", "deps.unknown", "--repo-map", mapFile, "--root", root]).status, 2);
  const invalidDefer = runCli([
    "defer", id, "--commit", "bad", "--rationale", "x", "--root", root,
  ]);
  assert.equal(invalidDefer.status, 2);
});
