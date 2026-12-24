#!/usr/bin/env node
// Headless quota-resume: the same engine as the window mod, driven by `hc` on a Linux machine
// that has no Herdr App window. Running this service is the opt-in, so the engine starts enabled.
// Plain Node ESM (Node >= 22), no dependencies.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import * as timers from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DEFAULT_TICK_MS, createEngine, identifyForegroundAgent, isShellName } from "../core/engine.mjs";
import { STATE_KEY } from "../core/protocol.mjs";

const delay = (ms, value, options) => timers.setTimeout(ms, value, options);
const EXEC_KILL_MS = 120_000;
const GET_CONCURRENCY = 4;
const SHUTDOWN_WAIT_MS = 5_000;
// Kept for the life of the process: closing it would release the lock.
let heldLock = null;
const USAGE = "usage: quota-resume.mjs [--dry-run | --once]\n";

export function stateFilePath(env = process.env) {
  const base = env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(base, "herdr-glass", "quota-resume", "state.json");
}

// Failure details carry raw `hc` stderr, which can hold newlines and terminal escape sequences.
export function sanitizeLogLine(message) {
  return String(message).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ");
}

// A prompt sent from a terminal that carries these would arrive as a message from that terminal.
export function hcEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (/^HC_(?:TERMINAL|SCOPE|PARENT)/.test(k)) continue;
    out[k] = v;
  }
  return out;
}

export function runCommand(cmd, args, { timeout = EXEC_KILL_MS, env = hcEnv(), execFileImpl = execFile } = {}) {
  return new Promise((resolve) => {
    execFileImpl(
      cmd,
      args,
      { timeout, env, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
          return;
        }
        const code = typeof err.code === "number" ? err.code : 1;
        resolve({
          code,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? "") || String(err.message ?? err),
        });
      },
    );
  });
}

export function toLocalIso(ms) {
  const d = new Date(ms);
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

export function writeStateAtomic(file, value, fsApi = fs) {
  fsApi.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fsApi.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    fsApi.renameSync(tmp, file);
  } catch (e) {
    try {
      fsApi.rmSync(tmp, { force: true });
    } catch {
      // best effort
    }
    throw e;
  }
}

// Returns the persisted state, or null when there is none. A corrupt file is moved aside so the
// next write does not overwrite the evidence.
export function loadStateFile(file, { fsApi = fs, log = () => {}, moveAside = true } = {}) {
  let raw;
  try {
    raw = fsApi.readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code !== "ENOENT") log(`cannot read state file: ${e?.code ?? "error"}`);
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed;
  } catch {
    if (moveAside) {
      try {
        fsApi.renameSync(file, `${file}.bad`);
        log("state file is corrupt; moved to state.json.bad, starting empty");
      } catch (e) {
        log(`state file is corrupt and could not be moved aside: ${e?.code ?? "error"}`);
      }
    } else {
      log("state file is corrupt; ignoring it (dry run leaves it in place)");
    }
    return null;
  }
}

// Linux abstract unix socket: the kernel frees the name when the process dies, so a crash never
// leaves a stale lock. Keyed by user and state file, so runners with different state do not collide.
export function lockName(stateFile, uid = process.getuid?.() ?? 0) {
  const hash = createHash("sha256").update(path.resolve(stateFile)).digest("hex").slice(0, 16);
  return `\0herdr-glass-quota-resume-${uid}-${hash}`;
}

// Resolves to the listening server, or to null when another runner holds the name.
export function acquireLock(name) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", (e) => (e?.code === "EADDRINUSE" ? resolve(null) : reject(e)));
    server.listen(name, () => {
      server.unref();
      resolve(server);
    });
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function createHeadless({
  run,
  fsApi = fs,
  now = () => Date.now(),
  log: logRaw = (m) => process.stdout.write(`${m}\n`),
  stateFile = stateFilePath(),
  dryRun = false,
  sleep = (ms) => delay(ms),
} = {}) {
  const log = (m) => logRaw(sanitizeLogLine(m));
  let lsDown = false;
  const lastKnown = new Map();
  const memory = new Map();
  let current = [];
  const loggedHistory = new Set();
  let loggedQueue = new Set();
  let initialized = false;

  const persisted = loadStateFile(stateFile, { fsApi, log, moveAside: !dryRun });
  memory.set(STATE_KEY, { ...(persisted ?? {}), version: 1, enabled: true });

  const hc = async (args) => {
    if (dryRun && (args[0] === "send" || args[0] === "keys")) {
      const target = args[1] === "--if" ? args[3] : args[1];
      log(`dry-run: would run hc ${args[0]} ${target ?? ""}`.trim());
      return { code: 0, stdout: "", stderr: "" };
    }
    return run("hc", args, {});
  };

  const env = {
    now,
    terminals: () => current,
    panes: () => [],
    spaces: () => [],
    shared: (key) => memory.get(key),
    setShared: (key, value) => {
      memory.set(key, value);
      if (key !== STATE_KEY || dryRun) return;
      try {
        writeStateAtomic(stateFile, value, fsApi);
      } catch (e) {
        log(`cannot write state file: ${e?.code ?? "error"}`);
      }
    },
    hc,
    exec: (cmd, args, opts = {}) => run(cmd, args, { timeout: opts.timeout }),
    // Outcomes are logged once from the history after each tick.
    notify: () => {},
    sleep,
    log: (m) => log(`engine: ${m}`),
  };
  const engine = createEngine(env);

  async function collectTerminals() {
    const ls = await hc(["ls", "--json"]);
    if (ls.code !== 0) return null;
    const rows = parseJson(ls.stdout)?.terminals;
    if (!Array.isArray(rows)) return null;

    const wanted = rows.filter(
      (r) =>
        r &&
        typeof r.address === "string" &&
        r.address &&
        !r.address.includes("/") &&
        !isShellName(r.agent),
    );
    const seen = new Set(wanted.map((r) => r.address));
    for (const addr of [...lastKnown.keys()]) {
      if (!seen.has(addr)) lastKnown.delete(addr);
    }

    const out = [];
    for (let i = 0; i < wanted.length; i += GET_CONCURRENCY) {
      const batch = wanted.slice(i, i + GET_CONCURRENCY);
      const results = await Promise.all(
        batch.map(async (row) => {
          const res = await hc(["get", row.address, "--json"]);
          const got = res.code === 0 ? parseJson(res.stdout) : null;
          if (got && typeof got === "object" && !Array.isArray(got)) {
            lastKnown.set(row.address, got);
            return got;
          }
          return lastKnown.get(row.address) ?? null;
        }),
      );
      for (const t of results) {
        if (!t || typeof t.address !== "string") continue;
        out.push({ ...t, program: { agent: identifyForegroundAgent(t.foreground), shell: false } });
      }
    }
    return out;
  }

  function logChanges() {
    const state = engine.getState();
    const queueKeys = new Set();
    for (const e of state.queue) {
      const key = `${e.address}:${e.errorFingerprint}`;
      queueKeys.add(key);
      // A dry run prints the queue itself.
      if (dryRun || loggedQueue.has(key)) continue;
      log(`queued ${e.address} ${e.agent} resets ${toLocalIso(e.resetsAtMs)} (${e.reason})`);
    }
    loggedQueue = queueKeys;
    for (const h of [...state.history].reverse()) {
      if (loggedHistory.has(h.id)) continue;
      loggedHistory.add(h.id);
      const verb = h.outcome === "resumed" ? "resumed" : h.outcome === "failed" ? "failed" : "skipped";
      log(`${verb} ${h.address} ${h.agent} (${h.outcome}: ${h.detail})`);
    }
  }

  async function tick() {
    const terminals = await collectTerminals();
    if (terminals === null) {
      if (!lsDown) log("hc ls failed; nothing is checked until it works again");
      lsDown = true;
      return false;
    }
    if (lsDown) log("hc ls works again");
    lsDown = false;
    current = terminals;
    if (!initialized) {
      initialized = true;
      // History from earlier runs is not news.
      for (const h of engine.getState().history) loggedHistory.add(h.id);
    }
    await engine.tick({ sleep });
    logChanges();
    return true;
  }

  function printQueue(write = (line) => process.stdout.write(`${line}\n`)) {
    const queue = engine.getState().queue;
    if (queue.length === 0) {
      write("queue: empty");
      return;
    }
    for (const e of queue) {
      write(sanitizeLogLine(`queue: ${e.address} ${e.agent} resets ${toLocalIso(e.resetsAtMs)} (${e.reason})`));
    }
  }

  function flush() {
    if (dryRun) return;
    const value = memory.get(STATE_KEY);
    if (!value) return;
    try {
      writeStateAtomic(stateFile, value, fsApi);
    } catch (e) {
      log(`cannot write state file: ${e?.code ?? "error"}`);
    }
  }

  return { engine, tick, collect: collectTerminals, printQueue, flush, close: () => engine.close(), memory };
}

export function parseArgs(argv) {
  const opts = { dryRun: false, once: false };
  for (const arg of argv) {
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--once") opts.once = true;
    else return null;
  }
  if (opts.dryRun && opts.once) return null;
  return opts;
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (!opts) {
    process.stderr.write(USAGE);
    return 2;
  }

  const log = (m) => process.stdout.write(`${sanitizeLogLine(m)}\n`);

  // A second runner would send the same prompt twice. A dry run sends nothing and takes no lock.
  if (!opts.dryRun) {
    try {
      heldLock = await acquireLock(lockName(stateFilePath()));
    } catch (e) {
      process.stderr.write(`cannot take the single-instance lock: ${sanitizeLogLine(e?.code ?? e?.message ?? "error")}\n`);
      return 1;
    }
    if (!heldLock) {
      process.stderr.write("another quota-resume is already running for this state file; exiting\n");
      return 1;
    }
  }

  const env = hcEnv();
  const headless = createHeadless({
    run: (cmd, args, o) => runCommand(cmd, args, { timeout: o?.timeout ?? EXEC_KILL_MS, env }),
    log,
    dryRun: opts.dryRun,
  });

  if (opts.dryRun || opts.once) {
    const ok = await headless.tick();
    if (opts.dryRun) headless.printQueue();
    headless.close();
    return ok ? 0 : 1;
  }

  let stopping = false;
  const wake = new AbortController();
  let inFlight = Promise.resolve();

  const loop = async () => {
    while (!stopping) {
      inFlight = headless.tick().catch((e) => log(`tick failed: ${e?.message ?? e}`));
      await inFlight;
      if (stopping) break;
      await delay(DEFAULT_TICK_MS, undefined, { signal: wake.signal }).catch(() => {});
    }
  };

  const stop = async () => {
    if (stopping) return;
    stopping = true;
    headless.close();
    wake.abort();
    await Promise.race([inFlight, delay(SHUTDOWN_WAIT_MS, undefined, { ref: false })]);
    headless.flush();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  log("quota-resume headless started");
  await loop();
  return 0;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().then((code) => {
    if (code !== 0) process.exit(code);
  });
}
