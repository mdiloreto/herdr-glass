// Earlier names of tabs and agent panes, kept so Go To can still find a thing by what it used to be called.
// Pure: no herdr imports, so it runs under plain node (test/names.test.mjs).
import { normalize } from "./score.js";

const MAX_OLD = 5;
const foldedName = (name) => {
  const normalized = normalize(name);
  return normalized.replace(/[^\p{L}\p{N}]+/gu, "") || normalized;
};

// state: { [key]: { now, old, machine } }; current: [{ key, name, machine }].
// Returns the same state object when nothing changed.
export function updateNames(state, current, liveMachines) {
  if (!current.length) return state;
  const live = new Set(liveMachines);
  let changed = false;
  const next = {};
  const present = new Set();
  for (const { key, name, machine } of current) {
    present.add(key);
    const prev = state[key];
    if (prev && prev.now === name && prev.machine === machine) {
      next[key] = prev;
      continue;
    }
    const old = [];
    const foldedSeen = new Set([foldedName(name)]);
    const add = (oldName) => {
      if (old.length >= MAX_OLD) return;
      const folded = foldedName(oldName);
      if (foldedSeen.has(folded)) return;
      foldedSeen.add(folded);
      old.push(oldName);
    };
    if (prev) { add(prev.now); for (const oldName of prev.old) add(oldName); }
    next[key] = { now: name, old, machine };
    changed = true;
  }
  for (const [key, entry] of Object.entries(state)) {
    if (present.has(key)) continue;
    if (live.has(entry.machine)) { changed = true; continue; }
    next[key] = entry;
  }
  return changed ? next : state;
}
