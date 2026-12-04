const APPS = new Map([
  ["claude", "claude-code"], ["claude-code", "claude-code"], ["opencode", "opencode"],
  ["pi", "pi"], ["omp", "pi"], ["codex", "codex"],
]);
export const appOf = (entry) => APPS.get(entry?.app) ?? APPS.get(entry?.program?.key);

export function isRemote(terminal, ...metadata) {
  return terminal.includes("/") || metadata.some((info) => Boolean(info?.machine));
}

export function timelineTarget(terminal, info) {
  const status = info.status;
  const app = appOf(status);
  if (!app || info.state === "dead" || info.finished_ms != null) return null;
  const target = {
    terminal, app, pid: info.foreground?.pid ?? info.pid,
    cwd: info.cwd || info.foreground?.cwd,
  };
  if (target.app === "pi") target.session = info.labels?.["pi.session"];
  if (target.app === "opencode") {
    // Records are also retained for background threads. Match the reported status
    // and require one exact identity; a launcher script or cwd cannot identify it.
    const records = Object.entries(info.records ?? {}).filter(([id, record]) =>
      /^ses_[a-zA-Z0-9]+$/.test(id) && record?.app === status.app);
    const matching = records.filter(([, record]) => record.state === status.state && record.title === status.title);
    if (matching.length === 1) target.session = matching[0][0];
    if (!records.length) {
      target.title = status.title || /^OC \| ([^\r\n]+)$/.exec(info.title ?? "")?.[1];
      target.since = info.created_ms;
    }
  }
  return target;
}
