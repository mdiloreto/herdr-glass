// Shared rewrite lifecycle for the overlay and background runner.
import { platform } from "os";
import { exec, hc, appHome, home, readTextFile } from "herdr";
import {
  extractDraft, wrapsSecret, createRedactor, prepareMessage, readAgentsMd, stripOneNewline, layoutDraft,
  parseRewrite, parseOpencode, parseCodex, rewriteWarnings, unknownPlaceholders, redactedOriginal,
  validOpencodeSetting, vertexFromOpencodeConfig, parseMachineConfig, rewriteInstructions,
  opencodeCommand, resolveOpencodeBin, codexCommand, codexLoginStatusCommand, codexLoginStatusOk,
  tempDirArgs, isPrivateTempDir, removableTempDir, staleTempDirsCommand, stderrNote,
} from "./improver.js";

export const DEFAULTS = {
  model: "google-vertex/gemini-4-neon",
  opencode: "opencode",
  timeout_ms: 120000,
  max_draft_chars: 8000,
  agents_md_chars: 4000,
  vertex_project: "",
  vertex_location: "",
};

export function ownDir() {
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

export async function loadSettings(dir, backend) {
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
export async function loadBackend() {
  const path = `${appHome()}/prompt-improver.json`;
  let text;
  try {
    text = await readTextFile(path);
  } catch (e) {
    if (e?.code === "ENOENT" || /no such file|not found/i.test(String(e?.message ?? e))) {
      return parseMachineConfig(null);
    }
    throw new Error("Could not read prompt-improver.json.");
  }
  return parseMachineConfig(text);
}

export const baseName = (p) => (p ?? "").split("/").filter(Boolean).pop() ?? "";

// A terminal id with a machine prefix ("ax42/t1") is remote.
export const isRemote = (terminal, ...info) => terminal.includes("/") || info.some((i) => Boolean(i?.machine));

const READ_MS = 2000;
export const readScreen = (cx, terminal) =>
  Promise.race([
    hc(["read", terminal, "--json", "--lines", "0"]).catch(() => null),
    cx.sleep(READ_MS).then(() => null),
  ]);

// Dirs from earlier runs that were closed before they could clean up.
export async function removeStaleDirs(tmp, timeoutMs) {
  try {
    const uid = (await exec("id", ["-u"], { timeout: 5000 })).stdout.trim();
    if (!/^\d+$/.test(uid)) return;
    const { command, args } = staleTempDirsCommand(tmp.slice(0, tmp.lastIndexOf("/")) || "/", uid, timeoutMs);
    await exec(command, args, { timeout: 10000 });
  } catch {}
}

// Temp dir, validation, timeout, cleanup.
export async function runRewrite(dir, settings, message, backend) {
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
    const path = made.code === 0 ? made.stdout.replace(/\n$/, "") : "";
    if (!isPrivateTempDir(path)) {
      if (removableTempDir(path)) await exec("rm", ["-rf", "--", path], { timeout: 5000 }).catch(() => {});
      return { error: `Could not create a private temp dir${path && !removableTempDir(path) ? "; an unexpected path was left in place" : ""}.` };
    }
    tmp = path;
    await removeStaleDirs(tmp, settings.timeout_ms);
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

// Everything from the screen to a parsed, checked rewrite, for the overlay and
// the runner alike. stop() says the caller no longer wants the result. Resolves
// { error } or { stopped } or the rewrite with the texts the caller keeps:
// `original` is the draft with its line breaks, redacted.
export async function rewriteDraft(cx, { terminal, kind, cwd, backend, settings, stop = () => false, onRewriting }) {
  const screen = await readScreen(cx, terminal);
  if (stop()) return { stopped: true };
  if (!screen || screen.code !== 0) return { error: "Could not read the terminal." };
  const draft = extractDraft(kind, screen);
  if (!draft) return { error: "No draft found in the composer, or it does not fit in the pane." };
  if (draft.clipped) return { error: "The draft does not fit in the composer, so part of it is hidden. Make the pane taller or shorten it; nothing was sent." };
  if (draft.chips) return { error: "The draft has pasted content or images the mod cannot see; nothing was sent." };
  if (wrapsSecret(draft)) return { error: "A secret seems to wrap across lines; nothing was sent." };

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
  if (stop()) return { stopped: true };
  const redactor = createRedactor();
  let prepared;
  try {
    prepared = prepareMessage(redactor, { repo, agentsMd, draft: draft.text }, {
      agentsMdChars: settings.agents_md_chars,
      maxDraftChars: settings.max_draft_chars,
    });
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
  const laid = layoutDraft(draft.rows, kind, draft.width);
  const { text: original, extra } = redactedOriginal(redactor, draft.text, laid);
  const holdsSecrets = extra || prepared.redactedDraft !== draft.text;
  onRewriting?.({ draft, redactor, prepared, laid, original, holdsSecrets });
  const result = await runRewrite(ownDir(), settings, prepared.message, backend);
  if (stop()) return { stopped: true };
  if (result.error) return { error: result.error };
  let parsed;
  try {
    parsed = parseRewrite(backend === "codex" ? parseCodex(result.stdout) : parseOpencode(result.stdout), draft.text.length);
  } catch (e) {
    const why = String(e?.message ?? e);
    const safe = why.startsWith("opencode error") || why.startsWith("codex error") ? why : why.split(":")[0];
    return { error: `The model's answer could not be used: ${safe}.` };
  }
  return {
    draft, redactor, prepared, laid, original, parsed,
    warnings: rewriteWarnings({ redactedDraft: prepared.redactedDraft, redactedAgents: prepared.redactedAgents, prompt: parsed.prompt }),
    hasSecrets: holdsSecrets || /\[\[SECRET_\d+\]\]/.test(prepared.redactedDraft),
    unknown: unknownPlaceholders(prepared.redactedDraft, parsed.prompt).length > 0,
  };
}
