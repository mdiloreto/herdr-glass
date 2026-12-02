import assert from "node:assert/strict";
import { buildIndexData } from "../index-core.js";
import { prText } from "../prs.js";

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
const index = buildIndexData({
  sp, ps, terminals, userHome: "/home/test",
  prs: {
    "/repo/unit::unit-branch": { number: 41, title: "Unit integration", state: "OPEN" },
    "/repo/driver::driver-branch": { number: 42, title: "Driver deployment", state: "OPEN" },
  },
  order: [], recent: [], here: null, backPane: null, folderState: {},
  name: (p) => p.title, programOf: (p) => p.program, modStatus: () => null, prText,
});
const pane = index.items.find((it) => it.id === "pane:pane-unit");
const tab = index.items.find((it) => it.id === "tab:tab-a");

assert.equal(pane.fields.find((f) => f.name === "role").text, "driver");
assert.equal(pane.status, "blocked");
assert.ok(pane.fields.some((f) => f.name === "lane" && f.text === "Release"));
assert.ok(pane.fields.some((f) => f.name === "note" && f.text === "run integration tests"));
assert.ok(pane.meta.includes("↳ driver") && pane.meta.includes("Release") && pane.meta.includes("run integration tests"));
assert.ok(tab.fields.some((f) => f.name === "branch" && f.text === "unit-branch"));
assert.ok(tab.fields.some((f) => f.name === "cwd" && f.text === "/repo/unit"));
assert.ok(tab.fields.some((f) => f.name === "pr" && f.text.includes("#41 Unit integration")));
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
console.log("index.test.mjs: ok");
