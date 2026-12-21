// Puts a rewrite into an agent's composer: the host calls are injected so the
// sequence can be tested with fakes. It never sends Enter, and it never pastes
// into anything that is not that agent's composer.

import { clearKeys, hasPasteChip, pasteChips } from "./improver.js";

const FOCUS_MS = 80;
const POLL_MS = 100;
const CLIP_MS = 80;
const CLEAR_TRIES = 15;
const CLIP_TRIES = 10;
const PASTE_TRIES = 30;
const HEAD_CHARS = 40;

const failure = (message) => ({ ok: false, message });
const strip = (s) => String(s).replace(/\s+/g, "");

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
//         writeClipboard(text), sleep(ms), extract(kind, screen), aborted() } where
// extract is improver.js's readComposer and aborted says the person pressed Esc. `hasSecrets` says the prompt holds restored
// secrets, which must never be left on the clipboard. Resolves { ok: true } or
// { ok: false, message }. A prompt without secrets stays on the clipboard when
// the insert fails, and the old clipboard comes back only once the paste shows.
export async function insertRewrite(deps, { terminal, kind, draft, prompt, hasSecrets = false }) {
  const { run, focused, readScreen, readClipboard, writeClipboard, sleep, extract, aborted = () => false } = deps;
  const composer = async () => extract(kind, await readScreen(terminal));
  const focusOk = () => {
    const f = focused();
    return f?.terminal === terminal && (f.shown == null || f.shown === terminal);
  };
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
    // No abort check from here: once pasted, the loop runs out so the clipboard
    // is restored and the message is true.
    for (let i = 0; i < PASTE_TRIES; i++) {
      await sleep(POLL_MS);
      const now = await composer();
      if (!now || now.empty) continue;
      if (strip(now.text).includes(head) || chipCount(now) > chipsBefore) {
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
    }
    return abandon("The paste was not seen in the composer.");
  } catch {
    return abandon("Inserting failed.");
  }
}
