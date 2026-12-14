import { exec, run, notify, panes, terminals, spaces, shared, window } from "herdr";
import { chooseHarmonicSplit, fetchTabLayoutRoot } from "./grid.js";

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

async function liveTerminalSocket(machine) {
  // Connect-test $XDG_RUNTIME_DIR/herdr-browser.sock so we only pass an active bridge socket
  // (never a stale file) and agents in the same tab immediately see inCurrentTab: true.
  const probe = [
    'sock="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/herdr-browser.sock"',
    '[ -S "$sock" ] || exit 1',
    'node_bin=$(command -v node || { test -x "$HOME/.local/share/mise/shims/node" && printf "%s" "$HOME/.local/share/mise/shims/node"; } || { test -x /opt/homebrew/bin/node && printf "%s" /opt/homebrew/bin/node; })',
    '[ -n "$node_bin" ] || exit 1',
    '"$node_bin" -e \'const net=require("node:net");const p=process.argv[1];const s=net.connect(p);const t=setTimeout(()=>{s.destroy();process.exit(1);},300);s.on("connect",()=>{clearTimeout(t);s.destroy();process.stdout.write(p+"\\n");process.exit(0);});s.on("error",()=>{clearTimeout(t);process.exit(1);});\' "$sock"',
  ].join("; ");
  try {
    const r = await exec("sh", ["-c", probe], { on: machine, timeout: 1500 });
    if (!r || r.code !== 0) return null;
    const sock = (r.stdout ?? "").trim();
    return sock.startsWith("/") && !/[\r\n]/.test(sock) ? sock : null;
  } catch {
    return null;
  }
}

const basename = (command) => typeof command === "string" ? command.split("/").at(-1) : "";
const CLI_MAIN_JS = /(?:^|\/)cli\/dist\/main\.js$/;

function isBrowserArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return false;
  let i = 0;
  while (i < argv.length) {
    const cmd = basename(argv[i]);
    if (cmd === "systemd-run") {
      const sep = argv.indexOf("--", i + 1);
      if (sep < 0) return false;
      i = sep + 1;
      continue;
    }
    if (cmd === "env") {
      i += 1;
      while (i < argv.length) {
        if (argv[i] === "--") { i += 1; break; }
        if (argv[i] === "-u" || argv[i] === "--unset") { i += 2; continue; }
        if (typeof argv[i] === "string" && argv[i].startsWith("--unset=")) { i += 1; continue; }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i] ?? "")) { i += 1; continue; }
        break;
      }
      continue;
    }
    break;
  }
  const cmd = argv[i];
  const base = basename(cmd);
  if (base === "node" || base === "pixel") {
    const script = argv[i + 1];
    const sub = argv[i + 2];
    if (typeof script === "string" && CLI_MAIN_JS.test(script) && sub === "open") return true;
    if (base === "node" && (basename(script) === "herdr-browser.mjs" || basename(script) === "herdr-browser") && sub === "probe-exec") {
      return true;
    }
    return false;
  }
  const sub = argv[i + 1];
  if ((base === "terminal-browser" || (typeof cmd === "string" && CLI_MAIN_JS.test(cmd))) && sub === "open") return true;
  if ((base === "herdr-browser" || base === "herdr-browser.mjs") && sub === "probe-exec") return true;
  return false;
}

export function isBrowserTerminal(term) {
  if (!term || typeof term !== "object") return false;
  if (term.labels?.["tb.managed"] === "1") return true;
  if (isBrowserArgv(term.argv) || isBrowserArgv(term.foreground?.argv)) return true;
  const hasForegroundArgv = Array.isArray(term.foreground?.argv) && term.foreground.argv.length > 0;
  return !hasForegroundArgv && /^terminal-browse(?:r)?$/.test(term.foreground?.name ?? "");
}

function browserPids(term) {
  if (!isBrowserTerminal(term)) return [];
  return [...new Set([term?.foreground?.pid, term?.pid])].filter((pid) => Number.isInteger(pid) && pid > 0);
}

// A browser already running in the tab, told apart by the tty of its pane's foreground process.
// Unset TERM_PROGRAM (Herdr sets ghostty) and TERMINAL_BROWSER_TERMINAL_SOCKET (may be stale).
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
    const ls = await exec(
      "env",
      ["-u", "TERM_PROGRAM", "-u", "TERMINAL_BROWSER_TERMINAL_SOCKET", browser, "ls", "--all", "--json"],
      opts,
    );
    if (ls.code !== 0) continue;
    let browsers = null;
    try { browsers = JSON.parse(ls.stdout).browsers; } catch { continue; }
    const key = Array.isArray(browsers) ? browsers.find((b) => b.tty === ttyPath)?.key : null;
    if (!key || !valid() || !panes().some((current) =>
      current.tab === tab && current.pane === p.pane && current.terminal === p.terminal)) continue;
    const action = await exec(
      "env",
      ["-u", "TERM_PROGRAM", "-u", "TERMINAL_BROWSER_TERMINAL_SOCKET", browser, "action", "--browser", key, "--", "tab", "new", url],
      opts,
    );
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

  const tabPanes = panes().filter((p) => p.tab === source.tab && p.pane);
  const [layoutRoot, liveSocket] = await Promise.all([
    tabPanes.length >= 2
      ? fetchTabLayoutRoot({ machine, space: source.space, tab: source.tab, execFn: exec })
      : Promise.resolve(null),
    liveTerminalSocket(machine),
  ]);
  if (!valid()) return;

  const placement = chooseHarmonicSplit({
    sourcePaneId: original.pane,
    tabPanes,
    layoutRoot,
    machine,
  });

  try {
    // run queues pane creation. Herdr reports a launch failure or an early child exit.
    // Skip terminal-browser's Kitty graphics probe: Herdr supports Kitty graphics, and the
    // probe can race pane attach (especially over SSH), causing herdr-core to answer DA1 alone.
    // Pass TERMINAL_BROWSER_TERMINAL_SOCKET only when a live bridge socket answers so agents
    // in this tab share the browser seamlessly; otherwise unset it to avoid stale-socket crashes.
    const socketEnv = liveSocket
      ? [`TERMINAL_BROWSER_TERMINAL_SOCKET=${liveSocket}`]
      : ["-u", "TERMINAL_BROWSER_TERMINAL_SOCKET"];
    const argv = [
      "env",
      "-u", "TERM_PROGRAM",
      ...socketEnv,
      "PIXEL_SKIP_GRAPHICS_CHECK=1",
      ...(machine !== null ? ["TERMINAL_BROWSER_FRAMES=inline"] : []),
      browser, "open", target,
    ];
    run("pane.split", {
      direction: placement.direction,
      pane: placement.pane,
      argv,
    });
  } catch (e) {
    notify({ title: "Can't open the web pane", body: String(e?.message ?? e), level: "error" });
  }
}
