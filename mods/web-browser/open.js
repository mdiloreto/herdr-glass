import { exec, run, notify, panes, terminals, spaces, shared, window } from "herdr";

export const ARMED_KEY = "web-browser.armed-until";
export const ARM_DURATION_MS = 30000;

const INSTALL = "curl -fsSL https://terminal-browser.sh/install | bash";
const TIMEOUT = 5000;
const LOCAL_URL = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[[:a-f0-9.]+\])(?::\d+)?(?:[/?#]|$)/i;
const HOST = /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#]|$)/i;

export function activeArm(value = shared(ARMED_KEY)) {
  const arm = typeof value === "number" ? { until: value, mode: "terminal" } : value;
  return (arm?.mode === "terminal" || arm?.mode === "laptop") && arm.until > Date.now() ? arm : null;
}

// A port, a loopback URL, or a bare host: the page's URL. Anything else is null.
export function normalizeUrl(input) {
  const raw = String(input ?? "").trim();
  if (!raw || /[\s\u0000-\u001f\u007f]/.test(raw)) return null;
  if (/^\d+$/.test(raw)) {
    const port = Number(raw);
    return port >= 1 && port <= 65535 ? `http://localhost:${port}/` : null;
  }
  const target = /^https?:\/\//i.test(raw) ? raw
    : LOCAL_URL.test(raw) ? `http://${raw}`
      : HOST.test(raw) ? `https://${raw}` : null;
  if (!target) return null;
  try { return new URL(target).hostname ? target : null; } catch { return null; }
}

export function isLoopback(url) {
  const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  return /(?:^|\.)localhost$/.test(host) ||
    /^(?:127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\]|\[::ffff:7f[0-9a-f]{2}:[0-9a-f]+\])$/.test(host);
}

export function sourcePane({ pane, tab, machine, space, terminal }) {
  const all = spaces();
  const owner = all.find((s) => s.tabs?.some((t) => t.id === tab));
  const claimed = space ? all.find((s) => s.id === space) : owner;
  if (space && !claimed) return null;
  if (claimed && ((claimed.machine ?? null) !== machine || (claimed.tabs && claimed.id !== owner?.id))) return null;
  return panes().find((p) => p.pane === pane && p.tab === tab && p.terminal &&
    (!terminal || p.terminal === terminal)) ?? null;
}

async function terminalBrowser(machine) {
  // The daemon or remote exec may lack ~/.local/bin. Resolve once and use the
  // same absolute path for both remote exec and pane startup.
  const lookup = 'command -v terminal-browser || { test -x "$HOME/.local/bin/terminal-browser" && printf "%s\\n" "$HOME/.local/bin/terminal-browser"; }';
  const r = await exec("sh", ["-c", lookup], { on: machine, timeout: TIMEOUT });
  if (r.code === 1 && !r.stdout.trim() && !r.stderr.trim()) return null;
  if (r.code !== 0) throw new Error(r.stderr.trim() || `lookup exited with status ${r.code}`);
  const path = r.stdout.trim();
  if (!path.startsWith("/") || /[\r\n]/.test(path)) throw new Error("lookup did not return an absolute executable path");
  return path;
}

const basename = (command) => typeof command === "string" ? command.split("/").at(-1) : "";

function browserPids(term) {
  const foreground = term?.foreground;
  const argv = term?.argv ?? [];
  // The wrapper execs Electron, whose foreground name and argv can both say "pixel".
  let wrapper = false;
  if (basename(argv[0]) === "env") {
    let i = 1;
    while (i < argv.length) {
      if (argv[i] === "-u") { i += 2; continue; }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i] ?? "")) { i += 1; continue; }
      break;
    }
    wrapper = basename(argv[i]) === "terminal-browser" && argv[i + 1] === "open";
  }
  if (!wrapper && basename(argv[0]) !== "terminal-browser" && basename(foreground?.argv?.[0]) !== "terminal-browser" &&
      !/^terminal-browse(?:r)?$/.test(foreground?.name ?? "")) return [];
  return [...new Set([foreground?.pid, term?.pid])].filter((pid) => Number.isInteger(pid) && pid > 0);
}

// A browser already running in the tab, told apart by the tty of its pane's foreground process.
// Herdr sets TERM_PROGRAM=ghostty everywhere, so terminal-browser is run without it.
async function reuse({ machine, tab, url, browser, valid }) {
  const opts = { on: machine, timeout: TIMEOUT };
  const allTerminals = terminals();
  for (const p of panes()) {
    if (p.tab !== tab || !p.terminal) continue;
    let tty = "";
    for (const pid of browserPids(allTerminals.find((t) => t.address === p.terminal))) {
      if (!valid()) return false;
      const ps = await exec("ps", ["-o", "tty=", "-p", String(pid)], opts);
      const found = ps.code === 0 ? ps.stdout.trim() : "";
      if (found && found !== "?" && found !== "??") {
        tty = found;
        break;
      }
    }
    if (!tty || !valid()) continue;
    const ttyPath = tty.startsWith("/dev/") ? tty : `/dev/${tty}`;
    const ls = await exec("env", ["-u", "TERM_PROGRAM", browser, "ls", "--all", "--json"], opts);
    if (ls.code !== 0) continue;
    let browsers = null;
    try { browsers = JSON.parse(ls.stdout).browsers; } catch { continue; }
    const key = Array.isArray(browsers) ? browsers.find((b) => b.tty === ttyPath)?.key : null;
    if (!key || !valid() || !panes().some((current) =>
      current.tab === tab && current.pane === p.pane && current.terminal === p.terminal)) continue;
    const action = await exec("env", ["-u", "TERM_PROGRAM", browser, "action", "--browser", key, "--", "tab", "new", url], opts);
    if (action.code !== 0) continue;
    try { if (valid()) run("pane.focus", { pane: p.pane }); } catch { /* the page is open; don't split again */ }
    return true;
  }
  return false;
}

const FORWARD = "Use SSH port forwarding, then enter the forwarded URL in a local space and click Laptop. Or use a reachable remote address if the service listens there.";

async function openOnLocalSystem(target) {
  const platform = window()?.platform;
  let command, args;
  if (platform === "windows") {
    const encoded = encodeURIComponent(target).replaceAll("'", "%27");
    command = "powershell.exe";
    args = ["-NoProfile", "-NonInteractive", "-Command", `Start-Process -FilePath ([uri]::UnescapeDataString('${encoded}'))`];
  } else {
    command = platform === "macos" ? "open" : "xdg-open";
    args = [target];
  }
  // A link handler has no view context. Omit `on` so the opener runs here.
  const result = await exec(command, args, { timeout: TIMEOUT });
  if (result.code !== 0) throw new Error("Enter the URL in Web and click Laptop.");
}

export async function openUrl({ url, machine = null, mode = "terminal", cx, current = () => true, ...source }) {
  if (!current()) return;
  const target = normalizeUrl(url);
  if (!target) return notify({ title: "Web", body: "Enter an HTTP(S) URL or a port from 1 to 65535.", level: "warning" });

  const remoteLoopback = machine !== null && isLoopback(target);
  if (mode === "laptop") {
    if (remoteLoopback) return notify({ title: `Web on ${machine}`, body: FORWARD, level: "warning" });
    try {
      if (typeof cx?.open_url === "function") cx.open_url(target);
      else await openOnLocalSystem(target);
    } catch (err) {
      notify({ title: "Can't open on Laptop", body: String(err?.message ?? err), level: "error" });
    }
    return;
  }

  const original = sourcePane({ ...source, machine });
  const title = machine ? `Web on ${machine}` : "Web";
  if (!original) return notify({
    title,
    body: remoteLoopback ? `Open the link from a terminal pane on ${machine}. ${FORWARD}`
      : "Select a tab with a terminal to open this in Terminal.",
    level: "warning",
  });
  const valid = () => current() && sourcePane({ ...source, machine, terminal: original.terminal });
  let browser;
  try {
    browser = await terminalBrowser(machine);
  } catch (err) {
    if (valid()) notify({
      title,
      body: `Couldn't check terminal-browser. Verify the machine is reachable and try again: ${String(err?.message ?? err)}`,
      level: "warning",
    });
    return;
  }
  if (!valid()) return;
  if (!browser) return notify({
    title,
    body: `terminal-browser is unavailable. Install it with: ${INSTALL}\n${remoteLoopback
      ? FORWARD : "To open on your laptop, enter the URL in Web and click Laptop."}`,
    level: "warning",
  });

  try { if (await reuse({ machine, tab: source.tab, url: target, browser, valid })) return; } catch { /* split instead */ }
  if (!valid()) return;

  try {
    // run queues pane creation. Herdr reports a launch failure or an early child exit.
    // Skip terminal-browser's Kitty graphics probe: Herdr supports Kitty graphics, and the
    // probe can race pane attach (especially over SSH), causing herdr-core to answer DA1 alone.
    run("pane.split", {
      direction: "right",
      pane: original.pane,
      argv: ["env", "-u", "TERM_PROGRAM", "PIXEL_SKIP_GRAPHICS_CHECK=1", browser, "open", target],
    });
  } catch (e) {
    notify({ title: "Can't open the web pane", body: String(e?.message ?? e), level: "error" });
  }
}
