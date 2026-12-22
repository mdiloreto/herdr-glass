import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const host = globalThis.gotoNameHost = {
  terminals: () => [],
  spaces: () => [],
  shared: () => undefined,
};
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== "herdr") return next(specifier, context);
    const names = ["terminals", "spaces", "shared"];
    const source = names.map((n) => `export const ${n} = (...a) => globalThis.gotoNameHost.${n}(...a);`).join("\n");
    return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
  },
});

const { namer } = await import("../name.js");
const { buildIndexData } = await import("../index-core.js");
const { rank } = await import("../score.js");
hook.deregister();

function set({ terminals = [], spaces = [], sharedMap = {} } = {}) {
  host.terminals = () => terminals;
  host.spaces = () => spaces;
  host.shared = (key) => sharedMap[key];
}

// A header title wins over the session label, the tab name and the program name.
{
  set({
    terminals: [{ address: "t1", labels: { "claude.title": "Session label" } }],
    spaces: [{ name: "Work", tabs: [{ id: "tab1", name: "Tab name", named: true }] }],
    sharedMap: { "pane-heads": { p1: { title: "Header title", by: "agent-names" } } },
  });
  const name = namer();
  const pane = { pane: "p1", terminal: "t1", tab: "tab1", status: "working", program: { key: "claude", agent: true, name: "Claude" } };
  assert.equal(name(pane), "Header title");
}

// Header title is cleaned like other names.
{
  set({
    terminals: [],
    spaces: [{ name: "Work", tabs: [{ id: "tab1", name: "Tab", named: true }] }],
    sharedMap: { "pane-heads": { p1: { title: "  ✦  Fix login  " } } },
  });
  const name = namer();
  assert.equal(name({ pane: "p1", tab: "tab1", program: { key: "codex", name: "Codex" } }), "Fix login");
}

// A mod pane goes by its header title and its own title in the index...
{
  set({
    spaces: [{ name: "Work", tabs: [{ id: "tab1", name: "Files" }] }],
    sharedMap: {
      "pane-heads": { pmod: { title: "main.js" } },
      "better-files.titles": { tab1: "Files" },
    },
  });
  const name = namer();
  const modPane = { pane: "pmod", tab: "tab1", mod: "better-files", title: "Files", program: null };
  assert.equal(name(modPane), "main.js · Files");
}

// ...and not for the stored names (so each opened file is not stored).
{
  set({
    spaces: [{ name: "Work", tabs: [{ id: "tab1", name: "Files" }] }],
    sharedMap: {
      "pane-heads": { pmod: { title: "main.js" } },
      "better-files.titles": { tab1: "Files" },
    },
  });
  const name = namer({ skipModHead: true });
  const modPane = { pane: "pmod", tab: "tab1", mod: "better-files", title: "Files", program: null };
  assert.equal(name(modPane), "Files");
}

// Fallbacks for missing or bad heads: fall through to today's behavior.
{
  const terminals = [{ address: "t1", labels: {} }];
  const spaces = [{ name: "Work", tabs: [{ id: "tab1", name: "Tab name", named: true }] }];
  // No telling title, so normal naming falls back to the tab name.
  const pane = { pane: "p1", terminal: "t1", tab: "tab1", status: "working", title: "",
    program: { key: "claude", agent: true, name: "Claude" } };

  // missing map
  set({ terminals, spaces, sharedMap: {} });
  assert.equal(namer()(pane), "Tab name");

  // missing pane
  set({ terminals, spaces, sharedMap: { "pane-heads": { other: { title: "X" } } } });
  assert.equal(namer()(pane), "Tab name");

  // empty title
  set({ terminals, spaces, sharedMap: { "pane-heads": { p1: { title: "" } } } });
  assert.equal(namer()(pane), "Tab name");

  // whitespace-only title
  set({ terminals, spaces, sharedMap: { "pane-heads": { p1: { title: "   " } } } });
  assert.equal(namer()(pane), "Tab name");

  // non-string title
  for (const bad of [42, null, undefined, {}, []]) {
    set({ terminals, spaces, sharedMap: { "pane-heads": { p1: { title: bad } } } });
    assert.equal(namer()(pane), "Tab name", `non-string head ${String(bad)} should fall through`);
  }

  // pane-heads not an object
  set({ terminals, spaces, sharedMap: { "pane-heads": null } });
  assert.equal(namer()(pane), "Tab name");

  // bad head falls through to normal naming (here: the agent's live title).
  const livePane = { ...pane, title: "Fixing the login bug" };
  set({ terminals, spaces, sharedMap: { "pane-heads": { p1: { title: "" } } } });
  assert.equal(namer()(livePane), "Fixing the login bug");
}

// A live agent title before the tab name.
{
  set({
    terminals: [{ address: "t1", labels: {}, cwd: "/repo" }],
    spaces: [{ name: "Work", tabs: [{ id: "tab1", name: "Tab name", named: true }] }],
    sharedMap: {},
  });
  const name = namer();
  const pane = {
    pane: "p1", terminal: "t1", tab: "tab1", status: "working",
    title: "Fixing the login bug", cwd: "/repo",
    program: { key: "codex", agent: true, name: "Codex" },
  };
  assert.equal(name(pane), "Fixing the login bug");
}

// A live agent title still falls back to tab name when there is no telling title.
{
  set({
    terminals: [{ address: "t1", labels: {}, cwd: "/repo" }],
    spaces: [{ name: "Work", tabs: [{ id: "tab1", name: "Tab name", named: true }] }],
    sharedMap: {},
  });
  const name = namer();
  const pane = {
    pane: "p1", terminal: "t1", tab: "tab1", status: "working",
    title: "", cwd: "/repo",
    program: { key: "codex", agent: true, name: "Codex" },
  };
  assert.equal(name(pane), "Tab name");
}

// Bad head on a mod pane falls through to the mod title.
{
  set({
    spaces: [{ name: "Work", tabs: [{ id: "tab1", name: "Files" }] }],
    sharedMap: { "pane-heads": { pmod: { title: "" } }, "better-files.titles": { tab1: "Files" } },
  });
  const modPane = { pane: "pmod", tab: "tab1", mod: "better-files", title: "Files", program: null };
  assert.equal(namer()(modPane), "Files");
  assert.equal(namer({ skipModHead: true })(modPane), "Files");
}

// skipModHead does not hide a non-mod pane's header title.
{
  set({
    terminals: [{ address: "t1", labels: {} }],
    spaces: [{ name: "Work", tabs: [{ id: "tab1", name: "Tab name", named: true }] }],
    sharedMap: { "pane-heads": { p1: { title: "Pane head" } } },
  });
  const pane = { pane: "p1", terminal: "t1", tab: "tab1", status: "working", title: "Some title",
    program: { key: "claude", agent: true, name: "Claude" } };
  assert.equal(namer({ skipModHead: true })(pane), "Pane head");
}

// Escape sequences in a header title leave nothing behind, and one made only of them is no title.
{
  const pane = { pane: "p1", terminal: "t1", tab: "tab1", status: "working", title: "",
    program: { key: "claude", agent: true, name: "Claude" } };
  const spaces = [{ name: "Work", tabs: [{ id: "tab1", name: "Tab name", named: true }] }];
  set({ spaces, sharedMap: { "pane-heads": { p1: { title: "\x1b[31mFix login\x1b[0m" } } } });
  assert.equal(namer()(pane), "Fix login");
  set({ spaces, sharedMap: { "pane-heads": { p1: { title: "\x1b[0m" } } } });
  assert.equal(namer()(pane), "Tab name");
}

// A live title that is only a path is not a name.
for (const title of ["~/code/app", "/home/me/code/app", "· ~/code/app", "C:\\code\\app"]) {
  set({ spaces: [{ name: "Work", tabs: [{ id: "tab1", name: "Tab name", named: true }] }] });
  const pane = { pane: "p1", terminal: "t1", tab: "tab1", status: "working", title, cwd: "/home/me/code/app",
    program: { key: "claude", agent: true, name: "Claude" } };
  assert.equal(namer()(pane), "Tab name", title);
}

// Nor is one behind an agent's mark, while a slash command is a name.
for (const [title, want] of [["OC | ~/code/app", "Tab name"], ["/review auth", "review auth"]]) {
  set({ spaces: [{ name: "Work", tabs: [{ id: "tab1", name: "Tab name", named: true }] }] });
  const pane = { pane: "p1", terminal: "t1", tab: "tab1", status: "working", title, cwd: "/home/me/code/app",
    program: { key: "opencode", agent: true, name: "OpenCode" } };
  assert.equal(namer()(pane), want, title);
}

// Nor is one with what the program adds after it.
for (const [title, key] of [["/home/me/code/app | mateod", "codex"], ["π - /home/me/code/app - app", "pi"], ["/home/me/code/app - app", "pi"]]) {
  set({ spaces: [{ name: "Work", tabs: [{ id: "tab1", name: "Tab name", named: true }] }] });
  const pane = { pane: "p1", terminal: "t1", tab: "tab1", status: "working", title, cwd: "/home/me/code/app",
    program: { key, agent: true, name: key } };
  assert.equal(namer()(pane), "Tab name", title);
}

// A title that only starts like a path is a name; one that is a path is not.
for (const [title, want] of [["/api/v1 endpoint refactor", "api/v1 endpoint refactor"], ["~5 min fix", "5 min fix"],
  ["~ Fix login", "Fix login"], ["~/.zshrc fix", "zshrc fix"], ["(~/app) refactor", "app) refactor"],
  ["C:\\repo fix build", "C:\\repo fix build"], ["/home/me/My Docs/app", "Neovim"], ["//server/share", "Neovim"],
  ["C:/code/app", "Neovim"], ["~", "Neovim"], ["~/My Docs/app", "Neovim"], ["/usr/bin/", "Neovim"]]) {
  set();
  assert.equal(namer()({ pane: "p1", terminal: "t1", title, program: { key: "nvim", name: "Neovim" } }), want, title);
}

// A file name in a mod pane's header keeps its leading dot.
set({ sharedMap: { "pane-heads": { pmod: { title: ".gitignore" } } } });
assert.equal(namer()({ pane: "pmod", tab: "tab1", mod: "better-files", title: "Files", program: null }), ".gitignore · Files");

// A pane header title names the pane and makes its tab findable, with no repeated field.
set({ sharedMap: { "pane-heads": { hp: { title: "Review auth flow" } } } });
const headIndex = buildIndexData({
  sp: [{ id: "local", name: "Work", tabs: [{ id: "ht", name: "Tab label", named: true, panes: 1 }] }],
  ps: [{ pane: "hp", terminal: "th", tab: "ht", title: "Shell title", cwd: "/repo", branch: "main",
    program: { key: "claude", agent: true, name: "Claude" } }],
  terminals: [{ address: "th", labels: {} }],
  userHome: "", prs: {}, order: [], recent: [], here: null, backPane: null, folderState: {},
  name: namer(),
  programOf: (p) => p.program ?? null, modStatus: () => null, prText: () => "",
});
const headPane = headIndex.items.find((it) => it.id === "pane:hp");
const headTab = headIndex.items.find((it) => it.id === "tab:ht");
assert.equal(headPane.label, "Tab label");
assert.equal(headPane.session, "Review auth flow");
assert.equal(headPane.fields.filter((f) => f.text === "Review auth flow").length, 1);
assert.equal(headPane.fields.find((f) => f.text === "Review auth flow").name, "session");
assert.ok(headTab.fields.some((f) => f.name === "member" && f.text === "Review auth flow"));
assert.equal(headTab.fields.filter((f) => f.text === "Review auth flow").length, 1);
assert.equal(rank([headPane, headTab], "review auth")[0]?.item.id, "pane:hp");
assert.ok(rank([headPane, headTab], "review auth").some((r) => r.item.id === "tab:ht"));

// The agent's own session name stays findable when the header says something else, and is not repeated when it does not.
const codex = { key: "codex", agent: true, name: "Codex" }, pi = { key: "pi", agent: true, name: "Pi" };
for (const [program, key, label, extra] of [
  [codex, "agent.title", "Fix auth | billing", ["Fix auth | billing"]],
  [pi, "pi.session", "Refactor billing", ["Refactor billing"]],
  [codex, "agent.title", "Fix auth", []],
  [codex, "agent.title", "✦ fix auth | mateod", []],
  [codex, "agent.title", 42, []],
]) {
  set({ sharedMap: { "pane-heads": { hp: { title: "Fix auth" } } } });
  const { items } = buildIndexData({
    sp: [{ id: "local", name: "Work", tabs: [{ id: "ht", name: "Tab label", named: true, panes: 1 }] }],
    ps: [{ pane: "hp", terminal: "th", tab: "ht", title: "agent", cwd: "/repo", program }],
    terminals: [{ address: "th", labels: { [key]: label } }],
    userHome: "", prs: {}, order: [], recent: [], here: null, backPane: null, folderState: {},
    name: namer(), programOf: (p) => p.program ?? null, modStatus: () => null, prText: () => "",
  });
  for (const id of ["pane:hp", "tab:ht"]) {
    const item = items.find((it) => it.id === id);
    assert.deepEqual(item.fields.filter((f) => f.name === "title").map((f) => f.text), extra, id);
    assert.equal(rank([item], "billing").length, extra.length, id);
  }
}
console.log("name.test.mjs: ok");
