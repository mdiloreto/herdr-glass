import assert from "node:assert/strict";
import { cleanNames, collectNames, settleNames, updateNames } from "../names.js";

// A new key starts with no old names and stores its machine.
let state = {};
state = updateNames(state, [{ key: "tab:1", name: "Fix login", machine: "" }], [""]);
assert.deepEqual(state, { "tab:1": { now: "Fix login", old: [], machine: "" } });
assert.equal(updateNames(state, [{ key: "tab:1", name: "Fix login", machine: "" }], [""]), state);

// A rename moves the previous now to the front of old.
const renamed = updateNames(state, [{ key: "tab:1", name: "Fix auth", machine: "" }], [""]);
assert.notEqual(renamed, state);
assert.deepEqual(renamed["tab:1"], { now: "Fix auth", old: ["Fix login"], machine: "" });

// No duplicates (folded, ignoring case and separators) and never the current name.
let cycling = updateNames({}, [{ key: "tab:2", name: "Auto-Name", machine: "" }], [""]);
cycling = updateNames(cycling, [{ key: "tab:2", name: "Other", machine: "" }], [""]);
cycling = updateNames(cycling, [{ key: "tab:2", name: "auto name", machine: "" }], [""]);
assert.deepEqual(cycling["tab:2"], { now: "auto name", old: ["Other"], machine: "" });
let dupOld = updateNames({}, [{ key: "tab:3", name: "One", machine: "" }], [""]);
dupOld = updateNames(dupOld, [{ key: "tab:3", name: "Two", machine: "" }], [""]);
const repeat = updateNames(dupOld, [{ key: "tab:3", name: "Two", machine: "" }], [""]);
assert.equal(repeat, dupOld);
assert.deepEqual(dupOld["tab:3"], { now: "Two", old: ["One"], machine: "" });

// At most five old names per key.
let chain = updateNames({}, [{ key: "tab:4", name: "n0", machine: "" }], [""]);
for (let i = 1; i <= 7; i++) chain = updateNames(chain, [{ key: "tab:4", name: `n${i}`, machine: "" }], [""]);
assert.deepEqual(chain["tab:4"], { now: "n7", old: ["n6", "n5", "n4", "n3", "n2"], machine: "" });

// Absent keys drop only when their machine is live; disconnected machines keep history.
let fleet = updateNames({}, [
  { key: "tab:local", name: "Local", machine: "" },
  { key: "tab:box", name: "Box", machine: "box" },
  { key: "tab:offline", name: "Offline", machine: "offline" },
], ["", "box"]);
fleet = updateNames(fleet, [{ key: "tab:box", name: "Box", machine: "box" }], ["", "box"]);
assert.equal("tab:local" in fleet, false);
assert.equal("tab:box" in fleet, true);
assert.deepEqual(fleet["tab:offline"], { now: "Offline", old: [], machine: "offline" });
assert.equal(updateNames(fleet, [], ["", "box", "offline"]), fleet);

// cleanNames drops malformed state and keeps the same object when nothing needs repair.
const validState = { "tab:1": { now: "A", old: [], machine: "" } };
assert.equal(cleanNames(validState), validState);
const malformed = {
  good: { now: "A", old: [], machine: "" },
  nullEntry: null,
  stringEntry: "x",
  noOld: { now: "B", machine: "" },
  badOld: { now: "C", old: [1], machine: "" },
  longOld: { now: "E", old: Array(6).fill("x"), machine: "" },
  noNow: { old: [], machine: "" },
  noMachine: { now: "D", old: [] },
};
const cleaned = cleanNames(malformed);
assert.notEqual(cleaned, malformed);
assert.deepEqual(Object.keys(cleaned), ["good"]);
assert.deepEqual(cleaned, { good: malformed.good });
assert.deepEqual(cleanNames(null), {});
assert.deepEqual(cleanNames([]), {});
assert.deepEqual(cleanNames("x"), {});
assert.deepEqual(updateNames(null, [], []), {});
assert.deepEqual(updateNames([], [], []), {});
assert.deepEqual(updateNames("x", [], []), {});

// updateNames uses cleanNames, so a repaired state differs from the stored one.
const repaired = updateNames(malformed, [{ key: "good", name: "A", machine: "" }], []);
assert.notEqual(repaired, malformed);
assert.deepEqual(repaired, { "good": { now: "A", old: [], machine: "" } });

// Names are stored through plainLine.
let plainState = updateNames({}, [{ key: "tab:1", name: "Fix\u0000Login", machine: "" }], []);
assert.deepEqual(plainState, { "tab:1": { now: "Fix Login", old: [], machine: "" } });

// name: null means "it exists, its name is unknown".
let nullState = updateNames({}, [{ key: "pane:1", name: null, machine: "" }], []);
assert.deepEqual(nullState, {});
let knownState = updateNames({}, [{ key: "pane:1", name: "Old agent", machine: "" }], []);
const keptState = updateNames(knownState, [{ key: "pane:1", name: null, machine: "" }], []);
assert.equal(keptState, knownState);
const renamedNull = updateNames(keptState, [{ key: "pane:1", name: "New agent", machine: "" }], []);
assert.deepEqual(renamedNull["pane:1"], { now: "New agent", old: ["Old agent"], machine: "" });

// At most 500 keys: present ones first, then absent ones in their existing order.
const capState = {};
for (let i = 0; i < 550; i++) capState[`tab:${i}`] = { now: `n${i}`, old: [], machine: "offline" };
const capped = updateNames(capState, [{ key: "tab:new", name: "New", machine: "live" }], ["live"]);
const capKeys = Object.keys(capped);
assert.equal(capKeys.length, 500);
assert.equal(capKeys[0], "tab:new");
assert.equal(capKeys[1], "tab:0");
assert.ok(!("tab:550" in capped));

// collectNames: named tabs, every pane, agent telling names, machine from the tab.
const collectSp = [
  { id: "local", name: "Work", tabs: [
    { id: "tab-a", name: "Named tab", named: true },
    { id: "tab-b", name: "Other tab", named: false },
  ] },
  { id: "box/work", name: "Box", machine: "box", tabs: [{ id: "tab-box", name: "Box tab", named: true }] },
];
const collectPs = [
  { pane: "agent", tab: "tab-a", terminal: "t-agent", program: { key: "claude", agent: true, name: "Claude" } },
  { pane: "exited", tab: "tab-b", terminal: "t-exited" },
  { pane: "shell", tab: "tab-b", terminal: "t-shell", program: { key: "bash", name: "Bash" } },
  { pane: "box-pane", tab: "tab-box", terminal: "box/t1", program: { key: "claude", agent: true, name: "Claude" } },
];
const collectLabel = (p) => {
  if (p.pane === "agent") return "Fix login";
  if (p.pane === "box-pane") return "Box task";
  return "unused";
};
const collected = collectNames({ sp: collectSp, ps: collectPs, programOf: (p) => p.program ?? null, label: collectLabel });
assert.deepEqual(collected, [
  { key: "tab:tab-a", name: "Named tab", machine: "" },
  { key: "tab:tab-box", name: "Box tab", machine: "box" },
  { key: "pane:agent", name: "Fix login", machine: "" },
  { key: "pane:exited", name: null, machine: "" },
  { key: "pane:shell", name: null, machine: "" },
  { key: "pane:box-pane", name: "Box task", machine: "box" },
]);

// settleNames: an unstable name never passes; a stable one passes on the 6th call.
const seen = new Map();
const stable = [{ key: "pane:1", name: "Agent", machine: "" }];
for (let i = 0; i < 5; i++) {
  const out = settleNames(seen, stable, 6);
  assert.equal(out[0].name, null);
}
const stableOut = settleNames(seen, stable, 6);
assert.equal(stableOut[0].name, "Agent");
const seenUnstable = new Map();
for (let i = 0; i < 8; i++) {
  const out = settleNames(seenUnstable, [{ key: "pane:u", name: `N${i}`, machine: "" }], 6);
  assert.equal(out[0].name, null);
}
// A name that changes by itself must not push the previous real name out.
const seenChange = new Map();
const changeA = [{ key: "pane:c", name: "A", machine: "" }];
for (let i = 0; i < 5; i++) settleNames(seenChange, changeA, 6);
assert.equal(settleNames(seenChange, changeA, 6)[0].name, "A");
const changedOut = settleNames(seenChange, [{ key: "pane:c", name: "B", machine: "" }], 6);
assert.equal(changedOut[0].name, null);
// seen drops keys not in current.
const seenDrop = new Map();
settleNames(seenDrop, [{ key: "a", name: "A", machine: "" }], 6);
settleNames(seenDrop, [{ key: "b", name: "B", machine: "" }], 6);
assert.equal(seenDrop.has("a"), false);
assert.equal(seenDrop.has("b"), true);

console.log("names.test.mjs: ok");
