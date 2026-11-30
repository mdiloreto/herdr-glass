// Cmd-clicks open in terminal-browser when armed or on loopback; otherwise the app handles them.
import { panes, shared, setShared } from "herdr";
import { openUrl, ARMED_KEY } from "./open.js";

const LOOPBACK = /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{1,5})?(?:[/?#]|$)/i;

export async function handleLink({ link, source }) {
  if (link?.kind !== "url") return "pass";
  if (!source?.pane || !panes().some((p) => p.pane === source.pane)) return "pass";
  const raw = link.raw ?? "";
  const armedUntil = shared(ARMED_KEY);
  const armed = typeof armedUntil === "number" && armedUntil > Date.now();
  if (!armed && !LOOPBACK.test(raw)) return "pass";
  if (armed) setShared(ARMED_KEY, 0);
  await openUrl({ url: raw, machine: source.machine, pane: source.pane, tab: source.tab });
  return "handled";
}