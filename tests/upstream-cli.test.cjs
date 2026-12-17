const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync, execFileSync } = require("node:child_process");

const repo = path.resolve(__dirname, "..");
const cli = path.join(repo, "scripts", "upstream.mjs");
const SHA1 = "1".repeat(40);

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function minimalLayout(extra = {}) {
  const layout = {
    id: "root",
    type: "row",
    background: "chrome",
    titlebar: "none",
    children: [{
      id: "main",
      type: "block",
      content: { tab: "active", pane: { gap: 1 } },
    }],
  };
  return { ...layout, ...extra };
}

function tempDir(t, prefix = "glass-cli-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(args, { cwd = repo } = {}) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
}

function writeApp(app, {
  layout, keys = { global: {}, terminal: {} }, macos = { global: {}, terminal: {} },
  mods = {}, changelog = "", agents = "", dts = "",
}) {
  write(path.join(app, "defaults/layouts/main.json"), JSON.stringify(layout));
  write(path.join(app, "defaults/keys.json"), JSON.stringify(keys));
  write(path.join(app, "defaults/keys.macos.json"), JSON.stringify(macos));
  for (const [mod, files] of Object.entries(mods)) {
    for (const [name, content] of Object.entries(files)) {
      write(path.join(app, "defaults/mods", mod, name), content);
    }
  }
  if (changelog) write(path.join(app, "CHANGELOG.md"), changelog);
  if (agents) write(path.join(app, "defaults/AGENTS.md"), agents);
  if (dts) write(path.join(app, "defaults/herdr.d.ts"), dts);
}

function makeFixture(t, {
  appLayout = minimalLayout(),
  packLayout,
  keys = { global: {}, terminal: {} },
  macos = { global: {}, terminal: {} },
  mods = {},
  changelog = "",
  agents = "",
  dts = "",
  fragment = { $comment: "keep", global: { keep: "keep.action" } },
  map = { schema: 1, shipped: {} },
  dispositions = { schema: 1, items: {} },
  tag = "v9.9.9",
  commit = SHA1,
} = {}) {
  const root = tempDir(t, "glass-cli-pack-");
  const app = tempDir(t, "glass-cli-app-");
  writeApp(app, { layout: appLayout, keys, macos, mods, changelog, agents, dts });
  write(path.join(root, "sync/herdr-app.json"), JSON.stringify({
    schema: 1,
    herdrApp: { repo: "herdrdev/herdr-app", tag, commit },
    shippedLayouts: ["main"],
    shippedMods: ["defaults/mods/*"],
  }));
  write(path.join(root, "sync/dispositions.json"), JSON.stringify(dispositions));
  write(path.join(root, "sync/shipped-mod-map.json"), JSON.stringify(map));
  write(path.join(root, "layouts/glass-insights.json"), JSON.stringify(packLayout ?? appLayout));
  write(path.join(root, "keys.fragment.json"), JSON.stringify(fragment));
  return { root, app };
}

function snapshot(root, app) {
  const res = runCli(["snapshot", "--root", root, "--app-dir", app, "--json"]);
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

function initGit(root) {
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "fixture"], { cwd: root });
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

test("CLI help and usage errors use deterministic exit codes", () => {
  const help = runCli(["--help"]);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes("Usage: node scripts/upstream.mjs"));
  assert.ok(help.stdout.includes("Exit codes: 0 clean/complete, 1 pending items/gaps/failures, 2 usage or runtime error."));
  const cmdHelp = runCli(["check", "--help"]);
  assert.equal(cmdHelp.status, 0);
  assert.ok(cmdHelp.stdout.includes("check"));
  const none = runCli([]);
  assert.equal(none.status, 2);
  assert.ok(none.stderr.includes("Usage:"));
  const unknownCmd = runCli(["frobnicate"]);
  assert.equal(unknownCmd.status, 2);
  const unknownOpt = runCli(["check", "--bogus"]);
  assert.equal(unknownOpt.status, 2);
  assert.ok(unknownOpt.stderr.includes("Unknown option"));
  const missingValue = runCli(["check", "--root"]);
  assert.equal(missingValue.status, 2);
});

test("snapshot is deterministic, check is offline/read-only, and plan emits the work order", (t) => {
  const { root, app } = makeFixture(t, {
    packLayout: {
      ...minimalLayout(),
      cloned_from: { name: "glass", version: "0.1.16" },
    },
    keys: { global: { f2: "tab.rename", "alt-1": "space.select:1" }, terminal: {} },
    changelog: [
      "## [0.1.16] - 2026-01-01",
      "### New",
      "- Old historical sidebar feature.",
      "## [0.1.21] - 2026-12-08",
      "### New",
      "- New sidebar option.",
      "",
    ].join("\n"),
    agents: "### Layout options\n\nReference only.\n",
    dts: "export function layoutOptions(): Record<string, boolean | string>;\n",
  });
  const info = snapshot(root, app);
  assert.equal(info.file, "sync/baselines/v9.9.9.json");
  assert.equal(info.schemaVersion, 1);
  const baselineFile = path.join(root, "sync/baselines/v9.9.9.json");
  const first = fs.readFileSync(baselineFile);
  snapshot(root, app);
  assert.deepEqual(fs.readFileSync(baselineFile), first);
  assert.ok(!first.toString().includes(root));
  assert.ok(!first.toString().includes(app));

  const before = treeDigest(root);
  const check = runCli(["check", "--root", root, "--offline", "--json"]);
  assert.equal(check.status, 1, check.stderr);
  assert.deepEqual(treeDigest(root), before, "check is read-only");
  const report = JSON.parse(check.stdout);
  assert.equal(report.schema, 1);
  assert.ok(report.items.length > 0);
  assert.equal(report.metadata.herdrApp.tag, "v9.9.9");
  const byId = new Map(report.items.map((item) => [item.id, item]));
  assert.equal(byId.get("keys.global.f2").status, "missing");
  assert.equal(byId.get("keys.global.f2").classification, "missing");
  assert.equal(byId.get("keys.global.alt-1").applyable, true);
  const feature = report.items.find((item) => item.id.startsWith("feature.changelog.0.1.21."));
  assert.ok(feature);
  assert.equal(feature.status, "pending");
  assert.equal(report.items.some((item) => item.id.startsWith("feature.changelog.0.1.16.")), false);
  assert.equal(report.items.some((item) => item.id.startsWith("feature.agents.") || item.id.startsWith("feature.api.")), false);
  for (const item of report.items) {
    for (const key of [
      "id", "kind", "status", "classification", "upstreamRef", "affectedPackFiles",
      "evidence", "suggestedAction", "acceptance", "applyable",
    ]) assert.ok(key in item, `${item.id} has ${key}`);
    assert.ok(item.acceptance.length > 0);
  }

  const reportOut = path.join(root, "out-check");
  const withOut = runCli(["check", "--root", root, "--offline", "--out", reportOut]);
  assert.equal(withOut.status, 1, withOut.stderr);
  for (const name of ["report.md", "report.json", "work-order.md", "work-order.json"]) {
    assert.ok(fs.existsSync(path.join(reportOut, name)), name);
  }

  const plan = runCli(["plan", "--root", root, "--offline", "--json"]);
  assert.equal(plan.status, 1, plan.stderr);
  const workOrder = JSON.parse(plan.stdout);
  assert.equal(workOrder.schema, 1);
  assert.deepEqual(workOrder.items.map((item) => item.id), report.items.map((item) => item.id));
  for (const item of workOrder.items) {
    assert.ok(item.id && item.kind && item.status && item.classification);
    assert.ok(item.acceptance.length > 0);
    assert.equal(typeof item.suggestedAction, "string");
    if (["missing", "pending"].includes(item.status)) assert.ok(item.suggestedAction);
  }
  const planMd = runCli(["plan", "--root", root, "--offline"]);
  assert.equal(planMd.status, 1);
  assert.ok(planMd.stdout.includes("# Work order:"));
  assert.ok(planMd.stdout.includes("keys.global.f2"));
  const planOut = path.join(root, "out-plan");
  assert.equal(runCli(["plan", "--root", root, "--offline", "--out", planOut]).status, 1);
  assert.ok(fs.existsSync(path.join(planOut, "work-order.json")));
  assert.ok(fs.existsSync(path.join(planOut, "work-order.md")));
});

test("apply adds missing default keys add-only, preserves existing bindings, and leaves git untouched", (t) => {
  const { root, app } = makeFixture(t, {
    keys: { global: { f2: "tab.rename", "shift-f2": "space.rename" }, terminal: {} },
    fragment: {
      $comment: "keep comment",
      global: { keep: "keep.action", "ctrl-space h": "pane.go:left" },
    },
  });
  snapshot(root, app);
  initGit(root);
  const headBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const res = runCli(["apply", "--root", root, "--json"]);
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.deepEqual(report.metadata.appliedKeys.map((entry) => entry.itemId), [
    "keys.global.f2", "keys.global.shift-f2",
  ]);
  assert.deepEqual(report.metadata.refusedSemantic, []);
  const fragment = readJson(path.join(root, "keys.fragment.json"));
  assert.equal(fragment.$comment, "keep comment");
  assert.equal(fragment.global.keep, "keep.action");
  assert.equal(fragment.global["ctrl-space h"], "pane.go:left");
  assert.equal(fragment.global.f2, "tab.rename");
  assert.equal(fragment.global["shift-f2"], "space.rename");
  const headAfter = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  assert.equal(headAfter, headBefore, "apply never commits");
  const recheck = runCli(["check", "--root", root, "--offline", "--json"]);
  assert.equal(recheck.status, 0, recheck.stderr);
  const recheckReport = JSON.parse(recheck.stdout);
  assert.equal(recheckReport.summary.missing, undefined);
  assert.equal(recheckReport.summary.pending, undefined);
});

test("apply refuses semantic edits, preserves layout, and requires a clean tree", (t) => {
  const appLayout = minimalLayout({
    options: {
      pane_gaps: {
        kind: "choice",
        label: "Pane gaps",
        description: "Space between split panes.",
        default: "off",
        choices: [
          { value: "off", label: "Off" },
          { value: "4", label: "4" },
        ],
      },
    },
    preview: "mods/sheet-tabs/preview.svg",
  });
  const { root, app } = makeFixture(t, {
    appLayout,
    packLayout: minimalLayout(),
    keys: { global: { f2: "tab.rename" }, terminal: {} },
  });
  snapshot(root, app);
  initGit(root);
  const layoutBefore = fs.readFileSync(path.join(root, "layouts/glass-insights.json"));
  const res = runCli(["apply", "--root", root, "--json"]);
  assert.equal(res.status, 1, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.ok(report.metadata.refusedSemantic.includes("layout.option.pane_gaps"));
  assert.ok(report.metadata.refusedSemantic.includes("layout.root.preview"));
  assert.deepEqual(report.metadata.appliedKeys.map((entry) => entry.itemId), ["keys.global.f2"]);
  assert.deepEqual(fs.readFileSync(path.join(root, "layouts/glass-insights.json")), layoutBefore);
  assert.equal(readJson(path.join(root, "keys.fragment.json")).global.f2, "tab.rename");

  // Dirty tree guard refuses before writing anything.
  const dirty = makeFixture(t, { keys: { global: { f2: "tab.rename" }, terminal: {} } });
  snapshot(dirty.root, dirty.app);
  initGit(dirty.root);
  write(path.join(dirty.root, "untracked.txt"), "dirty\n");
  const fragmentBefore = fs.readFileSync(path.join(dirty.root, "keys.fragment.json"));
  const blocked = runCli(["apply", "--root", dirty.root, "--json"]);
  assert.equal(blocked.status, 2);
  assert.ok(blocked.stderr.includes("working tree is not clean"));
  assert.deepEqual(fs.readFileSync(path.join(dirty.root, "keys.fragment.json")), fragmentBefore);
});

test("dispose validates input, records deliberate/deferred dispositions, and persists them in check", (t) => {
  const { root, app } = makeFixture(t, {
    keys: { global: { f2: "tab.rename" }, terminal: {} },
    fragment: { $comment: "keep", global: { keep: "keep.action" } },
  });
  snapshot(root, app);
  const evidence = path.join(root, "layouts/glass-insights.json");
  assert.ok(fs.existsSync(evidence));
  const deliberate = runCli([
    "dispose", "keys.global.f2",
    "--status", "deliberately-different",
    "--rationale", "Glass uses ctrl-space prefix instead",
    "--evidence", "layouts/glass-insights.json",
    "--commit", SHA1,
    "--root", root, "--json",
  ]);
  assert.equal(deliberate.status, 0, deliberate.stderr);
  const out = JSON.parse(deliberate.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.disposition.status, "deliberately-different");
  const saved = readJson(path.join(root, "sync/dispositions.json"));
  assert.deepEqual(saved.items["keys.global.f2"], {
    status: "deliberately-different",
    rationale: "Glass uses ctrl-space prefix instead",
    evidence: ["layouts/glass-insights.json"],
    reviewedCommit: SHA1,
  });
  const check = runCli(["check", "--root", root, "--offline", "--json"]);
  assert.equal(check.status, 0, check.stderr);
  const item = JSON.parse(check.stdout).items.find((entry) => entry.id === "keys.global.f2");
  assert.equal(item.classification, "deliberately-different");
  assert.equal(item.status, "ok");

  const deferred = runCli([
    "dispose", "keys.global.f2",
    "--status", "deferred",
    "--rationale", "Revisit after next release",
    "--evidence", "upstream:defaults/keys.json",
    "--commit", SHA1,
    "--root", root, "--json",
  ]);
  assert.equal(deferred.status, 0, deferred.stderr);
  const deferredCheck = runCli(["check", "--root", root, "--offline", "--json"]);
  assert.equal(deferredCheck.status, 0, deferredCheck.stderr);
  const deferredItem = JSON.parse(deferredCheck.stdout).items.find((entry) => entry.id === "keys.global.f2");
  assert.equal(deferredItem.status, "deferred");
  assert.equal(deferredItem.classification, "pending-review");

  const beforeBad = fs.readFileSync(path.join(root, "sync/dispositions.json"));
  const badCommit = runCli([
    "dispose", "keys.global.f2",
    "--status", "deliberately-different", "--rationale", "x",
    "--evidence", "layouts/glass-insights.json", "--commit", "bad", "--root", root,
  ]);
  assert.equal(badCommit.status, 2);
  assert.deepEqual(fs.readFileSync(path.join(root, "sync/dispositions.json")), beforeBad);
  const badEvidence = runCli([
    "dispose", "keys.global.f2",
    "--status", "deliberately-different", "--rationale", "x",
    "--evidence", "no/such/file", "--commit", SHA1, "--root", root,
  ]);
  assert.equal(badEvidence.status, 2);
  assert.ok(badEvidence.stderr.includes("evidence path does not exist"));
  assert.deepEqual(fs.readFileSync(path.join(root, "sync/dispositions.json")), beforeBad);
  const badStatus = runCli([
    "dispose", "keys.global.f2",
    "--status", "adopted", "--rationale", "x",
    "--evidence", "layouts/glass-insights.json", "--commit", SHA1, "--root", root,
  ]);
  assert.equal(badStatus.status, 2);
  assert.deepEqual(fs.readFileSync(path.join(root, "sync/dispositions.json")), beforeBad);
});

test("candidate check works against a local git app checkout and shows upstream diff", (t) => {
  const { root, app } = makeFixture(t, {
    keys: { global: { f2: "tab.rename" }, terminal: {} },
    mods: { "sheet-tabs": { "main.js": "old tabs\n" } },
    map: {
      schema: 1,
      shipped: {
        "sheet-tabs": { status: "replaced", replacedBy: ["better-tabs"], notes: "Glass uses better-tabs." },
      },
    },
  });
  snapshot(root, app);
  const candidateLayout = minimalLayout({
    preview: "mods/sheet-tabs/preview.svg",
    options: {
      pane_gaps: {
        kind: "choice", label: "Pane gaps", default: "off",
        choices: [{ value: "off", label: "Off" }, { value: "4", label: "4" }],
      },
    },
  });
  write(path.join(app, "defaults/layouts/main.json"), JSON.stringify(candidateLayout));
  write(path.join(app, "defaults/mods/sheet-tabs/main.js"), "candidate tabs\n");
  initGit(app);
  execFileSync("git", ["tag", "-a", "v9.9.10", "-m", "candidate"], { cwd: app });
  const res = runCli(["check", "--root", root, "--candidate", "v9.9.10", "--app-dir", app, "--json"]);
  assert.equal(res.status, 1, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.metadata.herdrApp.tag, "v9.9.10");
  assert.equal(report.metadata.previous.tag, "v9.9.9");
  const byId = new Map(report.items.map((item) => [item.id, item]));
  assert.equal(byId.get("layout.option.pane_gaps").status, "missing");
  assert.equal(byId.get("layout.root.preview").status, "missing");
  const modChange = byId.get("mods.sheet-tabs.main.js");
  assert.ok(modChange);
  assert.equal(modChange.status, "pending");
});

test("missing pinned baseline and offline uncached candidate fail with exit 2 and clear messages", (t) => {
  const { root, app } = makeFixture(t, {
    keys: { global: { f2: "tab.rename" }, terminal: {} },
  });
  const missing = runCli(["check", "--root", root, "--offline", "--json"]);
  assert.equal(missing.status, 2);
  assert.ok(missing.stderr.includes("pinned baseline"));
  assert.ok(missing.stderr.includes("sync"));
  assert.ok(missing.stderr.includes("snapshot"));
  assert.equal(missing.stdout, "");

  snapshot(root, app);
  const candidate = runCli(["check", "--root", root, "--offline", "--candidate", "v1.2.3", "--json"]);
  assert.equal(candidate.status, 2);
  assert.ok(candidate.stderr.includes("not cached"));
  assert.ok(candidate.stderr.includes("--offline"));
});
