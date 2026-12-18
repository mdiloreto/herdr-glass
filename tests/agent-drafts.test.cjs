const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");

const helpers = import("../mods/rail-next/views/agent-drafts.mjs");
const screen = (...lines) => ({
  code: 0,
  stdout: JSON.stringify({ complete: true, how: "screen", text: lines.join("\n") }),
});
const codex = (...lines) => screen(...lines,
  "  GPT-6.2-Sol medium · /tmp/probe",
  "             ⚠ 3 warnings · f2 to view",
);
const claude = (...lines) => screen("───────────────────", ...lines, "───────────────────",
  "  Opus 5.5 v2.1.308 /tmp/probe $0.00",
  "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 2 agents",
);
const namedClaude = (...lines) => screen("─────────────────── work-coordinator ─", ...lines, "───────────────────",
  "  Opus 5.5 v2.1.308 /tmp/probe $0.00",
  "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 2 agents",
);
const agent = (address, o = {}) => ({ address, pane: address, status: "idle", seq: 1, app: "codex", ...o });

test("recognizes live multiline Codex and Claude Code drafts and skips empty composers", async () => {
  const { hasDraft } = await helpers;
  assert.equal(hasDraft("codex", codex("› glass draft", "  another line")), true);
  assert.equal(hasDraft("codex", codex("› Ask Codex to do anything")), false);
  assert.equal(hasDraft("codex", codex("› ")), false);
  assert.equal(hasDraft("claude", claude("❯ glass draft", "  another line")), true);
  assert.equal(hasDraft("claude", screen(
    "───────────────────", "❯ glass draft", "───────────────────",
    "  Opus 5.5 v2.1.308 /privat…", "  ⏵⏵ auto mode on (shift+tab",
  )), true);
  assert.equal(hasDraft("claude", claude("❯ ")), false);
  assert.equal(hasDraft("claude", claude('❯ Try "fix lint errors"')), false);
});

test("rejects unreadable screens, history, and prompt-like transcript lines", async () => {
  const { hasDraft } = await helpers;
  assert.equal(hasDraft("codex", { code: 1, stdout: "" }), false);
  assert.equal(hasDraft("codex", { code: 0, stdout: "broken JSON" }), false);
  for (const override of [{ complete: false }, { how: "history" }]) {
    const result = codex("› glass draft");
    result.stdout = JSON.stringify({ ...JSON.parse(result.stdout), ...override });
    assert.equal(hasDraft("codex", result), false);
  }
  assert.equal(hasDraft("codex", screen("› old prompt", "more output")), false);
  assert.equal(hasDraft("codex", codex("› old prompt", "• answer", "› Ask Codex to do anything")), false);
  assert.equal(hasDraft("claude", screen("❯ old prompt", "  ? for shortcuts")), false);
});

test("recognizes named Claude sessions and OpenCode and oh-my-pi composers", async () => {
  const { hasDraft } = await helpers;
  assert.equal(hasDraft("claude", namedClaude("❯ ")), false);
  assert.equal(hasDraft("claude", namedClaude("❯ glass draft")), true);

  const ocEmptySession = screen(
    "Rate limit exceeded. Try again in 2m.",
    "┃  Build · Gemini 4 Neon Vertex",
    "╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "tab agents   ctrl+p commands",
  );
  assert.equal(hasDraft("opencode", ocEmptySession), false);
  const ocHomeEmpty = screen(
    "Rate limit exceeded. Try again in 2m.",
    "┃  Ask anything...",
    "┃  Build auto · Gemini 4 Neon Vertex · xhigh",
    "╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "tab agents   ctrl+p commands",
    "⊙ 4 MCP /mcps … 2.6.4",
  );
  assert.equal(hasDraft("opencode", ocHomeEmpty), false);
  const ocHomeDraft = screen(
    "Rate limit exceeded. Try again in 2m.",
    "┃  glass draft probes",
    "┃  Build · Gemini 4 Neon Vertex",
    "╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "tab agents   ctrl+p commands",
    "⊙ 4 MCP /mcps … 2.6.4",
  );
  assert.equal(hasDraft("opencode", ocHomeDraft), true);
  const ocHomeDraftMultiline = screen(
    "Rate limit exceeded. Try again in 2m.",
    "┃  first line",
    "┃  second line",
    "┃  Build auto · Gemini 4 Neon Vertex · xhigh",
    "╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "tab agents   ctrl+p commands",
    "⊙ 4 MCP /mcps … 2.6.4",
  );
  assert.equal(hasDraft("opencode", ocHomeDraftMultiline), true);

  const ompStatus = " π > ⬢ no-model > 📁 …/probe > ◫ 26K/? ⟲ ▶────";
  const ompEmpty = screen(
    "old output",
    ompStatus,
    "╰─" + " ".repeat(40) + "⇧⇥ to change thinking effort",
  );
  assert.equal(hasDraft("omp", ompEmpty), false);
  const ompDraft = screen("old output", ompStatus, "╰─ glass draft probes");
  assert.equal(hasDraft("omp", ompDraft), true);
  const ompDraftMultiline = screen(
    "old output",
    ompStatus,
    "╰─ glass draft probes",
    "   second line",
  );
  assert.equal(hasDraft("omp", ompDraftMultiline), true);
});

test("rejects composer-like transcript text and non-bottom composers", async () => {
  const { hasDraft } = await helpers;
  const ocTranscript = screen(
    "┃  transcript line",
    "┃  Build · Gemini 4 Neon Vertex",
    "╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "tab agents   ctrl+p commands",
    "some output",
    "more output",
    "more output",
  );
  assert.equal(hasDraft("opencode", ocTranscript), false);
  const ocWrongFooter = screen(
    "┃  glass draft probes",
    "┃  Build · Gemini 4 Neon Vertex",
    "╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "not the footer",
  );
  assert.equal(hasDraft("opencode", ocWrongFooter), false);
  const ocPlaceholder = screen(
    '┃  Ask anything... "Fix a TODO in the codebase"',
    "┃  Build · Gemini 4 Neon Vertex",
    "╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "tab agents   ctrl+p commands",
  );
  assert.equal(hasDraft("opencode", ocPlaceholder), false);

  const ompStatus = " π > ⬢ no-model > 📁 …/probe > ◫ 26K/? ⟲ ▶────";
  assert.equal(hasDraft("omp", screen(
    "old output",
    ompStatus,
    "╰─ glass draft probes",
    "output after",
  )), false);
  assert.equal(hasDraft("omp", screen(
    "old output",
    "not a status bar",
    "╰─ glass draft probes",
  )), false);
  assert.equal(hasDraft("omp", screen(
    "old output",
    ompStatus,
    "╰─ glass draft probes",
    "  two spaces only",
  )), false);
});

test("an OpenCode composer is only the border column directly above its bar", async () => {
  const { hasDraft } = await helpers;
  const bar = "╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀";
  const footer = "tab agents   ctrl+p commands";
  const sent = ["┃  earlier user prompt", "┃  Build · Gemini 4 Neon Vertex", ""];
  assert.equal(hasDraft("opencode", screen(...sent, "┃", "┃  Build · Gemini 4 Neon Vertex", bar, footer)), false);
  assert.equal(hasDraft("opencode", screen(...sent, "┃  glass draft probes", "┃  Build · Gemini 4 Neon Vertex", bar, footer)), true);
  assert.equal(hasDraft("opencode", screen("┃  earlier user prompt", "", "┃  Build · Gemini 4 Neon Vertex", bar, footer)), false);
  assert.equal(hasDraft("opencode", screen("  ┃  other column", "┃  Build · Gemini 4 Neon Vertex", bar, footer)), false);
  assert.equal(hasDraft("opencode", screen("  ┃  glass draft", "  ┃  Build · Gemini 4 Neon Vertex", "  " + bar, footer, "", "")), true);
});

test("real OpenCode home-view captures keep their blank rows and still read as draft or empty", async () => {
  const { hasDraft } = await helpers;
  const raw = (lines) => ({ code: 0, stdout: JSON.stringify({ complete: true, how: "screen", text: lines.join("\n") }) });
  const empty = [
    "                                                                     ▄",
    "                                    █▀▀█ █▀▀█ █▀▀█ █▀▀▄ █▀▀▀ █▀▀█ █▀▀█ █▀▀█",
    "                                    █  █ █  █ █▀▀▀ █  █ █    █  █ █  █ █▀▀▀",
    "                                    ▀▀▀▀ █▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀",
    "",
    "",
    "                  ┃",
    "                  ┃  Ask anything… \"Fix a TODO in the codebase\"",
    "                  ┃",
    "                  ┃  Build · Gemini 4 Neon Vertex",
    "                  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "                  ~/probe  shift+tab agents  ctrl+p commands",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "  ⊙ 4 MCP /mcps                                                                                        2.6.4",
    "",
    ""
  ];
  const draft = [
    "                                                                     ▄",
    "                                    █▀▀█ █▀▀█ █▀▀█ █▀▀▄ █▀▀▀ █▀▀█ █▀▀█ █▀▀█",
    "                                    █  █ █  █ █▀▀▀ █  █ █    █  █ █  █ █▀▀▀",
    "                                    ▀▀▀▀ █▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀",
    "",
    "",
    "                  ┃",
    "                  ┃  glass draft probe",
    "                  ┃",
    "                  ┃  Build · Gemini 4 Neon Vertex",
    "                  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "                  ~/probe  shift+tab agents  ctrl+p commands",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "  ⊙ 4 MCP /mcps                                                                                        2.6.4",
    "",
    ""
  ];
  const multiline = [
    "                                                                     ▄",
    "                                    █▀▀█ █▀▀█ █▀▀█ █▀▀▄ █▀▀▀ █▀▀█ █▀▀█ █▀▀█",
    "                                    █  █ █  █ █▀▀▀ █  █ █    █  █ █  █ █▀▀▀",
    "                                    ▀▀▀▀ █▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀",
    "",
    "",
    "                  ┃",
    "                  ┃  glass draft probe",
    "                  ┃  second line",
    "                  ┃",
    "                  ┃  Build · Gemini 4 Neon Vertex",
    "                  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "                  ~/probe  shift+tab agents  ctrl+p commands",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "  ⊙ 4 MCP /mcps                                                                                        2.6.4",
    "",
    ""
  ];
  assert.equal(hasDraft("opencode", raw(empty)), false);
  assert.equal(hasDraft("opencode", raw(draft)), true);
  assert.equal(hasDraft("opencode", raw(multiline)), true);
});

test("reads only eligible idle agents, clears stale detections, and keeps agent status", async () => {
  const { createDraftMonitor } = await helpers;
  const idle = agent("idle");
  let live = [idle, agent("busy", { status: "working" }), agent("other", { app: "gemini" })];
  const reads = [];
  let result = codex("› glass draft");
  const monitor = createDraftMonitor(() => live, async (address) => {
    reads.push(address);
    if (result === null) throw Error("unreachable");
    return result;
  });
  const refresh = () => monitor.refresh(() => {});
  await refresh();
  assert.deepEqual(reads, ["idle"]);
  assert.equal(monitor.has(idle), true);
  assert.equal(idle.status, "idle");
  assert.equal(monitor.has({ ...idle, seq: 2 }), false);
  assert.equal(monitor.has({ ...idle, status: "working" }), false);

  result = codex("› Ask Codex to do anything");
  await refresh();
  assert.equal(monitor.has(idle), false);
  result = codex("› glass draft");
  await refresh();
  result = null;
  await refresh();
  assert.equal(monitor.has(idle), false);

  result = codex("› glass draft");
  await refresh();
  live = [];
  await refresh();
  assert.equal(monitor.has(idle), false);
});

test("bounds polling and ignores a response when the agent changes mid-read", async () => {
  const { createDraftMonitor } = await helpers;
  let live = Array.from({ length: 6 }, (_, i) => agent(String(i)));
  const first = live[0];
  const pending = [];
  const monitor = createDraftMonitor(() => live, (address) => new Promise((resolve) => {
    pending.push({ address, resolve });
  }));
  const refresh = () => monitor.refresh(() => {});
  const initial = refresh();
  await refresh();
  assert.deepEqual(pending.map(({ address }) => address), ["0", "1", "2", "3"]);
  live = [{ ...first, status: "working" }, ...live.slice(1)];
  for (const item of pending.splice(0)) item.resolve(codex("› glass draft"));
  await initial;
  assert.equal(monitor.has(first), false);
  const next = refresh();
  assert.ok(pending.some(({ address }) => address === "4"));
  assert.ok(pending.some(({ address }) => address === "5"));
  for (const item of pending.splice(0)) item.resolve(codex("› "));
  await next;
});

test("polls OpenCode and oh-my-pi agents and skips unsupported apps", async () => {
  const { createDraftMonitor } = await helpers;
  const oc = agent("oc", { app: "opencode" });
  const omp = agent("omp", { app: "omp" });
  const ohmy = agent("ohmy", { app: "oh-my-pi" });
  const gem = agent("gem", { app: "gemini" });
  const ompStatus = " π > ⬢ no-model > 📁 …/probe > ◫ 26K/? ⟲ ▶────";
  const results = {
    oc: screen(
      "┃  glass draft probes",
      "┃  Build · Gemini 4 Neon Vertex",
      "╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
      "tab agents   ctrl+p commands",
    ),
    omp: screen("old output", ompStatus, "╰─ glass draft probes"),
    ohmy: screen("old output", ompStatus, "╰─ glass draft probes"),
    gem: codex("› glass draft"),
  };
  const reads = [];
  const monitor = createDraftMonitor(() => [oc, omp, ohmy, gem], async (address) => {
    reads.push(address);
    return results[address];
  });
  await monitor.refresh(() => {});
  assert.deepEqual(reads, ["oc", "omp", "ohmy"]);
  assert.equal(monitor.has(oc), true);
  assert.equal(monitor.has(omp), true);
  assert.equal(monitor.has(ohmy), true);
  assert.equal(monitor.has(gem), false);
});

test("reads the focused idle agent on every refresh within the four-read bound", async () => {
  const { createDraftMonitor } = await helpers;
  const live = Array.from({ length: 6 }, (_, i) => agent(String(i), { focused: i === 5 }));
  const reads = [];
  const monitor = createDraftMonitor(() => live, async (address) => {
    reads.push(address);
    return codex("› glass draft");
  });
  await monitor.refresh(() => {});
  assert.equal(reads.length, 4);
  assert.equal(reads[0], "5", `focused agent read first: ${reads}`);
  reads.length = 0;
  await monitor.refresh(() => {});
  assert.equal(reads.length, 4);
  assert.equal(reads[0], "5", `focused agent read again: ${reads}`);
  assert.equal(monitor.has(live[5]), true);
});

test("promotes draft rows into idle slots and enables the feature in glass-insights", async () => {
  const { promoteDrafts } = await helpers;
  const idle = agent("idle");
  const busy = agent("busy", { status: "working" });
  const draft = agent("draft");
  assert.deepEqual(promoteDrafts([idle, busy, draft], new Set(["draft"])), [draft, busy, idle]);
  for (const name of ["glass-insights"]) {
    const root = JSON.parse(readFileSync(join(__dirname, "../layouts", `${name}.json`), "utf8"));
    const source = JSON.stringify(root);
    assert.match(source, /"mod":"rail-next","props":\{"view":"agents","showDrafts":true\}/);
  }
});

test("idleColor uses the theme's idle color, falling back to dim and never ansi2", async () => {
  const { idleColor } = await helpers;
  assert.equal(idleColor({ ansi2: "#0a0", idle: "#888" }), "#888");
  assert.equal(idleColor({ idle: "#888" }), "#888");
  assert.equal(idleColor({ dim: "#666" }), "#666");
  assert.equal(idleColor({ ansi2: "#0a0", dim: "#666" }), "#666");
});

test("idleRingColor greys a draft and otherwise uses the theme's idle color", async () => {
  const { idleRingColor } = await helpers;
  const theme = { ansi2: "#0a0", idle: "#888", dim: "#666", muted: "#999" };
  assert.equal(idleRingColor(theme, false, false), "#888");
  assert.equal(idleRingColor(theme, false, true), "#888");
  assert.equal(idleRingColor(theme, true, false), "#888");
  assert.equal(idleRingColor(theme, true, true), "#999");
  assert.equal(idleRingColor({ dim: "#666", muted: "#999" }, true, false), "#666");
});

test("agent-drafts never uses the ansi2 terminal green", async () => {
  const source = readFileSync(join(__dirname, "../mods/rail-next/views/agent-drafts.mjs"), "utf8");
  assert.ok(!source.includes("ansi2"));
});
