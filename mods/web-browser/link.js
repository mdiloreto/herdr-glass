// Cmd/Ctrl-clicks follow the one-shot arm (or future prefix click), or remote-only loopback.
import { setShared } from "herdr";
import { activeArm, isLoopback, normalizeUrl, openUrl, sourcePane, ARMED_KEY } from "./open.js";

export async function handleLink({ link, source, prefix = null }) {
  if (link?.kind !== "url") return "pass";
  const url = normalizeUrl(link.url ?? link.raw);
  if (!source || !url || (source.machine !== null && (typeof source.machine !== "string" || !source.machine))) return "pass";
  const arm = activeArm();
  const hasPrefix = Boolean(prefix);
  const remoteLoopback = Boolean(source.machine) && isLoopback(url);
  if (!arm && !hasPrefix && !remoteLoopback) return "pass";
  const hasPane = Boolean(sourcePane(source));
  const layoutTerminal = source.pane === null && typeof source.terminal === "string" && Boolean(source.terminal);
  const usesArm = Boolean(arm) && (hasPane || (arm.mode === "laptop" && layoutTerminal));
  if (!hasPane && !usesArm && !remoteLoopback) return "pass";
  if (usesArm) setShared(ARMED_KEY, 0);
  await openUrl({ ...source, url, mode: usesArm ? arm.mode : "terminal" });
  return "handled";
}
