// Shared rewrite lifecycle for the overlay and background runner.
import { platform } from "os";
import { exec, hc, appHome, home, readTextFile } from "herdr";
import {
  extractDraft, wrapsSecret, createRedactor, prepareMessage, readAgentsMd, stripOneNewline, layoutDraft,
  parseRewrite, parseOpencode, parseCodex, parseClaude, rewriteWarnings, unknownPlaceholders, redactedOriginal,
  validOpencodeSetting, vertexFromOpencodeConfig, parseMachineConfig, rewriteInstructions,
  opencodeCommand, opencodeEnv, resolveOpencodeBin, codexCommand, codexLoginStatusCommand, codexLoginStatusOk,
  claudeCommand, claudeLoginStatusCommand, claudeLoginStatusOk,
  tempDirArgs, isPrivateTempDir, removableTempDir, staleTempDirsCommand, stderrNote,
  CLAUDE_DEFAULT_MODEL, ollamaConfig, pasteLabelProblem, normalizePastedText, pastedTextLabels,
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

export async function loadSettings(dir, cfg) {
  const out = { ...DEFAULTS };
  const backend = cfg?.backend ?? "opencode";
  const chosen = typeof cfg?.model === "string" ? cfg.model : "";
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
  if (chosen) out.model = chosen;
  else if (backend === "codex") out.model = "";
  else if (backend === "claude") out.model = CLAUDE_DEFAULT_MODEL;
  if (backend === "opencode" && out.model.startsWith("google-vertex/") && (!out.vertex_project || !out.vertex_location)) {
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

export async function saveChoice(backend, model) {
  const r = await exec("python3", ["-I", `${ownDir()}/config.py`, `${appHome()}/prompt-improver.json`, backend, model ?? ""], { timeout: 5000 }).catch(() => null);
  if (!r || r.code !== 0) {
    const msg = String(r?.stderr || r?.stdout || "Could not save the model choice.").trim().split("\n")[0];
    throw new Error(msg || "Could not save the model choice.");
  }
  return String(r.stdout ?? "").trim();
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
    const made = await exec("mktemp", tempDirArgs(platform()), { timeout: 5000 });
    const path = made.code === 0 ? made.stdout.replace(/\n$/, "") : "";
    if (!isPrivateTempDir(path)) {
      if (removableTempDir(path)) await exec("rm", ["-rf", "--", path], { timeout: 5000 }).catch(() => {});
      return { error: `Could not create a private temp dir${path && !removableTempDir(path) ? "; an unexpected path was left in place" : ""}.` };
    }
    tmp = path;
    await removeStaleDirs(tmp, settings.timeout_ms);

    let command;
    let args;
    let loginNone = false;
    if (backend === "codex") {
      let instructions;
      try {
        instructions = rewriteInstructions(
          await readTextFile(`${dir}/rewriter/.xdg/opencode/agents/prompt-rewriter.md`),
        );
      } catch {
        return { error: "Could not read the prompt rewriter instructions." };
      }
      const statusCmd = codexLoginStatusCommand({ bin: "codex" });
      const status = await exec(statusCmd.command, statusCmd.args, { cwd: tmp, timeout: 5000 });
      if (!codexLoginStatusOk(status)) {
        return {
          error: `codex is not logged in with a ChatGPT subscription. Log in to codex with ChatGPT, or remove ${appHome()}/prompt-improver.json to use opencode.`,
        };
      }
      ({ command, args } = codexCommand({ bin: "codex", message, instructions, model: settings.model }));
    } else if (backend === "claude") {
      let instructions;
      try {
        instructions = rewriteInstructions(
          await readTextFile(`${dir}/rewriter/.xdg/opencode/agents/prompt-rewriter.md`),
        );
      } catch {
        return { error: "Could not read the prompt rewriter instructions." };
      }
      const statusCmd = claudeLoginStatusCommand({ bin: "claude" });
      const status = await exec(statusCmd.command, statusCmd.args, { cwd: tmp, timeout: 5000 });
      if (!claudeLoginStatusOk(status)) {
        return {
          error: `claude is not logged in with a Claude subscription. Log in to claude, or remove ${appHome()}/prompt-improver.json to use opencode.`,
        };
      }
      ({ command, args } = claudeCommand({ bin: "claude", message, instructions, model: settings.model }));
    } else {
      const which = settings.opencode.startsWith("/")
        ? null
        : await exec("mise", ["which", settings.opencode], { timeout: 5000 }).catch(() => null);
      const bin = resolveOpencodeBin(settings.opencode, which);
      const provider = String(settings.model).split("/")[0];
      let envExtra = {};
      let db = ":memory:";
      if (provider === "ollama") {
        let cfgText = null;
        try {
          cfgText = await readTextFile(`${home()}/.config/opencode/opencode.json`);
        } catch {}
        const oc = typeof cfgText === "string" ? ollamaConfig(cfgText, settings.model.slice(provider.length + 1)) : null;
        if (!oc) {
          return { error: "Ollama needs a provider.ollama block in ~/.config/opencode/opencode.json with npm \"@ai-sdk/openai-compatible\", options.baseURL and this model." };
        }
        const ping = await exec("curl", ["-sf", "-m", "3", "-o", "/dev/null", "--", `${oc.baseURL.replace(/\/$/, "")}/models`], { timeout: 5000 }).catch(() => null);
        if (!ping || ping.code !== 0) {
          return { error: `Ollama is not answering at ${oc.baseURL}. Start it and try again.` };
        }
        envExtra = { OPENCODE_CONFIG_CONTENT: oc.content };
      } else if (provider === "google-vertex") {
        envExtra = { GOOGLE_CLOUD_PROJECT: settings.vertex_project, GOOGLE_VERTEX_LOCATION: settings.vertex_location };
      } else {
        const env = opencodeEnv({ rewriterDir: `${dir}/rewriter`, dataDir: tmp, db: `${tmp}/run.db` });
        const importCmd = ["env", ...env, bin, "auth", "import", "--standalone"];
        const login = await exec("python3", ["-I", `${dir}/login.py`, bin, provider, ...importCmd], { cwd: tmp, timeout: 25000 }).catch(() => null);
        if (!login || login.code !== 0) return { error: "Could not copy the opencode login for this provider." };
        const state = String(login.stdout ?? "").trim();
        if (state === "oauth") {
          const hint = provider === "openai" ? " Set backend codex for OpenAI." : "";
          return { error: `This provider is signed in with OAuth, which the improver does not copy.${hint}` };
        }
        if (state === "copied") db = `${tmp}/run.db`;
        else if (state === "none") loginNone = true;
        else return { error: "Could not copy the opencode login for this provider." };
      }
      ({ command, args } = opencodeCommand({
        bin,
        rewriterDir: `${dir}/rewriter`,
        dataDir: tmp,
        model: settings.model,
        message,
        env: envExtra,
        db,
      }));
    }

    const r = await exec(command, args, { cwd: tmp, timeout: settings.timeout_ms });
    if (r.code === 0) return { stdout: r.stdout };
    const how = r.code == null ? `timed out after ${settings.timeout_ms} ms` : `exit ${r.code}`;
    if (backend === "codex") {
      return {
        error: `codex failed (${how}). Check that codex exec works signed in with a ChatGPT subscription, or remove ${appHome()}/prompt-improver.json to use opencode.`,
      };
    }
    if (backend === "claude") {
      return {
        error: `claude failed (${how}). Check that claude works signed in with a Claude subscription, or remove ${appHome()}/prompt-improver.json to use opencode.`,
      };
    }
    const note = r.code == null ? "" : stderrNote(r.stderr);
    const vertexHint = String(settings.model).startsWith("google-vertex/")
      ? ", and set vertex_project and vertex_location in mod.json, or opencode's google-vertex provider options in ~/.config/opencode/opencode.json, for Vertex models"
      : "";
    const loginHint = loginNone ? " No opencode login was found for this provider; `opencode auth login` adds one." : "";
    return {
      error: `opencode failed (${how})${note ? `: ${note}` : ""}. Check that opencode run -m ${settings.model} works in a shell${vertexHint}.${loginHint}`,
    };
  } catch {
    return { error: `Could not start ${backend === "codex" || backend === "claude" ? backend : "opencode"}.` };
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
  const chipProblem = pasteLabelProblem(kind, draft.text);
  if (chipProblem) return { error: chipProblem };
  if (wrapsSecret(draft)) return { error: "A secret seems to wrap across lines; nothing was sent." };
  const normalizedText = normalizePastedText(draft.text);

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
    prepared = prepareMessage(redactor, { repo, agentsMd, draft: normalizedText }, {
      agentsMdChars: settings.agents_md_chars,
      maxDraftChars: settings.max_draft_chars,
    });
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
  if (pastedTextLabels(prepared.redactedDraft).length !== pastedTextLabels(normalizedText).length) {
    return { error: "A pasted text label looks like a secret where it stands; put a word before it and try again. Nothing was sent." };
  }
  const laid = normalizePastedText(layoutDraft(draft.rows, kind, draft.width));
  const { text: original, extra } = redactedOriginal(redactor, normalizedText, laid);
  const holdsSecrets = extra || prepared.redactedDraft !== normalizedText;
  onRewriting?.({ draft, redactor, prepared, laid, original, holdsSecrets });
  const result = await runRewrite(ownDir(), settings, prepared.message, backend);
  if (stop()) return { stopped: true };
  if (result.error) return { error: result.error };
  let parsed;
  try {
    const raw = backend === "codex" ? parseCodex(result.stdout) : backend === "claude" ? parseClaude(result.stdout) : parseOpencode(result.stdout);
    parsed = parseRewrite(raw, normalizedText.length);
    parsed.prompt = normalizePastedText(parsed.prompt);
    if (pastedTextLabels(normalizedText).length > 0) {
      const problem = pasteLabelProblem("claude", parsed.prompt);
      if (problem) {
        const msg = /only pasted text/.test(problem)
          ? "The model's answer could not be used: it is only pasted text."
          : "The model's answer could not be used: it holds an attachment label.";
        return { error: msg };
      }
    }
  } catch (e) {
    const why = String(e?.message ?? e);
    const safe = why.startsWith("opencode error") || why.startsWith("codex error") || why.startsWith("claude error") ? why : why.split(":")[0];
    return { error: `The model's answer could not be used: ${safe}.` };
  }
  return {
    draft, redactor, prepared, laid, original, parsed,
    warnings: rewriteWarnings({ redactedDraft: prepared.redactedDraft, redactedAgents: prepared.redactedAgents, prompt: parsed.prompt }),
    hasSecrets: holdsSecrets || /\[\[SECRET_\d+\]\]/.test(prepared.redactedDraft),
    unknown: unknownPlaceholders(prepared.redactedDraft, parsed.prompt).length > 0,
  };
}
