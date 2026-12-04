function terminalKey(address, machine) {
  const qualified = /^([^/:]+)[/:](.+)$/.exec(address ?? "");
  return qualified ? `${qualified[1]}/${qualified[2]}` : `${machine ?? ""}/${address}`;
}

function cwdLabel(pane, terminal) {
  const program = pane.program ?? terminal?.program;
  if (program?.shell || program?.agent === false) return "";
  const identities = [pane.app, program?.key, program?.name].map((name) => name?.toLowerCase());
  const key = identities.some((name) => ["claude", "claude-code", "claude code"].includes(name)) ? "claude.cwd"
    : identities.some((name) => name === "agy" || name === "antigravity") ? "agy.cwd" : null;
  const cwd = key && terminal?.labels?.[key]?.trim();
  return cwd && /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(cwd) ? cwd : "";
}

export function branchContext(spaces, panes, terminals) {
  const space = spaces.find((s) => s.active);
  if (!space) return null;
  const tab = space.tabs?.find((t) => t.active)?.id;
  const machine = space.machine ?? space.machine_id;
  const candidates = panes.filter((p) => p.terminal && p.tab === tab);
  const ordered = [...candidates.filter((p) => p.focused), ...candidates.filter((p) => !p.focused)];
  for (const pane of ordered) {
    const key = terminalKey(pane.terminal, pane.machine ?? pane.machine_id ?? machine);
    const terminal = terminals.find((t) => terminalKey(t.address, t.machine ?? t.machine_id) === key);
    // An agent can change worktrees without changing the process cwd. Git reads
    // the branch in the effective folder; the pane branch only describes pane.cwd.
    const folder = cwdLabel(pane, terminal) || pane.cwd || terminal?.foreground?.cwd || terminal?.cwd;
    if (folder) return { ...space, folder, branch: folder === pane.cwd ? pane.branch ?? null : null };
  }
  return { ...space, branch: null };
}
