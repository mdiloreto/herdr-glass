const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const repo = path.resolve(__dirname, "..");
const lib = (name) => import(pathToFileURL(path.join(repo, "scripts", "lib", name)).href);

function tempDir(t, prefix = "glass-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function initRepo(dir) {
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "uploadpack.allowAnySHA1InWant", "true");
  git(dir, "config", "uploadpack.allowReachableSHA1InWant", "true");
}

test("stableStringify sorts keys recursively and renders deterministically", async () => {
  const { sortKeys, stableStringify } = await lib("sync-common.mjs");
  const a = { z: 1, a: { y: 2, b: [3, { d: 4, c: 5 }] } };
  const b = { a: { b: [3, { c: 5, d: 4 }], y: 2 }, z: 1 };
  assert.equal(stableStringify(a), stableStringify(b));
  assert.deepEqual(Object.keys(sortKeys(a)), ["a", "z"]);
  assert.equal(stableStringify(a), `${JSON.stringify({ a: { b: [3, { c: 5, d: 4 }], y: 2 }, z: 1 }, null, 2)}\n`);
});

test("stableId builds deterministic path-style ids", async () => {
  const { stableId } = await lib("sync-common.mjs");
  assert.equal(stableId("layout", "option", "pane_gaps"), "layout.option.pane_gaps");
  assert.equal(stableId("keys", "layout:glass-insights", "alt-1"), "keys.layout:glass-insights.alt-1");
  assert.equal(stableId(" Feature ", "New Thing"), "feature.new-thing");
});

test("items and reports enforce the work-order schema and stable ordering", async () => {
  const { createItem, validateItem, createReport, createWorkOrder, computeExitCode, EXIT } = await lib("sync-common.mjs");
  const item = createItem({
    id: "layout.option.pane_gaps",
    kind: "baseline",
    status: "pending",
    upstreamRef: { repo: "herdrdev/herdr-app", commit: "abc" },
    affectedPackFiles: ["layouts/glass-insights.json"],
    evidence: ["upstream:defaults/layouts/main.json"],
    suggestedAction: "Port option handling",
    acceptance: ["node --test tests/*.test.cjs"],
  });
  assert.deepEqual(Object.keys(item), [
    "id", "kind", "status", "upstreamRef", "affectedPackFiles",
    "evidence", "suggestedAction", "acceptance", "applyable",
  ]);
  assert.equal(validateItem(item), true);
  assert.throws(() => createItem({ id: "x", kind: "baseline", acceptance: [] }), /acceptance/);
  assert.throws(() => createItem({ id: "x", kind: "other", acceptance: ["check"] }), /unknown kind/);

  const report = createReport({
    title: "Baseline",
    command: "upstream.mjs check",
    items: [
      { ...item, id: "z.item" },
      item,
      { ...item, id: "a.item", status: "ok" },
    ],
  });
  assert.deepEqual(report.items.map((entry) => entry.id), ["a.item", "layout.option.pane_gaps", "z.item"]);
  assert.equal(report.summary.pending, 2);
  assert.equal(report.summary.ok, 1);
  const workOrder = createWorkOrder(report);
  assert.equal(workOrder.schema, 1);
  assert.deepEqual(workOrder.items, report.items);
  for (const entry of workOrder.items) {
    assert.ok(entry.id && entry.kind && entry.status);
    assert.ok(entry.affectedPackFiles && entry.evidence && entry.acceptance.length > 0);
  }
  assert.equal(computeExitCode(report), EXIT.PENDING);
  assert.equal(computeExitCode({ items: [{ status: "ok" }, { status: "deferred" }, { status: "waived" }] }), EXIT.OK);
  assert.equal(computeExitCode([]), EXIT.OK);
  assert.throws(() => createReport({ title: "Dup", items: [item, item] }), /duplicate report item id/);
});

test("Markdown report and work-order renderers include all contract fields", async () => {
  const { createItem, createReport, renderReportMarkdown, renderWorkOrderMarkdown } = await lib("sync-common.mjs");
  const report = createReport({
    title: "Demo",
    command: "demo check",
    items: [createItem({
      id: "dep.munza",
      kind: "dependency",
      status: "pending",
      upstreamRef: { repo: "munza/herdr-mods", commit: "abc1234" },
      affectedPackFiles: ["mods/better-alerts/main.js"],
      evidence: ["current pin 1111111"],
      suggestedAction: "Update vendor pin",
      acceptance: ["node --test tests/deps.test.cjs"],
    })],
  });
  const md = renderReportMarkdown(report);
  for (const needle of [
    "# Demo", "Command: `demo check`", "Summary: pending: 1", "## dep.munza — pending (dependency)",
    "mods/better-alerts/main.js", "current pin 1111111", "Update vendor pin", "node --test tests/deps.test.cjs",
  ]) assert.ok(md.includes(needle), needle);
  const wo = renderWorkOrderMarkdown(report);
  assert.ok(wo.includes("# Work order: Demo"));
  assert.ok(wo.includes("## dep.munza"));
});

test("atomic writes replace files and clean temporary files on failure", async (t) => {
  const { writeFileAtomic, writeJsonAtomic, readJson } = await lib("sync-common.mjs");
  const dir = tempDir(t);
  const file = path.join(dir, "nested", "value.json");
  writeJsonAtomic(file, { b: 1, a: 2 });
  assert.deepEqual(readJson(file), { a: 2, b: 1 });
  assert.equal(fs.readFileSync(file, "utf8"), "{\n  \"a\": 2,\n  \"b\": 1\n}\n");
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["value.json"]);
  fs.writeFileSync(path.join(dir, "target"), "ok");
  writeFileAtomic(path.join(dir, "target"), "updated", { mode: 0o644 });
  assert.equal(fs.readFileSync(path.join(dir, "target"), "utf8"), "updated");
  assert.deepEqual(fs.readdirSync(dir).sort(), ["nested", "target"]);

  const blocked = path.join(dir, "as-dir");
  fs.mkdirSync(blocked);
  assert.throws(() => writeFileAtomic(blocked, "x"));
  assert.ok(!fs.readdirSync(dir).some((name) => name.includes(".tmp-")));
});

test("runCommand records success, failures and missing commands", async () => {
  const { runCommand, isMissingCommand, formatCommand } = await lib("sync-common.mjs");
  const ok = runCommand(process.execPath, ["-e", "console.log('hi')"]);
  assert.equal(ok.ok, true);
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.stdout.trim(), "hi");
  assert.equal(ok.error, null);
  const failed = runCommand(process.execPath, ["-e", "process.exit(3)"]);
  assert.equal(failed.ok, false);
  assert.equal(failed.exitCode, 3);
  const missing = runCommand("definitely-not-a-real-command-glass");
  assert.equal(missing.ok, false);
  assert.equal(missing.exitCode, null);
  assert.equal(isMissingCommand(missing), true);
  assert.equal(formatCommand("cmd", ["a b", "c"]), "cmd 'a b' c");
});

test("clean-tree guard reports dirty entries and honors allowed paths", async (t) => {
  const { assertCleanTree, gitStatus } = await lib("sync-common.mjs");
  const dir = tempDir(t);
  initRepo(dir);
  fs.writeFileSync(path.join(dir, "tracked.txt"), "one\n");
  git(dir, "add", "tracked.txt");
  git(dir, "commit", "-q", "-m", "one");
  assert.equal(assertCleanTree(dir), true);
  fs.writeFileSync(path.join(dir, "new.txt"), "x\n");
  assert.equal(gitStatus(dir).length, 1);
  assert.throws(() => assertCleanTree(dir), (err) => err.code === "DIRTY_TREE" && err.message.includes("new.txt"));
  assert.equal(assertCleanTree(dir, { allow: ["new.txt"] }), true);
  assert.throws(() => assertCleanTree(dir, { allow: ["some-dir"] }), (err) => err.code === "DIRTY_TREE");
});

test("git-pin fetch, ref resolution, change listing and cleanup work on local repos", async (t) => {
  const {
    fetchPinnedCheckout, resolveRef, listChanges, diffFiles,
  } = await lib("git-pin.mjs");
  const source = tempDir(t, "glass-src-");
  initRepo(source);
  fs.mkdirSync(path.join(source, "pkg"));
  fs.writeFileSync(path.join(source, "pkg", "a.txt"), "one\n");
  fs.writeFileSync(path.join(source, "b.txt"), "b1\n");
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "first");
  const c1 = git(source, "rev-parse", "HEAD").trim();
  git(source, "tag", "-a", "v1", "-m", "v1", c1);
  fs.writeFileSync(path.join(source, "pkg", "a.txt"), "two\n");
  fs.writeFileSync(path.join(source, "b.txt"), "b2\n");
  git(source, "commit", "-q", "-am", "second");
  const c2 = git(source, "rev-parse", "HEAD").trim();

  assert.equal(resolveRef({ repo: "local/source", ref: "v1", repoUrl: source, cwd: source }), c1);
  const branch = git(source, "rev-parse", "--abbrev-ref", "HEAD").trim();
  assert.equal(resolveRef({ repo: "local/source", ref: branch, repoUrl: source, cwd: source }), c2);

  const changes = listChanges({ checkout: source, from: c1, to: c2, paths: ["pkg"] });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].commit, c2);
  assert.equal(changes[0].subject, "second");
  assert.deepEqual(changes[0].files, [{ status: "M", path: "pkg/a.txt" }]);
  assert.deepEqual(diffFiles({ checkout: source, from: c1, to: c2 }), [
    { status: "M", path: "b.txt" },
    { status: "M", path: "pkg/a.txt" },
  ]);

  const fetched = fetchPinnedCheckout({ repo: "local/source", commit: c1, repoUrl: source, prefix: "glass-pin-" });
  try {
    assert.equal(fs.readFileSync(path.join(fetched.checkout, "pkg", "a.txt"), "utf8"), "one\n");
    assert.ok(fs.existsSync(fetched.dir));
  } finally {
    fetched.cleanup();
  }
  assert.ok(!fs.existsSync(fetched.dir));

  const missingPrefix = `glass-missing-${process.pid}-`;
  assert.throws(
    () => fetchPinnedCheckout({ repo: "local/source", commit: "0".repeat(40), repoUrl: source, prefix: missingPrefix }),
  );
  assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(missingPrefix)), []);
});

test("vendor-core validates entries, refuses unsafe sources and plans/copies atomically", async (t) => {
  const {
    validateVendorEntry, safeSource, planVendorEntries, applyVendorPlan,
  } = await lib("vendor-core.mjs");
  assert.throws(() => validateVendorEntry({ repo: "bad", commit: "a".repeat(40), paths: { "mods/x": "x" } }), /bad repo/);
  assert.throws(() => validateVendorEntry({ repo: "a/b", commit: "XYZ", paths: { "mods/x": "x" } }), /bad commit/);
  assert.throws(() => validateVendorEntry({ repo: "a/b", commit: "a".repeat(40), paths: { "other/x": "x" } }), /bad destination/);
  const seen = new Set();
  validateVendorEntry({ repo: "a/b", commit: "a".repeat(40), paths: { "mods/x": "x" } }, { seen });
  assert.throws(() => validateVendorEntry({ repo: "a/b", commit: "a".repeat(40), paths: { "mods/x": "y" } }, { seen }), /duplicate destination/);

  const checkout = tempDir(t, "glass-checkout-");
  fs.mkdirSync(path.join(checkout, "pkg"));
  fs.writeFileSync(path.join(checkout, "pkg", "ok.js"), "export {};\n");
  fs.mkdirSync(path.join(checkout, ".git"));
  fs.writeFileSync(path.join(checkout, ".git", "config"), "x\n");
  fs.symlinkSync("/etc/hosts", path.join(checkout, "pkg", "link.js"));
  assert.ok(safeSource(checkout, "pkg/ok.js").endsWith("pkg/ok.js"));
  assert.throws(() => safeSource(checkout, "../outside"), /source escapes checkout/);
  assert.throws(() => safeSource(checkout, ".git/config"), /outside \.git/);
  assert.throws(() => safeSource(checkout, "pkg/link.js"), /symlink refused/);

  const source = tempDir(t, "glass-vendor-src-");
  initRepo(source);
  fs.mkdirSync(path.join(source, "mods", "foo"), { recursive: true });
  fs.writeFileSync(path.join(source, "mods", "foo", "main.js"), "foo\n");
  fs.writeFileSync(path.join(source, "LICENSE"), "MIT\n");
  fs.writeFileSync(path.join(source, "NOTICE"), "Notice\n");
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "vendor fixture");
  const commit = git(source, "rev-parse", "HEAD").trim();

  const pack = tempDir(t, "glass-vendor-pack-");
  for (const dir of ["mods", "layouts", "LICENSES"]) fs.mkdirSync(path.join(pack, dir));
  const entry = { repo: "local/foo", commit, license: "MIT", paths: { "mods/foo": "mods/foo" } };
  const planned = await planVendorEntries([entry], pack, { repoUrlFor: () => source });
  try {
    assert.equal(fs.existsSync(path.join(pack, "mods", "foo", "main.js")), false);
    applyVendorPlan(planned.plan, pack, { log: () => {} });
  } finally {
    planned.cleanup();
  }
  assert.equal(fs.readFileSync(path.join(pack, "mods", "foo", "main.js"), "utf8"), "foo\n");
  assert.equal(fs.readFileSync(path.join(pack, "LICENSES", "local-foo.txt"), "utf8"), "MIT\n");
  assert.equal(fs.readFileSync(path.join(pack, "LICENSES", "local-foo.NOTICE.txt"), "utf8"), "Notice\n");

  // A failed phase 1 leaves the pack untouched and cleans up its checkout.
  const badSource = tempDir(t, "glass-vendor-bad-");
  initRepo(badSource);
  fs.mkdirSync(path.join(badSource, "mods", "bar"), { recursive: true });
  fs.writeFileSync(path.join(badSource, "mods", "bar", "main.js"), "bar\n");
  git(badSource, "add", ".");
  git(badSource, "commit", "-q", "-m", "no license");
  const badCommit = git(badSource, "rev-parse", "HEAD").trim();
  const before = fs.readFileSync(path.join(pack, "mods", "foo", "main.js"), "utf8");
  await assert.rejects(
    () => planVendorEntries([{ repo: "local/bar", commit: badCommit, license: "MIT", paths: { "mods/bar": "mods/bar" } }], pack, { repoUrlFor: () => badSource }),
    /no license file/,
  );
  assert.equal(fs.readFileSync(path.join(pack, "mods", "foo", "main.js"), "utf8"), before);
  assert.equal(fs.existsSync(path.join(pack, "mods", "bar")), false);
});
