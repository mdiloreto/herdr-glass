const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const { registerHooks } = require("node:module");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const missing = { code: 1, stdout: "", stderr: "" };
let outsideMethods, readMethods, viewerMethods, openMethods, agentMethods, contextMenuMethods, treeMethods;
let host;

const api = {
  herdr: "appHome exec knownAgents readTextFile setShared shared window run spaces panes focused terminals watchFolder agents hc closeOverlay props theme layout openOverlay settings",
  "gpui-kit": "div image svg",
  "gpui-base": "h_flex v_flex Editor EditorState Scrollbar v_virtual_list Popover Textarea",
};
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (!Object.hasOwn(api, specifier)) return next(specifier, context);
    const source = api[specifier].split(" ").map((name) =>
      `export const ${name} = (...args) => globalThis.betterFilesHost.${name}(...args);`,
    ).join("\n");
    return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
  },
});

before(async () => {
  ({ outsideMethods } = await import("../mods/better-files/actions/outside.js"));
  ({ readMethods } = await import("../mods/better-files/files/reads.js"));
  ({ viewerMethods } = await import("../mods/better-files/views/viewer.js"));
  ({ openMethods } = await import("../mods/better-files/actions/open.js"));
  ({ agentMethods } = await import("../mods/better-files/actions/agents.js"));
  ({ contextMenuMethods } = await import("../mods/better-files/views/context-menu.js"));
  ({ treeMethods } = await import("../mods/better-files/views/tree.js"));
});

after(() => hook.deregister());

function world(platform = "linux") {
  const state = new Map();
  const calls = [];
  const runs = [];
  const tasks = [];
  const cx = { notify() {}, spawn(fn) { tasks.push(fn(cx)); }, timer: { after() {} } };
  host = globalThis.betterFilesHost = {
    platform,
    window: () => ({ platform }),
    activeSpace: { id: "s", active: true, folder: "/repo", machine: null, tabs: [] },
    spaces: () => [host.activeSpace],
    panes: () => [],
    terminals: () => [],
    focused: () => null,
    shared: (key) => state.get(key),
    setShared: (key, value) => state.set(key, value),
    exec: async (...args) => { calls.push(args); return host.execute(...args); },
    execute: async () => ok(),
    run: (...args) => runs.push(args),
    agents: () => [],
  };
  const mod = Object.assign({}, outsideMethods, readMethods, viewerMethods, openMethods,
    agentMethods, contextMenuMethods, treeMethods);
  return { mod, cx, state, calls, runs, flush: async () => {
    while (tasks.length) await Promise.all(tasks.splice(0));
  } };
}

test("Linux discovers PATH editors, opens GUI editors with argv, and puts terminal editors in a tab", async () => {
  const { mod, cx, state, calls, runs, flush } = world();
  host.execute = async (bin, args) => {
    if (bin === "sh" && args[2] === "find-editor") {
      return ["code", "nvim"].includes(args.at(-1)) ? ok(`/usr/bin/${args.at(-1)}\n`) : missing;
    }
    return ok();
  };
  mod.findEditors(cx);
  await flush();
  const editors = state.get("better-files.editors");
  assert.deepEqual(editors.map(({ name }) => name), ["VS Code", "Neovim"]);
  const file = { path: "/repo/some dir/it's $(literal).js", on: null };
  await mod.openInEditor(editors[0], file);
  assert.deepEqual(calls.at(-1)[1].slice(-2), ["/usr/bin/code", file.path]);
  await mod.openInEditor(editors[1], file);
  assert.deepEqual(runs.at(-1), ["terminal.open", {
    place: "tab", folder: "/repo/some dir", argv: ["/usr/bin/nvim", file.path],
  }]);
  assert.equal(calls.some(([bin]) => bin === "open" || bin === "mdfind"), false);
});

test("default and reveal dispatch by platform and remote paths cannot reach local apps", async () => {
  for (const [platform, app, reveal, label] of [
    ["linux", ["xdg-open", ["/repo/a b"]], ["xdg-open", ["/repo"]], "Open containing folder"],
    ["macos", ["open", ["/repo/a b"]], ["open", ["-R", "/repo/a b"]], "Show in Finder"],
    ["windows", ["rundll32.exe", ["url.dll,FileProtocolHandler", "C:\\repo\\a b"]],
      ["explorer.exe", ["/select,", "C:\\repo\\a b"]], "Show in File Explorer"],
  ]) {
    const { mod, calls, state } = world(platform);
    const file = { path: platform === "windows" ? "C:/repo/a b" : "/repo/a b", on: null };
    assert.equal(mod.menuItems(file).flat().find(({ id }) => id === "reveal").label, label);
    await mod.openWithDefault(file);
    await mod.revealInFileManager(file);
    assert.deepEqual(calls.map(([bin, args]) => [bin, args]), [app, reveal]);
    host.execute = async () => ({ code: 1, stderr: "unavailable" });
    await mod.openWithDefault(file);
    assert.match(state.get("better-files.error"), /unavailable/);
    const remote = { ...file, on: "host" };
    assert.equal(mod.menuItems(remote).flat().some(({ id }) => ["default", "reveal"].includes(id)), false);
    await mod.openWithDefault(remote);
    await mod.revealInFileManager(remote);
    await mod.openInEditor({ name: "VS Code", command: "code" }, remote);
    assert.equal(calls.length, 3);
    if (platform === "windows") {
      const folder = { ...file, dir: true };
      assert.equal(mod.menuItems(folder).flat().find(({ id }) => id === "reveal").label, "Open in File Explorer");
      await mod.revealInFileManager(folder);
      assert.deepEqual(calls.at(-1).slice(0, 2), ["explorer.exe", ["C:\\repo\\a b"]]);
    }
  }
});

test("macOS keeps bundle settings, and Windows lists the literal cwd and matches Git marks", async () => {
  const mac = world("macos");
  const legacy = { name: "Custom", bundle: "dev.example.Editor" };
  mac.state.set("better-files.editors", [legacy]);
  const choice = mac.mod.menuItems({ path: "/repo/file" }).flat().find(({ label }) => label === "Open in Custom");
  assert.equal(choice.id, "editor-dev.example.Editor");
  await choice.run();
  assert.deepEqual(mac.calls.at(-1).slice(0, 2), ["open", ["-b", legacy.bundle, "/repo/file"]]);
  host.execute = async (bin, args) => bin === "mdfind" && args[0].includes("dev.example.Editor")
    ? ok("/Applications/Editor.app\n") : missing;
  mac.mod.findEditors(mac.cx, [{ name: "Custom", bundle: "dev.example.Editor" }]);
  await mac.flush();
  const editors = mac.state.get("better-files.editors");
  assert.deepEqual(editors.map(({ name }) => name), ["Custom"]);
  await mac.mod.openInEditor(editors[0], { path: "/repo/quoted ' name", on: null });
  assert.deepEqual(mac.calls.at(-1).slice(0, 2), ["open", ["-b", "dev.example.Editor", "/repo/quoted ' name"]]);

  const { mod, calls, runs, cx } = world("windows");
  const root = "C:/repo/[it's here]";
  mod.entries = new Map();
  mod.key = "current";
  mod.root = root;
  host.execute = async (bin, args) => bin === "powershell.exe"
    ? ok('[{"name":"with space.go","dir":false},{"name":"pkg","dir":true}]')
    : args.includes("rev-parse") ? ok("C:\\repo\r\n") : ok("M  [it's here]/with space.go\0");
  await mod.loadFolder("", root, null, mod.key);
  assert.deepEqual(calls[0][2], { cwd: root, on: null });
  assert.equal(calls[0][1].some((arg) => arg.includes(root)), false);
  assert.deepEqual(mod.entries.get("").map(({ name }) => name), ["pkg", "with space.go"]);
  await mod.loadMarks(root, null, mod.key);
  const target = mod.targetOf("with space.go", false);
  assert.equal(target.staged, true);
  mod.showDiff(target, cx);
  assert.deepEqual(runs[0][1].props.source, { cwd: "C:/repo", on: null });
  assert.equal(runs[0][1].props.selection.scope, "staged");
  assert.equal(runs[0][1].props.selection.path, "[it's here]/with space.go");
});

test("focused terminal and shown terminal cwd win, while file panes retain the last folder", () => {
  const { mod } = world();
  host.panes = () => [{ pane: "p", cwd: "/repo/shell", terminal: "t1" }];
  host.terminals = () => [{ address: "ssh/t2", cwd: "/work/claude" }];
  host.focused = () => ({ pane: "p", terminal: "t1" });
  assert.deepEqual(mod.location(), { cwd: "/repo/shell", on: null, space: "s" });
  host.focused = () => ({ pane: "p", terminal: "ssh/t2", shown: "ssh/t2", cwd: "/work/claude-live" });
  assert.deepEqual(mod.location(), { cwd: "/work/claude-live", on: "ssh", space: "s" });
  host.focused = () => ({ pane: null, terminal: "ssh/t2", cwd: null });
  assert.deepEqual(mod.location(), { cwd: "/work/claude", on: "ssh", space: "s" });
  host.focused = () => ({ pane: "viewer", terminal: null, cwd: null });
  assert.deepEqual(mod.location(), { cwd: "/work/claude", on: "ssh", space: "s" });
  host.activeSpace = { id: "s2", active: true, folder: "/other", machine: null };
  assert.deepEqual(mod.location(), { cwd: "/other", on: null, space: "s2" });
});

test("only running Claude uses the statusline worktree label instead of its process cwd", () => {
  const { mod } = world();
  const pane = { pane: "p", terminal: "t1", cwd: "/repo/process", app: "claude-code" };
  const terminal = { address: "t1", labels: { "claude.cwd": "/worktrees/feature" } };
  host.panes = () => [pane];
  host.terminals = () => [terminal];
  host.focused = () => ({ pane: "p", terminal: "t1", cwd: "/repo/live" });
  assert.equal(mod.location().cwd, "/worktrees/feature");
  pane.app = null;
  assert.equal(mod.location().cwd, "/repo/live", "ignore the stale label after Claude exits");
  pane.app = "claude-code";
  terminal.labels = {};
  assert.equal(mod.location().cwd, "/repo/live", "use live cwd when Claude has no label");
});

test("viewer falls back to a bounded real read after the 1 MiB ceiling and preserves remote routing", async (t) => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "better-files-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, "it's $(literal).txt");
  const line = "0123456789abcdefg\n";
  await fs.writeFile(file, line.repeat(65000));
  const { mod, cx, calls, flush } = world();
  host.readTextFile = async () => { throw new Error("Text file exceeds 1 MiB"); };
  host.execute = async (command, args) => ok((await promisify(execFile)(command, args, { maxBuffer: 2_000_000 })).stdout);
  mod.file = { path: file, root: folder, on: "remote" };
  mod.gutterOn = true;
  mod.readFile(cx);
  await flush();
  assert.equal(mod.problem, null);
  assert.equal(mod.text, line.repeat(1000) + "… (file truncated)");
  assert.equal(mod.fileLines().length, 1001);
  assert.equal(mod.fileLines(), mod.fileLines(), "cache the prepared lines across renders");
  assert.equal(calls[0][2].on, "remote");
  assert.equal(calls[0][1].at(-1), file);
  host.readTextFile = async () => { throw new Error("Permission denied"); };
  mod.readFile(cx);
  await flush();
  assert.match(mod.problem, /can't be (read|shown)/);
  assert.equal(calls.length, 1);
});

test("viewer keeps huge lines bounded and preserves following line numbers", async () => {
  const { mod, cx, flush } = world();
  host.readTextFile = async () => "x".repeat(60000) + "\nnext line";
  mod.file = { path: "/repo/log.txt" };
  mod.gutterOn = true;
  mod.readFile(cx);
  await flush();
  const lines = mod.fileLines();
  assert.equal(lines.length, 2);
  assert.equal(lines[0], "x".repeat(2000) + " … (line truncated)");
  assert.equal(lines[1], "next line");
});

test("an interrupted line split does not mark the viewer cache as ready", () => {
  const { mod } = world();
  let attempts = 0;
  mod.text = {
    split() {
      if (++attempts === 1) throw new Error("render interrupted");
      return ["ready on retry"];
    },
  };
  assert.throws(() => mod.fileLines(), /render interrupted/);
  assert.deepEqual(mod.fileLines(), ["ready on retry"]);
  assert.equal(attempts, 2);
});

test("agent compose leaves shell-like text and the absolute file path in a single prompt", async () => {
  const { mod, cx, flush, state, runs } = world();
  const sent = [];
  host.agents = () => [{ address: "t1", title: "Claude" }];
  host.hc = async (argv) => { sent.push(argv); return ok(); };
  mod.editor = { value: () => "Review $(literal)", set_value() {}, focus() {} };
  mod.askForPrompt({ path: "/repo/it's a file", root: "/repo" }, "t1");
  mod.syncCompose(cx);
  mod.sendToAgent(cx);
  await flush();
  assert.deepEqual(sent, [["send", "t1", "Review $(literal)\n\nFile: /repo/it's a file"]]);
  assert.equal(mod.composer, null);
  state.set("better-files.new-agents", [{ key: "claude", name: "Claude", run: ["claude"] }]);
  mod.composer = { target: { path: "/remote/file", root: "/remote", on: "ssh" }, address: "new:claude" };
  mod.sendToAgent(cx);
  assert.deepEqual(runs[0], ["space.new", {
    folder: "/remote", machine: "ssh", argv: ["claude"], task: "Review $(literal)\n\nFile: /remote/file",
  }]);
});
