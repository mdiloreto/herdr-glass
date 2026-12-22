import { laneMetadata, laneBadge } from "./lane.js";
import { localTerminalsByAddress, panePrContext } from "./prs.js";
import { plainLine } from "./score.js";
import { sessionLabel } from "./agent-kind.js";

const MAX_FIELD_TEXT = 512;
const field = (name, text) => {
  const value = text ?? "";
  if (typeof value !== "string" || value.length <= MAX_FIELD_TEXT) return { name, text: value };
  return { name, text: value.slice(0, MAX_FIELD_TEXT) };
};
const stripMachinePrefix = (value, machine) =>
  typeof value === "string" && machine && (value.startsWith(`${machine}/`) || value.startsWith(`${machine}:`))
    ? value.slice(machine.length + 1) : value;
const firstMatch = (a, b) => (!a ? b : !b ? a : a.index < b.index ? a : b);

function buildTerminalLookup(terminals) {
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
    const rec = { index, entry };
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
    return hit?.entry;
  };
}

export function buildIndexData({ sp, ps, terminals, userHome, prs, order, recent, here, backPane, folderState, name, programOf, modStatus, prText, earlier }) {
  const lanes = laneMetadata(terminals);
  const terminalOf = buildTerminalLookup(terminals);
  const localTerminals = localTerminalsByAddress(terminals ?? []);
  const short = (cwd) => (cwd && userHome && (cwd === userHome || cwd.startsWith(`${userHome}/`)) ? `~${cwd.slice(userHome.length)}` : cwd ?? "");
  const prField = (pr) => ({ ...field("pr", prText(pr)), pr });
  const prIdentity = (pr) => pr.url || `${pr.number}\0${pr.title}`;
  const earlierOf = (key) => {
    const list = earlier && typeof earlier === "object" ? earlier[key] : null;
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const n of list) {
      if (typeof n !== "string") continue;
      const clean = plainLine(n);
      if (clean) out.push(clean);
    }
    return out;
  };
  const reportOf = (term) => {
    if (typeof term?.report?.msg === "string") return term.report.msg;
    if (term?.status && typeof term.status === "object" && typeof term.status.msg === "string") return term.status.msg;
    return "";
  };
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
      const tabEarlier = earlierOf(`tab:${c.id}`);
      const tabPrs = new Map();
      const addTabField = (fieldName, text) => {
        if (!text) return;
        const key = `${fieldName}\0${text}`;
        if (tabFieldKeys.has(key)) return;
        tabFieldKeys.add(key);
        tabFields.push(field(fieldName, text));
      };
      for (const p of inTab) {
        const session = plainLine(name(p)), program = programOf(p);
        const takesTabName = Boolean(c.named && !p.mod);
        const label = takesTabName ? c.name : session;
        const machine = s.machine ?? p.machine ?? "";
        const term = terminalOf(p.terminal, machine);
        const lane = lanes.get(p.terminal, machine);
        const checkout = panePrContext(p, s, localTerminals);
        const cwd = short(checkout?.cwd ?? p.cwd);
        const pr = checkout && prs[checkout.key];
        const branch = checkout ? checkout.branch || pr?.branch || "" : p.branch ?? s.branch ?? "";
        const rawAddress = (typeof term?.address === "string" && term.address) || p.terminal || "";
        const inferredAddressMachine = rawAddress.match(/^([^/:]+)[/:]/)?.[1] ?? "";
        const addressMachine = term?.machine ?? term?.machine_id ?? (inferredAddressMachine || machine);
        const address = stripMachinePrefix(rawAddress, addressMachine);
        const rawTitle = plainLine(term?.title);
        const title = rawTitle && rawTitle !== label && rawTitle !== session && rawTitle !== address
          && rawTitle !== rawAddress ? rawTitle : "";
        // The header can say something else than the agent's own session name; both are found.
        const own = plainLine(sessionLabel(program, term?.labels));
        const ownName = own && !label?.includes(own) && !session.includes(own) && own !== title ? own : "";
        const report = plainLine(reportOf(term));
        const paneEarlier = earlierOf(`pane:${p.pane}`);
        const seenEarlier = new Set();
        const earlierNames = [];
        for (const n of paneEarlier) if (!seenEarlier.has(n)) { seenEarlier.add(n); earlierNames.push(n); }
        for (const n of tabEarlier) if (!seenEarlier.has(n)) { seenEarlier.add(n); earlierNames.push(n); }
        labels.push(session);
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
        addTabField("address", address);
        addTabField("title", title);
        addTabField("title", ownName);
        addTabField("report", report);
        for (const oldName of paneEarlier) addTabField("earlier", oldName);
        if (pr) {
          tabPrs.set(prIdentity(pr), pr);
          spacePrs.set(prIdentity(pr), pr);
        }
        tabMeta.push(laneBadge(lane.role), lane.lane, lane.state, lane.note,
          laneBadge(lane.parent?.role), lane.parent?.lane, lane.parent?.state, lane.parent?.note);
        const paneFields = [field("label", label)];
        if (session !== label) paneFields.push(field("session", session));
        if (c.name !== label) paneFields.push(field("tab", c.name));
        paneFields.push(field("space", s.name), field("folder", folder),
          field("address", address), field("report", report));
        if (title) paneFields.push(field("title", title));
        if (ownName) paneFields.push(field("title", ownName));
        for (const oldName of earlierNames) paneFields.push(field("earlier", oldName));
        paneFields.push(field("role", lane.role), field("lane", lane.lane), field("lane", lane.state), field("note", lane.note),
          field("role", lane.parent?.role), field("lane", lane.parent?.lane), field("lane", lane.parent?.state),
          field("note", lane.parent?.note),
          field("branch", branch), field("cwd", cwd), field("program", program?.name), field("machine", s.machine), prField(pr));
        const paneMeta = takesTabName
          ? [session !== label ? session : "", program?.name, s.name, folder]
          : [program?.name, c.name !== label ? c.name : "", s.name, folder];
        panesOut.push({
          ...common, id: `pane:${p.pane}`, kind: "pane", pane: p.pane, terminal: p.terminal, tab: c.id, tabName: c.name,
          label, session, program, programName: program?.name ?? "", branch, cwd, prs: pr ? [pr] : [],
          status: p.mod ? modStatus(p) : ((term?.status ?? p.status) === "error" ? "blocked" : p.status),
          here: s.active && c.active && p.focused,
          jump: (() => { const i = p.terminal ? order.indexOf(p.terminal) : -1; return i >= 0 && i < 9 ? i + 1 : 0; })(),
          fields: paneFields,
          meta: [...paneMeta, laneBadge(lane.role), lane.lane, lane.state,
            lane.note, laneBadge(lane.parent?.role), lane.parent?.lane, lane.parent?.state, lane.parent?.note,
            branch, s.machine].filter(Boolean),
        });
      }
      for (const oldName of tabEarlier) addTabField("earlier", oldName);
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
