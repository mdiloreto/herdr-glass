import assert from "node:assert/strict";
import { updateNames } from "../names.js";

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

console.log("names.test.mjs: ok");
