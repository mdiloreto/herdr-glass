const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

const boardMod = import("../mods/lanes-board/board.mjs");
const mainPath = resolve(__dirname, "../mods/lanes-board/main.js");

function makeEl(kind = "div") {
  const node = { kind, idVal: null, text: [], kids: [], onClick: null };
  const proxy = new Proxy(node, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop === "id") return (v) => { target.idVal = v; return proxy; };
      if (prop === "on_click") return (fn) => { target.onClick = fn; return proxy; };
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

function findEl(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.idVal === id) return node;
  for (const k of node.kids ?? []) {
    const found = findEl(k, id);
    if (found) return found;
  }
  return null;
}

function collectTexts(node, out = []) {
  if (!node || typeof node !== "object") return out;
  for (const t of node.text ?? []) out.push(t);
  for (const k of node.kids ?? []) collectTexts(k, out);
  return out;
}

const laneTerm = (address, name, {
  coordinator = "t19m",
  state = "live",
  status = "working",
  laneState = "working",
  laneNote = "",
  laneReport = "start-g.abc123456789",
  goalStartup = "ready",
  laneMode = "driver",
  laneOwner = "",
  createdMs = 1_796_396_000_000,
  report = null,
  argv = ["/usr/bin/zsh", "-ic", "opencode"],
  foreground = { argv: ["opencode"] },
} = {}) => ({
  address,
  name,
  parent: coordinator,
  state,
  status,
  report,
  created_ms: createdMs,
  argv,
  foreground,
  labels: {
    lane_of: coordinator,
    lane_mode: laneMode,
    lane_state: laneState,
    lane_note: laneNote,
    lane_report: laneReport,
    goal_startup: goalStartup,
    ...(laneOwner ? { lane_owner: laneOwner } : {}),
  },
});

test("derives all 8 lane statuses matching lane.sh board semantics", async () => {
  const { deriveStatus } = await boardMod;
  assert.equal(deriveStatus(laneTerm("t1", "a", { status: "blocked" })), "needs-human");
  assert.equal(deriveStatus(laneTerm("t2", "b", { goalStartup: "blocked", status: "idle" })), "needs-human");
  assert.equal(deriveStatus(laneTerm("t3", "c", { goalStartup: "failed", status: "idle" })), "needs-human");
  assert.equal(deriveStatus(laneTerm("t4", "d", { laneState: "escalated", status: "idle" })), "needs-coordinator");
  assert.equal(deriveStatus(laneTerm("t5", "e", { goalStartup: "pending", status: "idle" })), "starting");
  assert.equal(deriveStatus(laneTerm("t6", "f", { state: "exited", status: null, laneState: "working" })), "exited");
  assert.equal(deriveStatus(laneTerm("t7", "g", { state: "live", status: null, foreground: { argv: ["zsh"] }, laneState: "working" })), "exited");
  assert.equal(deriveStatus(laneTerm("t8", "h", { status: "idle", laneState: "working" })), "stopped");
  assert.equal(deriveStatus(laneTerm("t9", "i", { status: "done", laneState: "working" })), "stopped");
  assert.equal(deriveStatus(laneTerm("t10", "j", { status: "working", laneState: "working" })), "working");
  assert.equal(deriveStatus(laneTerm("t11", "k", { status: "done", laneState: "done" })), "done");
  assert.equal(deriveStatus(laneTerm("t12", "l", { status: { state: "working" }, laneState: "" })), "unknown");
});

test("sorts by urgency then oldest first, formats ages, and sanitizes control characters", async () => {
  const { buildBoard, formatAge } = await boardMod;
  const nowSec = 1_796_397_000;
  const nowMs = nowSec * 1000;

  assert.equal(formatAge(nowSec - 45, nowSec), "45s");
  assert.equal(formatAge(nowSec - 420, nowSec), "7m");
  assert.equal(formatAge(nowSec - (3 * 3600 + 5 * 60), nowSec), "3h05m");
  assert.equal(formatAge(nowSec - (2 * 86400 + 4 * 3600), nowSec), "2d04h");
  assert.equal(formatAge(null, nowSec), "-");

  const terms = [
    { address: "t19m", name: "coord-pending", state: "live", status: "done", labels: { lane_role: "coordinator" } },
    laneTerm("t1", "done-newer", { laneState: "done", status: "done", laneReport: `/tmp/herdr-spawn-reports-1000/${nowSec - 300}-1-1.md`, laneNote: "finished\nFORGED\u202E" }),
    laneTerm("t2", "done-older", { laneState: "done", status: "done", laneReport: `/tmp/herdr-spawn-reports-1000/${nowSec - 7200}-1-2.md`, laneNote: "older done" }),
    laneTerm("t3", "working-one", { laneState: "working", status: "working", createdMs: (nowSec - 120) * 1000, report: { msg: "running tests" } }),
    laneTerm("t4", "coord-wait", { laneState: "escalated", status: "idle", laneReport: `/tmp/herdr-spawn-reports-1000/${nowSec - 900}-1-3.md`, laneNote: "Need choice A or B" }),
    laneTerm("t5", "human-block", { laneState: "working", status: "blocked", createdMs: (nowSec - 600) * 1000, report: { msg: "approve push?" } }),
  ];

  const board = buildBoard(terms, nowMs);
  assert.deepEqual(
    board.lanes.map((l) => l.name),
    ["human-block", "coord-wait", "working-one", "done-older", "done-newer"],
  );
  assert.equal(board.lanes[0].status, "needs-human");
  assert.equal(board.lanes[0].note, "approve push?");
  assert.equal(board.lanes[1].reportPath, `/tmp/herdr-spawn-reports-1000/${nowSec - 900}-1-3.md`);
  assert.equal(board.lanes[4].note, "finished FORGED");
  assert.equal(board.counts.needsHuman, 1);
  assert.equal(board.counts.needsCoordinator, 1);
  assert.equal(board.counts.working, 1);
  assert.equal(board.counts.done, 2);
});

test("alert state machine seeds silently and emits NOW, SOON, and FYI transitions without duplicates", async () => {
  const { buildBoard, evaluateAlerts } = await boardMod;
  const nowSec = 1_796_397_000;
  const nowMs = nowSec * 1000;

  const initial = buildBoard([
    laneTerm("t1", "lane-1", { laneState: "working", status: "working", createdMs: (nowSec - 60) * 1000 }),
    laneTerm("t2", "lane-2", { laneState: "working", status: "working", createdMs: (nowSec - 60) * 1000 }),
    laneTerm("t3", "lane-3", { laneState: "working", status: "working", createdMs: (nowSec - 60) * 1000 }),
    laneTerm("t4", "lane-4", { laneState: "working", status: "working", createdMs: (nowSec - 60) * 1000, laneOwner: "human" }),
  ], nowMs);

  const seed = evaluateAlerts(initial.lanes, null, { escalationSoonSec: 600 });
  assert.equal(seed.alerts.length, 0, "initial snapshot must not fire alerts");

  const next = buildBoard([
    laneTerm("t1", "lane-1", { laneState: "working", status: "blocked", createdMs: (nowSec - 60) * 1000, report: { msg: "dialog" } }),
    laneTerm("t2", "lane-2", { laneState: "escalated", status: "idle", laneReport: `/tmp/herdr-spawn-reports-1000/${nowSec - 660}-1-1.md`, laneNote: "waiting 11m" }),
    laneTerm("t3", "lane-3", { laneState: "done", status: "done", laneReport: `/tmp/herdr-spawn-reports-1000/${nowSec - 10}-1-2.md`, laneNote: "all green" }),
    laneTerm("t4", "lane-4", { laneState: "working", status: "idle", createdMs: (nowSec - 60) * 1000, laneOwner: "human" }),
  ], nowMs);

  const step1 = evaluateAlerts(next.lanes, seed.nextMap, { escalationSoonSec: 600 });
  assert.deepEqual(
    step1.alerts.map((a) => [a.lane, a.tier, a.level, a.sound]),
    [
      ["lane-1", "now", "error", "blocked"],
      ["lane-2", "soon", "warning", null],
      ["lane-3", "fyi", "success", null],
    ],
    "human-owned stopped lane-4 must not raise a SOON nudge",
  );

  // Unchanged state on the next tick emits no duplicate alerts.
  const step2 = evaluateAlerts(next.lanes, step1.nextMap, { escalationSoonSec: 600 });
  assert.equal(step2.alerts.length, 0);
});

test("handles multi-coordinator real-world >=3 lane boards (6 lanes on t19m + 4 lanes on t121)", async () => {
  const { buildBoard } = await boardMod;
  const nowSec = 1_796_397_000;
  const terms = [
    { address: "t19m", name: "pending-batch", state: "live", status: "done", where: "DotFiles / Herdr Config Tasks Review" },
    { address: "t121", name: "tickets-coord", state: "live", status: "working", where: "[Tickets] / Tickets" },
    laneTerm("t1b0", "finish-mise", { coordinator: "t19m", createdMs: (nowSec - 420) * 1000 }),
    laneTerm("t1b1", "finish-omp", { coordinator: "t19m", createdMs: (nowSec - 420) * 1000 }),
    laneTerm("t1b2", "finish-herdr", { coordinator: "t19m", createdMs: (nowSec - 420) * 1000 }),
    laneTerm("t1b3", "finish-auth-probes", { coordinator: "t19m", createdMs: (nowSec - 420) * 1000 }),
    laneTerm("t1b4", "finish-harness", { coordinator: "t19m", createdMs: (nowSec - 420) * 1000 }),
    laneTerm("t1b5", "finish-tracking", { coordinator: "t19m", createdMs: (nowSec - 420) * 1000 }),
    laneTerm("t189", "sec-s2-fix", { coordinator: "t121", createdMs: (nowSec - 300) * 1000 }),
    laneTerm("t18h", "sec-s4-fix", { coordinator: "t121", createdMs: (nowSec - 240) * 1000 }),
    laneTerm("t177", "adidas-infosec-596225", { coordinator: "t121", laneState: "done", status: "done", laneReport: `/tmp/herdr-spawn-reports-1000/${nowSec - 162000}-1-1.md`, laneNote: "Detail printed in lane" }),
    laneTerm("t170", "bt-wif-597023", { coordinator: "t121", laneState: "done", status: "done", laneReport: `/tmp/herdr-spawn-reports-1000/${nowSec - 160000}-1-2.md`, laneNote: "Draft PR #32161 open" }),
  ];

  const all = buildBoard(terms, nowSec * 1000);
  assert.equal(all.counts.total, 10);
  assert.equal(all.groups.length, 2);
  const onlyT19m = buildBoard(terms, nowSec * 1000, { filterCoordinator: "t19m" });
  assert.equal(onlyT19m.counts.total, 6);
  assert.equal(onlyT19m.counts.working, 6);
});

test("LanesBoard view renders rows, previews reports, focuses panes, and toggles human ownership", async () => {
  const board = await boardMod;
  const mainSource = readFileSync(mainPath, "utf8")
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];$/gm, "")
    .replace("export default class LanesBoard extends View", "class LanesBoard extends View");

  const runs = [];
  const hcCalls = [];
  const storage = new Map();
  const termList = [
    { address: "t19m", name: "coord", state: "live", status: "done" },
    laneTerm("t1b2", "finish-herdr", {
      coordinator: "t19m",
      laneState: "done",
      status: "done",
      laneNote: "P2 verified",
      laneReport: "/tmp/herdr-spawn-reports-1000/1796396500-1-1.md",
    }),
  ];

  const host = {
    View: class {},
    div: () => makeEl("div"),
    svg: () => makeEl("svg"),
    v_flex: () => makeEl("v_flex"),
    h_flex: () => makeEl("h_flex"),
    checking: () => true,
    focused: () => ({ terminal: "t19m" }),
    hc: async (args) => { hcCalls.push(args); return { code: 0, stdout: "" }; },
    notify: () => "n1",
    panes: () => [{ pane: "p1", terminal: "t1b2" }],
    playSound: () => null,
    readTextFile: async (p) => (p.includes("1796396500") ? "# Done\nAll checks passed.\n" : null),
    run: (name, args) => { runs.push([name, JSON.parse(JSON.stringify(args))]); return null; },
    terminals: () => termList,
    theme: () => ({
      background: "#111", chrome: "#181818", border: "#333", foreground: "#eee",
      muted: "#999", dim: "#666", hover: "#222", raised: "#282828", selected: "#334",
      accent: "#9ad0ff", working: "#0f0", blocked: "#f55", done: "#0cf", ansi3: "#fb0",
    }),
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, v),
    },
    STATUS_META: board.STATUS_META,
    buildBoard: board.buildBoard,
    cleanPreview: board.cleanPreview,
    evaluateAlerts: board.evaluateAlerts,
    Date,
    Set,
    Map,
    Array,
    String,
    Boolean,
  };

  const view = runInNewContext(`${mainSource}\nnew LanesBoard()`, host, { filename: mainPath });
  const spawned = [];
  const cx = {
    timer: { every: () => ({ cancel() {} }) },
    spawn: (fn) => spawned.push(fn(cx)),
    notify: () => {},
    stop_propagation: () => {},
  };
  view.init(null, cx);
  const tree = view.render();
  const texts = collectTexts(tree).join(" | ");
  assert.match(texts, /finish-herdr/);
  assert.match(texts, /P2 verified/);

  // Focus action uses pane.focus when terminal has a pane.
  view.focusLane({ address: "t1b2" }, new Set(["t1b2"]));
  view.focusLane({ address: "t999" }, new Set(["t1b2"]));
  assert.deepEqual(runs, [
    ["pane.focus", { terminal: "t1b2" }],
    ["terminal.peek", { terminal: "t999" }],
  ]);

  // Report preview loads bounded text asynchronously.
  const repBtn = findEl(tree, "lb-rep-t1b2");
  assert.ok(repBtn, "Report button must render for lane with reportPath");
  repBtn.onClick(null, cx);
  await Promise.all(spawned);
  const treeWithReport = view.render();
  assert.match(collectTexts(treeWithReport).join(" | "), /All checks passed\./);

  // Mute toggle persists.
  const muteBtn = findEl(treeWithReport, "lb-mute");
  muteBtn.onClick(null, cx);
  assert.equal(storage.get("lanes-board.muted"), "1");
});

test("LanesBoard owner toggle writes lane_owner=human and clears it on release", async () => {
  const board = await boardMod;
  const mainSource = readFileSync(mainPath, "utf8")
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];$/gm, "")
    .replace("export default class LanesBoard extends View", "class LanesBoard extends View");

  const hcCalls = [];
  let termList = [
    { address: "t19m", name: "coord", state: "live", status: "done" },
    laneTerm("t1b2", "finish-herdr", { coordinator: "t19m", laneState: "working", status: "working" }),
  ];

  const host = {
    View: class {},
    div: () => makeEl("div"),
    svg: () => makeEl("svg"),
    v_flex: () => makeEl("v_flex"),
    h_flex: () => makeEl("h_flex"),
    checking: () => false,
    focused: () => ({ terminal: "t19m" }),
    hc: async (args) => { hcCalls.push(JSON.parse(JSON.stringify(args))); return { code: 0, stdout: "" }; },
    notify: () => "n1",
    panes: () => [{ pane: "p1", terminal: "t1b2" }],
    playSound: () => null,
    readTextFile: async () => null,
    run: () => null,
    terminals: () => termList,
    theme: () => ({
      background: "#111", chrome: "#181818", border: "#333", foreground: "#eee",
      muted: "#999", dim: "#666", hover: "#222", raised: "#282828", selected: "#334",
      accent: "#9ad0ff", working: "#0f0", blocked: "#f55", done: "#0cf", ansi3: "#fb0",
    }),
    localStorage: { getItem: () => null, setItem: () => {} },
    STATUS_META: board.STATUS_META,
    buildBoard: board.buildBoard,
    cleanPreview: board.cleanPreview,
    evaluateAlerts: board.evaluateAlerts,
    Date,
    Set,
    Map,
    Array,
    String,
    Boolean,
  };

  const view = runInNewContext(`${mainSource}\nnew LanesBoard()`, host, { filename: mainPath });
  const spawned = [];
  const cx = {
    timer: { every: () => ({ cancel() {} }) },
    spawn: (fn) => spawned.push(fn(cx)),
    notify: () => {},
    stop_propagation: () => {},
  };
  view.init(null, cx);
  const tree1 = view.render();
  findEl(tree1, "lb-own-t1b2").onClick(null, cx);
  await Promise.all(spawned.splice(0));

  termList = [
    termList[0],
    laneTerm("t1b2", "finish-herdr", { coordinator: "t19m", laneState: "working", status: "working", laneOwner: "human" }),
  ];
  const tree2 = view.render();
  findEl(tree2, "lb-own-t1b2").onClick(null, cx);
  await Promise.all(spawned.splice(0));

  view.close();
  assert.deepEqual(hcCalls, [
    ["label", "t1b2", "lane_owner=human"],
    ["label", "t1b2", "lane_owner="],
  ]);
});

test("both glass layouts wire lanes-board in panel-body and better-tabs", () => {
  for (const name of ["glass", "glass-insights"]) {
    const layout = JSON.parse(readFileSync(join(__dirname, "../layouts", `${name}.json`), "utf8"));
    const json = JSON.stringify(layout);
    assert.match(json, /"id":"lanes","label":"Lanes","icon":"mods\/lanes-board\/lanes\.svg"/, `${name}: button`);
    assert.match(json, /"id":"lanes","type":"block","content":\{"mod":"lanes-board"\}/, `${name}: panel block`);
  }
});
