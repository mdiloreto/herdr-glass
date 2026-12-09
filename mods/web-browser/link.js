// Cmd/Ctrl-clicks follow the one-shot destination, or the default loopback rule.
import { setShared } from "herdr";
import { activeArm, isLoopback, normalizeUrl, openUrl, sourcePane, ARMED_KEY } from "./open.js";

export async function handleLink({ link, source }) {
  if (link?.kind !== "url") return "pass";
  const url = normalizeUrl(link.url ?? link.raw);
  if (!source || !url || (source.machine !== null && (typeof source.machine !== "string" || !source.machine))) return "pass";
  const arm = activeArm();
  const loopback = isLoopback(url);
  if (!arm && !loopback) return "pass";
  const hasPane = Boolean(sourcePane(source));
  const layoutTerminal = source.pane === null && typeof source.terminal === "string" && Boolean(source.terminal);
  const usesArm = arm && (hasPane || (arm.mode === "laptop" && layoutTerminal));
  if (!hasPane && !usesArm && !(source.machine && loopback)) return "pass";
  if (usesArm) setShared(ARMED_KEY, 0);
  await openUrl({ ...source, url, mode: usesArm ? arm.mode : "terminal" });
  return "handled";
}
