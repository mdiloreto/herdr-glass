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

let Mod, handleLink, isBrowserTerminal, chooseHarmonicSplit, layoutRects, root;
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
  for (const file of ["main.js", "open.js", "link.js", "grid.js"]) {
    await fs.copyFile(path.join(sourceMod, file), path.join(target, file));
  }
  Mod = (await import(pathToFileURL(path.join(target, "main.js")))).default;
  ({ handleLink } = await import(pathToFileURL(path.join(target, "link.js"))));
  ({ isBrowserTerminal } = await import(pathToFileURL(path.join(target, "open.js"))));
  ({ chooseHarmonicSplit, layoutRects } = await import(pathToFileURL(path.join(target, "grid.js"))));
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
      argv: [
        "env", "-u", "TERM_PROGRAM", "-u", "TERMINAL_BROWSER_TERMINAL_SOCKET",
        "PIXEL_SKIP_GRAPHICS_CHECK=1", BROWSER, "open", "http://localhost:47811/",
      ],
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
      argv: [
        "env", "-u", "TERM_PROGRAM", "-u", "TERMINAL_BROWSER_TERMINAL_SOCKET",
        "PIXEL_SKIP_GRAPHICS_CHECK=1", BROWSER, "open", "http://localhost:3000/",
      ],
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

  const ls = state.execCalls.find((call) => call.cmd === "env" && call.args.includes("ls"));
  assert.deepEqual(ls.args, [
    "-u", "TERM_PROGRAM", "-u", "TERMINAL_BROWSER_TERMINAL_SOCKET",
    BROWSER, "ls", "--all", "--json",
  ]);
  const action = state.execCalls.find((call) => call.cmd === "env" && call.args.includes("action"));
  assert.deepEqual(action.args, [
    "-u", "TERM_PROGRAM", "-u", "TERMINAL_BROWSER_TERMINAL_SOCKET",
    BROWSER, "action", "--browser", "b1", "--",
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

test("handleLink passes files, unknown panes, and unarmed local loopback; handles remote loopback", async () => {
  const state = install({
    spaces: [
      { id: "space-1", active: true, machine: null, tabs: [{ id: "tab-1" }] },
      { id: "linux/space-2", active: false, machine: "linux", tabs: [{ id: "linux/tab-2" }] },
    ],
    panes: [
      { pane: "pane-term", tab: "tab-1", terminal: "term-1", focused: true },
      { pane: "linux/pane-2", tab: "linux/tab-2", terminal: "linux/term-2" },
    ],
  });

  assert.equal(await handleLink({
    link: { kind: "file", raw: "README.md" },
    source: { pane: "pane-term", machine: null, tab: "tab-1" },
  }), "pass");
  assert.equal(await handleLink({
    link: { kind: "url", raw: "http://127.0.0.1:47811/" },
    source: { pane: "gone", machine: null, tab: "tab-1" },
  }), "pass");
  // Unarmed local loopback passes through to the local OS browser.
  assert.equal(await handleLink({
    link: { kind: "url", raw: "http://127.0.0.1:47811/" },
    source: { pane: "pane-term", machine: null, tab: "tab-1" },
  }), "pass");
  assert.deepEqual(state.runs, []);

  // Unarmed remote loopback opens in remote terminal-browser.
  assert.equal(await handleLink({
    link: { kind: "url", raw: "http://127.0.0.1:47811/" },
    source: { pane: "linux/pane-2", machine: "linux", space: "linux/space-2", tab: "linux/tab-2" },
  }), "handled");

  assert.deepEqual(state.runs, [{
    action: "pane.split",
    payload: {
      direction: "right",
      pane: "linux/pane-2",
      argv: [
        "env", "-u", "TERM_PROGRAM", "-u", "TERMINAL_BROWSER_TERMINAL_SOCKET",
        "PIXEL_SKIP_GRAPHICS_CHECK=1", "TERMINAL_BROWSER_FRAMES=inline",
        BROWSER, "open", "http://127.0.0.1:47811/",
      ],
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

test("handleLink passes a public URL with no arm and runs nothing", async () => {
  const state = install();
  assert.equal(await handleLink({
    link: { kind: "url", raw: "https://example.com/" },
    source: { pane: "pane-term", machine: null, tab: "tab-1" },
  }), "pass");
  assert.deepEqual(state.runs, []);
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
      argv: [
        "env", "-u", "TERM_PROGRAM", "-u", "TERMINAL_BROWSER_TERMINAL_SOCKET",
        "PIXEL_SKIP_GRAPHICS_CHECK=1", BROWSER, "open", "https://example.com/",
      ],
    },
  }]);
  assert.deepEqual(state.setSharedCalls, [{ key: "web-browser.armed-until", value: 0 }]);
});

test("handleLink passes hosts that only look like loopback when unarmed", async () => {
  const state = install();
  for (const raw of ["http://localhost.evil.com/", "http://localhost@evil.com/", "http://127.0.0.1.evil.com/"]) {
    assert.equal(await handleLink({ link: { kind: "url", raw }, source: { pane: "pane-term", machine: null, tab: "tab-1" } }), "pass", raw);
  }
  assert.deepEqual(state.runs, []);
});

test("a loopback click while armed uses the arm up", async () => {
  const state = install({ shared: { "web-browser.armed-until": Date.now() + 10000 } });
  assert.equal(await handleLink({
    link: { kind: "url", raw: "http://localhost:3000/" },
    source: { pane: "pane-term", machine: null, tab: "tab-1" },
  }), "handled");
  assert.deepEqual(state.setSharedCalls, [{ key: "web-browser.armed-until", value: 0 }]);
});

test("handleLink passes a public URL when the arm is in the past", async () => {
  const state = install({ shared: () => Date.now() - 1000 });
  assert.equal(await handleLink({
    link: { kind: "url", raw: "https://example.com/" },
    source: { pane: "pane-term", machine: null, tab: "tab-1" },
  }), "pass");
  assert.deepEqual(state.runs, []);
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
  assert.ok(typeof armed === "number" && armed > Date.now(), "arm is in the future");
  assert.ok(armed <= Date.now() + 30001, "arm is about 30s ahead");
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
  assert.equal(await handleLink({ link: { kind: "url", raw: "https://example.com/" }, source }), "pass");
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
  const state = install({ shared: { "web-browser.armed-until": Date.now() + 10000 } });
  state.execHandler = async (cmd, args) => {
    if (cmd !== "sh" || !args[1]?.startsWith("command -v terminal-browser")) return null;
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

test("remote split injects TERMINAL_BROWSER_FRAMES=inline while local split does not, and neither passes --no-merge", async () => {
  const remoteState = install({
    spaces: [{ id: "space-remote", active: true, folder: "/srv", machine: "linux", tabs: [{ id: "tab-1" }] }],
    panes: [{ pane: "linux/pane-1", tab: "tab-1", terminal: "linux/term-1", focused: true }],
    focused: { tab: "tab-1", space: "space-remote", pane: "linux/pane-1" },
  });
  assert.equal(await handleLink({
    link: { kind: "url", raw: "http://127.0.0.1:5173/" },
    source: { pane: "linux/pane-1", tab: "tab-1", space: "space-remote", machine: "linux" },
  }), "handled");
  assert.deepEqual(remoteState.runs, [{
    action: "pane.split",
    payload: {
      direction: "right",
      pane: "linux/pane-1",
      argv: [
        "env", "-u", "TERM_PROGRAM", "-u", "TERMINAL_BROWSER_TERMINAL_SOCKET",
        "PIXEL_SKIP_GRAPHICS_CHECK=1", "TERMINAL_BROWSER_FRAMES=inline",
        BROWSER, "open", "http://127.0.0.1:5173/",
      ],
    },
  }]);
  assert.ok(!remoteState.runs[0].payload.argv.includes("--no-merge"));
  assert.equal(remoteState.runs[0].payload.argv.at(-1), "http://127.0.0.1:5173/");

  const localState = install({ shared: { "web-browser.armed-until": Date.now() + 10000 } });
  assert.equal(await handleLink({
    link: { kind: "url", raw: "http://127.0.0.1:5173/" },
    source: { pane: "pane-term", tab: "tab-1", machine: null },
  }), "handled");
  const localArgv = localState.runs[0].payload.argv;
  assert.deepEqual(localArgv, [
    "env", "-u", "TERM_PROGRAM", "-u", "TERMINAL_BROWSER_TERMINAL_SOCKET",
    "PIXEL_SKIP_GRAPHICS_CHECK=1", BROWSER, "open", "http://127.0.0.1:5173/",
  ]);
  assert.ok(!localArgv.includes("TERMINAL_BROWSER_FRAMES=inline"));
  assert.ok(!localArgv.includes("--no-merge"));
  assert.equal(localArgv.at(-1), "http://127.0.0.1:5173/");
});

test("isBrowserTerminal matches browser panes and rejects admin subcommands", () => {
  const positives = [
    ["tb.managed=1", { address: "t1", labels: { "tb.managed": "1" }, argv: ["zsh"] }],
    ["herdr-browser probe-exec", { address: "t2", argv: ["/home/test/.local/bin/herdr-browser", "probe-exec", "--frames", "inline", "--", "https://example.com"] }],
    ["node herdr-browser.mjs probe-exec", { address: "t3", argv: ["node", "/repo/scripts/herdr-browser.mjs", "probe-exec", "--", "https://example.com"] }],
    ["systemd-run wrapping herdr-browser probe-exec", { address: "t4", argv: ["systemd-run", "--user", "--scope", "--slice=terminal-browser.slice", "--", "/home/test/.local/bin/herdr-browser", "probe-exec", "--", "https://example.com"] }],
    ["pixel cli/dist/main.js open in foreground", { address: "t5", argv: ["zsh"], foreground: { name: "pixel", argv: ["/home/test/.local/share/terminal-browser/electron/pixel", "/home/test/.local/share/terminal-browser/cli/dist/main.js", "open", "https://example.com"], pid: 100 } }],
    ["node cli/dist/main.js open", { address: "t6", argv: ["env", "ELECTRON_RUN_AS_NODE=1", "node", "/opt/tb/cli/dist/main.js", "open", "https://example.com"] }],
    ["env with TERMINAL_BROWSER_FRAMES=inline and terminal-browser open", { address: "t7", argv: ["env", "-u", "TERM_PROGRAM", "-u", "TERMINAL_BROWSER_TERMINAL_SOCKET", "PIXEL_SKIP_GRAPHICS_CHECK=1", "TERMINAL_BROWSER_FRAMES=inline", BROWSER, "open", "http://localhost:3000/"] }],
    ["fallback foreground.name without foreground.argv", { address: "t8", foreground: { name: "terminal-browse", pid: 200 } }],
    ["fallback foreground.name with empty foreground.argv", { address: "t9", foreground: { name: "terminal-browser", argv: [], pid: 201 } }],
  ];
  for (const [label, term] of positives) {
    assert.equal(isBrowserTerminal(term), true, `expected true for ${label}`);
  }

  const negatives = [
    ["null", null],
    ["plain shell", { address: "n1", argv: ["zsh"], foreground: { name: "zsh", argv: ["zsh"], pid: 10 } }],
    ["herdr-browser socket", { address: "n2", argv: ["/home/test/.local/bin/herdr-browser", "socket", "--path", "/run/user/1000/tb.sock"] }],
    ["node herdr-browser.mjs socket", { address: "n3", argv: ["node", "/repo/scripts/herdr-browser.mjs", "socket"] }],
    ["herdr-browser status t1", { address: "n4", argv: ["herdr-browser", "status", "t1"] }],
    ["herdr-browser close t1", { address: "n5", argv: ["herdr-browser", "close", "t1"] }],
    ["herdr-browser refresh t1", { address: "n6", argv: ["herdr-browser", "refresh", "t1"] }],
    ["systemd-run wrapping herdr-browser socket", { address: "n7", argv: ["systemd-run", "--user", "--scope", "--slice=tb.slice", "--", "herdr-browser", "socket"] }],
    ["terminal-browser ls with foreground.name terminal-browser", { address: "n8", argv: ["zsh"], foreground: { name: "terminal-browser", argv: ["terminal-browser", "ls", "--all", "--json"], pid: 11 } }],
    ["terminal-browser ls with foreground.name terminal-browse", { address: "n9", argv: ["zsh"], foreground: { name: "terminal-browse", argv: [BROWSER, "ls", "--all", "--json"], pid: 12 } }],
    ["terminal-browser action with foreground.name terminal-browse", { address: "n10", argv: ["zsh"], foreground: { name: "terminal-browse", argv: ["env", "-u", "TERM_PROGRAM", BROWSER, "action", "--browser", "b1", "--", "snapshot"], pid: 13 } }],
    ["pixel cli/dist/main.js ls", { address: "n11", argv: ["pixel", "/opt/tb/cli/dist/main.js", "ls", "--all", "--json"] }],
    ["tb.managed != '1'", { address: "n12", labels: { "tb.managed": "0" }, argv: ["zsh"] }],
  ];
  for (const [label, term] of negatives) {
    assert.equal(isBrowserTerminal(term), false, `expected false for ${label}`);
  }
});

test("reuse recognizes agent-launched and remote browser panes and unsets TERM_PROGRAM and TERMINAL_BROWSER_TERMINAL_SOCKET", async () => {
  const cases = [
    ["tb.managed=1", { address: "term-2", labels: { "tb.managed": "1" }, argv: ["zsh"], pid: 4242 }],
    ["herdr-browser probe-exec", { address: "term-2", argv: ["/home/test/.local/bin/herdr-browser", "probe-exec", "--", "http://localhost:3000/"], pid: 4242 }],
    ["systemd-run herdr-browser probe-exec", { address: "term-2", argv: ["systemd-run", "--user", "--scope", "--slice=terminal-browser.slice", "--", "/home/test/.local/bin/herdr-browser", "probe-exec", "--", "http://localhost:3000/"], pid: 4242 }],
    ["pixel cli/dist/main.js open", { address: "term-2", argv: ["zsh"], foreground: { name: "pixel", argv: ["/opt/tb/electron/pixel", "/opt/tb/cli/dist/main.js", "open", "http://localhost:3000/"], pid: 4242 } }],
    ["env with TERMINAL_BROWSER_FRAMES=inline", { address: "term-2", argv: ["env", "-u", "TERM_PROGRAM", "-u", "TERMINAL_BROWSER_TERMINAL_SOCKET", "PIXEL_SKIP_GRAPHICS_CHECK=1", "TERMINAL_BROWSER_FRAMES=inline", BROWSER, "open", "http://localhost:3000/"], pid: 4242 }],
  ];

  for (const [label, browserTerm] of cases) {
    const state = install({
      panes: [
        { pane: "pane-term", tab: "tab-1", terminal: "term-1", focused: true },
        { pane: "pane-browser", tab: "tab-1", terminal: "term-2" },
      ],
      terminals: [
        { address: "term-1", foreground: { name: "zsh", pid: 1 } },
        browserTerm,
      ],
      execHandler: async (cmd, args) => cmd === "ps" ? { code: 0, stdout: "pts/9\n", stderr: "" }
        : cmd === "env" && args.includes("ls") ? { code: 0, stdout: JSON.stringify({ browsers: [{ key: "b1", tty: "/dev/pts/9" }] }), stderr: "" }
        : cmd === "env" && args.includes("action") ? { code: 0, stdout: "{}", stderr: "" } : null,
    });
    const mod = new Mod(), cx = makeCx();
    mod.init({}, cx);
    mod.url.set_value("http://localhost:4000/");
    mod.url.emit("submit", cx);
    await cx.pending.at(-1);

    assert.deepEqual(state.runs, [{ action: "pane.focus", payload: { pane: "pane-browser" } }], `reused for ${label}`);
    const ls = state.execCalls.find((call) => call.cmd === "env" && call.args.includes("ls"));
    assert.deepEqual(ls.args, [
      "-u", "TERM_PROGRAM", "-u", "TERMINAL_BROWSER_TERMINAL_SOCKET",
      BROWSER, "ls", "--all", "--json",
    ], `ls args for ${label}`);
    const action = state.execCalls.find((call) => call.cmd === "env" && call.args.includes("action"));
    assert.deepEqual(action.args, [
      "-u", "TERM_PROGRAM", "-u", "TERMINAL_BROWSER_TERMINAL_SOCKET",
      BROWSER, "action", "--browser", "b1", "--", "tab", "new", "http://localhost:4000/",
    ], `action args for ${label}`);
  }
});

test("reuse ignores non-browser subcommands like socket, status, ls, and action even with terminal-browse foreground name", async () => {
  const state = install({
    panes: [
      { pane: "pane-term", tab: "tab-1", terminal: "term-1", focused: true },
      { pane: "pane-sock", tab: "tab-1", terminal: "term-sock" },
      { pane: "pane-status", tab: "tab-1", terminal: "term-status" },
      { pane: "pane-ls", tab: "tab-1", terminal: "term-ls" },
      { pane: "pane-action", tab: "tab-1", terminal: "term-action" },
    ],
    terminals: [
      { address: "term-1", foreground: { name: "zsh", pid: 1 } },
      { address: "term-sock", argv: ["herdr-browser", "socket"], pid: 100 },
      { address: "term-status", argv: ["herdr-browser", "status", "t1"], pid: 101 },
      { address: "term-ls", argv: ["zsh"], foreground: { name: "terminal-browser", argv: [BROWSER, "ls", "--all", "--json"], pid: 102 } },
      { address: "term-action", argv: ["zsh"], foreground: { name: "terminal-browse", argv: [BROWSER, "action", "--browser", "b1", "--", "snapshot"], pid: 103 } },
    ],
  });
  const mod = new Mod(), cx = makeCx();
  mod.init({}, cx);
  mod.url.set_value("http://localhost:4000/");
  mod.url.emit("submit", cx);
  await cx.pending.at(-1);

  assert.ok(!state.execCalls.some((call) => call.cmd === "ps"), "ps should not be queried for non-browser panes");
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].action, "pane.split");
});

test("daemon enables terminal.right_click once per mounted browser pane, retries on failure, forgets on close, and respects checking()", async () => {
  const state = install({
    props: () => ({ daemon: true }),
    panes: [
      { pane: "pane-1", tab: "tab-1", terminal: "term-shell" },
      { pane: "pane-sock", tab: "tab-1", terminal: "term-sock" },
      { pane: "pane-ls", tab: "tab-1", terminal: "term-ls" },
      { pane: "pane-finished", tab: "tab-1", terminal: "term-finished" },
    ],
    terminals: [
      { address: "term-shell", state: "live", argv: ["zsh"] },
      { address: "term-sock", state: "live", argv: ["herdr-browser", "socket"] },
      { address: "term-ls", state: "live", foreground: { name: "terminal-browse", argv: [BROWSER, "ls", "--all", "--json"], pid: 12 } },
      { address: "term-finished", state: "finished", labels: { "tb.managed": "1" }, argv: ["herdr-browser", "probe-exec"] },
      // Unmounted browser terminal: must wait until present in panes().
      { address: "term-web", state: "live", argv: ["env", "-u", "TERM_PROGRAM", "-u", "TERMINAL_BROWSER_TERMINAL_SOCKET", "PIXEL_SKIP_GRAPHICS_CHECK=1", BROWSER, "open", "http://localhost:3000/"] },
      { address: "term-agent", state: "live", labels: { "tb.managed": "1" }, argv: ["herdr-browser", "probe-exec", "--", "https://example.com"] },
    ],
  });

  const daemon = new Mod(), cx = makeCx();
  daemon.init({}, cx);

  // Render 1: neither browser terminal is mounted in panes() yet.
  daemon.render(cx);
  assert.deepEqual(state.runs, []);
  assert.deepEqual(state.setSharedCalls, []);

  // Render 2: mount term-web (succeeds) and term-agent (first attempt throws, should retry).
  state.panes.push(
    { pane: "pane-web", tab: "tab-1", terminal: "term-web" },
    { pane: "pane-agent", tab: "tab-1", terminal: "term-agent" },
  );
  // Make the second call (term-agent) fail on first try.
  let callCount = 0;
  globalThis.__herdr.run = (action, payload) => {
    callCount++;
    if (action === "terminal.right_click" && payload.terminal === "term-agent" && callCount === 2) {
      throw new Error("transient attach race");
    }
    state.runs.push({ action, payload });
  };
  daemon.render(cx);
  assert.deepEqual(state.runs, [
    { action: "terminal.right_click", payload: { to: "program", terminal: "term-web" } },
  ]);

  // Render 3: term-web is NOT re-called (respects manual toggle to "menu"); term-agent retries and succeeds.
  daemon.render(cx);
  assert.deepEqual(state.runs, [
    { action: "terminal.right_click", payload: { to: "program", terminal: "term-web" } },
    { action: "terminal.right_click", payload: { to: "program", terminal: "term-agent" } },
  ]);

  // Render 4: subsequent render calls neither again.
  daemon.render(cx);
  assert.equal(state.runs.length, 2);

  // Render 5: term-agent disappears from terminals() and is forgotten.
  state.terminals = state.terminals.filter((t) => t.address !== "term-agent");
  state.panes = state.panes.filter((p) => p.terminal !== "term-agent");
  daemon.render(cx);
  assert.equal(state.runs.length, 2);

  // Render 6: a new browser terminal reuses the address term-agent and is mounted -> applied again!
  state.terminals.push({
    address: "term-agent",
    state: "live",
    labels: { "tb.managed": "1" },
    argv: ["herdr-browser", "probe-exec", "--", "https://example.org"],
  });
  state.panes.push({ pane: "pane-agent-2", tab: "tab-1", terminal: "term-agent" });
  daemon.render(cx);
  assert.deepEqual(state.runs, [
    { action: "terminal.right_click", payload: { to: "program", terminal: "term-web" } },
    { action: "terminal.right_click", payload: { to: "program", terminal: "term-agent" } },
    { action: "terminal.right_click", payload: { to: "program", terminal: "term-agent" } },
  ]);
  assert.deepEqual(state.setSharedCalls, []);
  assert.equal(state.execCalls.length, 0);

  // Checking mode: daemon does nothing at all.
  const checkState = install({
    checking: true,
    props: () => ({ daemon: true }),
    panes: [{ pane: "pane-web", tab: "tab-1", terminal: "term-web" }],
    terminals: [{ address: "term-web", state: "live", labels: { "tb.managed": "1" } }],
  });
  const checkDaemon = new Mod(), checkCx = makeCx();
  checkDaemon.init({}, checkCx);
  checkDaemon.render(checkCx);
  assert.deepEqual(checkState.runs, []);
  assert.deepEqual(checkState.setSharedCalls, []);
  assert.equal(checkState.execCalls.length, 0);
});

test("chooseHarmonicSplit progresses 1 -> 2 cols -> split down on adjacent -> 2x2 square -> 3x2", () => {
  // 1 pane -> vertical split (right)
  assert.deepEqual(
    chooseHarmonicSplit({ sourcePaneId: "p1", tabPanes: [{ pane: "p1" }], layoutRoot: { type: "block", id: "p1" } }),
    { pane: "p1", direction: "right" },
  );

  // 2 vertical panes [p1 | p2], clicked p1 -> split down on ADJACENT pane p2 (not p1!)
  const twoCols = {
    type: "row",
    children: [
      { type: "block", id: "p1", size: { weight: 0.5 } },
      { type: "block", id: "p2", size: { weight: 0.5 } },
    ],
  };
  assert.deepEqual(
    chooseHarmonicSplit({
      sourcePaneId: "linux/p1",
      tabPanes: [{ pane: "linux/p1" }, { pane: "linux/p2" }],
      layoutRoot: twoCols,
      machine: "linux",
    }),
    { pane: "linux/p2", direction: "down" },
  );

  // 3 panes [p1(0.5x1) | p2(0.5x0.5) / p3(0.5x0.5)] -> split down on tall p1 to complete 2x2 square
  const threePanes = {
    type: "row",
    children: [
      { type: "block", id: "p1", size: { weight: 0.5 } },
      {
        type: "column",
        size: { weight: 0.5 },
        children: [
          { type: "block", id: "p2", size: { weight: 0.5 } },
          { type: "block", id: "p3", size: { weight: 0.5 } },
        ],
      },
    ],
  };
  assert.deepEqual(
    chooseHarmonicSplit({
      sourcePaneId: "p1",
      tabPanes: [{ pane: "p1" }, { pane: "p2" }, { pane: "p3" }],
      layoutRoot: threePanes,
    }),
    { pane: "p1", direction: "down" },
  );

  // 4 panes (2x2 square) -> split right on an adjacent pane (not source p1)
  const twoByTwo = {
    type: "row",
    children: [
      {
        type: "column",
        size: { weight: 0.5 },
        children: [
          { type: "block", id: "p1", size: { weight: 0.5 } },
          { type: "block", id: "p4", size: { weight: 0.5 } },
        ],
      },
      {
        type: "column",
        size: { weight: 0.5 },
        children: [
          { type: "block", id: "p2", size: { weight: 0.5 } },
          { type: "block", id: "p3", size: { weight: 0.5 } },
        ],
      },
    ],
  };
  assert.deepEqual(
    chooseHarmonicSplit({
      sourcePaneId: "p1",
      tabPanes: [{ pane: "p1" }, { pane: "p2" }, { pane: "p3" }, { pane: "p4" }],
      layoutRoot: twoByTwo,
    }),
    { pane: "p2", direction: "right" },
  );

  // Fallback without layoutRoot still splits down on adjacent pane for 2 panes
  assert.deepEqual(
    chooseHarmonicSplit({
      sourcePaneId: "p1",
      tabPanes: [{ pane: "p1" }, { pane: "p2" }],
      layoutRoot: null,
    }),
    { pane: "p2", direction: "down" },
  );
  assert.equal(layoutRects(twoByTwo).size, 4);
});

test("openUrl splits down on adjacent pane in a 2-pane tab and wires live herdr-browser.sock when active", async () => {
  const twoColsDoc = {
    result: {
      value: {
        spaces: [{
          id: "sp1",
          tabs: [{
            id: "tb1",
            root: {
              type: "row",
              children: [
                { type: "block", id: "p1", size: { weight: 0.5 } },
                { type: "block", id: "p2", size: { weight: 0.5 } },
              ],
            },
          }],
        }],
      },
    },
  };
  const state = install({
    spaces: [{ id: "linux/sp1", active: true, machine: "linux", tabs: [{ id: "linux/tb1" }] }],
    panes: [
      { pane: "linux/p1", tab: "linux/tb1", terminal: "linux/t1", focused: true },
      { pane: "linux/p2", tab: "linux/tb1", terminal: "linux/t2", focused: false },
    ],
    terminals: [
      { address: "linux/t1", argv: ["zsh"], foreground: { name: "opencode", pid: 10 } },
      { address: "linux/t2", argv: ["zsh"], foreground: { name: "zsh", pid: 11 } },
    ],
    execHandler: async (cmd, args) => {
      if (cmd === "sh" && args[1]?.includes("doc.get")) {
        return { code: 0, stdout: `${JSON.stringify(twoColsDoc)}\n`, stderr: "" };
      }
      if (cmd === "sh" && args[1]?.includes("herdr-browser.sock")) {
        return { code: 0, stdout: "/run/user/1000/herdr-browser.sock\n", stderr: "" };
      }
      return null;
    },
  });

  assert.equal(await handleLink({
    link: { kind: "url", raw: "http://localhost:18282/" },
    source: { pane: "linux/p1", tab: "linux/tb1", space: "linux/sp1", machine: "linux" },
  }), "handled");

  assert.deepEqual(state.runs, [{
    action: "pane.split",
    payload: {
      direction: "down",
      pane: "linux/p2",
      argv: [
        "env", "-u", "TERM_PROGRAM",
        "TERMINAL_BROWSER_TERMINAL_SOCKET=/run/user/1000/herdr-browser.sock",
        "PIXEL_SKIP_GRAPHICS_CHECK=1", "TERMINAL_BROWSER_FRAMES=inline",
        BROWSER, "open", "http://localhost:18282/",
      ],
    },
  }]);
});

test("handleLink supports direct prefix flag for future herdr-app LinkClick.prefix", async () => {
  const state = install();
  assert.equal(await handleLink({
    link: { kind: "url", raw: "https://example.com/" },
    source: { pane: "pane-term", tab: "tab-1", machine: null },
    prefix: "ctrl-space",
  }), "handled");
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].action, "pane.split");
  assert.equal(state.runs[0].payload.argv.at(-1), "https://example.com/");
});

test("tui-prefix cheat sheet includes web-browser bindings (B, u, U)", async () => {
  const src = await fs.readFile(path.resolve(__dirname, "../mods/tui-prefix/main.js"), "utf8");
  assert.match(src, /\["B",\s*"Toggle Web panel"/);
  assert.match(src, /\["u",\s*"Next link → Terminal",\s*"web-browser\.arm-terminal"\]/);
  assert.match(src, /\["U",\s*"Next link → Laptop",\s*"web-browser\.arm-laptop"\]/);
});
