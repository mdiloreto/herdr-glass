import assert from "node:assert/strict";
import { branchContext } from "../github/context.js";

const space = {
  id: "work", active: true, folder: "/repo", branch: "main",
  tabs: [{ id: "tab", active: true }],
};
const shell = { terminal: "t1", tab: "tab", cwd: "/repo", branch: "main" };
const claude = {
  terminal: "t2", tab: "tab", focused: true, cwd: "/repo", branch: "main",
  program: { key: "claude", agent: true },
};
const label = { address: "t2", labels: { "claude.cwd": " /worktrees/feature " } };

assert.deepEqual(branchContext([space], [shell, claude], [label]), {
  ...space, folder: "/worktrees/feature", branch: null,
});
assert.equal(branchContext([space], [shell, { ...claude, cwd: null }], [label]).folder, "/worktrees/feature");
assert.deepEqual(branchContext([space], [{ ...claude, cwd: "/another", branch: null, program: { shell: true } }], [label]), {
  ...space, folder: "/another", branch: null,
});
assert.equal(branchContext([space], [shell, { ...claude, terminal: null, mod: "files" }], [label]).folder, "/repo");
assert.deepEqual(branchContext([space], [{ ...claude, app: "agy", program: { key: "antigravity", agent: true } }], [
  { address: "t2", labels: { "agy.cwd": "/worktrees/agy" } },
]), { ...space, folder: "/worktrees/agy", branch: null });

const remote = { ...space, id: "box/work", machine: "box" };
assert.equal(branchContext([remote], [claude], [label]).folder, "/repo");
assert.equal(branchContext([remote], [claude], [
  label, { address: "box/t2", labels: { "claude.cwd": "/remote/feature" } },
]).folder, "/remote/feature");
