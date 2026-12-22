// Copied from JinJieBeWater/herdr-t3@17bbad1f7206ce4c5fb165059976887fde6a0fbc, mods/t3-picker/name.js.
// Licensed under Apache-2.0; modified. Line ranges: PROVENANCE.md.
// What a pane is called, as t3-picker's namer (copy), except that an agent's own session name, the label its
// statusline puts on the terminal (claude.title, as agent-names reads it), comes first. A pane's header title
// (shared "pane-heads") wins when present, so Go To finds what the header shows.
import { terminals, spaces, shared } from "herdr";
import { plainLine, stripCodexSuffix } from "./score.js";
import { isAgyProgram } from "./agent-kind.js";

const clean = (s) => plainLine(s).replace(/^[^\p{L}\p{N}]+/u, "").trim();
const cleanTitle = (s, program) => {
  const title = clean(s);
  return program?.key === "codex" ? stripCodexSuffix(title) : title;
};
const MARK = { pi: /^π - /u, opencode: /^OC \| / };
const OWN = {
  pi: (s, folder) => { s = s.replace(MARK.pi, ""); return folder && s.endsWith(` - ${folder}`) ? s.slice(0, -folder.length - 3) : s; },
  opencode: (s) => s.replace(MARK.opencode, ""),
};

// What a pane runs, for its icon: its program, or for a mod pane what its mod gives in shared("<mod>.program").
export const programOf = (x) => x.mod ? shared(`${x.mod}.program`) ?? null : x.program;

// What a mod pane reports of its tab in shared("<mod>.status"), as the word an agent would.
export const modStatus = (x) => shared(`${x.mod}.status`)?.[x.tab] ?? null;

function sessionLabel(program, labels) {
  if (!program?.agent || !labels) return null;
  const keys = [
    "agent.title",
    "session.title",
    ...(isAgyProgram(program) ? ["agy.title"] : []),
    "claude.title",
  ];
  for (const k of keys) {
    const val = labels[k]?.trim();
    if (val) return val;
  }
  return null;
}

// Snapshot once per index build; the returned function takes a pane.
export function namer({ skipModHead = false } = {}) {
  const term = new Map(terminals().map((k) => [k.address, k]));
  const tabs = new Map(spaces().flatMap((s) => s.tabs.map((c) => [c.id, { ...c, space: s.name }])));
  // Read once per build: header titles change live, but a build is a snapshot.
  const heads = shared("pane-heads");
  return (x) => {
    const rawHead = heads?.[x.pane]?.title;
    if (x.mod) {
      // Its header is the open file: kept beside the mod's own title, and out of the stored names, which would
      // otherwise collect every file opened.
      const file = skipModHead ? "" : plainLine(rawHead); // whole, so ".env" keeps its dot
      const own = cleanTitle(shared(`${x.mod}.titles`)?.[x.tab] || x.title, x.program);
      return file && file !== own ? [file, own].filter(Boolean).join(" · ") : own;
    }
    const head = cleanTitle(rawHead, x.program);
    if (head) return head;
    const address = x.address ?? x.terminal;
    const termLabels = term.get(address)?.labels;
    const session = sessionLabel(x.program, termLabels);
    if (session) return cleanTitle(session, x.program);
    const tab = tabs.get(x.tab);
    // A title that only names the folder says what the space already does.
    const folder = (term.get(address)?.cwd ?? x.cwd ?? "").split(/[\\/]/).pop();
    const own = OWN[x.program?.key];
    // An agent's title outlives it: not an agent and in an agent's marks, the title is one left behind.
    const left = !x.program?.agent && Object.values(MARK).some((m) => m.test(clean(x.title)));
    const title = cleanTitle(x.title, x.program);
    const live = left ? "" : own ? own(title, folder) : title;
    // Read from the uncleaned title: clean() takes the "~/" that marks a path. After "/a/b" more words make it a
    // title: "/api/v1 endpoint refactor".
    const path = /^[^\p{L}\p{N}~/]*(?:~(?:[\\/]|$)|\/[^\s/]+\/\S*$|[A-Za-z]:\\)/u;
    const isPath = path.test(plainLine(x.title)) || path.test(live);
    const telling = live && !isPath && live !== x.program?.name && live.toLowerCase() !== x.program?.key
      && !live.includes("@") && live !== address
      && live !== folder && live !== (x.space_name ?? tab?.space);
    return (x.program?.key === "pi" && term.get(address)?.labels?.["pi.session"])
      // An agent's live title goes before the tab's name, which index-core shows as the label anyway.
      || (x.program?.agent && telling && live)
      || (x.status != null && tab?.named && tab.name)
      || (telling && live) || x.program?.name || address || "shell";
  };
}
