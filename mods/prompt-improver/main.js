// Prompt improver: rewrites the focused Claude Code, Codex or OpenCode draft with opencode
// (default) or an opted-in codex CLI, shows a preview, and inserts on Enter
// without submitting. Esc leaves the draft untouched. Pure logic lives in
// improver.js and insert.js; this mod never logs or writes the draft, AGENTS.md
// or rewrite. Each run uses a throwaway temp cwd deleted afterwards; the
// redacted message is visible in the process list while the run lasts.
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { platform } from "os";
import {
  theme, exec, hc, run, appHome, home, checking, focused, agents, readTextFile, closeOverlay, props,
} from "herdr";
import {
  agentKind, extractDraft, readComposer, createRedactor, prepareMessage, readAgentsMd, wrapsSecret,
  parseOpencode, parseRewrite, rewriteWarnings, unknownPlaceholders, isPrivateTempDir, removableTempDir,
  staleTempDirsCommand, stripOneNewline, opencodeCommand, resolveOpencodeBin, stderrNote, validOpencodeSetting,
  vertexFromOpencodeConfig, parseBackendConfig, rewriteInstructions, codexCommand, parseCodex,
  codexLoginStatusCommand, codexLoginStatusOk, tempDirArgs,
} from "./improver.js";
import { insertRewrite } from "./insert.js";

const DEFAULTS = {
  model: "google-vertex/gemini-4-neon",
  opencode: "opencode",
  timeout_ms: 45000,
  max_draft_chars: 8000,
  agents_md_chars: 4000,
  vertex_project: "",
  vertex_location: "",
};

// The mod's own folder, so settings and rewriter/ never come from another install.
function ownDir() {
  const url = import.meta.url;
  if (typeof url === "string" && url.startsWith("file://")) {
    try {
      const clean = decodeURIComponent(url.slice(7).split(/[?#]/)[0]);
      const slash = clean.lastIndexOf("/");
      if (slash > 0) return clean.slice(0, slash);
    } catch {}
  }
  return `${appHome()}/mods/prompt-improver`;
}

async function loadSettings(dir, backend) {
  const out = { ...DEFAULTS };
  try {
    const manifest = JSON.parse((await readTextFile(`${dir}/mod.json`)) ?? "{}");
    const s = manifest?.settings ?? {};
    if (typeof s.model === "string" && s.model.trim()) out.model = s.model.trim();
    if (validOpencodeSetting(s.opencode?.trim?.())) out.opencode = s.opencode.trim();
    for (const k of ["vertex_project", "vertex_location"]) {
      if (typeof s[k] === "string") out[k] = s[k].trim();
    }
    for (const k of ["timeout_ms", "max_draft_chars", "agents_md_chars"]) {
      if (Number.isFinite(s[k]) && s[k] > 0) out[k] = s[k];
    }
  } catch {}
  // Empty Vertex settings fall back to opencode's own google-vertex provider options.
  if (backend !== "codex" && (!out.vertex_project || !out.vertex_location)) {
    try {
      const text = await readTextFile(`${home()}/.config/opencode/opencode.json`);
      if (typeof text === "string") {
        const fallback = vertexFromOpencodeConfig(text);
        if (!out.vertex_project) out.vertex_project = fallback.project;
        if (!out.vertex_location) out.vertex_location = fallback.location;
      }
    } catch {}
  }
  return out;
}

// Per-machine opt-in beside the mod: appHome()/prompt-improver.json.
async function loadBackend() {
  const path = `${appHome()}/prompt-improver.json`;
  let text;
  try {
    text = await readTextFile(path);
  } catch (e) {
    if (e?.code === "ENOENT" || /no such file|not found/i.test(String(e?.message ?? e))) return "opencode";
    throw new Error("Could not read prompt-improver.json.");
  }
  if (text === null || text === undefined) return "opencode";
  return parseBackendConfig(text);
}

const baseName = (p) => (p ?? "").split("/").filter(Boolean).pop() ?? "";

// A terminal id with a machine prefix ("ax42/t1") is remote.
const isRemote = (terminal, ...info) => terminal.includes("/") || info.some((i) => Boolean(i?.machine));

// `hc read` has no timeout of its own: a hung read must not hang the overlay.
const READ_MS = 2000;
const readScreen = (cx, terminal) =>
  Promise.race([
    hc(["read", terminal, "--json", "--lines", "0"]).catch(() => null),
    cx.sleep(READ_MS).then(() => null),
  ]);

export default class PromptImprover extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.phase = "checking"; // checking | rewriting | preview | error | inserting
    this.message = "";
    this.model = DEFAULTS.model;
    this.result = null; // { prompt, changes, warnings }
    this.target = null; // { terminal, kind, draft }
    this.closed = false;
    this.abortRequested = false;
    if (checking()) return;
    this.handle.focus();
    cx.timer.after(300, () => this.handle.focus());
    cx.spawn((cx) => this.start(cx));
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

  async start(cx) {
    const dir = ownDir();
    let backend;
    try {
      backend = await loadBackend();
    } catch (e) {
      return this.fail(cx, String(e?.message ?? e));
    }
    if (this.closed) return;
    const settings = await loadSettings(dir, backend);
    this.model = backend === "codex" ? "Codex (ChatGPT)" : settings.model;
    if (this.closed) return;

    const f = focused();
    const terminal = f?.agent ?? f?.terminal ?? null;
    if (!terminal) return this.fail(cx, "No terminal is focused.");
    const agent = agents().find((a) => a.address === terminal);
    if (isRemote(terminal, f, agent)) return this.fail(cx, "Prompt improver works on local agents only.");
    const kind = agentKind(agent?.app) ?? agentKind(agent?.program?.key);
    if (!kind) return this.fail(cx, "The focused terminal is not running Claude Code, Codex or OpenCode.");

    const screen = await readScreen(cx, terminal);
    if (this.closed) return;
    if (!screen || screen.code !== 0) return this.fail(cx, "Could not read the terminal.");
    const draft = extractDraft(kind, screen);
    if (!draft) return this.fail(cx, "No draft found in the composer.");
    if (draft.chips) return this.fail(cx, "The draft has pasted content or images the mod cannot see; nothing was sent.");
    if (wrapsSecret(draft)) return this.fail(cx, "A secret seems to wrap across lines; nothing was sent.");
    this.target = { terminal, kind, draft };

    // Context: the repo name and AGENTS.md, nothing else.
    const cwd = f?.cwd ?? agent?.cwd ?? null;
    let repo = baseName(cwd);
    let agentsMd = null;
    if (cwd) {
      const top = await exec("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { timeout: 5000 }).catch(() => null);
      const root = top?.code === 0 ? stripOneNewline(top.stdout) : "";
      if (root) {
        repo = baseName(root);
        agentsMd = await readAgentsMd({ exec, readTextFile }, root);
      }
    }
    if (this.closed) return;

    const redactor = createRedactor();
    let prepared;
    try {
      prepared = prepareMessage(redactor, { repo, agentsMd, draft: draft.text }, {
        agentsMdChars: settings.agents_md_chars,
        maxDraftChars: settings.max_draft_chars,
      });
    } catch (e) {
      return this.fail(cx, String(e?.message ?? e));
    }
    this.redactor = redactor;
    this.redactedDraft = prepared.redactedDraft;

    this.phase = "rewriting";
    cx.notify();
    const result = await this.runRewrite(dir, settings, prepared.message, backend);
    if (this.closed) return;
    if (result.error) return this.fail(cx, result.error);

    let parsed;
    try {
      parsed = parseRewrite(backend === "codex" ? parseCodex(result.stdout) : parseOpencode(result.stdout), draft.text.length);
    } catch (e) {
      const why = String(e?.message ?? e);
      const safe = why.startsWith("opencode error") || why.startsWith("codex error") ? why : why.split(":")[0];
      return this.fail(cx, `The model's answer could not be used: ${safe}.`);
    }

    const warnings = rewriteWarnings({
      redactedDraft: prepared.redactedDraft,
      redactedAgents: prepared.redactedAgents,
      prompt: parsed.prompt,
    });
    this.result = { ...parsed, warnings };
    this.phase = "preview";
    cx.notify();
  }

  // Dirs from earlier runs that were closed before they could clean up.
  async removeStaleDirs(tmp, timeoutMs) {
    try {
      const uid = (await exec("id", ["-u"], { timeout: 5000 })).stdout.trim();
      if (!/^\d+$/.test(uid)) return;
      const { command, args } = staleTempDirsCommand(tmp.slice(0, tmp.lastIndexOf("/")) || "/", uid, timeoutMs);
      await exec(command, args, { timeout: 10000 });
    } catch {}
  }

  // Shared rewrite lifecycle: temp dir, validation, timeout, cleanup.
  async runRewrite(dir, settings, message, backend) {
    let tmp = null;
    try {
      let prepare;
      if (backend === "codex") {
        let instructions;
        try {
          instructions = rewriteInstructions(
            await readTextFile(`${dir}/rewriter/.xdg/opencode/agents/prompt-rewriter.md`),
          );
        } catch {
          return { error: "Could not read the prompt rewriter instructions." };
        }
        prepare = () => codexCommand({ bin: "codex", message, instructions });
      } else {
        prepare = async (dataDir) => {
          const which = settings.opencode.startsWith("/")
            ? null
            : await exec("mise", ["which", settings.opencode], { timeout: 5000 }).catch(() => null);
          return opencodeCommand({
            bin: resolveOpencodeBin(settings.opencode, which),
            rewriterDir: `${dir}/rewriter`,
            dataDir,
            model: settings.model,
            message,
            env: { GOOGLE_CLOUD_PROJECT: settings.vertex_project, GOOGLE_VERTEX_LOCATION: settings.vertex_location },
          });
        };
      }
      const made = await exec("mktemp", tempDirArgs(platform()), { timeout: 5000 });
      // mktemp prints the path and one newline; anything else belongs to the name.
      const path = made.code === 0 ? made.stdout.replace(/\n$/, "") : "";
      if (!isPrivateTempDir(path)) {
        if (removableTempDir(path)) await exec("rm", ["-rf", "--", path], { timeout: 5000 }).catch(() => {});
        return { error: `Could not create a private temp dir${path && !removableTempDir(path) ? "; an unexpected path was left in place" : ""}.` };
      }
      tmp = path;
      await this.removeStaleDirs(tmp, settings.timeout_ms);
      if (backend === "codex") {
        const statusCmd = codexLoginStatusCommand({ bin: "codex" });
        const status = await exec(statusCmd.command, statusCmd.args, { cwd: tmp, timeout: 5000 });
        if (!codexLoginStatusOk(status)) {
          return {
            error: `codex is not logged in with a ChatGPT subscription. Log in to codex with ChatGPT, or remove ${appHome()}/prompt-improver.json to use opencode.`,
          };
        }
      }
      const { command, args } = await prepare(tmp);
      const r = await exec(command, args, { cwd: tmp, timeout: settings.timeout_ms });
      if (r.code === 0) return { stdout: r.stdout };
      const how = r.code == null ? `timed out after ${settings.timeout_ms} ms` : `exit ${r.code}`;
      if (backend === "codex") {
        return {
          error: `codex failed (${how}). Check that codex exec works signed in with a ChatGPT subscription, or remove ${appHome()}/prompt-improver.json to use opencode.`,
        };
      }
      const note = r.code == null ? "" : stderrNote(r.stderr);
      return {
        error: `opencode failed (${how})${note ? `: ${note}` : ""}. Check that opencode run -m ${settings.model} works in a shell, and set vertex_project and vertex_location in mod.json, or opencode's google-vertex provider options in ~/.config/opencode/opencode.json, for Vertex models.`,
      };
    } catch {
      return { error: backend === "codex" ? "Could not start codex." : "Could not start opencode." };
    } finally {
      if (isPrivateTempDir(tmp)) await exec("rm", ["-rf", "--", tmp], { timeout: 5000 }).catch(() => {});
    }
  }

  // Enter: re-check, focus, clear the composer, paste the rewrite, never submit.
  async insert(cx) {
    if (this.phase !== "preview" || checking()) return;
    const { terminal, kind, draft } = this.target;
    if (unknownPlaceholders(this.redactedDraft, this.result.prompt).length) {
      return this.fail(cx, "The rewrite added secret placeholders; nothing was inserted.");
    }
    this.phase = "inserting";
    this.message = "Inserting…";
    cx.notify();
    this.abortRequested = false;
    const prompt = this.redactor.restore(this.result.prompt, this.redactedDraft);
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
        { terminal, kind, draft, prompt, hasSecrets: prompt !== this.result.prompt },
      );
    } catch {
      outcome = { ok: false, message: "Inserting failed." };
    }
    this.phase = "preview";
    if (outcome.ok) return this.dismiss();
    if (this.abortRequested && outcome.message.startsWith("Cancelled; nothing")) return this.dismiss();
    this.fail(cx, outcome.message);
  }

  render(cx) {
    const t = theme();
    const phase = this.phase;
    const body = () => {
      if (phase === "checking") return div().text_color(t.dim).child("Reading the draft…");
      if (phase === "rewriting") return div().text_color(t.muted).child(`Rewriting with ${this.model}… Esc cancels`);
      if (phase === "inserting") return div().text_color(t.muted).child(this.message);
      if (phase === "error") return div().text_color(t.foreground).child(this.message);
      const lines = this.result.prompt.split("\n");
      const rows = lines.map((l) => (l === "" ? div().flex_none().h(8) : div().flex_none().whitespace_normal().text_color(t.foreground).child(l)));
      const estLines = lines.reduce((n, l) => n + (l === "" ? 0.5 : Math.max(1, Math.ceil(l.length / 80))), 0);
      // Only scroll long rewrites; short ones render at natural height so a
      // content-sized popup does not clip them.
      const promptEl = estLines > 16
        ? div().id("pi-prompt").flex_1().min_h(360).max_h(480).overflow_y_scrollbar()
          .child(v_flex().flex_none().gap(2).children(rows))
        : v_flex().id("pi-prompt").flex_none().gap(2).children(rows);
      const noteCount = this.result.warnings.length + (this.result.changes ? 1 : 0);
      const notesEl = () => {
        const base = v_flex().id("pi-notes").flex_none().gap(2).text_size(12);
        // Cap and scroll only when there are many notes so short notes stay compact.
        const sized = noteCount > 3 ? base.max_h(96).overflow_y_scrollbar() : base;
        return sized
          .children(this.result.warnings.map((w) => div().flex_none().text_color(t.blocked).child(`! ${w}`)))
          .when(Boolean(this.result.changes), (el) => el.child(div().text_color(t.dim).child(this.result.changes)));
      };
      return v_flex().flex_1().min_h(0).gap(8)
        .child(promptEl)
        .when(noteCount > 0, (el) => el.child(notesEl()));
    };
    const footer = phase === "preview" ? "Enter insert · Esc cancel" : "Esc close";
    return v_flex().id("prompt-improver").track_focus(this.handle).w_full().h_full().min_h(0).p(16).gap(10)
      .bg(t.popover).text_size(13)
      .on_key_down((e, cx) => {
        const k = e.keystroke;
        // Mid-insert Esc only asks the sequence to stop; the overlay closes once it has returned.
        if (k === "escape") {
          if (this.phase === "inserting") this.abortRequested = true;
          else this.dismiss();
        }
        else if (k === "enter" && phase === "preview") cx.spawn((acx) => this.insert(acx));
        else return;
        cx.stop_propagation();
      })
      .child(div().flex_none().font_semibold().text_color(t.foreground).child("Prompt improver"))
      .child(body())
      .child(h_flex().flex_none().pt(8).border_t_1().border_color(t.border).text_size(12).text_color(t.dim).child(footer));
  }
}
