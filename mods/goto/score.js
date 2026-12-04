// fuzzy() comes from herdrdev/herdr-app@034f8b85f7e6bb71f8ff55cb4a80c548b2578c0f, defaults/frame/palette/main.js.
// Licensed under Apache-2.0; modified (only that function is taken, with `export` added). Line ranges: PROVENANCE.md.
// Pure search core of goto: no herdr imports, so it runs under plain node (test/score.test.mjs).
// The fuzzy scorer is the command palette's (frame/palette/main.js): the query's letters in order,
// word starts and runs rank higher. Each item offers several fields; a field's score is scaled by its
// weight and the best field wins.

// How much a field counts: the label is what a row is called, the rest is where it lives.
export const WEIGHTS = { label: 1, tab: 0.8, space: 0.65, folder: 0.65, role: 0.65, member: 0.5, lane: 0.55, note: 0.55, branch: 0.45, cwd: 0.45, program: 0.45, machine: 0.45, pr: 0.45 };

// A leading character narrows what is searched; the rest of the query is the search.
export const SCOPES = { "@": "pane", "#": "tab", "/": "space", "!": "blocked", ">": "palette" };

const NON_ASCII = /[^\x00-\x7f]/;
const COMBINING_MARKS = /\p{M}/gu;
const WORD_SEP = /[\s:.\-_/]/;
const FOLD_CACHE = new Map();
const FOLD_CACHE_MAX = 4096;

export const normalize = (s) => (NON_ASCII.test(s) ? s.normalize("NFD").replace(COMBINING_MARKS, "") : s).toLowerCase().trim().replace(/\s+/g, " ");
export const stripOsc = (s) => (s ?? "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
export const stripCodexSuffix = (s) => (s ?? "").replace(/\s+\|\s+mateod$/i, "");

function folded(s) {
  const cached = FOLD_CACHE.get(s);
  if (cached !== undefined) return cached;
  let result;
  if (!NON_ASCII.test(s)) {
    result = { text: s.toLowerCase(), indexes: null };
  } else {
    const text = [];
    const indexes = [];
    let i = 0;
    for (const ch of s) {
      const cp = i++;
      if (ch.length === 1 && ch.charCodeAt(0) < 128) {
        text.push(ch.toLowerCase());
        indexes.push(cp);
      } else {
        const part = ch.normalize("NFD").replace(COMBINING_MARKS, "").toLowerCase();
        for (const c of part) { text.push(c); indexes.push(cp); }
      }
    }
    result = { text, indexes };
  }
  if (FOLD_CACHE.size >= FOLD_CACHE_MAX) FOLD_CACHE.clear();
  FOLD_CACHE.set(s, result);
  return result;
}

function fuzzyFolded(q, target) {
  const { text: t, indexes } = target;
  let score = 0;
  let at = 0;
  let run = 0;
  const hits = [];
  for (const ch of q) {
    const i = t.indexOf(ch, at);
    if (i < 0) return null;
    const start = i === 0 || WORD_SEP.test(t[i - 1]);
    run = i === at && hits.length ? run + 1 : 0;
    score += 1 + (start ? 6 : 0) + run * 3 - Math.min(i - at, 6) * 0.3;
    hits.push(indexes ? indexes[i] : i);
    at = i + 1;
  }
  return { score: score - t.length * 0.02, hits };
}

// Fuzzy score of `q` (already lowercase) in `text`, with the matched positions; null: no match.
export function fuzzy(q, text) {
  return fuzzyFolded(normalize(q), folded(text));
}

// "@fix up" -> { scope: "pane", q: "fix up" }; no leading character: scope "all".
export function parseQuery(raw) {
  const s = raw.trimStart();
  const pr = /^#([0-9]+)(?:\s|$)/.exec(s);
  if (pr) return { scope: "tab", q: normalize(s.slice(pr[0].length)), prNumber: Number(pr[1]) };
  const scope = SCOPES[s[0]];
  return scope ? { scope, q: normalize(s.slice(1)) } : { scope: "all", q: normalize(raw) };
}

// Items are { id, kind: "pane" | "tab" | "space", status, ... }; blocked is a pane's own status.
export function inScope(item, scope) {
  if (scope === "all" || scope === "palette") return true;
  if (scope === "blocked") return item.kind === "pane" && item.status === "blocked";
  return item.kind === scope;
}

function prepareQuery(q) {
  const normalized = normalize(q);
  const words = normalized.split(" ").filter(Boolean);
  return { words, joined: words.length > 1 ? words.join("") : "" };
}

function scorePrepared(words, joined, item) {
  let score = 0, best = null;
  const label = item.fields.find((f) => f.name === "label");
  const hits = new Set();
  for (const word of words) {
    let match = null;
    let labelHits = null;
    for (const f of item.fields) {
      if (!f.text) continue;
      const m = fuzzyFolded(word, folded(f.text));
      if (!m) continue;
      if (f === label) labelHits = m.hits;
      const weighted = Math.max(m.score, 0.1) * (WEIGHTS[f.name] ?? 0.4);
      if (!match || weighted > match.score) match = { score: weighted, field: f.name, pr: f.pr };
    }
    if (!match) return null;
    score += match.score;
    if (!best || match.score > best.score) best = match;
    if (labelHits) for (const i of labelHits) hits.add(i);
  }
  const concatenated = words.length > 1 && item.fields.some((f) => f.text && fuzzyFolded(joined, folded(f.text)));
  return { score: score * (concatenated ? 1.05 : 1), field: best.field, hits: [...hits].sort((a, b) => a - b),
    ...(best.pr ? { pr: best.pr } : {}) };
}

// The best field of `item` for `q`: { score, field, hits }, hits being the label's, or null: no match.
// A weighted score never goes below a sliver, so a long text's length penalty cannot turn a match into a loss.
export function scoreItem(q, item) {
  const { words, joined } = prepareQuery(q);
  if (!words.length) return null;
  return scorePrepared(words, joined, item);
}

function scorePrNumber(words, joined, item, number) {
  let best = null;
  for (const pr of item.prs ?? []) {
    if (pr.number !== number) continue;
    const result = words.length ? scorePrepared(words, joined, { fields: [{ name: "pr", text: pr.title }] })
      : { score: 0, field: "pr", hits: [] };
    if (result && (!best || result.score > best.score)) best = { ...result, pr };
  }
  return best;
}

// Matching items, best first; equal scores go to the one visited last (`recent`: ids, newest first),
// then to the order they came in.
export function rank(items, q, recent = [], prNumber) {
  const { words, joined } = prepareQuery(q);
  if (!words.length && prNumber === undefined) return [];
  const seen = (it) => { const i = recent.indexOf(it.id); return i < 0 ? Infinity : i; };
  const out = [];
  for (let n = 0; n < items.length; n++) {
    const item = items[n];
    const res = prNumber === undefined ? scorePrepared(words, joined, item) : scorePrNumber(words, joined, item, prNumber);
    if (res) out.push({ item, n, ...res });
  }
  out.sort((a, b) => (Math.abs(b.score - a.score) > 1e-9 ? b.score - a.score : seen(a.item) - seen(b.item) || a.n - b.n));
  return out.map(({ n, ...result }) => result);
}

// With nothing typed: the pane you came from, then those needing you, then the ones you visited, newest first,
// then the rest as ctrl-1..9 number them (`order`: terminal ids), then as they came.
export function orderEmpty(items, { recent = [], order = [], back = null } = {}) {
  const at = (list, x) => { const i = list.indexOf(x); return i < 0 ? Infinity : i; };
  const tier = (it) => (it.id === back ? 0 : it.status === "blocked" ? 1 : recent.includes(it.id) ? 2 : 3);
  return items
    .map((item, n) => ({ item, n, tier: tier(item) }))
    .sort((a, b) => a.tier - b.tier
      || (a.tier === 2 ? at(recent, a.item.id) - at(recent, b.item.id) : 0)
      || at(order, a.item.terminal) - at(order, b.item.terminal)
      || a.n - b.n)
    .map((r) => r.item);
}
