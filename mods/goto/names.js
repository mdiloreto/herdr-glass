// Earlier names of tabs and agent panes, kept so Go To can still find a thing by what it used to be called.
// Pure: no herdr imports, so it runs under plain node (test/names.test.mjs).
import { normalize, plainLine } from "./score.js";

const MAX_OLD = 5;
const MAX_KEYS = 500;
const foldedName = (name) => {
  const normalized = normalize(name);
  return normalized.replace(/[^\p{L}\p{N}]+/gu, "") || normalized;
};

const validStateEntry = (entry) => {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  if (typeof entry.now !== "string") return false;
  if (!Array.isArray(entry.old) || entry.old.length > MAX_OLD || !entry.old.every((n) => typeof n === "string")) return false;
  return typeof entry.machine === "string";
};

// A saved state is { [key]: { now, old, machine } }; drop what is not well-formed, keep the same object when
// nothing needed repair.
export function cleanNames(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  let clean = null;
  for (const key of Object.keys(value)) {
    if (!validStateEntry(value[key])) {
      if (!clean) clean = { ...value };
      delete clean[key];
    }
  }
  return clean ?? value;
}

// state: { [key]: { now, old, machine } }; current: [{ key, name, machine }].
// Returns the same state object when nothing changed.
export function updateNames(rawState, current, liveMachines) {
  const state = cleanNames(rawState);
  if (!current || !current.length) return state;
  const live = new Set(liveMachines ?? []);
  let changed = state !== rawState;
  let next = {};
  const present = new Set();
  for (const entry of current) {
    if (!entry || typeof entry !== "object") continue;
    const key = entry.key;
    if (typeof key !== "string") continue;
    present.add(key);
    const prev = state[key];
    const name = plainLine(entry.name);
    const machine = typeof entry.machine === "string" ? entry.machine : "";
    if (!name) {
      // The key exists but its name is unknown: keep the previous entry, if any.
      if (prev) next[key] = prev;
      continue;
    }
    if (prev && prev.now === name && prev.machine === machine) {
      next[key] = prev;
      continue;
    }
    const old = [];
    const foldedSeen = new Set([foldedName(name)]);
    const add = (oldName) => {
      if (old.length >= MAX_OLD) return;
      const cleanOld = plainLine(oldName);
      if (!cleanOld) return;
      const folded = foldedName(cleanOld);
      if (foldedSeen.has(folded)) return;
      foldedSeen.add(folded);
      old.push(cleanOld);
    };
    if (prev) {
      const prevNow = plainLine(prev.now);
      if (prevNow) add(prevNow);
      for (const oldName of prev.old) add(oldName);
    }
    next[key] = { now: name, old, machine };
    changed = true;
  }
  for (const [key, entry] of Object.entries(state)) {
    if (present.has(key)) continue;
    if (live.has(entry.machine)) { changed = true; continue; }
    next[key] = entry;
  }
  const keys = Object.keys(next);
  if (keys.length > MAX_KEYS) {
    const capped = {};
    for (let i = 0; i < MAX_KEYS; i++) capped[keys[i]] = next[keys[i]];
    next = capped;
    changed = true;
  }
  return changed ? next : state;
}

// The current list: named tabs, and every pane (a pane keeps its key even when its agent exited, with name null).
export function collectNames({ sp, ps, programOf, label }) {
  const current = [];
  const tabMachine = new Map();
  for (const s of sp ?? []) {
    const machine = s.machine ?? "";
    for (const c of s.tabs ?? []) {
      tabMachine.set(c.id, machine);
      if (c.named) current.push({ key: `tab:${c.id}`, name: c.name, machine });
    }
  }
  for (const p of ps ?? []) {
    const machine = p.machine ?? p.machine_id ?? tabMachine.get(p.tab) ?? "";
    const key = `pane:${p.pane}`;
    const program = programOf(p);
    const address = p.address ?? p.terminal;
    let name = null;
    if (program?.agent) {
      const candidate = label(p);
      if (typeof candidate === "string" && candidate && candidate !== "shell"
        && candidate !== address && candidate !== program.name) {
        name = candidate;
      }
    }
    current.push({ key, name, machine });
  }
  return current;
}

// An entry's name passes only after the same non-null name for `ticks` consecutive calls; until then it is
// emitted with name null.
export function settleNames(seen, current, ticks) {
  const out = [];
  const present = new Set();
  for (const entry of current ?? []) {
    if (!entry || typeof entry !== "object") continue;
    if (typeof entry.key !== "string") continue;
    present.add(entry.key);
    const name = typeof entry.name === "string" && entry.name ? entry.name : null;
    if (name === null) {
      seen.delete(entry.key);
      out.push({ ...entry, name: null });
      continue;
    }
    const prev = seen.get(entry.key);
    if (prev && prev.name === name) prev.count += 1;
    else seen.set(entry.key, { name, count: 1 });
    const record = seen.get(entry.key);
    out.push({ ...entry, name: record.count >= ticks ? name : null });
  }
  for (const key of seen.keys()) if (!present.has(key)) seen.delete(key);
  return out;
}
