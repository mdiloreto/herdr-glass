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

// The stub theme, matching the host theme.
const THEME = {
  chrome: "#111", border: "#222", foreground: "#eee", muted: "#999", dim: "#666",
  hover: "#333", raised: "#444", selected: "#555", surface: "#000", accent: "#0af",
  input: "#777", working: "#0f0", blocked: "#f00", done: "#0cf", idle: "#888",
  ansi2: "#0a0",
};

// Proxies wrap raw nodes; tree helpers read raw nodes so recorded props
// (borderColor, opacityVal, textColor) are directly readable.
const rawNodes = new WeakMap();

function rawOf(node) {
  return (node && typeof node === "object" && rawNodes.has(node)) ? rawNodes.get(node) : node;
}

// Minimal GPUI chainable node stub that records ids and children so tests can inspect
// rendered rows and count host calls without launching Herdr App.
// border_color(v) is recorded as node.borderColor, opacity(v) as node.opacityVal,
// text_color(v) as node.textColor.
function makeEl(kind = "div") {
  const node = { kind, idVal: null, text: [], kids: [] };
  const proxy = new Proxy(node, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop === "id") return (v) => { target.idVal = v; return proxy; };
      if (prop === "child") return (c) => {
        if (typeof c === "string" || typeof c === "number") target.text.push(String(c));
        else if (c) target.kids.push(rawOf(c) ?? c);
        return proxy;
      };
      if (prop === "children") return (arr) => {
        for (const c of arr ?? []) {
          if (typeof c === "string" || typeof c === "number") target.text.push(String(c));
          else if (c) target.kids.push(rawOf(c) ?? c);
        }
        return proxy;
      };
      if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
      if (prop === "border_color") return (v) => { target.borderColor = v; return proxy; };
      if (prop === "opacity") return (v) => { target.opacityVal = v; return proxy; };
      if (prop === "text_color") return (v) => { target.textColor = v; return proxy; };
      return () => proxy;
    },
  });
  rawNodes.set(proxy, node);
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

// The host findNode, over plain host nodes.
function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

// Finds a node by idVal in a rendered tree, returning the raw node.
function findNodeById(root, id) {
  if (!root || typeof root !== "object") return null;
  if (root.idVal === id) return rawOf(root) ?? root;
  for (const child of root.kids ?? []) {
    const found = findNodeById(child, id);
    if (found) return found;
  }
  return null;
}

// Collects the nodes in a subtree that have border set.
function collectBorderNodes(node, out = []) {
  if (!node || typeof node !== "object") return out;
  const n = rawOf(node) ?? node;
  if (n.borderColor !== undefined) out.push(n);
  for (const child of n.kids ?? []) collectBorderNodes(child, out);
  return out;
}

// True when no node anywhere in the subtree has an opacity set.
function noOpacity(node) {
  const n = rawOf(node) ?? node;
  return n.opacityVal === undefined && (n.kids ?? []).every(noOpacity);
}

// Collects rendered icon and svg nodes with their names/paths.
function collectIconNodes(node, out = []) {
  if (!node || typeof node !== "object") return out;
  const n = rawOf(node) ?? node;
  if (n.iconName || n.svgPath) out.push(n);
  for (const child of n.kids ?? []) collectIconNodes(child, out);
  return out;
}

const hasPencil = (node) =>
  collectIconNodes(node).some((n) => n.iconName === "pencil" || /pencil\.svg$/.test(n.svgPath ?? ""));

async function mountAgents({ sidebarWidth = 268, agentList, paneList, terminalList, spaceList, showDrafts = false, drafts = new Set(), checking = true, layoutOptions = () => ({}), stored = {}, theme = THEME }) {
  let panesCalls = 0;
  let front = agentList[0]?.address ?? null;
  const scrollCalls = [];
  const sharedState = new Map([["layout", "glass-insights"], ["agents.sort", "priority"]]);
  const storage = new Map([["changed", "{}"], ["pins", "[]"], ...Object.entries(stored)]);
  const draftHelpers = await import("../mods/rail-next/views/agent-drafts.mjs");
  const host = {
    fs: { readdir: async () => [] },
    div: () => makeEl("div"),
    image: () => makeEl("image"),
    svg: (path) => {
      const el = makeEl("svg");
      rawOf(el).svgPath = path;
      return el;
    },
    v_flex: () => makeEl("v_flex"),
    h_flex: () => makeEl("h_flex"),
    agents: () => agentList,
    checking: () => checking,
    hc: async () => ({ code: 0, stdout: "" }),
    machines: () => [],
    props: () => ({ showDrafts }),
    terminals: () => terminalList,
    panes: () => {
      panesCalls += 1;
      return paneList;
    },
    focused: () => ({ agent: front }),
    ScrollHandle: { new: () => ({ scroll_to_item: (i) => scrollCalls.push(i) }) },
    spaces: () => spaceList,
    run: () => null,
    theme: () => ({ ...theme }),
    shared: (k) => sharedState.get(k),
    setShared: (k, v) => { sharedState.set(k, v); return null; },
    setAgentOrder: () => null,
    layout: () => ({ id: "root", children: [{ id: "sidebar", size: { px: sidebarWidth } }] }),
    layoutOptions: () => layoutOptions(),
    appHome: () => "/tmp/app",
    readTextFile: async () => null,
    findNode,
    TEXT: { badge: 10, avatar: 10.5, caption: 11, label: 11.5, small: 12, menu: 12.8, body: 13 },
    Icon: (name) => {
      const el = makeEl("icon");
      rawOf(el).iconName = name;
      return el;
    },
    IconButton: () => makeEl("icon-btn"),
    GroupHeader: ({ id }) => makeEl("group").id(id),
    Menu: () => makeEl("menu"),
    MenuLabel: () => makeEl("menu-label"),
    MenuOption: () => makeEl("menu-option"),
    createDraftMonitor: draftHelpers.createDraftMonitor,
    idleRingColor: draftHelpers.idleRingColor,
    idleColor: draftHelpers.idleColor,
    promoteDrafts: draftHelpers.promoteDrafts,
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
  if (showDrafts) view.drafts = { has: (a) => drafts.has(a.address), refresh: async () => {}, close() {} };
  return {
    view,
    cx,
    getPanesCalls: () => panesCalls,
    resetPanesCalls: () => { panesCalls = 0; },
    setSidebarWidth: (w) => { sidebarWidth = w; },
    scrollCalls,
    // Moves the agent in front the way the host would: the focused() address and the row flags.
    setFront: (address) => {
      front = address;
      for (const a of agentList) a.focused = a.address === address;
    },
    storage,
    layoutOptionsRef: (value) => { layoutOptions = () => value; },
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

function draftFixture() {
  const prog = { key: "claude", name: "Claude Code", icon: null, tint: false, agent: true };
  const agentList = [
    { address: "d1", pane: "p1", space: "s1", space_name: "herdr-glass", tab: "tb1", tab_name: "draft", status: "idle", title: "Draft", program: prog, seq: 1, focused: false },
    { address: "d2", pane: "p2", space: "s1", space_name: "herdr-glass", tab: "tb2", tab_name: "idle", status: "idle", title: "Idle", program: prog, seq: 2, focused: false },
  ];
  const paneList = [
    { pane: "p1", tab: "tb1", terminal: "d1", branch: "main", focused: false, program: prog },
    { pane: "p2", tab: "tb2", terminal: "d2", branch: "main", focused: false, program: prog },
  ];
  const terminalList = [
    { address: "d1", state: "live", status: "idle", name: "draft", program: prog },
    { address: "d2", state: "live", status: "idle", name: "idle", program: prog },
  ];
  const spaceList = [{ id: "s1", tabs: [{ id: "tb1", name: "draft" }, { id: "tb2", name: "idle" }] }];
  return { agentList, paneList, terminalList, spaceList };
}

test("expanded render calls panes() once per render (not once per agent row) and shows branches", async () => {
  const fx = fixtureAgents();
  // Make all 4 top-level so 4 agentRows render.
  const terminals = fx.terminalList.map((t) => ({ ...t, parent: undefined }));
  const m = await mountAgents({ sidebarWidth: 268, ...fx, terminalList: terminals });
  m.resetPanesCalls();
  const tree = m.view.render();
  assert.equal(m.getPanesCalls(), 1, `expected 1 panes() call per render for 4 rows, got ${m.getPanesCalls()}`);
  const texts = collectTexts(tree).join(" | ");
  assert.match(texts, /feat\/alpha/);
  assert.match(texts, /fix\/beta/);
  assert.match(texts, /chore\/gamma/);
});

test("folding a parent hides sub-agents in expanded sidebar but keeps them visible on the collapsed rail", async () => {
  const fx = fixtureAgents();
  const m = await mountAgents({ sidebarWidth: 268, ...fx });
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

test("kept done sub-agent keeps its done status on the rail: ring is theme.done and its circle has no opacity", async () => {
  const fx = fixtureAgents();
  // t2 is a kept sub of t1 (its address is in agents()) but is done.
  fx.agentList[1].status = "done";
  const m = await mountAgents({ sidebarWidth: 47, ...fx });
  const tree = m.view.render();
  const row = findNodeById(tree, "rail-sub-t2");
  assert.ok(row, "rail sub row for t2 exists");
  const borders = collectBorderNodes(row);
  assert.ok(borders.some((n) => n.borderColor === THEME.done),
    `expected a node with border ${THEME.done} in the t2 row, got ${borders.map((n) => n.borderColor).join(",")}`);
  assert.ok(noOpacity(row),
    "the t2 tile circle must not be dimmed");
});

test("paneless done sub-agent keeps the old mapping: its rail ring is the idle color", async () => {
  const fx = fixtureAgents();
  // t5 is a sub of t1 (terminal only) but not in agents(): done maps to idle.
  const prog = fx.terminalList[0].program;
  fx.terminalList.push({ address: "t5", state: "live", status: "done", name: "lane-d", parent: "t1", program: prog });
  const m = await mountAgents({ sidebarWidth: 47, ...fx });
  const tree = m.view.render();
  const row = findNodeById(tree, "rail-sub-t5");
  assert.ok(row, "rail sub row for t5 exists");
  const borders = collectBorderNodes(row);
  assert.ok(borders.some((n) => n.borderColor === THEME.idle),
    `expected a node with border ${THEME.idle} in the t5 row, got ${borders.map((n) => n.borderColor).join(",")}`);
  assert.ok(borders.every((n) => n.borderColor !== THEME.ansi2), "ansi2 is used nowhere");
});

test("idle top-level tile and idle sub-agent have the idle ring and no opacity", async () => {
  const fx = fixtureAgents();
  // t4 becomes a top-level idle agent; t3 is an idle sub of t1.
  fx.agentList[3].status = "idle";
  const m = await mountAgents({ sidebarWidth: 47, ...fx });
  const tree = m.view.render();
  const row = findNodeById(tree, "ag-t4");
  assert.ok(row, "rail row for t4 exists");
  const borders = collectBorderNodes(row);
  assert.ok(borders.some((n) => n.borderColor === THEME.idle),
    `expected a node with border ${THEME.idle} in the t4 row, got ${borders.map((n) => n.borderColor).join(",")}`);
  assert.ok(borders.every((n) => n.borderColor !== THEME.ansi2), "ansi2 is used nowhere");
  assert.ok(noOpacity(row),
    "idle top-level tiles must not be dimmed");
  const subRow = findNodeById(tree, "rail-sub-t3");
  assert.ok(subRow, "rail sub row for t3 exists");
  const subBorders = collectBorderNodes(subRow);
  assert.ok(subBorders.some((n) => n.borderColor === THEME.idle),
    `expected a node with border ${THEME.idle} in the t3 row, got ${subBorders.map((n) => n.borderColor).join(",")}`);
  assert.ok(noOpacity(subRow),
    "idle sub tiles must not be dimmed");
});

test("a draft tile rings muted, carries a pencil badge, and ranks above idle agents", async () => {
  const fx = draftFixture();
  for (const sidebarWidth of [47, 268]) {
    const m = await mountAgents({ sidebarWidth, ...fx, showDrafts: true, drafts: new Set(["d1"]) });
    const tree = m.view.render();
    const row = findNodeById(tree, "ag-d1");
    assert.ok(row, `row for d1 exists at width ${sidebarWidth}`);
    const borders = collectBorderNodes(row);
    assert.ok(borders.some((n) => n.borderColor === THEME.muted),
      `expected a node with border ${THEME.muted} at width ${sidebarWidth}, got ${borders.map((n) => n.borderColor).join(",")}`);
    assert.ok(noOpacity(row),
      "a draft tile must not be dimmed");
    const pencil = collectIconNodes(row).find((n) => n.iconName === "pencil");
    assert.ok(pencil, `draft tile at width ${sidebarWidth} has a pencil badge`);
    assert.equal(pencil.textColor, THEME.muted);
    if (sidebarWidth === 47) {
      const view = m.view.readView();
      // Spread copies the vm context's array into this realm, so deepEqual compares contents only.
      assert.deepEqual([...view.list.map((a) => a.address)], ["d1", "d2"],
        "the draft must rank above the plain idle agent");
    }
  }
});

test("a draft sub-agent row uses the pencil as its status mark", async () => {
  const fx = fixtureAgents();
  // t3 is an idle kept sub of t1 with an unsent draft.
  const m = await mountAgents({ sidebarWidth: 268, ...fx, showDrafts: true, drafts: new Set(["t3"]) });
  const tree = m.view.render();
  const subRow = findNodeById(tree, "sub-t3");
  assert.ok(subRow, "sub row for t3 exists");
  const pencil = collectIconNodes(subRow).find((n) => n.iconName === "pencil");
  assert.ok(pencil, "draft sub-agent row shows the pencil mark");
  assert.equal(pencil.textColor, THEME.muted);
});

test("a focused done agent stays Done while focused and shows idle after focus leaves", async () => {
  const fx = fixtureAgents();
  const m = await mountAgents({ sidebarWidth: 47, ...fx });
  m.setFront("t4");
  let tree = m.view.render();
  assert.equal(m.view.listed.get("t4"), "done");
  fx.agentList[3].status = "idle";
  fx.terminalList[3].status = "idle";
  tree = m.view.render();
  let view = m.view.readView();
  let group = view.groups.find((g) => g.members.includes(fx.agentList[3]));
  assert.equal(group.label, "Done", "focused agent stays in Done");
  let row = findNodeById(tree, "ag-t4");
  assert.ok(collectBorderNodes(row).some((n) => n.borderColor === THEME.done),
    "focused agent keeps the done ring");
  m.setFront("pane-x");
  tree = m.view.render();
  view = m.view.readView();
  group = view.groups.find((g) => g.members.includes(fx.agentList[3]));
  assert.equal(group.label, "Idle", "leaving applies the live idle status");
  row = findNodeById(tree, "ag-t4");
  const borders = collectBorderNodes(row);
  assert.ok(borders.some((n) => n.borderColor === THEME.idle), "idle ring after leaving");
  assert.ok(borders.every((n) => n.borderColor !== THEME.done), "no stale done ring after leaving");
});

test("a done agent that turns idle in the render focus arrives still shows Done", async () => {
  const fx = fixtureAgents();
  const m = await mountAgents({ sidebarWidth: 47, ...fx });
  m.setFront("pane-x");
  m.view.render();
  m.setFront("t4");
  fx.agentList[3].status = "idle";
  fx.terminalList[3].status = "idle";
  const tree = m.view.render();
  const group = m.view.readView().groups.find((g) => g.members.includes(fx.agentList[3]));
  assert.equal(group.label, "Done", "the status shown before focus arrived is the one kept");
  assert.ok(collectBorderNodes(findNodeById(tree, "ag-t4")).some((n) => n.borderColor === THEME.done));
});

test("moving focus from one agent to another releases the first and freezes the second at its listed status", async () => {
  const fx = fixtureAgents();
  const m = await mountAgents({ sidebarWidth: 47, ...fx });
  m.setFront("t3");
  m.view.render();
  assert.equal(m.view.listed.get("t4"), "done");
  fx.agentList[2].status = "working";
  fx.agentList[3].status = "idle";
  fx.terminalList[3].status = "idle";
  m.setFront("t4");
  m.view.render();
  assert.equal(m.view.listed.get("t3"), "working", "the agent focus left shows its live status at once");
  assert.equal(m.view.listed.get("t4"), "done", "the agent focus arrived at keeps what the list showed");
});

test("an agent that leaves the list and returns focused is frozen from the status it shows on return", async () => {
  const fx = fixtureAgents();
  const m = await mountAgents({ sidebarWidth: 47, ...fx });
  m.setFront("t4");
  m.view.render();
  assert.equal(m.view.listed.get("t4"), "done");
  const [gone] = fx.agentList.splice(3, 1);
  m.view.render();
  assert.equal(m.view.listed.has("t4"), false);
  gone.status = "idle";
  fx.agentList.push(gone);
  m.setFront("t4");
  m.view.render();
  assert.equal(m.view.listed.get("t4"), "idle", "no stale done from before it left");
  gone.status = "working";
  m.view.render();
  assert.equal(m.view.listed.get("t4"), "idle", "frozen from the status shown on return");
  m.setFront("pane-x");
  m.view.render();
  assert.equal(m.view.listed.get("t4"), "working");
});

test("a pinned focused agent freezes like any other", async () => {
  const fx = fixtureAgents();
  const m = await mountAgents({ sidebarWidth: 47, ...fx });
  m.view.setPins(["t4"]);
  m.setFront("t4");
  m.view.render();
  fx.agentList[3].status = "idle";
  fx.terminalList[3].status = "idle";
  const tree = m.view.render();
  const view = m.view.readView();
  assert.equal(m.view.listed.get("t4"), "done");
  assert.ok(view.groups.find((g) => g.id === "pinned").members.includes(fx.agentList[3]));
  assert.ok(collectBorderNodes(findNodeById(tree, "ag-t4")).some((n) => n.borderColor === THEME.done));
  m.setFront("pane-x");
  m.view.render();
  assert.equal(m.view.listed.get("t4"), "idle");
});

test("a focused blocked agent keeps Needs you, and a kept sub-agent shows frozen under its parent", async () => {
  const fx = fixtureAgents();
  fx.agentList[3].status = "blocked";
  fx.agentList[1].status = "blocked";
  const m = await mountAgents({ sidebarWidth: 47, ...fx });
  m.setFront("t4");
  m.view.render();
  fx.agentList[3].status = "working";
  fx.agentList[1].status = "working";
  m.view.render();
  let view = m.view.readView();
  assert.equal(m.view.listed.get("t4"), "blocked");
  assert.equal(m.view.listed.get("t2"), "working", "unfocused kept sub uses live status");
  let group = view.groups.find((g) => g.members.includes(fx.agentList[3]));
  assert.equal(group.label, "Needs you", "focused blocked agent stays Needs you");
  const headingTexts = collectTexts(m.view.heading(view.sort, THEME));
  assert.ok(headingTexts.includes("1 needs you"), `focused blocked agent counts as needing you: ${headingTexts.join("|")}`);

  fx.agentList[1].status = "blocked";
  const expanded = await mountAgents({ sidebarWidth: 268, ...fx });
  expanded.setFront("t2");
  expanded.view.render();
  fx.agentList[1].status = "working";
  expanded.view.render();
  assert.equal(expanded.view.listed.get("t2"), "blocked",
    "focused kept sub-agent keeps its frozen status under its parent");
  expanded.setFront("pane-x");
  const tree = expanded.view.render();
  assert.equal(expanded.view.listed.get("t2"), "working",
    "leaving releases the kept sub-agent to its live status");
  const subRow = findNodeById(tree, "sub-t2");
  assert.ok(collectIconNodes(subRow).some((n) => n.iconName === "spinner"),
    "working sub-agent shows its spinner after focus leaves");
});

test("an idle agent that gains a draft while focused waits until focus leaves", async () => {
  const fx = draftFixture();
  const drafts = new Set();
  const m = await mountAgents({ sidebarWidth: 47, ...fx, showDrafts: true, drafts });
  m.setFront("d1");
  m.view.render();
  const before = [...m.view.readView().list.map((a) => a.address)];
  drafts.add("d1");
  let tree = m.view.render();
  let row = findNodeById(tree, "ag-d1");
  let borders = collectBorderNodes(row);
  assert.ok(borders.some((n) => n.borderColor === THEME.idle), "focused agent keeps the idle ring");
  assert.ok(borders.every((n) => n.borderColor !== THEME.muted), "no draft ring while focused");
  assert.ok(!hasPencil(row), "no pencil badge while focused");
  assert.deepEqual([...m.view.readView().list.map((a) => a.address)], before,
    "the draft does not move the focused agent to Drafts yet");

  m.setFront("pane-x");
  tree = m.view.render();
  row = findNodeById(tree, "ag-d1");
  borders = collectBorderNodes(row);
  assert.ok(borders.some((n) => n.borderColor === THEME.muted), "draft ring after leaving");
  assert.ok(hasPencil(row), "pencil badge after leaving");
  assert.deepEqual([...m.view.readView().list.map((a) => a.address)], ["d1", "d2"],
    "the draft ranks ahead of idle after leaving");
});

test("a focused draft keeps its draft flag when the text clears", async () => {
  const fx = draftFixture();
  const drafts = new Set(["d1"]);
  const m = await mountAgents({ sidebarWidth: 47, ...fx, showDrafts: true, drafts });
  m.setFront("d1");
  m.view.render();
  drafts.delete("d1");
  let tree = m.view.render();
  let row = findNodeById(tree, "ag-d1");
  assert.ok(collectBorderNodes(row).some((n) => n.borderColor === THEME.muted),
    "draft ring stays while focused");
  assert.ok(hasPencil(row), "pencil badge stays while focused");
  m.setFront("pane-x");
  tree = m.view.render();
  row = findNodeById(tree, "ag-d1");
  assert.ok(collectBorderNodes(row).some((n) => n.borderColor === THEME.idle),
    "idle ring after leaving");
  assert.ok(!hasPencil(row), "pencil badge clears after leaving");
});

test("a sub-agent's done does not raise its parent's rank: the parent stays in the Idle group", async () => {
  const fx = fixtureAgents();
  // t1 idle with a kept done sub t2: the parent must stay in the Idle group.
  fx.agentList[0].status = "idle";
  fx.agentList[1].status = "done";
  const m = await mountAgents({ sidebarWidth: 47, ...fx });
  const view = m.view.readView();
  const group = view.groups.find((g) => g.members.includes(fx.agentList[0]));
  assert.ok(group, "a group holds the parent t1");
  assert.equal(group.label, "Idle");
  // The kept done sub itself keeps its done status on the rail.
  const tree = m.view.render();
  const row = findNodeById(tree, "rail-sub-t2");
  assert.ok(row, "rail sub row for t2 exists");
  const borders = collectBorderNodes(row);
  assert.ok(borders.some((n) => n.borderColor === THEME.done),
    `expected a node with border ${THEME.done} in the t2 row, got ${borders.map((n) => n.borderColor).join(",")}`);
});

test("the idle status ring in the expanded list uses the idle color", async () => {
  const fx = fixtureAgents();
  const m = await mountAgents({ sidebarWidth: 268, ...fx });
  const tree = m.view.render();
  // status() draws the ring in the expanded sub rows; t3 is an idle kept sub of t1.
  const subRow = findNodeById(tree, "sub-t3");
  assert.ok(subRow, "sub row for t3 exists");
  const subBorders = collectBorderNodes(subRow);
  assert.ok(subBorders.some((n) => n.borderColor === THEME.idle),
    `expected a node with border ${THEME.idle} in the t3 sub row, got ${subBorders.map((n) => n.borderColor).join(",")}`);
  assert.ok(subBorders.every((n) => n.borderColor !== THEME.ansi2), "ansi2 is used nowhere");
});

test("an idle ring falls back to dim when the theme has no idle color", async () => {
  const fx = fixtureAgents();
  fx.agentList[3].status = "idle";
  const dimTheme = { ...THEME };
  delete dimTheme.idle;
  const m = await mountAgents({ sidebarWidth: 47, ...fx, theme: dimTheme });
  const tree = m.view.render();
  const row = findNodeById(tree, "ag-t4");
  assert.ok(row, "rail row for t4 exists");
  const borders = collectBorderNodes(row);
  assert.ok(borders.some((n) => n.borderColor === THEME.dim),
    `expected a node with border ${THEME.dim} in the t4 row, got ${borders.map((n) => n.borderColor).join(",")}`);
});

test("a folded parent whose only sub-agents are idle has the fold button in the idle color", async () => {
  const fx = fixtureAgents();
  // t2 also idle: the parent's only sub-agents are idle.
  fx.agentList[1].status = "idle";
  const m = await mountAgents({ sidebarWidth: 268, ...fx });
  m.view.toggleFold("t1", m.cx);
  const tree = m.view.render();
  const foldNode = findNodeById(tree, "fold-t1");
  assert.ok(foldNode, "fold button node exists");
  assert.equal(foldNode.textColor, THEME.idle);
});

test("with showDrafts off a draft tile keeps the idle ring, no pencil and no draft rank", async () => {
  const fx = draftFixture();
  // checking off runs init()'s real guard: with showDrafts off it must start no draft monitor.
  const m = await mountAgents({ sidebarWidth: 47, ...fx, showDrafts: false, checking: false });
  assert.equal(m.view.drafts, undefined, "no draft monitor with showDrafts off");
  const tree = m.view.render();
  const row = findNodeById(tree, "ag-d1");
  assert.ok(row, "rail row for d1 exists");
  const borders = collectBorderNodes(row);
  assert.ok(borders.some((n) => n.borderColor === THEME.idle),
    `expected a node with border ${THEME.idle} in the d1 row, got ${borders.map((n) => n.borderColor).join(",")}`);
  assert.ok(borders.every((n) => n.borderColor !== THEME.muted), "no muted draft ring");
  assert.ok(!hasPencil(row), "no pencil badge with showDrafts off");
  // Plain idle agents tie on rank; the priority sort puts d2 first (d1 is not promoted).
  assert.deepEqual([...m.view.readView().list.map((a) => a.address)], ["d2", "d1"]);
});

test("agents.js never uses ansi2", async () => {
  assert.ok(!agentsSource.includes("ansi2"));
});

test("helpers option folds by default and explicit choices persist in localStorage", async () => {
  const fx = fixtureAgents();
  const m = await mountAgents({
    sidebarWidth: 268,
    ...fx,
    layoutOptions: () => ({ helpers: "folded" }),
  });
  let ids = collectIds(m.view.render());
  assert.ok(!ids.includes("sub-t2"), "folded default hides helpers t2");
  assert.ok(!ids.includes("sub-t3"), "folded default hides helpers t3");

  // Clicking the helper fold saves the explicit opposite choice.
  m.view.toggleFold("t1", m.cx);
  assert.deepEqual(JSON.parse(m.storage.get("helpers.folded")), { t1: false });
  ids = collectIds(m.view.render());
  assert.ok(ids.includes("sub-t2"), "explicit unfolded choice shows t2");
  assert.ok(ids.includes("sub-t3"), "explicit unfolded choice shows t3");

  // A stored explicit folded choice hides helpers even when the layout shows them.
  m.layoutOptionsRef({ helpers: "show" });
  m.view.toggleFold("t1", m.cx);
  assert.deepEqual(JSON.parse(m.storage.get("helpers.folded")), { t1: true });
  ids = collectIds(m.view.render());
  assert.ok(!ids.includes("sub-t2"), "explicit folded choice hides t2");
});

test("stored helper choices override layoutOptions defaults both ways", async () => {
  const fx = fixtureAgents();
  fx.agentList[0].status = "working";
  const folded = await mountAgents({
    sidebarWidth: 268,
    ...fx,
    layoutOptions: () => ({ helpers: "show" }),
    stored: { "helpers.folded": JSON.stringify({ t1: true }) },
  });
  assert.ok(!collectIds(folded.view.render()).includes("sub-t2"));

  const shown = await mountAgents({
    sidebarWidth: 268,
    ...fx,
    layoutOptions: () => ({ helpers: "folded" }),
    stored: { "helpers.folded": JSON.stringify({ t1: false }) },
  });
  assert.ok(collectIds(shown.view.render()).includes("sub-t2"));
});

test("a blocked helper stays visible even when helpers are folded", async () => {
  const fx = fixtureAgents();
  fx.agentList[1].status = "blocked";
  fx.terminalList[1].status = "blocked";
  const m = await mountAgents({
    sidebarWidth: 268,
    ...fx,
    layoutOptions: () => ({ helpers: "folded" }),
    stored: { "helpers.folded": JSON.stringify({ t1: true }) },
  });
  const ids = collectIds(m.view.render());
  assert.ok(ids.includes("sub-t2"), "blocked helper is forced visible");
  assert.ok(ids.includes("sub-t3"), "forced helper group shows siblings");
});

test("Agents heading shows the total count and needs-you count", async () => {
  const fx = fixtureAgents();
  const m = await mountAgents({ sidebarWidth: 268, ...fx });
  let texts = collectTexts(m.view.render());
  assert.ok(texts.includes("Agents"));
  assert.ok(texts.includes("4"), "heading shows total agent count");
  assert.ok(!texts.some((text) => String(text).includes("you")));
  m.setFront("pane-x");

  fx.agentList[0].status = "blocked";
  texts = collectTexts(m.view.render());
  assert.ok(texts.includes("1 needs you"), `heading shows singular needs count: ${texts.join("|")}`);

  fx.agentList[1].status = "blocked";
  texts = collectTexts(m.view.render());
  assert.ok(texts.includes("2 need you"), `heading shows plural needs count: ${texts.join("|")}`);
});

// Index of an agent's row among the ag-list children, as scroll_to_item takes it.
function rowIndex(tree, address) {
  return findNodeById(tree, "ag-list").kids.findIndex((k) => k.idVal === `ag-${address}`);
}

test("the list scrolls to the agent in front when focus moves, once", async () => {
  const m = await mountAgents({ sidebarWidth: 268, ...fixtureAgents() });
  m.view.render();
  m.scrollCalls.length = 0;
  m.setFront("t4");
  const tree = m.view.render();
  const at = rowIndex(tree, "t4");
  assert.ok(at > 0);
  assert.deepEqual(m.scrollCalls, [at]);
  m.view.render();
  assert.deepEqual(m.scrollCalls, [at], "nothing changed, no new scroll");
});

test("switching between the rail and the full sidebar scrolls to the front agent in the new view", async () => {
  const m = await mountAgents({ sidebarWidth: 268, ...fixtureAgents() });
  m.setFront("t4");
  m.view.render();
  m.scrollCalls.length = 0;
  m.setSidebarWidth(60);
  const rail = m.view.render();
  assert.ok(m.view.readView().collapsed);
  assert.deepEqual(m.scrollCalls, [rowIndex(rail, "t4")]);
  m.view.render();
  assert.equal(m.scrollCalls.length, 1);
  m.setSidebarWidth(268);
  const full = m.view.render();
  assert.deepEqual(m.scrollCalls, [rowIndex(rail, "t4"), rowIndex(full, "t4")]);
});

test("a front agent in a folded group opens its group and is revealed", async () => {
  const m = await mountAgents({ sidebarWidth: 268, ...fixtureAgents() });
  m.view.render();
  const group = m.view.readView().groups.find((g) => g.members.some((a) => a.address === "t4"));
  m.view.folded.add(group.id);
  m.view.render();
  m.scrollCalls.length = 0;
  m.setFront("t4");
  const tree = m.view.render();
  assert.ok(!m.view.folded.has(group.id));
  assert.deepEqual(m.scrollCalls, [rowIndex(tree, "t4")]);
});

test("a group folded by hand after the reveal was armed stays folded", async () => {
  const fx = fixtureAgents();
  const m = await mountAgents({ sidebarWidth: 268, ...fx });
  m.view.render();
  // focused() names t4 before agents() marks it focused: no row is found, so the window stays armed.
  m.setFront("t4");
  for (const a of fx.agentList) a.focused = false;
  m.view.render();
  const group = m.view.readView().groups.find((g) => g.members.some((a) => a.address === "t4"));
  m.view.folded.add(group.id);
  m.view.render();
  assert.ok(m.view.folded.has(group.id));
});

test("a sub-agent in front under an expanded tree is scrolled to in the full sidebar", async () => {
  const m = await mountAgents({ sidebarWidth: 268, ...fixtureAgents() });
  m.view.render();
  m.scrollCalls.length = 0;
  m.setFront("t3");
  const kids = findNodeById(m.view.render(), "ag-list").kids;
  const at = kids.findIndex((k) => k.idVal === "sub-t3");
  assert.ok(at > 0);
  assert.deepEqual(m.scrollCalls, [at]);
});

test("a sub-agent in front under a folded tree scrolls to its parent's row", async () => {
  const m = await mountAgents({ sidebarWidth: 268, ...fixtureAgents() });
  m.view.toggleFold("t1", m.cx);
  m.view.render();
  m.scrollCalls.length = 0;
  m.setFront("t3");
  const tree = m.view.render();
  assert.ok(!collectIds(tree).includes("sub-t3"));
  assert.deepEqual(m.scrollCalls, [rowIndex(tree, "t1")]);
});

test("a sub-agent in front on the rail is scrolled to at its rail row", async () => {
  const m = await mountAgents({ sidebarWidth: 47, ...fixtureAgents() });
  m.view.render();
  m.scrollCalls.length = 0;
  m.setFront("t3");
  const kids = findNodeById(m.view.render(), "ag-list").kids;
  const at = kids.findIndex((k) => k.idVal === "rail-sub-t3");
  assert.ok(at > 0);
  assert.deepEqual(m.scrollCalls, [at]);
});

test("a folded group opens when the front agent is listed after focus moved", async () => {
  const fx = fixtureAgents();
  const m = await mountAgents({ sidebarWidth: 268, ...fx });
  m.view.render();
  const group = m.view.readView().groups.find((g) => g.members.some((a) => a.address === "t4"));
  m.view.folded.add(group.id);
  const [t4] = fx.agentList.splice(3, 1);
  m.setFront("t4");
  m.view.render();
  assert.ok(m.view.folded.has(group.id), "front agent not listed yet");
  m.scrollCalls.length = 0;
  fx.agentList.push({ ...t4, focused: true });
  const tree = m.view.render();
  assert.ok(!m.view.folded.has(group.id));
  assert.deepEqual(m.scrollCalls, [rowIndex(tree, "t4")]);
});
