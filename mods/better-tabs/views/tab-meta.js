// Pure helpers for tab badges and enriched tooltips (zero herdr imports).

const LABEL_TITLE_KEYS = ["agent.title", "session.title", "agy.title", "claude.title"];
const MAX_NOTE_LENGTH = 140;

function addressParts(address, explicitMachine = null) {
  const value = String(address ?? "");
  const match = /^([^/:]+)[/:](.*)$/.exec(value);
  const machine = match?.[1] ?? (explicitMachine == null ? "" : String(explicitMachine));
  return {
    machine,
    id: match ? match[2] : value,
  };
}

function terminalIdentity(term) {
  const parts = addressParts(term?.address, term?.machine ?? term?.machine_id);
  return { machine: parts.machine, id: parts.id };
}

const identityKey = ({ machine, id }) => `${machine}\0${id}`;

export function buildTerminalIndex(terminals) {
  const byIdentity = new Map();
  const all = Array.isArray(terminals) ? terminals : [];
  for (const term of all) {
    const key = identityKey(terminalIdentity(term));
    const matches = byIdentity.get(key) ?? [];
    matches.push(term);
    byIdentity.set(key, matches);
  }
  return { all, byIdentity };
}

function terminalList(index) {
  if (Array.isArray(index?.all)) return index.all;
  if (index instanceof Map) return [...new Set(index.values())];
  return [];
}

function terminalFor(ref, index, contextMachine = null) {
  const address = typeof ref === "object" && ref !== null
    ? ref.address ?? ref.terminal ?? ref.id
    : ref;
  if (!address) return null;
  const explicitMachine = typeof ref === "object" && ref !== null
    ? ref.machine ?? ref.machine_id ?? contextMachine
    : contextMachine;
  const parts = addressParts(address, explicitMachine);
  const hasMachineContext = explicitMachine != null || addressParts(address).machine !== "";
  const candidates = index?.byIdentity instanceof Map
    ? hasMachineContext
      ? index.byIdentity.get(identityKey(parts)) ?? []
      : [...index.byIdentity.entries()]
          .filter(([key]) => key.endsWith(`\0${parts.id}`))
          .flatMap(([, matches]) => matches)
    : terminalList(index).filter((term) => {
        const identity = terminalIdentity(term);
        return identity.id === parts.id &&
          (hasMachineContext ? identity.machine === parts.machine : !parts.machine || identity.machine === parts.machine);
      });
  return candidates.length === 1 ? candidates[0] : null;
}

function machineFor(value) {
  return terminalIdentity(value).machine;
}

function paneMachine(pane, space) {
  const paneSpace = pane?.space && typeof pane.space === "object" ? pane.space : null;
  const explicit = pane?.machine ?? pane?.machine_id
    ?? paneSpace?.machine ?? paneSpace?.machine_id
    ?? space?.machine ?? space?.machine_id;
  return explicit == null ? null : String(explicit);
}

function labelTitle(labels) {
  if (!labels || typeof labels !== "object") return null;
  for (const key of LABEL_TITLE_KEYS) {
    const val = String(labels[key] ?? "").trim();
    if (val) return val;
  }
  return null;
}

function cleanOscTitle(rawTitle, address, program) {
  const raw = String(rawTitle ?? "").trim();
  if (!raw) return null;
  const bare = addressParts(address).id;
  if (raw === address || (bare && raw === bare)) return null;

  // Reject filesystem paths and user@host prompts before stripping leading symbols.
  const withoutDecorative = raw.replace(/^[^\p{L}\p{N}~/\\]+/u, "").trim();
  if (!withoutDecorative) return null;
  if (/^[~/]|^[A-Za-z]:\\/.test(withoutDecorative) || withoutDecorative.includes("@")) return null;

  const title = raw.replace(/^[^\p{L}\p{N}]+/u, "").trim();
  if (!title) return null;

  const lower = title.toLowerCase();
  if (
    title === address ||
    (bare && title === bare) ||
    lower === "shell" ||
    (program?.name && lower === String(program.name).trim().toLowerCase()) ||
    (program?.key && lower === String(program.key).trim().toLowerCase())
  ) {
    return null;
  }
  return title;
}

function meaningfulPaneTitle(pane, term) {
  const fromLabel = labelTitle(term?.labels);
  if (fromLabel) return fromLabel;
  const address = pane?.terminal ?? term?.address ?? null;
  const program = pane?.program ?? term?.program ?? null;
  const rawTitle = String(pane?.title ?? "").trim() || term?.title;
  return cleanOscTitle(rawTitle, address, program);
}

function displayPaneTitle(pane, term) {
  return (
    meaningfulPaneTitle(pane, term) ||
    String(pane?.program?.name ?? "").trim() ||
    String(pane?.mod ?? "").trim() ||
    "shell"
  );
}

function terminalDisplayName(term) {
  if (!term) return null;
  const fromLabel = labelTitle(term.labels);
  if (fromLabel) return fromLabel;
  const name = String(term.name ?? "").trim();
  if (name && name !== term.address && name !== terminalIdentity(term).id) return name;
  return cleanOscTitle(term.title, term.address, term.program);
}

function normalizeComparable(text) {
  return String(text ?? "")
    .trim()
    .replace(/^[◈↳·]+\s*/u, "")
    .trim()
    .toLowerCase();
}

function formatNote(note, maxLen = MAX_NOTE_LENGTH) {
  const collapsed = String(note ?? "").replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
}

function laneInfo(mine, termIndex, space) {
  for (const pane of mine) {
    if (!pane?.terminal) continue;
    const term = terminalFor(pane.terminal, termIndex, paneMachine(pane, space));
    if (!term) continue;
    const labels = term.labels ?? {};
    const mode = String(labels.lane_mode ?? "").trim();
    const laneOf = String(labels.lane_of ?? "").trim();
    const parent = String(term.parent ?? "").trim();
    if (!mode && !laneOf && !parent) continue;

    const state = String(labels.lane_state ?? "").trim();
    const ref = laneOf || parent;
    const coordTerm = ref ? terminalFor(ref, termIndex, machineFor(term)) : null;
    const coordName = terminalDisplayName(coordTerm);
    const note = formatNote(labels.lane_note);

    const parts = [mode ? `Lane (${mode})` : "Lane"];
    if (state) parts.push(state);
    if (coordName) parts.push(`of ${coordName}`);
    return { summary: parts.join(" · "), note };
  }
  return null;
}

function coordinatorChildCount(mine, termIndex, space) {
  const mineIdentities = new Set();
  for (const pane of mine) {
    if (pane?.terminal) {
      const term = terminalFor(pane.terminal, termIndex, paneMachine(pane, space));
      if (term) mineIdentities.add(identityKey(terminalIdentity(term)));
    }
  }
  if (mineIdentities.size === 0) return 0;

  let count = 0;
  const counted = new Set();
  for (const term of terminalList(termIndex)) {
    const identity = terminalIdentity(term);
    if (mineIdentities.has(identityKey(identity)) || counted.has(identityKey(identity))) continue;
    const ref = String(term.labels?.lane_of ?? "").trim() || String(term.parent ?? "").trim();
    if (!ref) continue;
    const parent = terminalFor(ref, termIndex, machineFor(term));
    if (parent && mineIdentities.has(identityKey(terminalIdentity(parent)))) {
      counted.add(identityKey(identity));
      count += 1;
    }
  }
  return count;
}

export function paneCountBadge(mine) {
  return Array.isArray(mine) && mine.length > 1 ? String(mine.length) : null;
}

export function tabTooltip(tab, mine, terminalIndex, space = null) {
  const tabName = String(tab?.name ?? "");
  const panes = Array.isArray(mine) ? mine : [];
  const terms = terminalIndex?.byIdentity
    ? terminalIndex
    : buildTerminalIndex(terminalList(terminalIndex));
  const lines = [tabName];

  const lane = laneInfo(panes, terms, space);
  if (lane) {
    lines.push(lane.summary);
    if (lane.note) lines.push(lane.note);
  } else {
    const childCount = coordinatorChildCount(panes, terms, space);
    if (childCount > 0) {
      lines.push(`Coordinator · ${childCount} lane${childCount === 1 ? "" : "s"}`);
    }
  }

  if (panes.length > 1) {
    lines.push(`${panes.length} panes:`);
    for (const pane of panes) {
      const term = pane?.terminal ? terminalFor(pane.terminal, terms, paneMachine(pane, space)) : null;
      const title = displayPaneTitle(pane, term);
      const status = String(pane?.status ?? "").trim();
      lines.push(status ? `• ${title} (${status})` : `• ${title}`);
    }
  } else if (panes.length === 1) {
    const pane = panes[0];
    const term = pane?.terminal ? terminalFor(pane.terminal, terms, paneMachine(pane, space)) : null;
    const title = meaningfulPaneTitle(pane, term);
    if (title && normalizeComparable(title) !== normalizeComparable(tabName)) {
      lines.push(`Pane: ${title}`);
    }
  }

  return lines.join("\n");
}

// Tabs partly or fully scrolled out of view on each side, nearest first.
// `widths` maps tab id -> measured px width. Unmeasured tabs leave the previous
// edges untouched (returns empty lists) until the next layout pass reports them.
export function computeHiddenTabs(tabs, widths, { offset = 0, viewport = 0, gap = 0 } = {}) {
  const left = [];
  const right = [];
  if (!(viewport > 0)) return { left, right };
  let x = 0;
  for (const tab of tabs ?? []) {
    const width = widths?.get?.(tab.id);
    if (width === undefined) return { left: [], right: [] };
    if (x < offset - 1) left.unshift(tab.id);
    else if (x + width > offset + viewport + 1) right.push(tab.id);
    x += width + gap;
  }
  return { left, right };
}
