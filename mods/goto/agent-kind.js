import { plainLine, stripCodexSuffix } from "./score.js";

// Pure, herdr-free so node tests can load it; name.js imports "herdr" and cannot be loaded there.
export const isAgyProgram = (program) => {
  const key = program?.key?.toLowerCase();
  const name = program?.name?.toLowerCase();
  return key === "antigravity" || key === "agy" || name === "antigravity" || name === "agy";
};

export const clean = (s) => plainLine(s).replace(/^[^\p{L}\p{N}]+/u, "").trim();
export const cleanTitle = (s, program) => {
  const title = clean(s);
  return program?.key === "codex" ? stripCodexSuffix(title) : title;
};

// The name an agent's statusline or hook puts on its terminal.
export function sessionLabel(program, labels) {
  if (!program?.agent || !labels) return "";
  const keys = [
    "agent.title",
    "session.title",
    ...(isAgyProgram(program) ? ["agy.title"] : []),
    "claude.title",
    ...(program.key === "pi" ? ["pi.session"] : []),
  ];
  for (const k of keys) {
    const name = cleanTitle(labels[k], program);
    if (name) return name;
  }
  return "";
}
