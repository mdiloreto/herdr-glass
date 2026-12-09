const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const sourceMod = path.resolve(__dirname, "../mods/web-browser");
const COLORS = {
  background: "#111", popover: "#181818", hover: "#262626", selected: "#333",
  border: "#444", foreground: "#eee", muted: "#aaa", dim: "#777", accent: "#78a9ff",
};
const BUILDERS = [
  "size", "size_full", "h_full", "w_full", "w", "h", "flex", "flex_1", "flex_none", "min_w", "min_h",
  "items_center", "gap", "p", "px", "py", "pt", "pb", "mx", "mt", "rounded", "bg",
  "border_1", "border_b", "border_t", "border_color", "text_size", "text_color", "text_right",
  "truncate", "font_semibold", "overflow_hidden", "overflow_y_scrollbar", "cursor_pointer",
  "cursor_text", "relative", "absolute", "inset_0", "scrollable", "selectable", "track_scroll",
];

const LSOF = [
  "p843",
  "cSpotify",
  "f222",
  "n*:57621",
  "p38951",
  "cpython3.13",
  "f3",
  "n127.0.0.1:47811",
  "p39352",
  "cterminal-browser",
  "f31",
  "n127.0.0.1:54542",
  "p39381",
  "cnative-scroll-helper",
  "f31",
  "n127.0.0.1:54542",
  "p69128",
  "cpython3.13",
  "f8",
  "n[::1]:9090",
  "f9",
  "n127.0.0.1:9090",
  "p91511",
  "copencode",
  "f7",
  "n127.0.0.1:49374",
  "",
].join("\n");
const SS = [
  'LISTEN 0      512                                 127.0.0.1:42305 0.0.0.0:* users:(("claude",pid=2197027,fd=38))',
  'LISTEN 0      4096                                127.0.0.1:8642  0.0.0.0:*',
  'LISTEN 0      511                            192.168.88.251:8807  0.0.0.0:* users:(("node-MainThread",pid=2893902,fd=21))',
  'LISTEN 0      5                                   127.0.0.1:47812 0.0.0.0:* users:(("python3",pid=1438010,fd=3))',
  'LISTEN 0      511                            192.168.88.251:3105  0.0.0.0:* users:(("next-server (v1",pid=1128,fd=21))',
  'LISTEN 0      4096                                127.0.0.1:43681 0.0.0.0:* users:(("agy",pid=1868814,fd=11))',
  "",
].join("\n");
const BROWSER = "/home/test/.local/bin/terminal-browser";

function element(kind) {
  const node = { kind, id: null, text: [], children: [], props: {}, handlers: {} };
  const api = {
    node,
    id(value) { node.id = value; return api; },
    child(child) {
      if (typeof child === "string") node.text.push(child);
      else if (child != null && child !== false) node.children.push(child);
      return api;
    },
    children(children) { for (const child of children) api.child(child); return api; },
    when(condition, draw) { if (condition) draw(api); return api; },
    on_click(handler) { node.handlers.click = handler; return api; },
    hover() { return api; },
  };
  for (const method of BUILDERS) api[method] = (value) => { node.props[method] = value ?? true; return api; };
  return api;
}

function nodes(tree) {
  if (!tree || typeof tree === "string") return [];
  const node = tree.node ?? tree;
  return [node, ...node.children.flatMap(nodes)];
}
function byId(tree, id) { return nodes(tree).find((node) => node.id === id); }
function visible(tree) { return nodes(tree).flatMap((node) => node.text); }

function makeCx() {
  const cx = {
    pending: [], notified: 0, timers: [],
    spawn(task) {
      const promise = Promise.resolve().then(() => task(cx));
      cx.pending.push(promise);
      return promise;
    },
    notify() { cx.notified++; },
    timer: { after(ms, fn) { cx.timers.push({ ms, fn }); } },
  };
  return cx;
}

function install(overrides = {}) {
  const state = {
    props: {},
    layout: null,
    platform: "linux",
    spaces: [{ id: "space-1", active: true, folder: "/repo", machine: null }],
    panes: [{ pane: "pane-term", tab: "tab-1", terminal: "term-1", cwd: "/repo", focused: true }],
    focused: { tab: "tab-1", pane: "pane-term", cwd: "/repo" },
    terminals: [],
    checking: false,
    runs: [],
    notifications: [],
    execCalls: [],
    execHandler: null,
    shared: {},
    setSharedCalls: [],
    nextCommand: null,
    ...overrides,
  };
  globalThis.__herdr = {
    theme: () => COLORS,
    spaces: () => state.spaces,
    panes: () => state.panes,
    focused: () => state.focused,
    terminals: () => state.terminals,
    window: () => ({ platform: state.platform }),
    checking: () => state.checking,
    props: () => (typeof state.props === "function" ? state.props() : (state.props ?? {})),
    layout: () => state.layout,
    nextCommand: () => {
      if (typeof state.nextCommand === "function") return state.nextCommand();
      return new Promise(() => {});
    },
    shared: (key) => {
      if (typeof state.shared === "function") return state.shared(key);
      if (state.shared && typeof state.shared === "object") return state.shared[key];
      return undefined;
    },
    setShared: (key, value) => {
      state.setSharedCalls.push({ key, value });
      if (state.shared && typeof state.shared === "object" && !Array.isArray(state.shared)) {
        state.shared[key] = value;
      }
    },
    notify: (note) => { state.notifications.push(note); },
    run: (action, payload) => { state.runs.push({ action, payload }); },
    exec: async (cmd, args, opts) => {
      state.execCalls.push({ cmd, args, opts });
      if (state.execHandler) {
        const res = await state.execHandler(cmd, args, opts);
        if (res) return res;
      }
      if (cmd === "sh" && args[1]?.startsWith("command -v terminal-browser")) {
        return { code: 0, stdout: `${BROWSER}\n`, stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected exec" };
    },
  };
  return state;
}

let Mod, handleLink, root;
before(async () => {
  globalThis.__kit = {
    View: class {},
    element,
    InputState: {
      new() {
        const listeners = {};
        return {
          _value: "",
          focused: false,
          on(event, fn) { listeners[event] = fn; },
          emit(event, cx) { listeners[event]?.({}, cx); },
          focus() { this.focused = true; },
          value() { return this._value; },
          set_value(v) { this._value = v; },
        };
      },
    },
  };
  root = await fs.mkdtemp(path.join(os.tmpdir(), "web-browser-test-"));
  await fs.writeFile(path.join(root, "package.json"), '{"type":"module"}');
  const packages = {
    "gpui-kit": 'export const View = globalThis.__kit.View; export const div = () => globalThis.__kit.element("div");',
    "gpui-base": [
      'export const h_flex = () => globalThis.__kit.element("h_flex");',
      'export const v_flex = () => globalThis.__kit.element("v_flex");',
      'export const InputState = globalThis.__kit.InputState;',
      'export const Input = { new: () => globalThis.__kit.element("Input") };',
    ].join("\n"),
    herdr: [
      "theme", "spaces", "panes", "focused", "exec", "checking", "run", "notify", "terminals",
      "props", "layout", "nextCommand", "shared", "setShared", "window",
    ].map((name) => `export const ${name} = (...args) => globalThis.__herdr.${name}(...args);`).join("\n"),
  };
  for (const [name, content] of Object.entries(packages)) {
    const dir = path.join(root, "node_modules", name);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ type: "module", main: "index.js" }));
    await fs.writeFile(path.join(dir, "index.js"), content);
  }
  const target = path.join(root, "mod");
  await fs.mkdir(target);
  for (const file of ["main.js", "open.js", "link.js"]) {
    await fs.copyFile(path.join(sourceMod, file), path.join(target, file));
  }
  Mod = (await import(pathToFileURL(path.join(target, "main.js")))).default;
  ({ handleLink } = await import(pathToFileURL(path.join(target, "link.js"))));
});
after(async () => { if (root) await fs.rm(root, { recursive: true, force: true }); });

async function panel(state) {
  const mod = new Mod(), cx = makeCx();
  mod.init({}, cx);
  cx.pending.length = 0; // The panel's command listener lives until the view closes.
  mod.render(cx);
  await Promise.all(cx.pending);
  const tree = mod.render(cx);
  return { mod, cx, tree };
}

test("local panel lists loopback servers once and hides internals", async () => {
  const state = install({
    execHandler: async (cmd, args, opts) => {
      if (cmd !== "lsof") return null;
      assert.deepEqual(args, ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"]);
      assert.deepEqual(opts, { timeout: 5000 });
      return { code: 0, stdout: LSOF, stderr: "" };
    },
  });
  const { tree } = await panel(state);
  const list = byId(tree, "web-ports");
  assert.ok(list, "ports list rendered");

  assert.equal(state.execCalls.length, 1);
  assert.equal(state.execCalls[0].cmd, "lsof");
  assert.deepEqual(state.execCalls[0].args, ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"]);
  assert.deepEqual(
    list.children.map((el) => visible(el.node).join(" ")),
    [":9090 python3.13 Terminal Laptop", ":47811 python3.13 Terminal Laptop"],
  );
});

test("remote panel keeps non-loopback hosts and hides agent and unroutable sockets", async () => {
  const state = install({
    spaces: [{ id: "space-remote", active: true, folder: "/srv", machine: "linux" }],
    execHandler: async (cmd, args, opts) => {
      if (cmd !== "ss") return null;
      assert.deepEqual(args, ["-Hltnp"]);
      assert.equal(opts?.on, "linux");
      return { code: 0, stdout: SS, stderr: "" };
    },
  });
  const { tree } = await panel(state);
  const rows = byId(tree, "web-ports").children.map((el) => visible(el.node));

  assert.equal(state.execCalls.length, 1);
  assert.equal(state.execCalls[0].cmd, "ss");
  assert.deepEqual(state.execCalls[0].args, ["-Hltnp"]);
  assert.equal(state.execCalls[0].opts?.on, "linux");
  assert.deepEqual(rows.map((row) => row[0]), [":3105", ":8807", ":47812"]);
  assert.deepEqual(rows[0], [":3105", "next-server (v1", "192.168.88.251", "Terminal", "Laptop"]);
  assert.deepEqual(rows[1], [":8807", "node-MainThread", "192.168.88.251", "Terminal", "Laptop"]);
  assert.deepEqual(rows[2], [":47812", "python3", "Terminal", "Laptop"]);
  assert.ok(!rows.some((row) => row[0] === ":8642"));
  assert.ok(!visible(tree).includes("claude"));
  assert.ok(!visible(tree).includes("agy"));
});

test("clicking a loopback port splits a terminal browser beside the focused terminal", async () => {
  const state = install({
    execHandler: async (cmd) => {
      if (cmd !== "lsof") return null;
      return { code: 0, stdout: LSOF, stderr: "" };
    },
  });
  const { cx, tree } = await panel(state);

  byId(tree, "web-port-47811-terminal").handlers.click({}, cx);
  await cx.pending.at(-1);

  assert.deepEqual(state.runs, [{
    action: "pane.split",
    payload: {
      direction: "right",
      pane: "pane-term",
      argv: ["env", "-u", "TERM_PROGRAM", "PIXEL_SKIP_GRAPHICS_CHECK=1", BROWSER, "open", "http://localhost:47811/"],
    },
  }]);
});

test("a remote click without terminal-browser warns and does not split", async () => {
  const state = install({
    spaces: [{ id: "space-remote", active: true, folder: "/srv", machine: "linux" }],
    execHandler: async (cmd, args, opts) => {
      if (cmd === "ss") return { code: 0, stdout: SS, stderr: "" };
      if (cmd === "sh") {
        assert.equal(args[0], "-c");
        assert.match(args[1], /^command -v terminal-browser/);
        assert.equal(opts?.on, "linux");
        return { code: 1, stdout: "", stderr: "" };
      }
      return null;
    },
  });
  const { cx, tree } = await panel(state);

  byId(tree, "web-port-8807-terminal").handlers.click({}, cx);
  await cx.pending.at(-1);

  assert.deepEqual(state.runs, []);
  assert.equal(state.notifications.length, 1);
  assert.equal(state.notifications[0].level, "warning");
  assert.match(state.notifications[0].body, /https:\/\/terminal-browser\.sh\/install/);
  assert.match(state.notifications[0].body, /click Laptop/);
  assert.ok(state.execCalls.some((call) =>
    call.cmd === "sh" && call.opts?.on === "linux" &&
    call.args[0] === "-c" && call.args[1].startsWith("command -v terminal-browser")));
});

test("URL box normalizes a port and rejects text", async () => {
  const state = install();
  const mod = new Mod(), cx = makeCx();
  mod.init({}, cx);

  mod.url.set_value("3000");
  mod.url.emit("submit", cx);
  await cx.pending.at(-1);

  assert.deepEqual(state.runs, [{
    action: "pane.split",
    payload: {
      direction: "right",
      pane: "pane-term",
      argv: ["env", "-u", "TERM_PROGRAM", "PIXEL_SKIP_GRAPHICS_CHECK=1", BROWSER, "open", "http://localhost:3000/"],
    },
  }]);

  state.runs.length = 0;
  mod.url.set_value("not a url");
  mod.url.emit("submit", cx);
  await cx.pending.at(-1);

  assert.deepEqual(state.runs, []);
  assert.equal(state.notifications.length, 1);
  assert.equal(state.notifications[0].level, "warning");

  const odd = "http://localhost:3000/?a=1&b=$(id);x`id`";
  mod.url.set_value(odd);
  mod.url.emit("submit", cx);
  await cx.pending.at(-1);
  assert.equal(state.runs[0].payload.argv.at(-1), odd, "the URL stays one argv word");
});

test("a short process name is not hidden as a prefix of a hidden one", async () => {
  const state = install({
    execHandler: async (cmd) => cmd === "lsof"
      ? { code: 0, stdout: "p1\ncc\nf3\nn127.0.0.1:4000\np2\ncterminal-\nf4\nn127.0.0.1:4001\n", stderr: "" }
      : null,
  });
  const { tree } = await panel(state);
  assert.deepEqual(byId(tree, "web-ports").children.map((el) => visible(el.node).join(" ")), [":4000 c Terminal Laptop"]);
});

test("an existing terminal-browser in the tab gets a new tab, not a split", async () => {
  const state = install({
    panes: [
      { pane: "pane-term", tab: "tab-1", terminal: "term-1", cwd: "/repo", focused: true },
      { pane: "pane-browser", tab: "tab-1", terminal: "term-2", cwd: "/repo", focused: false },
    ],
    terminals: [
      { address: "term-1", foreground: { name: "zsh", pid: 1 } },
      {
        address: "term-2",
        argv: ["env", "-u", "TERM_PROGRAM", "PIXEL_SKIP_GRAPHICS_CHECK=1", BROWSER, "open", "http://localhost:3000/"],
        pid: 4242,
        foreground: { name: "pixel", argv: ["/home/test/.local/share/terminal-browser/pixel"], pid: 4243 },
      },
    ],
    execHandler: async (cmd, args) => {
      if (cmd === "ps") {
        if (args.at(-1) === "4243") return { code: 0, stdout: "?\n", stderr: "" };
        assert.deepEqual(args, ["-o", "tty=", "-p", "4242"]);
        return { code: 0, stdout: "ttys027\n", stderr: "" };
      }
      if (cmd === "env" && args.includes("ls")) {
        return {
          code: 0,
          stdout: JSON.stringify({ browsers: [{ key: "b1", tty: "/dev/ttys027" }] }),
          stderr: "",
        };
      }
      if (cmd === "env" && args.includes("action")) {
        return { code: 0, stdout: "{}", stderr: "" };
      }
      return null;
    },
  });
  const mod = new Mod(), cx = makeCx();
  mod.init({}, cx);

  mod.url.set_value("http://127.0.0.1:3000/");
  mod.url.emit("submit", cx);
  await cx.pending.at(-1);

  assert.deepEqual(state.runs, [{ action: "pane.focus", payload: { pane: "pane-browser" } }]);
  assert.ok(!state.runs.some((run) => run.action === "pane.split"));

  const action = state.execCalls.find((call) => call.cmd === "env" && call.args.includes("action"));
  assert.deepEqual(action.args, [
    "-u", "TERM_PROGRAM", BROWSER, "action", "--browser", "b1", "--",
    "tab", "new", "http://127.0.0.1:3000/",
  ]);
});

test("a reused browser that can't take focus still gets no second split", async () => {
  const state = install({
    panes: [
      { pane: "pane-term", tab: "tab-1", terminal: "term-1", cwd: "/repo", focused: true },
      { pane: "pane-browser", tab: "tab-1", terminal: "term-2", cwd: "/repo", focused: false },
    ],
    terminals: [
      { address: "term-1", foreground: { name: "zsh", pid: 1 } },
      { address: "term-2", foreground: { name: "terminal-browse", pid: 4242 } },
    ],
    execHandler: async (cmd, args) => {
      if (cmd === "ps") return { code: 0, stdout: "ttys027\n", stderr: "" };
      if (cmd === "env" && args.includes("ls")) {
        return {
          code: 0,
          stdout: JSON.stringify({ browsers: [{ key: "b1", tty: "/dev/ttys027" }] }),
          stderr: "",
        };
      }
      if (cmd === "env" && args.includes("action")) return { code: 0, stdout: "{}", stderr: "" };
      return null;
    },
  });
  globalThis.__herdr.run = (action, payload) => {
    state.runs.push({ action, payload });
    if (action === "pane.focus") throw new Error("no focus");
  };
  const mod = new Mod(), cx = makeCx();
  mod.init({}, cx);

  mod.url.set_value("3000");
  mod.url.emit("submit", cx);
  await cx.pending.at(-1);

  assert.deepEqual(state.runs.map((run) => run.action), ["pane.focus"]);
});

test("handleLink passes files and unknown panes and handles loopback URLs", async () => {
  const state = install();

  assert.equal(await handleLink({
    link: { kind: "file", raw: "README.md" },
    source: { pane: "pane-term", machine: null, tab: "tab-1" },
  }), "pass");
  assert.equal(await handleLink({
    link: { kind: "url", raw: "http://127.0.0.1:47811/" },
    source: { pane: "gone", machine: null, tab: "tab-1" },
  }), "pass");
  assert.deepEqual(state.runs, []);

  assert.equal(await handleLink({
    link: { kind: "url", raw: "http://127.0.0.1:47811/" },
    source: { pane: "pane-term", machine: null, tab: "tab-1" },
  }), "handled");

  assert.deepEqual(state.runs, [{
    action: "pane.split",
    payload: {
      direction: "right",
      pane: "pane-term",
      argv: ["env", "-u", "TERM_PROGRAM", "PIXEL_SKIP_GRAPHICS_CHECK=1", BROWSER, "open", "http://127.0.0.1:47811/"],
    },
  }]);
});

test("checking mode renders without querying ports", async () => {
  const state = install({ checking: true });
  const mod = new Mod(), cx = makeCx();
  mod.init({}, cx);
  const tree = mod.render(cx);

  assert.ok(byId(tree, "web-browser"));
  assert.equal(state.execCalls.length, 0);
  assert.equal(state.runs.length, 0);
});

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

test("handleLink opens a public URL in Terminal when unarmed", async () => {
  const state = install();
  assert.equal(await handleLink({
    link: { kind: "url", raw: "https://example.com/" },
    source: { pane: "pane-term", machine: null, tab: "tab-1" },
  }), "handled");
  assert.deepEqual(state.runs, [{
    action: "pane.split",
    payload: {
      direction: "right",
      pane: "pane-term",
      argv: ["env", "-u", "TERM_PROGRAM", "PIXEL_SKIP_GRAPHICS_CHECK=1", BROWSER, "open", "https://example.com/"],
    },
  }]);
  assert.deepEqual(state.setSharedCalls, []);
});

test("handleLink passes a public URL whose source pane is unknown", async () => {
  const state = install();
  assert.equal(await handleLink({
    link: { kind: "url", raw: "https://example.com/" },
    source: { pane: "gone", machine: null, tab: "tab-1" },
  }), "pass");
  assert.deepEqual(state.runs, []);
  assert.deepEqual(state.execCalls, []);
});

test("handleLink uses a future arm to open a public URL in terminal-browser", async () => {
  const future = Date.now() + 10000;
  const state = install({ shared: () => future });
  assert.equal(await handleLink({
    link: { kind: "url", raw: "https://example.com/" },
    source: { pane: "pane-term", machine: null, tab: "tab-1" },
  }), "handled");
  assert.deepEqual(state.runs, [{
    action: "pane.split",
    payload: {
      direction: "right",
      pane: "pane-term",
      argv: ["env", "-u", "TERM_PROGRAM", "PIXEL_SKIP_GRAPHICS_CHECK=1", BROWSER, "open", "https://example.com/"],
    },
  }]);
  assert.deepEqual(state.setSharedCalls, [{ key: "web-browser.armed-until", value: 0 }]);
});

test("hosts that only look like loopback open on Laptop from a remote machine", async () => {
  const state = install({
    shared: { "web-browser.armed-until": { mode: "laptop", until: Date.now() + 10000 } },
    execHandler: async (cmd) => (cmd === "xdg-open" ? { code: 0, stdout: "", stderr: "" } : null),
  });
  for (const raw of ["http://localhost.evil.com/", "http://localhost@evil.com/", "http://127.0.0.1.evil.com/"]) {
    state.shared["web-browser.armed-until"] = { mode: "laptop", until: Date.now() + 10000 };
    assert.equal(await handleLink({
      link: { kind: "url", raw },
      source: { pane: null, terminal: "term-1", machine: "linux", tab: "tab-1" },
    }), "handled", raw);
  }
  assert.deepEqual(state.execCalls.map((call) => [call.cmd, ...call.args]), [
    ["xdg-open", "http://localhost.evil.com/"],
    ["xdg-open", "http://localhost@evil.com/"],
    ["xdg-open", "http://127.0.0.1.evil.com/"],
  ]);
  assert.deepEqual(state.notifications, []);
});

test("a loopback click while armed uses the arm up", async () => {
  const state = install({ shared: { "web-browser.armed-until": Date.now() + 10000 } });
  assert.equal(await handleLink({
    link: { kind: "url", raw: "http://localhost:3000/" },
    source: { pane: "pane-term", machine: null, tab: "tab-1" },
  }), "handled");
  assert.deepEqual(state.setSharedCalls, [{ key: "web-browser.armed-until", value: 0 }]);
});

test("handleLink treats an expired arm as the default and leaves it alone", async () => {
  const state = install({ shared: () => Date.now() - 1000 });
  assert.equal(await handleLink({
    link: { kind: "url", raw: "https://example.com/" },
    source: { pane: "pane-term", machine: null, tab: "tab-1" },
  }), "handled");
  assert.deepEqual(state.runs.map((run) => run.action), ["pane.split"]);
  assert.deepEqual(state.setSharedCalls, []);
});

test("daemon arms the next link, notifies once, renders its element, and runs no exec", async () => {
  let ncalls = 0;
  const state = install({
    props: () => ({ daemon: true }),
    nextCommand: () => (ncalls++ === 0 ? Promise.resolve("arm") : new Promise(() => {})),
  });
  const mod = new Mod(), cx = makeCx();
  mod.init({}, cx);
  await settle();
  const tree = mod.render(cx);

  const armed = state.shared["web-browser.armed-until"];
  assert.equal(armed?.mode, "laptop");
  assert.ok(armed.until > Date.now(), "arm is in the future");
  assert.ok(armed.until <= Date.now() + 30001, "arm is about 30s ahead");
  assert.equal(state.notifications.length, 1);
  assert.equal(state.notifications[0].title, "Web");
  assert.equal(state.notifications[0].level, "info");
  assert.ok(byId(tree, "web-browser-daemon"), "daemon element rendered");
  assert.equal(state.execCalls.length, 0);
});

test("a Linux laptop can discover listeners with ss when lsof is unavailable", async () => {
  const state = install({
    execHandler: async (cmd, _args, opts) => {
      assert.equal(opts?.on, undefined);
      if (cmd === "lsof") throw new Error("lsof: No such file or directory");
      if (cmd === "ss") return { code: 0, stdout: SS, stderr: "" };
    },
  });
  const { tree } = await panel(state);
  assert.ok(byId(tree, "web-port-47812"), "the local ss listener is visible");
});

test("a remote Mac can discover listeners with lsof when ss is unavailable", async () => {
  const state = install({
    spaces: [{ id: "space-1", active: true, machine: "remote-mac" }],
    execHandler: async (cmd, _args, opts) => {
      assert.equal(opts?.on, "remote-mac");
      if (cmd === "ss") return { code: 127, stdout: "", stderr: "ss: command not found" };
      if (cmd === "lsof") return { code: 0, stdout: LSOF, stderr: "" };
    },
  });
  const { tree } = await panel(state);
  assert.ok(byId(tree, "web-port-47811"), "the remote lsof listener is visible");
});

test("Laptop actions use the laptop browser and never reinterpret remote localhost", async () => {
  const state = install({
    spaces: [{ id: "space-1", active: true, machine: "linux" }],
    execHandler: async (cmd) => cmd === "ss" ? { code: 0, stdout: SS, stderr: "" } : null,
  });
  const { mod, cx, tree } = await panel(state);
  const opened = [];
  cx.open_url = (url) => opened.push(url);
  for (const id of ["web-url", "web-port-47812", "web-port-8807"]) {
    assert.ok(visible(byId(tree, id)).includes("Terminal"));
    assert.ok(visible(byId(tree, id)).includes("Laptop"));
  }

  byId(tree, "web-port-47812-laptop").handlers.click({}, cx);
  byId(tree, "web-port-8807-laptop").handlers.click({}, cx);
  mod.url.set_value("example.com");
  byId(tree, "web-url-laptop").handlers.click({}, cx);
  await Promise.all(cx.pending);

  assert.deepEqual(opened, ["http://192.168.88.251:8807/", "https://example.com"]);
  assert.match(state.notifications[0].body, /forward.*local space/i);
  assert.deepEqual(state.runs, []);
});

test("a rendered listener cannot open on a different tab or machine", async () => {
  const state = install({
    execHandler: async (cmd) => cmd === "lsof" ? { code: 0, stdout: LSOF, stderr: "" } : null,
  });
  const { mod, cx, tree } = await panel(state);
  state.spaces = [{ id: "space-remote", active: true, machine: "linux" }];
  state.focused = { tab: "tab-remote", space: "space-remote", pane: "pane-remote" };
  state.panes = [{ pane: "pane-remote", tab: "tab-remote", terminal: "remote-term" }];
  const next = mod.render(cx);
  assert.ok(!byId(next, "web-port-47811"), "old rows disappear during discovery");
  byId(tree, "web-port-47811-terminal").handlers.click({}, cx);
  await Promise.all(cx.pending);
  assert.deepEqual(state.runs, []);
});

test("the daemon owns arm commands, and Laptop arm is visible, one-shot and expiring", async () => {
  const commands = [];
  const state = install({
    nextCommand: () => new Promise((resolve) => commands.push(resolve)),
    execHandler: async (cmd) => cmd === "xdg-open" ? { code: 0, stdout: "", stderr: "" } : null,
  });
  const view = new Mod(), viewCx = makeCx();
  view.init({}, viewCx);
  await settle();
  commands.shift()("arm-laptop");
  await settle();
  assert.deepEqual(state.setSharedCalls, [], "the visible view never arms links");

  state.props = { daemon: true };
  const daemon = new Mod(), daemonCx = makeCx();
  daemon.init({}, daemonCx);
  await settle();
  commands.pop()("arm-laptop");
  await settle();
  assert.match(visible(byId(view.render(viewCx), "web-armed")).join(" "), /Laptop/);

  const source = { pane: "pane-term", machine: null, tab: "tab-1" };
  assert.equal(await handleLink({ link: { kind: "url", raw: "https://example.com/" }, source }), "handled");
  assert.ok(!byId(view.render(viewCx), "web-armed"));
  assert.equal(await handleLink({ link: { kind: "url", raw: "https://example.com/" }, source }), "handled");
  assert.deepEqual(state.runs.map((run) => run.action), ["pane.split"], "the spent arm falls back to Terminal");
  assert.deepEqual(state.execCalls.find((call) => call.cmd === "xdg-open"), {
    cmd: "xdg-open", args: ["https://example.com/"], opts: { timeout: 5000 },
  });

  commands.pop()("arm-terminal");
  await settle();
  assert.match(visible(byId(view.render(viewCx), "web-armed")).join(" "), /Terminal/);
  const expiry = daemonCx.timers.at(-1);
  assert.equal(expiry.ms, 30000);
  expiry.fn(daemonCx);
  assert.ok(!byId(view.render(viewCx), "web-armed"));
});

test("a Laptop-arm click never opens another machine's loopback on the laptop", async () => {
  const state = install({
    spaces: [{ id: "remote", active: false, machine: "linux", tabs: [{ id: "tab-1" }] }],
    shared: { "web-browser.armed-until": { mode: "laptop", until: Date.now() + 10000 } },
  });
  const source = { pane: "pane-term", machine: "linux", space: "remote", tab: "tab-1" };
  assert.equal(await handleLink({ link: { kind: "url", url: "http://127.0.0.2:5173/" }, source }), "handled");
  assert.deepEqual(state.execCalls, []);
  assert.deepEqual(state.runs, []);
  assert.match(state.notifications[0].body, /forward.*local space/i);
});

test("the Laptop button opens a forwarded URL entered in a local space", async () => {
  const state = install({ checking: true });
  const { mod, cx, tree } = await panel(state);
  const opened = [];
  cx.open_url = (url) => opened.push(url);
  mod.url.set_value("localhost:8080/project");
  byId(tree, "web-url-laptop").handlers.click({}, cx);
  await Promise.all(cx.pending);
  assert.deepEqual(opened, ["http://localhost:8080/project"]);
  assert.deepEqual(state.runs, []);
});

test("a clicked terminal link opens beside its source pane on its own machine", async () => {
  const state = install({
    spaces: [
      { id: "space-1", active: true, machine: null, tabs: [{ id: "tab-1" }] },
      { id: "linux/space-2", machine: "linux", tabs: [{ id: "linux/tab-2" }] },
    ],
    panes: [
      { pane: "pane-term", tab: "tab-1", terminal: "term-1" },
      { pane: "linux/pane-2", tab: "linux/tab-2", terminal: "linux/term-2" },
    ],
  });
  const source = { pane: "linux/pane-2", tab: "linux/tab-2", terminal: "linux/term-2", space: "linux/space-2", machine: "linux" };
  assert.equal(await handleLink({ link: { kind: "url", raw: "http://127.1:5173/" }, source }), "handled");
  assert.equal(state.execCalls.find((call) => call.cmd === "sh").opts.on, "linux");
  assert.equal(state.runs[0].payload.pane, "linux/pane-2");
});

test("closing the source pane during browser lookup cannot split another pane", async () => {
  const state = install();
  state.execHandler = async (cmd) => {
    if (cmd !== "sh") return null;
    state.panes = [{ pane: "replacement", tab: "tab-1", terminal: "other-terminal" }];
    state.focused.pane = "replacement";
    return { code: 0, stdout: BROWSER, stderr: "" };
  };
  const source = { pane: "pane-term", tab: "tab-1", machine: null };
  assert.equal(await handleLink({ link: { kind: "url", raw: "http://localhost:5173/" }, source }), "handled");
  assert.deepEqual(state.runs, []);
});

test("open-laptop is panel-owned and uses only its current in-memory input", async () => {
  const commands = [];
  const state = install({ nextCommand: () => new Promise((resolve) => commands.push(resolve)) });
  const view = new Mod(), viewCx = makeCx();
  const opened = [], daemonOpened = [];
  viewCx.open_url = (url) => opened.push(url);
  view.init({}, viewCx);
  await settle();
  view.render(viewCx);
  state.props = { daemon: true };
  const daemon = new Mod(), daemonCx = makeCx();
  daemonCx.open_url = (url) => daemonOpened.push(url);
  daemon.init({}, daemonCx);
  await settle();

  const url = "https://example.com/?ticket=example";
  view.url.set_value(url);
  view.url.emit("change", viewCx);
  commands.pop()("open-laptop");
  await settle();
  assert.deepEqual(daemonOpened, [], "daemon ignores open-laptop");
  commands.shift()("open-laptop");
  await settle();
  state.layout = { children: [{ id: "panel", children: [{ id: "panel-body", active: "files" }] }] };
  commands.pop()("open-laptop");
  await settle();
  view.close();
  commands.pop()("open-laptop");
  await settle();

  assert.deepEqual(opened, [url]);
  assert.deepEqual(state.setSharedCalls, []);
});

test("a Laptop arm uses a layout terminal link without requiring a model pane", async () => {
  const state = install({
    shared: { "web-browser.armed-until": { mode: "laptop", until: Date.now() + 10000 } },
    execHandler: async (cmd) => cmd === "xdg-open" ? { code: 0, stdout: "", stderr: "" } : null,
  });
  const source = { pane: null, machine: null, terminal: "layout-terminal", space: null, tab: null };
  const link = { kind: "url", url: "http://localhost:5173/" };
  assert.equal(await handleLink({ link, source }), "handled");
  assert.equal(await handleLink({ link, source }), "pass");
  assert.equal(state.execCalls.filter((call) => call.cmd === "xdg-open").length, 1);
});

test("remote layout terminal loopback is consumed with a forwarding hint, even without an arm", async () => {
  const state = install();
  const source = { pane: null, machine: "remote", terminal: "remote/layout-terminal", space: null, tab: null };
  const link = { kind: "url", url: "http://localhost:5173/" };
  assert.equal(await handleLink({ link, source }), "handled");
  state.shared["web-browser.armed-until"] = { mode: "laptop", until: Date.now() + 10000 };
  assert.equal(await handleLink({ link, source }), "handled");
  assert.equal(state.shared["web-browser.armed-until"], 0);
  assert.deepEqual(state.execCalls, []);
  assert.deepEqual(state.runs, []);
  for (const hint of state.notifications) assert.match(hint.body, /SSH.*local space/i);
});

test("a failed browser lookup reports transport trouble without install advice", async () => {
  const state = install({
    spaces: [{ id: "space-1", active: true, machine: "linux" }],
    execHandler: async (cmd) => {
      if (cmd === "sh") throw new Error("machine disconnected");
      return null;
    },
  });
  const source = { pane: "pane-term", tab: "tab-1", machine: "linux" };
  assert.equal(await handleLink({ link: { kind: "url", raw: "http://localhost:5173/" }, source }), "handled");
  assert.deepEqual(state.runs, []);
  assert.match(state.notifications[0].body, /machine disconnected/i);
  assert.doesNotMatch(state.notifications[0].body, /install/i);
});

test("an armed Windows link gives PowerShell an encoded literal and runs locally", async () => {
  const state = install({
    platform: "windows",
    shared: { "web-browser.armed-until": { mode: "laptop", until: Date.now() + 10000 } },
    execHandler: async () => ({ code: 0, stdout: "", stderr: "" }),
  });
  const source = { pane: null, machine: "linux", terminal: "linux/layout-terminal", space: null, tab: null };
  const url = "https://example.test/?q='’$(test)&v=%27";
  assert.equal(await handleLink({ link: { kind: "url", url }, source }), "handled");
  const [call] = state.execCalls;
  assert.equal(call.cmd, "powershell.exe");
  assert.deepEqual(call.opts, { timeout: 5000 });
  const literal = call.args.at(-1).match(/^Start-Process -FilePath \(\[uri\]::UnescapeDataString\('([A-Za-z0-9%_.~!*()-]+)'\)\)$/)[1];
  assert.equal(decodeURIComponent(literal), url);
});

test("reuse still matches a legacy env -u TERM_PROGRAM browser pane", async () => {
  const state = install({
    panes: [{ pane: "pane-term", tab: "tab-1", terminal: "term-1", focused: true }, { pane: "pane-browser", tab: "tab-1", terminal: "term-2" }],
    terminals: [{ address: "term-1", foreground: { name: "zsh", pid: 1 } }, { address: "term-2", argv: ["env", "-u", "TERM_PROGRAM", BROWSER, "open", "http://localhost:3000/"], pid: 4242, foreground: { name: "pixel", pid: 4243 } }],
    execHandler: async (cmd, args) => cmd === "ps" ? { code: 0, stdout: "ttys027\n", stderr: "" }
      : cmd === "env" && args.includes("ls") ? { code: 0, stdout: JSON.stringify({ browsers: [{ key: "b1", tty: "/dev/ttys027" }] }), stderr: "" }
      : cmd === "env" && args.includes("action") ? { code: 0, stdout: "{}", stderr: "" } : null,
  });
  const mod = new Mod(), cx = makeCx();
  mod.init({}, cx);
  mod.url.set_value("http://localhost:4000/");
  mod.url.emit("submit", cx);
  await cx.pending.at(-1);
  assert.deepEqual(state.runs, [{ action: "pane.focus", payload: { pane: "pane-browser" } }]);
});
