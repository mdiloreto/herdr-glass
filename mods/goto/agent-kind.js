// Pure, herdr-free so node tests can load it; name.js imports "herdr" and cannot be loaded there.
export const isAgyProgram = (program) => {
  const key = program?.key?.toLowerCase();
  const name = program?.name?.toLowerCase();
  return key === "antigravity" || key === "agy" || name === "antigravity" || name === "agy";
};
