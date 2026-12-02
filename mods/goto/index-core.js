import { laneMetadata, laneBadge } from "./lane.js";

const field = (name, text) => ({ name, text: text ?? "" });

export function buildIndexData({ sp, ps, terminals, userHome, prs, order, recent, here, backPane, folderState, name, programOf, modStatus, prText }) {
  const lanes = laneMetadata(terminals);
  const terminalStatus = (address, machine) => {
    if (typeof address !== "string" || !address) return undefined;
    const inferredPaneMachine = address.match(/^([^/:]+)[/:]/)?.[1] ?? "";
    const effectiveMachine = machine || inferredPaneMachine;
    const paneAddress = effectiveMachine && (address.startsWith(`${effectiveMachine}/`) || address.startsWith(`${effectiveMachine}:`))
      ? address.slice(effectiveMachine.length + 1) : address;
    const term = terminals.find((entry) => {
      if (typeof entry.address !== "string") return false;
      const inferredMachine = entry.address.match(/^([^/:]+)[/:]/)?.[1] ?? "";
      const entryMachine = entry.machine ?? entry.machine_id ?? inferredMachine;
      const entryAddress = entry.address.startsWith(`${entryMachine}/`) || entry.address.startsWith(`${entryMachine}:`)
        ? entry.address.slice(entryMachine.length + 1) : entry.address;
      return (!effectiveMachine || entryMachine === effectiveMachine) && (entry.address === address || entryAddress === paneAddress);
    });
    return term?.status;
  };
  const short = (cwd) => (cwd && userHome && (cwd === userHome || cwd.startsWith(`${userHome}/`)) ? `~${cwd.slice(userHome.length)}` : cwd ?? "");
  const prOf = (cwd, branch) => prText(prs[`${cwd}::${branch}`]);
  const prNum = (cwd, branch) => { const n = prs[`${cwd}::${branch}`]?.number; return n ? `#${n}` : ""; };
  const folderOf = (s) => {
    const mine = folderState?.[s.machine ?? ""];
    const id = mine?.of?.[s.machine ? s.id.slice(s.machine.length + 1) : s.id];
    return mine?.list?.find((f) => f.id === id)?.name ?? "";
  };
  const panesOut = [], tabsOut = [], spacesOut = [];
  for (const s of sp) {
    const folder = folderOf(s);
    const common = { space: s.id, spaceName: s.name, folder, machine: s.machine ?? "" };
    for (const c of s.tabs) {
      const inTab = ps.filter((p) => p.tab === c.id && p.mod !== "t3-home");
      const labels = [], tabFields = [], tabMeta = [], prTexts = [];
      for (const p of inTab) {
        const label = name(p), program = programOf(p), branch = p.branch ?? s.branch ?? "";
        const lane = lanes.get(p.terminal, s.machine ?? p.machine ?? "");
        const cwd = short(p.cwd);
        const pr = prOf(p.cwd, branch);
        labels.push(label);
        tabFields.push(field("role", lane.role), field("lane", lane.lane), field("lane", lane.state),
          field("note", lane.note), field("role", lane.parent?.role), field("lane", lane.parent?.lane),
          field("lane", lane.parent?.state), field("note", lane.parent?.note), field("branch", branch), field("cwd", cwd));
        if (pr) { prTexts.push(pr); tabFields.push(field("pr", pr)); }
        tabMeta.push(laneBadge(lane.role), lane.lane, lane.state, lane.note,
          laneBadge(lane.parent?.role), lane.parent?.lane, lane.parent?.state, lane.parent?.note);
        panesOut.push({
          ...common, id: `pane:${p.pane}`, kind: "pane", pane: p.pane, terminal: p.terminal, tab: c.id, tabName: c.name,
          label, program, programName: program?.name ?? "", branch, cwd,
          status: p.mod ? modStatus(p) : ((terminalStatus(p.terminal, s.machine ?? p.machine ?? "") ?? p.status) === "error" ? "blocked" : p.status),
          here: s.active && c.active && p.focused,
          jump: (() => { const i = p.terminal ? order.indexOf(p.terminal) : -1; return i >= 0 && i < 9 ? i + 1 : 0; })(),
          fields: [field("label", label), field("tab", c.name), field("space", s.name), field("folder", folder),
            field("role", lane.role), field("lane", lane.lane), field("lane", lane.state), field("note", lane.note),
            field("role", lane.parent?.role), field("lane", lane.parent?.lane), field("lane", lane.parent?.state),
            field("note", lane.parent?.note),
            field("branch", branch), field("cwd", cwd), field("program", program?.name), field("machine", s.machine), field("pr", pr)],
          meta: [program?.name, c.name !== label ? c.name : "", s.name, folder, laneBadge(lane.role), lane.lane, lane.state,
            lane.note, laneBadge(lane.parent?.role), lane.parent?.lane, lane.parent?.state, lane.parent?.note,
            branch, prNum(p.cwd, branch), s.machine].filter(Boolean),
        });
      }
      const label = c.named ? c.name : labels[0] ?? c.name;
      tabsOut.push({
        ...common, id: `tab:${c.id}`, kind: "tab", tab: c.id, tabName: c.name, label, status: c.status, branch: s.branch ?? "",
        fields: [field("label", label), field("space", s.name), field("folder", folder), field("branch", s.branch), field("machine", s.machine),
          ...tabFields, ...labels.map((l) => field("member", l))],
        meta: [s.name, folder, ...tabMeta, s.branch, `${c.panes} pane${c.panes === 1 ? "" : "s"}`, s.machine].filter(Boolean),
      });
    }
    const tabIds = new Set(s.tabs.map((c) => c.id));
    const cwd = ps.find((p) => tabIds.has(p.tab) && p.cwd)?.cwd || s.folder;
    spacesOut.push({
      ...common, id: `space:${s.id}`, kind: "space", label: s.name, status: s.status, branch: s.branch ?? "",
      fields: [field("label", s.name), field("folder", folder), field("branch", s.branch), field("cwd", short(cwd)), field("machine", s.machine),
        field("pr", prOf(cwd, s.branch))],
      meta: [folder, s.branch, short(cwd), `${s.tabs.length} tab${s.tabs.length === 1 ? "" : "s"}`, s.machine].filter(Boolean),
    });
  }
  const back = backPane && backPane !== here?.pane && panesOut.some((p) => p.pane === backPane) ? `pane:${backPane}` : null;
  return { items: [...panesOut, ...tabsOut, ...spacesOut], recent, order, back };
}
