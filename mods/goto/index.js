// Everything goto can go to, read from the live app: one item per pane, per tab and per space, each with the
// text fields score.js searches and what a row shows. Rebuilt on every render; the lists are small.
import { spaces, panes, terminals, focused, home, shared } from "herdr";
import { namer, programOf, modStatus } from "./name.js";
import { prText } from "./prs.js";
import { buildIndexData } from "./index-core.js";
import { cleanNames } from "./names.js";

function earlierFrom(value) {
  const out = {};
  for (const [key, entry] of Object.entries(cleanNames(value))) out[key] = entry.old;
  return out;
}

export function buildIndex() {
  return buildIndexData({
    sp: spaces(), ps: panes(), terminals: terminals(), userHome: home(),
    prs: shared("goto.prs") ?? {}, order: shared("agents.order")?.order ?? [],
    recent: shared("goto.recent") ?? [], here: focused(), backPane: shared("goto.back"),
    folderState: shared("space-folders"), name: namer(), programOf, modStatus, prText,
    earlier: earlierFrom(shared("goto.names")),
  });
}

// An agent shows as one, whatever it runs: the tag a row wears while the list is ranked.
export const tagOf = (it) => (it.kind === "pane" ? (it.program?.agent ? "agent" : "pane") : it.kind);
