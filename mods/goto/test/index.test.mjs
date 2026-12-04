import assert from "node:assert/strict";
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

console.log("index.test.mjs: ok");
