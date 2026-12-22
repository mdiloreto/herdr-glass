// Prompt improver. One View, by props: {view:"indicator"} is the floating block
// and the only runner of background jobs, {view:"history"} the Prompts panel,
// {job} one job's preview, and otherwise the overlay opened by the shortcut.
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  theme, exec, run, checking, focused, agents, closeOverlay, props, openOverlay,
} from "herdr";
import {
  agentKind, readComposer, unknownPlaceholders, isAllowedChunk, toBase64, parseMachineConfig, focusedTerminal,
  modelLabel, MODEL_CHOICES,
} from "./improver.js";
import { insertRewrite, replaceInBackground } from "./insert.js";
import { store, settleJob, undoJob, insertJob, settleOwned, expireJobs, holdReason, canUndo, canInsert, originalPreview, entryNotes } from "./jobs.js";
import {
  DEFAULTS, ownDir, loadSettings, loadBackend, saveChoice, baseName, isRemote, readScreen, rewriteDraft,
} from "./rewrite.js";

const SHOW_MS = 20000;
const BEAT_MS = 200;
const MAX_ROWS = 5;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const STATE_LABEL = {
  running: "Improving", applying: "Inserting", applied: "Replaced", ready: "Ready",
  error: "Error", cancelled: "Cancelled", undone: "Undone", dismissed: "Dismissed",
};

// Every background write goes through paste.py, which takes only these chunks.
async function sendChunks(terminal, chunks) {
  if (!chunks.length || !chunks.every(isAllowedChunk)) return false;
  const args = ["-I", `${ownDir()}/paste.py`, terminal, ...chunks.map(toBase64)];
  const r = await exec("python3", args, { timeout: 10000 }).catch(() => null);
  return r?.code === 0 && String(r.stdout).trim() === "ok";
}

async function helperAvailable() {
  const script = "import os,sys;sys.exit(0 if os.path.isfile(sys.argv[1]) else 1)";
  const r = await exec("python3", ["-I", "-c", script, `${ownDir()}/paste.py`], { timeout: 5000 }).catch(() => null);
  return r?.code === 0;
}

// The terminal that has focus, or why it cannot be improved.
function resolveTarget() {
  const f = focused();
  const terminal = focusedTerminal(f);
  if (!terminal) return { error: "No terminal is focused." };
  const agent = agents().find((a) => a.address === terminal);
  if (isRemote(terminal, agent)) return { error: "Prompt improver works on local agents only." };
  const kind = agentKind(agent?.app) ?? agentKind(agent?.program?.key);
  if (!kind) return { error: "The focused terminal is not running Claude Code, Codex or OpenCode." };
  return { terminal, kind, cwd: (terminal === f.terminal && !f.shown ? f.cwd : null) ?? agent?.cwd ?? null };
}

// What replaceInBackground reads and writes, with one task's cx.
const backgroundDeps = (cx, terminal, kind, aborted = () => false) => ({
  readScreen: (t) => readScreen(cx, t),
  extract: readComposer,
  send: sendChunks,
  sleep: (ms) => cx.sleep(ms),
  aborted,
  // The terminal may have been closed or reused since the job was made.
  sameKind: () => {
    const agent = agents().find((a) => a.address === terminal);
    return (agentKind(agent?.app) ?? agentKind(agent?.program?.key)) === kind;
  },
});
const composerOf = (cx, terminal, kind) => async () => readComposer(kind, await readScreen(cx, terminal));

const clock = (ms) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const rawPrompt = (job) => (job.secret ? job.secret.redactor.restore(job.prompt, job.secret.redactedDraft) : job.prompt);
const rawOriginal = (job) => job.secret?.layout ?? job.original;

const button = (t, id, label, tip, onClick) =>
  div().id(id).flex_none().px(8).py(2).rounded(4).cursor_pointer().text_size(12)
    .text_color(t.foreground).bg(t.raised).hover((s) => s.bg(t.hover)).tooltip(tip).on_click(onClick).child(label);

const lines = (t, text, color) =>
  v_flex().flex_none().gap(2).children(String(text).split("\n").map((l) =>
    (l === "" ? div().flex_none().h(8) : div().flex_none().whitespace_normal().text_color(color ?? t.foreground).child(l))));

export default class PromptImprover extends View {
  init(_props, cx) {
    this.closed = false;
    this.me = `copy-${Math.random().toString(36).slice(2)}`;
    this.handle = cx.focus_handle();
    this.open = null;
    this.notes = {};
    const p = props() ?? {};
    this.view = p.view === "indicator" || p.view === "history" ? p.view : p.job ? "job" : "overlay";
    if (this.view === "overlay") return this.initOverlay(cx);
    if (this.view === "job") {
      this.jobId = p.job;
      this.phase = "preview";
      this.abortRequested = false;
      this.handle.focus();
      this.listen(cx);
      return;
    }
    if (this.view === "history") {
      this.choice = null;
      this.choiceError = "";
      this.pickerOpen = false;
      this.choiceBusy = false;
    }
    if (checking()) return;
    this.listen(cx);
    if (this.view === "indicator") this.startRunner(cx);
    if (this.view === "history") this.refreshChoice(cx);
  }

  // Polls the store on this copy's own timer. The host charges a file read or a
  // command to the copy whose code is running, and closing that copy cancels it,
  // so a promise the shortcut's overlay resolves must never start the runner's work.
  listen(cx) {
    let seen = -1;
    let second = 0;
    cx.timer.every(BEAT_MS, (cx) => {
      if (this.closed) return;
      const now = Date.now();
      if (this.token) store.beatRunner(this.token);
      const changed = store.version() !== seen;
      seen = store.version();
      if (changed && this.token) this.pickup(cx);
      if (this.token) expireJobs(store, now);
      // Elapsed seconds, and finished rows leaving the indicator.
      const ticking = store.list().some((j) => !j.endedAt || now - j.endedAt < SHOW_MS + 2000);
      const tick = ticking && Math.floor(now / 1000) !== second;
      second = Math.floor(now / 1000);
      if (changed || tick) cx.notify();
    });
  }

  // ---- runner (the indicator copy) -------------------------------------

  startRunner(cx) {
    this.loaded = false;
    this.runFn = (req) => store.add({
      terminal: req.terminal, kind: req.kind, label: baseName(req.cwd) || req.kind, state: "running", request: req, owner: this.me,
    }).id;
    this.token = store.setRunner(this.runFn, this.me);
    cx.spawn(async () => {
      try {
        this.loadHistory((await loadBackend()).history);
      } catch {} // an invalid config writes nothing; a later valid read loads
    });
  }

  // Once, with a valid config, and merged under any job already added.
  loadHistory(history) {
    this.history = history;
    if (this.loaded) return;
    if (history > 0) {
      try {
        store.load(JSON.parse(localStorage.getItem("history") ?? "[]"));
      } catch {}
    }
    this.loaded = true;
    this.save();
  }

  // False when the history is on and could not be written.
  save() {
    if (!this.loaded) return true;
    try {
      if (this.history > 0) localStorage.setItem("history", store.serialize(this.history));
      else localStorage.removeItem("history");
      return true;
    } catch {
      return this.history <= 0;
    }
  }

  // Claims jobs no runner has started. Claiming is a synchronous transition.
  pickup(cx) {
    if (store.runner() !== this.runFn) return;
    this.save();
    for (const job of store.list()) {
      if (job.state !== "running" || !job.request || job.claim) continue;
      if (store.transition(job.id, ["running"], "running", { claim: true, owner: this.me })) cx.spawn((cx) => this.work(cx, job.id));
    }
  }

  async work(cx, id) {
    const stop = () => this.closed || store.get(id)?.state !== "running";
    const fail = (reason) => store.transition(id, ["running"], "error", { endedAt: Date.now(), reason });
    try {
      const { terminal, kind, cwd } = store.get(id).request;
      let cfg;
      try {
        cfg = await loadBackend();
      } catch (e) {
        return fail(String(e?.message ?? e));
      }
      this.loadHistory(cfg.history);
      const settings = await loadSettings(ownDir(), cfg);
      store.update(id, { model: modelLabel({ backend: cfg.backend, model: settings.model }) });
      const out = await rewriteDraft(cx, {
        terminal, kind, cwd, backend: cfg.backend, settings, stop,
        // The original is in the store, and saved, before anything is sent.
        onRewriting: (r) => {
          store.update(id, {
            original: r.original,
            hasSecrets: r.holdsSecrets,
            secret: { redactor: r.redactor, redactedDraft: r.prepared.redactedDraft, draft: r.draft.text, layout: r.laid },
          });
          this.save();
        },
      });
      if (out.stopped || stop()) return;
      if (out.error) return fail(out.error);
      const hold = holdReason({
        replace: cfg.replace, warnings: out.warnings, hasSecrets: out.hasSecrets,
        unknownPlaceholders: out.unknown, helper: await helperAvailable(),
        draft: out.draft.text, prompt: out.parsed.prompt,
      });
      await settleJob(store, {
        replace: (a) => replaceInBackground(backgroundDeps(cx, terminal, kind, () => this.closed), { terminal, kind, ...a }),
        persist: () => this.save(),
      }, id, {
        prompt: out.parsed.prompt,
        raw: out.redactor.restore(out.parsed.prompt, out.prepared.redactedDraft),
        changes: out.parsed.changes,
        warnings: out.warnings,
        hold,
        draft: { text: out.draft.text, layout: out.laid },
      });
    } catch (e) {
      store.transition(id, ["running", "applying"], "error", { endedAt: Date.now(), reason: String(e?.message ?? e) });
    } finally {
      if (this.closed) settleOwned(store, this.me);
    }
  }

  // Settles this copy's own jobs, runner or not; other copies' jobs stay.
  async close() {
    this.closed = true;
    settleOwned(store, this.me);
    if (this.token && store.clearRunner(this.token)) this.save();
  }

  // ---- actions ---------------------------------------------------------

  note(cx, id, text) {
    this.notes[id] = text;
    cx.notify();
  }

  cancel(id) {
    store.transition(id, ["running"], "cancelled", { endedAt: Date.now(), reason: "Cancelled." });
  }

  dismissJob(id) {
    store.transition(id, ["ready", "applied", "error", "cancelled", "undone"], "dismissed", { endedAt: Date.now() });
  }

  undo(cx, id) {
    cx.spawn(async (cx) => {
      const job = store.get(id);
      if (!job) return;
      const r = await undoJob(store, {
        owner: this.me,
        composer: composerOf(cx, job.terminal, job.kind),
        replace: (a) => replaceInBackground(backgroundDeps(cx, job.terminal, job.kind), { terminal: job.terminal, kind: job.kind, ...a }),
      }, id);
      this.note(cx, id, r.ok ? "Undone." : r.message);
    });
  }

  insert(cx, id) {
    cx.spawn(async (cx) => {
      const job = store.get(id);
      if (!job) return;
      const agent = agents().find((a) => a.address === job.terminal);
      if ((agentKind(agent?.app) ?? agentKind(agent?.program?.key)) !== job.kind) {
        return this.note(cx, id, `That terminal no longer runs ${job.kind}.`);
      }
      const r = await insertJob(store, {
        owner: this.me,
        composer: composerOf(cx, job.terminal, job.kind),
        replace: (a) => replaceInBackground(backgroundDeps(cx, job.terminal, job.kind), { terminal: job.terminal, kind: job.kind, ...a }),
      }, id);
      this.note(cx, id, r.ok ? "Inserted." : r.message);
    });
  }

  copy(cx, id, text, what) {
    cx.write_to_clipboard(text);
    this.note(cx, id, `Copied ${what}.`);
  }

  // ---- overlay ---------------------------------------------------------

  initOverlay(cx) {
    this.phase = "checking"; // checking | rewriting | preview | error | inserting
    this.message = "";
    this.model = DEFAULTS.model;
    this.result = null;
    this.target = null;
    this.abortRequested = false;
    if (checking()) return;
    this.handle.focus();
    cx.timer.after(300, () => this.handle.focus());
    if (!store.runner()) return cx.spawn((cx) => this.start(cx));
    // With a runner the overlay only hands over, so it never blocks the person.
    const target = resolveTarget();
    if (target.error) return this.fail(cx, target.error);
    const jobs = store.forTerminal(target.terminal);
    const running = jobs.find((j) => j.state === "running" || j.state === "applying");
    if (running) return this.showJob(cx, running.id);
    const ready = jobs.find((j) => j.state === "ready" && j.secret);
    if (!ready) return this.handOver(target);
    cx.spawn(async (cx) => {
      const c = await composerOf(cx, target.terminal, target.kind)();
      if (this.closed) return;
      if (c && !c.empty && c.text === ready.secret.draft) this.showJob(cx, ready.id);
      else this.handOver(target);
    });
  }

  handOver(target) {
    store.runner()?.(target);
    this.dismiss();
  }

  showJob(cx, id) {
    this.view = "job";
    this.phase = "preview";
    this.jobId = id;
    this.listen(cx);
    cx.notify();
  }

  fail(cx, message) {
    if (this.closed) return;
    this.phase = "error";
    this.message = message;
    cx.notify();
  }

  dismiss() {
    this.closed = true;
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  // The modal flow, for a layout without the indicator block.
  async start(cx) {
    let config;
    try {
      config = await loadBackend();
    } catch (e) {
      return this.fail(cx, String(e?.message ?? e));
    }
    if (this.closed) return;
    const settings = await loadSettings(ownDir(), config);
    this.model = modelLabel({ backend: config.backend, model: settings.model });
    const target = resolveTarget();
    if (target.error) return this.fail(cx, target.error);
    const out = await rewriteDraft(cx, {
      ...target, backend: config.backend, settings, stop: () => this.closed,
      onRewriting: () => {
        this.phase = "rewriting";
        cx.notify();
      },
    });
    if (out.stopped || this.closed) return;
    if (out.error) return this.fail(cx, out.error);
    this.redactor = out.redactor;
    this.redactedDraft = out.prepared.redactedDraft;
    this.target = { terminal: target.terminal, kind: target.kind, draft: out.draft };
    this.result = { ...out.parsed, warnings: out.warnings };
    this.phase = "preview";
    cx.notify();
  }

  // Enter in the modal or in a ready job's preview: the focused, clipboard insert.
  async insertFocused(cx, { terminal, kind, draft, prompt, hasSecrets, onDone }) {
    this.phase = "inserting";
    this.message = "Inserting…";
    cx.notify();
    this.abortRequested = false;
    let outcome;
    try {
      outcome = await insertRewrite(
        {
          run,
          focused,
          readScreen: (t) => readScreen(cx, t),
          readClipboard: () => cx.read_from_clipboard(),
          writeClipboard: (text) => cx.write_to_clipboard(text),
          sleep: (ms) => cx.sleep(ms),
          extract: readComposer,
          aborted: () => this.abortRequested,
        },
        { terminal, kind, draft, prompt, hasSecrets },
      );
    } catch {
      outcome = { ok: false, message: "Inserting failed." };
    }
    this.phase = "preview";
    if (outcome.ok || (this.abortRequested && outcome.message.startsWith("Cancelled; nothing"))) {
      onDone?.(outcome);
      return this.dismiss();
    }
    this.fail(cx, outcome.message);
  }

  async insertModal(cx) {
    if (this.phase !== "preview" || checking()) return;
    if (unknownPlaceholders(this.redactedDraft, this.result.prompt).length) {
      return this.fail(cx, "The rewrite added secret placeholders; nothing was inserted.");
    }
    const prompt = this.redactor.restore(this.result.prompt, this.redactedDraft);
    await this.insertFocused(cx, { ...this.target, prompt, hasSecrets: prompt !== this.result.prompt });
  }

  async insertJobPreview(cx) {
    const job = store.get(this.jobId);
    if (!job || this.phase === "inserting" || checking()) return;
    if (job.state !== "ready") return;
    const sec = job.secret;
    if (!sec) return this.fail(cx, "This entry has no original text any more; copy it from Prompts.");
    if (unknownPlaceholders(sec.redactedDraft, job.prompt).length) {
      return this.fail(cx, "The rewrite added secret placeholders; nothing was inserted.");
    }
    if (!store.transition(job.id, ["ready"], "applying", { endedAt: null, owner: this.me })) return;
    const prompt = rawPrompt(job);
    await this.insertFocused(cx, {
      terminal: job.terminal, kind: job.kind, draft: { text: sec.draft }, prompt, hasSecrets: prompt !== job.prompt,
      onDone: () => store.transition(job.id, ["applying"], "dismissed", { endedAt: Date.now(), reason: "Inserted from the preview." }),
    });
    store.transition(job.id, ["applying"], "ready", { endedAt: null });
  }

  // ---- render ----------------------------------------------------------

  renderPreview(t, prompt, changes, warnings) {
    const estLines = prompt.split("\n").reduce((n, l) => n + (l === "" ? 0.5 : Math.max(1, Math.ceil(l.length / 80))), 0);
    const body = lines(t, prompt);
    const promptEl = estLines > 16
      ? div().id("pi-prompt").flex_1().min_h(360).max_h(480).overflow_y_scrollbar().child(body)
      : div().id("pi-prompt").flex_none().child(body);
    const notes = [...(warnings ?? []), ...(changes ? [changes] : [])];
    return v_flex().flex_1().min_h(0).gap(8)
      .child(promptEl)
      .when(notes.length > 0, (el) => el.child(v_flex().id("pi-notes").flex_none().gap(2).text_size(12)
        .children(notes.map((w, i) => div().flex_none().whitespace_normal()
          .text_color(i < (warnings?.length ?? 0) ? t.blocked : t.dim).child(i < (warnings?.length ?? 0) ? `! ${w}` : w)))));
  }

  frame(t, body, footer, onKey) {
    return v_flex().id("prompt-improver").track_focus(this.handle).w_full().h_full().min_h(0).p(16).gap(10)
      .bg(t.popover).text_size(13)
      .on_key_down((e, cx) => {
        if (onKey(e.keystroke, cx)) cx.stop_propagation();
      })
      .child(div().flex_none().font_semibold().text_color(t.foreground).child("Prompt improver"))
      .child(body)
      .child(h_flex().flex_none().pt(8).border_t_1().border_color(t.border).text_size(12).text_color(t.dim).child(footer));
  }

  renderJob() {
    const t = theme();
    const job = store.get(this.jobId);
    let body;
    let footer = "Esc close";
    if (!job) body = div().text_color(t.foreground).child("Job not found.");
    else if (this.phase === "error") body = div().text_color(t.foreground).whitespace_normal().child(this.message);
    else if (this.phase === "inserting") body = div().text_color(t.muted).child(this.message);
    else if (job.state === "running") {
      body = div().text_color(t.muted).child(`Improving the prompt with ${job.model || "the model"}…`);
      footer = "C cancel · Esc close";
    } else if (job.state === "ready") {
      body = this.renderPreview(t, job.prompt, job.changes, job.warnings);
      footer = job.secret ? "Enter insert · Esc keep it for later" : "Esc close; Insert it from Prompts";
    } else {
      body = div().text_color(t.foreground).whitespace_normal().child(job.reason || STATE_LABEL[job.state]);
    }
    return this.frame(t, body, footer, (k, cx) => {
      if (k === "escape") {
        if (this.phase === "inserting") this.abortRequested = true;
        else this.dismiss();
      } else if (k === "c" && job?.state === "running") {
        this.cancel(job.id);
      } else if (k === "enter" && job?.state === "ready" && job.secret && this.phase !== "error") {
        cx.spawn((cx) => this.insertJobPreview(cx));
      } else return false;
      return true;
    });
  }

  renderModal() {
    const t = theme();
    const phase = this.phase;
    let body;
    if (phase === "checking") body = div().text_color(t.dim).child("Reading the draft…");
    else if (phase === "rewriting") body = div().text_color(t.muted).child(`Rewriting with ${this.model}… Esc cancels`);
    else if (phase === "inserting") body = div().text_color(t.muted).child(this.message);
    else if (phase === "error") body = div().text_color(t.foreground).whitespace_normal().child(this.message);
    else body = this.renderPreview(t, this.result.prompt, this.result.changes, this.result.warnings);
    return this.frame(t, body, phase === "preview" ? "Enter insert · Esc cancel" : "Esc close", (k, cx) => {
      if (k === "escape") {
        if (phase === "inserting") this.abortRequested = true;
        else this.dismiss();
      } else if (k === "enter" && phase === "preview") cx.spawn((cx) => this.insertModal(cx));
      else return false;
      return true;
    });
  }

  renderIndicator() {
    const t = theme();
    const now = Date.now();
    const visible = (j) => ["running", "applying"].includes(j.state) || (j.state === "ready" && j.secret)
      || (["applied", "error"].includes(j.state) && j.endedAt && now - j.endedAt < SHOW_MS);
    const rows = store.list().filter(visible).slice(0, MAX_ROWS).map((job) => {
      const id = (what) => `pi-${what}-${job.id}`;
      const text = (s, color) => div().flex_1().min_w(0).whitespace_normal().text_color(color ?? t.foreground).child(s);
      const row = h_flex().id(id("row")).flex_none().items_center().gap(8).px(10).py(6).text_size(12);
      const x = button(t, id("x"), "×", "Dismiss", () => this.dismissJob(job.id));
      const spin = () => div().flex_none().w(12).text_color(t.accent).frames(SPINNER, 90);
      if (job.state === "running") {
        const secs = Math.max(0, Math.round((now - job.startedAt) / 1000));
        return row.child(spin()).child(text(`Improving prompt · ${job.label}`)).child(div().flex_none().text_color(t.dim).child(`${secs}s`))
          .child(button(t, id("cancel"), "Cancel", "Stop waiting for this rewrite", () => this.cancel(job.id)));
      }
      if (job.state === "applying") return row.child(spin()).child(text(`Inserting · ${job.label}`));
      if (job.state === "ready") {
        return row.child(text(`Prompt ready · ${job.reason}`))
          .child(button(t, id("review"), "Review", "Preview the rewrite", () => openOverlay({ mod: "prompt-improver", props: { job: job.id } })))
          .child(x);
      }
      if (job.state === "applied") {
        return row.child(text(`Prompt replaced · ${job.label}`))
          .when(canUndo(job), (el) => el.child(button(t, id("undo"), "Undo", "Put your original draft back", (_e, cx) => this.undo(cx, job.id))))
          .child(x);
      }
      return row.child(text(job.reason || "Failed.", t.blocked)).child(x);
    });
    if (rows.length === 0) return div();
    return v_flex().id("pi-indicator").max_w(440).children(rows);
  }

  refreshChoice(cx) {
    this.choiceBusy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const cfg = await loadBackend();
        const settings = await loadSettings(ownDir(), cfg);
        this.choice = { backend: cfg.backend, model: settings.model };
        this.choiceError = "";
      } catch (e) {
        this.choice = null;
        this.choiceError = String(e?.message ?? e);
      } finally {
        this.choiceBusy = false;
        cx.notify();
      }
    });
  }

  togglePicker(cx) {
    if (this.choiceBusy) return;
    this.pickerOpen = !this.pickerOpen;
    if (this.pickerOpen) this.refreshChoice(cx);
    else cx.notify();
  }

  pickChoice(cx, choice) {
    if (this.choiceBusy) return;
    this.choiceBusy = true;
    this.choiceError = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await saveChoice(choice.backend, choice.model);
        this.choice = { backend: choice.backend, model: choice.model };
        this.pickerOpen = false;
      } catch (e) {
        this.choiceError = String(e?.message ?? e);
      } finally {
        this.choiceBusy = false;
        cx.notify();
      }
    });
  }

  renderEntry(t, job) {
    const open = this.open === job.id;
    const id = (what) => `pi-${what}-${job.id}`;
    const color = { error: t.blocked, ready: t.accent, running: t.muted, applying: t.muted }[job.state] ?? t.dim;
    const head = v_flex().id(id("head")).flex_none().gap(2).px(8).py(6).rounded(4).cursor_pointer()
      .hover((s) => s.bg(t.hover)).tooltip(open ? "Collapse" : "Show original and improved")
      .on_click((_e, cx) => {
        this.open = open ? null : job.id;
        cx.notify();
      })
      .child(h_flex().flex_none().items_center().gap(8)
        .child(div().flex_none().w(72).text_color(color).child(STATE_LABEL[job.state]))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(`${job.label} · ${job.kind}`))
        .child(div().flex_none().text_color(t.dim).child(clock(job.startedAt))))
      .when(!open && Boolean(originalPreview(job)), (el) => el.child(div().min_w(0).truncate().text_color(t.dim).child(originalPreview(job))));
    if (!open) return v_flex().flex_none().child(head);
    const section = (title, text) => v_flex().flex_none().gap(2)
      .child(div().flex_none().font_semibold().text_color(t.muted).child(title))
      .child(lines(t, text || "(none yet)"));
    const warnings = entryNotes(job);
    return v_flex().flex_none().gap(6).child(head).child(
      v_flex().flex_none().gap(8).px(8).pb(8)
        .child(section("Original", job.original))
        .child(section("Improved", job.prompt))
        .when(warnings.length > 0, (el) => el.child(v_flex().flex_none().gap(2)
          .children(warnings.map((w) => div().flex_none().whitespace_normal().text_color(t.blocked).child(`! ${w}`)))))
        .child(h_flex().flex_none().flex_wrap().gap(6)
          .child(button(t, id("copy-o"), "Copy original", "Copy the original draft", (_e, cx) => this.copy(cx, job.id, rawOriginal(job), "original")))
          .child(button(t, id("copy-i"), "Copy improved", "Copy the improved prompt", (_e, cx) => this.copy(cx, job.id, rawPrompt(job), "improved")))
          .when(canInsert(job), (el) => el.child(button(t, id("insert"), "Insert", "Put the improved prompt in its empty composer", (_e, cx) => this.insert(cx, job.id))))
          .when(canUndo(job), (el) => el.child(button(t, id("undo"), "Undo", "Put your original draft back", (_e, cx) => this.undo(cx, job.id)))))
        .when(Boolean(this.notes[job.id]), (el) => el.child(div().flex_none().text_color(t.dim).child(this.notes[job.id]))));
  }

  renderHistory() {
    const t = theme();
    const jobs = store.list();
    const current = this.choice;
    const choiceLabel = this.choiceError && !current ? this.choiceError : (current ? modelLabel(current) : (this.choiceBusy ? "Loading…" : "Model"));
    const modelBtn = div().id("pi-model").max_w_full().px(8).py(2).rounded(4).cursor_pointer()
      .text_size(12).text_color(this.choiceError && !current ? t.blocked : t.foreground).bg(t.raised).hover((s) => s.bg(t.hover))
      .tooltip("Choose the model that improves prompts")
      .on_click((_e, cx) => this.togglePicker(cx))
      .child(div().truncate().child(choiceLabel));
    const header = h_flex().flex_none().items_center().gap(8).px(8).py(6).border_b_1().border_color(t.border)
      .child(div().flex_none().text_color(t.muted).child("Prompts"))
      .child(div().flex_1().min_w(0).child(modelBtn))
      .when(jobs.length > 0, (el) => el.child(button(t, "pi-clear", "Clear history", "Forget every finished entry", () => {
        for (const j of store.list()) if (!["running", "applying"].includes(j.state)) store.remove(j.id);
      })));
    const choices = [...MODEL_CHOICES];
    if (current && !choices.some((c) => c.backend === current.backend && c.model === current.model)) {
      choices.push({ backend: current.backend, model: current.model });
    }
    const picker = !this.pickerOpen ? null : v_flex().id("pi-picker").flex_none().px(8).py(6).gap(2).border_b_1().border_color(t.border).bg(t.background)
      .children(choices.map((c, i) => {
        const active = Boolean(current && c.backend === current.backend && c.model === current.model);
        const label = modelLabel(c);
        return div().id(`pi-choice-${i}`).flex_none().px(8).py(4).rounded(4).cursor_pointer()
          .text_color(active ? t.accent : t.foreground).bg(active ? t.raised : t.background)
          .hover((s) => s.bg(t.hover)).truncate()
          .on_click((_e, cx) => this.pickChoice(cx, c))
          .child((active ? "✓ " : "  ") + label);
      }))
      .when(Boolean(this.choiceError && current), (el) => el.child(div().flex_none().px(8).py(2).text_color(t.blocked).whitespace_normal().child(this.choiceError)));
    const body = jobs.length === 0
      ? div().p(12).whitespace_normal().text_color(t.dim).child("No improved prompts yet. Run mod.open:prompt-improver in an agent with a draft.")
      : v_flex().p(4).gap(2).children(jobs.map((j) => this.renderEntry(t, j)));
    return v_flex().id("pi-history").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_size(12)
      .child(header)
      .when(Boolean(picker), (el) => el.child(picker))
      .child(div().id("pi-scroll").flex_1().min_h(0).overflow_y_scrollbar().child(body));
  }

  render() {
    if (this.view === "indicator") return this.renderIndicator();
    if (this.view === "history") return this.renderHistory();
    return this.view === "job" ? this.renderJob() : this.renderModal();
  }
}
