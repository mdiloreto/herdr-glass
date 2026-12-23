// Pure helpers for the prompt-improver Herdr App mod.
// No imports: this module runs inside Herdr App's JS engine.

// ---------------------------------------------------------------------------
// Draft detection (ported from mods/rail-next/views/agent-drafts.mjs)
// ---------------------------------------------------------------------------

const DRAWN_RULE = /^\s*─{4,}\s*$/;
const NAMED_RULE = /^\s*─{4,}\s+\S[^─]*\s─\s*$/;
// Claude's border when rows of a long draft are scrolled out of view.
const MORE_RULE = /^\s*─{2,}\s+[↑↓]\s*\d+ more\s+─{2,}\s*$/;
const CLAUDE_FOOTER = /(?:\(shift\+tab\s*$|shift\+tab to cycle|\? for shortcuts|← (?:for agents|\d+ agents))/i;
// Shown in place of the mode line for a few seconds after a collapsed paste; a whole row only.
const CLAUDE_PASTE_FOOTER = /^\s*paste again to expand\s*$/i;
// The mode row. A background shell takes the place of its shift+tab hint, and the
// agents hint goes once there is a draft, so the mode itself has to be enough.
const CLAUDE_MODE_FOOTER =
  /^\s*(?:⏵⏵|⏸)\s+(?:accept edits|auto mode|bypass permissions|don['’]t ask|manual mode|plan mode) on(?:\s+·|\s*$)/;
const CLAUDE_FOOTERS = [CLAUDE_FOOTER, CLAUDE_PASTE_FOOTER, CLAUDE_MODE_FOOTER];
const CODEX_FOOTER = /(?:\? for shortcuts|← for agents|tab to queue message|context \d+% used|\d+% context left)/i;
const CODEX_MODEL_LINE = /^\s*(?:gpt-[\w.-]+|codex[\w.-]*|o[134](?:-[\w.-]+)?)\b.*\s·\s/i;
const CLAUDE_PROMPT_RULE = /^\s*❯(?:\s+|$)/;
const CODEX_PROMPT_RULE = /^\s*›(?:\s+|$)/;
const CODEX_MORE = /\s{2,}[↑↓]\s*$/;
const OPENCODE_BAR = /^\s*╹▀{2,}\s*$/;
const OPENCODE_FOOTER = /ctrl\+p\s+commands/i;
const OPENCODE_MODEL_LINE = /^\s*┃\s+\S.*\s·\s+\S/;
const OPENCODE_PLACEHOLDER = /^Ask anything(?:(?:\.\.\.|…)(?:\s+"[^"]*"?)?|,\s+\/ for commands, @ for context(?:\.\.\.|…))$/i;
const CODEX_PLACEHOLDERS = new Set([
  "ask codex to do anything",
  "ask a follow-up question",
  "use /skills to list available skills",
  "summarize recent commits",
  "implement {feature}",
  "explain this codebase",
  "find and fix a bug in @filename",
  "write tests for @filename",
  "improve documentation in @filename",
  "run /review on my current changes",
]);

// The composer body below its prompt row: { prompt, parts } with the trimmed,
// non-empty rows, or null when the slice is not a composer body (no prompt row,
// a non-indented row after it, or an empty prompt row with text under it,
// which is transcript text and not a draft).
function composerParts(lines, marker) {
  const prompt = lines.findLastIndex((line) => marker.test(line));
  if (prompt < 0 || lines.slice(prompt + 1).some((line) => !/^\s{2}/.test(line))) return null;
  const first = lines[prompt].replace(marker, "").trim();
  const parts = [first, ...lines.slice(prompt + 1).map((line) => line.trim())].filter(Boolean);
  if (first === "" && parts.length > 0) return null;
  return { prompt, parts };
}

// Each composer reader returns { promptAt, endAt, parts } over the tail rows:
// the prompt row, the row that closes the composer, and the draft's rows.
function claudeComposer(lines) {
  const close = lines.findLastIndex((line) => DRAWN_RULE.test(line) || MORE_RULE.test(line));
  if (close < 0 || close < lines.length - 7) return null;
  if (!lines.slice(close + 1).some((line) => CLAUDE_FOOTERS.some((footer) => footer.test(line)))) return null;
  const open = lines
    .slice(0, close)
    .findLastIndex((line) => DRAWN_RULE.test(line) || NAMED_RULE.test(line) || MORE_RULE.test(line));
  const width = lines[close].trim().length || 80;
  if (open >= 0 && (MORE_RULE.test(lines[open]) || MORE_RULE.test(lines[close]))) {
    const parts = lines.slice(open + 1, close).map((line) => line.replace(CLAUDE_PROMPT_RULE, "").trim());
    return { promptAt: open + 1, endAt: close, parts, width, clipped: true };
  }
  if (open < 0 || !CLAUDE_PROMPT_RULE.test(lines[open + 1] ?? "")) return null;
  const c = composerParts(lines.slice(open + 1, close), CLAUDE_PROMPT_RULE);
  if (!c) return null;
  return { promptAt: open + 1 + c.prompt, endAt: close, parts: c.parts, width };
}

function codexComposer(lines) {
  const model = lines.findLastIndex((line) => CODEX_MODEL_LINE.test(line));
  const footer = lines.findLastIndex((line) => /^\s{2}/.test(line) && CODEX_FOOTER.test(line));
  let end = model >= 0 && model >= lines.length - 3 ? model : footer;
  // A draft taller than the pane has an arrow at the edge of its first row and
  // pushes the footer out.
  const clipped = CODEX_MORE.test(lines.findLast((line) => CODEX_PROMPT_RULE.test(line)) ?? "");
  if (clipped && end < lines.length - 3) end = lines.length;
  if (end < 0 || end < lines.length - 3) return null;
  const c = composerParts(lines.slice(0, end), CODEX_PROMPT_RULE);
  if (!c) return null;
  const width = Math.max(80, ...lines.slice(0, end).map((line) => line.trim().length));
  if (clipped) c.parts[0] = c.parts[0].replace(CODEX_MORE, "");
  return { promptAt: c.prompt, endAt: end, parts: c.parts, width, clipped };
}

function opencodeComposer(lines) {
  const bar = lines.findLastIndex((line) => OPENCODE_BAR.test(line));
  if (bar < 0) return null;
  const below = lines.slice(bar + 1).filter((line) => line.trim());
  if (below.length > 3 || !below.some((line) => OPENCODE_FOOTER.test(line))) return null;
  const column = lines[bar].indexOf("╹");
  let start = bar - 1;
  while (start >= 0 && /^\s*┃/.test(lines[start]) && lines[start].indexOf("┃") === column) start--;
  const blockStart = start + 1;
  const block = lines.slice(blockStart, bar);
  if (block.length < 1 || !OPENCODE_MODEL_LINE.test(block[block.length - 1])) return null;
  const parts = block
    .slice(0, -1)
    .map((line) => line.replace(/^\s*┃/, "").trim())
    .filter(Boolean);
  return { promptAt: blockStart, endAt: bar - 1, parts, width: lines[bar].trim().length || 80 };
}

const EMPTY_PLACEHOLDER = {
  claude: (text) => /^try "[^"]+"$/i.test(text),
  codex: (text) => CODEX_PLACEHOLDERS.has(text.toLowerCase()),
  opencode: (text) => OPENCODE_PLACEHOLDER.test(text),
};

// Pasted text and images show as chips whose content is not on the screen.
const PASTE_CHIP = /\[(?:\.\.\.)?(?:Pasted text #\d+|Truncated text #\d+|Pasted Content|Pasted ~\d+\s+lines?|(?:Image(?:\s+#?|#)|(?:PDF|Video)\s+)\d+|SVG:\s*[^\]]+)[^\]]*\]?/gi;
export const pasteChips = (text) => String(text).match(PASTE_CHIP) ?? [];
// A chip whose label is split across rows, e.g. "[Past" / "ed Content 2000
// chars]", is invisible to pasteChips, so chips are also detected on the text
// with all whitespace removed.
// The number is required, so markdown such as "[ImageMagick](url)" is not a chip.
const PASTED_LABEL = /\[(?:\.\.\.)?(?:Pastedtext#\d|Truncatedtext#\d|PastedContent\d|Pasted~\d|Image#?\d|(?:PDF|Video)\d|SVG:)/i;
export const hasPasteChip = (text) => PASTED_LABEL.test(String(text ?? "").replace(/\s+/g, ""));

const flex = (s) => [...s].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*");
const DIGITS1 = "(?=(\\d(?:\\s*\\d)*))\\1";
const DIGITS2 = "(?=(\\d(?:\\s*\\d)*))\\2";
const PASTED_TEXT_LABEL_RE = new RegExp(
  "\\[" + flex("Pasted") + "\\s*" + flex("text") + "\\s*" + flex("#") + "\\s*" + DIGITS1
  + "(?:\\s*" + flex("+") + "\\s*" + DIGITS2 + "\\s*" + flex("line") + "(" + flex("s") + ")?)?"
  + "\\s*\\]",
  "gi",
);
const PASTED_TEXT_CANONICAL_RE = /\[Pasted text #\d+(?: \+\d+ lines?)?\]/g;
const stripLabels = (t) => normalizePastedText(String(t ?? "")).replace(PASTED_TEXT_CANONICAL_RE, " ");

export function normalizePastedText(text) {
  if (typeof text !== "string") return text;
  return text.replace(PASTED_TEXT_LABEL_RE, (_m, n, m, s) => {
    const N = n.replace(/\s+/g, "");
    if (m == null) return `[Pasted text #${N}]`;
    const M = m.replace(/\s+/g, "");
    return `[Pasted text #${N} +${M} ${s ? "lines" : "line"}]`;
  });
}

export function pastedTextLabels(text) {
  return normalizePastedText(String(text ?? "")).match(PASTED_TEXT_CANONICAL_RE) ?? [];
}

export function pasteLabelProblem(kind, text) {
  const raw = String(text ?? "");
  if (!hasPasteChip(raw)) return null;
  if (agentKind(kind) !== "claude") {
    return "The draft has pasted content, which only works with Claude Code pasted text; nothing was sent.";
  }
  const without = stripLabels(raw);
  if (hasPasteChip(without)) {
    return "The draft has an image or another attachment, which would be lost in a rewrite; nothing was sent.";
  }
  if (without.trim() === "") {
    return "The draft is only pasted text, so there is nothing to rewrite; nothing was sent.";
  }
  return null;
}

export function agentKind(app) {
  if (app === "claude" || app === "claude-code") return "claude";
  if (app === "codex") return "codex";
  if (app === "opencode") return "opencode";
  return null;
}

// Reads the composer off a `hc read --json` result: null when there is none,
// { empty: true } when it holds nothing (or only the agent's placeholder),
// else { text, lines, rows, parts, chips }: the draft joined by spaces, its
// non-empty rows, the raw screen rows from the prompt row to the end of the
// composer (blank ones included), whether it holds a paste or image chip, and
// whether rows of it may be scrolled out of view (clipped).
export function readComposer(kind, result) {
  const k = agentKind(kind);
  if (!k || result?.code !== 0) return null;
  let screen;
  try {
    screen = JSON.parse(result.stdout);
  } catch {
    return null;
  }
  if (screen?.how !== "screen" || screen.complete !== true || typeof screen.text !== "string") return null;
  const all = screen.text.split(/\r?\n/);
  let c;
  let rows;
  if (k === "opencode") {
    const lastNonEmpty = all.findLastIndex((line) => line.trim());
    // Anchored on the bar: on a tall screen the footer can sit far below the composer.
    const bar = all.findLastIndex((line) => OPENCODE_BAR.test(line));
    const start = Math.max(0, (bar < 0 ? lastNonEmpty : bar) + 1 - 60);
    const keptLines = all.slice(start, lastNonEmpty + 1);
    c = opencodeComposer(keptLines);
    if (!c) return null;
    rows = keptLines.slice(c.promptAt, c.endAt);
    // OpenCode scrolls a draft past about a third of the pane's height and shows
    // no sign of it, so a draft that fills that much may have hidden rows.
    const blank = (row) => row === undefined || /^\s*┃?\s*$/.test(row);
    const shown = rows.length - blank(rows[0]) - blank(rows.at(-1)) - blank(rows.at(-2));
    c.clipped = shown >= Math.max(5, Math.floor(all.length / 3) - 1);
  } else {
    const tail = [];
    all.forEach((line, i) => {
      if (line.trim()) tail.push({ line, i });
    });
    const kept = tail.slice(-45);
    c = (k === "claude" ? claudeComposer : codexComposer)(kept.map((r) => r.line));
    if (!c) return null;
    rows = all.slice(kept[c.promptAt].i, kept[c.endAt]?.i);
  }
  const text = c.parts.join(" ");
  if (text === "") return { empty: true, width: c.width };
  // An empty composer that shows a known placeholder is still empty, but the
  // placeholder is reported so the insert can tell it apart.
  if (EMPTY_PLACEHOLDER[k](text)) return { empty: true, placeholder: text, width: c.width };
  return {
    text,
    lines: c.parts.length,
    rows,
    parts: c.parts,
    chips: hasPasteChip(text),
    width: c.width,
    clipped: Boolean(c.clipped),
  };
}

export function extractDraft(kind, result) {
  const c = readComposer(kind, result);
  return c && !c.empty ? c : null;
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

// Each pattern: regex, the capture group(s) holding the secret (-1: the whole
// match; the first group that matched wins), and the minimum secret length. The
// secret always ends where the match ends, so its start follows from its length.
const KEYWORD =
  "(?:password|passwd|pwd|secret|token|api[ _-]?key|access[ _-]?key|private[ _-]?key|credential)";
// A value: a quoted one up to its closing quote (an escaped quote does not close
// it), a quote that never closes up to the next whitespace, or a bare word.
// Four groups; the secret always ends where the match ends.
const valueOf = (bare) =>
  `(?:"((?:[^"\\\\\\n]|\\\\.)*)(?=")|'((?:[^'\\\\\\n]|\\\\.)*)(?=')|["']([^\\n]*)|(${bare}))`;
const VALUE = valueOf(`[^\\s"']+`);
// After a flag, a word starting with a dash is the next flag, not the value.
const FLAG_VALUE = valueOf(`[^\\s"'-][^\\s"']*`);
const PEM_HEAD = "-----BEGIN\\s+(?:[A-Z0-9]+\\s+)*PRIVATE KEY-----";
const PEM_END = "-----END\\s+(?:[A-Z0-9]+\\s+)*PRIVATE KEY-----";
const SECRET_PATTERNS = [
  { re: new RegExp(`${PEM_HEAD}[\\s\\S]*?${PEM_END}`), group: -1 },
  // A key cut off before its END line goes to the end of the text.
  { re: new RegExp(`${PEM_HEAD}(?![\\s\\S]*?${PEM_END})[\\s\\S]*`), group: -1 },
  { re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/, group: -1 },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}/, group: -1 },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}/, group: -1 },
  { re: /\bxox[abprs]-[A-Za-z0-9-]+/, group: -1 },
  { re: /\bAIza[0-9A-Za-z_-]{35,}\b/, group: -1 },
  { re: /\bya29\.[A-Za-z0-9_-]+/, group: -1 },
  { re: /sk-(?:ant-)?[A-Za-z0-9_-]{20,}/, group: -1 },
  { re: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{8,}/, group: -1 },
  { re: /\bnpm_[A-Za-z0-9]{20,}/, group: -1 },
  { re: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, group: -1 },
  { re: /\bBearer[ \t]+([A-Za-z0-9_.\-]{20,})/, group: 1 },
  { re: /\bAuthorization[ \t]*:[ \t]*(?:Basic|token|Bearer)[ \t]+([A-Za-z0-9+/=._~-]+)/i, group: 1, minLen: 4 },
  { re: /\b(?:AccountKey|SharedAccessSignature)=([^;\s"']+)/, group: 1, minLen: 4 },
  { re: /(?:^|[?&;\s])sig=([^&;\s"']+)/, group: 1, minLen: 4 },
  {
    re: new RegExp(`--(?:password|token|secret)[ \\t]+${FLAG_VALUE}`, "i"),
    group: [1, 2, 3, 4],
    minLen: 4,
  },
  { re: /([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+):([^@\s/]+)(?=@)/, group: 2 },
  {
    // NAME_PASSWORD=x, "clientSecret": "x y", export GITHUB_TOKEN=x
    re: new RegExp(
      `(^|[^A-Za-z0-9_])[A-Za-z0-9_]*${KEYWORD}[A-Za-z0-9_]*["']?[ \\t]*[:=]\\s*${VALUE}`,
      "i",
    ),
    group: [2, 3, 4, 5],
    minLen: 4,
    nested: true,
  },
];

// The secrets in a text as merged spans { start, end, secret }: overlapping
// matches become one span (their union), so no part of a secret is left behind.
export function findSecrets(text) {
  if (typeof text !== "string") return [];
  const found = [];
  for (const p of SECRET_PATTERNS) {
    const re = new RegExp(p.re.source, p.re.flags + "g");
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      const secret = p.group === -1 ? m[0] : [].concat(p.group).map((g) => m[g]).find((v) => typeof v === "string");
      if (typeof secret !== "string" || secret.length === 0 || secret.length < (p.minLen ?? 0)) continue;
      const start = m.index + m[0].length - secret.length;
      found.push({ start, end: start + secret.length });
      // Redacted as a value AND scanned again from its own start (one character
      // back so the prefix group fits), as a value may be the next key of a chain
      // such as "secret: password: x". The start is past the match's keyword, so
      // the scan always advances.
      if (p.nested) re.lastIndex = start - 1;
    }
  }
  found.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const m of found) {
    const last = merged[merged.length - 1];
    if (last && m.start < last.end) last.end = Math.max(last.end, m.end);
    else merged.push({ ...m });
  }
  return merged.map((m) => ({ ...m, secret: text.slice(m.start, m.end) }));
}

// True when sending the draft's rows joined by a space would leave part of a
// secret unredacted that the rows joined without one hold: a secret wrapped
// across rows, or one that only starts after a word broke at a row end.
export function wrapsSecret(draft) {
  const rows = draft.parts;
  if (rows.length < 2) return false;
  const joined = rows.join("");
  const sent = rows.join(" ");
  const starts = [];
  let at = 0;
  for (const row of rows) {
    starts.push(at);
    at += row.length;
  }
  const covered = new Array(sent.length).fill(false);
  const sentSecrets = findSecrets(sent);
  for (const m of sentSecrets) covered.fill(true, m.start, m.end);
  // A row-boundary space inside a secret would be restored into it.
  for (let r = 1; r < rows.length; r++) {
    const space = starts[r] + r - 1;
    if (sentSecrets.some((m) => m.start <= space && space < m.end)) return true;
  }
  const candidates = [...findSecrets(joined)];
  for (let r = 1; r < rows.length; r++) {
    const b = starts[r];
    if (!/\w/.test(joined[b - 1]) || !/\w/.test(joined[b])) continue;
    for (const m of findSecrets(joined.slice(b, b + 1024))) candidates.push({ start: m.start + b, end: m.end + b });
  }
  for (const m of candidates) {
    let r = 0;
    for (let i = m.start; i < m.end; i++) {
      while (r + 1 < rows.length && starts[r + 1] <= i) r++;
      if (!covered[i + r]) return true;
    }
  }
  return false;
}

// The terminal that really has focus: a terminal.show replacement, else the
// terminal itself. Never `agent`, which is the agent a block shows and stays set
// while another terminal has focus.
export const focusedTerminal = (f) => f?.shown ?? f?.terminal ?? null;

// The original draft as it may be stored, and whether the laid-out rows hold a
// secret the draft text did not show (then the job counts as holding secrets).
// The rows keep the person's line breaks, but a pattern that needs a space
// between keyword and value, or a value wrapped over a row, can slip past them.
// So no value found in either text, nor an 8-character piece of it, may remain:
// if one does, the redacted draft text is stored instead, and any piece still in
// it is blanked.
export function redactedOriginal(redactor, draftText, laid) {
  const squash = (v) => v.replace(/\s+/g, "");
  const fromDraft = findSecrets(draftText).map((m) => m.secret);
  const fromLaid = findSecrets(laid).map((m) => m.secret);
  const extra = fromLaid.some((v) => !fromDraft.some((d) => squash(d).includes(squash(v))));
  const pieces = [...fromDraft, ...fromLaid].flatMap((v) => v.split(/\s+/)).filter((w) => w.length >= 3)
    .flatMap((w) => (w.length <= 8 ? [w] : Array.from({ length: w.length - 7 }, (_, i) => w.slice(i, i + 8))));
  const leaks = (t) => pieces.some((p) => t.includes(p));
  let text = redactor.redact(laid);
  if (leaks(text)) text = redactor.redact(draftText);
  if (leaks(text)) {
    // One pass over the marked positions: replacing in a loop could match the
    // mark itself ("red" in "[redacted]") and never end.
    const hit = new Array(text.length).fill(false);
    for (const p of pieces) {
      for (let i = text.indexOf(p); i >= 0; i = text.indexOf(p, i + 1)) hit.fill(true, i, i + p.length);
    }
    let out = "";
    for (let i = 0; i < text.length; i++) {
      if (!hit[i]) out += text[i];
      else if (!hit[i - 1]) out += "[redacted]";
    }
    text = out;
  }
  return { text, extra };
}

export function createRedactor() {
  const secretValues = [];
  const indexBySecret = new Map();

  function placeholderFor(secret) {
    let n = indexBySecret.get(secret);
    if (n === undefined) {
      n = secretValues.length + 1;
      indexBySecret.set(secret, n);
      secretValues.push(secret);
    }
    return `[[SECRET_${n}]]`;
  }

  function redact(text) {
    if (typeof text !== "string") return text;
    const matches = findSecrets(text);
    if (matches.length === 0) return text;
    let out = "";
    let pos = 0;
    for (const m of matches) {
      out += text.slice(pos, m.start);
      out += placeholderFor(m.secret);
      pos = m.end;
    }
    out += text.slice(pos);
    return out;
  }

  // With a scope text, only the placeholders that appear in it come back: the
  // ones the model was given for the draft, never one from AGENTS.md.
  function restore(text, scope) {
    if (typeof text !== "string") return text;
    const allowed = typeof scope === "string" ? new Set(scope.match(/\[\[SECRET_\d+\]\]/g) ?? []) : null;
    return text.replace(/\[\[SECRET_(\d+)\]\]/g, (full, n) => {
      if (allowed && !allowed.has(full)) return full;
      const idx = Number(n);
      if (idx >= 1 && idx <= secretValues.length) return secretValues[idx - 1];
      return full;
    });
  }

  function count() {
    return secretValues.length;
  }

  function placeholders() {
    return secretValues.map((_, i) => `[[SECRET_${i + 1}]]`);
  }

  return { redact, restore, count, placeholders };
}

// ---------------------------------------------------------------------------
// buildMessage
// ---------------------------------------------------------------------------

// A field cannot close or forge one of the message's own blocks.
const neutralize = (s) => s.replace(/<(\/?)(repo|agents_md|draft)>/gi, "‹$1$2>");

export function buildMessage({ repo, agentsMd, draft }, { agentsMdChars = 4000, maxDraftChars = 8000 } = {}) {
  if (typeof draft !== "string") throw new TypeError("draft must be a string");
  if (draft.length > maxDraftChars) {
    throw new Error(`draft too long: ${draft.length} > ${maxDraftChars}`);
  }
  const excerpt = typeof agentsMd === "string" ? agentsMd.slice(0, agentsMdChars) : "";
  const repoName = typeof repo === "string" ? repo : "";
  return `<repo>${neutralize(repoName)}</repo>\n<agents_md>${neutralize(excerpt)}</agents_md>\n<draft>${neutralize(draft)}</draft>`;
}

// Redacts everything that leaves the machine, with one redactor, and builds the
// message. AGENTS.md is cut before redaction (bounding the regex work) with a
// margin for a secret straddling the cut, then to its cap after it. A draft or
// AGENTS.md carrying a placeholder of its own could not be told from ours.
export function prepareMessage(redactor, { repo, agentsMd, draft }, { agentsMdChars = 4000, maxDraftChars = 8000 } = {}) {
  if (draft.length > maxDraftChars) throw new Error(`draft too long: ${draft.length} > ${maxDraftChars}`);
  if (draft.includes("[[SECRET_")) throw new Error("draft contains a secret placeholder");
  const redactedDraft = redactor.redact(draft);
  const redactedAgents =
    typeof agentsMd === "string"
      ? redactor.redact(agentsMd.slice(0, agentsMdChars + 512).replaceAll("[[SECRET_", "[SECRET_")).slice(0, agentsMdChars)
      : "";
  const message = buildMessage(
    { repo: redactor.redact(typeof repo === "string" ? repo : ""), agentsMd: redactedAgents, draft: redactedDraft },
    { agentsMdChars, maxDraftChars },
  );
  return { message, redactedDraft, redactedAgents };
}

// A command's stdout with exactly one trailing newline removed: any other
// whitespace belongs to the name, so a path is never trimmed.
export const stripOneNewline = (s) => (typeof s === "string" && s.endsWith("\n") ? s.slice(0, -1) : s);

// AGENTS.md, only when it resolves (through symlinks) to a regular file inside
// the repo root, so a link cannot pull in a file from elsewhere.
export async function readAgentsMd({ exec, readTextFile }, root) {
  // realpath prints the path and one newline; any other whitespace belongs to the name.
  const exact = (r) => {
    if (r.code !== 0 || typeof r.stdout !== "string") return null;
    const path = stripOneNewline(r.stdout);
    return path === "" || path.includes("\n") ? null : path;
  };
  try {
    const [real, base] = await Promise.all([
      exec("realpath", ["-e", "--", `${root}/AGENTS.md`]),
      exec("realpath", ["-e", "--", root]),
    ]);
    const path = exact(real);
    const top = exact(base);
    if (!path || !top || !path.startsWith(top === "/" ? "/" : `${top}/`)) return null;
    if ((await exec("test", ["-f", path])).code !== 0) return null;
    return await readTextFile(path);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// sanitize
// ---------------------------------------------------------------------------

// Characters that hide or reorder text, or smuggle instructions (the tag block),
// in a preview or a paste. Keep this list identical in meaning to BAD_CONTROL in
// paste.py. U+FE00-FE0F are not listed: emoji need U+FE0F.
const HIDDEN = /[\u00ad\u034f\u061c\u180e\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\u206a-\u206f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/u;
const JOINER = /[\u200c\u200d]/;
// A joiner is real text only between two non-ASCII characters that are not
// hidden or joiners themselves (emoji sequences, Persian); anywhere else it hides.
const stray = (cps, i) => {
  const ch = cps[i];
  if (!JOINER.test(ch)) return HIDDEN.test(ch);
  const [p, n] = [cps[i - 1], cps[i + 1]];
  const plain = (c) => c !== undefined && c.codePointAt(0) > 127 && !HIDDEN.test(c) && !JOINER.test(c);
  return !(plain(p) && plain(n));
};
export const hasHiddenChars = (text) => typeof text === "string" && [...text].some((_, i, cps) => stray(cps, i));
const stripHidden = (text) => [...text].filter((_, i, cps) => !stray(cps, i)).join("");

export function sanitize(raw) {
  if (typeof raw !== "string") return "";
  let s = raw;
  s = s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  s = s.replace(/\x1b\[[0-9;:?]*[ -/]*[@-~]/g, "");
  s = s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  s = s.replace(/\x1b[ -/]*[@-~]/g, "");
  s = s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
  // bidi overrides and zero-width characters can hide or reorder text in the preview
  s = stripHidden(s);
  return s.trim();
}

// ---------------------------------------------------------------------------
// parseRewrite
// ---------------------------------------------------------------------------

function stripCodeFence(text) {
  const m = /^```[^\n]*\n([\s\S]*)\n```[ \t]*$/.exec(text);
  if (m) return m[1];
  return text;
}

export function parseRewrite(raw, draftLength) {
  const text = stripCodeFence(sanitize(raw));
  const openIdx = text.indexOf("<rewritten_prompt>");
  if (openIdx < 0) throw new Error("malformed: missing <rewritten_prompt> tag");
  if (text.indexOf("<rewritten_prompt>", openIdx + 1) >= 0) throw new Error("malformed: more than one <rewritten_prompt> block");
  const closeIdx = text.indexOf("</rewritten_prompt>");
  if (closeIdx < openIdx) throw new Error("malformed: missing </rewritten_prompt> tag");
  const prompt = text.slice(openIdx + "<rewritten_prompt>".length, closeIdx).trim();
  if (prompt === "") throw new Error("malformed: <rewritten_prompt> is empty");
  let changes = "";
  const chOpen = text.indexOf("<changes>");
  if (chOpen >= 0) {
    const chClose = text.indexOf("</changes>");
    if (chClose > chOpen) changes = text.slice(chOpen + "<changes>".length, chClose).trim().split("\n")[0].trim().slice(0, 300);
  }
  const maxLen = Math.max(4 * draftLength, 4000);
  if (prompt.length > maxLen) throw new Error(`too long: prompt is ${prompt.length} characters (max ${maxLen})`);
  return { prompt, changes };
}

// ---------------------------------------------------------------------------
// parseOpencode
// ---------------------------------------------------------------------------

// The model's last text, as one string. An error event after the last text
// means the run failed: it throws with the error's name, never its message.
export function parseOpencode(stdout) {
  let text = "";
  if (typeof stdout !== "string") return text;
  let textAt = -1;
  let errorAt = -1;
  let errorName = "";
  stdout.split("\n").forEach((line, i) => {
    if (!line.trim().startsWith("{")) return;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    if (ev?.type === "text" && typeof ev.part?.text === "string") {
      text = ev.part.text;
      textAt = i;
    } else if (ev?.type === "error") {
      const name = ev.error?.name ?? ev.error?.type;
      errorAt = i;
      errorName = typeof name === "string" && /^[A-Za-z0-9_.-]{1,60}$/.test(name) ? name : "unknown";
    }
  });
  if (errorAt > textAt) throw new Error(`opencode error: ${errorName}`);
  return text;
}

// ---------------------------------------------------------------------------
// missingLiterals / missingPlaceholders
// ---------------------------------------------------------------------------

// A whitespace token counts as a literal when it is a path/URL, a file with
// a file extension, a --flag, an @mention, a leading /command, a host:port,
// a version-like number, or an ALLCAPS error code.
function isLiteralToken(tok) {
  return (
    tok.includes("/") ||
    (/^[A-Za-z0-9._-]+$/.test(tok) && /\.[A-Za-z][A-Za-z0-9]*$/.test(tok)) ||
    /^--/.test(tok) ||
    /^@/.test(tok) ||
    /^\/(?!\/)/.test(tok) ||
    /^[^\s:]+:\d+$/.test(tok) ||
    /^\d+\.\d+\.\d+$/.test(tok) ||
    /^v\d+$/.test(tok) ||
    /^[A-Z]{5,}$/.test(tok)
  );
}

// Sentence punctuation around a token is not part of the literal.
function stripTokenPunct(tok) {
  let s = tok;
  while (s.length > 0 && "([\"¿¡".includes(s[0])) s = s.slice(1);
  while (s.length > 0 && ")]}\".,;:!?".includes(s[s.length - 1])) s = s.slice(0, -1);
  return s;
}

export function missingLiterals(draft, output) {
  if (typeof draft !== "string" || typeof output !== "string") return [];
  const found = [];
  const seen = new Set();
  const add = (pos, text) => {
    if (typeof text !== "string" || text === "") return;
    if (seen.has(text)) return;
    seen.add(text);
    found.push({ pos, text });
  };

  // backticked spans (the content between the backticks)
  const reBt = /`([^`]+)`/g;
  let m;
  while ((m = reBt.exec(draft)) !== null) add(m.index, m[1]);

  // whitespace tokens
  let pos = 0;
  for (const tok of draft.split(/(\s+)/)) {
    if (tok !== "" && !tok.startsWith("`") && !tok.endsWith("`")) {
      const bare = stripTokenPunct(tok);
      if (isLiteralToken(bare)) add(pos, bare);
    }
    pos += tok.length;
  }

  found.sort((a, b) => a.pos - b.pos || (a.text < b.text ? -1 : 1));
  return found.filter((f) => !output.includes(f.text)).map((f) => f.text);
}

// Rewrites are full of "e.g." and "and/or" pairs. Taking those for invented
// literals would hold nearly every rewrite back from automatic replacement. A
// pair that starts at a usual source folder still counts as a path.
const PATH_ROOTS = /^(?:src|lib|app|apps|bin|etc|usr|var|tmp|opt|home|test|tests|docs|mods|packages|scripts|config|public|internal|cmd|pkg|server|client|api)\//i;
function isProse(tok) {
  if (/^(?:e\.g|i\.e)$/i.test(tok)) return true;
  return /^[\p{L}-]+\/[\p{L}-]+$/u.test(tok) && !tok.startsWith("-") && !PATH_ROOTS.test(tok);
}

export function missingPlaceholders(input, output) {
  if (typeof input !== "string" || typeof output !== "string") return [];
  const found = [];
  const seen = new Set();
  const re = /\[\[SECRET_(\d+)\]\]/g;
  let m;
  while ((m = re.exec(input)) !== null) {
    const token = m[0];
    if (seen.has(token)) continue;
    seen.add(token);
    if (!output.includes(token)) found.push(token);
  }
  return found;
}

// Placeholders the output has that the input never had: the model made them up
// or took them from AGENTS.md, and restoring them would paste a secret the draft
// never held.
export function unknownPlaceholders(input, output) {
  if (typeof input !== "string" || typeof output !== "string") return [];
  const known = new Set(input.match(/\[\[SECRET_\d+\]\]/g) ?? []);
  return [...new Set(output.match(/\[\[SECRET_\d+\]\]/g) ?? [])].filter((token) => !known.has(token));
}

// What to tell the person about a rewrite, from the redacted texts only so no
// secret reaches the preview.
export function rewriteWarnings({ redactedDraft, redactedAgents, prompt }) {
  const warnings = [];
  const draftLabels = pastedTextLabels(redactedDraft);
  const promptLabels = pastedTextLabels(prompt);
  const rest = [...promptLabels];
  const missingLabels = [];
  for (const l of draftLabels) {
    const i = rest.indexOf(l);
    if (i >= 0) rest.splice(i, 1);
    else missingLabels.push(l);
  }
  if (missingLabels.length) warnings.push(`Pasted text missing from the rewrite: ${missingLabels.join(", ")}.`);
  if (rest.length) warnings.push(`Pasted text added or repeated by the rewrite: ${rest.join(", ")}.`);
  const secrets = new Set(redactedDraft.match(/\[\[SECRET_\d+\]\]/g) ?? []).size;
  if (secrets > 0) warnings.push(`${secrets} secret(s) were hidden from the model and will be restored on insert.`);
  const unknown = unknownPlaceholders(redactedDraft, prompt);
  if (unknown.length) warnings.push(`The rewrite added secret placeholders (${unknown.join(", ")}); Enter will refuse.`);
  const lostPlaceholders = missingPlaceholders(redactedDraft, prompt);
  if (lostPlaceholders.length) warnings.push(`Secret placeholder(s) missing from the rewrite: ${lostPlaceholders.join(", ")}.`);
  const lost = missingLiterals(stripLabels(redactedDraft), stripLabels(prompt));
  if (lost.length) warnings.push(`Not in the rewrite: ${lost.join(", ")}`);
  const added = missingLiterals(stripLabels(prompt), `${stripLabels(redactedDraft)}\n${stripLabels(redactedAgents ?? "")}`)
    .filter((text) => !isProse(text));
  if (added.length) warnings.push(`Added by the rewrite: ${added.join(", ")}`);
  return warnings;
}

// ---------------------------------------------------------------------------
// clearKeys
// ---------------------------------------------------------------------------

// Clears the composer wherever the cursor is, with no history or focus
// navigation: at each row, to its end, to its start, a backspace joining the row
// above and a delete joining the row below.
export function clearKeys(kind, rows) {
  if (kind !== "claude" && kind !== "codex" && kind !== "opencode") throw new Error(`unknown agent kind: ${kind}`);
  const keys = [];
  for (let i = 0; i < rows + 1; i++) {
    keys.push("ctrl-e", "ctrl-u", "backspace", "delete");
  }
  return keys;
}

// Raw input for paste.py. Clear and paste must be separate writes: the clear is
// ignored by Claude when it shares a write with the paste or comes in one long
// burst, so it is 7-byte frames, at least `rows + 1` and never fewer than 12.
export const CLEAR_FRAME = "\x05\x15\x7f\x1b[3~";
const PASTE_OPEN = "\x1b[200~";
const PASTE_CLOSE = "\x1b[201~";

export function clearChunks(kind, rows) {
  if (kind !== "claude" && kind !== "codex" && kind !== "opencode") throw new Error(`unknown agent kind: ${kind}`);
  return Array.from({ length: Math.max(12, rows + 1) }, () => CLEAR_FRAME);
}

// Inside a paste only \n and \t may be control characters: C0, DEL and C1 (a CR
// would submit, an ESC could end the paste) are refused.
const BAD_CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
export const hasControlBytes = (text) => typeof text === "string" && (BAD_CONTROL.test(text) || hasHiddenChars(text));

// One bracketed paste, one frame.
export function pasteChunks(text) {
  if (typeof text !== "string" || text === "") throw new TypeError("text must be a non-empty string");
  if (hasControlBytes(text)) throw new Error("control bytes are not allowed");
  return [PASTE_OPEN + text + PASTE_CLOSE];
}

// The only chunk forms paste.py accepts, checked again here before calling it.
export function isAllowedChunk(chunk) {
  if (chunk === CLEAR_FRAME) return true;
  return typeof chunk === "string" && chunk.startsWith(PASTE_OPEN) && chunk.endsWith(PASTE_CLOSE)
    && chunk.length > PASTE_OPEN.length + PASTE_CLOSE.length
    && !hasControlBytes(chunk.slice(PASTE_OPEN.length, -PASTE_CLOSE.length));
}

// UTF-8, then base64. The app's script engine has btoa but no TextEncoder, and
// encodeURIComponent throws on half a surrogate pair, so those are replaced.
export const toBase64 = (text) => btoa(encodeURIComponent(text.replace(/[\ud800-\udfff]/gu, "\ufffd"))
  .replace(/%([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))));

// The draft as the person typed it, rebuilt from the composer's raw rows: the
// prompt mark and the margin come off, blank rows and deeper indentation stay,
// and a row joins the one before it with a space only when its first word would
// not have fitted in `width` (a line that exactly filled the box may be joined).
export function layoutDraft(rows, kind, width) {
  const margin = kind === "opencode" ? 3 : 2;
  const strip = (row, i) => (kind === "opencode"
    ? row.replace(/^\s*┃ ? ?/, "")
    : i === 0 ? row.replace(/^\s*[❯›][ \u00a0]?/, "") : row.replace(/^ {1,2}/, "")).trimEnd();
  const lines = rows.map(strip);
  while (lines.length && lines[0] === "") lines.shift();
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  const room = (Number.isFinite(width) && width > 0 ? width : 80) - margin;
  const out = [];
  for (const line of lines) {
    const prev = out[out.length - 1];
    const word = line.split(" ")[0];
    if (prev && prev !== "" && line !== "" && !line.startsWith(" ") && prev.length + 1 + word.length > room) {
      out[out.length - 1] = `${prev} ${line}`;
    } else out.push(line);
  }
  return out.join("\n");
}

export function tempDirArgs(os) {
  // BSD mktemp appends its own random suffix to the -t prefix.
  const prefix = os === "darwin" || os === "macos";
  return ["-d", "-t", prefix ? "prompt-improver" : "prompt-improver.XXXXXXXXXX"];
}

// A private temp dir made by mktemp for one run.
export function isPrivateTempDir(path) {
  return typeof path === "string" && /^\/(?:[^\0\n]*\/)?prompt-improver\.[A-Za-z0-9]{10}$/.test(path) && !path.split("/").includes("..");
}

// A path mktemp may have made for a run, for removal: absolute, with its name.
export function removableTempDir(path) {
  return typeof path === "string" && path.startsWith("/") && !path.includes("\n") && /\/prompt-improver\.[A-Za-z0-9]{10}$/.test(path);
}

// Removes the runs' dirs left behind (a closed overlay can drop the task that
// would have cleaned up): the user's own, in the temp dir, a couple of minutes old.
// A live run is never swept: the age floor is its timeout plus a minute.
export function staleTempDirsCommand(parent, uid, timeoutMs) {
  const minutes = Math.max(2, Math.ceil(timeoutMs / 60000) + 1);
  return {
    command: "find",
    args: [
      parent, "-maxdepth", "1", "-type", "d",
      "-name", "prompt-improver." + "[A-Za-z0-9]".repeat(10),
      "-user", uid, "-mmin", `+${minutes}`, "-exec", "rm", "-rf", "--", "{}", "+",
    ],
  };
}

// The opencode binary to run. A version-manager shim breaks under the private
// XDG_CONFIG_HOME (it cannot find its own config), so a name is resolved to the
// real path with the normal environment first; `whichResult` is that exec result.
export function resolveOpencodeBin(setting, whichResult) {
  if (typeof setting === "string" && setting.startsWith("/")) return setting;
  if (whichResult?.code === 0) {
    const path = stripOneNewline(whichResult.stdout);
    if (typeof path === "string" && path.startsWith("/") && !path.includes("\n")) return path;
  }
  return setting;
}

// An opencode setting that is a command name or path: not empty, and no "=" (it
// would become an env assignment). Spaces are fine: it is one argv item.
export const validOpencodeSetting = (v) => typeof v === "string" && v.trim() !== "" && !v.includes("=");

// The Vertex project and location from opencode's config text: the google-vertex
// provider options. Anything missing or invalid leaves that value empty; never throws.
export function vertexFromOpencodeConfig(text) {
  const out = { project: "", location: "" };
  if (typeof text !== "string") return out;
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    return out;
  }
  const options = config?.provider?.["google-vertex"]?.options;
  if (typeof options !== "object" || options === null || Array.isArray(options)) return out;
  if (typeof options.project === "string") out.project = options.project.trim();
  if (typeof options.location === "string") out.location = options.location.trim();
  return out;
}

// The Ollama provider block from opencode.json, narrowed to the one model and
// the fields opencode needs. Returns null when the block is missing or unsafe.
export function ollamaConfig(text, model) {
  if (typeof text !== "string" || typeof model !== "string" || !model) return null;
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    return null;
  }
  const p = config?.provider?.ollama;
  if (!p || typeof p !== "object" || Array.isArray(p)) return null;
  if (p.npm !== "@ai-sdk/openai-compatible") return null;
  const baseURL = typeof p.options?.baseURL === "string" ? p.options.baseURL.trim() : "";
  let u;
  try {
    u = new URL(baseURL);
  } catch {
    return null;
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return null;
  const models = p.models;
  if (!models || typeof models !== "object" || Array.isArray(models) || !Object.hasOwn(models, model)) return null;
  const entry = models[model];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const kept = {};
  if (typeof entry.id === "string" && entry.id) kept.id = entry.id;
  if (typeof entry.name === "string" && entry.name) kept.name = entry.name;
  if (entry.limit && typeof entry.limit === "object" && !Array.isArray(entry.limit)) {
    const limit = {};
    for (const k of ["context", "input", "output"]) {
      if (Number.isFinite(entry.limit[k])) limit[k] = entry.limit[k];
    }
    if (Object.keys(limit).length > 0) kept.limit = limit;
  }
  const out = { npm: p.npm, options: { baseURL }, models: Object.fromEntries([[model, kept]]) };
  if (typeof p.name === "string" && p.name) out.name = p.name;
  return { baseURL, content: JSON.stringify({ provider: { ollama: out } }) };
}

// The first non-empty stderr line, for the error message: cleaned, secrets
// replaced, capped.
export function stderrNote(stderr) {
  if (typeof stderr !== "string") return "";
  const line = (sanitize(stderr).split("\n").find((l) => l.trim() !== "") ?? "").trim();
  let out = "";
  let at = 0;
  for (const m of findSecrets(line)) {
    out += line.slice(at, m.start) + "[redacted]";
    at = m.end;
  }
  return (out + line.slice(at)).slice(0, 200);
}

// ---------------------------------------------------------------------------
// Machine config and model choice
// ---------------------------------------------------------------------------

export const CLAUDE_DEFAULT_MODEL = "claude-sonnet-5-5";

export const MODEL_CHOICES = Object.freeze([
  Object.freeze({ backend: "opencode", model: "google-vertex/gemini-4-neon" }),
  Object.freeze({ backend: "opencode", model: "openrouter/deepseek/deepseek-v4.1-flash" }),
  Object.freeze({ backend: "claude", model: "claude-sonnet-5-5" }),
  Object.freeze({ backend: "codex", model: "" }),
]);

export function modelLabel({ backend, model }) {
  if (backend === "codex") return model ? `Codex (ChatGPT) · ${model}` : "Codex (ChatGPT)";
  if (backend === "claude") return model ? `Claude · ${model}` : "Claude";
  return typeof model === "string" && model ? model : "opencode";
}

const OPENCODE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]*\/[A-Za-z0-9][A-Za-z0-9._:@/-]*(?:#[A-Za-z0-9._-]+)?$/;
const LOCAL_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function validModel(backend, model) {
  if (typeof model !== "string" || model === "" || model.length > 200) return false;
  if (backend === "opencode") return OPENCODE_MODEL_RE.test(model);
  if (backend === "codex" || backend === "claude") return LOCAL_MODEL_RE.test(model);
  return false;
}

// Machine opt-in beside the mod: backend, model, how a finished rewrite is applied,
// and how many history entries are kept on disk.
export function parseMachineConfig(text) {
  const out = { backend: "opencode", model: "", replace: "auto", history: 50 };
  if (text === null || text === undefined) return out;
  const invalid = (why = "invalid prompt-improver.json") => new Error(`${why}: expected backend, model, replace and history`);
  if (typeof text !== "string") throw invalid();
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    throw invalid();
  }
  if (typeof config !== "object" || config === null || Array.isArray(config)) throw invalid();
  for (const key of Object.keys(config)) {
    if (!["backend", "model", "replace", "history"].includes(key)) throw invalid(`invalid prompt-improver.json: unknown key ${key}`);
  }
  if ("backend" in config) {
    if (config.backend !== "opencode" && config.backend !== "codex" && config.backend !== "claude") throw invalid();
    out.backend = config.backend;
  }
  if ("replace" in config) {
    if (config.replace !== "auto" && config.replace !== "confirm") throw invalid();
    out.replace = config.replace;
  }
  if ("history" in config) {
    if (!Number.isInteger(config.history) || config.history < 0 || config.history > 500) throw invalid();
    out.history = config.history;
  }
  if ("model" in config) {
    if (config.model === "") {
      out.model = "";
    } else {
      if (!validModel(out.backend, config.model)) throw invalid();
      out.model = config.model;
    }
  }
  return out;
}

// The prompt-rewriter.md body after its front matter, used as developer text.
export function rewriteInstructions(markdown) {
  if (typeof markdown !== "string") throw new Error("prompt-rewriter instructions are missing");
  const text = markdown.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  let body = text;
  if (text.startsWith("---")) {
    if (!text.startsWith("---\n")) throw new Error("prompt-rewriter instructions front matter is malformed");
    const match = /^---\n[\s\S]*?\n---[ \t]*(?:\n|$)/.exec(text);
    if (!match) throw new Error("prompt-rewriter instructions front matter is malformed");
    body = text.slice(match[0].length);
  }
  const out = body.trim();
  if (!out) throw new Error("prompt-rewriter instructions are empty");
  return out;
}

// Environment sanitization shared by the codex login-status check and exec.
const CODEX_UNSET_ENV = [
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "OPENAI_ACCESS_TOKEN",
  "OPENAI_BASE_URL",
  "CODEX_ACCESS_TOKEN",
  "OPENAI_IDENTITY_TOKEN_FILE",
  "OPENAI_IDENTITY_TOKEN_SOURCE",
  "OPENAI_FEDERATION_RULE_ID",
  "OPENAI_WORKLOAD_IDENTITY_CONTEXT",
];

function codexEnvCommand(bin, rest) {
  const args = [];
  for (const name of CODEX_UNSET_ENV) args.push("-u", name);
  args.push(bin, ...rest);
  return { command: "env", args };
}

// Installed codex login status with the same sanitized env, no forced login.
export function codexLoginStatusCommand({ bin = "codex" } = {}) {
  return codexEnvCommand(bin, ["login", "status"]);
}

// Success only on exit 0 with the exact sanitized line in stdout or stderr.
export function codexLoginStatusOk(result) {
  if (!result || result.code !== 0) return false;
  for (const stream of [result.stdout, result.stderr]) {
    if (typeof stream !== "string") continue;
    const lines = sanitize(stream).split("\n").map((line) => line.trim());
    if (lines.includes("Logged in using ChatGPT")) return true;
  }
  return false;
}

// Installed codex exec with API-key/identity env and user config ignored, ChatGPT
// login forced and tools disabled. The prompt is one argv item after `--`.
export function codexCommand({ bin = "codex", message, instructions, model = "" }) {
  if (typeof message !== "string" || message.trim() === "") throw new TypeError("message is required");
  if (typeof instructions !== "string" || instructions.trim() === "") throw new TypeError("instructions are required");
  const rest = [
    "exec",
    "--ignore-user-config",
    "--ephemeral",
    "--no-subagents",
    "--sandbox", "read-only",
    "--skip-git-repo-check",
  ];
  for (const c of [
    'model_reasoning_effort="low"',
    'forced_login_method="chatgpt"',
    `developer_instructions=${JSON.stringify(instructions)}`,
    'web_search="disabled"',
    "project_doc_max_bytes=0",
  ]) {
    rest.push("-c", c);
  }
  for (const feature of [
    "shell_tool", "apps", "browser_use", "computer_use", "plugins", "hooks", "image_generation",
  ]) {
    rest.push("--disable", feature);
  }
  rest.push("--json");
  if (typeof model === "string" && model) rest.push("-m", model);
  rest.push("--", message);
  return codexEnvCommand(bin, rest);
}

// Final agent_message only after turn.completed; errors never echo stream text.
export function parseCodex(stdout) {
  const fail = (code) => { throw new Error(`codex error: ${code}`); };
  if (typeof stdout !== "string") fail("incomplete stream");
  let text = "";
  let completed = false;
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    if (completed) fail("unexpected event after completion");
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      fail("invalid event");
    }
    if (!ev || typeof ev !== "object" || Array.isArray(ev) || typeof ev.type !== "string") fail("invalid event");
    if (ev.type === "thread.started" || ev.type === "turn.started") continue;
    if (ev.type === "error") fail("stream error");
    if (ev.type === "turn.failed") fail("turn failed");
    if (ev.type === "turn.completed") {
      completed = true;
      continue;
    }
    if (ev.type === "item.started" || ev.type === "item.updated" || ev.type === "item.completed") {
      const item = ev.item;
      if (!item || typeof item !== "object" || Array.isArray(item)) fail("invalid item");
      if (item.type === "reasoning") continue;
      if (item.type !== "agent_message") fail("unexpected item event");
      if (ev.type === "item.completed") {
        const phase = item.phase;
        if (phase !== undefined && phase !== "final_answer" && phase !== "commentary") {
          fail("unexpected agent message phase");
        }
        if (phase === "commentary") continue;
        if (typeof item.text !== "string") fail("invalid item");
        text = item.text;
      }
      continue;
    }
    fail("unexpected event");
  }
  if (!completed) fail("incomplete stream");
  if (text.trim() === "") fail("missing final message");
  return text;
}

// ---------------------------------------------------------------------------
// Opt-in claude backend
// ---------------------------------------------------------------------------

const CLAUDE_UNSET_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
];

export function claudeEnvCommand(bin, rest) {
  const args = [];
  for (const name of CLAUDE_UNSET_ENV) args.push("-u", name);
  // `--effort low` still thinks on ambiguous drafts; a rewrite has to be fast.
  args.push("MAX_THINKING_TOKENS=0", bin, ...rest);
  return { command: "env", args };
}

export function claudeLoginStatusCommand({ bin = "claude" } = {}) {
  return claudeEnvCommand(bin, ["auth", "status", "--json"]);
}

export function claudeLoginStatusOk(result) {
  if (!result || result.code !== 0 || typeof result.stdout !== "string") return false;
  try {
    const v = JSON.parse(result.stdout);
    return Boolean(v) && typeof v === "object" && !Array.isArray(v)
      && v.loggedIn === true && v.authMethod === "claude.ai" && v.apiProvider === "firstParty";
  } catch {
    return false;
  }
}

export function claudeCommand({ bin = "claude", message, instructions, model = CLAUDE_DEFAULT_MODEL }) {
  if (typeof message !== "string" || message.trim() === "") throw new TypeError("message is required");
  if (typeof instructions !== "string" || instructions.trim() === "") throw new TypeError("instructions are required");
  if (typeof model !== "string" || model.trim() === "") throw new TypeError("model is required");
  return claudeEnvCommand(bin, [
    "-p",
    "--safe-mode",
    "--tools", "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--no-chrome",
    "--permission-prompts", "none",
    "--effort", "low",
    "--output-format", "json",
    "--model", model,
    "--system-prompt", instructions,
    "--",
    message,
  ]);
}

export function parseClaude(stdout) {
  const fail = (code) => { throw new Error(`claude error: ${code}`); };
  if (typeof stdout !== "string") fail("invalid response");
  let v;
  try {
    v = JSON.parse(stdout);
  } catch {
    fail("invalid response");
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) fail("invalid response");
  if (v.type !== "result") fail("unexpected response");
  if (v.subtype !== "success" || v.is_error !== false) fail("not successful");
  if (v.permission_denials !== undefined) {
    if (!Array.isArray(v.permission_denials) || v.permission_denials.length !== 0) fail("permission denied");
  }
  if (typeof v.result !== "string" || v.result.trim() === "") fail("missing result");
  return v.result;
}

// opencode runs with a private config (XDG_CONFIG_HOME) and a private, throwaway
// data dir. db selects the auth database: :memory: (default) or a file inside
// the temp dir when a stored provider key is copied in. `env` adds NAME=VALUE
// pairs (Vertex project/location, or OPENCODE_CONFIG_CONTENT for Ollama).
export function opencodeEnv({ rewriterDir, dataDir, db = ":memory:", env: extra = {} }) {
  if (typeof dataDir !== "string" || dataDir === "") throw new TypeError("dataDir is required");
  const env = [
    "-u", "OPENCODE_CONFIG",
    "-u", "OPENCODE_CONFIG_DIR",
    "-u", "OPENCODE_CONFIG_CONTENT",
    "-u", "OPENCODE_CLI_CONFIG_CONTENT",
    `XDG_CONFIG_HOME=${rewriterDir}/.xdg`,
    `XDG_DATA_HOME=${dataDir}`,
    `OPENCODE_DB=${db}`,
    "OPENCODE_DISABLE_CLAUDE_CODE=1",
    "OPENCODE_DISABLE_PROJECT_CONFIG=1",
    "OPENCODE_CONFIG_PROJECT_DISABLE=1",
  ];
  // GNU env stops option parsing at the first NAME=VALUE, so these follow the -u pairs.
  for (const [name, value] of Object.entries(extra ?? {})) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(name) || typeof value !== "string" || value.trim() === "") continue;
    if (env.some((a) => a.startsWith(`${name}=`))) continue;
    env.push(`${name}=${value.trim()}`);
  }
  return env;
}

export function opencodeCommand({ rewriterDir, dataDir, model, message, bin = "opencode", env: extra = {}, db = ":memory:" }) {
  const env = opencodeEnv({ rewriterDir, dataDir, db, env: extra });
  const args = env.concat([
    bin,
    "run",
    "--standalone",
    "--agent", "prompt-rewriter",
    "--title", "prompt-improver",
    "-m", model,
    "--format", "json",
    message,
  ]);
  return { command: "env", args };
}
