// fuzzy() comes from herdrdev/herdr-app@034f8b85f7e6bb71f8ff55cb4a80c548b2578c0f, defaults/frame/palette/main.js.
// Licensed under Apache-2.0; modified (only that function is taken, with `export` added). Line ranges: PROVENANCE.md.
// Pure search core of goto: no herdr imports, so it runs under plain node (test/score.test.mjs).
// Query words are matched against a field's words first: exact, prefix, glued together, inside, typo. The command
// palette's fuzzy scorer (frame/palette/main.js), the letters in order, is the last resort. Each item
// offers several fields; a field's score is scaled by its weight and the best field wins.

// How much a field counts: the label is what a row is called, the rest is where it lives.
export const WEIGHTS = { label: 1, tab: 0.8, space: 0.65, folder: 0.65, role: 0.65, member: 0.5, lane: 0.55, note: 0.55, branch: 0.45, cwd: 0.45, program: 0.45, machine: 0.45, pr: 0.45,
  session: 0.95, address: 0.9, title: 0.7, earlier: 0.6, report: 0.45 };

// Fields that can explain a match without being visible in the row, and never match loosely.
const WHY_FIELDS = new Set(["address", "title", "earlier", "report"]);

// A leading character narrows what is searched; the rest of the query is the search.
export const SCOPES = { "@": "pane", "#": "tab", "/": "space", "!": "blocked", ">": "palette" };

const NON_ASCII = /[^\x00-\x7f]/;
const COMBINING_MARKS = /\p{M}/gu;
const WORD_SEP = /[\s:.\-_/]/;
const FOLD_CACHE = new Map();
const FOLD_CACHE_MAX = 4096;

export const normalize = (s) => (NON_ASCII.test(s) ? s.normalize("NFD").replace(COMBINING_MARKS, "") : s).toLowerCase().trim().replace(/\s+/g, " ");
export const stripOsc = (s) => (s ?? "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
const WHITESPACE = /\s/;
export function stripCodexSuffix(s) {
  const text = s ?? "";
  if (typeof text !== "string") return "";
  const suffix = "mateod";
  if (text.length < suffix.length + 3 || text.slice(-suffix.length).toLowerCase() !== suffix) return text;
  let i = text.length - suffix.length;
  if (i === 0 || !WHITESPACE.test(text[i - 1])) return text;
  while (i > 0 && WHITESPACE.test(text[i - 1])) i--;
  if (i === 0 || text[i - 1] !== "|") return text;
  i--;
  if (i === 0 || !WHITESPACE.test(text[i - 1])) return text;
  while (i > 0 && WHITESPACE.test(text[i - 1])) i--;
  return text.slice(0, i);
}

const ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const CONTROL = /[\x00-\x1f\x7f-\x9f]/g;
const BIDI_CONTROLS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const PLAIN_INPUT_MAX = 4096;
const PLAIN_LINE_MAX = 300;

// One line of plain text for an indexed field: no escape sequences, control or bidi characters, whitespace runs or
// runaway length. Non-strings are empty, so callers can pass raw app data.
export function plainLine(s) {
  if (typeof s !== "string") return "";
  const text = stripOsc(s.slice(0, PLAIN_INPUT_MAX))
    .replace(ANSI_CSI, "")
    .replace(CONTROL, " ")
    .replace(BIDI_CONTROLS, "")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(text);
  return chars.length > PLAIN_LINE_MAX ? chars.slice(0, PLAIN_LINE_MAX).join("") : text;
}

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

const TIER = { EXACT: 100, PREFIX: 90, JOINED: 85, SUBSTRING: 65, TYPO: 50 };

function isWordChar(ch) {
  const c = ch.charCodeAt(0);
  if (ch.length === 1 && ((c >= 48 && c <= 57) || (c >= 97 && c <= 122))) return true;
  return /[\p{L}\p{N}]/u.test(ch);
}

// Split a folded field into words once per cached fold.
function tokensOf(target) {
  if (target.tokens) return target.tokens;
  const seq = target.text;
  const tokens = [];
  let start = -1;
  for (let i = 0; i <= seq.length; i++) {
    const ch = i < seq.length ? seq[i] : "";
    if (i < seq.length && isWordChar(ch)) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      const text = Array.isArray(seq) ? seq.slice(start, i).join("") : seq.slice(start, i);
      tokens.push({ start, end: i, text });
      start = -1;
    }
  }
  target.tokens = tokens;
  return tokens;
}

const origAt = (target, i) => (target.indexes ? target.indexes[i] : i);
function spanHits(target, start, length) {
  const hits = [];
  for (let k = 0; k < length; k++) hits.push(origAt(target, start + k));
  return hits;
}

// The words from `i` on glued together, until they reach `length`: "auto-naming" is found by "autonaming".
function gluedFrom(tokens, i, length) {
  let text = tokens[i].text;
  for (let j = i + 1; j < tokens.length && text.length < length; j++) text += tokens[j].text;
  return text;
}

let ED_PREV = new Int32Array(72), ED_CUR = new Int32Array(72), ED_BEFORE = new Int32Array(72);
function editWithin(a, b, max) {
  const al = a.length, bl = b.length;
  if (Math.abs(al - bl) > max) return max + 1;
  if (a === b) return 0;
  if (bl + 1 > ED_PREV.length) {
    const size = Math.max(bl + 1, ED_PREV.length * 2);
    ED_PREV = new Int32Array(size);
    ED_CUR = new Int32Array(size);
    ED_BEFORE = new Int32Array(size);
  }
  let before = null;
  let prev = ED_PREV, cur = ED_CUR, spare = ED_BEFORE;
  for (let j = 0; j <= bl; j++) prev[j] = j;
  for (let i = 1; i <= al; i++) {
    cur[0] = i;
    let rowMin = i;
    for (let j = 1; j <= bl; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      let v = prev[j] + 1;
      const ins = cur[j - 1] + 1;
      if (ins < v) v = ins;
      const sub = prev[j - 1] + cost;
      if (sub < v) v = sub;
      if (before && i > 1 && j > 1 && a.charCodeAt(i - 1) === b.charCodeAt(j - 2)
        && a.charCodeAt(i - 2) === b.charCodeAt(j - 1)) {
        const t = before[j - 2] + 1;
        if (t < v) v = t;
      }
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    const oldPrev = prev;
    before = oldPrev;
    prev = cur;
    cur = spare;
    spare = oldPrev;
  }
  return prev[bl] <= max ? prev[bl] : max + 1;
}

// Distance from the query word to the start of a word or glued run. The query may miss a letter or have one too
// many, so compare against the candidate prefixes a typo could produce, not only the prefix as long as the query.
function startDistance(q, candidate, max) {
  if (!candidate || q.charCodeAt(0) !== candidate.charCodeAt(0)) return max + 1;
  const qLen = q.length, candLen = candidate.length;
  if (candLen < qLen - max) return max + 1;
  const last = Math.min(candLen, qLen + max);
  let best = max + 1;
  // Two letters too many only against a whole word: cut from a longer one, "autome" would pass for "autoname".
  for (let len = Math.min(candLen, qLen - 1); len <= last; len++) {
    const dist = editWithin(q, candidate.slice(0, len), max);
    if (dist < best) {
      best = dist;
      if (best === 0) break;
    }
  }
  return best;
}

function prepareWord(raw) {
  const core = raw.replace(/[^\p{L}\p{N}]+/gu, "") || raw;
  const length = [...core].length;
  const typo = length >= 4 && !/\p{N}/u.test(core);
  return { raw, core, hasSep: raw !== core, typo, maxDist: length >= 8 ? 2 : 1 };
}

function prepareQuery(q) {
  const normalized = normalize(q);
  const words = normalized.split(" ").filter(Boolean).map(prepareWord);
  return { words, joined: words.length > 1 ? words.map((w) => w.raw).join("") : "" };
}

function matchFolded(word, target, fieldName) {
  const q = word.core;
  const addressOnly = fieldName === "address";
  const tokens = tokensOf(target);
  const tokenCount = tokens.length;
  const fieldBonus = 0.1 * (1 - Math.min(target.text.length, 200) / 200);
  let best = null;
  const better = (cand) => { if (!best || cand.score > best.score) best = cand; };
  const positional = (idx) => (tokenCount > 1 ? 0.2 * (1 - idx / tokenCount) : 0.2) + fieldBonus;
  const hitAt = (idx) => origAt(target, idx);
  if (q) {
    const qLen = q.length;
    const spanLen = target.indexes ? [...q].length : qLen;
    // Two letters inside or across words of text the row does not show are noise.
    const hiddenShort = qLen < 3 && (fieldName === "title" || fieldName === "earlier" || fieldName === "report");
    for (let i = 0; i < tokenCount; i++) {
      const t = tokens[i];
      if (t.text === q) {
        better({ score: TIER.EXACT + positional(i), loose: false, hits: spanHits(target, t.start, spanLen) });
        break;
      }
      if (t.text.startsWith(q)) {
        better({ score: TIER.PREFIX + positional(i), loose: false, hits: spanHits(target, t.start, spanLen) });
      }
      if (addressOnly) continue;
      if (!hiddenShort && t.text.length < qLen && q.startsWith(t.text)) {
        if (gluedFrom(tokens, i, qLen).startsWith(q)) {
          const hits = [];
          let need = spanLen;
          for (let j = i; j < tokenCount && need > 0; j++) {
            for (let k = tokens[j].start; k < tokens[j].end && need > 0; k++) {
              hits.push(hitAt(k));
              need--;
            }
          }
          better({ score: TIER.JOINED + positional(i), loose: false, hits });
        }
      }
      const at = t.text.indexOf(q);
      if (at > 0 && !hiddenShort) {
        better({ score: TIER.SUBSTRING + positional(i), loose: false, hits: spanHits(target, t.start + at, spanLen) });
      }
    }
    if (!addressOnly && word.hasSep) {
      const rawChars = [...word.raw];
      const seq = target.text;
      for (let i = 0; i + rawChars.length <= seq.length; i++) {
        let ok = true;
        for (let k = 0; k < rawChars.length; k++) {
          if (seq[i + k] !== rawChars[k]) { ok = false; break; }
        }
        if (ok) {
          better({ score: TIER.SUBSTRING + fieldBonus + 0.2, loose: false, hits: spanHits(target, i, rawChars.length) });
          break;
        }
      }
    }
    if (word.typo && !addressOnly && !best) {
      const maxDist = word.maxDist;
      let bestDist = maxDist + 1;
      let bestIdx = -1;
      for (let i = 0; i < tokenCount; i++) {
        const t = tokens[i];
        if (!t.text || t.text.charCodeAt(0) !== q.charCodeAt(0)) continue;
        let dist = startDistance(q, t.text, maxDist);
        if (t.text.length < qLen) {
          const rd = startDistance(q, gluedFrom(tokens, i, qLen + maxDist), maxDist);
          if (rd < dist) dist = rd;
        }
        if (dist <= maxDist && dist < bestDist) { bestDist = dist; bestIdx = i; }
      }
      if (bestIdx >= 0) {
        better({ score: TIER.TYPO - (bestDist - 1) * 15 + positional(bestIdx), loose: false,
          hits: [hitAt(tokens[bestIdx].start)] });
      }
    }
  }
  if (best) return best;
  if (WHY_FIELDS.has(fieldName)) return null;
  const looseSource = q || word.raw;
  if (!looseSource) return null;
  const m = fuzzyFolded(looseSource, target);
  if (!m) return null;
  const n = [...looseSource].length;
  const maxRaw = 7 * n + 1.5 * n * (n - 1);
  const scaled = Math.min(20, Math.max(0.1, m.score * 20 / maxRaw));
  return { score: Math.min(20, scaled + fieldBonus), loose: true, hits: m.hits };
}

function scorePrepared(words, joined, item) {
  let score = 0, best = null, loose = false, why = null;
  const label = item.fields.find((f) => f.name === "label");
  const hits = new Set();
  for (const word of words) {
    let match = null;
    let labelHits = null;
    let hasOther = false;
    let whyBest = null;
    for (const f of item.fields) {
      if (!f.text) continue;
      const m = matchFolded(word, folded(f.text), f.name);
      if (!m) continue;
      if (f === label) labelHits = m.hits;
      const weighted = m.score * (WEIGHTS[f.name] ?? 0.4);
      if (WHY_FIELDS.has(f.name)) {
        if (!whyBest || weighted > whyBest.weighted) whyBest = { weighted, field: f.name, text: f.text };
      } else hasOther = true;
      if (!match || weighted > match.score) match = { score: weighted, field: f.name, pr: f.pr, loose: m.loose };
    }
    if (!match) return null;
    score += match.score;
    if (!best || match.score > best.score) best = match;
    if (match.loose) loose = true;
    if (labelHits) for (const i of labelHits) hits.add(i);
    if (!hasOther && whyBest && (!why || whyBest.weighted > why.weighted)) {
      why = { weighted: whyBest.weighted, field: whyBest.field, text: whyBest.text };
    }
  }
  const concatenated = words.length > 1 && item.fields.some((f) => f.text && fuzzyFolded(joined, folded(f.text)));
  const result = { score: score * (concatenated ? 1.05 : 1), field: best.field, hits: [...hits].sort((a, b) => a - b), loose };
  if (why) result.why = { field: why.field, text: why.text };
  if (best.pr) result.pr = best.pr;
  return result;
}

// The best field of `item` for `q`: { score, field, hits }, hits being the label's, or null: no match.
// A weighted score never goes below a sliver, so a long text's length penalty cannot turn a match into a loss.
export function scoreItem(q, item) {
  const { words, joined } = prepareQuery(q);
  if (!words.length) return null;
  const result = scorePrepared(words, joined, item);
  if (!result) return null;
  const { loose, ...out } = result;
  return out;
}

function scorePrNumber(words, joined, item, number) {
  let best = null;
  for (const pr of item.prs ?? []) {
    if (pr.number !== number) continue;
    const result = words.length ? scorePrepared(words, joined, { fields: [{ name: "pr", text: pr.title }] })
      : { score: 0, field: "pr", hits: [], loose: false };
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
  out.sort((a, b) => ((a.loose ? 1 : 0) - (b.loose ? 1 : 0))
    || (Math.abs(b.score - a.score) > 1e-9 ? b.score - a.score : seen(a.item) - seen(b.item) || a.n - b.n));
  return out.map(({ n, loose, ...result }) => result);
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
