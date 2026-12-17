const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const root = path.resolve(__dirname, "..");
const plugin = path.join(root, "mods", "agent-resume", "opencode", "tui.js");
const pluginUrl = pathToFileURL(plugin).href;
const hasProcEnviron = fs.existsSync("/proc/self/environ");

function run(scenario, { token, auto = false, timeout = 3000 } = {}) {
  const script = `
    const calls = [];
    const sessions = ${JSON.stringify(scenario.sessions || {})};
    const routes = ${JSON.stringify(scenario.routes)};
    let tick = 0;
    const api = {
      renderer: {
        setProgramResumeToken: (t) => calls.push({ op: "setProgramResumeToken", token: t }),
        setProgramResume: (r) => calls.push({ op: "setProgramResume", resume: r }),
      },
      ui: { router: { current: () => routes[Math.min(tick++, routes.length - 1)] } },
      data: { session: { get: (id) => sessions[id] } },
    };
    const mod = await import(${JSON.stringify(pluginUrl)});
    const cleanup = mod.default.setup(api);
    await new Promise((r) => setTimeout(r, ${scenario.waitMs ?? 150}));
    if (${Boolean(scenario.cleanupAfter)}) {
      if (typeof cleanup === "function") cleanup();
    }
    console.log(JSON.stringify({ cleanupType: typeof cleanup, calls }));
    if (!${Boolean(scenario.cleanupAfter)}) process.exit(0);
  `;
  const args = ["--input-type=module", "-e", script];
  if (auto) args.push("--", "--auto");
  const env = { ...process.env };
  delete env.OSC7577_TOKEN;
  if (token !== undefined) env.OSC7577_TOKEN = token;
  const res = spawnSync(process.execPath, args, { env, encoding: "utf8", timeout });
  const out = (res.stdout || "").trim();
  let parsed = null;
  try {
    parsed = JSON.parse(out);
  } catch {}
  return { ...res, parsed, out, err: (res.stderr || "").trim() };
}

const resumeOf = (res) => res.parsed.calls.find((c) => c.op === "setProgramResume").resume;
const session = (sessionID) => ({ type: "session", sessionID });
const tree = {
  child: { id: "child", parentID: "mid", directory: "/child" },
  mid: { id: "mid", parentID: "root", directory: "/mid" },
  root: { id: "root", directory: "/root" },
};

test("agent-resume opencode: no token means no setup and no renderer calls", { skip: !hasProcEnviron }, () => {
  const res = run({ routes: [session("child")], sessions: tree });
  assert.equal(res.status, 0, res.err || res.out);
  assert.equal(res.parsed.cleanupType, "undefined");
  assert.deepEqual(res.parsed.calls, []);
});

test("agent-resume opencode: sets the token first, then reports the root session of a child route", { skip: !hasProcEnviron }, () => {
  const res = run({ routes: [session("child")], sessions: tree }, { token: "test-token" });
  assert.equal(res.status, 0, res.err || res.out);
  assert.deepEqual(res.parsed.calls.map((c) => c.op), ["setProgramResumeToken", "setProgramResume"]);
  assert.equal(res.parsed.calls[0].token, "test-token");
  const { argv, cwd } = resumeOf(res);
  assert.equal(cwd, "/root");
  assert.equal(argv.length, 3);
  assert.ok(argv[0] === "opencode" || path.isAbsolute(argv[0]), `expected abs path or "opencode", got ${argv[0]}`);
  assert.deepEqual(argv.slice(1), ["-s", "root"]);
});

test("agent-resume opencode: puts --auto right after the binary when the process has it", { skip: !hasProcEnviron }, () => {
  const res = run({ routes: [session("child")], sessions: tree }, { token: "test-token", auto: true });
  assert.equal(res.status, 0, res.err || res.out);
  const { argv } = resumeOf(res);
  assert.equal(argv.length, 4);
  assert.deepEqual(argv.slice(1), ["--auto", "-s", "root"]);
});

test("agent-resume opencode: location.directory wins and non-session routes are ignored", { skip: !hasProcEnviron }, () => {
  const sessions = { s1: { id: "s1", directory: "/plain", location: { directory: "/location" } } };
  const res = run({ routes: [session("s1")], sessions }, { token: "test-token" });
  assert.equal(res.status, 0, res.err || res.out);
  assert.equal(resumeOf(res).cwd, "/location");

  for (const route of [{ type: "home" }, { type: "file", sessionID: "s1" }]) {
    const other = run({ routes: [route], sessions }, { token: "test-token" });
    assert.equal(other.status, 0, other.err || other.out);
    assert.deepEqual(other.parsed.calls.map((c) => c.op), ["setProgramResumeToken"]);
  }
});

test("agent-resume opencode: reports a root once while the route moves between its child sessions", { skip: !hasProcEnviron }, () => {
  const sessions = {
    a: { id: "a", parentID: "root", directory: "/a" },
    b: { id: "b", parentID: "root", directory: "/b" },
    root: { id: "root", directory: "/root" },
  };
  const res = run({ routes: [session("a"), session("b"), session("a")], sessions, waitMs: 2300 }, { token: "test-token", timeout: 6000 });
  assert.equal(res.status, 0, res.err || res.out);
  const resumes = res.parsed.calls.filter((c) => c.op === "setProgramResume");
  assert.equal(resumes.length, 1);
  assert.equal(resumes[0].resume.argv.at(-1), "root");
});

test("agent-resume opencode: cleanup stops the timer and the process exits", { skip: !hasProcEnviron }, () => {
  const res = run({ routes: [session("child")], sessions: tree, cleanupAfter: true }, { token: "test-token", timeout: 2000 });
  assert.equal(res.status, 0, res.err || res.out);
  assert.equal(res.signal, null);
  assert.equal(res.parsed.cleanupType, "function");
});
