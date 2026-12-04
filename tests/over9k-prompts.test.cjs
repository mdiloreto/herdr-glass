const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const mod = path.resolve(__dirname, "../mods/over9k-prompts");
const reader = path.join(mod, "prompts.py");
const at = "2026-01-01T00:00:00.000Z";
const done = "2026-01-01T00:00:05.000Z";
const thread = "01234567-0123-4567-8123-0123456789ab";
const md = "## Result\n\n```js\n42\n```";
const patch = "*** Begin Patch\n*** Update File: src/app.js\n@@\n-old\n+new\n*** End Patch";
const content = (text, type = "text") => ({ type, text });

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "over9k-prompts-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: process.env.PATH, HC_TERMINAL_ID: "t9" };
  const read = (app, fields = {}, version = "", extraEnv = {}) => {
    const result = spawnSync("python3", ["-I", "-B", reader, JSON.stringify({ app, terminal: "t9", ...fields }), version], {
      env: { ...env, ...extraEnv }, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const file = (name, text) => {
    const dest = path.join(home, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, text);
    return dest;
  };
  const jsonl = (name, entries) => file(name,
    `${entries.map((entry) => entry.type === "title" ? JSON.stringify(entry).padEnd(512) : JSON.stringify(entry)).join("\n")}\n`);
  const processFor = (name, extraEnv = {}, fd = "ignore") => {
    const exe = path.join(home, name);
    if (!fs.existsSync(exe)) fs.symlinkSync("/usr/bin/sleep", exe);
    const child = spawn(exe, ["60"], { cwd: home, env: { ...env, ...extraEnv }, stdio: ["ignore", "ignore", "ignore", fd] });
    t.after(() => child.kill());
    return child.pid;
  };
  return { home, env, read, file, jsonl, processFor };
}

test("OpenCode selects the matching active status, not a stale record, script or ambiguous thread", async () => {
  const js = fs.readFileSync(path.join(mod, "target.js"), "utf8");
  const { timelineTarget, isRemote } = await import(`data:text/javascript,${encodeURIComponent(js)}`);
  const status = { app: "opencode", state: "working", title: "Current" };
  const info = {
    status,
    foreground: { pid: 99, name: "zsh", argv: ["zsh", "-ic", "opencode --session ses_wrong"] },
    records: {
      ses_stale: { app: "opencode", state: "working", title: "Earlier" },
      ses_current: status,
      ses_unrelated: { app: "claude-code", state: "working", title: "Current" },
    },
  };
  assert.equal(timelineTarget("t9", info).session, "ses_current");
  assert.equal(timelineTarget("t9", { ...info, status: { ...status, title: "Unknown" } }).session, undefined);
  assert.equal(timelineTarget("t9", { ...info, records: { ...info.records, ses_duplicate: status } }).session, undefined);
  assert.equal(timelineTarget("t9", { ...info, records: {} }).session, undefined);
  const legacy = timelineTarget("t9", { ...info, records: {}, title: "OC | Terminal title",
    cwd: "/target", created_ms: 99, status: { app: "opencode", state: "idle" } });
  assert.deepEqual([legacy.title, legacy.cwd, legacy.since], ["Terminal title", "/target", 99]);
  assert.deepEqual(timelineTarget("t9", { status: { app: "omp", state: "idle" }, foreground: { pid: 9 },
    cwd: "/project", labels: { "pi.session": thread } }),
  { terminal: "t9", app: "pi", pid: 9, cwd: "/project", session: thread });
  assert.equal(isRemote("desktop/t9"), true);
  assert.equal(isRemote("t9", { machine: "desktop" }), true);
  assert.equal(isRemote("t9", { machine: null }), false);
});

test("Timeline clears stale results on focus switch and makes no calls for remote agents", async () => {
  const js = fs.readFileSync(path.join(mod, "target.js"), "utf8");
  const target = await import(`data:text/javascript,${encodeURIComponent(js)}`);
  const source = fs.readFileSync(path.join(mod, "main.js"), "utf8")
    .replace(/^import .*;\n/gm, "").replace("export default class", "class");
  const calls = [], tasks = [];
  let focus = { terminal: "t9", agent: "t9", space: "local" };
  let finish;
  const reading = new Promise((resolve) => { finish = resolve; });
  const host = {
    ...target,
    View: class {},
    appHome: () => "/app",
    checking: () => false,
    focused: () => focus,
    agents: () => [{ address: "t9", app: "opencode" }],
    panes: () => [{ terminal: "t9", tab: "t-local" }, { terminal: "t10", tab: "t-remote" }],
    spaces: () => [{ id: "remote", machine: "desktop", tabs: [{ id: "t-remote" }] }],
    hc: async (args) => {
      calls.push(args);
      const status = { app: "opencode", state: "idle", title: "One" };
      return { code: 0, stdout: JSON.stringify({ status, records: { ses_one: status } }) };
    },
    exec: async (_exe, args) => {
      calls.push(args);
      return args[0] === "-c" ? { code: 0 } : reading;
    },
  };
  const Prompts = new Function(...Object.keys(host), `${source}\nreturn Prompts;`)(...Object.values(host));
  const cx = { focus_handle() {}, notify() {}, spawn(run) { tasks.push(run(cx)); }, timer: { every() {} } };
  const view = new Prompts();
  view.init({}, cx);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.some((args) => args.includes("/app/mods/over9k-prompts/prompts.py")), true);
  const count = calls.length;
  focus = { terminal: "t10", agent: "t10", space: "remote" };
  view.follow(cx);
  finish({ code: 0, stdout: JSON.stringify({ prompts: [{ text: "Wrong terminal" }] }) });
  await Promise.all(tasks);
  assert.deepEqual(view.prompts, []);
  assert.equal(view.note, "Timeline is available for local agents only");
  assert.equal(calls.length, count);
});

test("keyboard expansion renders selectable full Markdown and literal multiline commands", async () => {
  const source = fs.readFileSync(path.join(mod, "main.js"), "utf8")
    .replace(/^import .*;\n/gm, "").replace("export default class", "class");
  let onKey;
  const markdown = [];
  const build = () => new Proxy({}, { get(_el, key) {
    if (key === "when") return (cond, then) => cond ? then(el) : el;
    if (key === "on_key_down") return (fn) => { onKey = fn; return el; };
    return () => el;
  } });
  // Fluent element builders, with conditional children evaluated as in gpui.
  const el = build();
  const host = {
    View: class {}, theme: () => ({}), agents: () => [], panes: () => [], home: () => "/home",
    div: () => el, h_flex: () => el, v_flex: () => el,
    TextView: { markdown(_id, text) { markdown.push(text); return el; } },
  };
  const Prompts = new Function(...Object.keys(host), `${source}\nreturn Prompts;`)(...Object.values(host));
  const view = new Prompts();
  view.reset();
  view.prompts = [{ at, done, text: "**Test**", reply: md, edits: ["src/app.js"], commands: ["echo \u0060date\u0060\nnpm test"] }];
  const cx = { notify() {} };
  view.render(cx);
  assert.deepEqual(markdown, []);
  onKey({ key: "enter" }, cx);
  view.render(cx);
  assert.deepEqual(markdown, ["**Test**", md, "```sh\necho \u0060date\u0060\nnpm test\n```"]);
  onKey({ key: "escape" }, cx);
  assert.equal(view.open, null);
});

test("Claude uses the exact PID and configuration, keeps queued prompts and shows full Markdown and tools", (t) => {
  const { home, read, jsonl, file, processFor } = setup(t);
  const pid = processFor("claude", { CLAUDE_CONFIG_DIR: path.join(home, "custom") });
  file(`custom/sessions/${pid}.json`, JSON.stringify({ pid, cwd: home, sessionId: thread }));
  const entry = (type, message, timestamp = done, extra = {}) => ({ type, message, timestamp, ...extra });
  const tool = (id, name, input) => ({ type: "tool_use", id, name, input });
  const transcript = jsonl(`custom/projects/slug/${thread}.jsonl`, [
    entry("user", { content: [content("Ship it")] }, at),
    entry("attachment", null, at, { attachment: { type: "queued_command", prompt: "Include a test" } }),
    entry("assistant", { id: "a1", usage: { output_tokens: 2 }, content: [content("Looking.")] }),
    entry("assistant", { id: "a1", usage: { output_tokens: 8 }, content: [tool("b", "Bash", { command: "npm test\nnpm run lint" })] }),
    entry("assistant", { id: "a1", usage: { output_tokens: 8 }, content: [tool("b", "Bash", { command: "npm test\nnpm run lint" })] }),
    entry("user", { content: [{ type: "tool_result", content: "ignored" }] }),
    entry("assistant", { id: "a2", usage: { output_tokens: 6, input_tokens: 90, cache_read_input_tokens: 10 },
      content: [tool("e", "Edit", { file_path: "src/app.js" }), content(md)] }),
    entry("system", null, done, { subtype: "turn_duration", durationMs: 4700 }),
    entry("assistant", { id: "child", content: [content("Private child")] }, done, { isSidechain: true }),
  ]);
  file(".cache/over9k/agents/t9.json", JSON.stringify({ transcript: "/stale" }));
  const got = read("claude-code", { pid });
  const [prompt] = got.prompts;
  assert.deepEqual([prompt.text, prompt.at, prompt.done, prompt.tokens, got.context], ["Ship it", at, done, 14, 100]);
  assert.deepEqual(prompt.also, [{ at, text: "Include a test" }]);
  assert.equal(prompt.reply, md);
  assert.deepEqual(prompt.commands, ["npm test\nnpm run lint"]);
  assert.deepEqual(prompt.edits, ["src/app.js"]);
  assert.equal(prompt.duration, 4700);
  assert.deepEqual(read("claude-code", { pid }, got.version), { same: true });
  fs.appendFileSync(transcript, "{unfinished");
  assert.equal(read("claude-code", { pid }, got.version).prompts.length, 1);
  assert.equal(read("claude-code", { pid, terminal: "t10" }).note, "No readable session for this agent");
  file(`custom/sessions/${pid}.json`, JSON.stringify({ pid, cwd: home, sessionId: thread, kind: "bg" }));
  assert.ok(read("claude-code", { pid }).note);
});

test("large Claude journals keep a bounded recent history with complete replies", (t) => {
  const { home, read, file, processFor } = setup(t);
  const pid = processFor("claude");
  file(`.claude/sessions/${pid}.json`, JSON.stringify({ pid, cwd: home, sessionId: thread }));
  const first = { type: "user", timestamp: at, message: { content: "Old prompt" } };
  const large = { type: "assistant", timestamp: done, message: { id: "old", content: [content("x".repeat(9 * 1024 * 1024))] } };
  const newest = { type: "user", timestamp: at, message: { content: "Recent prompt" } };
  const answer = { type: "assistant", timestamp: done, message: { id: "new", content: [content(md)] } };
  const log = file(`.claude/projects/slug/${thread}.jsonl`, `${[first, large, newest, answer].map(JSON.stringify).join("\n")}\n`);
  const got = read("claude-code", { pid });
  assert.equal(got.recentBytes, 8 * 1024 * 1024);
  assert.deepEqual(got.prompts.map((p) => [p.text, p.reply]), [["Recent prompt", md]]);
  fs.appendFileSync(log, `${JSON.stringify({ ...answer, message: { id: "new", content: [content("More Markdown")] } })}\n`);
  const next = read("claude-code", { pid }, got.version);
  assert.equal(next.recentBytes, got.recentBytes);
  assert.equal(next.prompts[0].reply, `${md}\n\nMore Markdown`);
});

test("OpenCode reads current and legacy SQLite tables, including current tool parts and WAL updates", (t) => {
  const { read, env } = setup(t);
  const database = path.join(env.HOME, "opencode.db");
  const seed = spawnSync("python3", ["-c", `
import json, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
newuser, newanswer, bash, edit, olduser, oldanswer, oldtext, oldtool, text = json.loads(sys.argv[2])
db.executescript("""
CREATE TABLE session_v2(id, parent_id, directory, time_updated, title, time_archived);
CREATE TABLE session_message(id, session_id, type, seq, time_created, time_updated, data);
CREATE TABLE session_part(message_id, session_id, ordinal, type, call_id, time_created, time_updated, data);
CREATE TABLE session(id, parent_id, directory, time_updated, title, time_archived);
CREATE TABLE message(id, session_id, time_created, time_updated, data);
CREATE TABLE part(id, message_id, session_id, time_created, time_updated, data);
INSERT INTO session_v2 VALUES ('ses_new', NULL, '/workspace', 10, 'Current terminal', NULL), ('ses_child', 'ses_new', '/workspace', 10, 'Current terminal', NULL);
INSERT INTO session VALUES ('ses_old', NULL, '/workspace', 1, 'Current terminal', NULL);
""")
for ident, kind, at, data in [('u','user',1,newuser), ('a','assistant',2,newanswer), ('i','idle',3,{'time': {'created': 1767225605000}})]:
    db.execute('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)', (ident, 'ses_new', kind, at, at, at, json.dumps(data)))
for order, data in enumerate([bash, edit, text, {'type':'reasoning','text':'hidden'}]):
    db.execute('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ('a', 'ses_new', order, data['type'], str(order), 1, 1, json.dumps(data)))
for ident, at, data in [('u',1,olduser), ('a',2,oldanswer)]:
    db.execute('INSERT INTO message VALUES (?, ?, ?, ?, ?)', (ident, 'ses_old', at, at, json.dumps(data)))
for ident, msg, data in [('1','u',oldtext), ('2','u',{'type':'text','text':'skip','synthetic':True}), ('3','a',oldtool), ('4','a',text)]:
    db.execute('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)', (ident,msg,'ses_old',1,1,json.dumps(data)))
db.commit()
`, database, JSON.stringify([
    { text: "Current", time: { created: Date.parse(at) } },
    { content: [], tokens: { input: 10, output: 7, reasoning: 5, cache: { read: 3 } }, time: { completed: Date.parse(done) } },
    { type: "tool", id: "b", name: "shell", state: { status: "completed", input: { command: "node --test" } } },
    { type: "tool", id: "e", name: "apply_patch", state: { status: "completed", input: { patchText: patch } } },
    { role: "user", time: { created: Date.parse(at) } },
    { role: "assistant", parentID: "u", tokens: { output: 3 }, time: { completed: Date.parse(done) } },
    content("Legacy"),
    { type: "tool", callID: "w", tool: "write", state: { status: "completed", input: { filePath: "legacy.js" } } },
    content(md),
  ])], { encoding: "utf8" });
  assert.equal(seed.status, 0, seed.stderr);
  const config = { XDG_DATA_HOME: env.HOME, HERDR_USAGE_OPENCODE_DB: database };
  const current = read("opencode", { session: "ses_new" }, "", config);
  assert.deepEqual([current.prompts[0].text, current.prompts[0].reply, current.prompts[0].tokens, current.context], ["Current", md, 12, 13]);
  assert.deepEqual(current.prompts[0].commands, ["node --test"]);
  assert.deepEqual(current.prompts[0].edits, ["src/app.js"]);
  assert.equal(current.prompts[0].done, done);
  assert.deepEqual(read("opencode", { session: "ses_new" }, current.version, config), { same: true });
  const legacy = read("opencode", { session: "ses_old" }, "", config).prompts[0];
  assert.deepEqual([legacy.text, legacy.reply, legacy.tokens, legacy.edits], ["Legacy", md, 3, ["legacy.js"]]);
  assert.ok(read("opencode", { session: "ses_child" }, "", config).note);
  assert.ok(read("opencode", { session: "ses_other" }, "", config).note);
  assert.equal(read("opencode", { title: "Current terminal", cwd: "/workspace", since: 2 }, "", config).key, current.key);
  assert.ok(read("opencode", { title: "Current terminal", cwd: "/workspace", since: 1 }, "", config).note);
  const walUpdate = spawnSync("python3", ["-B", "-c", `
import json,sqlite3,subprocess,sys
db = sqlite3.connect(sys.argv[1])
db.execute("PRAGMA journal_mode=WAL")
db.execute("UPDATE session_part SET time_updated=8, data=? WHERE type='text'", (json.dumps({'type':'text','text':'New in WAL'}),))
db.commit()
args = json.dumps({'app':'opencode','terminal':'t9','session':'ses_new'})
print(subprocess.check_output(['python3','-I','-B',sys.argv[2],args,sys.argv[3]],text=True))
`, database, reader, current.version], { env: { ...env, ...config }, encoding: "utf8" });
  assert.equal(walUpdate.status, 0, walUpdate.stderr);
  assert.equal(JSON.parse(walUpdate.stdout).prompts[0].reply, "New in WAL");
});

test("OMP uses a session header in its native project directory and rejects ambiguous labels", (t) => {
  const { home, read, jsonl, processFor } = setup(t);
  const pid = processFor("omp");
  const dir = `.omp/agent/sessions/--${home.slice(1).replaceAll("/", "-")}--`;
  const message = (role, text, timestamp, rest = {}) => ({ type: "message", timestamp, message: { role, content: text, ...rest } });
  jsonl(`${dir}/2026-01-01_${thread}.jsonl`, [
    { type: "title", title: "OMP project session" },
    { type: "session", version: 3, id: thread, timestamp: at, cwd: home },
    message("user", "Use OMP", at),
    message("assistant", [
      { type: "toolCall", id: "x", name: "bash", arguments: { command: "node --test" } },
      { type: "toolCall", id: "y", name: "edit", arguments: { path: "omp.js" } },
    ], done, { usage: { output: 11 } }),
    message("toolResult", "not a prompt", done),
    message("assistant", [content(md)], done, { usage: { input: 9, output: 2, cacheRead: 3 } }),
  ]);
  const pi = read("pi", { pid, cwd: home });
  assert.equal(pi.prompts?.[0]?.text, "Use OMP", JSON.stringify(pi));
  const legacyId = "fedcba98-3210-4567-8123-0123456789ab";
  jsonl(`${dir}/other.jsonl`, [
    { type: "session", id: legacyId, cwd: home },
    message("user", "Legacy Pi", at),
  ]);
  assert.ok(read("pi", { pid, cwd: home, session: "a display label" }).note);
  const [prompt] = read("pi", { pid, cwd: home, session: thread }).prompts;
  assert.deepEqual([prompt.reply, prompt.tokens, prompt.done, prompt.commands, prompt.edits], [md, 13, done, ["node --test"], ["omp.js"]]);
  assert.equal(read("pi", { pid, cwd: home, session: legacyId }).prompts[0].text, "Legacy Pi");
});

test("OMP follows a fresh native TTY breadcrumb and rejects a stale one", { skip: process.platform !== "linux" }, (t) => {
  const { env, home, jsonl } = setup(t);
  const first = jsonl("custom/sessions/first.jsonl", [
    { type: "title", title: "OMP breadcrumb session" },
    { type: "session", id: thread, cwd: home },
    { type: "message", id: "early", parentId: null, timestamp: at, message: { role: "user", content: "Filial session" } },
    { type: "message", id: "answer", parentId: "early", timestamp: done, message: { role: "assistant", timestamp: Date.parse(at), content: [content(md)] } },
    { type: "message", id: "discarded", parentId: "early", timestamp: at, activeLeafId: "answer", message: { role: "user", content: "Wrong fork" } },
  ]);
  const check = spawnSync("python3", ["-B", "-c", `
import json,os,pathlib,pty,subprocess,sys
home, transcript, reader = map(pathlib.Path, sys.argv[1:])
exe = home / 'omp'
exe.symlink_to('/usr/bin/sleep')
master, slave = pty.openpty()
env = {**os.environ,'PI_CODING_AGENT_DIR':str(home/'custom')}
agent = subprocess.Popen([exe, '20'], stdin=slave, cwd=home, env=env)
resumed = []
try:
    name = os.ttyname(slave).removeprefix('/dev/').replace('/', '-')
    file = home / 'custom' / 'terminal-sessions' / name
    file.parent.mkdir()
    file.write_text(f'{home}\\n{transcript}\\n')
    def run(pid):
        args = json.dumps({'app':'pi','terminal':'t9','pid':pid,'cwd':str(home)})
        return json.loads(subprocess.check_output(['python3','-I','-B',reader,args]))
    fresh = run(agent.pid)
    os.utime(file, (1, 1))
    stale = run(agent.pid)
    for value in (str(transcript), json.loads(transcript.read_text().splitlines()[1])['id']):
        resumed.append(subprocess.Popen(
            [exe, '-c', 'import time; time.sleep(20)', '--resume', value],
            executable=sys.executable, stdin=slave, cwd=home, env=env,
        ))
    # Exact-ID resume searches the configured session directory.
    by_id = home / 'custom' / 'sessions' / ('--' + str(home).lstrip('/').replace('/', '-') + '--')
    by_id.mkdir()
    (by_id / 'by-id.jsonl').write_bytes(transcript.read_bytes())
    fallback = [run(proc.pid) for proc in resumed]
    file.write_text(f'{home}\\nnever-written.jsonl\\nfresh\\n')
    pending = [run(proc.pid) for proc in resumed]
    print(json.dumps([fresh, stale, fallback, pending]))
finally:
    for proc in [agent, *resumed]:
        proc.terminate()
        proc.wait()
    os.close(master)
    os.close(slave)
`, home, first, reader], { env, encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
  const [fresh, stale, fallback, pending] = JSON.parse(check.stdout);
  assert.deepEqual(fresh.prompts.map((p) => [p.text, p.reply, p.done]), [["Filial session", md, done]]);
  assert.ok(stale.note);
  assert.deepEqual(fallback.map((session) => session.prompts[0].text), ["Filial session", "Filial session"]);
  assert.ok(pending.every((session) => session.note));
});

test("Codex finds a PID-held rollout; handles typed events, full Markdown, token totals and duration", (t) => {
  const { home, read, jsonl, processFor } = setup(t);
  const event = (type, data, timestamp = done) => ({ type: "event_msg", timestamp, payload: { type, ...data } });
  const item = (type, data, timestamp = done) => event("item_completed", { item: { type, ...data } }, timestamp);
  const usage = (total, output) => event("token_count", { info: { total_token_usage: { output_tokens: total }, last_token_usage: { output_tokens: output, input_tokens: 10 } } });
  const rollout = jsonl(`.codex/sessions/2026/01/01/rollout-${thread}.jsonl`, [
    { type: "session_meta", payload: { id: thread, cwd: home, source: "cli" } },
    event("task_started", { turn_id: "1" }, at),
    item("UserMessage", { id: "u", content: [content("Hello")] }, at),
    { type: "response_item", timestamp: at, payload: { type: "message", role: "user", content: [content("Hello", "input_text")] } },
    item("CommandExecution", { id: "command", command: ["/bin/bash", "-lc", "git status\nnpm test"] }),
    { type: "response_item", timestamp: done, payload: { type: "custom_tool_call", name: "apply_patch", call_id: "patch", input: patch } },
    usage(9, 9),
    usage(9, 9),
    item("AgentMessage", { id: "a", phase: "final_answer", content: [content(md, "Text")] }),
    item("AgentMessage", { id: "copy", phase: "final_answer", delivery: "async", content: [content("Async duplicate", "Text")] }),
    { type: "token_usage_record", timestamp: done, payload: { turn_id: "1", turn_token_usage: { output_tokens: 13 } } },
    event("task_complete", { turn_id: "1", duration_ms: 5000 }),
    event("user_message", { message: "Next" }),
    event("agent_message", { message: "Done" }),
    item("FileChange", { id: "file", status: "completed", changes: { "next.js": { type: "update" } } }),
    usage(12, 3),
    event("task_complete", { turn_id: "2" }),
  ]);
  const fd = fs.openSync(rollout, "a");
  const pid = processFor("codex", {}, fd);
  fs.closeSync(fd);
  const got = read("codex", { pid, cwd: home });
  assert.equal(got.prompts.length, 2);
  assert.deepEqual(got.prompts.map((p) => [p.text, p.reply, p.tokens]), [["Hello", md, 13], ["Next", "Done", 3]]);
  assert.deepEqual(got.prompts[0].commands, ["git status\nnpm test"]);
  assert.deepEqual(got.prompts[0].edits, ["src/app.js"]);
  assert.deepEqual(got.prompts[1].edits, ["next.js"]);
  assert.equal(got.prompts[0].done, done);
  assert.equal(got.prompts[0].duration, 5000);
});

test("Codex uses a PID-held writer lock before an ambiguous cwd", (t) => {
  const { home, read, file, jsonl, processFor } = setup(t);
  const other = "fedcba98-3210-4567-8123-0123456789ab";
  const rollout = (id, message) => jsonl(`.codex/sessions/2026/01/01/rollout-${id}.jsonl`, [
    { type: "session_meta", payload: { id, cwd: home, source: "cli" } },
    { type: "event_msg", timestamp: at, payload: { type: "user_message", message } },
  ]);
  const paths = [rollout(thread, "Locked"), rollout(other, "Wrong thread")];
  const db = path.join(home, ".codex", "state_1.sqlite");
  const seed = spawnSync("python3", ["-c", `
import sqlite3,sys
db = sqlite3.connect(sys.argv[1])
db.execute('CREATE TABLE threads(id, rollout_path, source, cwd, archived)')
for path in sys.argv[3:]:
    db.execute('INSERT INTO threads VALUES (?, ?, ?, ?, 0)', (path[-42:-6], path, 'cli', sys.argv[2]))
db.commit()
`, db, home, ...paths], { encoding: "utf8" });
  assert.equal(seed.status, 0, seed.stderr);
  const pid = processFor("codex");
  assert.ok(read("codex", { pid, cwd: home }).note);
  const lock = fs.openSync(file(`.codex/thread-writer-locks/${thread}.lock`, ""), "r+");
  const owner = processFor("codex", {}, lock);
  fs.closeSync(lock);
  assert.equal(read("codex", { pid: owner, cwd: home }).prompts[0].text, "Locked");
});
