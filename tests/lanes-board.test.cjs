const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } = require("node:fs");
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

test("rejects arbitrary absolute paths, traversal, and malformed report filenames", async () => {
  const { buildBoard, parseSafeReportPath, readBoundedReport } = await boardMod;
  const badPaths = [
    "/etc/passwd",
    "/home/mateod/.ssh/id_rsa",
    "/tmp/other.md",
    "/tmp/herdr-spawn-reports-1000/../etc/passwd",
    "/tmp/herdr-spawn-reports-1000/./1796397756-1-2.md",
    "/tmp/herdr-spawn-reports-1000/sub/1796397756-1-2.md",
    "/tmp/herdr-spawn-reports-1000/notes.md",
    "/tmp/herdr-spawn-reports-1000/1796397756-1-2.txt",
    "/tmp/herdr-spawn-reports-1000/1796397756-1-2.md\n",
    "/tmp/herdr-spawn-reports-1000/1796397756-1-2.md\0",
    "//tmp/herdr-spawn-reports-1000/1796397756-1-2.md",
    "start-g.abc123456789",
    "",
    null,
  ];
  let execCalls = 0;
  const execSpy = async () => { execCalls += 1; return { code: 0, stdout: "" }; };

  for (const bad of badPaths) {
    assert.equal(parseSafeReportPath(bad), null, `expected parseSafeReportPath to reject ${JSON.stringify(bad)}`);
    const res = await readBoundedReport(bad, { exec: execSpy });
    assert.equal(res.ok, false, `expected readBoundedReport to reject ${JSON.stringify(bad)}`);
    assert.match(res.error, /rejected/i);
  }
  assert.equal(execCalls, 0, "rejected paths must never invoke exec");

  const board = buildBoard([
    laneTerm("t1", "evil", { laneState: "done", status: "done", laneReport: "/etc/passwd" }),
    laneTerm("t2", "trav", { laneState: "done", status: "done", laneReport: "/tmp/herdr-spawn-reports-1000/../etc/passwd" }),
    laneTerm("t3", "good", { laneState: "done", status: "done", laneReport: "/tmp/herdr-spawn-reports-1000/1796397756-123-456.md" }),
  ], 1_796_397_000_000);
  const byName = new Map(board.lanes.map((l) => [l.name, l]));
  assert.equal(byName.get("evil").reportPath, null);
  assert.equal(byName.get("trav").reportPath, null);
  assert.equal(byName.get("good").reportPath, "/tmp/herdr-spawn-reports-1000/1796397756-123-456.md");
});

test("real sh reader enforces uid dir, rejects symlinks, and bounds bytes before reading", async (t) => {
  if (typeof process.getuid !== "function") {
    t.skip("POSIX uid checks require Unix");
    return;
  }
  const { REPORT_MAX_BYTES, REPORT_PREVIEW_MAX, formatBoundedReport, readBoundedReport } = await boardMod;
  const uid = process.getuid();
  const dir = `/tmp/herdr-spawn-reports-${uid}`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);

  const pid = process.pid;
  const stampBase = 1796399000;
  const smallPath = join(dir, `${stampBase}-${pid}-1.md`);
  const bigPath = join(dir, `${stampBase}-${pid}-2.md`);
  const symPath = join(dir, `${stampBase}-${pid}-3.md`);
  const brokenSymPath = join(dir, `${stampBase}-${pid}-4.md`);
  const missingPath = join(dir, `${stampBase}-${pid}-5.md`);
  const wrongUidPath = `/tmp/herdr-spawn-reports-${uid + 1}/${stampBase}-${pid}-6.md`;

  writeFileSync(smallPath, "# Summary\nAll green.\n", { mode: 0o600 });
  writeFileSync(bigPath, "X".repeat(256 * 1024), { mode: 0o600 });
  symlinkSync("/etc/passwd", symPath);
  symlinkSync("/tmp/definitely-nonexistent-lanes-board-target", brokenSymPath);
  t.after(() => {
    for (const p of [smallPath, bigPath, symPath, brokenSymPath]) {
      rmSync(p, { force: true });
    }
  });

  const capturedStdouts = [];
  const realExec = (cmd, args) => new Promise((resolvePromise, rejectPromise) => {
    execFile(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 }, (err, stdout, stderr) => {
      capturedStdouts.push({ path: args[3], bytes: Buffer.byteLength(stdout, "utf8") });
      if (err && typeof err.code !== "number") return rejectPromise(err);
      resolvePromise({ code: err ? err.code : 0, stdout, stderr });
    });
  });

  const small = await readBoundedReport(smallPath, { exec: realExec });
  assert.equal(small.ok, true);
  assert.equal(small.text, "# Summary\nAll green.");

  const big = await readBoundedReport(bigPath, { exec: realExec });
  assert.equal(big.ok, true);
  assert.equal(big.text.length, REPORT_PREVIEW_MAX);
  assert.ok(big.text.endsWith("…"));
  const bigRead = capturedStdouts.find((c) => c.path === bigPath);
  assert.ok(bigRead && bigRead.bytes === REPORT_MAX_BYTES + 1, `expected sh to read exactly ${REPORT_MAX_BYTES + 1} bytes, got ${bigRead?.bytes}`);

  const sym = await readBoundedReport(symPath, { exec: realExec });
  assert.equal(sym.ok, false);
  assert.match(sym.error, /symlink|unsafe/i);
  assert.equal(capturedStdouts.find((c) => c.path === symPath)?.bytes, 0);

  const brokenSym = await readBoundedReport(brokenSymPath, { exec: realExec });
  assert.equal(brokenSym.ok, false);
  assert.match(brokenSym.error, /symlink|unsafe/i);

  const wrongUid = await readBoundedReport(wrongUidPath, { exec: realExec });
  assert.equal(wrongUid.ok, false);
  assert.match(wrongUid.error, /symlink|unsafe/i);

  const missing = await readBoundedReport(missingPath, { exec: realExec });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /not found/i);

  // Multibyte UTF-8 split at byte cap strips trailing U+FFFD and appends ellipsis.
  const splitUtf8 = formatBoundedReport(`${"é".repeat(50)}\uFFFD`, { maxBytes: 40, maxChars: 200 });
  assert.ok(!splitUtf8.includes("\uFFFD"));
  assert.ok(splitUtf8.endsWith("…"));
});

test("LanesBoard view renders rows, previews bounded reports, focuses panes, and ignores unsafe report paths", async () => {
  const board = await boardMod;
  const mainSource = readFileSync(mainPath, "utf8")
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];$/gm, "")
    .replace("export default class LanesBoard extends View", "class LanesBoard extends View");

  const runs = [];
  const execCalls = [];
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
    laneTerm("t1b9", "untrusted-lane", {
      coordinator: "t19m",
      laneState: "done",
      status: "done",
      laneNote: "tries /etc/passwd",
      laneReport: "/etc/passwd",
    }),
  ];

  const host = {
    View: class {},
    div: () => makeEl("div"),
    svg: () => makeEl("svg"),
    v_flex: () => makeEl("v_flex"),
    h_flex: () => makeEl("h_flex"),
    checking: () => true,
    exec: async (cmd, args, opts) => {
      execCalls.push([cmd, JSON.parse(JSON.stringify(args)), JSON.parse(JSON.stringify(opts))]);
      return { code: 0, stdout: "# Done\nAll checks passed.\n", stderr: "" };
    },
    focused: () => ({ terminal: "t19m" }),
    hc: async () => ({ code: 0, stdout: "" }),
    notify: () => "n1",
    panes: () => [{ pane: "p1", terminal: "t1b2" }],
    playSound: () => null,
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
    evaluateAlerts: board.evaluateAlerts,
    readBoundedReport: board.readBoundedReport,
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
  assert.equal(findEl(tree, "lb-rep-t1b9"), null, "arbitrary /etc/passwd lane_report must not render a Report button");

  // Focus action uses pane.focus when terminal has a pane.
  view.focusLane({ address: "t1b2" }, new Set(["t1b2"]));
  view.focusLane({ address: "t999" }, new Set(["t1b2"]));
  assert.deepEqual(runs, [
    ["pane.focus", { terminal: "t1b2" }],
    ["terminal.peek", { terminal: "t999" }],
  ]);

  // Report preview loads bounded text asynchronously via sh bounded reader.
  const repBtn = findEl(tree, "lb-rep-t1b2");
  assert.ok(repBtn, "Report button must render for lane with safe reportPath");
  repBtn.onClick(null, cx);
  await Promise.all(spawned);
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0][0], "sh");
  assert.equal(execCalls[0][1][3], "/tmp/herdr-spawn-reports-1000/1796396500-1-1.md");
  assert.equal(execCalls[0][1][4], String(board.REPORT_MAX_BYTES + 1));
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
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    focused: () => ({ terminal: "t19m" }),
    hc: async (args) => { hcCalls.push(JSON.parse(JSON.stringify(args))); return { code: 0, stdout: "" }; },
    notify: () => "n1",
    panes: () => [{ pane: "p1", terminal: "t1b2" }],
    playSound: () => null,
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
    evaluateAlerts: board.evaluateAlerts,
    readBoundedReport: board.readBoundedReport,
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
