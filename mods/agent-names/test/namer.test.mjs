import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  MAX_NAME,
  ROLE_GLYPHS,
  buildPrompt,
  canApplyInferredName,
  cleanAgentTitle,
  cleanReply,
  detectTabRole,
  detectTerminalRole,
  extractAnchor,
  formatTabName,
  homeMachineForPane,
  paneTerminalInfo,
  rolePrefixChanged,
  ruleName,
  resolvePaneTerminal,
  shouldSkipNaming,
  stripFrontmatter,
  shouldKeepTypedTabName,
  typedName,
} from "../namer.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const modRoot = path.resolve(__dirname, "..");

test("constants match contract", () => {
  assert.equal(MAX_NAME, 36);
  assert.deepEqual(ROLE_GLYPHS, { coordinator: "◈", driver: "↳", unit: "·" });
});

test("detectTerminalRole detects unit, driver, coordinator, and lane metadata", () => {
  const coord = {
    address: "linux/t3n",
    labels: { "agent.title": "JPDM" },
  };
  const driver = {
    address: "linux/t5",
    labels: {
      lane_mode: "driver",
      lane_of: "t3n",
      lane_name: "wa-docs",
      lane_state: "running",
      lane_note: "Review PR #29 whatsapp documents",
    },
  };
  const unit = {
    address: "linux/t6",
    labels: {
      lane_mode: "unit",
      lane_of: "t3n",
      lane_name: "schema-check",
      lane_state: "done",
      lane_note: "Check DO-507 schema",
    },
  };
  const all = [coord, driver, unit];

  assert.deepEqual(detectTerminalRole(coord, all), {
    role: "coordinator",
    coordinator: null,
    childCount: 2,
    laneName: null,
    laneState: null,
    laneNote: null,
  });

  assert.deepEqual(detectTerminalRole(driver, all), {
    role: "driver",
    coordinator: "linux/t3n",
    childCount: 0,
    laneName: "wa-docs",
    laneState: "running",
    laneNote: "Review PR #29 whatsapp documents",
  });

  assert.deepEqual(detectTerminalRole(unit, all), {
    role: "unit",
    coordinator: "linux/t3n",
    childCount: 0,
    laneName: "schema-check",
    laneState: "done",
    laneNote: "Check DO-507 schema",
  });
});

test("detectTerminalRole handles parent field and local addresses", () => {
  const parent = { address: "t1", labels: {} };
  const child = { address: "t2", parent: "t1", labels: {} };
  const all = [parent, child];

  assert.equal(detectTerminalRole(parent, all).role, "coordinator");
  assert.equal(detectTerminalRole(parent, all).childCount, 1);
  assert.deepEqual(detectTerminalRole(child, all), {
    role: "driver",
    coordinator: "t1",
    childCount: 0,
    laneName: null,
    laneState: null,
    laneNote: null,
  });
});

test("detectTerminalRole never collides bare IDs across different machines", () => {
  const macCoord = { address: "mac/t3n", labels: {} };
  const linuxChild = { address: "linux/t5", labels: { lane_of: "t3n" } };
  const localTerm = { address: "t3n", labels: {} };
  const all = [macCoord, linuxChild, localTerm];

  assert.deepEqual(detectTerminalRole(macCoord, all), {
    role: null,
    coordinator: null,
    childCount: 0,
    laneName: null,
    laneState: null,
    laneNote: null,
  });
  assert.deepEqual(detectTerminalRole(localTerm, all), {
    role: null,
    coordinator: null,
    childCount: 0,
    laneName: null,
    laneState: null,
    laneNote: null,
  });
  const childInfo = detectTerminalRole(linuxChild, all);
  assert.equal(childInfo.role, "driver");
  assert.equal(childInfo.coordinator, null);
});

test("detectTerminalRole uses terminal machine and machine_id for bare addresses", () => {
  const a = { address: "t1", machine: "linux", labels: {} };
  const b = { address: "t1", machine: "mac", labels: {} };
  const c = { address: "t2", machine: "linux", labels: { lane_of: "t1" } };
  const all = [a, b, c];

  assert.equal(detectTerminalRole(a, all).role, "coordinator");
  assert.equal(detectTerminalRole(a, all).childCount, 1);
  assert.equal(detectTerminalRole(b, all).role, null);
  assert.equal(detectTerminalRole(b, all).childCount, 0);
  assert.equal(detectTerminalRole(c, all).coordinator, "linux/t1");
  assert.equal(paneTerminalInfo({ terminal: "t1" }, { machine: "linux" }, all).role.role, "coordinator");
  assert.equal(paneTerminalInfo({ terminal: "t1" }, { machine: "mac" }, all).role.role, null);

  const macById = { address: "t1", machine_id: "mac", labels: {} };
  const macChild = { address: "t3", machine_id: "mac", labels: { lane_of: "t1" } };
  const qualifiedLinuxChild = { address: "t4", machine: "linux", labels: { lane_of: "mac/t1" } };
  const qualifiedTerminals = [a, macById, macChild, qualifiedLinuxChild];
  assert.equal(detectTerminalRole(macById, qualifiedTerminals).childCount, 2);
  assert.equal(detectTerminalRole(a, qualifiedTerminals).childCount, 0);
});

test("detectTerminalRole leaves bare references unresolved when owner machine is ambiguous", () => {
  const a = { address: "t1", machine: "linux", labels: {} };
  const b = { address: "t1", machine: "mac", labels: {} };
  const child = { address: "t2", labels: { lane_of: "t1" } };
  assert.equal(detectTerminalRole(a, [a, b, child]).childCount, 0);
  assert.equal(detectTerminalRole(b, [a, b, child]).childCount, 0);
  assert.equal(detectTerminalRole(child, [a, b, child]).coordinator, null);
});

test("resolvePaneTerminal uses pane or space machine and rejects ambiguous bare addresses", () => {
  const linux = { address: "t1", machine: "linux", labels: { "agent.title": "Linux Work" } };
  const mac = { address: "t1", machine_id: "mac", labels: { "agent.title": "Mac Work" } };
  const all = [linux, mac];

  assert.equal(resolvePaneTerminal({ terminal: "t1", machine: "linux" }, {}, all), linux);
  assert.equal(resolvePaneTerminal({ terminal: "t1" }, { machine: "mac" }, all), mac);
  assert.equal(resolvePaneTerminal({ terminal: "t1" }, { machine_id: "linux" }, all), linux);
  assert.equal(resolvePaneTerminal({ terminal: "t1" }, {}, all), null);
  assert.equal(resolvePaneTerminal({ terminal: "mac/t1" }, {}, all), mac);
  assert.equal(resolvePaneTerminal({ terminal: "mac/t1" }, { machine: "linux" }, all), mac);
  assert.equal(paneTerminalInfo({ terminal: "t1" }, {}, all).terminal, null);
});

test("home machine lookup uses pane or space identity without guessing", () => {
  assert.equal(homeMachineForPane({ terminal: "t1", machine: "linux" }, {}), "linux");
  assert.equal(homeMachineForPane({ terminal: "t1", machine_id: "mac" }, {}), "mac");
  assert.equal(homeMachineForPane({ terminal: "t1" }, { machine: "linux" }), "linux");
  assert.equal(homeMachineForPane({ terminal: "t1" }, { machine_id: "mac" }), "mac");
  assert.equal(homeMachineForPane({ terminal: "linux/t1" }, { machine: "mac" }), "linux");
  assert.equal(homeMachineForPane({ terminal: "t1" }, {}), null);
  assert.notEqual(
    homeMachineForPane({ terminal: "t1", machine: "linux" }, {}),
    homeMachineForPane({ terminal: "t1", machine: "mac" }, {}),
  );
});

test("detectTerminalRole respects machine-qualified parent and lane references", () => {
  const linuxParent = { address: "linux/t3n", labels: {} };
  const macParent = { address: "mac/t3n", labels: {} };
  const child = { address: "linux/t5", parent: "mac/t3n", labels: { lane_of: "mac/t3n" } };
  assert.equal(detectTerminalRole(child, [linuxParent, macParent, child]).coordinator, "mac/t3n");
  assert.equal(detectTerminalRole(linuxParent, [linuxParent, macParent, child]).childCount, 0);

  const mismatched = { address: "linux/t6", parent: "linux/t3n", labels: { lane_of: "mac/t3n" } };
  const result = detectTerminalRole(mismatched, [linuxParent, macParent, mismatched]);
  assert.equal(result.coordinator, "mac/t3n");
  assert.equal(result.role, "driver");
  assert.equal(detectTerminalRole(linuxParent, [linuxParent, macParent, mismatched]).childCount, 0);
  assert.equal(detectTerminalRole(macParent, [linuxParent, macParent, mismatched]).childCount, 1);

  const unresolved = { address: "linux/t7", parent: "mac/t3n", labels: {} };
  assert.equal(detectTerminalRole(unresolved, [linuxParent, unresolved]).coordinator, null);
});

test("detectTerminalRole falls back to coordinator title pattern in session labels", () => {
  for (const [key, title] of [
    ["agent.title", "ISW Coordinator"],
    ["session.title", "Coordinador JPDM"],
    ["claude.title", "coord wp-agents"],
    ["agy.title", "Infra Coord"],
  ]) {
    const term = { address: "t9", labels: { [key]: title } };
    assert.equal(detectTerminalRole(term, [term]).role, "coordinator", `${key}: ${title}`);
  }

  const plain = { address: "t10", labels: { "agent.title": "Fix login bug" } };
  assert.equal(detectTerminalRole(plain, [plain]).role, null);
});

test("detectTabRole applies priority coordinator > driver > unit > null", () => {
  assert.equal(detectTabRole([{ role: "unit" }, { role: "driver" }, { role: "coordinator" }]), "coordinator");
  assert.equal(detectTabRole([{ role: "unit" }, { role: "driver" }]), "driver");
  assert.equal(detectTabRole([{ role: null }, { role: "unit" }]), "unit");
  assert.equal(detectTabRole([{ role: null }]), null);
  assert.equal(detectTabRole([]), null);
});

test("extractAnchor extracts canonical Jira tickets and PR references in order", () => {
  assert.equal(extractAnchor("working on do-507 auth"), "DO-507");
  assert.equal(extractAnchor("ticket DOSD-4854 deploy"), "DOSD-4854");
  assert.equal(extractAnchor("review pr 29 wa docs"), "PR#29");
  assert.equal(extractAnchor("merge PR #338 now"), "PR#338");
  assert.equal(extractAnchor("check pr#42"), "PR#42");
  assert.equal(extractAnchor("PR #29 for DO-507"), "PR#29");
  assert.equal(extractAnchor("DO-507 fixes PR #29"), "DO-507");
  assert.equal(extractAnchor("plain task without anchor"), null);
  assert.equal(extractAnchor(null), null);
});

test("formatTabName applies Title Case, acronyms, codes, anchors, role prefix, idempotency, and truncation", () => {
  assert.equal(formatTabName("fix auth bug"), "Fix Auth Bug");
  assert.equal(formatTabName("wp-agents"), "WP-Agents");
  assert.equal(formatTabName("isw automation", "coordinator"), "◈ ISW Automation");
  assert.equal(formatTabName("pr 29 wa documents", "driver"), "↳ PR#29 WA Documents");
  assert.equal(formatTabName("do-507 api ci ui cli", "unit"), "· DO-507 API CI UI CLI");
  assert.equal(formatTabName("oauth wi-fi macos ios"), "OAuth Wi-Fi macOS iOS");
  assert.equal(formatTabName("optimización de espacios"), "Optimización De Espacios");
  assert.equal(formatTabName("revisión del API de configuración"), "Revisión Del API De Configuración");
  assert.equal(formatTabName("ssh dns apm pdf utn"), "SSH DNS APM PDF UTN");
  assert.equal(formatTabName("jpdm agc arca gym isp"), "JPDM AGC ARCA GYM ISP");
  assert.equal(formatTabName("rtk pr prs"), "RTK PR PRs");
  assert.equal(formatTabName("r7r5 p1 p2 p3 l25"), "R7R5 P1 P2 P3 L25");

  // Idempotent: never double-prefixes
  assert.equal(formatTabName("◈ JPDM", "coordinator"), "◈ JPDM");
  assert.equal(formatTabName("↳ ◈ PR#29 wa docs", "driver"), "↳ PR#29 WA Docs");
  assert.equal(formatTabName("◈ ↳ · JPDM", "coordinator"), "◈ JPDM");
  assert.equal(formatTabName("◈ JPDM", null), "JPDM");

  // Strips invisible chars, quotes, trailing punctuation, and stale suffix
  assert.equal(formatTabName('"\u200Bherdr quotas." · stale', "coordinator"), "◈ Herdr Quotas");

  // Truncates at word boundary within MAX_NAME while keeping prefix glyph
  const long = formatTabName("investigate extremely verbose kubernetes cluster networking issue", "driver");
  assert.ok(long.startsWith("↳ "));
  assert.ok(long.length <= MAX_NAME, `expected <= ${MAX_NAME}, got ${long.length}: "${long}"`);
  assert.equal(long, "↳ Investigate Extremely Verbose");

  // Empty input stays empty
  assert.equal(formatTabName("   ", "coordinator"), "");
  assert.equal(formatTabName("◈  ", "coordinator"), "");
});

test("naming retry policy skips identical fingerprints but permits meaningful immediate changes", () => {
  const last = { fp: "same", at: 100 };
  assert.equal(shouldSkipNaming({ last, fp: "same", genericName: true, now: 999999, windowMs: 600000 }), true);
  assert.equal(shouldSkipNaming({ last, fp: "new", genericName: true, now: 200, windowMs: 600000 }), false);
  assert.equal(shouldSkipNaming({ last, fp: "new", genericName: false, now: 200, windowMs: 600000 }), true);
  assert.equal(shouldSkipNaming({ last, fp: "new", genericName: false, now: 700000, windowMs: 600000 }), false);
});

test("role prefix transitions bypass cooldown unless the tab name is human-owned", () => {
  assert.equal(rolePrefixChanged("↳ Work", "coordinator"), true);
  assert.equal(rolePrefixChanged("◈ Work", null), true);
  assert.equal(rolePrefixChanged("◈ Work", "coordinator"), false);
  assert.equal(rolePrefixChanged("↳ Work", "coordinator", true), false);
});

test("cleanReply accepts up to 48-char lines", () => {
  const line = "Review Long PR#29 WA Documents Pipeline Now";
  assert.equal(line.length, 43);
  assert.ok(cleanReply(line).length > 0);
});

test("cleanAgentTitle strips spinners, OpenCode, Pi, and Codex wrappers", () => {
  assert.equal(cleanAgentTitle("⠋ Fix tab titles", { key: "claude" }), "Fix tab titles");
  assert.equal(cleanAgentTitle("OC | Fix tab naming", { key: "opencode" }), "Fix tab naming");
  assert.equal(cleanAgentTitle("π - Refactor auth - my-repo", { key: "pi" }, "my-repo"), "Refactor auth");
  assert.equal(
    cleanAgentTitle("Verificar uso de RTK en dotfiles | mateod", { key: "codex" }),
    "Verificar uso de RTK en dotfiles",
  );
  // Also works when program is omitted
  assert.equal(cleanAgentTitle("OC | Quick check"), "Quick check");
  assert.equal(cleanAgentTitle("Verificar uso de RTK en dotfiles | mateod"), "Verificar uso de RTK en dotfiles");
});

test("buildPrompt includes Role and lane fields with note capped at 160 chars", () => {
  const longNote = "x".repeat(200);
  const prompt = buildPrompt({
    space: "Work",
    role: "driver",
    typed: null,
    panes: [
      {
        program: "Claude",
        shell: false,
        status: "running",
        laneName: "wa-docs",
        laneOf: "JPDM",
        laneState: "active",
        laneNote: longNote,
        session: "wa documents",
        folder: "~/vscode/jpdm",
        branch: "feat/wa-docs",
      },
    ],
  });

  assert.match(prompt, /^Space: Work\nRole: driver\nPane 1: /);
  assert.ok(prompt.includes('lane "wa-docs"'));
  assert.ok(prompt.includes('of "JPDM"'));
  assert.ok(prompt.includes("state active"));
  const noteMatch = prompt.match(/note "([^"]+)"/);
  assert.ok(noteMatch);
  assert.equal(noteMatch[1].length, 160);
});

test("ruleName formats with role and prepends laneNote anchor when missing", () => {
  const name = ruleName({
    role: "driver",
    panes: [
      {
        program: "Claude",
        shell: false,
        session: "wa documents",
        laneNote: "Working on PR #29 docs",
        folderName: "jpdm",
      },
    ],
  });
  assert.equal(name, "↳ PR#29 WA Documents");

  // Does not duplicate anchor already in session name
  const noDup = ruleName({
    role: "driver",
    panes: [
      {
        program: "Claude",
        shell: false,
        session: "do-507 fix pipeline",
        laneNote: "DO-507 deploy fix",
        folderName: "infra",
      },
    ],
  });
  assert.equal(noDup, "↳ DO-507 Fix Pipeline");
});

test("typedName keeps glyph names with unknown ownership as hints and detects later manual edits", () => {
  assert.deepEqual(
    typedName({ named: true, name: "◈ Mi Proyecto" }, { owned: undefined, pending: undefined, typed: undefined, seen: undefined }),
    { restart: false },
  );
  assert.deepEqual(
    typedName({ named: true, name: "◈ Custom" }, { owned: "◈ JPDM", pending: undefined, typed: undefined, seen: "◈ JPDM" }),
    { restart: true },
  );
});

test("active human tab names remain hints and can be replaced by inferred names", () => {
  const active = {
    typed: "◈ Mi Proyecto",
    panes: [{ shell: false, session: "Mi Proyecto", step: "Working" }],
  };
  assert.equal(shouldKeepTypedTabName(active), false);
  assert.equal(canApplyInferredName(
    { id: "tab-1", name: active.typed },
    "◈ Nuevo Título",
    false,
  ), true);

  assert.equal(shouldKeepTypedTabName({
    typed: active.typed,
    panes: [{ shell: true, session: null, step: null }],
  }), true);
});

test("tab-namer prompt files stay in sync with preserved frontmatter", () => {
  const agyMd = fs.readFileSync(path.join(modRoot, "namer/.agents/agents/tab-namer.md"), "utf8");
  const ocMd = fs.readFileSync(path.join(modRoot, "namer/.xdg/opencode/agents/tab-namer.md"), "utf8");

  assert.match(agyMd, /^---\n[\s\S]*name: tab-namer[\s\S]*tools: \[\][\s\S]*---/);
  assert.match(ocMd, /^---\n[\s\S]*mode: primary[\s\S]*permissions:[\s\S]*---/);

  const agyBody = stripFrontmatter(agyMd);
  const ocBody = stripFrontmatter(ocMd);
  assert.equal(agyBody, ocBody);
  assert.match(agyBody, /Title Case/);
  assert.match(agyBody, /32 characters/);
  assert.match(agyBody, /Role: coordinator/);
  assert.match(agyBody, /lane_note|note/);
});
