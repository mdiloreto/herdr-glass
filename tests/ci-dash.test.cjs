const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

let CiDash, temp;

before(async () => {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true, value: { getItem: () => null },
  });
  temp = await fs.mkdtemp(path.join(os.tmpdir(), "ci-dash-test-"));
  await fs.writeFile(path.join(temp, "package.json"), '{"type":"module"}');
  await fs.cp(path.resolve(__dirname, "../mods/ci-dash"), path.join(temp, "mod"), { recursive: true });
  const packages = {
    "gpui-kit": "export class View {}; export const div = null, svg = null;",
    "gpui-base": `
      export const v_flex = null, h_flex = null, TextView = null, Input = null;
      export const InputState = { new: () => ({
        text: "", on() {}, set_value(text) { this.text = text; }, value() { return this.text; },
      }) };
    `,
    herdr: [
      "spaces", "panes", "terminals", "focused", "exec", "home", "window",
      "theme", "notify", "props", "settings", "shared", "setShared", "closeOverlay", "pickFolder",
    ].map((name) => `export const ${name} = (...args) => globalThis.__ciDashHost.${name}(...args);`).join("\n"),
  };
  for (const [name, source] of Object.entries(packages)) {
    const dir = path.join(temp, "node_modules", name);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "package.json"), '{"type":"module","main":"index.js"}');
    await fs.writeFile(path.join(dir, "index.js"), source);
  }
  CiDash = (await import(pathToFileURL(path.join(temp, "mod/main.js")))).default;
});

after(async () => {
  if (temp) await fs.rm(temp, { recursive: true, force: true });
});

const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const fail = (stderr = "") => ({ code: 1, stdout: "", stderr });
const repoInfo = ok(JSON.stringify({
  nameWithOwner: "test/project", url: "https://github.com/test/project", defaultBranchRef: { name: "main" },
}));
const artifact = { id: 9, name: "build logs.zip" };

function harness(props = {}) {
  const host = {
    space: [], pane: [], terminal: [], focus: null,
    checkouts: new Map(), prefs: new Map(), calls: [],
    opener: ok(),
  };
  globalThis.__ciDashHost = {
    spaces: () => host.space,
    panes: () => host.pane,
    terminals: () => host.terminal,
    focused: () => host.focus,
    home: () => "/home/test",
    window: () => ({ platform: "linux" }),
    shared: (key) => host.prefs.get(key),
    exec: async (command, args, options = {}) => {
      host.calls.push({ command, args, options });
      const checkout = host.checkouts.get(JSON.stringify([options.on ?? null, options.cwd]));
      if (command === "git" && args.includes("--show-toplevel")) return checkout ? ok(`${checkout.root}\n`) : fail();
      if (command === "git" && (args[0] === "symbolic-ref" || args[0] === "branch")) {
        return checkout?.branch ? ok(`${checkout.branch}\n`) : fail();
      }
      if (command === "gh" && args[0] === "repo") {
        return checkout?.view || (checkout || args[2] === "test/project" ? repoInfo : fail("not a git repository"));
      }
      if (command === "gh" && args[0] === "api") return ok('{"workflow_runs":[]}');
      if (command === "gh" && args[1] === "download") return host.downloadResult ?? ok();
      if (command === "test") return ok();
      if (command === "xdg-open") return host.opener;
      throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
    },
  };
  const tasks = [];
  const cx = {
    focus_handle() {}, timer: { every() {} }, notify() {},
    spawn(fn) { tasks.push(fn(cx)); },
  };
  const dash = new CiDash();
  dash.init({ tab: "runs", ...props }, cx);
  return {
    host, dash, cx,
    checkout(cwd, { root = cwd, on = null, ...git } = {}) {
      host.checkouts.set(JSON.stringify([on, cwd]), { root, ...git });
    },
    async settled(skip = 0) {
      while (tasks.length > skip) await Promise.all(tasks.splice(skip));
    },
    async resolve() {
      dash.ensureContext(cx);
      await this.settled();
    },
  };
}

function space(id, machine, folder, tab = "current") {
  return { id, machine, folder, active: true, tabs: [{ id: tab, active: true }, { id: "other", active: false }] };
}

function terminal(pane, cwd, { tab = "current", on = null, branch = null, app = null, focused = false } = {}) {
  return { pane, terminal: on ? `${on}/${pane}` : pane, cwd, tab, branch, app, focused };
}

function focus(space, pane) {
  return { space, tab: pane.tab, pane: pane.pane, cwd: pane.cwd, terminal: pane.terminal };
}

test("the focused Claude pane resolves the labeled worktree and that checkout's branch", async () => {
  const h = harness();
  const claude = terminal("agent", "/repo", { app: "claude-code", branch: "main" });
  h.host.space = [space("work", null, "/repo")];
  h.host.pane = [terminal("shell", "/else"), claude];
  h.host.focus = focus("work", claude);
  h.host.terminal = [{ address: "agent", labels: { "claude.cwd": "/worktree" } }];
  h.checkout("/repo");
  h.checkout("/worktree", { branch: "feature" });

  await h.resolve();
  assert.equal(h.dash.gh.cwd, "/worktree");
  assert.equal(h.dash.branch, "feature");

  h.checkout("/worktree", { branch: "updated" });
  h.dash.tick(h.cx);
  await h.settled();
  assert.equal(h.dash.branch, "updated");

  claude.app = "codex";
  await h.resolve();
  assert.equal(h.dash.gh.cwd, "/repo");
  assert.equal(h.dash.branch, "main");
});

test("active tab and cache stay within the current space and machine", async () => {
  const h = harness();
  const here = terminal("local", "/worktree", { branch: "local" });
  const remote = terminal("remote", "/remote-worktree", { on: "build", branch: "remote" });
  const inactive = terminal("inactive", "/inactive", { tab: "other", branch: "wrong" });
  const panel = { pane: "ci", tab: "current", terminal: null, cwd: null };
  h.checkout("/worktree");
  h.checkout("/second");
  h.checkout("/remote", { on: "build" });
  h.host.space = [space("work", null, "/initial")];
  h.host.pane = [inactive, remote, here];
  h.host.focus = null;

  await h.resolve();
  assert.equal(h.dash.gh.cwd, "/worktree");

  h.host.pane = [inactive, remote, panel];
  h.host.focus = focus("work", panel);
  await h.resolve();
  assert.equal(h.dash.gh.cwd, "/worktree");
  assert.equal(h.dash.branch, null);

  h.host.space = [space("second", null, "/second")];
  await h.resolve();
  assert.equal(h.dash.gh.cwd, "/second");
  assert.equal(h.dash.branch, null);

  h.host.space = [space("work", "build", "/remote")];
  h.host.pane = [inactive, here, panel];
  h.host.focus = focus("work", here); // Stale model focus with matching tab and space IDs.
  await h.resolve();
  assert.equal(h.dash.gh.cwd, "/remote");
  assert.equal(h.dash.gh.on, "build");
  assert.equal(h.dash.branch, null);
});

test("detached terminal focus routes to its own machine and never borrows the space folder", async () => {
  const h = harness();
  h.host.space = [space("work", null, "/local")];
  h.host.pane = [terminal("local", "/local", { branch: "local" })];
  h.host.focus = { space: "work", tab: "current", pane: null, terminal: "build/agent", cwd: "/remote" };
  h.checkout("/local");
  h.checkout("/remote", { on: "build", branch: "remote" });

  await h.resolve();
  assert.equal(h.dash.gh.on, "build");
  assert.equal(h.dash.gh.cwd, "/remote");
  assert.equal(h.dash.branch, "remote");

  h.host.focus.cwd = null;
  h.host.focus.terminal = "other/agent";
  await h.resolve();
  assert.equal(h.dash.gh.on, "build");
  assert.equal(h.dash.branch, null);
  assert.equal(h.host.calls.some(({ options }) => options.on === "other" && options.cwd === "/local"), false);
});

test("same-directory branch changes clear a detached branch and a non-git miss keeps browsing only", async () => {
  const h = harness();
  const pane = terminal("shell", "/repo", { branch: "main" });
  h.host.space = [space("work", null, "/repo")];
  h.host.pane = [pane];
  h.host.focus = focus("work", pane);
  h.checkout("/repo");
  await h.resolve();
  assert.equal(h.dash.branch, "main");

  pane.branch = "renamed";
  await h.resolve();
  assert.equal(h.dash.branch, "renamed");
  pane.branch = null;
  await h.resolve();
  assert.equal(h.dash.branch, null);

  pane.cwd = "/scratch";
  h.host.focus = focus("work", pane);
  await h.resolve();
  assert.equal(h.dash.repo.slug, "test/project");
  h.dash.download(1, artifact, h.cx);
  await h.settled();
  assert.equal(h.host.calls.some(({ args }) => args[1] === "download"), false);
});

test("same-repo worktrees preserve browsing and route artifact destinations to the current checkout", async () => {
  const h = harness();
  const pane = terminal("shell", "/one/src");
  h.host.space = [space("work", null, "/one")];
  h.host.pane = [pane];
  h.host.focus = focus("work", pane);
  h.checkout("/one/src", { root: "/one" });
  h.checkout("/two/src", { root: "/two" });
  await h.resolve();
  h.dash.runFilter.set_value("still here");
  h.dash.download(1, artifact, h.cx);
  await h.settled();

  pane.cwd = "/two/src";
  h.host.focus = focus("work", pane);
  await h.resolve();
  assert.equal(h.dash.runFilter.value(), "still here");
  assert.equal(h.dash.lastDir, "");
  h.dash.download(1, artifact, h.cx);
  await h.settled();
  const downloads = h.host.calls.filter(({ args }) => args[1] === "download");
  assert.deepEqual(downloads.map(({ args, options }) => [options.cwd, args[args.indexOf("--dir") + 1]]), [
    ["/one/src", "/one/.ci-dash/artifacts/1/build logs.zip"],
    ["/two/src", "/two/.ci-dash/artifacts/1/build logs.zip"],
  ]);
  assert.equal(h.dash.lastDir, "/two/.ci-dash/artifacts/1/build logs.zip");
});

test("an explicit repo override downloads to the current folder without a git checkout", async () => {
  const h = harness({ repo: "test/project" });
  const pane = terminal("shell", "/non-git");
  h.host.space = [space("override", null, "/non-git")];
  h.host.pane = [pane];
  h.host.focus = focus("override", pane);
  await h.resolve();

  assert.equal(h.dash.repo.slug, "test/project");
  h.dash.download(1, artifact, h.cx);
  await h.settled();
  const download = h.host.calls.find(({ args }) => args[1] === "download");
  assert.equal(download?.options.cwd, "/non-git");
  assert.equal(download.args[download.args.indexOf("--dir") + 1], "/non-git/.ci-dash/artifacts/1/build logs.zip");

  h.host.space = [space("override-without-folder", null, "")];
  h.host.pane = [];
  h.host.focus = null;
  await h.resolve();
  assert.equal(h.dash.gh.cwd, undefined);
  h.dash.download(1, artifact, h.cx);
  await h.settled();
  assert.equal(h.host.calls.filter(({ args }) => args[1] === "download").length, 1);
});

test("Linux opens local folders as one argv entry and reports a failed opener", async () => {
  const h = harness();
  const pane = terminal("shell", "/repo");
  h.host.space = [space("work", null, "/repo")];
  h.host.pane = [pane];
  h.host.focus = focus("work", pane);
  h.checkout("/repo");
  h.host.prefs.set("ci-dash.downloadDir", "/artifacts with spaces");
  h.host.opener = fail("no file manager");
  await h.resolve();

  h.dash.openArtifactsFolder(h.cx);
  await h.settled();
  assert.deepEqual(h.host.calls.find(({ command }) => command === "xdg-open")?.args, ["/artifacts with spaces"]);
  assert.match(h.dash.note, /Could not open .*no file manager/);
});

test("a slow repo lookup cannot publish after focus moves or allow a stale download", async () => {
  const h = harness();
  const pane = terminal("shell", "/first");
  h.host.space = [space("work", null, "/first")];
  h.host.pane = [pane];
  h.host.focus = focus("work", pane);
  h.checkout("/first");
  await h.resolve();

  let finishLookup;
  h.checkout("/slow", { view: new Promise((resolve) => { finishLookup = resolve; }) });
  pane.cwd = "/slow";
  h.host.focus = focus("work", pane);
  h.dash.download(1, artifact, h.cx);
  h.dash.ensureContext(h.cx);

  pane.cwd = "/missing";
  h.host.focus = focus("work", pane);
  h.dash.ensureContext(h.cx);
  finishLookup(repoInfo);
  await h.settled();
  assert.equal(h.dash.gh.cwd, "/first");
  h.dash.download(1, artifact, h.cx);
  await h.settled();
  assert.equal(h.host.calls.some(({ args }) => args[1] === "download"), false);
});

test("a completed download on the previous machine cannot restore its path or open it", async () => {
  const h = harness();
  h.host.space = [space("fleet", null, "/repo")];
  h.checkout("/repo");
  h.checkout("/repo", { on: "build" });
  h.host.prefs.set("ci-dash.downloadDir", "/local downloads");
  h.host.prefs.set("ci-dash.openAfterDownload", true);
  await h.resolve();

  let finishDownload;
  h.host.downloadResult = new Promise((resolve) => { finishDownload = resolve; });
  h.dash.download(1, artifact, h.cx);
  h.host.space = [space("fleet", "build", "/repo")];
  h.dash.ensureContext(h.cx);
  await h.settled(1); // Leave the previous machine's download in flight.
  finishDownload(ok());
  await h.settled();
  assert.equal(h.dash.artifactStatus(1, artifact), "available");
  assert.equal(h.dash.lastDir, "");

  h.host.downloadResult = ok();
  h.dash.download(1, artifact, h.cx);
  await h.settled();
  h.dash.openArtifactsFolder(h.cx);
  await h.settled();
  assert.deepEqual(h.host.calls.filter(({ args }) => args[1] === "download")
    .map(({ args, options }) => [options.on, args[args.indexOf("--dir") + 1]]), [
    [null, "/local downloads/1/build logs.zip"],
    ["build", "/repo/.ci-dash/artifacts/1/build logs.zip"],
  ]);
  assert.equal(h.host.calls.some(({ command }) => command === "xdg-open" || command === "test"), false);
});
