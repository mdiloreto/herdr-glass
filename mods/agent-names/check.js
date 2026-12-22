// Checks a formatted tab name against the evidence it was named from. Pure: no
// "herdr" import, no I/O. The result is a list of problems for the namer to fix.

const ROLE_GLYPH_RE = /^[◈↳·]\s*/;
const TICKET_RE = /\b([A-Za-z]{2,10}-\d+)\b/g;
// PR number, PR#number, PR-29, or a bare #number not glued to a word/anchor char.
const PR_RE = /\bpr\s*(?:[-#]\s*)?(\d+)\b|(?<![\w&#])#(\d+)\b/gi;
const SEC_ANCHOR_RE = /\b(CVE-\d{4}-\d+|GHSA(?:-[a-z0-9]{4}){3})\b/gi;
// Version/standard prefixes that look like tickets but are not work anchors.
const NOT_TICKET_PREFIX = /^(?:UTF|SHA|AES|RSA|HMAC|GPT|HTTP|ISO|RFC|NODE)-\d+$/i;
const SLUG_PREFIX = /^(?:lane|resume)-/i;
const LANE_NUM = /^l\d+-/i;

function cut(s, n) {
  const out = s.slice(0, n);
  return /[\uD800-\uDBFF]$/.test(out) ? out.slice(0, -1) : out;
}

function stripRoleGlyph(name) {
  return typeof name === "string" ? name.replace(ROLE_GLYPH_RE, "") : "";
}

// Anchors in durable evidence, in order, each once. A bare #n counts as a PR.
export function anchorsOf(text, { required = false } = {}) {
  if (typeof text !== "string" || !text) return [];
  const found = [];
  const seen = new Set();
  const add = (key, index, len) => {
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ key, index, len });
  };
  const secRanges = [];
  for (const m of text.matchAll(SEC_ANCHOR_RE)) {
    const key = m[1].toUpperCase();
    const index = m.index ?? 0;
    secRanges.push([index, index + m[0].length]);
    add(key, index, m[0].length);
  }
  const inSec = (index, len) => secRanges.some(([a, b]) => index >= a && index + len <= b);
  for (const m of text.matchAll(PR_RE)) {
    const index = m.index ?? 0;
    if (inSec(index, m[0].length)) continue;
    add(`PR#${m[1] ?? m[2]}`, index, m[0].length);
  }
  for (const m of text.matchAll(TICKET_RE)) {
    const index = m.index ?? 0;
    if (inSec(index, m[0].length)) continue;
    const raw = m[1];
    const ticket = raw.toUpperCase();
    if (NOT_TICKET_PREFIX.test(ticket)) continue;
    const pr = /^PR-(\d+)$/.exec(ticket);
    if (pr) {
      add(`PR#${pr[1]}`, index, m[0].length);
      continue;
    }
    if (required) {
      const [prefix, num] = raw.split("-");
      const allUpper = prefix === prefix.toUpperCase() && prefix !== prefix.toLowerCase();
      const longNum = (num?.length ?? 0) >= 3;
      if (!allUpper && !longNum) continue;
    }
    add(ticket, index, m[0].length);
  }
  found.sort((a, b) => a.index - b.index || a.len - b.len);
  return found.map((a) => a.key);
}

// Words of a name, without its role glyph, for duplicate comparison.
function nameWords(name) {
  return stripRoleGlyph(String(name ?? ""))
    .normalize("NFD").replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}#-]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function sameWords(a, b) {
  const aa = nameWords(a);
  const bb = nameWords(b);
  return aa.length > 0 && aa.length === bb.length && aa.every((w, i) => w === bb[i]);
}

function partsOf(s) {
  return String(s ?? "").split(/[-_]+/).filter(Boolean);
}

function lastSegment(branch) {
  const s = String(branch ?? "").trim();
  if (!s) return "";
  const slash = s.lastIndexOf("/");
  return slash >= 0 ? s.slice(slash + 1) : s;
}

function slugWords(info) {
  const out = new Set();
  const add = (v) => {
    const s = String(v ?? "").trim().toLowerCase();
    if (s) out.add(s);
  };
  for (const p of info?.panes ?? []) {
    add(p.laneName);
    add(p.folderName);
    add(lastSegment(p.branch));
  }
  return out;
}

function evidenceText(info) {
  const parts = [info?.space];
  if (info?.typedCurrent) parts.push(info?.typed);
  for (const p of info?.panes ?? []) {
    parts.push(p.session, p.title, p.laneName, p.laneOf, p.laneNote, p.branch, p.folder, p.folderName);
  }
  return parts.filter((v) => typeof v === "string" && v).join("\n");
}

function ticketKey(anchor) {
  const m = /^([A-Z]{2,10})-(\d+)$/.exec(String(anchor ?? ""));
  if (!m || NOT_TICKET_PREFIX.test(anchor)) return null;
  return { prefix: m[1], num: m[2] };
}

function hasLooseTicket(evidence, anchor) {
  const t = ticketKey(anchor);
  if (!t) return false;
  const re = new RegExp(`\\b${t.prefix}[ _-]+${t.num}\\b`, "i");
  return re.test(String(evidence ?? "").replace(SEC_ANCHOR_RE, "\n"));
}

// Problems of a formatted tab name. info is the same shape buildPrompt takes.
export function nameProblems(name, { info, humanOwned = false, others = [] } = {}) {
  if (humanOwned) return [];
  const text = stripRoleGlyph(String(name ?? "")).trim();
  if (!text) return [{ kind: "empty", reason: "name is empty" }];

  const problems = [];
  const nameAnchors = anchorsOf(text);
  const evidenceRaw = evidenceText(info);
  const evidence = new Set(anchorsOf(evidenceRaw));
  for (const a of nameAnchors) {
    if (!evidence.has(a) && !hasLooseTicket(evidenceRaw, a)) {
      problems.push({ kind: "anchor", reason: `${a} is not in this tab's evidence` });
      break;
    }
  }

  const laneNoteAnchors = new Set();
  for (const p of info?.panes ?? []) {
    for (const a of anchorsOf(p.laneNote, { required: true })) laneNoteAnchors.add(a);
  }
  if (laneNoteAnchors.size > 0 && !nameAnchors.some((a) => laneNoteAnchors.has(a))) {
    problems.push({ kind: "missing-anchor", reason: "name is missing the ticket or PR from the lane note" });
  }

  const slugs = slugWords(info);
  for (const word of text.split(/\s+/)) {
    const lower = word.toLowerCase();
    if (/^(?:CVE-\d{4}-\d+|GHSA(?:-[a-z0-9]{4}){3})$/i.test(word)) continue;
    if (SLUG_PREFIX.test(lower) || LANE_NUM.test(lower)) {
      problems.push({ kind: "slug", reason: `${cut(word, 40)} is a lane or run slug, not a task name` });
      break;
    }
    // Three or more parts joined by - or _ and equals a known slug value.
    if (partsOf(word).length >= 3 && slugs.has(lower)) {
      problems.push({ kind: "slug", reason: `${cut(word, 40)} is a branch or folder slug, not a task name` });
      break;
    }
  }

  for (const other of others) {
    if (typeof other === "string" && sameWords(name, other)) {
      problems.push({ kind: "duplicate", reason: "another tab in this space already has this name" });
      break;
    }
  }

  return problems;
}
