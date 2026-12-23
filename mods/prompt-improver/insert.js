// Puts a rewrite into an agent's composer: the host calls are injected so the
// sequence can be tested with fakes. It never sends Enter, and it never pastes
// into anything that is not that agent's composer.

import { focusedTerminal, clearChunks, clearKeys, hasPasteChip, pasteChips, pasteChunks, pastedTextLabels } from "./improver.js";

const FOCUS_MS = 80;
const POLL_MS = 100;
const CLIP_MS = 80;
const CLEAR_TRIES = 15;
const CLIP_TRIES = 10;
const PASTE_TRIES = 30;
const HEAD_CHARS = 40;
const COLLAPSED_MSG = "The rewrite stayed collapsed in the composer. Clear it: if you send it, its pasted text is lost.";
// A background replacement starts nothing new after this. The longest tail is one
// helper call already running (10 s), stillCleared (2 reads, about 4 s) and one
// restore send (10 s): about 70 s in all, under jobs.js APPLY_LIMIT_MS (90 s), so
// an expired job never has a replacement still running that Insert could overlap.
export const DEADLINE_MS = 45000;

const failure = (message) => ({ ok: false, message });
const strip = (s) => String(s).replace(/\s+/g, "");

// A long paste scrolls: what shows must then be a piece of the prompt.
const showsPieceOf = (composer, stripped) => {
  const shown = strip(composer.text ?? "");
  return Boolean(composer.clipped) && shown.length >= 8 && stripped.includes(shown);
};

const onlyChip = (c) => {
  const chips = pasteChips(c?.text ?? "");
  return chips.length === 1 && String(c?.text ?? "").replace(chips[0], "").trim() === "";
};

// Terminal columns of a line: CJK, fullwidth and emoji take two.
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u;
export const columns = (line) => [...line].reduce((n, ch) => n + (WIDE.test(ch) ? 2 : 1), 0);
// Rows a text may take in a composer this wide, rounded up.
export const rowsOf = (text, width = 80) =>
  text.split("\n").reduce((n, line) => n + 1 + Math.floor(columns(line) / Math.max(20, width * 0.75)), 0);
const MAX_ROWS = 198; // paste.py takes 200 chunks

const WORD = /[\p{L}\p{N}_]{3,}/gu;
const words = (t) => new Set(String(t).toLowerCase().match(WORD) ?? []);

// Cleared: a placeholder counts unless the draft holds it verbatim. Other text
// left in the composer is a leftover of the draft when it is a piece of it or
// shares a word with it; text that shares neither is ghost text.
function isCleared(composer, draftText) {
  if (!composer) return false;
  if (composer.empty && composer.placeholder === undefined) return true;
  if (composer.placeholder !== undefined) return !strip(draftText).includes(strip(composer.placeholder));
  if (hasPasteChip(composer.text) || strip(draftText).includes(strip(composer.text))) return false;
  const mine = words(draftText);
  return ![...words(composer.text)].some((w) => mine.has(w));
}

// deps: { run(name, args), focused(), readScreen(terminal), readClipboard(),
//         writeClipboard(text), sleep(ms), extract(kind, screen), aborted() }
// where extract is improver.js's readComposer and aborted says the person
// pressed Esc. `hasSecrets` says the prompt holds restored secrets, which must
// never be left on the clipboard. Resolves { ok: true } or { ok: false, message }.
// A prompt without secrets stays on the clipboard when the insert fails, and the
// old clipboard comes back only once the paste shows.
export async function insertRewrite(deps, { terminal, kind, draft, prompt, hasSecrets = false }) {
  const { run, focused, readScreen, readClipboard, writeClipboard, sleep, extract, aborted = () => false } = deps;
  const composer = async () => extract(kind, await readScreen(terminal));
  const focusOk = () => focusedTerminal(focused()) === terminal;
  let saved;
  let touched = false;
  const abandon = (message) => {
    if (hasSecrets) {
      if (touched) {
        try {
          writeClipboard(saved ?? "");
        } catch {
          return failure(`${message} Could not restore your clipboard; it may still hold the rewrite with secrets.`);
        }
      }
      return failure(`${message} The rewrite holds secrets, so it was not left on the clipboard; run it again.`);
    }
    try {
      writeClipboard(prompt);
      return failure(`${message} The rewrite is on your clipboard.`);
    } catch {
      return failure(`${message} The rewrite could not be copied to the clipboard.`);
    }
  };

  if (aborted()) return failure("Cancelled; nothing was changed.");
  const before = await composer();
  if (!before || before.empty || before.text !== draft.text) {
    return failure("The draft changed. Close this and run it again.");
  }
  run("pane.focus", { terminal });
  await sleep(FOCUS_MS);
  if (!focusOk()) return failure("Could not focus the agent's terminal; nothing was sent.");
  if (aborted()) return failure("Cancelled; nothing was changed.");

  try {
    const original = before.text;
    for (const keys of clearKeys(kind, before.rows.length)) run("terminal.send_key", { keys, terminal });
    let cleared = null;
    for (let i = 0; i < CLEAR_TRIES; i++) {
      await sleep(POLL_MS);
      if (aborted()) return abandon("Cancelled while clearing the composer; it may be partly cleared.");
      cleared = await composer();
      if (isCleared(cleared, original)) break;
    }
    if (!isCleared(cleared, original)) return abandon("Could not clear the composer. Nothing was pasted.");

    run("pane.focus", { terminal });
    await sleep(FOCUS_MS);
    const again = await composer();
    if (!isCleared(again, original)) return abandon("Could not clear the composer. Nothing was pasted.");
    if (!focusOk()) return abandon("The terminal lost focus. Nothing was pasted.");
    if (aborted()) return abandon("Cancelled.");
    saved = readClipboard();
    touched = true;
    writeClipboard(prompt);
    let synced = false;
    for (let i = 0; i < CLIP_TRIES; i++) {
      await sleep(CLIP_MS);
      if (aborted()) return abandon("Cancelled.");
      if (readClipboard() === prompt) {
        synced = true;
        break;
      }
    }
    if (!synced) {
      return hasSecrets
        ? abandon("Could not update the clipboard. Nothing was pasted.")
        : failure("Could not update the clipboard. Nothing was pasted.");
    }
    // No await from here to the paste: the focus checked is the focus pasted into.
    if (!focusOk()) return abandon("The terminal lost focus. Nothing was pasted.");
    if (aborted()) return abandon("Cancelled.");
    run("terminal.paste");

    const head = strip(prompt).slice(0, HEAD_CHARS);
    const chipCount = (c) => (c.empty ? 0 : pasteChips(c.text).length);
    const chipsBefore = chipCount(again);
    const hasLabel = pastedTextLabels(prompt).length > 0;
    let expanded = false;
    // No abort check from here: once pasted, the loop runs out so the clipboard
    // is restored and the message is true.
    for (let i = 0; i < PASTE_TRIES; i++) {
      await sleep(POLL_MS);
      const now = await composer();
      if (!now || now.empty) continue;
      if (hasLabel && onlyChip(now)) {
        if (!expanded) {
          expanded = true;
          if (!focusOk() || readClipboard() !== prompt) return abandon(COLLAPSED_MSG);
          run("terminal.paste");
        }
        continue;
      }
      const seen = strip(now.text).includes(head) || showsPieceOf(now, strip(prompt)) || (!hasLabel && chipCount(now) > chipsBefore);
      if (!seen) continue;
      // The paste worked; a clipboard that will not restore does not undo it.
      for (let t = 0; t < 2; t++) {
        try {
          writeClipboard(saved ?? "");
          return { ok: true };
        } catch {}
      }
      if (!hasSecrets) return { ok: true };
      try {
        writeClipboard("");
      } catch {}
      return failure("Inserted. Could not restore your clipboard; it may still hold the rewrite with secrets.");
    }
    if (hasLabel && expanded) return abandon(COLLAPSED_MSG);
    return abandon("The paste was not seen in the composer.");
  } catch {
    return abandon("Inserting failed.");
  }
}

// Background replace through the framed helper: no focus, no clipboard, never
// Enter. deps: { readScreen(terminal), extract, send(terminal, chunks) ->
// Promise<boolean>, sleep(ms), aborted() }. draft = { text, layout? }: the
// composer text that must still be there (empty: the composer must be empty and
// nothing is cleared) and the draft with its line breaks, for putting it back.
// Resolves { ok, message, snapshot?, exact?, cleared?, changed? }. The clear goes
// out once: sending it again could erase what a person types meanwhile.
export async function replaceInBackground(deps, { terminal, kind, draft, prompt }) {
  const { readScreen, extract, send, sleep, aborted = () => false, sameKind = () => true, now: tick = Date.now } = deps;
  const started = tick();
  const late = () => tick() - started > DEADLINE_MS;
  const composer = async () => extract(kind, await readScreen(terminal));
  const original = draft?.text ?? "";
  const stripPrompt = strip(prompt);
  const head = stripPrompt.slice(0, HEAD_CHARS);
  const sig = (c) => JSON.stringify([c.empty ?? false, c.placeholder ?? null, c.text ?? null, c.rows?.length ?? 0]);
  const doubled = (c) => {
    const s = strip(c.text ?? "");
    if (stripPrompt.length >= 8) {
      const first = s.indexOf(stripPrompt);
      return first >= 0 && s.indexOf(stripPrompt, first + stripPrompt.length) >= 0;
    }
    return head !== "" && s.indexOf(head + head) >= 0;
  };
  const hasLabel = pastedTextLabels(prompt).length > 0;
  const result = (ok, message, extra = {}) => ({ ok, message, ...extra });

  // One clear, then reads until two identical ones show it cleared.
  async function clear(rows, text) {
    if (late()) return false;
    if (!(await send(terminal, clearChunks(kind, rows)))) return false;
    let prev = null;
    for (let i = 0; i < CLEAR_TRIES; i++) {
      await sleep(POLL_MS);
      if (aborted() || late()) return false;
      const c = await composer();
      if (!c || !isCleared(c, text)) {
        prev = null;
        continue;
      }
      if (prev && sig(prev) === sig(c)) return true;
      prev = c;
    }
    return false;
  }

  // Both texts are checked before anything is cleared: the original goes back
  // through the same filter.
  let paste;
  try {
    paste = pasteChunks(prompt);
    if (original) pasteChunks(draft.layout ?? original);
  } catch {
    return result(false, "The text holds characters that cannot be pasted safely; nothing was sent.", { cleared: false });
  }
  if (aborted()) return result(false, "Cancelled; nothing was changed.", { cleared: false });
  const before = await composer();
  const changed = original ? !before || before.empty || before.text !== original : !before || !before.empty;
  if (changed) return result(false, "The draft changed, so nothing was replaced.", { cleared: false, changed: true });
  if (!sameKind()) return result(false, `That terminal no longer runs ${kind}; nothing was changed.`, { cleared: false, stale: true });

  // Undo of a long rewrite: hidden rows must be cleared too.
  const rows = before.clipped
    ? Math.min(MAX_ROWS, Math.max(before.rows.length, rowsOf(draft.layout ?? original, before.width)))
    : before.rows?.length ?? 1;
  if (original && !(await clear(rows, original))) {
    return result(false, "Could not confirm that the composer was cleared; nothing more was sent.", { cleared: false });
  }
  // A failed send may still have landed (paste.py can fail after its frame went
  // out), so the original goes back only if two reads still show it cleared.
  const stillCleared = async () => {
    let prev = null;
    for (let i = 0; i < 2; i++) {
      await sleep(POLL_MS);
      const c = await composer();
      if (!c || !c.empty || !isCleared(c, original) || (prev && sig(prev) !== sig(c))) return false;
      prev = c;
    }
    return true;
  };
  const restore = async (why, sent = true) => {
    if (sent && original && !(await stillCleared())) {
      return result(false, `${why} The composer state could not be confirmed; nothing more was sent.`, { cleared: false });
    }
    let back = false;
    let collapsed = false;
    if (original) {
      const restoreText = draft.layout ?? original;
      try {
        back = await send(terminal, pasteChunks(restoreText));
      } catch {}
      if (back && pastedTextLabels(restoreText).length > 0) {
        let expanded = false;
        for (let i = 0; i < PASTE_TRIES && !late(); i++) {
          await sleep(POLL_MS);
          const now = await composer();
          if (!now || now.empty) continue;
          if (onlyChip(now)) {
            collapsed = true;
            if (!expanded) {
              expanded = true;
              try { if (!(await send(terminal, pasteChunks(restoreText)))) break; } catch { break; }
            }
            continue;
          }
          collapsed = false;
          break;
        }
      }
    }
    const tail = !original
      ? "The text could not be inserted."
      : back
        ? (collapsed ? "The original draft is collapsed, so its pasted text would be lost if you send it." : "The original draft was put back.")
        : "The original draft could not be put back.";
    return result(false, `${why} ${tail}`, { cleared: true });
  };
  if (aborted()) return restore("Cancelled.", false);
  if (late()) return restore("Took too long.", false);
  if (!(await send(terminal, paste))) return restore("Could not send the rewrite.");

  let last = null;
  let expanded = false;
  let repaired = false;
  for (let i = 0; i < PASTE_TRIES && !late(); i++) {
    await sleep(POLL_MS);
    const now = await composer();
    if (!now || now.empty) continue;
    last = now;
    if (doubled(now)) {
      if (kind === "codex" || repaired) {
        return result(false, "The paste appeared twice in the composer; nothing more was sent.", { cleared: true, exact: false, snapshot: now });
      }
      repaired = expanded = true; // the repaired paste is left as it shows
      if (!(await clear(now.rows?.length ?? 1, now.text))) {
        return result(false, "Could not confirm that the composer was cleared; nothing more was sent.", { cleared: false, snapshot: now });
      }
      if (!(await send(terminal, paste))) return restore("Could not send the rewrite again.");
      continue;
    }
    if (onlyChip(now)) {
      // A pasted chip shows its text when the same text is pasted again.
      if (!expanded && kind !== "codex" && !late()) {
        expanded = true;
        if (!(await send(terminal, paste))) {
          if (hasLabel) return result(false, COLLAPSED_MSG, { cleared: true, exact: false, snapshot: now });
          return result(true, "Inserted as a pasted chip.", { cleared: true, exact: false, snapshot: now });
        }
      }
      continue;
    }
    if (strip(now.text).includes(head)) {
      return result(true, "Inserted.", { cleared: true, exact: strip(now.text).includes(stripPrompt), snapshot: now });
    }
    if (showsPieceOf(now, stripPrompt)) {
      return result(true, "Inserted.", { cleared: true, exact: false, snapshot: now });
    }
  }
  if (last && onlyChip(last)) {
    if (hasLabel) return result(false, COLLAPSED_MSG, { cleared: true, exact: false, snapshot: last });
    return result(true, "Inserted as a pasted chip.", { cleared: true, exact: false, snapshot: last });
  }
  return result(false, "The paste was not seen in the composer; nothing more was sent.", { cleared: true, exact: false, snapshot: last });
}
