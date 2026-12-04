// Plain node, no dependencies: node test/prs.test.mjs
import assert from "node:assert/strict";
import { pickPr, prText, ttlOf, refreshPrs } from "../prs.js";

const it = (number, extra = {}) => ({ number, title: `t${number}`, state: "OPEN", isDraft: false, headRefName: "b", isCrossRepository: false, url: `u${number}`, ...extra });

// pickPr: same-repo head only, open first, else newest.
assert.equal(pickPr([], "b"), null);
assert.equal(pickPr(null, "b"), null);
assert.equal(pickPr([it(1, { headRefName: "x" })], "b"), null);
assert.equal(pickPr([it(1, { isCrossRepository: true })], "b"), null);
assert.deepEqual(pickPr([it(1)], "b"), { number: 1, title: "t1", state: "OPEN", isDraft: false, url: "u1" });
assert.equal(pickPr([it(5, { state: "MERGED" }), it(3)], "b").number, 3);
assert.equal(pickPr([it(5, { state: "MERGED" }), it(7, { state: "CLOSED" })], "b").number, 7);
assert.equal(pickPr([it(2), it(4)], "b").number, 4);

// prText
assert.equal(prText(null), "");
assert.equal(prText(it(9)), "#9 t9");
assert.equal(prText(it(9, { isDraft: true })), "#9 t9 · draft");
assert.equal(prText(it(9, { state: "MERGED" })), "#9 t9 · merged");
assert.equal(prText(it(9, { state: "CLOSED", isDraft: true })), "#9 t9 · closed");

// TTLs: open 2 min, merged/closed 1 h, none 10 min, failed 30 s.
assert.equal(ttlOf({ pr: it(1) }), 120_000);
assert.equal(ttlOf({ pr: it(1, { state: "MERGED" }) }), 3_600_000);
assert.equal(ttlOf({ pr: null }), 600_000);
assert.equal(ttlOf({ pr: it(1), failed: true }), 30_000);

// refreshPrs against fakes.
function world({ ghFail = false } = {}) {
  const store = {}, calls = [];
  const exec = async (cmd, args, opts) => {
    calls.push([cmd, ...args].join(" "));
    if (cmd === "git") {
      const cwd = args[1];
      if (cwd === "/nogit") return { code: 128, stdout: "", stderr: "" };
      if (args.includes("--git-common-dir")) return { code: 0, stdout: "/repo/.git\n", stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    }
    if (ghFail) throw new Error("gh down");
    if (args.includes("--head")) return { code: 0, stdout: "[]", stderr: "" };
    return { code: 0, stdout: JSON.stringify([it(11, { headRefName: "feat" }), it(12, { headRefName: "draft", isDraft: true })]), stderr: "" };
  };
  const pane = (n, cwd, branch, tab = "t1") => ({ pane: `p${n}`, tab, cwd, branch });
  const api = {
    exec, shared: (k) => store[k], setShared: (k, v) => { store[k] = JSON.parse(JSON.stringify(v)); },
    panes: () => [pane(1, "/repo", "feat"), pane(2, "/repo/.worktrees/w", "draft"), pane(3, "/repo", "main"), pane(4, "/repo", "none"),
      pane(5, "/repo", "HEAD"), pane(6, "/nogit", "feat"), pane(7, "/repo", "feat", "remote")],
    spaces: () => [{ machine: null, tabs: [{ id: "t1" }] }, { machine: "box", tabs: [{ id: "remote" }] }],
  };
  return { api, store, calls };
}

{
  const { api, store, calls } = world();
  await refreshPrs(api);
  assert.deepEqual(Object.keys(store["goto.prs"]).sort(), ["/repo/.worktrees/w::draft", "/repo::feat", "/repo::none"]);
  assert.equal(store["goto.prs"]["/repo::feat"].number, 11);
  assert.equal(store["goto.prs"]["/repo/.worktrees/w::draft"].isDraft, true);
  assert.equal(store["goto.prs"]["/repo::none"], null);
  const gh = calls.filter((c) => c.startsWith("gh"));
  assert.equal(gh.filter((c) => c.includes("--author @me")).length, 1, "one list per repo");
  assert.equal(gh.filter((c) => c.includes("--head none")).length, 1, "head lookup for the branch not in the list");
  assert.equal(gh.length, 2);
  // Fresh cache: nothing more to call.
  const n = calls.length;
  await refreshPrs(api);
  assert.equal(calls.filter((c) => c.startsWith("gh")).length, 2);
  assert.ok(calls.length > n, "git is still asked for the repo key");
}

{
  // A failed gh leaves old data and caches the failure for 30 s.
  const { api, store, calls } = world({ ghFail: true });
  store["goto.prcache"] = { lists: {}, heads: { "/repo/.git::feat": { at: 0, pr: { number: 3, title: "old", state: "OPEN", isDraft: false, url: "u" } } } };
  await refreshPrs(api);
  assert.equal(store["goto.prs"]["/repo::feat"].number, 3);
  assert.equal(store["goto.prcache"].heads["/repo/.git::feat"].failed, true);
  const n = calls.filter((c) => c.startsWith("gh")).length;
  await refreshPrs(api);
  assert.equal(calls.filter((c) => c.startsWith("gh")).length, n, "failure is not retried within 30 s");
}

{
  // A Claude worktree can differ from the process cwd. Resolve its own branch.
  const { api, store, calls } = world();
  const exec = api.exec;
  api.exec = (cmd, args, opts) => args.includes("symbolic-ref")
    ? Promise.resolve({ code: 0, stdout: "draft\n" })
    : exec(cmd, args, opts);
  api.panes = () => [
    { pane: "claude", tab: "t1", terminal: "t168", program: { key: "claude", agent: true }, cwd: "/repo", branch: "main" },
    { pane: "remote", tab: "t1", terminal: "box/t1", cwd: "/remote", branch: "feat" },
  ];
  api.terminals = () => [{ address: "t168", labels: { "claude.cwd": "/repo/.worktrees/w" } }];
  await refreshPrs(api);
  assert.equal(store["goto.prs"]["/repo/.worktrees/w::"]?.number, 12);
  assert.equal(store["goto.prs"]["/repo/.worktrees/w::"]?.branch, "draft");
  assert.ok(calls.some((call) => call.startsWith("git -C /repo/.worktrees/w ")));
  assert.ok(calls.every((call) => !call.includes("/remote")));
  api.exec = (cmd, args, opts) => args.includes("symbolic-ref")
    ? Promise.resolve({ code: 1, stdout: "" })
    : exec(cmd, args, opts);
  await refreshPrs(api);
  assert.deepEqual(store["goto.prs"], {}, "a detached worktree cannot reuse its old PR");
}

{
  // Worktrees made by Branch PR can use a branch name unrelated to the PR head.
  const { api, store, calls } = world();
  const exec = api.exec;
  let binding = "other/project#50";
  let ghUnavailable = false;
  let shownWhenChanged, shownWhenRemoved;
  api.panes = () => ["/repo", "/repo/.worktrees/w"].map((cwd) => ({ tab: "t1", cwd, branch: "renamed" }));
  api.exec = async (cmd, args, opts) => {
    if (args.includes("--get-regexp")) {
      calls.push("git config bindings");
      return binding ? { code: 0, stdout: `branch.renamed.herdr-pr ${binding}\n` } : { code: 1, stdout: "" };
    }
    if (cmd === "gh" && args[1] === "view") {
      calls.push(args.slice(0, 5).join(" "));
      if (ghUnavailable) return { code: 1, stdout: "" };
      if (args[4] === "another/project") {
        shownWhenChanged = store["goto.prs"]["/repo::renamed"];
        return { code: 1, stdout: "" };
      }
      return { code: 0, stdout: JSON.stringify({ number: 50, title: "Cross-repo PR", url: "https://github.com/other/project/pull/50", state: "OPEN" }) };
    }
    if (args.includes("--head")) shownWhenRemoved = store["goto.prs"]["/repo::renamed"];
    return exec(cmd, args, opts);
  };
  await refreshPrs(api);
  assert.equal(store["goto.prs"]["/repo::renamed"]?.number, 50);
  assert.equal(store["goto.prs"]["/repo/.worktrees/w::renamed"]?.number, 50);
  assert.equal(calls.filter((c) => c === "git config bindings").length, 1);
  assert.deepEqual(calls.filter((c) => c.startsWith("pr ")), ["pr view 50 --repo other/project"]);
  assert.ok(!calls.some((c) => c.startsWith("gh pr list")));
  await refreshPrs(api);
  assert.equal(calls.filter((c) => c.startsWith("pr view")).length, 1, "fresh binding cache");

  store["goto.prcache"].bound[binding].at = 0;
  ghUnavailable = true;
  await refreshPrs(api);
  assert.equal(store["goto.prs"]["/repo::renamed"]?.number, 50, "an unchanged binding retains its PR during an API failure");
  ghUnavailable = false;

  binding = "another/project#50";
  await refreshPrs(api);
  assert.ok(!shownWhenChanged, "a changed binding invalidates the old PR before reading the new one");
  assert.equal(store["goto.prs"]["/repo::renamed"], null);
  binding = "other/project#50";
  await refreshPrs(api);
  assert.equal(store["goto.prs"]["/repo::renamed"]?.number, 50);
  binding = "";
  await refreshPrs(api);
  assert.ok(!shownWhenRemoved, "removing a binding invalidates the bound PR before looking up the branch");
  assert.equal(store["goto.prs"]["/repo::renamed"], null);
  assert.ok(calls.some((c) => c.includes("--head renamed")), "removing the binding restores branch discovery");
}

{
  // Publish all cached PRs while a stale branch in the first repo is still loading.
  const store = {
    "goto.prcache": { lists: {}, heads: { "/cached/.git::feat": { at: Date.now(), pr: it(42) } } },
    "goto.prs": { "/cold::feat": it(50) },
  };
  let finish;
  const cold = new Promise((resolve) => { finish = resolve; });
  let started;
  const loading = new Promise((resolve) => { started = resolve; });
  const refresh = refreshPrs({
    exec: async (cmd, args) => {
      if (cmd === "gh") { started(); return cold; }
      return args.includes("--git-common-dir") ? { code: 0, stdout: `${args[1]}/.git` } : { code: 1, stdout: "" };
    },
    panes: () => ["/cold", "/cached"].map((cwd) => ({ tab: "tab", cwd, branch: "feat" })),
    spaces: () => [{ tabs: [{ id: "tab" }] }],
    shared: (key) => store[key], setShared: (key, value) => { store[key] = value; },
  });
  await loading;
  try {
    assert.equal(store["goto.prs"]["/cached::feat"]?.number, 42);
    assert.equal(store["goto.prs"]["/cold::feat"]?.number, 50);
  } finally {
    finish({ code: 0, stdout: JSON.stringify([it(51, { headRefName: "feat" })]) });
    await refresh;
  }
  assert.equal(store["goto.prs"]["/cold::feat"]?.number, 51);
}

{
  const { api, store } = world();
  const published = [];
  const setShared = api.setShared;
  api.setShared = (key, value) => {
    if (key === "goto.prs") published.push(Object.keys(value));
    setShared(key, value);
  };
  await refreshPrs(api);
  assert.equal(published.length, 2, "one Git discovery snapshot and one GitHub update for the repo");
  assert.equal(Object.keys(store["goto.prs"]).length, 3);
}

{
  // Never throws.
  await refreshPrs({ panes: () => { throw new Error("x"); } });
}

console.log("prs ok");
