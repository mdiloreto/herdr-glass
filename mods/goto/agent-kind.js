// Pure, herdr-free so node tests can load it; name.js imports "herdr" and cannot be loaded there.
export const isAgyProgram = (program) => {
  const key = program?.key?.toLowerCase();
  const name = program?.name?.toLowerCase();
  return key === "antigravity" || key === "agy" || name === "antigravity" || name === "agy";
};

// The name an agent's statusline or hook puts on its terminal.
export function sessionLabel(program, labels) {
  if (!program?.agent || !labels) return null;
  const keys = [
    "agent.title",
    "session.title",
    ...(isAgyProgram(program) ? ["agy.title"] : []),
    "claude.title",
  ];
  for (const k of keys) {
    const val = labels[k]?.trim();
    if (val) return val;
  }
  return null;
}
