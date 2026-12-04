const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const sourceMod = path.resolve(__dirname, "../mods/better-changes");

let inVirtualItemRender = 0;

function makeElement(tag, initial = {}) {
  const node = {
    elTag: tag,
    elId: initial.id ?? null,
    elProps: { ...initial },
    elHandlers: {},
    elChildren: [],
  };
  const styleProxy = new Proxy(
    {},
    {
      get(_target, key) {
        if (key === "then") return undefined;
        return () => styleProxy;
      },
    },
  );
  const api = new Proxy(node, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === "then") return undefined;
      if (typeof key === "string" && key.startsWith("on_")) {
        return (...args) => {
          if (inVirtualItemRender > 0) {
            throw new Error(`Forbidden event handler "${key}" inside v_virtual_list item renderer`);
          }
          if (key === "on_mouse_down" || key === "on_mouse_up") {
            target.elHandlers[`${key}:${args[0]}`] = args[1];
          } else {
            target.elHandlers[key] = args[0];
          }
          return api;
        };
      }
      if (key === "id") {
        return (value) => {
          target.elId = value;
          return api;
        };
      }
      if (key === "when") {
        return (cond, fn) => {
          if (cond) fn(api);
          return api;
        };
      }
      if (key === "hover" || key === "active") {
        return (fn) => {
          if (typeof fn === "function") fn(styleProxy);
          return api;
        };
      }
      if (key === "child") {
        return (child) => {
          if (child !== null && child !== undefined) target.elChildren.push(child);
          return api;
        };
      }
      if (key === "children") {
        return (list) => {
          if (Array.isArray(list)) {
            for (const child of list) {
              if (child !== null && child !== undefined) target.elChildren.push(child);
            }
          }
          return api;
        };
      }
      if (key === "trigger" || key === "content") {
        return (child) => {
          if (child !== null && child !== undefined) target.elChildren.push(child);
          return api;
        };
      }
      return (...args) => {
        target.elProps[key] = args.length <= 1 ? (args[0] ?? true) : args;
        return api;
      };
    },
  });
  return api;
}

function findNode(root, predicate) {
  if (!root || typeof root !== "object") return null;
  if (predicate(root)) return root;
  for (const child of root.elChildren ?? []) {
    const found = findNode(child, predicate);
    if (found) return found;
  }
  return null;
}

function findById(root, id) {
  return findNode(root, (n) => n.elId === id);
}

function renderSlice(vlist, start, end) {
  inVirtualItemRender++;
  try {
    return vlist.elProps.renderRange({ start, end });
  } finally {
    inVirtualItemRender--;
  }
}

function makeCx() {
  const cx = {
    notified: 0,
    openedUrls: [],
    spawn() {},
    notify() {
      cx.notified++;
    },
    stop_propagation() {},
    open_url(url) {
      cx.openedUrls.push(url);
    },
    focus_handle() {
      return { focus() {}, is_focused() { return false; } };
    },
    timer: {
      every() {},
      after() {},
    },
  };
  return cx;
}

function makeFile(filePath, opts = {}) {
  const conflict = Boolean(opts.conflict);
  const staged = Boolean(opts.staged);
  const unstaged = opts.unstaged ?? (!staged && !conflict);
  const add = opts.add ?? 3;
  const del = opts.del ?? 1;
  return {
    path: filePath,
    fresh: Boolean(opts.fresh),
    conflict,
    conflictKind: conflict ? (opts.conflictKind ?? "both edited") : null,
    staged,
    unstaged,
    status: opts.status ?? "M",
    stagedStatus: opts.stagedStatus ?? "M",
    unstagedStatus: opts.unstagedStatus ?? "M",
    stagedStats: opts.stagedStats ?? { add, del },
    unstagedStats: opts.unstagedStats ?? { add, del },
    add,
    del,
    binary: false,
  };
}

async function copyDir(src, dest) {
  await fs.mkdir(dest, { recursive: true });
  for (const entry of await fs.readdir(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) await copyDir(from, to);
    else if (entry.name.endsWith(".js") || entry.name.endsWith(".json")) {
      await fs.copyFile(from, to);
    }
  }
}

let BetterChanges, root;

before(async () => {
  globalThis.__makeElement = makeElement;
  globalThis.__textareaState = () => ({
    on() {},
    value: () => "",
    set_value() {},
  });
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
    clear: () => storage.clear(),
  };

  root = await fs.mkdtemp(path.join(os.tmpdir(), "better-changes-test-"));
  await fs.writeFile(path.join(root, "package.json"), '{"type":"module"}');

  const packages = {
    "gpui-kit": [
      "export class View {}",
      'export const div = () => globalThis.__makeElement("div");',
      'export const svg = (src) => globalThis.__makeElement("svg", { src });',
      'export const image = (src) => globalThis.__makeElement("image", { src });',
    ].join("\n"),
    "gpui-base": [
      'export const v_flex = () => globalThis.__makeElement("v_flex");',
      'export const h_flex = () => globalThis.__makeElement("h_flex");',
      'export const v_virtual_list = (id, count, sizes, getKey, renderRange) => globalThis.__makeElement("v_virtual_list", { id, listId: id, count, sizes, getKey, renderRange });',
      'export const Scrollbar = { vertical: (id) => globalThis.__makeElement("Scrollbar", { id: `scrollbar:${id}`, listId: id }) };',
      'export const Popover = { new: (id) => globalThis.__makeElement("Popover", { id }) };',
      'export const Textarea = { new: (state) => globalThis.__makeElement("Textarea", { state }) };',
      "export const TextareaState = { new: () => globalThis.__textareaState() };",
    ].join("\n"),
    herdr: [
      "props",
      "shared",
      "setShared",
      "spaces",
      "panes",
      "terminals",
      "focused",
      "exec",
      "watchFolder",
      "readTextFile",
      "settings",
      "nextCommand",
      "layout",
      "run",
      "notify",
      "closeOverlay",
      "theme",
      "home",
      "appHome",
    ]
      .map((name) => `export const ${name} = (...args) => globalThis.__herdr.${name}(...args);`)
      .join("\n"),
  };

  for (const [name, content] of Object.entries(packages)) {
    const dir = path.join(root, "node_modules", name);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({ type: "module", main: "index.js" }),
    );
    await fs.writeFile(path.join(dir, "index.js"), content);
  }

  const target = path.join(root, "mod");
  await copyDir(sourceMod, target);
  BetterChanges = (await import(pathToFileURL(path.join(target, "main.js")))).default;
});

after(async () => {
  if (root) await fs.rm(root, { recursive: true, force: true });
});

function createSidebar(overrides = {}) {
  globalThis.localStorage.clear();
  const sharedState = new Map(Object.entries(overrides.shared ?? {}));
  const counts = { theme: 0, sharedSelection: 0 };
  const themeObj = {
    background: "#111",
    foreground: "#eee",
    border: "#333",
    dim: "#777",
    muted: "#999",
    raised: "#222",
    hover: "#2a2a2a",
    selected: "#334",
    accent: "#48f",
    popover: "#1c1c1c",
    solid: "#48f",
    solid_foreground: "#fff",
    ansi1: "#f55",
    ansi2: "#5f5",
    blocked: "#fa0",
    working: "#0af",
    done: "#5f5",
  };

  globalThis.__herdr = {
    props: () => ({ mode: "sidebar" }),
    shared: (key) => {
      if (key === "better-changes.selection") counts.sharedSelection++;
      return sharedState.get(key);
    },
    setShared: (key, value) => sharedState.set(key, value),
    spaces: () => [{ id: "sp1", active: true, folder: "/repo", machine: null, tabs: [] }],
    panes: () => [],
    terminals: () => [],
    focused: () => ({ cwd: "/repo" }),
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    watchFolder: () => new Promise(() => {}),
    readTextFile: async () => "",
    settings: () => ({ font_family: "JetBrains Mono", font_size: 13 }),
    nextCommand: () => new Promise(() => {}),
    layout: () => ({}),
    run: () => {},
    notify: () => {},
    closeOverlay: () => {},
    theme: () => {
      counts.theme++;
      return themeObj;
    },
    home: () => "/home/user",
    appHome: () => root,
  };

  const mod = new BetterChanges();
  const cx = makeCx();
  mod.init({}, cx);
  mod.loading = false;
  mod.busy = false;
  mod.root = "/repo";
  mod.on = null;
  mod.context = JSON.stringify({ cwd: "/repo", on: null });
  mod.hasHead = true;
  mod.total = 0;
  mod.files = [];
  mod.allFiles = [];
  mod.committed = null;

  return { mod, cx, counts, sharedState, themeObj };
}

for (const scope of ["unstaged", "conflict"]) {
  test(`Better Changes previews an oversized ${scope === "unstaged" ? "untracked" : "both-edited conflicted"} file with a size-limit message`, async () => {
    const { mod } = createSidebar();
    const file = makeFile("data/large.txt", scope === "unstaged" ? { fresh: true } : { conflict: true });
    const root = "/srv/repo";
    const on = "devbox";
    globalThis.__herdr.exec = async (program, args, options) => {
      assert.equal(program, "git");
      assert.deepEqual(args.slice(-5), ["ls-files", "-u", "-z", "--", file.path]);
      assert.deepEqual(options, { cwd: root, on });
      const stdout = [
        `100644 ce013625030ba8dba906f756967f9e9ca394464a 1\t${file.path}\0`,
        `100644 cc628ccd10742baea8241c5924df992b5c019f71 2\t${file.path}\0`,
        `100644 9daeafb9864cf43055ae93beb0afd6c7d144bfa4 3\t${file.path}\0`,
      ].join("");
      return { code: 0, stdout, stderr: "" };
    };
    globalThis.__herdr.readTextFile = async (filePath, options) => {
      assert.equal(filePath, `${root}/${file.path}`);
      assert.deepEqual(options, { on });
      throw new Error("`herdr.readTextFile`: Text file exceeds 1 MiB");
    };

    const { lines } = await mod.readDiffContent(file, file.path, root, on);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /preview\b.*\b1 MiB/i);
  });
}

test("Better Changes keeps non-size text read failures on the existing error path", async () => {
  const { mod } = createSidebar();
  const file = makeFile("fresh.txt", { fresh: true });
  const error = new Error("`herdr.readTextFile`: Permission denied");
  globalThis.__herdr.readTextFile = async () => { throw error; };

  await assert.rejects(mod.readDiffContent(file, file.path, "/repo", null), (thrown) => thrown === error);
});

test("Better Changes reads the Git patch for a staged addition larger than 1 MiB", async () => {
  const { mod } = createSidebar();
  const repo = await fs.mkdtemp(path.join(root, "staged-repo-"));
  const git = (args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  const file = makeFile("staged.txt", { staged: true, stagedStatus: "A" });
  const line = "a".repeat(1024);
  const lineCount = 1100;
  const stagedText = `${line}\n`.repeat(lineCount);
  assert.ok(Buffer.byteLength(stagedText) > 1024 * 1024);
  git(["init", "-q"]);
  await fs.writeFile(path.join(repo, file.path), stagedText);
  git(["add", "--", file.path]);
  await fs.writeFile(path.join(repo, file.path), "worktree only\n");
  globalThis.__herdr.exec = async (program, args, options) => {
    assert.equal(program, "git");
    assert.deepEqual(options, { cwd: repo, on: null });
    return { code: 0, stdout: git(args), stderr: "" };
  };
  globalThis.__herdr.readTextFile = async () => assert.fail("staged diffs should come from Git");
  mod.scope = "staged";

  const { lines } = await mod.readDiffContent(file, file.path, repo, null);

  assert.equal(lines[0], `@@ -0,0 +1,${lineCount} @@`);
  assert.equal(lines.length, lineCount + 1);
  assert.ok(lines.slice(1).every((added) => added === `+${line}`));
});

test("Better Changes checks the remote index before fetching a large staged addition", async () => {
  const { mod } = createSidebar();
  const repo = await fs.mkdtemp(path.join(root, "remote-staged-repo-"));
  const cap = 8 * 1024 * 1024;
  const git = (args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: cap });
  const large = makeFile("[draft] large.txt", { staged: true, stagedStatus: "A" });
  const small = makeFile("small.txt", { staged: true, stagedStatus: "A" });
  const largeText = `${"a".repeat(1024)}\n`.repeat(6800);
  git(["init", "-q"]);
  await fs.writeFile(path.join(repo, large.path), largeText);
  await fs.writeFile(path.join(repo, small.path), "staged line\n");
  git(["add", "--", large.path, small.path]);
  await fs.writeFile(path.join(repo, large.path), "small working copy\n");
  await fs.writeFile(path.join(repo, small.path), largeText);
  const fetchedPatches = [];
  globalThis.__herdr.exec = async (program, args, options) => {
    assert.equal(program, "git");
    assert.deepEqual(options, { cwd: repo, on: "devbox" });
    if (args.includes("diff")) fetchedPatches.push(args.at(-1));
    const stdout = git(args);
    const stdoutBase64 = Buffer.from(stdout).toString("base64");
    if (Buffer.byteLength(JSON.stringify({ stdoutBase64 })) > cap) throw new Error("hc exec: ");
    return { code: 0, stdout, stderr: "" };
  };
  mod.scope = "staged";

  const oversized = await mod.readDiffContent(large, large.path, repo, "devbox");
  const preview = await mod.readDiffContent(small, small.path, repo, "devbox");

  assert.equal(oversized.lines.length, 1);
  assert.match(oversized.lines[0], /remote.*preview.*1 MiB/i);
  assert.deepEqual(preview.lines, ["@@ -0,0 +1 @@", "+staged line"]);
  assert.deepEqual(fetchedPatches, [small.path]);
});

test("Better Changes follows focused() ahead of the first split pane", () => {
  const { mod } = createSidebar();
  const first = { pane: "p1", tab: "split", terminal: "t1", cwd: "/first" };
  const second = { pane: "p2", tab: "split", terminal: "t2", cwd: "/second" };
  globalThis.__herdr.spaces = () => [
    { id: "sp1", active: true, folder: "/repo", machine: null, tabs: [{ id: "split", active: true }] },
  ];
  globalThis.__herdr.panes = () => [first, second];
  globalThis.__herdr.focused = () => ({ ...second, space: "sp1" });

  assert.deepEqual(mod.location(), { cwd: "/second", on: null });

  globalThis.__herdr.focused = () => ({ ...second, space: "sp1", cwd: null });
  assert.deepEqual(mod.location(), { cwd: "/second", on: null });
});

for (const { machine, terminal, on } of [
  { machine: "remote-space", terminal: "t2", on: null },
  { machine: null, terminal: "remote-terminal/t2", on: "remote-terminal" },
]) {
  test(`Better Changes routes a detached ${on ? "remote" : "local"} terminal to its own machine`, () => {
    const { mod } = createSidebar();
    globalThis.__herdr.spaces = () => [
      { id: "sp1", active: true, folder: "/space-root", machine, tabs: [{ id: "work", active: true }] },
    ];
    globalThis.__herdr.panes = () => [
      { pane: "p1", tab: "work", terminal: "t1", cwd: "/pane-root", focused: true },
    ];
    globalThis.__herdr.focused = () => ({ space: "sp1", tab: "work", pane: null, terminal, cwd: "/detached-root" });

    assert.deepEqual(mod.location(), { cwd: "/detached-root", on });

    const focus = globalThis.__herdr.focused();
    globalThis.__herdr.focused = () => ({ ...focus, cwd: null });
    assert.deepEqual(mod.location(), { cwd: undefined, on });
  });
}

test("Better Changes ignores a focus snapshot from another tab or space", () => {
  const { mod } = createSidebar();
  globalThis.__herdr.spaces = () => [
    { id: "sp1", active: true, folder: "/repo", machine: null, tabs: [{ id: "active", active: true }] },
  ];
  globalThis.__herdr.panes = () => [
    { pane: "p1", tab: "active", terminal: "t1", cwd: "/live", focused: true },
  ];
  for (const [space, tab] of [["sp1", "old"], ["sp2", "active"]]) {
    globalThis.__herdr.focused = () => ({ space, tab, pane: "p2", terminal: "t2", cwd: "/stale" });
    assert.deepEqual(mod.location(), { cwd: "/live", on: null });
  }
});

for (const { app, cwd, expected, scenario } of [
  { app: "claude-code", cwd: "/srv/process", expected: "/srv/claude-worktree", scenario: "prefers the running Claude session's worktree to its process cwd" },
  { app: "claude-code", cwd: null, expected: "/srv/claude-worktree", scenario: "uses the Claude worktree even without a process cwd" },
  { app: null, cwd: "/srv/process", expected: "/srv/process", scenario: "ignores a stale Claude label after Claude exits" },
]) {
  test(`Better Changes ${scenario}`, () => {
    const { mod } = createSidebar();
    const current = { pane: "p2", tab: "split", terminal: "devbox/t2", cwd, app };
    globalThis.__herdr.spaces = () => [
      { id: "sp1", active: true, folder: "/srv/repo", machine: "devbox", tabs: [{ id: "split", active: true }] },
    ];
    globalThis.__herdr.panes = () => [
      { pane: "p1", tab: "split", terminal: "devbox/t1", cwd: "/srv/other" },
      { ...current, focused: true },
    ];
    globalThis.__herdr.focused = () => ({ pane: "p2", tab: "split", terminal: "devbox/t2", cwd, space: "sp1" });
    globalThis.__herdr.terminals = () => [
      { address: "t2", labels: { "claude.cwd": "/local/wrong-worktree" } },
      { address: "devbox/t2", labels: { "claude.cwd": " /srv/claude-worktree\n" } },
    ];

    assert.deepEqual(mod.location(), { cwd: expected, on: "devbox" });
  });
}

test("Better Changes pins its focused diff to its source and follows another tab in the same space on return", () => {
  const source = { cwd: "/srv/source-worktree", on: "devbox" };
  const { mod, cx } = createSidebar({ shared: { "better-changes.diff-tabs": { sp1: { source } } } });
  const diff = { pane: "p1", tab: "diff", mod: "better-changes", terminal: null, cwd: null };
  const neighbour = { pane: "p2", tab: "diff", terminal: "devbox/t2", cwd: "/srv/adjacent" };
  const other = { pane: "p3", tab: "work", terminal: "devbox/t3", cwd: "/srv/other-worktree" };
  let active = diff;
  globalThis.__herdr.spaces = () => [
    {
      id: "sp1",
      active: true,
      folder: "/srv/repo",
      machine: "devbox",
      tabs: ["diff", "work"].map((id) => ({ id, active: active.tab === id })),
    },
  ];
  globalThis.__herdr.panes = () => [diff, neighbour, other];
  globalThis.__herdr.focused = () => ({ pane: active.pane, tab: active.tab, terminal: active.terminal, cwd: active.cwd, space: "sp1" });

  mod.follow(cx);
  assert.deepEqual(JSON.parse(mod.context), source);

  active = neighbour;
  assert.deepEqual(mod.location(), { cwd: "/srv/adjacent", on: "devbox" });

  active = other;
  mod.loading = false; // The harness does not run spawned Git refreshes.
  mod.follow(cx);
  assert.deepEqual(JSON.parse(mod.context), { cwd: "/srv/other-worktree", on: "devbox" });
});

test("Better Changes does not publish a clicked row from the previous repository before the context poll", () => {
  const { mod, cx, sharedState } = createSidebar();
  const file = makeFile("old.js");
  mod.storeStatus("/repo", null, { files: [file], hasHead: true });
  const list = findNode(mod.render(), (node) => node.elTag === "v_virtual_list");
  const commands = [];
  globalThis.__herdr.run = (command) => commands.push(command);
  globalThis.__herdr.focused = () => ({ cwd: "/other", pane: "p2", tab: "next", space: "sp1", terminal: "t2" });
  globalThis.__herdr.spaces = () => [
    { id: "sp1", active: true, folder: "/repo", machine: null, tabs: [{ id: "next", active: true }] },
  ];
  globalThis.__herdr.panes = () => [{ pane: "p2", tab: "next", terminal: "t2", cwd: "/other" }];

  list.elHandlers.on_item_click("file:unstaged:old.js", cx);

  assert.deepEqual(
    {
      selection: sharedState.get("better-changes.selection")?.path,
      diffTabs: sharedState.has("better-changes.diff-tabs"),
      commands,
    },
    { selection: undefined, diffTabs: false, commands: [] },
  );
});

test("Better Changes still opens a file when sidebar keyboard focus leaves no focused pane", () => {
  const { mod, cx, sharedState } = createSidebar();
  const file = makeFile("selected.js");
  mod.storeStatus("/repo", null, { files: [file], hasHead: true });
  globalThis.__herdr.spaces = () => [
    { id: "sp1", active: true, folder: "/space-root", machine: null, tabs: [{ id: "work", active: true }] },
  ];
  globalThis.__herdr.panes = () => [{ pane: "p1", tab: "work", terminal: "t1", cwd: "/repo" }];
  globalThis.__herdr.focused = () => null;
  const commands = [];
  globalThis.__herdr.run = (command) => commands.push(command);

  const list = findNode(mod.render(), (node) => node.elTag === "v_virtual_list");
  list.elHandlers.on_item_click("file:unstaged:selected.js", cx);

  assert.equal(sharedState.get("better-changes.selection")?.path, file.path);
  assert.deepEqual(commands, ["tab.new"]);
});

test("Better Changes discards pending status from the previous checkout and refreshes the focused checkout", { timeout: 2000 }, async () => {
  const { mod, cx } = createSidebar();
  const tasks = [];
  cx.spawn = (task) => tasks.push(task(cx));
  let cwd = "/repo";
  globalThis.__herdr.spaces = () => [
    { id: "sp1", active: true, folder: "/repo", machine: "devbox", tabs: [{ id: "work", active: true }] },
  ];
  globalThis.__herdr.panes = () => [{ pane: "p1", tab: "work", terminal: "devbox/t1", cwd }];
  globalThis.__herdr.focused = () => ({ space: "sp1", tab: "work", pane: "p1", terminal: "devbox/t1", cwd });
  let resolveOldStatus;
  const oldStatus = new Promise((resolve) => { resolveOldStatus = resolve; });
  let signalStatusStarted;
  const statusStarted = new Promise((resolve) => { signalStatusStarted = resolve; });
  globalThis.__herdr.exec = async (_program, args, options) => {
    assert.equal(options.on, "devbox");
    if (args.includes("--show-toplevel")) return { code: 0, stdout: `${options.cwd}\n` };
    if (args.includes("status")) {
      if (options.cwd === "/repo") {
        signalStatusStarted();
        return oldStatus;
      }
      return { code: 0, stdout: "?? new.txt\0" };
    }
    return { code: args.includes("--numstat") ? 0 : 1, stdout: "" };
  };

  mod.refresh(cx);
  await statusStarted;
  cwd = "/other-worktree";
  mod.follow(cx);
  resolveOldStatus({ code: 0, stdout: "?? stale.txt\0" });
  await Promise.all(tasks);
  assert.deepEqual(mod.files, []);

  mod.follow(cx);
  await Promise.all(tasks);
  assert.equal(mod.root, "/other-worktree");
  assert.deepEqual(mod.files.map((file) => file.path), ["new.txt"]);
});

test("large repo in tree view virtualizes Changes list, enforces zero item handlers, and batches host calls", () => {
  const { mod, counts } = createSidebar();
  const unstaged = [];
  for (let i = 0; i < 1000; i++) {
    const dir = `pkg-${String(i % 25).padStart(2, "0")}/sub-${String(i % 10).padStart(2, "0")}`;
    unstaged.push(makeFile(`${dir}/file-${String(i).padStart(4, "0")}.js`, { unstaged: true }));
  }
  const committedFiles = [];
  for (let i = 0; i < 500; i++) {
    const dir = `src/mod-${String(i % 20).padStart(2, "0")}`;
    committedFiles.push(makeFile(`${dir}/c-${String(i).padStart(4, "0")}.js`, { status: "M" }));
  }
  mod.storeStatus("/repo", null, { files: unstaged, hasHead: true });
  // Simulate more total files than the limit so the notice item is included too.
  mod.total = 1250;
  mod.committed = {
    key: "base:head",
    base: "abc1234",
    name: "origin/main",
    files: committedFiles,
    total: committedFiles.length,
    unpushed: new Set(),
  };

  const tree = mod.render();
  const vlist = findNode(tree, (n) => n.elTag === "v_virtual_list");
  assert.ok(vlist, "renderChanges should mount a v_virtual_list");

  const scrollbar = findNode(tree, (n) => n.elTag === "Scrollbar");
  assert.ok(scrollbar, "renderChanges should pair v_virtual_list with Scrollbar");
  assert.equal(scrollbar.elProps.listId, vlist.elProps.listId);

  const { count, sizes, getKey } = vlist.elProps;
  assert.ok(count > 1500, `expected >1500 flattened tree items, got ${count}`);
  assert.ok(Array.isArray(sizes), "sizes must be an array");
  assert.equal(sizes.length, count, "sizes.length must match itemCount");

  const keys = [];
  for (let i = 0; i < count; i++) keys.push(getKey(i));
  assert.equal(new Set(keys).size, count, "every virtual list key must be unique");

  // Verify exact heights: first group 30, divided group 34, notice 48, folders/files 28.
  assert.equal(keys[0], "group:unstaged");
  assert.equal(sizes[0], 30);
  const committedGroupIdx = keys.indexOf("group:committed");
  assert.ok(committedGroupIdx > 1000);
  assert.equal(sizes[committedGroupIdx], 34);
  const noticeIdx = keys.indexOf("notice:limit");
  assert.equal(noticeIdx, count - 1);
  assert.equal(sizes[noticeIdx], 48);
  assert.equal(sizes[1], 28);

  // Render only a visible slice [0, 30): must not throw on forbidden handlers, and must call theme() & shared() once.
  counts.theme = 0;
  counts.sharedSelection = 0;
  const firstSlice = renderSlice(vlist, 0, 30);
  assert.equal(firstSlice.length, 30);
  assert.equal(counts.theme, 1, "theme() should be read once per visible range, not per row");
  assert.equal(
    counts.sharedSelection,
    1,
    'shared("better-changes.selection") should be read once per visible range',
  );

  // Render slice containing the divided Committed header and verify pt(4) wrapper without mt(4).
  counts.theme = 0;
  counts.sharedSelection = 0;
  const dividedSlice = renderSlice(vlist, committedGroupIdx, committedGroupIdx + 3);
  assert.equal(dividedSlice.length, 3);
  assert.equal(counts.theme, 1);
  assert.equal(counts.sharedSelection, 1);
  const wrappedHeader = dividedSlice[0];
  assert.equal(wrappedHeader.elProps.h, 34);
  assert.equal(wrappedHeader.elProps.pt, 4);
  assert.equal(wrappedHeader.elProps.mt, undefined);
  const innerHeader = findById(wrappedHeader, "group-committed");
  assert.ok(innerHeader);
  assert.equal(innerHeader.elProps.mt, undefined);
  assert.equal(innerHeader.elProps.border_t, 1);

  // Render slice containing the limit notice item and verify h(48).
  const noticeSlice = renderSlice(vlist, noticeIdx, noticeIdx + 1);
  assert.equal(noticeSlice.length, 1);
  assert.equal(noticeSlice[0].elProps.h, 48);

  // Clicking notice item is a no-op and clears stale press state.
  const box = findById(tree, "changes-list-box");
  box.elHandlers["on_mouse_down:left"]({ bounds: { width: 300 }, local_position: { x: 290 } }, makeCx());
  vlist.elHandlers.on_item_click("notice:limit", makeCx());
  assert.equal(mod.lastPressFromRight, null);

  // Flat view also virtualizes cleanly with zero item handlers and batched host calls.
  mod.view = "flat";
  const flatTree = mod.render();
  const flatVlist = findNode(flatTree, (n) => n.elTag === "v_virtual_list");
  assert.ok(flatVlist);
  counts.theme = 0;
  counts.sharedSelection = 0;
  const flatSlice = renderSlice(flatVlist, 0, 20);
  assert.equal(flatSlice.length, 20);
  assert.equal(counts.theme, 1);
  assert.equal(counts.sharedSelection, 1);
});

test("empty, loading, and error states render plain Message without v_virtual_list", () => {
  const { mod } = createSidebar();

  // Loading state
  mod.loading = true;
  let tree = mod.render();
  assert.equal(findNode(tree, (n) => n.elTag === "v_virtual_list"), null);

  // Empty state
  mod.loading = false;
  tree = mod.render();
  assert.equal(findNode(tree, (n) => n.elTag === "v_virtual_list"), null);

  // Error state
  mod.error = "Not a Git repository";
  tree = mod.render();
  assert.equal(findNode(tree, (n) => n.elTag === "v_virtual_list"), null);
});

test("partially staged file has unique keys and independent selection and actions", () => {
  const { mod, cx, sharedState, themeObj } = createSidebar();
  const partial = makeFile("src/shared.js", { staged: true, unstaged: true });
  mod.storeStatus("/repo", null, { files: [partial], hasHead: true });
  sharedState.set("better-changes.selection", { path: "src/shared.js", scope: "staged" });

  const picks = [];
  const actions = [];
  mod.pick = (file, scope) => picks.push({ path: file.path, scope });
  mod.indexAction = (action, filePath) => actions.push({ action, path: filePath });

  const tree = mod.render();
  const vlist = findNode(tree, (n) => n.elTag === "v_virtual_list");
  const box = findById(tree, "changes-list-box");
  assert.ok(vlist && box);

  const keys = Array.from({ length: vlist.elProps.count }, (_, i) => vlist.elProps.getKey(i));
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(keys.includes("file:staged:src/shared.js"));
  assert.ok(keys.includes("file:unstaged:src/shared.js"));

  const rows = renderSlice(vlist, 0, vlist.elProps.count);
  const stagedRow = rows[keys.indexOf("file:staged:src/shared.js")];
  const unstagedRow = rows[keys.indexOf("file:unstaged:src/shared.js")];
  assert.equal(stagedRow.elProps.bg, themeObj.selected);
  assert.equal(unstagedRow.elProps.bg, undefined);

  // Click body of staged row -> pick("staged")
  box.elHandlers["on_mouse_down:left"]({ bounds: { width: 300 }, local_position: { x: 80 } }, cx);
  vlist.elHandlers.on_item_click("file:staged:src/shared.js", cx);
  assert.deepEqual(picks, [{ path: "src/shared.js", scope: "staged" }]);

  // Click `-` icon of staged row -> unstage
  box.elHandlers["on_mouse_down:left"]({ bounds: { width: 300 }, local_position: { x: 282 } }, cx);
  vlist.elHandlers.on_item_click("file:staged:src/shared.js", cx);
  assert.deepEqual(actions, [{ action: "unstage", path: "src/shared.js" }]);

  // Click body of unstaged row -> pick("unstaged")
  box.elHandlers["on_mouse_down:left"]({ bounds: { width: 300 }, local_position: { x: 80 } }, cx);
  vlist.elHandlers.on_item_click("file:unstaged:src/shared.js", cx);
  assert.deepEqual(picks, [
    { path: "src/shared.js", scope: "staged" },
    { path: "src/shared.js", scope: "unstaged" },
  ]);

  // Click `+` icon of unstaged row -> stage
  box.elHandlers["on_mouse_down:left"]({ bounds: { width: 300 }, local_position: { x: 282 } }, cx);
  vlist.elHandlers.on_item_click("file:unstaged:src/shared.js", cx);
  assert.deepEqual(actions, [
    { action: "unstage", path: "src/shared.js" },
    { action: "stage", path: "src/shared.js" },
  ]);
});

test("dual-action hit testing handles file actions, bulk actions, fallbacks, stale press clearing, and folder toggles", () => {
  const { mod, cx } = createSidebar();
  const files = [
    makeFile("conflict.js", { conflict: true, unstaged: true }),
    makeFile("dir/staged.js", { staged: true, unstaged: false }),
    makeFile("dir/unstaged.js", { staged: false, unstaged: true }),
  ];
  mod.storeStatus("/repo", null, { files, hasHead: true });
  mod.committed = {
    key: "base:head",
    base: "abc1234",
    name: "origin/main",
    files: [makeFile("done.js", { status: "M" })],
    total: 1,
    unpushed: new Set(),
  };

  const picks = [];
  const actions = [];
  mod.pick = (file, scope) => picks.push({ path: file.path, scope });
  mod.indexAction = (action, filePath) => actions.push({ action, path: filePath });

  const renderAndGet = () => {
    const tree = mod.render();
    return {
      vlist: findNode(tree, (n) => n.elTag === "v_virtual_list"),
      box: findById(tree, "changes-list-box"),
    };
  };

  let { vlist, box } = renderAndGet();

  // Rendering all rows (conflict, staged, unstaged, committed, folders, groups) must have zero item handlers.
  const renderedAll = renderSlice(vlist, 0, vlist.elProps.count);
  assert.equal(renderedAll.length, vlist.elProps.count);

  // StatusLetter edge (fromRight = 34 > 32) picks instead of staging.
  box.elHandlers["on_mouse_down:left"]({ bounds: { width: 300 }, local_position: { x: 266 } }, cx);
  vlist.elHandlers.on_item_click("file:unstaged:dir/unstaged.js", cx);
  assert.deepEqual(picks, [{ path: "dir/unstaged.js", scope: "unstaged" }]);
  assert.deepEqual(actions, []);

  // Boundary inside action hit zone (fromRight = 32) stages.
  box.elHandlers["on_mouse_down:left"]({ bounds: { width: 300 }, local_position: { x: 268 } }, cx);
  vlist.elHandlers.on_item_click("file:unstaged:dir/unstaged.js", cx);
  assert.deepEqual(actions, [{ action: "stage", path: "dir/unstaged.js" }]);

  // Stale lastPressFromRight must be cleared after click: next click without press falls back to pick.
  vlist.elHandlers.on_item_click("file:unstaged:dir/unstaged.js", cx);
  assert.equal(picks.length, 2);
  assert.equal(actions.length, 1);

  // Missing coordinates on press fall back to pick / toggleGroup.
  box.elHandlers["on_mouse_down:left"]({}, cx);
  vlist.elHandlers.on_item_click("file:staged:dir/staged.js", cx);
  assert.deepEqual(picks[2], { path: "dir/staged.js", scope: "staged" });

  // Conflict and committed files never trigger indexAction even on the right edge.
  box.elHandlers["on_mouse_down:left"]({ bounds: { width: 300 }, local_position: { x: 290 } }, cx);
  vlist.elHandlers.on_item_click("file:conflict:conflict.js", cx);
  box.elHandlers["on_mouse_down:left"]({ bounds: { width: 300 }, local_position: { x: 290 } }, cx);
  vlist.elHandlers.on_item_click("file:committed:done.js", cx);
  assert.deepEqual(picks.slice(3), [
    { path: "conflict.js", scope: "conflict" },
    { path: "done.js", scope: "committed" },
  ]);
  assert.equal(actions.length, 1);

  // Group header bulk actions: Stage all (fromRight <= 88) & Unstage all (fromRight <= 100).
  box.elHandlers["on_mouse_down:left"]({ bounds: { width: 300 }, local_position: { x: 230 } }, cx);
  vlist.elHandlers.on_item_click("group:unstaged", cx);
  assert.deepEqual(actions[1], { action: "stage", path: null });
  assert.equal(mod.collapsed.has("unstaged"), false);

  box.elHandlers["on_mouse_down:left"]({ bounds: { width: 300 }, local_position: { x: 210 } }, cx);
  vlist.elHandlers.on_item_click("group:staged", cx);
  assert.deepEqual(actions[2], { action: "unstage", path: null });
  assert.equal(mod.collapsed.has("staged"), false);

  // Group header outside bulk zone toggles collapse.
  box.elHandlers["on_mouse_down:left"]({ bounds: { width: 300 }, local_position: { x: 40 } }, cx);
  vlist.elHandlers.on_item_click("group:unstaged", cx);
  assert.equal(mod.collapsed.has("unstaged"), true);

  // Group header with no press (fromRight = null) toggles collapse back open.
  vlist.elHandlers.on_item_click("group:unstaged", cx);
  assert.equal(mod.collapsed.has("unstaged"), false);

  // Group header without bulk action (conflict) toggles collapse even on right edge.
  box.elHandlers["on_mouse_down:left"]({ bounds: { width: 300 }, local_position: { x: 290 } }, cx);
  vlist.elHandlers.on_item_click("group:conflict", cx);
  assert.equal(mod.collapsed.has("conflict"), true);

  // Folder click toggles closed state, bumps closedVersion, notifies, and hides children.
  ({ vlist } = renderAndGet());
  const beforeCount = vlist.elProps.count;
  const closedVersionBefore = mod.closedVersion;
  const notifiedBefore = cx.notified;
  vlist.elHandlers.on_item_click("folder:unstaged:dir", cx);
  assert.equal(mod.closed.has("unstaged:dir"), true);
  assert.equal(mod.closedVersion, closedVersionBefore + 1);
  assert.equal(cx.notified, notifiedBefore + 1);

  ({ vlist } = renderAndGet());
  assert.equal(vlist.elProps.count, beforeCount - 1);
});

test("flattened Changes list is cached across unchanged renders and invalidated on mutations", () => {
  const { mod, cx } = createSidebar();
  const files = [
    makeFile("a/one.js", { unstaged: true }),
    makeFile("a/two.js", { unstaged: true }),
  ];
  mod.storeStatus("/repo", null, { files, hasHead: true });

  mod.render();
  const cached1 = mod.changesListCache.list;
  assert.ok(cached1);

  // Re-rendering without list input changes (e.g., typing commit message) reuses the cached list.
  mod.message = "feat: something";
  mod.typing = true;
  mod.render();
  assert.equal(mod.changesListCache.list, cached1);

  // toggleGroup invalidates cache.
  mod.toggleGroup("unstaged", cx);
  mod.render();
  const cached2 = mod.changesListCache.list;
  assert.notEqual(cached2, cached1);
  assert.equal(cached2.items.length, 1);

  mod.toggleGroup("unstaged", cx);
  mod.render();
  const cached3 = mod.changesListCache.list;
  assert.notEqual(cached3, cached2);

  // Folder toggle invalidates cache.
  const vlist = findNode(mod.render(), (n) => n.elTag === "v_virtual_list");
  vlist.elHandlers.on_item_click("folder:unstaged:a", cx);
  mod.render();
  const cached4 = mod.changesListCache.list;
  assert.notEqual(cached4, cached3);

  // setView invalidates cache.
  mod.setView("flat", cx);
  mod.render();
  const cached5 = mod.changesListCache.list;
  assert.notEqual(cached5, cached4);

  // storeStatus invalidates cache.
  mod.storeStatus("/repo", null, {
    files: [makeFile("a/one.js", { unstaged: true })],
    hasHead: true,
  });
  mod.render();
  const cached6 = mod.changesListCache.list;
  assert.notEqual(cached6, cached5);

  // Reassigning committed invalidates cache.
  mod.committed = {
    key: "base:head",
    base: "abc1234",
    name: "origin/main",
    files: [makeFile("done.js", { status: "M" })],
    total: 1,
    unpushed: new Set(),
  };
  mod.render();
  const cached7 = mod.changesListCache.list;
  assert.notEqual(cached7, cached6);

  // startNewContext resets closed and bumps closedVersion.
  const prevClosedVersion = mod.closedVersion;
  mod.startNewContext(JSON.stringify({ cwd: "/other", on: null }));
  assert.equal(mod.closed.size, 0);
  assert.equal(mod.closedVersion, prevClosedVersion + 1);
});

test("switching context away from a truncated repo resets total and renders Loading changes without v_virtual_list", () => {
  const { mod } = createSidebar();
  const many = Array.from({ length: 1250 }, (_, i) =>
    makeFile(`dir/file-${String(i).padStart(4, "0")}.js`, { unstaged: true }),
  );
  mod.storeStatus("/repo-large", null, { files: many, hasHead: true });
  assert.equal(mod.total, 1250);

  const largeTree = mod.render();
  const largeVlist = findNode(largeTree, (n) => n.elTag === "v_virtual_list");
  assert.ok(largeVlist);
  assert.equal(largeVlist.elProps.getKey(largeVlist.elProps.count - 1), "notice:limit");

  mod.startNewContext(JSON.stringify({ cwd: "/repo-next", on: null }));
  assert.equal(mod.total, 0);
  assert.deepEqual(mod.allFiles, []);

  const nextTree = mod.render();
  assert.equal(findNode(nextTree, (n) => n.elTag === "v_virtual_list"), null);
  const loadingMsg = findNode(
    nextTree,
    (n) => Array.isArray(n.elChildren) && n.elChildren.includes("Loading changes…"),
  );
  assert.ok(loadingMsg, 'expected "Loading changes…" message after startNewContext');

  // Defense-in-depth: even if total > limit while files is empty, never emit a lone notice:limit.
  mod.total = 1250;
  const guardedTree = mod.render();
  assert.equal(findNode(guardedTree, (n) => n.elTag === "v_virtual_list"), null);
});

test("Commit detail virtualizes large commitFiles with zero item handlers, folder toggling, and pick", () => {
  const { mod, cx, counts } = createSidebar();
  mod.tab = "commit";
  mod.selectedCommit = {
    hash: "deadbeef1234567890",
    short: "deadbee",
    author: "Alice",
    at: 1700000000,
    subject: "Massive refactor",
    body: "Line 1\nLine 2\nLine 3",
  };
  const commitFiles = [];
  for (let i = 0; i < 600; i++) {
    const dir = `packages/pkg-${String(i % 15).padStart(2, "0")}`;
    commitFiles.push({
      path: `${dir}/file-${String(i).padStart(4, "0")}.ts`,
      add: 10,
      del: 2,
      binary: false,
      status: "M",
    });
  }
  mod.commitFiles = commitFiles;
  mod.commitFilesLoading = false;
  mod.commitFilesError = null;

  const picks = [];
  mod.pick = (file, scope) => picks.push({ path: file.path, scope });

  const tree = mod.render();
  const vlist = findNode(tree, (n) => n.elTag === "v_virtual_list");
  assert.ok(vlist, "renderCommitChanges should mount a v_virtual_list");
  assert.equal(vlist.elProps.listId, "commit-changes-deadbeef1234567890");

  const scrollbar = findNode(tree, (n) => n.elTag === "Scrollbar");
  assert.ok(scrollbar);
  assert.equal(scrollbar.elProps.listId, vlist.elProps.listId);

  const { count, sizes, getKey } = vlist.elProps;
  assert.ok(count > 600);
  assert.equal(sizes.length, count);
  const keys = Array.from({ length: count }, (_, i) => getKey(i));
  assert.equal(new Set(keys).size, count);
  assert.equal(keys[0], "group:commit");
  assert.equal(sizes[0], 30);

  // Render visible slice: zero forbidden handlers, 1 theme() call, 1 shared() call.
  counts.theme = 0;
  counts.sharedSelection = 0;
  const slice = renderSlice(vlist, 0, 25);
  assert.equal(slice.length, 25);
  assert.equal(counts.theme, 1);
  assert.equal(counts.sharedSelection, 1);

  // Cache reuse on repeated render.
  const cachedCommitList = mod.commitListCache.list;
  mod.render();
  assert.equal(mod.commitListCache.list, cachedCommitList);

  // Clicking non-collapsible commit group header is a no-op.
  const collapsedBefore = mod.collapsed.size;
  vlist.elHandlers.on_item_click("group:commit", cx);
  assert.equal(mod.collapsed.size, collapsedBefore);

  // Clicking a file calls pick(file, "commit", cx).
  vlist.elHandlers.on_item_click("file:commit:packages/pkg-00/file-0000.ts", cx);
  assert.deepEqual(picks, [{ path: "packages/pkg-00/file-0000.ts", scope: "commit" }]);

  // Clicking a folder toggles commit:<path> in closed, bumps closedVersion, and invalidates cache.
  const closedVersionBefore = mod.closedVersion;
  vlist.elHandlers.on_item_click("folder:commit:packages/pkg-00", cx);
  assert.equal(mod.closed.has("commit:packages/pkg-00"), true);
  assert.equal(mod.closedVersion, closedVersionBefore + 1);

  const treeAfterToggle = mod.render();
  const vlistAfter = findNode(treeAfterToggle, (n) => n.elTag === "v_virtual_list");
  assert.notEqual(mod.commitListCache.list, cachedCommitList);
  assert.ok(vlistAfter.elProps.count < count);

  // Empty commit files renders without v_virtual_list.
  mod.commitFiles = [];
  const emptyTree = mod.render();
  assert.equal(findNode(emptyTree, (n) => n.elTag === "v_virtual_list"), null);
});

test("renderHistory preserves interactive GroupHeader and Load more Row handlers outside virtual list", () => {
  const { mod, cx } = createSidebar();
  mod.tab = "commit";
  mod.selectedCommit = null;
  mod.branch = "main";
  mod.commitsDone = false;
  mod.commits = [
    { hash: "aaa111", short: "aaa111", author: "Bob", at: 1700000000, subject: "Init", body: "" },
  ];

  const tree = mod.render();
  const group = findById(tree, "group-branch");
  assert.ok(group);
  assert.equal(typeof group.elHandlers.on_click, "function");

  const loadMore = findById(tree, "commits-more");
  assert.ok(loadMore);
  assert.equal(typeof loadMore.elHandlers.on_click, "function");

  group.elHandlers.on_click({}, cx);
  assert.equal(mod.collapsed.has("branch"), true);
});
