#!/usr/bin/env node

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { connect as netConnect, createServer as netCreateServer } from "node:net";
import { constants as osConstants, homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const TERMINAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const TTY_PATH_RE = /^\/dev\/(?:pts\/\d+|tty[A-Za-z0-9._-]+)$/;
export const SLICE_NAME_RE = /^[A-Za-z0-9._:-]+\.slice$/;
export const VALID_DIRECTIONS = new Set(["right", "left", "down", "up"]);
export const VALID_FRAMES = new Set(["inline", "auto"]);
export const SOCKET_METHODS = ["getCurrentPane", "listPanes", "split"];
export const BASE_PROBE_ID = 4207;
export const MAX_PROBE_BUFFER_BYTES = 16 * 1024;
export const MAX_SOCKET_LINE_BYTES = 64 * 1024;
export const POST_OK_DA1_DRAIN_MS = 50;
export const CHILD_SIGKILL_TIMEOUT_MS = 3000;

const DEFAULT_ATTACH_WAIT_MS = 5000;
const DEFAULT_GRACE_MS = 400;
const DEFAULT_CONCURRENCY = 6;
const CONTROL_OR_SPACE_RE = /[\s\u0000-\u001f\u007f]/;
const LOOPBACK_TARGET_RE = /^(?:localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])(?::(\d{1,5}))?(?:[/?#].*)?$/i;
const BARE_HOST_AUTH_RE = /^([^/?#]+)(?:[/?#].*)?$/;
const DOMAIN_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const APC_COMPLETE_RE = /\x1b_G([^\x1b]*)\x1b\\/;
const DA1_COMPLETE_RE = /\x1b\[\?[0-9;]*c/;

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_BIN_PATH = resolve(dirname(SCRIPT_PATH), "..", "bin", "herdr-browser");

export class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

function printable(s) {
  return String(s).replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
}

function isValidIpv4(host) {
  const m = IPV4_RE.exec(host);
  if (!m) return false;
  return m.slice(1).every((oct) => Number(oct) >= 0 && Number(oct) <= 255);
}

function isValidPort(portStr) {
  if (!/^\d{1,5}$/.test(portStr)) return false;
  const n = Number(portStr);
  return n >= 1 && n <= 65535;
}

export function validateTerminalId(raw, label = "terminal") {
  if (typeof raw !== "string" || !TERMINAL_ID_RE.test(raw)) {
    throw new CliError(`invalid ${label} address: ${printable(raw ?? "")}`, 1);
  }
  return raw;
}

export function isValidTtyPath(raw) {
  return typeof raw === "string" && TTY_PATH_RE.test(raw) && !raw.includes("..");
}

export function validateTtyPath(raw, label = "tty") {
  if (!isValidTtyPath(raw)) {
    throw new CliError(`invalid ${label} path: ${printable(raw ?? "")}`, 1);
  }
  return raw;
}

export function validateStrictUrl(raw) {
  if (typeof raw !== "string" || raw.length === 0 || CONTROL_OR_SPACE_RE.test(raw)) {
    throw new CliError(`invalid URL: ${printable(raw ?? "")}`, 1);
  }
  if (!/^https?:\/\//i.test(raw)) {
    throw new CliError(`URL must start with http:// or https://: ${printable(raw)}`, 1);
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CliError(`invalid URL: ${printable(raw)}`, 1);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new CliError(`invalid HTTP(S) URL: ${printable(raw)}`, 1);
  }
  return raw;
}

export function normalizeSplitTarget(raw) {
  if (typeof raw !== "string" || raw.length === 0 || CONTROL_OR_SPACE_RE.test(raw)) {
    throw new CliError(`invalid split target: ${printable(raw ?? "")}`, 1);
  }
  if (raw.startsWith("-")) {
    throw new CliError(`invalid split target: ${printable(raw)}`, 1);
  }
  if (/^https?:\/\//i.test(raw)) {
    return validateStrictUrl(raw);
  }
  if (raw.includes("://")) {
    throw new CliError(`unsupported URL scheme in split target: ${printable(raw)}`, 1);
  }
  const loopMatch = LOOPBACK_TARGET_RE.exec(raw);
  if (loopMatch) {
    if (loopMatch[1] !== undefined && !isValidPort(loopMatch[1])) {
      throw new CliError(`invalid port in split target: ${printable(raw)}`, 1);
    }
    const candidate = `http://${raw}`;
    const parsed = new URL(validateStrictUrl(candidate));
    if (parsed.hostname.startsWith("127.") && !isValidIpv4(parsed.hostname)) {
      throw new CliError(`invalid loopback IP in split target: ${printable(raw)}`, 1);
    }
    return candidate;
  }
  const authMatch = BARE_HOST_AUTH_RE.exec(raw);
  if (!authMatch) {
    throw new CliError(`invalid split target: ${printable(raw)}`, 1);
  }
  const authority = authMatch[1];
  if (authority.includes("@")) {
    throw new CliError(`userinfo not allowed in bare split target: ${printable(raw)}`, 1);
  }
  const colonIdx = authority.indexOf(":");
  let hostPart = authority;
  if (colonIdx !== -1) {
    if (authority.indexOf(":", colonIdx + 1) !== -1) {
      throw new CliError(`invalid split target: ${printable(raw)}`, 1);
    }
    hostPart = authority.slice(0, colonIdx);
    const portPart = authority.slice(colonIdx + 1);
    if (!isValidPort(portPart)) {
      throw new CliError(`invalid split target: ${printable(raw)}`, 1);
    }
  }
  if (!DOMAIN_RE.test(hostPart) && !isValidIpv4(hostPart)) {
    throw new CliError(`invalid split target host: ${printable(raw)}`, 1);
  }
  const candidate = `https://${raw}`;
  validateStrictUrl(candidate);
  return candidate;
}

export function validateSlice(raw) {
  if (typeof raw !== "string" || !SLICE_NAME_RE.test(raw) || raw.startsWith("-") || raw.includes("..")) {
    throw new CliError(`invalid systemd slice name: ${printable(raw ?? "")}`, 1);
  }
  return raw;
}

export function validateFrames(raw) {
  if (typeof raw !== "string" || !VALID_FRAMES.has(raw)) {
    throw new CliError(`invalid --frames value (expected inline|auto): ${printable(raw ?? "")}`, 1);
  }
  return raw;
}

export function validateDirection(raw) {
  if (typeof raw !== "string" || !VALID_DIRECTIONS.has(raw)) {
    throw new CliError(`invalid split direction (expected right|left|down|up): ${printable(raw ?? "")}`, 1);
  }
  return raw;
}

export function parseIntInRange(raw, flagName, min, max) {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    throw new CliError(`${flagName} must be an integer between ${min} and ${max}`, 1);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new CliError(`${flagName} must be between ${min} and ${max}`, 1);
  }
  return n;
}

export function parseHcErrorPayload(stdout, stderr) {
  for (const text of [stdout, stderr]) {
    if (typeof text !== "string" || !text.trim()) continue;
    try {
      const parsed = JSON.parse(text.trim());
      if (parsed && typeof parsed === "object" && parsed.error && typeof parsed.error === "object") {
        return {
          kind: typeof parsed.error.kind === "string" ? parsed.error.kind : null,
          message: typeof parsed.error.message === "string" ? parsed.error.message : null,
        };
      }
    } catch {
      // ignore non-JSON output
    }
  }
  return null;
}

export function filterLocalTerminals(lsPayload) {
  const list = Array.isArray(lsPayload?.terminals) ? lsPayload.terminals : [];
  return list.filter((t) => typeof t?.address === "string" && !t.address.includes("/"));
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  const workers = [];
  for (let w = 0; w < workerCount; w++) {
    workers.push((async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        results[idx] = await fn(items[idx], idx);
      }
    })());
  }
  await Promise.all(workers);
  return results;
}

function isExecutableFile(filePath) {
  try {
    accessSync(filePath, fsConstants.X_OK);
    const st = lstatSync(filePath);
    return st.isFile() || st.isSymbolicLink();
  } catch {
    return false;
  }
}

export function resolveSelfBin() {
  if (isExecutableFile(DEFAULT_BIN_PATH)) return DEFAULT_BIN_PATH;
  return SCRIPT_PATH;
}

export function resolveTerminalBrowserBin(env = process.env) {
  const pathEnv = env.PATH ?? "";
  for (const dir of pathEnv.split(":")) {
    if (!dir) continue;
    const candidate = join(dir, "terminal-browser");
    if (isExecutableFile(candidate)) return candidate;
  }
  const homeDir = env.HOME || homedir();
  const fallback = join(homeDir, ".local", "bin", "terminal-browser");
  if (isExecutableFile(fallback)) return fallback;
  throw new CliError("terminal-browser not found on PATH or ~/.local/bin", 3);
}

export function stripBrowserControlEnv(env = process.env) {
  const clean = { ...env };
  delete clean.TERM_PROGRAM;
  delete clean.TERMINAL_BROWSER_TERMINAL_SOCKET;
  return clean;
}

function execFileAsync(file, args, options = {}) {
  return new Promise((resolvePromise) => {
    execFile(file, args, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
      resolvePromise({
        error: error ?? null,
        code: error ? (typeof error.code === "number" ? error.code : null) : 0,
        errnoCode: error && typeof error.code === "string" ? error.code : null,
        signal: error?.signal ?? null,
        killed: Boolean(error?.killed),
        stdout: stdout ?? "",
        stderr: stderr ?? "",
      });
    });
  });
}

export function probeLiveUnixSocket(sockPath, timeoutMs = 200) {
  return new Promise((resolvePromise) => {
    if (typeof sockPath !== "string" || !sockPath) {
      resolvePromise(false);
      return;
    }
    try {
      if (!lstatSync(sockPath).isSocket()) {
        resolvePromise(false);
        return;
      }
    } catch {
      resolvePromise(false);
      return;
    }
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* ignore */ }
      resolvePromise(ok);
    };
    const sock = netConnect(sockPath);
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

export function createDefaultHost(env = process.env) {
  const hcTimeoutMs = 5000;
  const tbTimeoutMs = 5000;

  async function runHc(args, timeoutMs = hcTimeoutMs) {
    const res = await execFileAsync("hc", args, { env, timeout: timeoutMs });
    if (res.errnoCode === "ENOENT") {
      throw new CliError("hc binary not found on PATH", 3);
    }
    if (res.killed || res.signal || res.errnoCode === "ETIMEDOUT") {
      throw new CliError(`hc timed out or was terminated (${args[0] ?? ""})`, 3);
    }
    if (res.code !== 0) {
      const hcErr = parseHcErrorPayload(res.stdout, res.stderr);
      if (hcErr?.kind === "not_found") {
        const e = new CliError(hcErr.message || "terminal not found", 1);
        e.hcErrorKind = "not_found";
        throw e;
      }
      if (hcErr?.kind) {
        const transportKinds = new Set(["unreachable", "connection_refused", "daemon_not_running", "io", "timeout"]);
        const exitCode = transportKinds.has(hcErr.kind) ? 3 : 1;
        const e = new CliError(hcErr.message || `hc ${args[0] ?? ""} failed (${hcErr.kind})`, exitCode);
        e.hcErrorKind = hcErr.kind;
        throw e;
      }
      throw new CliError(
        `hc unreachable (${args[0] ?? ""}): ${printable((res.stderr || res.stdout || "command failed").trim())}`,
        3,
      );
    }
    return res.stdout;
  }

  return {
    env,
    platform: process.platform,
    selfBin: resolveSelfBin(),
    cwd: () => process.cwd(),
    getuid: () => (typeof process.getuid === "function" ? process.getuid() : 0),
    randomHex: (bytes = 4) => randomBytes(bytes).toString("hex"),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),

    async hcLs(labels = [], opts = {}) {
      const args = ["ls"];
      for (const lbl of labels) args.push("--label", lbl);
      args.push("--json");
      const out = await runHc(args, opts.timeoutMs ?? hcTimeoutMs);
      let parsed;
      try {
        parsed = JSON.parse(out);
      } catch {
        throw new CliError("hc ls --json returned invalid JSON", 3);
      }
      return parsed;
    },

    async hcGet(address, opts = {}) {
      const out = await runHc(["get", address, "--json"], opts.timeoutMs ?? hcTimeoutMs);
      let parsed;
      try {
        parsed = JSON.parse(out);
      } catch {
        throw new CliError("hc get --json returned invalid JSON", 3);
      }
      return parsed;
    },

    async hcRun(args, opts = {}) {
      const out = await runHc(args, opts.timeoutMs ?? hcTimeoutMs);
      let parsed;
      try {
        parsed = JSON.parse(out);
      } catch {
        throw new CliError("hc run --json returned invalid JSON", 3);
      }
      return parsed;
    },

    async hcKeepOff(address) {
      await runHc(["keep", address, "--off", "--json"]);
    },

    async hcKill(address) {
      await runHc(["kill", address]);
    },

    async hcRm(address) {
      await runHc(["rm", address]);
    },

    resolveBrowserBin() {
      return resolveTerminalBrowserBin(env);
    },

    async tbLs() {
      const bin = resolveTerminalBrowserBin(env);
      const cleanEnv = stripBrowserControlEnv(env);
      const res = await execFileAsync(bin, ["ls", "--all", "--json"], { env: cleanEnv, timeout: tbTimeoutMs });
      if (res.errnoCode === "ENOENT") {
        throw new CliError("terminal-browser not found", 3);
      }
      if (res.killed || res.signal || res.errnoCode === "ETIMEDOUT") {
        throw new CliError("terminal-browser ls timed out", 3);
      }
      if (res.code !== 0) {
        throw new CliError(
          `terminal-browser ls failed: ${printable((res.stderr || res.stdout || "").trim())}`,
          3,
        );
      }
      try {
        return JSON.parse(res.stdout);
      } catch {
        throw new CliError("terminal-browser ls returned invalid JSON", 3);
      }
    },

    async tbTabNew(browserKey, url) {
      const bin = resolveTerminalBrowserBin(env);
      const cleanEnv = stripBrowserControlEnv(env);
      const res = await execFileAsync(
        bin,
        ["action", "--browser", browserKey, "--", "tab", "new", url],
        { env: cleanEnv, timeout: tbTimeoutMs },
      );
      if (res.errnoCode === "ENOENT") {
        throw new CliError("terminal-browser not found", 3);
      }
      return res.code === 0;
    },

    readlink(p) {
      return readlinkSync(p);
    },

    lstat(p) {
      return lstatSync(p);
    },

    readFile(p) {
      return readFileSync(p);
    },

    readProcStat(pid) {
      if (!Number.isInteger(pid) || pid <= 0) return null;
      try {
        const st = lstatSync(`/proc/${pid}`);
        const myUid = typeof process.getuid === "function" ? process.getuid() : 0;
        if (st.uid !== myUid) return null;
        return parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
      } catch {
        return null;
      }
    },

    statTtyRdev(ttyPath) {
      if (!isValidTtyPath(ttyPath)) return null;
      try {
        const st = statSync(ttyPath);
        if (!st.isCharacterDevice()) return null;
        const rdev = Number(st.rdev);
        return Number.isInteger(rdev) && rdev > 0 ? rdev : null;
      } catch {
        return null;
      }
    },

    async psTty(pid) {
      const res = await execFileAsync("ps", ["-o", "tty=", "-p", String(pid)], { env, timeout: 2000 });
      if (res.code !== 0) return null;
      return res.stdout.trim();
    },

    kill(pid, signal) {
      process.kill(pid, signal);
    },

    probeLiveSocket(sockPath) {
      return probeLiveUnixSocket(sockPath, 200);
    },

    spawnChild(bin, argv, opts) {
      return spawn(bin, argv, opts);
    },
  };
}

export async function resolveTerminalTty(term, host) {
  const pids = [...new Set([term?.foreground?.pid, term?.pid])].filter(
    (pid) => Number.isInteger(pid) && pid > 0,
  );
  if (pids.length === 0) return null;

  if (host.platform === "linux") {
    for (const pid of pids) {
      try {
        const target = host.readlink(`/proc/${pid}/fd/0`);
        if (isValidTtyPath(target)) return target;
      } catch {
        // fall through to next pid or ps fallback
      }
    }
  }

  for (const pid of pids) {
    try {
      const raw = await host.psTty(pid);
      if (!raw || raw === "?" || raw === "??") continue;
      const normalized = raw.startsWith("/dev/") ? raw : `/dev/${raw}`;
      if (isValidTtyPath(normalized)) return normalized;
    } catch {
      // continue
    }
  }
  return null;
}

export async function cleanupTerminal(address, host, { initialState = "live", maxWaitMs = 5000, pollMs = 100 } = {}) {
  if (initialState === "live") {
    try {
      await host.hcKeepOff(address);
    } catch {
      // tolerate non-live race or not_found
    }
    try {
      await host.hcKill(address);
    } catch (e) {
      if (e?.hcErrorKind === "not_found") return;
      // tolerate already-exited race
    }
    const deadline = host.now() + maxWaitMs;
    while (host.now() < deadline) {
      let current;
      try {
        current = await host.hcGet(address);
      } catch (e) {
        if (e?.hcErrorKind === "not_found") return;
        throw e;
      }
      if (current?.state !== "live") break;
      await host.sleep(pollMs);
    }
  }
  try {
    await host.hcRm(address);
  } catch (e) {
    if (e?.hcErrorKind === "not_found") return;
    throw e;
  }
}

// ============================================================================
// Argument parsing helpers
// ============================================================================

function parseFlags(argv, spec) {
  // spec: { booleans: Set, values: Set, allowDoubleDash?: boolean }
  const opts = {};
  const positionals = [];
  let afterDoubleDash = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token === "-h" || token === "--help") {
      opts.help = true;
      continue;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const name = eq === -1 ? token : token.slice(0, eq);
      const inlineVal = eq === -1 ? null : token.slice(eq + 1);
      if (spec.booleans.has(name)) {
        if (inlineVal !== null) throw new CliError(`flag ${name} does not accept a value`, 1);
        opts[name] = true;
        continue;
      }
      if (spec.values.has(name)) {
        if (inlineVal !== null) {
          opts[name] = inlineVal;
        } else {
          if (i + 1 >= argv.length) throw new CliError(`flag ${name} requires a value`, 1);
          opts[name] = argv[++i];
        }
        continue;
      }
      throw new CliError(`unknown flag: ${printable(name)}`, 1);
    }
    if (token.startsWith("-") && token.length > 1) {
      throw new CliError(`unknown flag: ${printable(token)}`, 1);
    }
    positionals.push(token);
  }
  return { opts, positionals };
}

// ============================================================================
// Subcommand: open
// ============================================================================

export function parseOpenArgs(argv) {
  const { opts, positionals } = parseFlags(argv, {
    booleans: new Set(["--reuse"]),
    values: new Set(["--slice", "--frames", "--attach-wait-ms", "--grace-ms"]),
  });
  if (opts.help) return { help: true };
  if (positionals.length !== 1) {
    throw new CliError("open requires exactly one <url>", 1);
  }
  const url = validateStrictUrl(positionals[0]);
  const frames = opts["--frames"] !== undefined ? validateFrames(opts["--frames"]) : "inline";
  const attachWaitMs = opts["--attach-wait-ms"] !== undefined
    ? parseIntInRange(opts["--attach-wait-ms"], "--attach-wait-ms", 100, 60000)
    : DEFAULT_ATTACH_WAIT_MS;
  const graceMs = opts["--grace-ms"] !== undefined
    ? parseIntInRange(opts["--grace-ms"], "--grace-ms", 50, 10000)
    : DEFAULT_GRACE_MS;
  const slice = opts["--slice"] !== undefined ? validateSlice(opts["--slice"]) : null;
  return {
    help: false,
    url,
    frames,
    attachWaitMs,
    graceMs,
    slice,
    reuse: Boolean(opts["--reuse"]),
  };
}

export async function runOpen(parsed, host, hooks = {}) {
  const callerRaw = host.env.HC_TERMINAL_ID;
  if (!callerRaw) {
    throw new CliError("HC_TERMINAL_ID is required for herdr-browser open", 1);
  }
  const caller = validateTerminalId(callerRaw, "HC_TERMINAL_ID");
  const callerTerm = await host.hcGet(caller);
  const space = typeof callerTerm?.labels?.["herdr.space"] === "string" && callerTerm.labels["herdr.space"]
    ? callerTerm.labels["herdr.space"]
    : null;
  const tab = typeof callerTerm?.labels?.["herdr.tab"] === "string" && callerTerm.labels["herdr.tab"]
    ? callerTerm.labels["herdr.tab"]
    : null;

  if (parsed.reuse && (tab || space)) {
    const labelFilter = tab
      ? [`herdr.tab=${tab}`, "tb.managed=1"]
      : [`herdr.space=${space}`, "tb.managed=1"];
    try {
      const lsData = await host.hcLs(labelFilter);
      const localLive = filterLocalTerminals(lsData).filter((t) => !t.state || t.state === "live");
      const details = await mapWithConcurrency(localLive, DEFAULT_CONCURRENCY, async (entry) => {
        try {
          const full = await host.hcGet(entry.address);
          if (full?.state !== "live") return null;
          const tty = await resolveTerminalTty(full, host);
          if (!tty) return null;
          return { address: full.address ?? entry.address, tty };
        } catch {
          return null;
        }
      });
      const withTty = details.filter(Boolean);
      if (withTty.length > 0) {
        const tbData = await host.tbLs();
        const browsers = Array.isArray(tbData?.browsers) ? tbData.browsers : [];
        const matches = [];
        for (const cand of withTty) {
          for (const b of browsers) {
            if (b && b.tty === cand.tty && typeof b.key === "string" && b.key) {
              matches.push({ terminal: cand.address, browser: b.key });
            }
          }
        }
        if (matches.length === 1) {
          const ok = await host.tbTabNew(matches[0].browser, parsed.url);
          if (ok) {
            return { terminal: matches[0].terminal, browser: matches[0].browser, status: "reused" };
          }
        }
      }
    } catch {
      // fall through to normal creation
    }
  }

  let liveSocket = null;
  const envSock = host.env.TERMINAL_BROWSER_TERMINAL_SOCKET;
  if (typeof envSock === "string" && envSock.trim().length > 0) {
    const alive = await host.probeLiveSocket(envSock);
    if (alive) liveSocket = envSock;
  }

  const probeArgv = [
    host.selfBin,
    "probe-exec",
    "--attach-wait-ms",
    String(parsed.attachWaitMs),
    "--grace-ms",
    String(parsed.graceMs),
    "--frames",
    parsed.frames,
  ];
  if (liveSocket) {
    probeArgv.push("--terminal-socket", liveSocket);
  }
  probeArgv.push("--", parsed.url);

  const execArgv = parsed.slice
    ? ["systemd-run", "--user", "--scope", `--slice=${parsed.slice}`, "--", ...probeArgv]
    : probeArgv;

  const name = `tb-${host.randomHex(4)}`;
  const runArgs = [
    "run",
    "--json",
    "--bg",
    "--no-notify",
    "--outlive-parent",
    "--cwd",
    host.cwd(),
    "--parent",
    caller,
    "--name",
    name,
  ];
  if (space) runArgs.push("--label", `herdr.space=${space}`);
  if (tab) runArgs.push("--label", `herdr.tab=${tab}`);
  runArgs.push("--label", "tb.managed=1", "--label", `tb.owner=${caller}`, "--", ...execArgv);

  const runResult = await host.hcRun(runArgs);
  const address = typeof runResult?.address === "string" && runResult.address ? runResult.address : null;
  if (!address) {
    throw new CliError("hc run --json did not return a terminal address", 3);
  }
  validateTerminalId(address, "spawned terminal");
  try {
    if (typeof hooks.afterSpawn === "function") {
      await hooks.afterSpawn(address);
    }
    return { terminal: address, status: "starting" };
  } catch (err) {
    try {
      await cleanupTerminal(address, host, { initialState: "live" });
    } catch {
      // best-effort cleanup on post-spawn error
    }
    throw err;
  }
}

// ============================================================================
// Subcommand: probe-exec (Kitty preflight + child supervisor)
// ============================================================================

export function parseProbeExecArgs(argv, { lstat = lstatSync } = {}) {
  const { opts, positionals } = parseFlags(argv, {
    booleans: new Set(["--allow-clipboard-read", "--transparent"]),
    values: new Set([
      "--attach-wait-ms",
      "--grace-ms",
      "--frames",
      "--terminal-socket",
      "--split-dir",
      "--parent-tty",
    ]),
  });
  if (opts.help) return { help: true };
  if (positionals.length > 1) {
    throw new CliError("probe-exec accepts at most one <url>", 1);
  }
  const url = positionals.length === 1 ? validateStrictUrl(positionals[0]) : null;
  const attachWaitMs = opts["--attach-wait-ms"] !== undefined
    ? parseIntInRange(opts["--attach-wait-ms"], "--attach-wait-ms", 100, 60000)
    : DEFAULT_ATTACH_WAIT_MS;
  const graceMs = opts["--grace-ms"] !== undefined
    ? parseIntInRange(opts["--grace-ms"], "--grace-ms", 50, 10000)
    : DEFAULT_GRACE_MS;
  const frames = opts["--frames"] !== undefined ? validateFrames(opts["--frames"]) : "inline";
  const splitDir = opts["--split-dir"] !== undefined ? validateDirection(opts["--split-dir"]) : null;
  const parentTty = opts["--parent-tty"] !== undefined
    ? validateTtyPath(opts["--parent-tty"], "--parent-tty")
    : null;

  let terminalSocket = null;
  if (opts["--terminal-socket"] !== undefined) {
    const sock = opts["--terminal-socket"];
    if (typeof sock !== "string" || !sock.trim() || CONTROL_OR_SPACE_RE.test(sock)) {
      throw new CliError("invalid --terminal-socket path", 1);
    }
    let st;
    try {
      st = lstat(sock);
    } catch {
      throw new CliError(`--terminal-socket does not exist: ${printable(sock)}`, 1);
    }
    if (!st.isSocket()) {
      throw new CliError(`--terminal-socket is not a Unix socket: ${printable(sock)}`, 1);
    }
    terminalSocket = sock;
  }

  return {
    help: false,
    url,
    attachWaitMs,
    graceMs,
    frames,
    terminalSocket,
    splitDir,
    parentTty,
    allowClipboardRead: Boolean(opts["--allow-clipboard-read"]),
    transparent: Boolean(opts["--transparent"]),
  };
}

export function buildProbeChildEnv(baseEnv, parsed) {
  const childEnv = { ...baseEnv };
  childEnv.PIXEL_SKIP_GRAPHICS_CHECK = "1";
  if (parsed.frames === "inline") {
    childEnv.TERMINAL_BROWSER_FRAMES = "inline";
  } else {
    delete childEnv.TERMINAL_BROWSER_FRAMES;
  }
  if (parsed.terminalSocket) {
    childEnv.TERMINAL_BROWSER_TERMINAL_SOCKET = parsed.terminalSocket;
  } else {
    delete childEnv.TERMINAL_BROWSER_TERMINAL_SOCKET;
    delete childEnv.TERM_PROGRAM;
  }
  return childEnv;
}

export function buildProbeChildArgv(parsed) {
  const argv = ["open"];
  if (parsed.splitDir) argv.push(`--split-dir=${parsed.splitDir}`);
  if (parsed.parentTty) argv.push(`--parent-tty=${parsed.parentTty}`);
  if (parsed.allowClipboardRead) argv.push("--allow-clipboard-read");
  if (parsed.transparent) argv.push("--transparent");
  if (parsed.url) argv.push(parsed.url);
  return argv;
}

export function parseKittyProbeBuffer(buf, expectedId) {
  let working = buf;
  let approved = false;
  let rejected = false;
  let rejectedPayload = null;
  let da1Seen = false;

  while (working.length > 0) {
    const apcMatch = APC_COMPLETE_RE.exec(working);
    const da1Match = DA1_COMPLETE_RE.exec(working);
    if (!apcMatch && !da1Match) break;

    const pickApc = apcMatch && (!da1Match || apcMatch.index <= da1Match.index);
    if (pickApc) {
      const content = apcMatch[1];
      const before = working.slice(0, apcMatch.index);
      const after = working.slice(apcMatch.index + apcMatch[0].length);
      working = (before.includes("\x1b") ? before : "") + after;

      const semi = content.indexOf(";");
      const header = semi === -1 ? content : content.slice(0, semi);
      const payload = semi === -1 ? "" : content.slice(semi + 1);
      const tokens = header.split(",");
      if (!approved && !rejected && tokens.includes(`i=${expectedId}`)) {
        if (payload === "OK") {
          approved = true;
        } else {
          rejected = true;
          rejectedPayload = payload;
          break;
        }
      }
      // APC with obsolete/other ID is consumed and ignored
    } else {
      const before = working.slice(0, da1Match.index);
      const after = working.slice(da1Match.index + da1Match[0].length);
      working = (before.includes("\x1b") ? before : "") + after;
      da1Seen = true;
    }
  }

  if (working.length > MAX_PROBE_BUFFER_BYTES) {
    working = working.slice(working.length - MAX_PROBE_BUFFER_BYTES);
  }

  return {
    remaining: working,
    approved,
    rejected,
    rejectedPayload,
    da1Seen,
  };
}

function signalNumber(sigName) {
  const num = osConstants.signals?.[sigName];
  if (typeof num === "number" && num > 0) return num;
  if (sigName === "SIGHUP") return 1;
  if (sigName === "SIGINT") return 2;
  if (sigName === "SIGKILL") return 9;
  if (sigName === "SIGTERM") return 15;
  return 15;
}

export async function runKittyPreflight({
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  signalTarget = process,
  attachWaitMs = DEFAULT_ATTACH_WAIT_MS,
  graceMs = DEFAULT_GRACE_MS,
  postOkDrainMs = POST_OK_DA1_DRAIN_MS,
} = {}) {
  if (!stdin?.isTTY || !stdout?.isTTY) {
    stderr.write("herdr-browser probe-exec: stdin and stdout must be a TTY\n");
    return { ok: false, exitCode: 4, reason: "not-a-tty" };
  }

  let ttyRestored = false;
  let dataHandler = null;
  let activeTimers = new Set();

  function addTimer(fn, ms) {
    const t = setTimeout(() => {
      activeTimers.delete(t);
      fn();
    }, ms);
    activeTimers.add(t);
    return t;
  }

  function clearAllTimers() {
    for (const t of activeTimers) clearTimeout(t);
    activeTimers.clear();
  }

  function restoreTty() {
    if (ttyRestored) return;
    ttyRestored = true;
    if (dataHandler) {
      stdin.off("data", dataHandler);
      dataHandler = null;
    }
    try {
      if (typeof stdin.setRawMode === "function") stdin.setRawMode(false);
    } catch {
      // ignore if already closed
    }
    try {
      if (typeof stdin.pause === "function") stdin.pause();
    } catch {
      // ignore
    }
  }

  return await new Promise((resolvePromise) => {
    let finished = false;
    let buf = "";
    let attempt = 0;
    let currentId = BASE_PROBE_ID;
    let da1SeenForAttempt = false;
    let graceTimer = null;
    let drainTimer = null;
    let drainingAfterOk = false;
    const deadline = Date.now() + attachWaitMs;

    const sigHandlers = new Map();

    function removeProbeSignalHandlers() {
      for (const [sig, handler] of sigHandlers.entries()) {
        signalTarget.off(sig, handler);
      }
      sigHandlers.clear();
    }

    function finish(result, { clearScreen = false, stderrMessage = null } = {}) {
      if (finished) return;
      finished = true;
      clearAllTimers();
      graceTimer = null;
      drainTimer = null;
      removeProbeSignalHandlers();
      restoreTty();
      if (clearScreen) {
        try { stdout.write("\x1b8\x1b[J"); } catch { /* ignore */ }
      }
      if (stderrMessage) {
        try { stderr.write(stderrMessage); } catch { /* ignore */ }
      }
      resolvePromise(result);
    }

    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      const handler = () => {
        const code = sig === "SIGINT" ? 130 : 128 + signalNumber(sig);
        finish({ ok: false, exitCode: code, reason: `signal:${sig}` }, { clearScreen: true });
      };
      sigHandlers.set(sig, handler);
      signalTarget.on(sig, handler);
    }

    function sendAttempt() {
      if (finished) return;
      currentId = BASE_PROBE_ID + attempt;
      da1SeenForAttempt = false;
      if (graceTimer) {
        clearTimeout(graceTimer);
        activeTimers.delete(graceTimer);
        graceTimer = null;
      }
      // Consume any already-matched DA1 and obsolete APCs before sending new attempt
      const pre = parseKittyProbeBuffer(buf, -1);
      buf = pre.remaining;

      stdout.write(`\x1b_Gi=${currentId},a=q,t=d,f=24,s=1,v=1;AAAA\x1b\\\x1b[c`);
    }

    function startGraceWait() {
      if (graceTimer || finished || drainingAfterOk) return;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        finish(
          { ok: false, exitCode: 4, reason: "timeout" },
          {
            clearScreen: true,
            stderrMessage: `herdr-browser probe-exec: Kitty graphics preflight timed out after ${attachWaitMs}ms\n`,
          },
        );
        return;
      }
      const waitMs = Math.min(graceMs, remainingMs);
      graceTimer = addTimer(() => {
        graceTimer = null;
        if (finished || drainingAfterOk) return;
        if (Date.now() < deadline) {
          attempt++;
          sendAttempt();
        } else {
          finish(
            { ok: false, exitCode: 4, reason: "timeout" },
            {
              clearScreen: true,
              stderrMessage: `herdr-browser probe-exec: Kitty graphics preflight timed out after ${attachWaitMs}ms\n`,
            },
          );
        }
      }, waitMs);
    }

    dataHandler = (chunk) => {
      if (finished) return;
      const raw = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "latin1");
      if (raw.includes(0x03)) {
        finish({ ok: false, exitCode: 130, reason: "ctrl-c" }, { clearScreen: true });
        return;
      }
      buf += raw.toString("latin1");
      if (buf.length > MAX_PROBE_BUFFER_BYTES) {
        buf = buf.slice(buf.length - MAX_PROBE_BUFFER_BYTES);
      }

      if (drainingAfterOk) {
        const drained = parseKittyProbeBuffer(buf, -1);
        buf = drained.remaining;
        if (drained.da1Seen) {
          finish({ ok: true, exitCode: 0, probeId: currentId });
        }
        return;
      }

      const parsed = parseKittyProbeBuffer(buf, currentId);
      buf = parsed.remaining;
      if (parsed.da1Seen) da1SeenForAttempt = true;

      if (parsed.rejected) {
        finish(
          { ok: false, exitCode: 4, reason: "rejected" },
          {
            clearScreen: true,
            stderrMessage: `herdr-browser probe-exec: Kitty graphics unsupported (${printable(parsed.rejectedPayload || "rejected")})\n`,
          },
        );
        return;
      }

      if (parsed.approved) {
        if (da1SeenForAttempt || postOkDrainMs <= 0) {
          finish({ ok: true, exitCode: 0, probeId: currentId });
          return;
        }
        drainingAfterOk = true;
        if (graceTimer) {
          clearTimeout(graceTimer);
          activeTimers.delete(graceTimer);
          graceTimer = null;
        }
        drainTimer = addTimer(() => {
          drainTimer = null;
          finish({ ok: true, exitCode: 0, probeId: currentId });
        }, postOkDrainMs);
        return;
      }

      if (da1SeenForAttempt) {
        startGraceWait();
      }
    };

    try {
      stdout.write("\x1b7");
      if (typeof stdin.setRawMode === "function") stdin.setRawMode(true);
      stdin.on("data", dataHandler);
      if (typeof stdin.resume === "function") stdin.resume();

      addTimer(() => {
        if (finished || drainingAfterOk) return;
        finish(
          { ok: false, exitCode: 4, reason: "timeout" },
          {
            clearScreen: true,
            stderrMessage: `herdr-browser probe-exec: Kitty graphics preflight timed out after ${attachWaitMs}ms\n`,
          },
        );
      }, attachWaitMs);

      sendAttempt();
    } catch (err) {
      finish(
        { ok: false, exitCode: 4, reason: "error" },
        {
          clearScreen: true,
          stderrMessage: `herdr-browser probe-exec: preflight failed: ${printable(err?.message ?? err)}\n`,
        },
      );
    }
  });
}

export async function runProbeExec(parsed, host, io = {}) {
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const signalTarget = io.signalTarget ?? process;
  const sigkillTimeoutMs = io.sigkillTimeoutMs ?? CHILD_SIGKILL_TIMEOUT_MS;

  const preflight = await runKittyPreflight({
    stdin,
    stdout,
    stderr,
    signalTarget,
    attachWaitMs: parsed.attachWaitMs,
    graceMs: parsed.graceMs,
    postOkDrainMs: io.postOkDrainMs ?? POST_OK_DA1_DRAIN_MS,
  });

  if (!preflight.ok) {
    return preflight.exitCode;
  }

  const browserBin = host.resolveBrowserBin();
  const childEnv = buildProbeChildEnv(host.env, parsed);
  const childArgv = buildProbeChildArgv(parsed);

  return await new Promise((resolvePromise) => {
    const child = host.spawnChild(browserBin, childArgv, {
      stdio: "inherit",
      env: childEnv,
    });

    let settled = false;
    let shuttingDown = false;
    let forwardedSig = null;
    let timedOutToKill = false;
    let killTimer = null;
    const childSigHandlers = new Map();

    function cleanupChildPhase() {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      for (const [sig, handler] of childSigHandlers.entries()) {
        signalTarget.off(sig, handler);
      }
      childSigHandlers.clear();
    }

    function done(code) {
      if (settled) return;
      settled = true;
      cleanupChildPhase();
      resolvePromise(code);
    }

    // Do NOT forward SIGWINCH: foreground process group already receives it directly.
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      const handler = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        forwardedSig = sig;
        try { child.kill(sig); } catch { /* ignore */ }
        killTimer = setTimeout(() => {
          killTimer = null;
          timedOutToKill = true;
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
        }, sigkillTimeoutMs);
        killTimer.unref?.();
      };
      childSigHandlers.set(sig, handler);
      signalTarget.on(sig, handler);
    }

    child.once("error", (err) => {
      stderr.write(`herdr-browser probe-exec: failed to spawn terminal-browser: ${printable(err?.message ?? err)}\n`);
      done(err?.code === "ENOENT" ? 3 : 1);
    });

    child.once("exit", (code, signal) => {
      if (timedOutToKill && forwardedSig) {
        done(128 + signalNumber(forwardedSig));
        return;
      }
      if (code !== null) {
        done(code);
        return;
      }
      done(128 + signalNumber(signal || forwardedSig || "SIGTERM"));
    });
  });
}

// ============================================================================
// Subcommand: status
// ============================================================================

export function parseStatusArgs(argv) {
  const { opts, positionals } = parseFlags(argv, {
    booleans: new Set(["--any", "--cleanup"]),
    values: new Set(),
  });
  if (opts.help) return { help: true };
  if (positionals.length !== 1) {
    throw new CliError("status requires exactly one <terminal>", 1);
  }
  return {
    help: false,
    terminal: validateTerminalId(positionals[0]),
    any: Boolean(opts["--any"]),
    cleanup: Boolean(opts["--cleanup"]),
  };
}

function checkOwnership(term, caller) {
  const isManaged = term?.labels?.["tb.managed"] === "1";
  const isOwned = Boolean(caller && (term?.parent === caller || term?.labels?.["tb.owner"] === caller));
  return { isManaged, isOwned };
}

export async function runStatus(parsed, host) {
  const term = await host.hcGet(parsed.terminal);
  const caller = host.env.HC_TERMINAL_ID || null;
  const { isManaged, isOwned } = checkOwnership(term, caller);

  if (parsed.cleanup && (!isManaged || !isOwned)) {
    throw new CliError("refusing --cleanup on unmanaged or non-owned terminal", 2);
  }
  if (!parsed.any && (!caller || !isManaged || !isOwned)) {
    throw new CliError("terminal is not a managed browser owned by caller (pass --any to inspect)", 2);
  }

  const address = term?.address ?? parsed.terminal;
  if (term?.state !== "live") {
    let cleaned = false;
    if (parsed.cleanup) {
      try {
        await host.hcRm(address);
        cleaned = true;
      } catch (e) {
        if (e?.hcErrorKind === "not_found") cleaned = true;
        else throw e;
      }
    }
    const exitCode = term?.exit_code ?? term?.exitCode ?? null;
    return {
      exitCode: 1,
      body: {
        terminal: address,
        status: "exited",
        state: term?.state ?? "finished",
        exitCode,
        cleaned,
        reason: "process exited",
      },
    };
  }

  const tty = await resolveTerminalTty(term, host);
  if (!tty) {
    return {
      exitCode: 0,
      body: { terminal: address, tty: null, status: "starting" },
    };
  }

  const tbData = await host.tbLs();
  const browsers = Array.isArray(tbData?.browsers) ? tbData.browsers : [];
  const matches = browsers.filter((b) => b && b.tty === tty);

  if (matches.length === 0) {
    return {
      exitCode: 0,
      body: { terminal: address, tty, status: "starting" },
    };
  }
  if (matches.length > 1) {
    throw new CliError(`ambiguous browser match (${matches.length}) for tty ${tty}`, 1);
  }
  const match = matches[0];
  return {
    exitCode: 0,
    body: {
      terminal: address,
      tty,
      status: "ready",
      browser: match.key,
      tabs: Array.isArray(match.tabs) ? match.tabs : [],
    },
  };
}

// ============================================================================
// Subcommand: close
// ============================================================================

export function parseCloseArgs(argv) {
  const { opts, positionals } = parseFlags(argv, {
    booleans: new Set(["--force"]),
    values: new Set(),
  });
  if (opts.help) return { help: true };
  if (positionals.length !== 1) {
    throw new CliError("close requires exactly one <terminal>", 1);
  }
  return {
    help: false,
    terminal: validateTerminalId(positionals[0]),
    force: Boolean(opts["--force"]),
  };
}

export async function runClose(parsed, host) {
  const term = await host.hcGet(parsed.terminal);
  const caller = host.env.HC_TERMINAL_ID || null;
  const { isManaged, isOwned } = checkOwnership(term, caller);

  if (!isManaged) {
    throw new CliError("refusing to close terminal without tb.managed=1", 2);
  }
  if (!parsed.force && !isOwned) {
    throw new CliError("terminal is not owned by caller (pass --force to close another managed browser)", 2);
  }

  const address = term?.address ?? parsed.terminal;
  await cleanupTerminal(address, host, { initialState: term?.state ?? "finished" });
  return { terminal: address, status: "closed" };
}

// ============================================================================
// Subcommand: refresh
// ============================================================================

export function parseRefreshArgs(argv) {
  const { opts, positionals } = parseFlags(argv, {
    booleans: new Set(),
    values: new Set(),
  });
  if (opts.help) return { help: true };
  if (positionals.length !== 1) {
    throw new CliError("refresh requires exactly one <terminal>", 1);
  }
  return {
    help: false,
    terminal: validateTerminalId(positionals[0]),
  };
}

export async function runRefresh(parsed, host) {
  const term = await host.hcGet(parsed.terminal);
  const caller = host.env.HC_TERMINAL_ID || null;
  const { isManaged, isOwned } = checkOwnership(term, caller);

  if (!caller || !isManaged || !isOwned) {
    throw new CliError("terminal is not a managed browser owned by caller", 2);
  }
  if (term?.state !== "live") {
    throw new CliError(`terminal ${parsed.terminal} is not live (state: ${term?.state ?? "unknown"})`, 1);
  }
  const pgid = term?.foreground?.pid ?? term?.pid;
  if (!Number.isInteger(pgid) || pgid <= 0) {
    throw new CliError(`cannot determine foreground pgid for terminal ${parsed.terminal}`, 1);
  }

  if (host.platform === "linux") {
    let st;
    try {
      st = host.lstat(`/proc/${pgid}`);
    } catch {
      throw new CliError(`cannot inspect /proc/${pgid} for UID verification`, 2);
    }
    if (st.uid !== host.getuid()) {
      throw new CliError(`UID mismatch for process ${pgid}`, 2);
    }
  }

  host.kill(-pgid, "SIGWINCH");
  return {
    terminal: term?.address ?? parsed.terminal,
    pgid,
    signal: "SIGWINCH",
    status: "refreshed",
  };
}

// ============================================================================
// Subcommand: socket (TERMINAL_BROWSER_TERMINAL_SOCKET v1)
// ============================================================================

export function resolveDefaultSocketPath(env = process.env, getuid = () => (typeof process.getuid === "function" ? process.getuid() : 0)) {
  if (typeof env.TERMINAL_BROWSER_TERMINAL_SOCKET === "string" && env.TERMINAL_BROWSER_TERMINAL_SOCKET.trim()) {
    return env.TERMINAL_BROWSER_TERMINAL_SOCKET.trim();
  }
  if (typeof env.XDG_RUNTIME_DIR === "string" && env.XDG_RUNTIME_DIR.trim()) {
    return join(env.XDG_RUNTIME_DIR.trim(), "herdr-browser.sock");
  }
  return join(tmpdir(), `herdr-browser-${getuid()}`, "herdr-browser.sock");
}

export function parseSocketArgs(argv, env = process.env) {
  const { opts, positionals } = parseFlags(argv, {
    booleans: new Set(),
    values: new Set(["--path", "--slice", "--frames", "--attach-wait-ms", "--grace-ms"]),
  });
  if (opts.help) return { help: true };
  if (positionals.length > 0) {
    throw new CliError(`unexpected positional argument: ${printable(positionals[0])}`, 1);
  }
  const sockPath = opts["--path"] !== undefined ? opts["--path"] : resolveDefaultSocketPath(env);
  if (typeof sockPath !== "string" || !sockPath.trim() || CONTROL_OR_SPACE_RE.test(sockPath)) {
    throw new CliError("invalid --path for socket", 1);
  }
  const slice = opts["--slice"] !== undefined ? validateSlice(opts["--slice"]) : null;
  const frames = opts["--frames"] !== undefined ? validateFrames(opts["--frames"]) : "inline";
  const attachWaitMs = opts["--attach-wait-ms"] !== undefined
    ? parseIntInRange(opts["--attach-wait-ms"], "--attach-wait-ms", 100, 60000)
    : DEFAULT_ATTACH_WAIT_MS;
  const graceMs = opts["--grace-ms"] !== undefined
    ? parseIntInRange(opts["--grace-ms"], "--grace-ms", 50, 10000)
    : DEFAULT_GRACE_MS;
  return {
    help: false,
    sockPath: resolve(sockPath),
    slice,
    frames,
    attachWaitMs,
    graceMs,
  };
}

export function parseSplitCommand(command) {
  if (!Array.isArray(command) || command.length < 2 || !command.every((x) => typeof x === "string" && x.length > 0)) {
    throw new CliError("split command must be a non-empty string array", 1);
  }

  let rest;
  const cmd0 = basename(command[0]);
  if (cmd0 === "terminal-browser" && command[1] === "open") {
    rest = command.slice(2);
  } else if (
    (cmd0 === "node" || cmd0 === "pixel")
    && command.length >= 3
    && (command[1].endsWith("/cli/dist/main.js") || command[1] === "cli/dist/main.js")
    && command[2] === "open"
  ) {
    rest = command.slice(3);
  } else {
    throw new CliError(`disallowed split command: ${printable(command.slice(0, 3).join(" "))}`, 1);
  }

  let splitDir = null;
  let parentTty = null;
  let allowClipboardRead = false;
  let transparent = false;
  const targets = [];
  let afterDoubleDash = false;

  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (afterDoubleDash) {
      targets.push(tok);
      continue;
    }
    if (tok === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (tok === "--allow-clipboard-read") {
      allowClipboardRead = true;
      continue;
    }
    if (tok === "--transparent") {
      transparent = true;
      continue;
    }
    if (tok === "--split-dir" || tok.startsWith("--split-dir=")) {
      const val = tok === "--split-dir" ? rest[++i] : tok.slice("--split-dir=".length);
      if (val === undefined) throw new CliError("--split-dir requires a value", 1);
      splitDir = validateDirection(val);
      continue;
    }
    if (tok === "--parent-tty" || tok.startsWith("--parent-tty=")) {
      const val = tok === "--parent-tty" ? rest[++i] : tok.slice("--parent-tty=".length);
      if (val === undefined) throw new CliError("--parent-tty requires a value", 1);
      parentTty = validateTtyPath(val, "--parent-tty");
      continue;
    }
    if (tok.startsWith("-")) {
      throw new CliError(`disallowed flag in split command: ${printable(tok)}`, 1);
    }
    targets.push(tok);
  }

  if (targets.length > 1) {
    throw new CliError("split command accepts at most one target URL", 1);
  }
  const url = targets.length === 1 ? normalizeSplitTarget(targets[0]) : null;
  return { splitDir, parentTty, allowClipboardRead, transparent, url };
}

export function parseProcStat(raw) {
  if (typeof raw !== "string") return null;
  const rparen = raw.lastIndexOf(")");
  if (rparen === -1) return null;
  const fields = raw.slice(rparen + 1).trim().split(/\s+/);
  if (fields.length < 5) return null;
  const ppid = Number(fields[1]);
  const ttyNr = Number(fields[4]);
  if (!Number.isInteger(ppid) || ppid < 0 || !Number.isInteger(ttyNr) || ttyNr < 0) {
    return null;
  }
  return { ppid, ttyNr };
}

export function isCallerInsideTermWithTty(callerPid, termPid, targetTty, host) {
  if (host.platform !== "linux") return false;
  if (!Number.isInteger(callerPid) || callerPid <= 0) return false;
  if (!Number.isInteger(termPid) || termPid <= 0) return false;
  if (!isValidTtyPath(targetTty)) return false;

  const targetRdev = typeof host.statTtyRdev === "function" ? host.statTtyRdev(targetTty) : null;
  if (!Number.isInteger(targetRdev) || targetRdev <= 0) return false;

  const myUid = host.getuid();
  const visited = new Set();
  let p = callerPid;
  let ttyMatched = false;

  for (let hops = 0; hops <= 32; hops++) {
    if (!Number.isInteger(p) || p <= 1 || visited.has(p)) return false;
    visited.add(p);

    try {
      const st = host.lstat(`/proc/${p}`);
      if (st.uid !== myUid) return false;
    } catch {
      return false;
    }

    const info = typeof host.readProcStat === "function" ? host.readProcStat(p) : null;
    if (!info || !Number.isInteger(info.ppid) || !Number.isInteger(info.ttyNr)) return false;

    if (info.ttyNr > 0 && info.ttyNr === targetRdev) {
      ttyMatched = true;
    } else if (!ttyMatched) {
      for (const fd of ["0", "1"]) {
        try {
          if (host.readlink(`/proc/${p}/fd/${fd}`) === targetTty) {
            ttyMatched = true;
            break;
          }
        } catch {
          // ignore unreadable fd
        }
      }
    }

    if (p === termPid) {
      return ttyMatched;
    }
    p = info.ppid;
  }
  return false;
}

async function resolveNestedPtyTerm(callerPid, targetTty, host) {
  const callerTermId = readCallerHcTerminalId(callerPid, host);
  if (!callerTermId) return null;
  try {
    const term = await host.hcGet(callerTermId, { timeoutMs: 1500 });
    if (!term || term.state !== "live") return null;
    if (typeof term.address !== "string" || term.address.includes("/")) return null;
    if (!Number.isInteger(term.pid) || term.pid <= 0) return null;
    if (!isCallerInsideTermWithTty(callerPid, term.pid, targetTty, host)) return null;
    return term;
  } catch {
    return null;
  }
}

function readCallerHcTerminalId(callerPid, host) {
  if (!Number.isInteger(callerPid) || callerPid <= 0) return null;
  if (host.platform !== "linux") return null;
  try {
    const st = host.lstat(`/proc/${callerPid}`);
    if (st.uid !== host.getuid()) return null;
    const raw = host.readFile(`/proc/${callerPid}/environ`);
    const parts = raw.toString("utf8").split("\0");
    for (const entry of parts) {
      if (entry.startsWith("HC_TERMINAL_ID=")) {
        const val = entry.slice("HC_TERMINAL_ID=".length).trim();
        if (TERMINAL_ID_RE.test(val)) return val;
        return null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function formatPaneEntry(term) {
  const labels = term?.labels ?? {};
  const id = term.address;
  const tab = labels["herdr.tab"] ?? labels["herdr.space"] ?? id;
  return { id, tab };
}

async function fetchLocalLiveTerminalDetails(host, labels = [], timeoutMs = 1500) {
  const lsData = await host.hcLs(labels, { timeoutMs });
  const locals = filterLocalTerminals(lsData).filter((t) => !t.state || t.state === "live");
  const details = await mapWithConcurrency(locals, DEFAULT_CONCURRENCY, async (entry) => {
    try {
      const full = await host.hcGet(entry.address, { timeoutMs });
      if (!full || full.state !== "live") return null;
      if (typeof full.address !== "string" || full.address.includes("/")) return null;
      return full;
    } catch {
      return null;
    }
  });
  return details.filter(Boolean);
}

async function findLocalLiveByTty(targetTty, host) {
  const details = await fetchLocalLiveTerminalDetails(host, [], 1500);
  for (const term of details) {
    const tty = await resolveTerminalTty(term, host);
    if (tty === targetTty) return { term, allDetails: details };
  }
  return { term: null, allDetails: details };
}

export async function handleSocketRpc(req, ctx) {
  const { host } = ctx;
  if (!req || typeof req !== "object" || Array.isArray(req)) {
    throw new CliError("request must be a JSON object", 1);
  }
  const method = req.method;
  const params = req.params && typeof req.params === "object" ? req.params : {};
  const caller = req.caller && typeof req.caller === "object" ? req.caller : {};

  if (method === "hello") {
    if (params.protocol !== 1) {
      throw new CliError(`unsupported protocol: ${printable(params.protocol)}`, 1);
    }
    return { name: "herdr-core", methods: [...SOCKET_METHODS] };
  }

  if (method === "getCurrentPane") {
    const rawTty = typeof params.tty === "string" ? params.tty.trim() : "";
    if (rawTty.length > 0) {
      if (!isValidTtyPath(rawTty)) return { pane: null };
      const { term } = await findLocalLiveByTty(rawTty, host);
      if (term) return { pane: formatPaneEntry(term) };
      const nested = await resolveNestedPtyTerm(caller.pid, rawTty, host);
      return { pane: nested ? formatPaneEntry(nested) : null };
    }
    // Fallback to /proc/<caller.pid>/environ when params.tty is null/empty
    const callerTermId = readCallerHcTerminalId(caller.pid, host);
    if (!callerTermId) return { pane: null };
    try {
      const term = await host.hcGet(callerTermId, { timeoutMs: 1500 });
      if (!term || term.state !== "live" || typeof term.address !== "string" || term.address.includes("/")) {
        return { pane: null };
      }
      return { pane: formatPaneEntry(term) };
    } catch {
      return { pane: null };
    }
  }

  if (method === "listPanes") {
    const rawTty = typeof params.tty === "string" ? params.tty.trim() : "";
    let terms;
    if (rawTty.length > 0 && isValidTtyPath(rawTty)) {
      const { term: directTerm, allDetails } = await findLocalLiveByTty(rawTty, host);
      const term = directTerm ?? (await resolveNestedPtyTerm(caller.pid, rawTty, host));
      const space = term?.labels?.["herdr.space"];
      if (typeof space === "string" && space) {
        terms = await fetchLocalLiveTerminalDetails(host, [`herdr.space=${space}`], 1500);
      } else {
        terms = allDetails;
      }
    } else {
      // params.tty is null/empty: scan all local live terminals without using stale caller.pid
      terms = await fetchLocalLiveTerminalDetails(host, [], 1500);
    }

    const panes = await mapWithConcurrency(terms, DEFAULT_CONCURRENCY, async (term) => {
      const { id, tab } = formatPaneEntry(term);
      const tty = await resolveTerminalTty(term, host);
      const argv0 = Array.isArray(term?.argv) && typeof term.argv[0] === "string" && term.argv[0]
        ? basename(term.argv[0])
        : null;
      const command = term?.foreground?.name ?? argv0 ?? null;
      return { id, tab, tty, command };
    });
    return { panes };
  }

  if (method === "split") {
    const fromId = validateTerminalId(params?.from?.id, "from.id");
    validateDirection(params?.direction);
    const parsedCmd = parseSplitCommand(params?.command);
    const fromTerm = await host.hcGet(fromId, { timeoutMs: 2000 });
    const space = typeof fromTerm?.labels?.["herdr.space"] === "string" && fromTerm.labels["herdr.space"]
      ? fromTerm.labels["herdr.space"]
      : null;
    const tab = typeof fromTerm?.labels?.["herdr.tab"] === "string" && fromTerm.labels["herdr.tab"]
      ? fromTerm.labels["herdr.tab"]
      : null;
    const cwd = (typeof caller.cwd === "string" && caller.cwd)
      || fromTerm?.foreground?.cwd
      || fromTerm?.cwd
      || null;

    const probeArgv = [
      host.selfBin,
      "probe-exec",
      "--attach-wait-ms",
      String(ctx.attachWaitMs),
      "--grace-ms",
      String(ctx.graceMs),
      "--frames",
      ctx.frames,
      "--terminal-socket",
      ctx.sockPath,
    ];
    if (parsedCmd.splitDir) probeArgv.push(`--split-dir=${parsedCmd.splitDir}`);
    if (parsedCmd.parentTty) probeArgv.push(`--parent-tty=${parsedCmd.parentTty}`);
    if (parsedCmd.allowClipboardRead) probeArgv.push("--allow-clipboard-read");
    if (parsedCmd.transparent) probeArgv.push("--transparent");
    if (parsedCmd.url) probeArgv.push("--", parsedCmd.url);

    const execArgv = ctx.slice
      ? ["systemd-run", "--user", "--scope", `--slice=${ctx.slice}`, "--", ...probeArgv]
      : probeArgv;

    const name = `tb-${host.randomHex(4)}`;
    const runArgs = ["run", "--json", "--bg", "--no-notify", "--outlive-parent"];
    if (cwd) runArgs.push("--cwd", cwd);
    runArgs.push("--parent", fromId, "--name", name);
    if (space) runArgs.push("--label", `herdr.space=${space}`);
    if (tab) runArgs.push("--label", `herdr.tab=${tab}`);
    runArgs.push("--label", "tb.managed=1", "--label", `tb.owner=${fromId}`, "--", ...execArgv);

    await host.hcRun(runArgs, { timeoutMs: 4000 });
    return {};
  }

  throw new CliError(`method not supported: ${printable(method ?? "")}`, 1);
}

export async function prepareSocketPath(sockPath, {
  getuid = () => (typeof process.getuid === "function" ? process.getuid() : 0),
  mkdir = mkdirSync,
  lstat = lstatSync,
  unlink = unlinkSync,
  probeConnect = null,
} = {}) {
  const parentDir = dirname(resolve(sockPath));
  mkdir(parentDir, { recursive: true, mode: 0o700 });

  let parentStat;
  try {
    parentStat = lstat(parentDir);
  } catch (e) {
    throw new CliError(`cannot inspect socket parent directory ${parentDir}: ${e.message}`, 1);
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new CliError(`socket parent path must be a real directory (not a symlink): ${parentDir}`, 1);
  }
  const myUid = getuid();
  if (parentStat.uid !== myUid) {
    throw new CliError(`socket parent directory ${parentDir} is not owned by uid ${myUid}`, 1);
  }
  if ((parentStat.mode & 0o077) !== 0) {
    throw new CliError(`socket parent directory ${parentDir} must not be group/world accessible (require 0700)`, 1);
  }

  let existingStat = null;
  try {
    existingStat = lstat(sockPath);
  } catch (e) {
    if (e?.code !== "ENOENT") {
      throw new CliError(`cannot inspect existing socket path ${sockPath}: ${e.message}`, 1);
    }
  }

  if (existingStat) {
    if (!existingStat.isSocket()) {
      throw new CliError(`refusing to remove non-socket path: ${sockPath}`, 1);
    }
    const probeResult = probeConnect
      ? await probeConnect(sockPath)
      : await new Promise((res) => {
        const sock = netConnect(sockPath);
        let done = false;
        const finish = (outcome) => {
          if (done) return;
          done = true;
          clearTimeout(t);
          try { sock.destroy(); } catch { /* ignore */ }
          res(outcome);
        };
        const t = setTimeout(() => finish({ status: "timeout" }), 500);
        t.unref?.();
        sock.once("connect", () => finish({ status: "alive" }));
        sock.once("error", (err) => finish({ status: "error", code: err?.code }));
      });

    if (probeResult.status === "alive") {
      throw new CliError(`socket already in use: ${sockPath}`, 1);
    }
    if (probeResult.status === "error" && probeResult.code === "ECONNREFUSED") {
      const recheck = lstat(sockPath);
      if (!recheck.isSocket()) {
        throw new CliError(`refusing to remove non-socket path: ${sockPath}`, 1);
      }
      unlink(sockPath);
    } else {
      throw new CliError(`cannot replace existing socket ${sockPath} (${probeResult.code || probeResult.status})`, 1);
    }
  }
}

export async function startSocketServer(parsed, host) {
  await prepareSocketPath(parsed.sockPath, { getuid: host.getuid });

  const ctx = {
    host,
    sockPath: parsed.sockPath,
    slice: parsed.slice,
    frames: parsed.frames,
    attachWaitMs: parsed.attachWaitMs,
    graceMs: parsed.graceMs,
  };

  const server = netCreateServer((conn) => {
    let chunks = [];
    let totalBytes = 0;
    let handled = false;

    async function processLine(lineStr) {
      if (handled) return;
      handled = true;
      let req;
      try {
        req = JSON.parse(lineStr);
      } catch {
        conn.end(`${JSON.stringify({ id: null, error: { message: "invalid JSON request" } })}\n`);
        return;
      }
      const id = req && typeof req === "object" && "id" in req ? req.id : null;
      try {
        const result = await handleSocketRpc(req, ctx);
        conn.end(`${JSON.stringify({ id, result })}\n`);
      } catch (err) {
        conn.end(`${JSON.stringify({ id, error: { message: printable(err?.message ?? String(err)) } })}\n`);
      }
    }

    conn.on("data", (buf) => {
      if (handled) return;
      const chunk = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
      const nlIdx = chunk.indexOf(0x0a);
      if (nlIdx !== -1) {
        const prefix = chunk.subarray(0, nlIdx);
        totalBytes += prefix.length;
        if (totalBytes > MAX_SOCKET_LINE_BYTES) {
          handled = true;
          conn.end(`${JSON.stringify({ id: null, error: { message: "request line exceeds 64 KiB limit" } })}\n`);
          return;
        }
        chunks.push(prefix);
        const line = Buffer.concat(chunks).toString("utf8").replace(/\r$/, "");
        chunks = [];
        void processLine(line);
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > MAX_SOCKET_LINE_BYTES) {
        handled = true;
        conn.end(`${JSON.stringify({ id: null, error: { message: "request line exceeds 64 KiB limit" } })}\n`);
        return;
      }
      chunks.push(chunk);
    });

    conn.on("end", () => {
      if (handled) return;
      if (totalBytes === 0) {
        // Silent live-probe connection
        conn.end();
        return;
      }
      const line = Buffer.concat(chunks).toString("utf8").replace(/\r$/, "");
      chunks = [];
      void processLine(line);
    });

    conn.on("error", () => {
      // ignore client disconnect errors
    });
  });

  let createdIno = null;

  await new Promise((resolvePromise, rejectPromise) => {
    server.once("error", (err) => rejectPromise(new CliError(`failed to listen on ${parsed.sockPath}: ${err.message}`, 1)));
    server.listen(parsed.sockPath, () => {
      try {
        chmodSync(parsed.sockPath, 0o600);
        createdIno = lstatSync(parsed.sockPath).ino;
        resolvePromise();
      } catch (err) {
        try { server.close(); } catch { /* ignore */ }
        rejectPromise(new CliError(`failed to secure socket ${parsed.sockPath}: ${err.message}`, 1));
      }
    });
  });

  let closed = false;
  function close() {
    if (closed) return Promise.resolve();
    closed = true;
    return new Promise((resolvePromise) => {
      server.close(() => {
        try {
          const st = lstatSync(parsed.sockPath);
          if (st.isSocket() && (createdIno === null || st.ino === createdIno)) {
            unlinkSync(parsed.sockPath);
          }
        } catch {
          // already removed
        }
        resolvePromise();
      });
    });
  }

  return { server, sockPath: parsed.sockPath, close };
}

async function runSocketCommand(parsed, host, { stdout = process.stdout, signalTarget = process } = {}) {
  const handle = await startSocketServer(parsed, host);
  stdout.write(`${JSON.stringify({ socket: handle.sockPath, status: "listening" })}\n`);

  return await new Promise((resolvePromise) => {
    let shuttingDown = false;
    const handlers = new Map();
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      for (const [sig, fn] of handlers.entries()) {
        signalTarget.off(sig, fn);
      }
      handlers.clear();
      handle.close().then(() => resolvePromise(0));
    };
    for (const sig of ["SIGINT", "SIGTERM"]) {
      handlers.set(sig, shutdown);
      signalTarget.on(sig, shutdown);
    }
  });
}

// ============================================================================
// Help & main entrypoint
// ============================================================================

export function usageText() {
  return [
    "herdr-browser - durable terminal-browser CLI and TERMINAL_BROWSER_TERMINAL_SOCKET bridge for Herdr 2",
    "",
    "Usage:",
    "  herdr-browser open <url> [--slice <name>] [--frames inline|auto] [--attach-wait-ms <ms>] [--grace-ms <ms>] [--reuse]",
    "  herdr-browser probe-exec [--attach-wait-ms <ms>] [--grace-ms <ms>] [--frames inline|auto] [--terminal-socket <path>] [--split-dir <dir>] [--parent-tty <tty>] [--allow-clipboard-read] [--transparent] [-- <url>]",
    "  herdr-browser status <terminal> [--any] [--cleanup]",
    "  herdr-browser close <terminal> [--force]",
    "  herdr-browser refresh <terminal>",
    "  herdr-browser socket [--path <sock>] [--slice <name>] [--frames inline|auto] [--attach-wait-ms <ms>] [--grace-ms <ms>]",
    "",
    "Exit codes:",
    "  0    Success (or probe-exec propagating child exit 0)",
    "  1    Usage/validation error, missing HC_TERMINAL_ID, terminal not_found, or status on exited terminal",
    "  2    Ownership or security policy violation",
    "  3    hc or terminal-browser missing or unreachable",
    "  4    Kitty graphics preflight failed closed (probe-exec)",
    "  130  Interrupted by Ctrl+C (0x03 / SIGINT) during probe-exec",
    "",
  ].join("\n");
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const host = deps.host ?? createDefaultHost(deps.env ?? process.env);

  if (argv.length === 0) {
    stderr.write(usageText());
    return 1;
  }

  const sub = argv[0];
  if (sub === "-h" || sub === "--help" || sub === "help") {
    stdout.write(usageText());
    return 0;
  }

  const rest = argv.slice(1);
  try {
    if (sub === "open") {
      const parsed = parseOpenArgs(rest);
      if (parsed.help) { stdout.write(usageText()); return 0; }
      const result = await runOpen(parsed, host);
      stdout.write(`${JSON.stringify(result)}\n`);
      return 0;
    }

    if (sub === "probe-exec") {
      const parsed = parseProbeExecArgs(rest, { lstat: host.lstat });
      if (parsed.help) { stdout.write(usageText()); return 0; }
      return await runProbeExec(parsed, host, deps.io);
    }

    if (sub === "status") {
      const parsed = parseStatusArgs(rest);
      if (parsed.help) { stdout.write(usageText()); return 0; }
      const result = await runStatus(parsed, host);
      stdout.write(`${JSON.stringify(result.body)}\n`);
      return result.exitCode;
    }

    if (sub === "close") {
      const parsed = parseCloseArgs(rest);
      if (parsed.help) { stdout.write(usageText()); return 0; }
      const result = await runClose(parsed, host);
      stdout.write(`${JSON.stringify(result)}\n`);
      return 0;
    }

    if (sub === "refresh") {
      const parsed = parseRefreshArgs(rest);
      if (parsed.help) { stdout.write(usageText()); return 0; }
      const result = await runRefresh(parsed, host);
      stdout.write(`${JSON.stringify(result)}\n`);
      return 0;
    }

    if (sub === "socket") {
      const parsed = parseSocketArgs(rest, host.env);
      if (parsed.help) { stdout.write(usageText()); return 0; }
      return await runSocketCommand(parsed, host, { stdout, signalTarget: deps.signalTarget ?? process });
    }

    stderr.write(`unknown subcommand: ${printable(sub)}\n\n${usageText()}`);
    return 1;
  } catch (err) {
    const code = typeof err?.exitCode === "number" ? err.exitCode : 1;
    stderr.write(`${printable(err?.message ?? String(err))}\n`);
    return code;
  }
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isDirectEntrypoint()) {
  main(process.argv.slice(2)).then((code) => process.exit(code ?? 0));
}
