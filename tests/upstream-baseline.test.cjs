const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const repo = path.resolve(__dirname, "..");
const lib = (name) => import(pathToFileURL(path.join(repo, "scripts", "lib", name)).href);
const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function tempDir(t, prefix = "glass-baseline-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function writeApp(dir, {
  layout, keys = { global: {}, terminal: {} }, macos = { global: {}, terminal: {} },
  mods = {}, changelog = "", agents = "", dts = "",
} = {}) {
  write(path.join(dir, "defaults/layouts/main.json"), JSON.stringify(layout));
  write(path.join(dir, "defaults/keys.json"), JSON.stringify(keys));
  write(path.join(dir, "defaults/keys.macos.json"), JSON.stringify(macos));
  for (const [mod, files] of Object.entries(mods)) {
    for (const [name, content] of Object.entries(files)) {
      write(path.join(dir, "defaults/mods", mod, name), content);
    }
  }
  if (changelog) write(path.join(dir, "CHANGELOG.md"), changelog);
  if (agents) write(path.join(dir, "defaults/AGENTS.md"), agents);
  if (dts) write(path.join(dir, "defaults/herdr.d.ts"), dts);
}

function fullLayout(extra = {}) {
  return {
    id: "root",
    type: "row",
    background: "chrome",
    titlebar: "none",
    traffic_lights: [12, 16],
    terminal_padding: [6, 18],
    preview: "mods/sheet-tabs/preview.svg",
    options: {
      pane_gaps: {
        kind: "choice",
        label: "Pane gaps",
        description: "Space between split panes.",
        default: "off",
        choices: [
          { value: "off", label: "Off" },
          { value: "4", label: "4" },
          { value: "8", label: "8" },
        ],
        set: {
          4: { sheet: { gap: 4 }, main: { content: { pane: { gap: 4 } } }, panel: { padding: 0 } },
          8: { sheet: { gap: 8 }, main: { content: { pane: { gap: 8 } } }, panel: { padding: 0 } },
        },
      },
      compact: { kind: "switch", label: "Compact", default: false },
    },
    children: [{
      id: "sheet",
      type: "row",
      background: "background",
      corners: { radii: [11, 11, 11, 11], outside: "chrome" },
      divider: { width: 1, color: "border" },
      children: [{
        id: "main",
        type: "block",
        background: "border",
        content: {
          tab: "active",
          pane: {
            gap: 1,
            background: "background",
            focus_lone: false,
            veil: 0.15,
            lone: true,
            header: {
              content: { mod: "sheet-pane" },
              program_background: true,
              height: 32,
            },
          },
        },
      }],
    }],
    ...extra,
  };
}

test("normalized baseline is deterministic and captures layout, options, preview, keys, mods and features", async (t) => {
  const { analyzeHerdrApp, createFsSource, createGitSource } = await lib("upstream-baseline.mjs");
  const { stableStringify, validateItem } = await lib("sync-common.mjs");
  const app = tempDir(t);
  writeApp(app, {
    layout: fullLayout(),
    keys: {
      global: { f2: "tab.rename", "alt-1": "space.select:1" },
      terminal: { "ctrl-c": "send:\u0003" },
      "layout:main": { "alt-left": "panefoo" },
      "mod:foo": { open: "mod.action" },
    },
    macos: { global: { "cmd-a": "tab.select:1" }, terminal: {} },
    mods: {
      "sheet-tabs": { "main.js": "export const tabs = 1;\n", "mod.json": "{ \"place\": \"none\" }\n" },
      help: { "main.js": "export const help = 1;\n" },
    },
    changelog: [
      "# Herdr changelog", "",
      "## [0.1.21] - 2026-12-08", "",
      "### New",
      "- **Overflowing tabs show hidden-tab counts.** Click the count on either side.",
      "- Choose how Herdr updates in Settings › Updates.",
      "### Fixed",
      "- A fixed bug.",
      "",
    ].join("\n"),
    agents: [
      "# Herdr app", "",
      "## Layouts: `layouts/<name>.json`", "",
      "### Layout options", "",
      "Use layoutOptions().", "",
      "### Pane frames", "",
      "Veil and program background.", "",
      "## Unrelated section", "",
    ].join("\n"),
    dts: [
      "export function layoutOptions(): Record<string, boolean | string>;",
      "export function panes(): PaneInfo[];",
      "export function exec(): Promise<unknown>;",
      "",
    ].join("\n"),
  });

  const meta = { repo: "herdrdev/herdr-app", tag: "v9.9.9", commit: SHA1 };
  const first = analyzeHerdrApp(createFsSource(app), meta);
  const second = analyzeHerdrApp(createFsSource(app), meta);
  const text = stableStringify(first);
  assert.equal(text, stableStringify(second));
  assert.ok(!text.includes(app), "no absolute host paths");
  assert.ok(!text.includes("generatedAt"));
  assert.equal(first.schemaVersion, 1);
  assert.deepEqual(first.herdrApp, { tag: "v9.9.9", commit: SHA1 });

  assert.equal(first.layout.root.background, "chrome");
  assert.equal(first.layout.root.titlebar, "none");
  assert.equal(first.layout.preview, "mods/sheet-tabs/preview.svg");
  assert.equal("children" in first.layout.root, false);
  assert.equal("options" in first.layout.root, false);
  const gaps = first.layout.options.pane_gaps;
  assert.equal(gaps.kind, "choice");
  assert.equal(gaps.label, "Pane gaps");
  assert.equal(gaps.description, "Space between split panes.");
  assert.equal(gaps.default, "off");
  assert.deepEqual(gaps.choices.map((c) => c.value), ["off", "4", "8"]);
  assert.deepEqual(gaps.setTargets, ["main", "panel", "sheet"]);
  assert.deepEqual(gaps.setValues, ["4", "8"]);
  assert.equal(first.layout.options.compact.kind, "switch");

  assert.equal(first.keys.default.global.f2, "tab.rename");
  assert.equal(first.keys.default.terminal["ctrl-c"], "send:\u0003");
  assert.equal(first.keys.default["layout:main"]["alt-left"], "panefoo");
  assert.equal(first.keys.default["mod:foo"].open, "mod.action");
  assert.equal(first.keys.macos.global["cmd-a"], "tab.select:1");

  assert.deepEqual(first.mods.map((m) => m.id), ["help", "sheet-tabs"]);
  const tabsMod = first.mods.find((m) => m.id === "sheet-tabs");
  const mainFile = tabsMod.files.find((f) => f.path === "main.js");
  assert.equal(mainFile.sha256, crypto.createHash("sha256").update("export const tabs = 1;\n").digest("hex"));
  assert.deepEqual(tabsMod.files.map((f) => f.path), ["main.js", "mod.json"]);

  assert.ok(first.layout.schema.nodeFields.block.includes("content"));
  for (const key of ["corners", "divider", "veil", "focus_lone", "program_background", "pane_header", "pane_gap", "pane_frame"]) {
    assert.ok(first.layout.schema.features[key], `schema feature ${key}`);
  }
  const featureIds = first.features.map((f) => f.id);
  assert.ok(featureIds.some((id) => id.startsWith("feature.changelog.0.1.21.overflowing-tabs")));
  assert.ok(featureIds.some((id) => id.startsWith("feature.changelog.0.1.21.choose-how-herdr-updates")));
  assert.ok(featureIds.includes("feature.agents.layout-options"));
  assert.ok(featureIds.includes("feature.agents.pane-frames"));
  assert.ok(featureIds.includes("feature.api.layoutOptions"));
  assert.ok(featureIds.includes("feature.api.panes"));
  assert.ok(!featureIds.includes("feature.api.exec"));
  const hidden = first.features.find((f) => f.id.startsWith("feature.changelog.0.1.21.overflowing"));
  assert.equal(hidden.ref, "CHANGELOG.md#0.1.21");
  assert.ok(hidden.summary.includes("hidden-tab counts"));
  assert.ok(!hidden.summary.includes("**"));

  // Reading through a git commit produces the same normalized baseline.
  const gitDir = tempDir(t, "glass-baseline-git-");
  fs.cpSync(app, gitDir, { recursive: true });
  git(gitDir, "init", "-q");
  git(gitDir, "config", "user.email", "test@example.com");
  git(gitDir, "config", "user.name", "Test");
  git(gitDir, "add", ".");
  git(gitDir, "commit", "-q", "-m", "fixture");
  const commit = git(gitDir, "rev-parse", "HEAD").trim();
  const fromGit = analyzeHerdrApp(createGitSource(gitDir, commit), meta);
  assert.equal(stableStringify(fromGit), text);

  // Work-order schema accepts every normalized item shape used by the baseline layer.
  const { createItem } = await lib("sync-common.mjs");
  const item = createItem({
    id: "layout.option.pane_gaps",
    kind: "baseline",
    status: "missing",
    classification: "missing",
    upstreamRef: { repo: meta.repo, tag: meta.tag, commit: meta.commit, path: "defaults/layouts/main.json" },
    affectedPackFiles: ["layouts/glass-insights.json"],
    evidence: ["shipped option"],
    suggestedAction: "Port option",
    acceptance: ["check reports adopted"],
  });
  assert.equal(validateItem(item), true);
});

function packFixture(root, { layout, fragment = { $comment: "keep", global: { keep: "keep.action" } } }) {
  write(path.join(root, "layouts/glass-insights.json"), JSON.stringify(layout));
  write(path.join(root, "keys.fragment.json"), JSON.stringify(fragment));
  fs.mkdirSync(path.join(root, "mods/better-tabs"), { recursive: true });
  fs.mkdirSync(path.join(root, "mods/better-files"), { recursive: true });
  write(path.join(root, "mods/better-tabs/main.js"), "// ours\n");
  write(path.join(root, "mods/better-files/main.js"), "// ours\n");
}

function minimalPackLayout() {
  return {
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
}

test("pack comparison classifies layout, keys, mods and dispositions by stable ID", async (t) => {
  const { analyzeHerdrApp, createFsSource, buildReport } = await lib("upstream-baseline.mjs");
  const { validateItem, computeExitCode } = await lib("sync-common.mjs");
  const app = tempDir(t);
  writeApp(app, {
    layout: fullLayout(),
    keys: { global: { f2: "tab.rename", "alt-1": "space.select:1" }, terminal: {} },
    macos: { global: {}, terminal: {} },
    mods: {
      "sheet-tabs": { "main.js": "t" },
      files: { "main.js": "f" },
      help: { "main.js": "h" },
    },
    changelog: [
      "## [0.1.16] - 2026-01-01",
      "### New",
      "- Old historical feature.",
      "## [0.1.21] - 2026-12-08",
      "### New",
      "- Hidden tab counts in overflowing tabs.",
      "",
    ].join("\n"),
    agents: "### Layout options\n\nReference only.\n",
    dts: "export function layoutOptions(): Record<string, boolean | string>;\n",
  });
  const baseline = analyzeHerdrApp(createFsSource(app), { repo: "herdrdev/herdr-app", tag: "v9.9.9", commit: SHA1 });
  assert.ok(baseline.features.some((feature) => feature.id === "feature.changelog.0.1.16.old-historical-feature"));
  assert.ok(baseline.features.some((feature) => feature.id === "feature.agents.layout-options"));
  assert.ok(baseline.features.some((feature) => feature.id === "feature.api.layoutOptions"));
  const root = tempDir(t, "glass-pack-");
  packFixture(root, {
    layout: {
      ...minimalPackLayout(),
      cloned_from: { name: "glass", version: "0.1.16" },
    },
  });
  const map = {
    "sheet-tabs": { status: "replaced", replacedBy: ["better-tabs"], notes: "Glass uses better-tabs." },
    files: { status: "replaced", replacedBy: ["better-files"], notes: "Glass uses better-files." },
    help: { status: "used-as-is", notes: "Used directly." },
  };
  const report = buildReport({
    root, baseline, dispositions: {}, shippedModMap: map, repo: "herdrdev/herdr-app",
  });
  const ids = report.items.map((item) => item.id);
  assert.deepEqual(ids, [...ids].sort());
  assert.equal(new Set(ids).size, ids.length);
  for (const item of report.items) {
    assert.equal(validateItem(item), true);
    assert.ok(["adopted", "deliberately-different", "missing", "pending-review"].includes(item.classification));
  }
  const byId = new Map(report.items.map((item) => [item.id, item]));
  assert.equal(byId.get("layout.option.pane_gaps").status, "missing");
  assert.equal(byId.get("layout.option.compact").classification, "missing");
  assert.equal(byId.get("layout.root.preview").status, "missing");
  for (const id of ["layout.node.corners", "layout.node.veil", "layout.node.focus_lone", "layout.node.program_background"]) {
    assert.equal(byId.get(id).status, "missing", id);
  }
  assert.equal(byId.get("layout.node.pane_gap").status, "ok");
  assert.equal(byId.get("layout.node.pane_gap").classification, "adopted");
  assert.equal(byId.get("keys.global.f2").status, "missing");
  assert.equal(byId.get("keys.global.f2").applyable, true);
  assert.equal(byId.get("keys.global.alt-1").status, "missing");
  const tabs = byId.get("mods.sheet-tabs");
  assert.equal(tabs.status, "ok");
  assert.equal(tabs.classification, "deliberately-different");
  assert.deepEqual(tabs.affectedPackFiles, ["mods/better-tabs"]);
  const files = byId.get("mods.files");
  assert.deepEqual(files.affectedPackFiles, ["mods/better-files"]);
  assert.equal(byId.get("mods.help").classification, "adopted");
  const featureItem = report.items.find((item) => item.id.startsWith("feature.changelog.0.1.21"));
  assert.ok(featureItem);
  assert.equal(featureItem.status, "pending");
  assert.equal(byId.has("feature.changelog.0.1.16.old-historical-feature"), false, "historical CHANGELOG feature is not a blocking item");
  assert.equal(ids.some((id) => id.startsWith("feature.agents.") || id.startsWith("feature.api.")), false, "AGENTS/API refs are evidence only");
  assert.equal(computeExitCode(report), 1);

  // Dispositions persist: deliberately-different clears, deferred clears only at the reviewed commit,
  // and adopted is not honored for an unmatched item.
  const dispositions = {
    "layout.option.pane_gaps": {
      status: "deliberately-different",
      rationale: "Glass uses its own gap prop.",
      evidence: ["layouts/glass-insights.json"],
      reviewedCommit: SHA1,
    },
    "keys.global.f2": {
      status: "deferred",
      rationale: "Wait for next release.",
      evidence: ["layouts/glass-insights.json"],
      reviewedCommit: SHA1,
    },
    "layout.option.compact": {
      status: "deferred",
      rationale: "Stale deferral.",
      evidence: ["layouts/glass-insights.json"],
      reviewedCommit: SHA2,
    },
    "layout.root.preview": {
      status: "adopted",
      rationale: "Claimed without match.",
      evidence: ["layouts/glass-insights.json"],
      reviewedCommit: SHA1,
    },
    "layout.node.pane_gap": {
      status: "adopted",
      rationale: "Matches shipped feature.",
      evidence: ["layouts/glass-insights.json"],
      reviewedCommit: SHA1,
    },
    [featureItem.id]: {
      status: "adopted",
      rationale: "Verified in tests.",
      evidence: ["tests/upstream-baseline.test.cjs"],
      reviewedCommit: SHA1,
    },
  };
  const disposed = buildReport({
    root, baseline, dispositions, shippedModMap: map, repo: "herdrdev/herdr-app",
  });
  const dById = new Map(disposed.items.map((item) => [item.id, item]));
  assert.equal(dById.get("layout.option.pane_gaps").classification, "deliberately-different");
  assert.equal(dById.get("layout.option.pane_gaps").status, "ok");
  assert.equal(dById.get("keys.global.f2").status, "deferred");
  assert.equal(dById.get("keys.global.f2").classification, "pending-review");
  assert.equal(dById.get("layout.option.compact").status, "missing");
  assert.equal(dById.get("layout.root.preview").status, "missing");
  assert.ok(dById.get("layout.root.preview").evidence.some((e) => e.includes("requires actual match")));
  assert.equal(dById.get("layout.node.pane_gap").classification, "adopted");
  assert.equal(dById.get(featureItem.id).classification, "adopted");
  assert.equal(dById.get(featureItem.id).status, "ok");
});

test("candidate diff surfaces replaced shipped mod changes and new upstream items with stable IDs", async (t) => {
  const { analyzeHerdrApp, createFsSource, buildReport } = await lib("upstream-baseline.mjs");
  const { stableStringify } = await lib("sync-common.mjs");
  const oldApp = tempDir(t, "glass-old-");
  writeApp(oldApp, {
    layout: minimalLayoutForDiff(),
    keys: { global: { f2: "tab.rename" }, terminal: {} },
    macos: { global: {}, terminal: {} },
    mods: {
      "sheet-tabs": { "main.js": "old tabs\n" },
      help: { "main.js": "same help\n" },
    },
    changelog: "## [0.1.21]\n### New\n- Old feature.\n",
    dts: "export function layoutOptions(): Record<string, boolean | string>;\n",
  });
  const newApp = tempDir(t, "glass-new-");
  writeApp(newApp, {
    layout: {
      ...minimalLayoutForDiff(),
      options: {
        compact: { kind: "switch", label: "Compact", default: false },
      },
    },
    keys: { global: { f2: "tab.rename", f3: "tab.new" }, terminal: {} },
    macos: { global: { "cmd-x": "pane.close" }, terminal: {} },
    mods: {
      "sheet-tabs": { "main.js": "new tabs\n", "extra.js": "extra\n" },
      help: { "main.js": "help v2\n" },
    },
    changelog: "## [9.9.10]\n### New\n- Brand new toolbar option.\n",
    dts: [
      "export function layoutOptions(): Record<string, boolean | string>;",
      "export function notify(): void;",
      "",
    ].join("\n"),
  });
  const meta1 = { repo: "herdrdev/herdr-app", tag: "v9.9.9", commit: SHA1 };
  const meta2 = { repo: "herdrdev/herdr-app", tag: "v9.9.10", commit: SHA2 };
  const oldBaseline = analyzeHerdrApp(createFsSource(oldApp), meta1);
  const newBaseline = analyzeHerdrApp(createFsSource(newApp), meta2);
  const root = tempDir(t, "glass-pack-");
  packFixture(root, { layout: minimalLayoutForDiff() });
  const map = {
    "sheet-tabs": { status: "replaced", replacedBy: ["better-tabs"], notes: "Glass uses better-tabs." },
    help: { status: "used-as-is", notes: "Used directly." },
  };
  const report = buildReport({
    root, baseline: newBaseline, oldBaseline, dispositions: {}, shippedModMap: map,
    repo: "herdrdev/herdr-app",
  });
  const again = buildReport({
    root, baseline: newBaseline, oldBaseline, dispositions: {}, shippedModMap: map,
    repo: "herdrdev/herdr-app",
  });
  assert.equal(stableStringify(report), stableStringify(again));
  const byId = new Map(report.items.map((item) => [item.id, item]));
  const tabsChange = byId.get("mods.sheet-tabs.main.js");
  assert.ok(tabsChange, "replaced mod change is surfaced");
  assert.equal(tabsChange.status, "pending");
  assert.equal(tabsChange.classification, "pending-review");
  assert.deepEqual(tabsChange.affectedPackFiles, ["mods/better-tabs"]);
  assert.equal(tabsChange.upstreamRef.path, "defaults/mods/sheet-tabs/main.js");
  assert.equal(tabsChange.upstreamRef.commit, SHA2);
  assert.ok(tabsChange.evidence.some((e) => e.includes("changed defaults/mods/sheet-tabs/main.js")));
  assert.ok(tabsChange.evidence.some((e) => e.includes("old sha256")));
  assert.ok(tabsChange.evidence.some((e) => e.includes("new sha256")));
  assert.ok(byId.get("mods.sheet-tabs.extra.js"));
  assert.ok(byId.get("mods.help.main.js"), "used-as-is mod changes are also surfaced");
  assert.equal(byId.get("layout.option.compact").status, "missing");
  assert.equal(byId.get("keys.global.f3").status, "missing");
  assert.equal(byId.get("keys.macos.global.cmd-x").status, "pending");
  const newFeature = report.items.find((item) => item.id.startsWith("feature.changelog.9.9.10."));
  assert.ok(newFeature);
  assert.equal(newFeature.status, "pending");
  assert.ok(byId.get("feature.api.notify"), "newly added non-CHANGELOG feature ref surfaces in candidate diff");
  assert.equal(byId.has("feature.api.layoutOptions"), false, "unchanged API ref stays reference only");

  const disposed = buildReport({
    root,
    baseline: newBaseline,
    oldBaseline,
    dispositions: {
      "mods.sheet-tabs.main.js": {
        status: "deliberately-different",
        rationale: "Adapted in better-tabs.",
        evidence: ["mods/better-tabs/main.js"],
        reviewedCommit: SHA2,
      },
    },
    shippedModMap: map,
    repo: "herdrdev/herdr-app",
  });
  const resolved = disposed.items.find((item) => item.id === "mods.sheet-tabs.main.js");
  assert.equal(resolved.classification, "deliberately-different");
  assert.equal(resolved.status, "ok");

  const stale = buildReport({
    root,
    baseline: newBaseline,
    oldBaseline,
    dispositions: {
      "mods.sheet-tabs.main.js": {
        status: "deliberately-different",
        rationale: "Reviewed older commit.",
        evidence: ["mods/better-tabs/main.js"],
        reviewedCommit: SHA1,
      },
    },
    shippedModMap: map,
    repo: "herdrdev/herdr-app",
  });
  assert.equal(stale.items.find((item) => item.id === "mods.sheet-tabs.main.js").status, "pending");
});

function minimalLayoutForDiff() {
  return {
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
}
