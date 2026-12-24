const { test } = require("node:test");
const { spawnSync } = require("node:child_process");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const moduleApi = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const root = path.resolve(__dirname, "..");
const STUB = Symbol.for("herdr.test.agentResumeStub");
const SESSION = "11111111-2222-3333-4444-555555555555";
const OTHER = "66666666-7777-8888-9999-000000000000";
const THIRD = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

let AgentResume;
async function load() {
  if (AgentResume) return AgentResume;
  const gpui = `
    export class View {}
    export function div() { return { id() { return this; }, size() { return this; } }; }
  `;
  const herdr = `
    const stub = () => globalThis[Symbol.for("herdr.test.agentResumeStub")];
    export const terminals = (...a) => stub().terminals(...a);
    export const shared = (...a) => stub().shared(...a);
    export const setShared = (...a) => stub().setShared(...a);
    export const hc = (...a) => stub().hc(...a);
    export const notify = (...a) => stub().notify(...a);
    export const checking = (...a) => stub().checking(...a);
    export const home = (...a) => stub().home(...a);
    export const readTextFile = (...a) => stub().readTextFile(...a);
  `;
  moduleApi.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "herdr") {
        return { url: "stub:///" + specifier, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "stub:///gpui-kit") return { format: "module", shortCircuit: true, source: gpui };
      if (url === "stub:///herdr") return { format: "module", shortCircuit: true, source: herdr };
      return nextLoad(url, context);
    },
  });
  const mod = await import(pathToFileURL(path.join(root, "mods", "agent-resume", "main.js")).href);
  AgentResume = mod.default;
  return AgentResume;
}

const term = (over = {}) => ({
  address: "t1",
  state: "live",
  pid: 200,
  foreground: { pid: 200, name: "zsh" },
  program: { shell: true, agent: false },
  labels: { "claude.session": SESSION, "claude.dir": "/work/app", "claude.title": "Fix" },
  ...over,
});

// Runs spawned tasks as soon as they are spawned; `jobs` lets a test hold them.
function setup({ terms, seen, hold = false, hcImpl, isChecking = false, homeDir = "/nonexistent" } = {}) {
  const env = {
    terms,
    store: { "agent-resume.seen": seen },
    sends: [],
    toasts: [],
    writes: 0,
    tasks: [],
    checking: isChecking,
  };
  globalThis[STUB] = {
    terminals: () => env.terms,
    shared: (k) => env.store[k],
    setShared: (k, v) => {
      env.writes += 1;
      env.store[k] = v;
    },
    hc: async (args) => {
      env.sends.push(args);
      return hcImpl ? hcImpl(args) : { code: 0, stderr: "" };
    },
    notify: (n) => env.toasts.push(n),
    checking: () => env.checking,
    home: () => homeDir,
    readTextFile: async (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null),
  };
  env.cx = {
    spawn: (fn) => {
      const run = () => fn({ sleep: async () => {} });
      if (hold) env.tasks.push(run);
      else env.tasks.push(run());
    },
  };
  env.flush = async () => {
    for (const t of env.tasks.splice(0)) await t;
    await new Promise((r) => setImmediate(r));
  };
  env.release = async () => {
    const runs = env.tasks.splice(0);
    for (const r of runs) await r();
    await new Promise((r) => setImmediate(r));
  };
  return env;
}

const lostSeen = { t1: { session: SESSION, pid: 100 } };

test("agent-resume: a lost terminal gets one resume line and is marked after the send", async () => {
  const View = await load();
  const env = setup({ terms: [term()], seen: lostSeen });
  const v = new View();
  v.render(env.cx);
  await env.flush();
  assert.deepEqual(env.sends, [["send", "t1", `cd '/work/app' && \${HERDR_CLAUDE_BIN:-claude} --resume ${SESSION}`]]);
  assert.deepEqual(env.store["agent-resume.seen"].t1, { session: SESSION, pid: 200 });
  assert.equal(env.toasts[0].title, "Resumed Claude");
});

test("agent-resume: a session live in another local terminal is not resumed", async () => {
  const View = await load();
  const agent = term({
    address: "t2",
    pid: 300,
    program: { shell: false, agent: true },
    foreground: { pid: 300, name: "claude" },
  });
  const env = setup({ terms: [term(), agent], seen: lostSeen });
  new View().render(env.cx);
  await env.flush();
  assert.equal(env.sends.length, 0);
});

// A Claude started through a wrapper script: the foreground process is the script's shell.
const wrapped = (over = {}) =>
  term({ foreground: { pid: 300, name: "bash", argv: ["bash", "/bin/carto_claude", "--resume", SESSION] }, ...over });

test("agent-resume: a session another resumer started through a wrapper gets no second line", async () => {
  const View = await load();
  const env = setup({ terms: [term()], seen: lostSeen, hold: true });
  new View().render(env.cx);
  env.terms = [wrapped()];
  await env.release();
  assert.deepEqual(env.sends, []);
  // Nor when the wrapper already runs at the first look.
  const open = setup({ terms: [wrapped()], seen: lostSeen });
  new View().render(open.cx);
  assert.deepEqual(open.sends, []);
  assert.equal(env.toasts.length, 0);
});

test("agent-resume: while checking() is true nothing is read, sent or written", async () => {
  const View = await load();
  const env = setup({ terms: [term()], seen: lostSeen, isChecking: true });
  new View().render(env.cx);
  await env.flush();
  assert.equal(env.sends.length, 0);
  assert.equal(env.writes, 0);
});

test("agent-resume: a claude.dir with a control character is never typed", async () => {
  const View = await load();
  for (const dir of ["/a\nrm -rf ~", "/a\x03b", "/a\x1b[201~b"]) {
    const env = setup({
      terms: [term({ labels: { "claude.session": SESSION, "claude.dir": dir } })],
      seen: lostSeen,
    });
    new View().render(env.cx);
    await env.flush();
    assert.equal(env.sends.length, 0, JSON.stringify(dir));
    assert.deepEqual(env.store["agent-resume.seen"], lostSeen);
  }
});

test("agent-resume: a new instance still resumes a send the old one never ran", async () => {
  const View = await load();
  const env = setup({ terms: [term()], seen: lostSeen, hold: true });
  new View().render(env.cx);
  env.tasks.length = 0; // the old instance is dropped before its queue ran
  assert.deepEqual(env.store["agent-resume.seen"], lostSeen);
  new View().render(env.cx);
  await env.release();
  assert.equal(env.sends.length, 1);
});

test("agent-resume: a terminal that changed before the job ran is left alone", async () => {
  const View = await load();
  for (const change of [{ pid: 201 }, { program: { shell: false, agent: false } }, { labels: { "claude.session": OTHER } }]) {
    const env = setup({ terms: [term()], seen: lostSeen, hold: true });
    new View().render(env.cx);
    env.terms = [term(change)];
    await env.release();
    assert.equal(env.sends.length, 0, JSON.stringify(change));
    assert.deepEqual(env.store["agent-resume.seen"], lostSeen);
  }
});

test("agent-resume: a rejected hc shows an error toast and still marks the loss", async () => {
  const View = await load();
  const env = setup({
    terms: [term()],
    seen: lostSeen,
    hcImpl: () => Promise.reject(new Error("boom")),
  });
  new View().render(env.cx);
  await env.flush();
  assert.equal(env.toasts[0].level, "error");
  assert.match(env.toasts[0].body, /boom/);
  assert.deepEqual(env.store["agent-resume.seen"].t1, { session: SESSION, pid: 200 });
});

test("agent-resume: a second render while the send is pending does not queue it again", async () => {
  const View = await load();
  const env = setup({ terms: [term()], seen: lostSeen, hold: true });
  const v = new View();
  v.render(env.cx);
  v.render(env.cx);
  await env.release();
  assert.equal(env.sends.length, 1);
});

test("agent-resume: a not-live listed terminal keeps its memory", async () => {
  const View = await load();
  const env = setup({ terms: [term({ state: "exited" })], seen: lostSeen });
  new View().render(env.cx);
  assert.deepEqual(env.store["agent-resume.seen"], lostSeen);
});

// Lane labels, and the environment the resumed Claude must get from them.
const LANES = [
  [{ lane_mode: "driver", lane_of: "t1jc" }, "driver t1jc"],
  [{}, "unset unset"],
  [{ lane_mode: "driver" }, "unset unset"],
  [{ lane_mode: "root", lane_of: "t1jc" }, "unset unset"],
  [{ lane_mode: "unit", lane_of: "t1; touch pwned" }, "unset unset"],
  [{ lane_mode: "unit", lane_of: "t1\n" }, "unset unset"],
];

const GOAL = "g.AI9i2wIbaFEy";
const LANE = { lane_mode: "driver", lane_of: "t1jc", goal_id: GOAL, "claude.title": "lane-qa" };
// Terminals, and whether the session that comes back in them must get the lane's brief again.
const BRIEFS = [
  ["qa", LANE, true],
  ["lane-qa", LANE, true],
  // Another session opened later in the lane's terminal.
  ["qa", { ...LANE, "claude.title": "Something else" }, false],
  ["qa", { ...LANE, lane_mode: "root" }, false],
  ["qa", { ...LANE, goal_id: undefined }, false],
  ["qa", { ...LANE, goal_id: "g.MISSINGbrief" }, false],
  ["qa", { ...LANE, goal_id: `../goals/${GOAL}` }, false],
];

// A home with a quote in its path, holding one lane's brief.
function homeWithBrief(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-o'home-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const brief = path.join(dir, ".local", "state", "herdr-spawn", "goals", GOAL, "brief.md");
  fs.mkdirSync(path.dirname(brief), { recursive: true });
  fs.writeFileSync(brief, "# Lane protocol\n");
  return { dir, brief };
}

// What a stand-in Claude started by a typed resume line prints; the line runs in a real shell.
function laneEnvOf(t, line) {
  return runLine(t, line, 'echo "${LANE_MODE-unset} ${LANE_COORDINATOR-unset}"');
}

// The arguments the resumed Claude gets, one per line.
function argsOf(t, line) {
  return runLine(t, line, 'printf "%s\\n" "$@"').split("\n");
}

function runLine(t, line, script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "claude");
  fs.writeFileSync(bin, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const env = { ...process.env, HERDR_CLAUDE_BIN: bin };
  delete env.LANE_MODE;
  delete env.LANE_COORDINATOR;
  return spawnSync("bash", ["-c", line], { cwd: dir, env, encoding: "utf8" }).stdout.trim();
}

test("agent-resume: a resumed lane gets its LANE_* environment back from its labels", async (t) => {
  const View = await load();
  for (const [labels, want] of LANES) {
    const env = setup({ terms: [term({ labels: { "claude.session": SESSION, ...labels } })], seen: lostSeen });
    new View().render(env.cx);
    await env.flush();
    assert.equal(laneEnvOf(t, env.sends[0][2]), want, JSON.stringify(labels));
  }
});

const wantArgs = (brief, withBrief) =>
  ["--resume", SESSION, ...(withBrief ? ["--append-system-prompt-file", brief] : [])];

test("agent-resume: a resumed lane gets its brief back, and no other session does", async (t) => {
  const View = await load();
  const { dir, brief } = homeWithBrief(t);
  for (const [name, labels, withBrief] of BRIEFS) {
    const terminal = term({ name, labels: { "claude.session": SESSION, ...labels } });
    const env = setup({ terms: [terminal], seen: lostSeen, homeDir: dir });
    new View().render(env.cx);
    await env.flush();
    assert.deepEqual(argsOf(t, env.sends[0][2]), wantArgs(brief, withBrief), JSON.stringify([name, labels]));
  }
});

// Runs agent-resume.sh and returns what it types, as [address, line]. Each terminal is a list of states: the first at
// startup, and the next one each time a line is sent anywhere. Only a stand-in hc is on PATH: the real one would reach
// the live core.
function headlessSends(t, terminals, homeDir) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hc-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "hc"), `#!/usr/bin/env node
const fs = require("node:fs");
const [cmd, address, line] = process.argv.slice(2);
const terminals = JSON.parse(fs.readFileSync(process.env.FAKE_TERMS, "utf8"));
const sent = fs.existsSync(process.env.FAKE_SENT) ? fs.readFileSync(process.env.FAKE_SENT, "utf8").trimEnd().split("\\n") : [];
if (cmd === "ls") console.log(JSON.stringify({ terminals: Object.keys(terminals).map((address) => ({ address })) }));
if (cmd === "get") {
  const states = terminals[address];
  const state = states[Math.min(sent.length, states.length - 1)];
  if (!state) process.exit(1);
  if (state.unreadableOnce && !fs.existsSync(process.env.FAKE_SENT + address)) {
    fs.writeFileSync(process.env.FAKE_SENT + address, "");
    console.log("{");
    process.exit(0);
  }
  console.log(JSON.stringify(state));
}
if (cmd === "send") fs.appendFileSync(process.env.FAKE_SENT, JSON.stringify([address, line]) + "\\n");
`, { mode: 0o755 });
  const files = { FAKE_TERMS: path.join(dir, "terms.json"), FAKE_SENT: path.join(dir, "sent") };
  fs.writeFileSync(files.FAKE_TERMS, JSON.stringify(terminals));
  const env = { ...process.env, ...files, HERDR_RESUME_GAP_S: "0", HOME: homeDir ?? dir, PATH: `${dir}:${process.env.PATH}` };
  delete env.XDG_STATE_HOME;
  const script = path.join(root, "mods", "agent-resume", "headless", "agent-resume.sh");
  const run = spawnSync("bash", [script], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  if (!fs.existsSync(files.FAKE_SENT)) return [];
  return fs.readFileSync(files.FAKE_SENT, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
}

const headlessLine = (t, terminal, homeDir) => headlessSends(t, { t1: [terminal] }, homeDir)[0][1];

test("agent-resume.sh: a session running through a wrapper script is not a bare shell", (t) => {
  assert.deepEqual(headlessSends(t, { t1: [wrapped()] }), []);
  // Nor is it resumed in a second terminal that still carries its labels.
  assert.deepEqual(headlessSends(t, { t1: [wrapped()], t2: [term({ address: "t2" })] }), []);
});

test("agent-resume.sh: a session the app resumes meanwhile gets no second line", (t) => {
  const other = term({ address: "t2", labels: { "claude.session": OTHER } });
  const running = wrapped({ address: "t2", labels: { "claude.session": OTHER } });
  const last = term({ address: "t3", labels: { "claude.session": THIRD } });
  const sends = headlessSends(t, { t1: [term()], t2: [other, running], t3: [last] });
  assert.deepEqual(sends.map(([address]) => address), ["t1", "t3"]);
});

test("agent-resume.sh: a lost session hc cannot read once is still resumed", (t) => {
  const lost = term({ address: "t2", labels: { "claude.session": OTHER } });
  const last = term({ address: "t3", labels: { "claude.session": THIRD } });
  const sends = headlessSends(t, { t1: [term()], t2: [lost, { ...lost, unreadableOnce: true }], t3: [last] });
  assert.deepEqual(sends.map(([address]) => address), ["t1", "t2", "t3"]);
});

test("agent-resume.sh: a terminal that closes meanwhile does not stop the rest", (t) => {
  const last = term({ address: "t3", labels: { "claude.session": THIRD } });
  const gone = term({ address: "t4", labels: {} });
  const sends = headlessSends(t, { t1: [term()], t3: [last], t4: [gone, null] });
  assert.deepEqual(sends.map(([address]) => address), ["t1", "t3"]);
});

test("agent-resume.sh: a resumed lane gets its LANE_* environment back from its labels", (t) => {
  for (const claudeDir of [os.tmpdir(), undefined]) {
    for (const [labels, want] of LANES) {
      const line = headlessLine(t, term({ labels: { "claude.session": SESSION, "claude.dir": claudeDir, ...labels } }));
      assert.equal(line.startsWith("cd "), claudeDir !== undefined, line);
      assert.equal(laneEnvOf(t, line), want, JSON.stringify(labels));
    }
  }
});

test("agent-resume.sh: a resumed lane gets its brief back, and no other session does", (t) => {
  const { dir, brief } = homeWithBrief(t);
  for (const [name, labels, withBrief] of BRIEFS) {
    const line = headlessLine(t, term({ name, labels: { "claude.session": SESSION, "claude.dir": dir, ...labels } }), dir);
    assert.deepEqual(argsOf(t, line), wantArgs(brief, withBrief), JSON.stringify([name, labels]));
  }
});

test("layouts: glass-insights mounts the agent-resume daemon and the mod files exist", () => {
  const data = JSON.parse(fs.readFileSync(path.join(root, "layouts", "glass-insights.json"), "utf8"));
  const found = [];
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.id === "agent-resume-daemon") found.push(node);
    Object.values(node).forEach(visit);
  };
  visit(data);
  assert.equal(found.length, 1, "agent-resume-daemon mounted once");
  assert.equal(found[0].type, "block");
  assert.equal(found[0].content?.mod, "agent-resume");
  assert.deepEqual(found[0].size, { px: 0 });
  for (const f of ["mod.json", "main.js"]) {
    assert.ok(fs.existsSync(path.join(root, "mods", "agent-resume", f)), `mods/agent-resume/${f} must exist`);
  }
});
