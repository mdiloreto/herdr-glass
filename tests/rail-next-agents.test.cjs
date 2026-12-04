const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

const agentsPath = resolve(__dirname, "../mods/rail-next/views/agents.js");
const agentsSource = readFileSync(agentsPath, "utf8")
  .replace(/^import[\s\S]*?from\s+["'][^"']+["'];$/gm, "")
  .replace("export function namePrefix", "function namePrefix")
  .replace("export class Agents", "class Agents");

// Minimal GPUI chainable node stub that records ids and children so tests can inspect
// rendered rows and count host calls without launching Herdr App.
function makeEl(kind = "div") {
  const node = { kind, idVal: null, text: [], kids: [] };
  const proxy = new Proxy(node, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop === "id") return (v) => { target.idVal = v; return proxy; };
      if (prop === "child") return (c) => {
        if (typeof c === "string" || typeof c === "number") target.text.push(String(c));
        else if (c) target.kids.push(c);
        return proxy;
      };
      if (prop === "children") return (arr) => {
        for (const c of arr ?? []) {
          if (typeof c === "string" || typeof c === "number") target.text.push(String(c));
          else if (c) target.kids.push(c);
        }
        return proxy;
      };
      if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
      return () => proxy;
    },
  });
  return proxy;
}

function collectIds(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (node.idVal) out.push(node.idVal);
  for (const k of node.kids ?? []) collectIds(k, out);
  return out;
}

function collectTexts(node, out = []) {
  if (!node || typeof node !== "object") return out;
  for (const t of node.text ?? []) out.push(t);
  for (const k of node.kids ?? []) collectTexts(k, out);
  return out;
}

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function mountAgents({ sidebarWidth = 268, agentList, paneList, terminalList, spaceList }) {
  let panesCalls = 0;
  const sharedState = new Map([["layout", "glass-insights"], ["agents.sort", "priority"]]);
  const storage = new Map([["changed", "{}"], ["pins", "[]"]]);
  const host = {
    fs: { readdir: async () => [] },
    div: () => makeEl("div"),
    image: () => makeEl("image"),
    svg: () => makeEl("svg"),
    v_flex: () => makeEl("v_flex"),
    h_flex: () => makeEl("h_flex"),
    agents: () => agentList,
    checking: () => true,
    hc: async () => ({ code: 0, stdout: "" }),
    machines: () => [],
    props: () => ({ showDrafts: false }),
    terminals: () => terminalList,
    panes: () => {
      panesCalls += 1;
      return paneList;
    },
    focused: () => ({ agent: agentList[0]?.address ?? null }),
    spaces: () => spaceList,
    run: () => null,
    theme: () => ({
      chrome: "#111", border: "#222", foreground: "#eee", muted: "#999", dim: "#666",
      hover: "#333", raised: "#444", selected: "#555", surface: "#000", accent: "#0af",
      input: "#777", working: "#0f0", blocked: "#f00", done: "#0cf", idle: "#888",
    }),
    shared: (k) => sharedState.get(k),
    setShared: (k, v) => { sharedState.set(k, v); return null; },
    setAgentOrder: () => null,
    layout: () => ({ id: "root", children: [{ id: "sidebar", size: { px: sidebarWidth } }] }),
    appHome: () => "/tmp/app",
    readTextFile: async () => null,
    findNode,
    TEXT: { badge: 10, avatar: 10.5, caption: 11, label: 11.5, small: 12, menu: 12.8, body: 13 },
    Icon: () => makeEl("icon"),
    IconButton: () => makeEl("icon-btn"),
    GroupHeader: ({ id }) => makeEl("group").id(id),
    Menu: () => makeEl("menu"),
    MenuLabel: () => makeEl("menu-label"),
    MenuOption: () => makeEl("menu-option"),
    createDraftMonitor: () => ({ has: () => false, refresh: async () => {}, close() {} }),
    idleRingColor: (_t, _show, _draft, fallback) => fallback,
    promoteDrafts: (list) => list,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, v),
    },
    console,
    Date,
    Set,
    Map,
    Array,
    Object,
    JSON,
    Math,
    String,
    Boolean,
    Infinity,
  };
  const view = runInNewContext(`${agentsSource}\nnew Agents()`, host, { filename: agentsPath });
  const cx = {
    focus_handle: () => ({}),
    timer: { every: () => ({ cancel() {} }) },
    spawn: () => {},
    notify: () => {},
  };
  view.init(null, cx);
  return {
    view,
    cx,
    getPanesCalls: () => panesCalls,
    resetPanesCalls: () => { panesCalls = 0; },
    setSidebarWidth: (w) => { sidebarWidth = w; },
  };
}

function fixtureAgents() {
  const prog = { key: "claude", name: "Claude Code", icon: null, tint: false, agent: true };
  const agentList = [
    { address: "t1", pane: "p1", space: "s1", space_name: "herdr-glass", tab: "tb1", tab_name: "coord", status: "working", title: "Coordinator", program: prog, seq: 1, focused: true },
    { address: "t2", pane: "p2", space: "s1", space_name: "herdr-glass", tab: "tb2", tab_name: "lane-a", status: "working", title: "Lane A", program: prog, seq: 2, focused: false },
    { address: "t3", pane: "p3", space: "s1", space_name: "herdr-glass", tab: "tb3", tab_name: "lane-b", status: "idle", title: "Lane B", program: prog, seq: 3, focused: false },
    { address: "t4", pane: "p4", space: "s1", space_name: "herdr-glass", tab: "tb4", tab_name: "lane-c", status: "done", title: "Lane C", program: prog, seq: 4, focused: false },
  ];
  const paneList = [
    { pane: "p1", tab: "tb1", terminal: "t1", branch: "main", focused: true, program: prog },
    { pane: "p2", tab: "tb2", terminal: "t2", branch: "feat/alpha", focused: false, program: prog },
    { pane: "p3", tab: "tb3", terminal: "t3", branch: "fix/beta", focused: false, program: prog },
    { pane: "p4", tab: "tb4", terminal: "t4", branch: "chore/gamma", focused: false, program: prog },
  ];
  const terminalList = [
    { address: "t1", state: "live", status: "working", name: "coord", program: prog },
    { address: "t2", state: "live", status: "working", name: "lane-a", parent: "t1", program: prog },
    { address: "t3", state: "live", status: "idle", name: "lane-b", parent: "t1", program: prog },
    { address: "t4", state: "live", status: "done", name: "lane-c", program: prog },
  ];
  const spaceList = [{
    id: "s1",
    tabs: [
      { id: "tb1", name: "coord" },
      { id: "tb2", name: "lane-a" },
      { id: "tb3", name: "lane-b" },
      { id: "tb4", name: "lane-c" },
    ],
  }];
  return { agentList, paneList, terminalList, spaceList };
}

test("expanded render calls panes() once per render (not once per agent row) and shows branches", () => {
  const fx = fixtureAgents();
  // Make all 4 top-level so 4 agentRows render.
  const terminals = fx.terminalList.map((t) => ({ ...t, parent: undefined }));
  const m = mountAgents({ sidebarWidth: 268, ...fx, terminalList: terminals });
  m.resetPanesCalls();
  const tree = m.view.render();
  assert.equal(m.getPanesCalls(), 1, `expected 1 panes() call per render for 4 rows, got ${m.getPanesCalls()}`);
  const texts = collectTexts(tree).join(" | ");
  assert.match(texts, /feat\/alpha/);
  assert.match(texts, /fix\/beta/);
  assert.match(texts, /chore\/gamma/);
});

test("folding a parent hides sub-agents in expanded sidebar but keeps them visible on the collapsed rail", () => {
  const fx = fixtureAgents();
  const m = mountAgents({ sidebarWidth: 268, ...fx });
  m.view.toggleFold("t1", m.cx);

  // Expanded sidebar: folded parent hides sub-agents t2 and t3.
  const expandedIds = collectIds(m.view.render());
  assert.ok(expandedIds.includes("ag-t1"));
  assert.ok(!expandedIds.includes("sub-t2"), "expanded folded parent should hide sub-t2");
  assert.ok(!expandedIds.includes("sub-t3"), "expanded folded parent should hide sub-t3");

  // Collapsed rail (< 160px): rail has no fold control, so sub-agents must still appear.
  m.setSidebarWidth(47);
  const railIds = collectIds(m.view.render());
  assert.ok(railIds.includes("ag-t1"), "rail must show parent ag-t1");
  assert.ok(railIds.includes("rail-sub-t2"), "rail must show sub-agent rail-sub-t2 even when parent is folded");
  assert.ok(railIds.includes("rail-sub-t3"), "rail must show sub-agent rail-sub-t3 even when parent is folded");

  // Re-expanding preserves the user's folded state.
  m.setSidebarWidth(268);
  const expandedAgain = collectIds(m.view.render());
  assert.ok(!expandedAgain.includes("sub-t2"), "re-expanding should preserve folded state");
});
