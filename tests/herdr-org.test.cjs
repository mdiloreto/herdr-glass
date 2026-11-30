const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const modPath = path.join(__dirname, "..", "scripts", "herdr-org.mjs");

async function load() {
  return await import(pathToFileURL(modPath).href);
}

function makeHost(opts) {
  const state = {
    ls: opts.ls ?? { spaces: [], recent: [] },
    folders: opts.folders ?? { list: [], of: {}, at: 0 },
    writes: [],
    runs: [],
    lsCalls: 0,
    readCalls: 0,
  };
  const host = {
    ls() {
      state.lsCalls++;
      if (typeof state.ls === "function") return state.ls();
      if (state.ls instanceof Error) throw state.ls;
      return JSON.parse(JSON.stringify(state.ls));
    },
    readFolders() {
      state.readCalls++;
      if (typeof state.folders === "function") return state.folders();
      return JSON.parse(JSON.stringify(state.folders));
    },
    writeFolders(data) { state.writes.push(JSON.parse(JSON.stringify(data))); },
    run(cmd, args) { state.runs.push({ cmd, args }); return { code: 0, stdout: "", stderr: "" }; },
    sleep(ms) { return Promise.resolve(); },
  };
  return { host, state };
}

test("module loads", async () => {
  const m = await load();
  assert.ok(m.planActions);
  assert.ok(m.validateSpec);
  assert.ok(m.rule);
});

test("prune dead ids and zero-spaces guard", async () => {
  const m = await load();
  const spec = { folders: [{ name: "Work", prefix: "Work:" }] };
  // normal prune
  const ls = { spaces: [{ id: "s1", name: "Work: x", machine: null, folder: "/tmp" }] };
  const folders = { list: [{ id: "f1", name: "Work", folded: false }], of: { s1: "f1", dead: "f1" }, at: 1 };
  const actions = m.planActions(spec, ls, folders);
  assert.ok(actions.some((a) => a.id === "prune:dead" && a.kind === "prune" && a.level === "safe"));
  // zero local spaces -> note, no prune
  const ls2 = { spaces: [{ id: "r/s", name: "x", machine: "r", folder: "/tmp" }] };
  const folders2 = { list: [{ id: "f1", name: "Work", folded: false }], of: { dead: "f1" }, at: 1 };
  const actions2 = m.planActions(spec, ls2, folders2);
  assert.ok(!actions2.some((a) => a.kind === "prune" && a.level === "safe"));
  assert.ok(actions2.some((a) => a.level === "note"));
});

test("rename prefix case", async () => {
  const m = await load();
  const spec = { folders: [{ name: "Work", prefix: "Work:" }] };
  const ls = { spaces: [{ id: "s1", name: "work: foo", machine: null, folder: "/tmp" }] };
  const folders = { list: [{ id: "f1", name: "Work", folded: false }], of: {}, at: 1 };
  const actions = m.planActions(spec, ls, folders);
  assert.ok(actions.some((a) => a.kind === "rename" && a.id === "rename:s1"));
});

test("file unfiled prefixed space including of pointing at deleted folder", async () => {
  const m = await load();
  const spec = { folders: [{ name: "Work", prefix: "Work:" }] };
  const ls = { spaces: [{ id: "s1", name: "Work: foo", machine: null, folder: "/tmp" }] };
  const folders = { list: [{ id: "f1", name: "Work", folded: false }], of: { s1: "deleted" }, at: 1 };
  const actions = m.planActions(spec, ls, folders);
  // of points to deleted folder => counts as none => file
  assert.ok(actions.some((a) => a.kind === "file" && a.id === "file:s1"));
});

test("kept out prefixed gives refile confirm and no file", async () => {
  const m = await load();
  const spec = { folders: [{ name: "Work", prefix: "Work:" }] };
  const ls = { spaces: [{ id: "s1", name: "Work: foo", machine: null, folder: "/tmp" }] };
  const folders = { list: [{ id: "f1", name: "Work", folded: false }], of: { s1: "" }, at: 1 };
  const actions = m.planActions(spec, ls, folders);
  const refile = actions.find((a) => a.kind === "refile");
  assert.ok(refile);
  assert.equal(refile.id, "refile:s1");
  assert.equal(refile.level, "confirm");
  assert.ok(/kept out/.test(refile.text));
  assert.ok(!actions.some((a) => a.kind === "file"));
});

test("kept out unprefixed gives no action", async () => {
  const m = await load();
  const spec = { folders: [{ name: "Work", prefix: "Work:" }] };
  const ls = { spaces: [{ id: "s2", name: "plain", machine: null, folder: "/tmp" }] };
  const folders = { list: [{ id: "f1", name: "Work", folded: false }], of: { s2: "" }, at: 1 };
  const actions = m.planActions(spec, ls, folders);
  assert.equal(actions.length, 0);
});

test("dead empty-string entry is pruned", async () => {
  const m = await load();
  const spec = { folders: [{ name: "Work", prefix: "Work:" }] };
  const ls = { spaces: [{ id: "s1", name: "Work: foo", machine: null, folder: "/tmp" }] };
  const folders = { list: [{ id: "f1", name: "Work", folded: false }], of: { s1: "", dead: "" }, at: 1 };
  const actions = m.planActions(spec, ls, folders);
  assert.ok(actions.some((a) => a.kind === "prune" && a.id === "prune:dead"));
});

test("kept out refile writes folder id with --only", async () => {
  const m = await load();
  const spec = { folders: [{ name: "Work", prefix: "Work:" }] };
  const ls = { spaces: [{ id: "s1", name: "Work: foo", machine: null, folder: "/tmp" }] };
  const { host, state } = makeHost({ ls, folders: { list: [{ id: "f1", name: "Work", folded: false }], of: { s1: "" }, at: 1 } });
  const res = await m.apply(spec, host, { only: ["refile:s1"] });
  assert.equal(res.applied.length, 1);
  assert.equal(res.applied[0].kind, "refile");
  const lastWrite = state.writes[state.writes.length - 1];
  assert.equal(lastWrite.of.s1, "f1");
});

test("refile and prefix stay unapplied by default and apply with --only", async () => {
  const m = await load();
  const spec = { folders: [{ name: "Work", prefix: "Work:" }, { name: "Side", prefix: "Side:" }] };
  // refile: prefixed space in another live folder
  const ls = { spaces: [
    { id: "s1", name: "Work: foo", machine: null, folder: "/tmp" },
    { id: "s2", name: "plain", machine: null, folder: "/tmp" },
  ] };
  const folders = { list: [{ id: "f1", name: "Work", folded: false }, { id: "f2", name: "Side", folded: false }], of: { s1: "f2" }, at: 5 };
  const actions = m.planActions(spec, ls, folders);
  assert.ok(actions.some((a) => a.kind === "refile" && a.id === "refile:s1"));
  // s2 in Side folder (has prefix) with no prefix match -> prefix confirm
  const folders2 = { list: [{ id: "f1", name: "Work", folded: false }, { id: "f2", name: "Side", folded: false }], of: { s2: "f2" }, at: 5 };
  const actions2 = m.planActions(spec, ls, folders2);
  assert.ok(actions2.some((a) => a.kind === "prefix" && a.id === "prefix:s2"));

  // apply default: refile/prefix not applied
  const { host, state } = makeHost({ ls, folders: { list: [{ id: "f1", name: "Work", folded: false }, { id: "f2", name: "Side", folded: false }], of: { s1: "f2" }, at: 5 } });
  const res = await m.apply(spec, host);
  assert.equal(res.applied.some((a) => a.kind === "refile"), false);
  // apply with --only applies it
  const { host: host2, state: state2 } = makeHost({ ls, folders: { list: [{ id: "f1", name: "Work", folded: false }, { id: "f2", name: "Side", folded: false }], of: { s1: "f2" }, at: 5 } });
  const refileAction = actions.find((a) => a.kind === "refile");
  const res2 = await m.apply(spec, host2, { only: [refileAction.id] });
  assert.equal(res2.applied.length, 1);
  assert.equal(res2.applied[0].kind, "refile");
  const lastWrite2 = state2.writes[state2.writes.length - 1];
  assert.equal(lastWrite2.of.s1, "f1");
});

test("unfiled note vs match rule", async () => {
  const m = await load();
  const spec = { folders: [{ name: "Work", prefix: "Work:", match: "~/code" }] };
  // no prefix, no live folder, match reaches -> no unfiled
  const ls = { spaces: [{ id: "s1", name: "plain", machine: null, folder: "/home/u/code/x" }] };
  const folders = { list: [{ id: "f1", name: "Work", folded: false, match: "~/code" }], of: {}, at: 1 };
  const actions = m.planActions(spec, ls, folders);
  assert.ok(!actions.some((a) => a.kind === "unfiled"));
  // no reach -> unfiled note
  const ls2 = { spaces: [{ id: "s2", name: "plain", machine: null, folder: "/tmp" }] };
  const actions2 = m.planActions(spec, ls2, folders);
  assert.ok(actions2.some((a) => a.kind === "unfiled" && a.level === "note"));
});

test("folder-create adoption and folder-update declared fields only", async () => {
  const m = await load();
  const spec = { folders: [{ name: "Work", prefix: "Work:", color: "#abc", match: "~/code", path: "~/code" }] };
  // not in file -> folder-create
  const ls = { spaces: [] };
  const folders = { list: [], of: {}, at: 1 };
  const actions = m.planActions(spec, ls, folders);
  assert.ok(actions.some((a) => a.kind === "folder-create"));
  // adopted by case-insensitive name, color differs -> folder-update
  const folders2 = { list: [{ id: "f1", name: "work", folded: false, color: "#000" }], of: {}, at: 1 };
  const actions2 = m.planActions(spec, ls, folders2);
  assert.ok(actions2.some((a) => a.kind === "folder-update"));
  // undeclared (e.g. folded) not checked; no color/match/path declared? test declared only
  const spec3 = { folders: [{ name: "Work", prefix: "Work:" }] };
  const folders3 = { list: [{ id: "f1", name: "Work", folded: false, color: "#000" }], of: {}, at: 1 };
  const actions3 = m.planActions(spec3, ls, folders3);
  assert.ok(!actions3.some((a) => a.kind === "folder-update"));
});

test("spec errors", async () => {
  const m = await load();
  assert.throws(() => m.validateSpec({ folders: [{ name: "A", prefix: "X" }, { name: "B", prefix: "X:" }] }), /overlapping/);
  assert.throws(() => m.validateSpec({ folders: [{ name: "A", foo: 1 }] }), /unknown key/);
  assert.throws(() => m.validateSpec({ folders: [{ name: "A" }, { name: "a" }] }), /duplicate/);
});

test("apply aborts exit 4 when at changes", async () => {
  const m = await load();
  const spec = { folders: [{ name: "Work", prefix: "Work:" }] };
  const ls = { spaces: [{ id: "s1", name: "Work: foo", machine: null, folder: "/tmp" }] };
  const folders = { list: [], of: {}, at: 5 };
  const { host, state } = makeHost({ ls, folders });
  // make readFolders return changed at on second call
  let calls = 0;
  const origRead = host.readFolders.bind(host);
  host.readFolders = () => {
    calls++;
    if (calls === 1) return origRead();
    return { list: [], of: {}, at: 999 };
  };
  // need folder-create action to trigger write; folders empty so folder-create
  await assert.rejects(async () => {
    await m.apply(spec, host);
  }, (e) => e.exitCode === 4);
});

test("ensure existing, new, filed-elsewhere", async () => {
  const m = await load();
  const spec = { folders: [{ name: "Work", prefix: "Work:", color: "#abc" }] };
  // existing space
  const ls = { spaces: [{ id: "s1", name: "Work: foo", machine: null, folder: "/tmp" }] };
  const folders = { list: [{ id: "f1", name: "Work", folded: false }], of: {}, at: 1 };
  const { host } = makeHost({ ls, folders });
  const r1 = await m.ensure({ name: "Work: foo" }, spec, host);
  assert.equal(r1.created, false);
  assert.equal(r1.id, "s1");
  // new space
  const ls2 = { spaces: [{ id: "s1", name: "Work: foo", machine: null, folder: "/tmp" }] };
  const folders2 = { list: [{ id: "f1", name: "Work", folded: false }], of: {}, at: 1 };
  const { host: host2, state: state2 } = makeHost({ ls: ls2, folders: folders2 });
  // host.ls returns new space on second call
  let lsCalls = 0;
  const origLs = host2.ls.bind(host2);
  host2.ls = () => {
    lsCalls++;
    if (lsCalls <= 1) return origLs();
    return { spaces: [{ id: "s1", name: "Work: foo", machine: null, folder: "/tmp" }, { id: "s2", name: "Work: bar", machine: null, folder: "/tmp" }], recent: [] };
  };
  const r2 = await m.ensure({ name: "Work: bar" }, spec, host2);
  assert.equal(r2.created, true);
  assert.equal(r2.id, "s2");
  assert.deepEqual(state2.runs[0].args, { name: "Work: bar", folder: process.cwd(), focus: false });
  const lastWrite2 = state2.writes[state2.writes.length - 1];
  assert.equal(lastWrite2.of.s2, "f1");
  // filed-elsewhere warns
  const ls3 = { spaces: [{ id: "s1", name: "Work: foo", machine: null, folder: "/tmp" }] };
  const folders3 = { list: [{ id: "f1", name: "Work", folded: false }, { id: "f2", name: "Side", folded: false }], of: { s1: "f2" }, at: 1 };
  const { host: host3, state: state3 } = makeHost({ ls: ls3, folders: folders3 });
  const r3 = await m.ensure({ name: "Work: foo", folder: "Work" }, spec, host3);
  assert.equal(r3.created, false);
  const lastWrite3 = state3.writes[state3.writes.length - 1];
  assert.equal(lastWrite3.of.s1, "f2");
});

test("remote spaces ignored", async () => {
  const m = await load();
  const spec = { folders: [{ name: "Work", prefix: "Work:" }] };
  const ls = { spaces: [{ id: "r/s", name: "Work: foo", machine: "r", folder: "/tmp" }] };
  const folders = { list: [{ id: "f1", name: "Work", folded: false }], of: { "r/s": "f1" }, at: 1 };
  const actions = m.planActions(spec, ls, folders);
  // remote space ignored; prune? localSpaces empty -> zeroLocal note
  assert.ok(actions.some((a) => a.level === "note"));
  assert.ok(!actions.some((a) => a.kind === "rename"));
});

test("exit 3 when ls fails", async () => {
  const m = await load();
  const spec = { folders: [{ name: "Work", prefix: "Work:" }] };
  const { host } = makeHost({ ls: new Error("boom"), folders: { list: [], of: {}, at: 0 } });
  await assert.rejects(async () => { await m.plan(spec, host); }, (e) => e.exitCode === 3);
});

test("apply leaves rename pending when app command fails", async () => {
  const m = await load();
  const spec = { folders: [{ name: "Work", prefix: "Work:" }] };
  const ls = { spaces: [{ id: "s1", name: "work: foo", machine: null, folder: "/tmp" }] };
  const { host } = makeHost({ ls, folders: { list: [{ id: "f1", name: "Work", folded: false }], of: {}, at: 5 } });
  host.run = () => ({ code: 1, stdout: "", stderr: "rename refused" });
  const res = await m.apply(spec, host);
  assert.equal(res.applied.some((a) => a.kind === "rename"), false);
  assert.ok(res.remaining.some((a) => a.kind === "rename" && a.level === "safe"));
});

test("ensure fails fast when space.new fails", async () => {
  const m = await load();
  const spec = { folders: [{ name: "Work", prefix: "Work:" }] };
  const { host, state } = makeHost({ ls: { spaces: [] }, folders: { list: [{ id: "f1", name: "Work", folded: false }], of: {}, at: 0 } });
  host.run = () => ({ code: 1, stdout: "", stderr: "nope" });
  await assert.rejects(async () => { await m.ensure({ name: "Work: bar" }, spec, host); }, (e) => e.exitCode === 1);
  assert.equal(state.lsCalls, 1);
});

test("rule matches mod", async () => {
  const m = await load();
  assert.ok(m.rule("~/code").test("/home/u/code/x"));
  assert.ok(m.rule("herdr").test("/a/b/herdr/c"));
  assert.ok(!m.rule("herdr").test("/a/herdr-mods"));
});

test("main CLI plan json exit code, apply, and unreachable", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ho-cli-"));
  const specPath = path.join(tmpDir, "spec.json");
  const foldersPath = path.join(tmpDir, "folders.json");
  const logPath = path.join(tmpDir, "do.log");
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ho-stub-"));
  const stubPath = path.join(stubDir, "herdr-app");
  fs.writeFileSync(stubPath, [
    "#!/bin/sh",
    'if [ "$1" = "ls" ]; then',
    '  if [ "${HERDR_APP_LS_STATUS:-0}" != "0" ]; then echo "herdr-app: window not found" >&2; exit 1; fi',
    "  printf '%s' \"$HERDR_APP_LS_JSON\"",
    "  exit 0",
    "fi",
    "printf '%s\\n' \"$*\" >> \"$HERDR_APP_DO_LOG\"",
    "exit 0",
    "",
  ].join("\n"));
  fs.chmodSync(stubPath, 0o755);
  fs.writeFileSync(specPath, JSON.stringify({ folders: [{ name: "Work", prefix: "Work:" }] }));
  fs.writeFileSync(foldersPath, JSON.stringify({ list: [{ id: "f1", name: "Work", folded: false }], of: { s1: "f1", dead: "f1" }, at: 100 }));
  const binPath = path.join(__dirname, "..", "bin", "herdr-org");
  const childEnv = {
    ...process.env,
    PATH: `${stubDir}:${process.env.PATH ?? ""}`,
    HERDR_ORG_SPEC: specPath,
    HERDR_SPACE_FOLDERS: foldersPath,
    HERDR_APP_LS_JSON: JSON.stringify({ spaces: [
      { id: "s1", name: "work: foo", machine: null, folder: "/tmp" },
      { id: "s2", name: "Work: bar", machine: null, folder: "/tmp" },
    ] }),
    HERDR_APP_DO_LOG: logPath,
  };
  const runCli = (args, extra) => spawnSync(binPath, args, { env: { ...childEnv, ...(extra || {}) }, encoding: "utf8" });

  const planRun = runCli(["plan", "--json"]);
  assert.equal(planRun.status, 2);
  const planOut = JSON.parse(planRun.stdout);
  assert.ok(typeof planOut.at === "number");
  assert.ok(Array.isArray(planOut.actions));

  const before = JSON.parse(fs.readFileSync(foldersPath, "utf8"));
  const applyRun = runCli(["apply", "--json"]);
  assert.equal(applyRun.status, 0);
  const appliedOut = JSON.parse(applyRun.stdout);
  assert.ok("applied" in appliedOut && "remaining" in appliedOut);
  const after = JSON.parse(fs.readFileSync(foldersPath, "utf8"));
  assert.ok(after.at > before.at);
  assert.equal(after.of.dead, undefined);
  assert.equal(after.of.s2, "f1");
  const entries = fs.readdirSync(tmpDir);
  assert.ok(!entries.some((e) => e.includes(".tmp-")));
  const doLog = fs.readFileSync(logPath, "utf8");
  assert.ok(doLog.includes("space.rename"));
  assert.ok(doLog.includes("Work: foo"));

  const missingRun = runCli(["plan", "--json"], { HERDR_APP_LS_STATUS: "1" });
  assert.equal(missingRun.status, 3);

  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(stubDir, { recursive: true, force: true });
});
