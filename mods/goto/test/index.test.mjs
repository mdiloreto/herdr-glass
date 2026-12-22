import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { buildIndexData } from "../index-core.js";
import { prText } from "../prs.js";
import { rank } from "../score.js";

const sp = [{
  id: "machine-a/work", name: "Workspace", machine: "machine-a", branch: "workspace-branch",
  tabs: [{ id: "tab-a", name: "Unit", named: true, panes: 2 }],
}];
const ps = [
  { pane: "pane-unit", terminal: "machine-a/unit", tab: "tab-a", cwd: "/repo/unit", branch: "unit-branch", title: "Unit", program: { key: "codex", name: "Codex" } },
  { pane: "pane-driver", terminal: "machine-a/driver", tab: "tab-a", cwd: "/repo/driver", branch: "driver-branch", title: "Driver", program: { key: "claude", name: "Claude" } },
];
const terminals = [
  { address: "machine-a/coordinator", title: "Coordinator · Release", labels: { lane_name: "Release", lane_state: "working", lane_note: "coordinate deploy" } },
  { address: "machine-a/unit", status: "error", labels: { lane_of: "coordinator", lane_note: "run integration tests" } },
  { address: "machine-a/driver", parent: "machine-a/coordinator", labels: { lane_mode: "driver", lane_state: "waiting" } },
  { address: "machine-b/coordinator", labels: { lane_mode: "driver", lane_name: "Wrong machine" } },
];
const input = {
  sp, ps, terminals, userHome: "/home/test",
  prs: {
    "/repo/unit::unit-branch": { number: 41, title: "Unit integration", state: "OPEN" },
    "/repo/driver::driver-branch": { number: 42, title: "Driver deployment", state: "OPEN" },
  },
  order: [], recent: [], here: null, backPane: null, folderState: {},
  name: (p) => p.title, programOf: (p) => p.program, modStatus: () => null, prText,
};
const index = buildIndexData(input);
const pane = index.items.find((it) => it.id === "pane:pane-unit");
const tab = index.items.find((it) => it.id === "tab:tab-a");

assert.equal(pane.fields.find((f) => f.name === "role").text, "driver");
assert.equal(pane.status, "blocked");
assert.ok(pane.fields.some((f) => f.name === "lane" && f.text === "Release"));
assert.ok(pane.fields.some((f) => f.name === "note" && f.text === "run integration tests"));
assert.ok(pane.meta.includes("↳ driver") && pane.meta.includes("Release") && pane.meta.includes("run integration tests"));
assert.ok(tab.fields.some((f) => f.name === "branch" && f.text === "unit-branch"));
assert.ok(tab.fields.some((f) => f.name === "cwd" && f.text === "/repo/unit"));
assert.ok(!tab.fields.some((f) => f.name === "pr"), "a remote tab cannot inherit local PRs");
assert.equal(pane.fields.find((f) => f.name === "pr").text, "");
assert.ok(tab.fields.some((f) => f.name === "role" && f.text === "coordinator"));
assert.ok(tab.fields.some((f) => f.name === "note" && f.text === "coordinate deploy"));
assert.ok(pane.meta.includes("↳ driver"));
assert.ok(tab.meta.includes("◈ coord"));
assert.ok(tab.meta.includes("Release") && tab.meta.includes("run integration tests"));

const withoutTerminal = buildIndexData({
  sp: [{ id: "local", name: "Local", tabs: [{ id: "mod-tab", name: "Mod", panes: 2 }] }],
  ps: [
    { pane: "mod-pane", tab: "mod-tab", mod: "files", title: "Files" },
    { pane: "empty-pane", tab: "mod-tab", title: "Shell" },
  ],
  terminals: [], userHome: "", prs: {}, order: [], recent: [], here: null, backPane: null, folderState: {},
  name: (p) => p.title, programOf: () => null, modStatus: () => null, prText,
});
assert.equal(withoutTerminal.items.find((it) => it.id === "pane:mod-pane").status, null);
assert.deepEqual(withoutTerminal.items.find((it) => it.id === "pane:mod-pane").fields
  .filter((f) => ["role", "lane", "note"].includes(f.name)).map((f) => f.text), ["", "", "", "", "", "", "", ""]);

const remoteError = buildIndexData({
  sp: [{ id: "linux/work", name: "Linux", tabs: [{ id: "remote-tab", name: "Remote", panes: 1 }] }],
  ps: [{ pane: "remote-error", terminal: "linux/t5", tab: "remote-tab", title: "Remote" }],
  terminals: [{ address: "linux/t5", status: "error", labels: {} }],
  userHome: "", prs: {}, order: [], recent: [], here: null, backPane: null, folderState: {},
  name: (p) => p.title, programOf: () => null, modStatus: () => null, prText,
});
assert.equal(remoteError.items.find((it) => it.id === "pane:remote-error").status, "blocked");

// Multi-pane tabs deduplicate non-empty tabFields while preserving distinct values and omitting empties.
const dedupIndex = buildIndexData({
  sp: [{ id: "sp", name: "Work", branch: "main", tabs: [{ id: "tab-dup", name: "Multi", named: true, panes: 3 }] }],
  ps: [
    { pane: "p1", terminal: "t1", tab: "tab-dup", cwd: "/repo/shared", branch: "feat/shared", title: "Pane 1" },
    { pane: "p2", terminal: "t2", tab: "tab-dup", cwd: "/repo/shared", branch: "feat/shared", title: "Pane 2" },
    { pane: "p3", terminal: "m1/t3", tab: "tab-dup", cwd: "/repo/other", branch: "feat/other", title: "Pane 3" },
  ],
  terminals: [
    { address: "t1", labels: { lane_mode: "driver", lane_name: "L1", lane_state: "working", lane_note: "same note" } },
    { address: "t2", labels: { lane_mode: "driver", lane_name: "L1", lane_state: "working", lane_note: "same note" } },
    { address: "m1/t3", labels: { lane_mode: "unit", lane_name: "L1", lane_state: "waiting", lane_note: "" } },
  ],
  userHome: "",
  prs: {
    "/repo/shared::feat/shared": { number: 99, title: "Shared PR", state: "OPEN" },
    "/repo/other::feat/other": { number: 100, title: "Wrong machine", state: "OPEN" },
  },
  order: [], recent: [], here: null, backPane: null, folderState: {},
  name: (p) => p.title, programOf: () => null, modStatus: () => null, prText,
});
const dedupTab = dedupIndex.items.find((it) => it.id === "tab:tab-dup");
const countField = (fields, fieldName, text) => fields.filter((f) => f.name === fieldName && f.text === text).length;
assert.equal(countField(dedupTab.fields, "role", "driver"), 1);
assert.equal(countField(dedupTab.fields, "role", "unit"), 1);
assert.equal(countField(dedupTab.fields, "lane", "L1"), 1);
assert.equal(countField(dedupTab.fields, "lane", "working"), 1);
assert.equal(countField(dedupTab.fields, "lane", "waiting"), 1);
assert.equal(countField(dedupTab.fields, "note", "same note"), 1);
assert.equal(countField(dedupTab.fields, "cwd", "/repo/shared"), 1);
assert.equal(countField(dedupTab.fields, "cwd", "/repo/other"), 1);
assert.equal(countField(dedupTab.fields, "branch", "feat/shared"), 1);
assert.equal(countField(dedupTab.fields, "branch", "feat/other"), 1);
assert.equal(dedupTab.fields.filter((f) => f.name === "pr").length, 1);
assert.deepEqual(dedupTab.prs.map(prText), ["#99 Shared PR"]);
assert.deepEqual(dedupIndex.items.find((it) => it.kind === "space").prs.map(prText), ["#99 Shared PR"]);
assert.equal(dedupTab.fields.filter((f) => ["role", "lane", "note", "cwd", "pr"].includes(f.name) && f.text === "").length, 0);

const claudeInput = {
  ...input,
  sp: [{ id: "local", name: "Work", tabs: [{ id: "claude-tab", name: "Claude", panes: 1 }] }],
  ps: [{
    pane: "claude-pane", tab: "claude-tab", terminal: "t168", title: "Claude",
    cwd: "/repo", branch: "main", program: { key: "claude", agent: true },
  }],
  prs: { "/repo/.worktrees/feature::": { number: 32142, title: "Public buckets", state: "OPEN", branch: "spec/s3-access" } },
};
const claudeTab = (cwd) => buildIndexData({
  ...claudeInput,
  terminals: [{ address: "t168", labels: { "claude.cwd": cwd } }],
}).items.find((it) => it.id === "tab:claude-tab");
const match = claudeTab("/repo/.worktrees/feature");
assert.deepEqual(match.prs.map(prText), ["#32142 Public buckets"]);
assert.equal(rank([match], "pub buck")[0]?.pr?.number, 32142);
assert.equal(rank([match], "s3 access")[0]?.item.id, "tab:claude-tab");
assert.deepEqual(claudeTab("/repo/.worktrees/another").prs, []);

// terminalStatus resolution: local, machine-qualified, unqualified, machine_id, and first-match precedence.
const statusCases = buildIndexData({
  sp: [
    { id: "local", name: "Local", tabs: [{ id: "t-local", name: "Local", panes: 3 }] },
    { id: "box1/sp", name: "Box1", machine: "box1", tabs: [{ id: "t-box1", name: "Box1", panes: 4 }] },
  ],
  ps: [
    { pane: "local-ok", terminal: "loc1", tab: "t-local", title: "Local1", status: "idle" },
    { pane: "local-any", terminal: "unqual1", tab: "t-local", title: "LocalAny", status: "idle" },
    { pane: "local-first", terminal: "dup-local", tab: "t-local", title: "LocalFirst", status: "idle" },
    { pane: "box1-slash", terminal: "box1/s1", tab: "t-box1", title: "Slash", status: "idle" },
    { pane: "box1-unqual", terminal: "u1", tab: "t-box1", title: "Unqual", status: "idle" },
    { pane: "box1-mid", terminal: "box1:mid1", tab: "t-box1", title: "Mid", status: "idle" },
    { pane: "box1-prec", terminal: "box1/prec1", tab: "t-box1", title: "Prec", status: "idle" },
  ],
  terminals: [
    { address: "loc1", status: "error" },
    { address: "remote-x/unqual1", status: "error" },
    { address: "dup-local", status: "idle" },
    { address: "dup-local", status: "error" },
    { address: "s1", machine: "box1", status: "error" },
    { address: "box1:u1", status: "error" },
    { address: "mid1", machine_id: "box1", status: "error" },
    // First-match precedence: earlier colon-qualified entry matches via unqualified address before later slash-exact entry.
    { address: "box1:prec1", machine: "box1", status: "idle" },
    { address: "box1/prec1", machine: "box1", status: "error" },
  ],
  userHome: "", prs: {}, order: [], recent: [], here: null, backPane: null, folderState: {},
  name: (p) => p.title, programOf: () => null, modStatus: () => null, prText,
});
const paneStatus = (id) => statusCases.items.find((it) => it.id === `pane:${id}`).status;
assert.equal(paneStatus("local-ok"), "blocked");
assert.equal(paneStatus("local-any"), "blocked");
assert.equal(paneStatus("local-first"), "idle");
assert.equal(paneStatus("box1-slash"), "blocked");
assert.equal(paneStatus("box1-unqual"), "blocked");
assert.equal(paneStatus("box1-mid"), "blocked");
assert.equal(paneStatus("box1-prec"), "idle");

// One main name: a named tab's name labels its panes; the session name is in session, a field and meta first.
const namedInput = {
  sp: [{ id: "local", name: "Work", tabs: [
    { id: "named-tab", name: "Fix panel", named: true, panes: 2 },
    { id: "plain-tab", name: "after", panes: 1 },
    { id: "mod-tab", name: "Mods", named: true, panes: 1 },
  ] }],
  ps: [
    { pane: "named-pane", terminal: "t1", tab: "named-tab", title: "Codex session", cwd: "/repo", branch: "b" },
    { pane: "named-pane-2", terminal: "t2", tab: "named-tab", title: "Claude other", cwd: "/repo", branch: "b" },
    { pane: "plain-pane", terminal: "t3", tab: "plain-tab", title: "Plain shell", cwd: "/repo", branch: "b" },
    { pane: "mod-pane-x", tab: "mod-tab", mod: "files", title: "Files" },
  ],
  terminals: [], userHome: "", prs: {}, order: [], recent: [], here: null, backPane: null, folderState: {},
  name: (p) => p.title, programOf: () => null, modStatus: () => null, prText,
};
const namedItems = buildIndexData(namedInput).items;
const namedPane = namedItems.find((it) => it.id === "pane:named-pane");
const namedPane2 = namedItems.find((it) => it.id === "pane:named-pane-2");
assert.equal(namedPane.label, "Fix panel");
assert.equal(namedPane.session, "Codex session");
assert.ok(namedPane.fields.some((f) => f.name === "session" && f.text === "Codex session"));
assert.ok(!namedPane.fields.some((f) => f.name === "tab"), "tab field does not duplicate the label");
assert.equal(namedPane.meta[0], "Codex session");
assert.ok(!namedPane.meta.includes("Fix panel"), "meta does not repeat the tab name");
assert.equal(namedPane2.label, "Fix panel");
assert.equal(namedPane2.session, "Claude other");
assert.equal(namedPane2.meta[0], "Claude other");
const namedTab = namedItems.find((it) => it.id === "tab:named-tab");
assert.deepEqual(namedTab.fields.filter((f) => f.name === "member").map((f) => f.text), ["Codex session", "Claude other"]);
const plainPane = namedItems.find((it) => it.id === "pane:plain-pane");
assert.equal(plainPane.label, "Plain shell");
assert.equal(plainPane.session, "Plain shell");
assert.ok(!plainPane.fields.some((f) => f.name === "session"));
assert.ok(plainPane.meta.includes("after"));
assert.equal(namedItems.find((it) => it.id === "pane:mod-pane-x").label, "Files");

// More fields: address (no machine prefix), title, report, earlier, title skip and hidden-field why.
const earlierIndex = buildIndexData({
  sp: [{ id: "local", name: "Work", tabs: [{ id: "old-tab", name: "Current tab", named: true, panes: 1 }] }],
  ps: [{ pane: "pane-old", terminal: "ab1c", tab: "old-tab", title: "Session alpha", cwd: "/repo", branch: "main" }],
  terminals: [{ address: "ab1c", title: "Deploy staging title", report: { msg: "waiting on ci" } }],
  earlier: { "tab:old-tab": ["Legacy Widget"], "pane:pane-old": ["Old pane name", "Legacy Widget"] },
  userHome: "", prs: {}, order: [], recent: [], here: null, backPane: null, folderState: {},
  name: (p) => p.title, programOf: () => null, modStatus: () => null, prText,
});
const oldTab = earlierIndex.items.find((it) => it.id === "tab:old-tab");
const oldPane = earlierIndex.items.find((it) => it.id === "pane:pane-old");
assert.equal(oldPane.fields.find((f) => f.name === "address").text, "ab1c");
assert.equal(oldPane.fields.find((f) => f.name === "title").text, "Deploy staging title");
assert.equal(oldPane.fields.find((f) => f.name === "report").text, "waiting on ci");
assert.ok(oldPane.fields.some((f) => f.name === "earlier" && f.text === "Old pane name"));
assert.ok(oldPane.fields.some((f) => f.name === "earlier" && f.text === "Legacy Widget"), "a pane also gets its tab's earlier name");
assert.equal(oldPane.fields.filter((f) => f.name === "earlier").length, 2, "no duplicate earlier names");
assert.ok(oldTab.fields.some((f) => f.name === "earlier" && f.text === "Legacy Widget"));
assert.equal(rank([oldPane], "legacy")[0]?.item.id, "pane:pane-old", "a pane is found by its tab's earlier name");
assert.deepEqual(rank([oldPane], "legacy")[0]?.why, { field: "earlier", text: "Legacy Widget" });
assert.ok(oldTab.fields.some((f) => f.name === "earlier" && f.text === "Old pane name"));
assert.ok(oldTab.fields.some((f) => f.name === "address" && f.text === "ab1c"));
assert.ok(oldTab.fields.some((f) => f.name === "title" && f.text === "Deploy staging title"));
assert.ok(oldTab.fields.some((f) => f.name === "report" && f.text === "waiting on ci"));
assert.equal(rank([oldPane], "staging")[0]?.item.id, "pane:pane-old");
assert.deepEqual(rank([oldPane], "staging")[0]?.why, { field: "title", text: "Deploy staging title" });
assert.equal(rank([oldPane], "waiting")[0]?.item.id, "pane:pane-old");
assert.deepEqual(rank([oldPane], "waiting")[0]?.why, { field: "report", text: "waiting on ci" });
assert.deepEqual(rank([oldPane], "ab1c")[0]?.why, { field: "address", text: "ab1c" });
assert.deepEqual(rank([oldTab], "legacy")[0]?.why, { field: "earlier", text: "Legacy Widget" });
assert.deepEqual(rank([oldPane], "pane old")[0]?.why, { field: "earlier", text: "Old pane name" });

// status object msg fallback and skipping a title that is just the label.
const statusMsgIndex = buildIndexData({
  sp: [{ id: "local", name: "Work", tabs: [{ id: "st", name: "Status", panes: 1 }, { id: "skip", name: "Skip", panes: 1 }] }],
  ps: [
    { pane: "status-pane", terminal: "obj1", tab: "st", title: "Status", status: "idle" },
    { pane: "skip-title", terminal: "obj2", tab: "skip", title: "Same title" },
  ],
  terminals: [
    { address: "obj1", status: { msg: "needs approval" } },
    { address: "obj2", title: "Same title" },
  ],
  userHome: "", prs: {}, order: [], recent: [], here: null, backPane: null, folderState: {},
  name: (p) => p.title, programOf: () => null, modStatus: () => null, prText,
});
const statusPane = statusMsgIndex.items.find((it) => it.id === "pane:status-pane");
assert.equal(statusPane.fields.find((f) => f.name === "report").text, "needs approval");
assert.equal(rank([statusPane], "approval")[0]?.item.id, "pane:status-pane");
const skipTitlePane = statusMsgIndex.items.find((it) => it.id === "pane:skip-title");
assert.ok(!skipTitlePane.fields.some((f) => f.name === "title"));

// Two machines whose terminals share an address resolve their own title, report and status.
const sharedAddress = buildIndexData({
  sp: [
    { id: "machine-a/work", name: "A", machine: "machine-a", tabs: [{ id: "ta", name: "A tab", panes: 1 }] },
    { id: "machine-b/work", name: "B", machine: "machine-b", tabs: [{ id: "tb", name: "B tab", panes: 1 }] },
  ],
  ps: [
    { pane: "pane-a", terminal: "ab1c", tab: "ta", title: "Alpha pane", status: "idle" },
    { pane: "pane-b", terminal: "ab1c", tab: "tb", title: "Beta pane", status: "idle" },
  ],
  terminals: [
    { address: "ab1c", machine: "machine-a", title: "Machine A title", status: "idle", report: { msg: "alpha report" } },
    { address: "ab1c", machine: "machine-b", title: "Machine B title", status: "error", report: { msg: "beta report" } },
  ],
  userHome: "", prs: {}, order: [], recent: [], here: null, backPane: null, folderState: {},
  name: (p) => p.title, programOf: () => null, modStatus: () => null, prText,
});
const paneA = sharedAddress.items.find((it) => it.id === "pane:pane-a");
const paneB = sharedAddress.items.find((it) => it.id === "pane:pane-b");
assert.equal(paneA.fields.find((f) => f.name === "address").text, "ab1c");
assert.equal(paneB.fields.find((f) => f.name === "address").text, "ab1c");
assert.equal(paneA.fields.find((f) => f.name === "title").text, "Machine A title");
assert.equal(paneB.fields.find((f) => f.name === "title").text, "Machine B title");
assert.equal(paneA.fields.find((f) => f.name === "report").text, "alpha report");
assert.equal(paneB.fields.find((f) => f.name === "report").text, "beta report");
assert.equal(paneA.status, "idle");
assert.equal(paneB.status, "blocked");

// field() cuts every searched text to 512 characters; the shown label stays whole.
const longLabel = "L".repeat(600);
const capInput = {
  sp: [{ id: "local", name: "Work", tabs: [{ id: "tab-cap", name: longLabel, named: true, panes: 1 }] }],
  ps: [{ pane: "pane-cap", tab: "tab-cap", terminal: "t-cap", cwd: "x".repeat(600), branch: "y".repeat(600) }],
  terminals: [{ address: "t-cap", labels: {} }],
  userHome: "", prs: {}, order: [], recent: [], here: null, backPane: null, folderState: {},
  name: (p) => p.title, programOf: () => null, modStatus: () => null, prText,
};
const capIndex = buildIndexData(capInput);
const capPane = capIndex.items.find((it) => it.id === "pane:pane-cap");
assert.equal(capPane.label, longLabel, "the label is not cut");
assert.equal(capPane.fields.find((f) => f.name === "label").text, "L".repeat(512));
const capCwd = capPane.fields.find((f) => f.name === "cwd");
assert.ok(capCwd);
assert.equal(capCwd.text, "x".repeat(512));
const capBranch = capPane.fields.find((f) => f.name === "branch");
assert.ok(capBranch);
assert.equal(capBranch.text, "y".repeat(512));
// title goes through plainLine before comparison.
const plainTitleInput = {
  sp: [{ id: "local", name: "Work", tabs: [{ id: "tab-pt", name: "Tab pt", panes: 1 }] }],
  ps: [{ pane: "pane-pt", tab: "tab-pt", terminal: "t-pt", title: "Original" }],
  terminals: [{ address: "t-pt", title: "Tab\u0000Name\nHere" }],
  userHome: "", prs: {}, order: [], recent: [], here: null, backPane: null, folderState: {},
  name: (p) => p.title, programOf: () => null, modStatus: () => null, prText,
};
const ptPane = buildIndexData(plainTitleInput).items.find((it) => it.id === "pane:pane-pt");
const ptTitle = ptPane.fields.find((f) => f.name === "title");
assert.ok(ptTitle);
assert.equal(ptTitle.text, "Tab Name Here");
// report goes through plainLine too.
const plainReportInput = {
  sp: [{ id: "local", name: "Work", tabs: [{ id: "tab-pr", name: "Tab pr", panes: 1 }] }],
  ps: [{ pane: "pane-pr", tab: "tab-pr", terminal: "t-pr", title: "Original" }],
  terminals: [{ address: "t-pr", report: { msg: "Fix\u0000Login\nNow" } }],
  userHome: "", prs: {}, order: [], recent: [], here: null, backPane: null, folderState: {},
  name: (p) => p.title, programOf: () => null, modStatus: () => null, prText,
};
const prPane = buildIndexData(plainReportInput).items.find((it) => it.id === "pane:pane-pr");
const prReport = prPane.fields.find((f) => f.name === "report");
assert.ok(prReport);
assert.equal(prReport.text, "Fix Login Now");
// earlier names go through plainLine; empty or control-only names are dropped.
const messyEarlier = buildIndexData({
  sp: [{ id: "local", name: "Work", tabs: [{ id: "tab-m", name: "Current", panes: 1 }] }],
  ps: [{ pane: "pane-m", tab: "tab-m", terminal: "t-m", title: "Pane" }],
  terminals: [],
  earlier: { "tab:tab-m": ["", "\u0000", "Legacy"], "pane:pane-m": ["Old"] },
  userHome: "", prs: {}, order: [], recent: [], here: null, backPane: null, folderState: {},
  name: (p) => p.title, programOf: () => null, modStatus: () => null, prText,
});
const messyPane = messyEarlier.items.find((it) => it.id === "pane:pane-m");
assert.deepEqual(messyPane.fields.filter((f) => f.name === "earlier").map((f) => f.text), ["Old", "Legacy"]);
// A 200 KB "a a a ..." report on 20 panes ranks a 31-letter query in under 1 s.
const bigReport = "a ".repeat(100000);
const bigSp = [{ id: "local", name: "Work", tabs: [{ id: "tab-big", name: "Big tab", panes: 20 }] }];
const bigPs = [];
for (let i = 0; i < 20; i++) bigPs.push({ pane: `p${i}`, tab: "tab-big", terminal: `t${i}`, title: `Pane ${i}` });
const bigTerminals = [];
for (let i = 0; i < 20; i++) bigTerminals.push({ address: `t${i}`, report: { msg: bigReport } });
const bigInput = {
  sp: bigSp, ps: bigPs, terminals: bigTerminals, userHome: "", prs: {}, order: [], recent: [],
  here: null, backPane: null, folderState: {},
  name: (p) => p.title, programOf: () => null, modStatus: () => null, prText,
};
const t0 = performance.now();
const bigIndex = buildIndexData(bigInput);
const bigHits = rank(bigIndex.items, "a".repeat(31));
const elapsed = performance.now() - t0;
assert.ok(elapsed < 1000, `a 200 KB report on 20 panes ranks in under 1 s (took ${elapsed} ms)`);
assert.ok(bigHits.length > 0);
// A program sets its own title, so a session name is one bounded, plain line and a long tab name is cut for search.
const hostile = buildIndexData({
  ...bigInput,
  sp: [{ id: "local", name: "Work", tabs: [
    { id: "tab-h", name: "Tab", panes: 1 }, { id: "tab-l", name: "b ".repeat(100000), named: true, panes: 1 }] }],
  ps: [{ pane: "h", tab: "tab-h", terminal: "h", title: `\u001b[31mred\u001b[0m\n${"a ".repeat(100000)}` },
    { pane: "l", tab: "tab-l", terminal: "l", title: "Long" }],
  terminals: [],
});
const hostilePane = hostile.items.find((it) => it.id === "pane:h");
assert.ok(hostilePane.label.startsWith("red a a") && hostilePane.label.length <= 300);
for (const it of hostile.items) for (const f of it.fields) assert.ok(f.text.length <= 512, `${it.id} ${f.name} is bounded`);
console.log("index.test.mjs: ok");
