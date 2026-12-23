// Background rewrite jobs: an in-memory store shared by every copy of the mod,
// and the runner's decisions as pure functions over injected effects. No host
// imports, so it is all testable.

import { pastedTextLabels } from "./improver.js";

export const STATES = ["running", "applying", "applied", "ready", "error", "cancelled", "undone", "dismissed"];
const UNFINISHED = new Set(["running", "applying"]);

// The only fields that ever reach disk. `original` and `prompt` are redacted.
const SAVED = [
  "id", "terminal", "kind", "label", "model", "state", "startedAt", "endedAt",
  "original", "prompt", "changes", "warnings", "reason", "hasSecrets",
];
// Memory only: the secrets redactor and raw draft, the composer text seen after
// a paste, the runner's claim on the job, which copy of the mod is working on it
// (`owner`) and since when.
const MEMORY = ["secret", "seen", "request", "claim", "owner", "busySince"];

const blank = () => ({
  id: "", terminal: "", kind: "", label: "", model: "", state: "running", startedAt: 0, endedAt: null,
  original: "", prompt: "", changes: "", warnings: [], reason: "", hasSecrets: false,
  secret: null, seen: null, request: null, claim: false, owner: null, busySince: 0,
});

function normalize(value) {
  const job = blank();
  for (const key of [...SAVED, ...MEMORY]) if (key in value) job[key] = value[key];
  if (!Array.isArray(job.warnings)) job.warnings = [];
  job.hasSecrets = Boolean(job.hasSecrets);
  return job;
}

// The same shape paste.py accepts: no leading "-", nothing after a newline.
export const TERMINAL = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
export const RESTARTED = "Interrupted by an app restart. Your original draft is saved here.";
const IN_PROMPTS = "The original draft is in Prompts.";

// The beat is 200 ms; a runner silent for this long is taken for gone.
export const RUNNER_STALE_MS = 5000;
// A job nobody claimed in this long never started (no live runner); ending it
// stops it showing as running forever. Longer than RUNNER_STALE_MS, so a live
// copy that takes over has the chance to claim it first.
export const UNCLAIMED_LIMIT_MS = 10000;

export function createStore({ now = Date.now, limit = 500 } = {}) {
  let jobs = []; // oldest first
  let seq = 0;
  const born = now(); // generated ids differ between runs, so saved ones never collide
  let runners = []; // oldest first: { fn, token, beat }
  let lastRunner = null; // what runner() last returned to a beat or a change
  let version = 0;

  // Oldest first out, but never a job still working.
  const trim = () => {
    let extra = jobs.length - limit;
    jobs = jobs.filter((j) => extra <= 0 || UNFINISHED.has(j.state) || (extra--, false));
  };
  const find = (id) => jobs.find((j) => j.id === id);
  const notify = () => void version++;
  const current = () => runners.findLast((r) => now() - r.beat <= RUNNER_STALE_MS)?.fn ?? null;
  const moved = () => {
    const c = current();
    if (c !== lastRunner) {
      lastRunner = c;
      notify();
    }
  };
  const copy = (job) => (job ? { ...job } : null);

  const store = {
    add(fields = {}) {
      let id = fields.id;
      while (typeof id !== "string" || !id || find(id)) id = `job-${born}-${++seq}`;
      const job = normalize({ ...fields, id });
      if (!job.startedAt) job.startedAt = now();
      if (!job.busySince) job.busySince = job.startedAt;
      jobs.push(job);
      trim();
      notify();
      return copy(job);
    },
    update(id, patch = {}) {
      const job = find(id);
      if (!job) return null;
      Object.assign(job, normalize({ ...job, ...patch, id }));
      notify();
      return copy(job);
    },
    // A synchronous claim: only the caller that sees `true` goes on.
    transition(id, from, to, patch = {}) {
      const job = find(id);
      if (!job || !from.includes(job.state)) return false;
      const busy = UNFINISHED.has(to) && job.state !== to ? { busySince: now() } : {};
      Object.assign(job, normalize({ ...job, ...busy, ...patch, id, state: to }));
      notify();
      return true;
    },
    get: (id) => copy(find(id)),
    list: () => jobs.map(copy).reverse(),
    active: () => store.list().filter((j) => UNFINISHED.has(j.state)),
    forTerminal: (terminal) => store.list().filter((j) => j.terminal === terminal),
    // Grows with every change; each copy compares it on its own timer.
    version: () => version,
    // Each window's indicator registers one. The last wins, and when it closes the
    // one before it takes over.
    setRunner(fn, owner = null) {
      const token = Symbol("runner");
      runners.push({ fn, token, owner, beat: now() });
      lastRunner = current();
      return token;
    },
    clearRunner(t) {
      const had = runners.some((r) => r.token === t);
      runners = runners.filter((r) => r.token !== t);
      moved();
      return had;
    },
    // A copy that vanished without closing stops beating and is skipped, not
    // removed: one that was only suspended comes back on its next beat. A change
    // of who runs bumps the version, so the copy that takes over picks up the jobs
    // already waiting; a plain beat does not.
    beatRunner(t) {
      const r = runners.find((x) => x.token === t);
      if (!r) return;
      const at = now();
      // After a system suspend every beat is old at once. The first copy to wake
      // must not end the jobs of copies about to beat, so all start over; one that
      // really vanished is found a stale period later.
      if (at - r.beat > RUNNER_STALE_MS) runners.forEach((x) => (x.beat = at));
      else r.beat = at;
      moved();
    },
    // True only for a registered owner that stopped beating.
    ownerGone: (owner) => {
      const r = owner ? runners.find((x) => x.owner === owner) : null;
      return Boolean(r) && now() - r.beat > RUNNER_STALE_MS;
    },
    runner: current,
    // Merges saved entries under the jobs in memory (memory wins on an id).
    // What was unfinished when saved was interrupted.
    load(entries) {
      if (!Array.isArray(entries)) return;
      const loaded = [];
      for (const raw of entries) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        if (![raw.id, raw.terminal, raw.kind].every((v) => typeof v === "string" && v)) continue;
        if (!TERMINAL.test(raw.terminal)) continue; // it is passed to `hc read`
        if (!STATES.includes(raw.state) || find(raw.id) || loaded.some((j) => j.id === raw.id)) continue;
        const job = normalize(Object.fromEntries(SAVED.filter((k) => k in raw).map((k) => [k, raw[k]])));
        if (UNFINISHED.has(job.state)) {
          const reason = job.state === "applying" ? `Interrupted while inserting. ${IN_PROMPTS}` : RESTARTED;
          Object.assign(job, { state: "error", reason, endedAt: now() });
        }
        loaded.push(job);
      }
      jobs = [...loaded.reverse(), ...jobs].sort((x, y) => x.startedAt - y.startedAt);
      trim();
      notify();
    },
    serialize(max = limit) {
      return JSON.stringify(store.list().slice(0, max).map((job) => Object.fromEntries(SAVED.map((k) => [k, job[k]]))));
    },
    remove(id) {
      const had = Boolean(find(id));
      jobs = jobs.filter((j) => j.id !== id);
      if (had) notify();
      return had;
    },
    clear() {
      jobs = [];
      notify();
    },
  };
  return store;
}

export const store = createStore();

// What Undo and Insert would accept, for the buttons and the functions alike.
export const canUndo = (job) => job.state === "applied" && Boolean(job.seen) && !job.hasSecrets;
export const canInsert = (job) =>
  Boolean(job.prompt) && !job.hasSecrets && !/\[\[SECRET_\d+\]\]/.test(job.prompt)
  && pastedTextLabels(job.prompt).length === 0
  && ["ready", "applied", "undone", "dismissed", "error"].includes(job.state);

// A copy of the mod that closes settles what it was working on, and only that:
// another live copy's jobs are not its to end. `owner` is set when a copy claims
// a job, or starts an undo or an insert on it.
export function settleOwned(s, owner, now = Date.now()) {
  if (!owner) return 0;
  let n = 0;
  for (const job of s.active()) {
    if (job.owner !== owner) continue;
    const reason = job.state === "applying" ? `Interrupted while inserting. ${IN_PROMPTS}` : "interrupted";
    if (s.transition(job.id, ["running", "applying"], "error", { endedAt: now, reason })) n++;
  }
  return n;
}

// Safety net for a copy that vanished without closing. A replacement makes at most
// five helper calls (clear, paste, repair clear, repair paste, restore) of 10 s
// each, plus up to 15 + 30 + 15 polls of about 100 ms each plus a screen read
// apiece; 90 s covers that with room, and a person is told within a minute and a half.
export const APPLY_LIMIT_MS = 90000;

export function expireJobs(s, now = Date.now(), limit = APPLY_LIMIT_MS) {
  let n = 0;
  for (const job of s.list()) {
    if (job.state === "running" && job.request && !job.claim && now - job.startedAt > UNCLAIMED_LIMIT_MS) {
      const reason = "Improving never started, so your draft was not touched.";
      if (s.transition(job.id, ["running"], "error", { endedAt: now, reason })) n++;
      continue;
    }
    if (job.state === "running" && job.claim && s.ownerGone(job.owner)) {
      if (s.transition(job.id, ["running"], "error", { endedAt: now, reason: "Improving was interrupted, so your draft was not touched." })) n++;
      continue;
    }
    if (job.state !== "applying" || now - job.busySince <= limit) continue;
    if (s.transition(job.id, ["applying"], "error", { endedAt: now, reason: `Inserting took too long. ${IN_PROMPTS}` })) n++;
  }
  return n;
}

// Agents read a leading "!" as shell mode, "/" as a command, and "#", "@", "&" as
// memory, file and background modes. A rewrite (steerable by a repo's AGENTS.md)
// may keep what the draft already started with, but never add or change it.
function riskyStart(draft, prompt) {
  const p = String(prompt).trimStart();
  const d = String(draft).trimStart();
  const c = p[0];
  if (!c || !"!/#@&".includes(c)) return null;
  if (c === "!") return p.trim() === d.trim() ? null : c;
  if (d[0] !== c) return c;
  if (c === "/" && p.split(/\s/)[0] !== d.split(/\s/)[0]) return c;
  return null;
}

// Why a finished rewrite must wait for a person, or null when it may go in.
export function holdReason({ replace, warnings, hasSecrets, unknownPlaceholders, helper, draft = "", prompt = "" }) {
  if (replace === "confirm") return "Confirm before replacing.";
  if (unknownPlaceholders) return "The rewrite added secret placeholders.";
  if (hasSecrets) return "The draft holds secrets; they are not sent through the helper.";
  const risky = riskyStart(draft, prompt);
  if (risky) return `The rewrite starts with "${risky}", which the agent may run as a command.`;
  if (warnings.length) return `The rewrite differs from the draft: ${warnings[0]}`;
  if (!helper) return "python3 or the helper is not available.";
  return null;
}

// A finished rewrite: store it, then either leave it ready or put it in the
// composer. `draft` is { text, layout } as replaceInBackground takes it.
// deps: { replace({draft, prompt}) -> outcome of replaceInBackground,
// persist() saves the history, now() }. The original is saved before the first
// clear frame goes out. Resolves with the final state.
// `prompt` is what the history keeps (redacted); `raw` is what goes in.
export async function settleJob(s, deps, id, { prompt, raw = prompt, changes, warnings, hold, draft, now = Date.now() }) {
  const base = { prompt, changes, warnings, endedAt: now };
  if (hold) {
    return s.transition(id, ["running"], "ready", { ...base, reason: hold }) ? "ready" : null;
  }
  if (!s.transition(id, ["running"], "applying", { ...base, endedAt: null })) return null;
  if (deps.persist() === false) {
    const reason = "The history could not be saved, so nothing was replaced.";
    return s.transition(id, ["applying"], "ready", { endedAt: deps.now?.() ?? now, reason }) ? "ready" : null;
  }
  let outcome;
  try {
    outcome = await deps.replace({ draft, prompt: raw });
  } catch {
    outcome = { ok: false, cleared: false, message: "Inserting failed." };
  }
  const at = deps.now?.() ?? now;
  if (outcome.ok) {
    return s.transition(id, ["applying"], "applied", { endedAt: at, seen: outcome.snapshot?.text ?? null, reason: "" })
      ? "applied" : null;
  }
  if (outcome.changed || outcome.stale) {
    return s.transition(id, ["applying"], "ready", { endedAt: at, reason: outcome.stale ? outcome.message : "The draft changed, so nothing was replaced." })
      ? "ready" : null;
  }
  return s.transition(id, ["applying"], "error", { endedAt: at, reason: `${outcome.message} ${IN_PROMPTS}` })
    ? "error" : null;
}

// Undo only while the composer still holds exactly what the paste left there;
// the original goes back with its line breaks. deps: { composer(), replace() }.
export async function undoJob(s, deps, id) {
  const job = s.get(id);
  if (!job || !canUndo(job)) return { ok: false, message: "There is nothing to undo." };
  const cur = await deps.composer();
  if (!cur) return { ok: false, message: "Could not read the terminal." };
  if (cur.empty || cur.text !== job.seen) return { ok: false, message: "The composer changed, so Undo was refused." };
  if (!s.transition(id, ["applied"], "applying", { endedAt: null, owner: deps.owner ?? null })) return { ok: false, message: "Already working on it." };
  let outcome;
  try {
    outcome = await deps.replace({ draft: { text: job.seen, layout: job.prompt }, prompt: job.original });
  } catch {
    outcome = { ok: false, message: "Undo failed." };
  }
  if (outcome.ok) {
    return { ok: s.transition(id, ["applying"], "undone", { endedAt: deps.now?.() ?? Date.now(), reason: "" }) };
  }
  s.transition(id, ["applying"], "applied", { endedAt: deps.now?.() ?? Date.now(), reason: `Undo failed: ${outcome.message}` });
  return { ok: false, message: outcome.message };
}

// Puts an entry's improved text into an empty composer, from the history.
// deps: { composer(), replace() }.
export async function insertJob(s, deps, id) {
  const job = s.get(id);
  if (!job) return { ok: false, message: "This entry cannot be inserted; copy it instead." };
  if (pastedTextLabels(job.prompt).length > 0) {
    return { ok: false, message: "This entry holds pasted text that is no longer in the composer; copy it instead." };
  }
  if (!canInsert(job)) {
    return { ok: false, message: "This entry cannot be inserted; copy it instead." };
  }
  const cur = await deps.composer();
  if (!cur) return { ok: false, message: "Could not read the terminal." };
  if (!cur.empty) return { ok: false, message: "The composer is not empty." };
  if (!s.transition(id, [job.state], "applying", { endedAt: null, owner: deps.owner ?? null })) return { ok: false, message: "Already working on it." };
  let outcome;
  try {
    outcome = await deps.replace({ draft: { text: "" }, prompt: job.prompt });
  } catch {
    outcome = { ok: false, message: "Inserting failed." };
  }
  const at = deps.now?.() ?? Date.now();
  if (outcome.ok) {
    return { ok: s.transition(id, ["applying"], "applied", { endedAt: at, seen: outcome.snapshot?.text ?? null, reason: "" }) };
  }
  s.transition(id, ["applying"], job.state, { endedAt: job.endedAt, reason: `Insert failed: ${outcome.message}` });
  return { ok: false, message: outcome.message };
}

// One dim line for a collapsed entry: the start of the redacted original.
export function originalPreview(job, max = 120) {
  const text = String(job.original ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

// Warnings plus the reason, unless the reason already says every warning.
export function entryNotes(job) {
  const covered = job.warnings.length > 0 && job.reason && job.warnings.every((w) => job.reason.includes(w));
  return [...job.warnings, ...(job.reason && !covered ? [job.reason] : [])];
}
