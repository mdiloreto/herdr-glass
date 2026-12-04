import { laneMetadata, laneBadge } from "./lane.js";
import { localTerminalsByAddress, panePrContext } from "./prs.js";

const field = (name, text) => ({ name, text: text ?? "" });
const stripMachinePrefix = (value, machine) =>
  value.startsWith(`${machine}/`) || value.startsWith(`${machine}:`) ? value.slice(machine.length + 1) : value;
const firstMatch = (a, b) => (!a ? b : !b ? a : a.index < b.index ? a : b);

function buildTerminalStatusLookup(terminals) {
  const byMachineRaw = new Map();
  const byMachineUnqual = new Map();
  const byAnyRaw = new Map();
  const byAnyUnqual = new Map();
  const setFirst = (map, key, rec) => { if (!map.has(key)) map.set(key, rec); };
  const all = terminals ?? [];
  for (let index = 0; index < all.length; index++) {
    const entry = all[index];
    if (typeof entry.address !== "string") continue;
    const inferredMachine = entry.address.match(/^([^/:]+)[/:]/)?.[1] ?? "";
    const entryMachine = entry.machine ?? entry.machine_id ?? inferredMachine;
    const entryAddress = stripMachinePrefix(entry.address, entryMachine);
    const rec = { index, status: entry.status };
    setFirst(byMachineRaw, `${entryMachine}\0${entry.address}`, rec);
    setFirst(byMachineUnqual, `${entryMachine}\0${entryAddress}`, rec);
    setFirst(byAnyRaw, entry.address, rec);
    setFirst(byAnyUnqual, entryAddress, rec);
  }
  return (address, machine) => {
    if (typeof address !== "string" || !address) return undefined;
    const inferredPaneMachine = address.match(/^([^/:]+)[/:]/)?.[1] ?? "";
    const effectiveMachine = machine || inferredPaneMachine;
    const paneAddress = effectiveMachine ? stripMachinePrefix(address, effectiveMachine) : address;
    const hit = effectiveMachine
      ? firstMatch(byMachineRaw.get(`${effectiveMachine}\0${address}`), byMachineUnqual.get(`${effectiveMachine}\0${paneAddress}`))
      : firstMatch(byAnyRaw.get(address), byAnyUnqual.get(paneAddress));
    return hit?.status;
  };
}

export function buildIndexData({ sp, ps, terminals, userHome, prs, order, recent, here, backPane, folderState, name, programOf, modStatus, prText }) {
  const lanes = laneMetadata(terminals);
  const terminalStatus = buildTerminalStatusLookup(terminals);
  const localTerminals = localTerminalsByAddress(terminals ?? []);
  const short = (cwd) => (cwd && userHome && (cwd === userHome || cwd.startsWith(`${userHome}/`)) ? `~${cwd.slice(userHome.length)}` : cwd ?? "");
  const prField = (pr) => ({ ...field("pr", prText(pr)), pr });
  const prIdentity = (pr) => pr.url || `${pr.number}\0${pr.title}`;
  const folderOf = (s) => {
    const mine = folderState?.[s.machine ?? ""];
    const id = mine?.of?.[s.machine ? s.id.slice(s.machine.length + 1) : s.id];
    return mine?.list?.find((f) => f.id === id)?.name ?? "";
  };
  const byTab = new Map();
  const spaceOfTab = new Map(sp.flatMap((s) => s.tabs.map((t) => [t.id, s.id])));
  const spaceCwds = new Map();
  for (const pane of ps) {
    const space = spaceOfTab.get(pane.tab);
    if (space !== undefined && pane.cwd && !spaceCwds.has(space)) spaceCwds.set(space, pane.cwd);
    if (pane.mod === "t3-home") continue;
    if (!byTab.has(pane.tab)) byTab.set(pane.tab, []);
    byTab.get(pane.tab).push(pane);
  }
  const panesOut = [], tabsOut = [], spacesOut = [];
  for (const s of sp) {
    const folder = folderOf(s);
    const common = { space: s.id, spaceName: s.name, folder, machine: s.machine ?? "" };
    const spacePrs = new Map();
    for (const c of s.tabs) {
      const inTab = byTab.get(c.id) ?? [];
      const labels = [], tabFields = [], tabFieldKeys = new Set(), tabMeta = [];
      const tabPrs = new Map();
      const addTabField = (fieldName, text) => {
        if (!text) return;
        const key = `${fieldName}\0${text}`;
        if (tabFieldKeys.has(key)) return;
        tabFieldKeys.add(key);
        tabFields.push(field(fieldName, text));
      };
      for (const p of inTab) {
        const label = name(p), program = programOf(p);
        const lane = lanes.get(p.terminal, s.machine ?? p.machine ?? "");
        const checkout = panePrContext(p, s, localTerminals);
        const cwd = short(checkout?.cwd ?? p.cwd);
        const pr = checkout && prs[checkout.key];
        const branch = checkout ? checkout.branch || pr?.branch || "" : p.branch ?? s.branch ?? "";
        labels.push(label);
        addTabField("role", lane.role);
        addTabField("lane", lane.lane);
        addTabField("lane", lane.state);
        addTabField("note", lane.note);
        addTabField("role", lane.parent?.role);
        addTabField("lane", lane.parent?.lane);
        addTabField("lane", lane.parent?.state);
        addTabField("note", lane.parent?.note);
        addTabField("branch", branch);
        addTabField("cwd", cwd);
        if (pr) {
          tabPrs.set(prIdentity(pr), pr);
          spacePrs.set(prIdentity(pr), pr);
        }
        tabMeta.push(laneBadge(lane.role), lane.lane, lane.state, lane.note,
          laneBadge(lane.parent?.role), lane.parent?.lane, lane.parent?.state, lane.parent?.note);
        panesOut.push({
          ...common, id: `pane:${p.pane}`, kind: "pane", pane: p.pane, terminal: p.terminal, tab: c.id, tabName: c.name,
          label, program, programName: program?.name ?? "", branch, cwd, prs: pr ? [pr] : [],
          status: p.mod ? modStatus(p) : ((terminalStatus(p.terminal, s.machine ?? p.machine ?? "") ?? p.status) === "error" ? "blocked" : p.status),
          here: s.active && c.active && p.focused,
          jump: (() => { const i = p.terminal ? order.indexOf(p.terminal) : -1; return i >= 0 && i < 9 ? i + 1 : 0; })(),
          fields: [field("label", label), field("tab", c.name), field("space", s.name), field("folder", folder),
            field("role", lane.role), field("lane", lane.lane), field("lane", lane.state), field("note", lane.note),
            field("role", lane.parent?.role), field("lane", lane.parent?.lane), field("lane", lane.parent?.state),
            field("note", lane.parent?.note),
            field("branch", branch), field("cwd", cwd), field("program", program?.name), field("machine", s.machine), prField(pr)],
          meta: [program?.name, c.name !== label ? c.name : "", s.name, folder, laneBadge(lane.role), lane.lane, lane.state,
            lane.note, laneBadge(lane.parent?.role), lane.parent?.lane, lane.parent?.state, lane.parent?.note,
            branch, s.machine].filter(Boolean),
        });
      }
      const label = c.named ? c.name : labels[0] ?? c.name;
      const tabPullRequests = [...tabPrs.values()];
      tabsOut.push({
        ...common, id: `tab:${c.id}`, kind: "tab", tab: c.id, tabName: c.name, label, status: c.status, branch: s.branch ?? "",
        prs: tabPullRequests,
        fields: [field("label", label), field("space", s.name), field("folder", folder), field("branch", s.branch), field("machine", s.machine),
          ...tabFields, ...tabPullRequests.map(prField), ...labels.map((l) => field("member", l))],
        meta: [s.name, folder, ...tabMeta, s.branch, `${c.panes} pane${c.panes === 1 ? "" : "s"}`, s.machine].filter(Boolean),
      });
    }
    const cwd = spaceCwds.get(s.id) || s.folder;
    const spacePullRequests = [...spacePrs.values()];
    spacesOut.push({
      ...common, id: `space:${s.id}`, kind: "space", label: s.name, status: s.status, branch: s.branch ?? "",
      prs: spacePullRequests,
      fields: [field("label", s.name), field("folder", folder), field("branch", s.branch), field("cwd", short(cwd)), field("machine", s.machine),
        ...spacePullRequests.map(prField)],
      meta: [folder, s.branch, short(cwd), `${s.tabs.length} tab${s.tabs.length === 1 ? "" : "s"}`, s.machine].filter(Boolean),
    });
  }
  const back = backPane && backPane !== here?.pane && panesOut.some((p) => p.pane === backPane) ? `pane:${backPane}` : null;
  return { items: [...panesOut, ...tabsOut, ...spacesOut], recent, order, back };
}
