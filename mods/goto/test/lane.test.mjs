import assert from "node:assert/strict";
import { laneBadge, laneMetadata } from "../lane.js";

const terminals = [
  { address: "coord", machine: "host-a", title: "Coordinator · release", labels: { lane_name: "Release", lane_state: "working" } },
  { address: "driver", machine: "host-a", labels: { lane_mode: "driver", lane_name: "Build", lane_note: "compile" } },
  { address: "unit", machine: "host-a", labels: { lane_of: "host-a/coord", lane_note: "tests" } },
  { address: "foreign", machine: "host-b", labels: { lane_of: "coord", lane_name: "Foreign" } },
  { address: "qualified-foreign", machine: "host-b", labels: { lane_of: "host-a/coord", lane_note: "explicit remote parent" } },
  { address: "legacy-child", machine: "host-a", parent: { machine: "host-a", address: "coord" }, labels: { lane_state: "idle" } },
  { address: "title-coordinator", machine: "host-c", title: "Coordinator / research", labels: {} },
  { address: "mode-coordinator", machine: "host-d", labels: { lane_mode: "coordinator" } },
];
const lanes = laneMetadata(terminals);

assert.equal(lanes.get("coord", "host-a").role, "coordinator");
assert.deepEqual(lanes.get("driver", "host-a"), { role: "driver", lane: "Build", state: "", note: "compile", parent: null });
assert.deepEqual(lanes.get("unit", "host-a"), {
  role: "driver", lane: "Release", state: "", note: "tests",
  parent: { role: "coordinator", lane: "Release", state: "working", note: "" },
});
assert.equal(lanes.get("foreign", "host-b").role, "driver");
assert.equal(lanes.get("qualified-foreign", "host-b").role, "driver");
assert.equal(lanes.get("legacy-child", "host-a").role, "driver");
assert.equal(lanes.get("foreign", "host-a").role, "");
assert.equal(lanes.get("title-coordinator", "host-c").role, "coordinator");
assert.equal(lanes.get("mode-coordinator", "host-d").role, "coordinator");
assert.deepEqual(["coordinator", "driver", "unit"].map(laneBadge), ["◈ coord", "↳ driver", "· unit"]);
assert.deepEqual(laneMetadata([]).get(undefined, ""), { role: "", lane: "", state: "", note: "", parent: null });

const realShape = laneMetadata([
  { address: "local/t3n", labels: { lane_name: "local" } },
  { address: "mac/t3n", labels: { lane_name: "mac" } },
  { address: "linux/t3n", labels: {} },
  { address: "linux/t5", labels: { lane_of: "t3n", lane_name: "auth" } },
  { address: "linux/t6", labels: { lane_mode: "unit", lane_of: "t3n" } },
]);
assert.equal(realShape.get("linux/t3n", "linux").role, "coordinator");
assert.equal(realShape.get("linux/t5", "linux").parent.role, "coordinator");
assert.equal(realShape.get("linux/t5", "linux").lane, "auth");
assert.equal(realShape.get("linux/t6", "linux").role, "unit");
assert.equal(realShape.get("mac/t3n", "mac").lane, "mac");
assert.equal(realShape.get("linux/t5", "linux").parent.lane, "");
console.log("lane.test.mjs: ok");
