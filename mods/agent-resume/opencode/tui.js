// Reports the open session with the Program Resume Protocol (OSC 7577), so herdr-core
// brings a terminal lost to a reboot back as `opencode -s <session>` in its folder.
// opencode deletes OSC7577_TOKEN at startup before its renderer reads it; Linux keeps
// the starting environment in /proc/self/environ. Elsewhere this does nothing.
// opencode loads it when ~/.config/opencode/cli.json lists
// "../herdr-app/mods/agent-resume/opencode" in `plugins`. A relative entry resolves
// against the folder of cli.json, which reaches the pack's mod under the default
// Herdr App home ~/.config/herdr-app.
import { accessSync, constants, readFileSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

function startToken() {
  try {
    const env = readFileSync("/proc/self/environ", "latin1").split("\0");
    return env.find((e) => e.startsWith("OSC7577_TOKEN="))?.slice("OSC7577_TOKEN=".length) ?? "";
  } catch {
    return "";
  }
}

// The resumed command gets none of this environment: name opencode by absolute path.
function opencodePath() {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    try {
      accessSync(join(dir, "opencode"), constants.X_OK);
      return join(dir, "opencode");
    } catch {}
  }
  return "opencode";
}

export default {
  id: "herdr.core.resume",
  setup(api) {
    const renderer = api.renderer;
    const token = startToken();
    if (!token || typeof renderer?.setProgramResume !== "function" || typeof renderer.setProgramResumeToken !== "function") return undefined;
    renderer.setProgramResumeToken(token);
    // Keep auto-approval if it was on, so the resumed session acts the same.
    const command = [opencodePath(), ...(process.argv.includes("--auto") ? ["--auto"] : [])];
    let reported;
    const sync = () => {
      try {
        const route = api.ui.router.current();
        if (route?.type !== "session") return;
        let session = api.data.session.get(route.sessionID);
        for (let hops = 0; session?.parentID && hops < 8; hops++) session = api.data.session.get(session.parentID);
        const cwd = session?.location?.directory ?? session?.directory;
        if (!session?.id || !cwd || session.id === reported) return;
        renderer.setProgramResume({ argv: [...command, "-s", session.id], cwd });
        reported = session.id;
      } catch {} // Best effort: the next tick retries.
    };
    const timer = setInterval(sync, 1000);
    sync();
    return () => clearInterval(timer);
  },
};
