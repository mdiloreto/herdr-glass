import assert from "node:assert/strict";
import test from "node:test";
import { isAgyProgram } from "../agent-kind.js";

test("isAgyProgram matches antigravity by key, agy key, or name", () => {
  assert.equal(isAgyProgram({ key: "antigravity" }), true);
  assert.equal(isAgyProgram({ key: "agy" }), true);
  assert.equal(isAgyProgram({ name: "Antigravity" }), true);
  assert.equal(isAgyProgram({ name: "agy" }), true);
});

test("isAgyProgram rejects other agents", () => {
  assert.equal(isAgyProgram({ key: "codex" }), false);
  assert.equal(isAgyProgram(undefined), false);
});
