import test from "node:test";
import assert from "node:assert/strict";
import { buildTerminalIndex, paneCountBadge, tabTooltip } from "../views/tab-meta.js";

test("paneCountBadge returns count string only when more than 1 pane", () => {
  assert.equal(paneCountBadge([]), null);
  assert.equal(paneCountBadge([{ pane: "p1" }]), null);
  assert.equal(paneCountBadge([{ pane: "p1" }, { pane: "p2" }]), "2");
  assert.equal(paneCountBadge([{ pane: "p1" }, { pane: "p2" }, { pane: "p3" }]), "3");
  assert.equal(paneCountBadge(null), null);
});

test("remote pane lookup prefers an exact ID and resolves a bare ID only when unique", () => {
  const tab = { id: "remote", name: "Remote" };
  const mine = [{ tab: "remote", terminal: "t1" }];
  const remoteOnly = new Map([
    ["linux/t1", { address: "linux/t1", labels: { "agent.title": "Remote task" } }],
  ]);
  assert.equal(tabTooltip(tab, mine, remoteOnly), "Remote\nPane: Remote task");

  const colliding = new Map([
    ["t1", { address: "t1", labels: { "agent.title": "Local task" } }],
    ["linux/t1", { address: "linux/t1", labels: { "agent.title": "Remote task" } }],
  ]);
  assert.equal(tabTooltip(tab, mine, colliding), "Remote");
});

test("qualified pane and lane references never resolve to another machine", () => {
  const pane = [{ tab: "remote", terminal: "mac/t1" }];
  const paneMap = new Map([
    ["linux/t1", { address: "linux/t1", labels: { "agent.title": "Linux task" } }],
  ]);
  assert.equal(tabTooltip({ id: "remote", name: "Remote" }, pane, paneMap), "Remote");

  const lane = [{ tab: "remote", terminal: "mac/t2" }];
  const laneMap = new Map([
    ["mac/t2", { address: "mac/t2", labels: { lane_mode: "worker", lane_of: "mac/t1" } }],
    ["linux/t1", { address: "linux/t1", labels: { "agent.title": "Linux coordinator" } }],
  ]);
  assert.equal(
    tabTooltip({ id: "remote", name: "Remote" }, lane, laneMap),
    "Remote\nLane (worker)",
  );
});

test("terminal index keeps duplicate bare addresses distinct by machine", () => {
  const index = buildTerminalIndex([
    { address: "t5", machine: "linux", labels: { "agent.title": "Linux work" } },
    { address: "t5", machine_id: "mac", labels: { "agent.title": "Mac work" } },
  ]);
  assert.equal(index.byIdentity.size, 2);
  assert.equal(
    tabTooltip({ id: "linux", name: "Linux" }, [{ tab: "linux", terminal: "t5" }], index, { machine: "linux" }),
    "Linux\nPane: Linux work",
  );
  assert.equal(
    tabTooltip({ id: "mac", name: "Mac" }, [{ tab: "mac", terminal: "t5" }], index, { machine_id: "mac" }),
    "Mac\nPane: Mac work",
  );
  assert.equal(
    tabTooltip({ id: "ambiguous", name: "Ambiguous" }, [{ tab: "ambiguous", terminal: "t5" }], index),
    "Ambiguous",
  );
});

test("pane machine overrides space machine and coordinator counts use machine identity", () => {
  const index = buildTerminalIndex([
    { address: "t5", machine: "linux", labels: { "agent.title": "Linux coordinator" } },
    { address: "t5", machine_id: "mac", labels: { "agent.title": "Mac coordinator" } },
    { address: "t6", machine: "linux", labels: { lane_of: "t5" } },
    { address: "t6", machine_id: "mac", labels: { lane_of: "t5" } },
  ]);
  assert.equal(
    tabTooltip(
      { id: "linux", name: "Linux" },
      [{ tab: "linux", terminal: "t5", machine: "linux" }],
      index,
      { machine: "mac" },
    ),
    "Linux\nCoordinator · 1 lane\nPane: Linux coordinator",
  );
  assert.equal(
    tabTooltip(
      { id: "mac", name: "Mac" },
      [{ tab: "mac", terminal: "t5" }],
      index,
      { machine_id: "mac" },
    ),
    "Mac\nCoordinator · 1 lane\nPane: Mac coordinator",
  );
});

test("tabTooltip: simple single-pane shell tab returns tab name without noise", () => {
  const tab = { id: "tab1", name: "herdr-omarchy-glass" };
  const mine = [
    {
      tab: "tab1",
      terminal: "t0",
      title: "mateod@archlinux:~/vscode/herdr-omarchy-glass",
      program: { key: "zsh", name: "zsh", shell: true },
      status: null,
    },
  ];
  const termMap = new Map([
    ["t0", { address: "t0", labels: {}, title: "mateod@archlinux:~/vscode/herdr-omarchy-glass" }],
  ]);

  assert.equal(tabTooltip(tab, mine, termMap), "herdr-omarchy-glass");

  // Also test shell with empty title and bare program name
  const emptyMine = [
    { tab: "tab1", terminal: "t1", title: "zsh", program: { key: "zsh", name: "zsh", shell: true } },
  ];
  assert.equal(tabTooltip({ id: "tab1", name: "work" }, emptyMine, new Map()), "work");
});

test("tabTooltip: single-pane lane with mode, state, remote linux/tXX coordinator, and note", () => {
  const tab = { id: "tab2", name: "↳ Auth worker" };
  const mine = [
    {
      tab: "tab2",
      terminal: "linux/t12",
      title: "✳ Auth worker",
      program: { key: "claude", name: "Claude Code", agent: true },
      status: "working",
    },
  ];
  const termMap = new Map([
    [
      "t5",
      {
        address: "t5",
        labels: { "claude.title": "Wrong local coordinator" },
      },
    ],
    [
      "linux/t5",
      {
        address: "linux/t5",
        labels: { "claude.title": "OAuth refactor" },
      },
    ],
    [
      "linux/t12",
      {
        address: "linux/t12",
        labels: {
          lane_mode: "worker",
          lane_of: "t5",
          lane_state: "running",
          lane_note: "Implement PKCE token refresh and unit tests",
          "claude.title": "Auth worker",
        },
      },
    ],
  ]);

  assert.equal(
    tabTooltip(tab, mine, termMap),
    [
      "↳ Auth worker",
      "Lane (worker) · running · of OAuth refactor",
      "Implement PKCE token refresh and unit tests",
    ].join("\n"),
  );
});

test("tabTooltip: remote lane with explicit linux/tXX lane_of and long lane_note capping", () => {
  const longNote = "Line one\n  " + "x".repeat(160);
  const tab = { id: "tab3", name: "↳ Review" };
  const mine = [
    {
      tab: "tab3",
      terminal: "linux/t20",
      program: { key: "codex", name: "Codex", agent: true },
    },
  ];
  const termMap = new Map([
    ["linux/t1", { address: "linux/t1", name: "Main driver" }],
    [
      "linux/t20",
      {
        address: "linux/t20",
        labels: {
          lane_mode: "review",
          lane_of: "linux/t1",
          lane_note: longNote,
          "agent.title": "Audit token handling",
        },
      },
    ],
  ]);

  const tip = tabTooltip(tab, mine, termMap);
  const lines = tip.split("\n");
  assert.equal(lines[0], "↳ Review");
  assert.equal(lines[1], "Lane (review) · of Main driver");
  assert.ok(lines[2].length <= 140, `expected note <= 140 chars, got ${lines[2].length}`);
  assert.ok(lines[2].startsWith("Line one xxx"), `unexpected capped note: ${lines[2]}`);
  assert.ok(lines[2].endsWith("…"), "expected capped note to end with ellipsis");
  assert.equal(lines[3], "Pane: Audit token handling");
});

test("tabTooltip: lane via parent without mode or resolved coordinator", () => {
  const tab = { id: "tab4", name: "Subtask" };
  const mine = [{ tab: "tab4", terminal: "t9", program: { name: "Claude Code", agent: true } }];
  const termMap = new Map([["t9", { address: "t9", parent: "t99", labels: {} }]]);

  assert.equal(tabTooltip(tab, mine, termMap), "Subtask\nLane");
});

test("tabTooltip: coordinator tab counts same-machine child lanes (singular and plural)", () => {
  const tab = { id: "tab5", name: "◈ Release coordinator" };
  const mine = [
    {
      tab: "tab5",
      terminal: "linux/t1",
      program: { key: "claude", name: "Claude Code", agent: true },
      status: "working",
    },
  ];

  // Singular: 1 same-machine child; local t2 pointing to bare t1 must NOT be counted
  const singleMap = new Map([
    ["linux/t1", { address: "linux/t1", labels: { "claude.title": "Release coordinator" } }],
    ["linux/t2", { address: "linux/t2", labels: { lane_of: "t1", lane_mode: "worker" } }],
    ["t2", { address: "t2", parent: "t1", labels: {} }],
    ["mac/t3", { address: "mac/t3", labels: { lane_of: "t1" } }],
  ]);
  assert.equal(
    tabTooltip(tab, mine, singleMap),
    "◈ Release coordinator\nCoordinator · 1 lane",
  );

  // Plural: bare lane_of, qualified lane_of, and parent on same machine
  const multiMap = new Map([
    ["linux/t1", { address: "linux/t1", labels: { "claude.title": "Release coordinator" } }],
    ["linux/t2", { address: "linux/t2", labels: { lane_of: "t1" } }],
    ["linux/t3", { address: "linux/t3", labels: { lane_of: "linux/t1" } }],
    ["linux/t4", { address: "linux/t4", parent: "t1", labels: {} }],
    ["t5", { address: "t5", labels: { lane_of: "t1" } }],
  ]);
  assert.equal(
    tabTooltip(tab, mine, multiMap),
    "◈ Release coordinator\nCoordinator · 3 lanes",
  );
});

test("coordinator count ignores children explicitly pointing at a different machine", () => {
  const tab = { id: "coord", name: "Coordinator" };
  const mine = [{ tab: "coord", terminal: "linux/t1" }];
  const termMap = new Map([
    ["linux/t1", { address: "linux/t1", labels: {} }],
    ["mac/t2", { address: "mac/t2", labels: { lane_of: "mac/t1" } }],
    ["mac/t1", { address: "mac/t1", labels: {} }],
  ]);
  assert.equal(tabTooltip(tab, mine, termMap), "Coordinator");
});

test("tabTooltip: multi-pane tab lists each pane clean title and optional status", () => {
  const tab = { id: "tab6", name: "Backend + Tests" };
  const mine = [
    {
      tab: "tab6",
      terminal: "t1",
      title: "ignored osc",
      program: { key: "claude", name: "Claude Code", agent: true },
      status: "working",
    },
    {
      tab: "tab6",
      terminal: "t2",
      title: "✳ Fixing migration tests",
      program: { key: "codex", name: "Codex", agent: true },
      status: "done",
    },
    {
      tab: "tab6",
      terminal: "t3",
      title: "user@box:~/repo",
      program: { key: "zsh", name: "zsh", shell: true },
      status: null,
    },
    {
      tab: "tab6",
      terminal: "t4",
      title: "",
      status: "",
    },
  ];
  const termMap = new Map([
    [
      "t1",
      {
        address: "t1",
        labels: { "session.title": "API handlers", "claude.title": "Fallback title" },
      },
    ],
    ["t2", { address: "t2", labels: {} }],
    ["t3", { address: "t3", labels: {} }],
    ["t4", { address: "t4", labels: {} }],
  ]);

  assert.equal(
    tabTooltip(tab, mine, termMap),
    [
      "Backend + Tests",
      "4 panes:",
      "• API handlers (working)",
      "• Fixing migration tests (done)",
      "• zsh",
      "• shell",
    ].join("\n"),
  );
});

test("tabTooltip: clean title label priority agent.title > session.title > agy.title > claude.title", () => {
  const tab = { id: "tab7", name: "Workspace" };
  const mine = [
    { tab: "tab7", terminal: "t1", program: { name: "Agent", agent: true } },
    { tab: "tab7", terminal: "t2", program: { name: "Antigravity", agent: true } },
    { tab: "tab7", terminal: "t3", program: { name: "Claude", agent: true } },
  ];
  const termMap = new Map([
    [
      "t1",
      {
        address: "t1",
        labels: {
          "agent.title": "Agent wins",
          "session.title": "Session loses",
          "agy.title": "Agy loses",
          "claude.title": "Claude loses",
        },
      },
    ],
    [
      "t2",
      {
        address: "t2",
        labels: {
          "agy.title": "Agy wins",
          "claude.title": "Claude loses",
        },
      },
    ],
    [
      "t3",
      {
        address: "t3",
        labels: {
          "claude.title": "Claude wins",
        },
      },
    ],
  ]);

  assert.equal(
    tabTooltip(tab, mine, termMap),
    ["Workspace", "3 panes:", "• Agent wins", "• Agy wins", "• Claude wins"].join("\n"),
  );
});

test("tabTooltip: single-pane compares distinct title case-insensitively ignoring leading glyphs", () => {
  const mine = [
    {
      tab: "tab8",
      terminal: "t1",
      program: { name: "Claude Code", agent: true },
    },
  ];
  const termMap = new Map([
    ["t1", { address: "t1", labels: { "claude.title": "Refactor Tabs" } }],
  ]);

  // Same after stripping leading glyph and ignoring case -> no Pane: line
  assert.equal(tabTooltip({ id: "tab8", name: "◈ refactor tabs" }, mine, termMap), "◈ refactor tabs");
  assert.equal(tabTooltip({ id: "tab8", name: "↳ Refactor Tabs" }, mine, termMap), "↳ Refactor Tabs");
  assert.equal(tabTooltip({ id: "tab8", name: "· REFACTOR TABS" }, mine, termMap), "· REFACTOR TABS");

  // Distinct -> includes Pane: line
  assert.equal(
    tabTooltip({ id: "tab8", name: "· Tabs" }, mine, termMap),
    "· Tabs\nPane: Refactor Tabs",
  );
});

test("computeHiddenTabs reports partially hidden tabs on each side nearest first", async () => {
  const { computeHiddenTabs } = await import("../views/tab-meta.js");
  const tabs = ["a", "b", "c", "d"].map((id) => ({ id }));
  const widths = new Map([["a", 100], ["b", 100], ["c", 100], ["d", 100]]);
  assert.deepEqual(computeHiddenTabs(tabs, widths, { offset: 100, viewport: 100, gap: 0 }), {
    left: ["a"], right: ["c", "d"],
  });
  assert.deepEqual(computeHiddenTabs(tabs, widths, { offset: 250, viewport: 200, gap: 0 }), {
    left: ["c", "b", "a"], right: [],
  });
  assert.deepEqual(computeHiddenTabs(tabs, new Map(), { offset: 0, viewport: 200 }), { left: [], right: [] });
  assert.deepEqual(computeHiddenTabs(tabs, widths, { offset: 0, viewport: 0 }), { left: [], right: [] });
});
