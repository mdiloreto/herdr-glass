const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const repoRoot = path.join(__dirname, "..");
const binPath = path.join(repoRoot, "bin", "herdr-browser");
const scriptPath = path.join(repoRoot, "scripts", "herdr-browser.mjs");

async function loadMod() {
  return await import(pathToFileURL(scriptPath).href);
}

function makeTmpDir(prefix = "herdr-browser-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockHost(overrides = {}) {
  const calls = {
    hcLs: [],
    hcGet: [],
    hcRun: [],
    hcKeepOff: [],
    hcKill: [],
    hcRm: [],
    tbLs: 0,
    tbTabNew: [],
    kills: [],
    spawns: [],
  };
  const terminals = overrides.terminals ?? {};
  const host = {
    env: { HC_TERMINAL_ID: "t1", ...(overrides.env ?? {}) },
    platform: overrides.platform ?? "linux",
    selfBin: overrides.selfBin ?? "/opt/herdr-glass/bin/herdr-browser",
    cwd: () => overrides.cwd ?? "/work/project",
    getuid: () => overrides.uid ?? 1000,
    randomHex: () => overrides.hex ?? "a1b2c3d4",
    sleep: async () => {},
    now: overrides.now ?? (() => Date.now()),

    async hcLs(labels = []) {
      calls.hcLs.push(labels);
      if (typeof overrides.hcLs === "function") return await overrides.hcLs(labels);
      return overrides.lsData ?? { hidden_finished: 0, terminals: [] };
    },
    async hcGet(addr) {
      calls.hcGet.push(addr);
      if (typeof overrides.hcGet === "function") return await overrides.hcGet(addr);
      if (addr in terminals) return terminals[addr];
      const err = new Error(`no terminal "${addr}"`);
      err.exitCode = 1;
      err.hcErrorKind = "not_found";
      throw err;
    },
    async hcRun(args) {
      calls.hcRun.push(args);
      if (typeof overrides.hcRun === "function") return await overrides.hcRun(args);
      return overrides.runResult ?? { address: "t99" };
    },
    async hcKeepOff(addr) {
      calls.hcKeepOff.push(addr);
      if (typeof overrides.hcKeepOff === "function") return await overrides.hcKeepOff(addr);
    },
    async hcKill(addr) {
      calls.hcKill.push(addr);
      if (typeof overrides.hcKill === "function") return await overrides.hcKill(addr);
    },
    async hcRm(addr) {
      calls.hcRm.push(addr);
      if (typeof overrides.hcRm === "function") return await overrides.hcRm(addr);
    },
    resolveBrowserBin() {
      if (typeof overrides.resolveBrowserBin === "function") return overrides.resolveBrowserBin();
      return "/usr/local/bin/terminal-browser";
    },
    async tbLs() {
      calls.tbLs++;
      if (typeof overrides.tbLs === "function") return await overrides.tbLs();
      return overrides.tbLsData ?? { browsers: [] };
    },
    async tbTabNew(key, url) {
      calls.tbTabNew.push({ key, url });
      if (typeof overrides.tbTabNew === "function") return await overrides.tbTabNew(key, url);
      return true;
    },
    readlink(p) {
      if (typeof overrides.readlink === "function") return overrides.readlink(p);
      throw new Error("ENOENT");
    },
    lstat(p) {
      if (typeof overrides.lstat === "function") return overrides.lstat(p);
      return { uid: 1000, isSocket: () => true };
    },
    readFile(p) {
      if (typeof overrides.readFile === "function") return overrides.readFile(p);
      throw new Error("ENOENT");
    },
    readProcStat(pid) {
      if (typeof overrides.readProcStat === "function") return overrides.readProcStat(pid);
      return null;
    },
    statTtyRdev(ttyPath) {
      if (typeof overrides.statTtyRdev === "function") return overrides.statTtyRdev(ttyPath);
      return null;
    },
    async psTty(pid) {
      if (typeof overrides.psTty === "function") return await overrides.psTty(pid);
      return null;
    },
    kill(pid, signal) {
      calls.kills.push({ pid, signal });
      if (typeof overrides.kill === "function") overrides.kill(pid, signal);
    },
    async probeLiveSocket(p) {
      if (typeof overrides.probeLiveSocket === "function") return await overrides.probeLiveSocket(p);
      return false;
    },
    spawnChild(bin, argv, opts) {
      calls.spawns.push({ bin, argv, opts });
      if (typeof overrides.spawnChild === "function") return overrides.spawnChild(bin, argv, opts);
      const child = new EventEmitter();
      child.kill = () => {};
      setImmediate(() => child.emit("exit", 0, null));
      return child;
    },
  };
  return { host, calls };
}

function makeFakeTtyStreams({ onStdoutWrite = null } = {}) {
  const stdin = new EventEmitter();
  stdin.isTTY = true;
  stdin.rawModeCalls = [];
  stdin.paused = false;
  stdin.resumed = false;
  stdin.setRawMode = (v) => { stdin.rawModeCalls.push(v); };
  stdin.pause = () => { stdin.paused = true; };
  stdin.resume = () => { stdin.resumed = true; };

  const events = [];
  const stdoutChunks = [];
  const stdout = {
    isTTY: true,
    write(s) {
      const text = String(s);
      stdoutChunks.push(text);
      events.push({ stream: "stdout", text });
      if (typeof onStdoutWrite === "function") onStdoutWrite(text);
      return true;
    },
    text() { return stdoutChunks.join(""); },
    chunks: stdoutChunks,
  };
  const stderrChunks = [];
  const stderr = {
    write(s) {
      const text = String(s);
      stderrChunks.push(text);
      events.push({ stream: "stderr", text });
      return true;
    },
    text() { return stderrChunks.join(""); },
  };
  return { stdin, stdout, stderr, events };
}

function sendUnixJsonLine(sockPath, payload) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(sockPath);
    let data = "";
    sock.setEncoding("utf8");
    sock.on("connect", () => {
      sock.write(`${JSON.stringify(payload)}\n`);
    });
    sock.on("data", (chunk) => {
      data += chunk;
    });
    sock.on("end", () => {
      try {
        resolve(JSON.parse(data.trim()));
      } catch (e) {
        reject(new Error(`invalid JSON reply "${data}": ${e.message}`));
      }
    });
    sock.on("error", reject);
  });
}

// ============================================================================
// 1. Wrapper, permissions & CLI help
// ============================================================================

test("bin/herdr-browser and scripts/herdr-browser.mjs are executable and --help lists all subcommands", () => {
  const binMode = fs.statSync(binPath).mode & 0o777;
  const scriptMode = fs.statSync(scriptPath).mode & 0o777;
  assert.equal(binMode & 0o111, 0o111, "bin/herdr-browser must be executable");
  assert.equal(scriptMode & 0o111, 0o111, "scripts/herdr-browser.mjs must be executable");

  const helpRes = spawnSync(binPath, ["--help"], { encoding: "utf8" });
  assert.equal(helpRes.status, 0);
  for (const sub of ["open", "probe-exec", "status", "close", "refresh", "socket"]) {
    assert.ok(helpRes.stdout.includes(`herdr-browser ${sub}`), `help mentions ${sub}`);
  }

  const badRes = spawnSync(binPath, ["nonexistent-cmd"], { encoding: "utf8" });
  assert.equal(badRes.status, 1);
});

// ============================================================================
// 2. Validators & helpers
// ============================================================================

test("validators reject unsafe terminal IDs, TTY paths, URLs, slices, and split targets", async () => {
  const m = await loadMod();

  // Terminal IDs (local only)
  for (const ok of ["t1", "tb-1a2b3c4d", "term_1:2.3", "A".repeat(128)]) {
    assert.equal(m.validateTerminalId(ok), ok);
  }
  for (const bad of ["", "-flag", "--help", "remote/t7", "a/b", "t 1", "t\n1", "A".repeat(129)]) {
    assert.throws(() => m.validateTerminalId(bad), (e) => e.exitCode === 1, `should reject terminal "${bad}"`);
  }

  // TTY paths
  for (const ok of ["/dev/pts/0", "/dev/pts/42", "/dev/tty1", "/dev/ttyS0", "/dev/ttys001"]) {
    assert.equal(m.isValidTtyPath(ok), true, `accept ${ok}`);
  }
  for (const bad of ["/dev/null", "/dev/pts/1/../null", "/dev/tty..", "/dev/tty1/foo", "pts/4", "pipe:[123]", "/tmp/pts/0", ""]) {
    assert.equal(m.isValidTtyPath(bad), false, `reject ${bad}`);
  }

  // Strict URLs
  for (const ok of ["http://localhost:5173/app?a=1#h", "https://example.com"]) {
    assert.equal(m.validateStrictUrl(ok), ok);
  }
  for (const bad of [
    "", "example.com", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi",
    "ftp://example.com", "https://example.com/a b", "https://example.com/\nfoo", "http://",
  ]) {
    assert.throws(() => m.validateStrictUrl(bad), (e) => e.exitCode === 1, `reject URL "${bad}"`);
  }

  // Split targets (normalizable)
  assert.equal(m.normalizeSplitTarget("https://example.com/a"), "https://example.com/a");
  assert.equal(m.normalizeSplitTarget("localhost:3000/app"), "http://localhost:3000/app");
  assert.equal(m.normalizeSplitTarget("127.0.0.1:8080"), "http://127.0.0.1:8080");
  assert.equal(m.normalizeSplitTarget("[::1]:3000"), "http://[::1]:3000");
  assert.equal(m.normalizeSplitTarget("example.com"), "https://example.com");
  assert.equal(m.normalizeSplitTarget("example.com:8443/path"), "https://example.com:8443/path");
  for (const bad of [
    "file:///etc/passwd", "javascript:alert(1)", "data:text/html,<h1>x</h1>",
    "ftp://example.com", "https://example.com/a b", "example.com\x07", "-flag", "notahost",
    "127.999.0.1:80", "user@example.com",
  ]) {
    assert.throws(() => m.normalizeSplitTarget(bad), (e) => e.exitCode === 1, `reject split target "${bad}"`);
  }

  // Slices
  assert.equal(m.validateSlice("terminal-browser.slice"), "terminal-browser.slice");
  for (const bad of ["-bad.slice", "foo.service", "a/../b.slice", ""]) {
    assert.throws(() => m.validateSlice(bad), (e) => e.exitCode === 1);
  }

  // hc error parsing & local terminal filter & env stripping
  assert.deepEqual(
    m.parseHcErrorPayload('{"error":{"kind":"not_found","message":"no terminal"}}', ""),
    { kind: "not_found", message: "no terminal" },
  );
  assert.equal(m.parseHcErrorPayload("", "connection refused"), null);

  const locals = m.filterLocalTerminals({
    hidden_finished: 1,
    terminals: [{ address: "t1" }, { address: "mac/t2" }, { address: "t3" }],
  });
  assert.deepEqual(locals.map((t) => t.address), ["t1", "t3"]);

  const stripped = m.stripBrowserControlEnv({
    PATH: "/usr/bin",
    TERM_PROGRAM: "ghostty",
    TERMINAL_BROWSER_TERMINAL_SOCKET: "/tmp/dead.sock",
  });
  assert.equal(stripped.PATH, "/usr/bin");
  assert.equal("TERM_PROGRAM" in stripped, false);
  assert.equal("TERMINAL_BROWSER_TERMINAL_SOCKET" in stripped, false);
});

test("resolveTerminalTty rejects /dev/null and .. on /proc/<pid>/fd/0 and falls back to term.pid then ps", async () => {
  const m = await loadMod();
  // Foreground points to /dev/null, term.pid points to valid /dev/pts/8
  const { host: h1 } = makeMockHost({
    readlink(p) {
      if (p === "/proc/200/fd/0") return "/dev/null";
      if (p === "/proc/100/fd/0") return "/dev/pts/8";
      throw new Error("ENOENT");
    },
  });
  assert.equal(await m.resolveTerminalTty({ pid: 100, foreground: { pid: 200 } }, h1), "/dev/pts/8");

  // Traversal path rejected, falls back to ps -o tty=
  const { host: h2 } = makeMockHost({
    readlink() { return "/dev/pts/1/../null"; },
    async psTty(pid) { return pid === 200 ? "?" : "pts/14"; },
  });
  assert.equal(await m.resolveTerminalTty({ pid: 100, foreground: { pid: 200 } }, h2), "/dev/pts/14");
});

// ============================================================================
// 3. Subcommand: open
// ============================================================================

test("open inherits herdr.space/tab, passes --outlive-parent/--cwd/--slice and live socket conditionally", async () => {
  const m = await loadMod();
  const parsed = m.parseOpenArgs([
    "https://example.com/page",
    "--slice", "terminal-browser.slice",
    "--frames", "auto",
    "--attach-wait-ms", "6000",
    "--grace-ms", "500",
  ]);
  const { host, calls } = makeMockHost({
    env: { HC_TERMINAL_ID: "t1", TERMINAL_BROWSER_TERMINAL_SOCKET: "/run/user/1000/tb.sock" },
    terminals: {
      t1: { address: "t1", state: "live", labels: { "herdr.space": "s1", "herdr.tab": "tab1" } },
    },
    probeLiveSocket: async () => true,
    runResult: { address: "t9f" },
  });

  const out = await m.runOpen(parsed, host);
  assert.deepEqual(out, { terminal: "t9f", status: "starting" });
  assert.equal(calls.hcRun.length, 1);
  const runArgs = calls.hcRun[0];
  assert.ok(runArgs.includes("--outlive-parent"));
  assert.ok(runArgs.includes("--bg"));
  assert.ok(runArgs.includes("--no-notify"));
  assert.ok(runArgs.includes("--cwd"));
  assert.equal(runArgs[runArgs.indexOf("--cwd") + 1], "/work/project");
  assert.ok(runArgs.includes("herdr.space=s1"));
  assert.ok(runArgs.includes("herdr.tab=tab1"));
  assert.ok(runArgs.includes("tb.managed=1"));
  assert.ok(runArgs.includes("tb.owner=t1"));
  assert.ok(runArgs.includes("systemd-run"));
  assert.ok(runArgs.includes("--slice=terminal-browser.slice"));
  assert.ok(runArgs.includes("--terminal-socket"));
  assert.ok(runArgs.includes("/run/user/1000/tb.sock"));
  assert.ok(runArgs.includes("--frames"));
  assert.equal(runArgs[runArgs.indexOf("--frames") + 1], "auto");
  assert.equal(runArgs.at(-1), "https://example.com/page");
  assert.ok(!runArgs.includes("--no-merge"));

  // Dead socket must NOT be forwarded
  const { host: hostDead, calls: callsDead } = makeMockHost({
    env: { HC_TERMINAL_ID: "t1", TERMINAL_BROWSER_TERMINAL_SOCKET: "/run/user/1000/dead.sock" },
    terminals: { t1: { address: "t1", state: "live", labels: {} } },
    probeLiveSocket: async () => false,
    runResult: { address: "t100" },
  });
  await m.runOpen(m.parseOpenArgs(["https://example.com"]), hostDead);
  assert.ok(!callsDead.hcRun[0].includes("--terminal-socket"));
});

test("open cleans up created terminal (keep --off -> kill -> wait -> rm) on post-spawn error", async () => {
  const m = await loadMod();
  let getCount = 0;
  const { host, calls } = makeMockHost({
    env: { HC_TERMINAL_ID: "t1" },
    hcGet: async (addr) => {
      if (addr === "t1") return { address: "t1", state: "live", labels: {} };
      getCount++;
      return { address: "t99", state: getCount < 2 ? "live" : "finished" };
    },
    runResult: { address: "t99" },
  });

  await assert.rejects(
    () => m.runOpen(m.parseOpenArgs(["https://example.com"]), host, {
      afterSpawn: async () => { throw new Error("boom after spawn"); },
    }),
    /boom after spawn/,
  );
  assert.deepEqual(calls.hcKeepOff, ["t99"]);
  assert.deepEqual(calls.hcKill, ["t99"]);
  assert.deepEqual(calls.hcRm, ["t99"]);

  // Malformed address returned by hc run must fail validation BEFORE cleanup (never passed to hc keep/kill/rm)
  const { host: hBadAddr, calls: cBadAddr } = makeMockHost({
    env: { HC_TERMINAL_ID: "t1" },
    terminals: { t1: { address: "t1", state: "live", labels: {} } },
    runResult: { address: "remote/t99" },
  });
  await assert.rejects(
    () => m.runOpen(m.parseOpenArgs(["https://example.com"]), hBadAddr),
    (e) => e.exitCode === 1,
  );
  assert.equal(cBadAddr.hcKeepOff.length, 0);
  assert.equal(cBadAddr.hcKill.length, 0);
  assert.equal(cBadAddr.hcRm.length, 0);
});

test("open --reuse skips when caller lacks space/tab, and reuses unique local managed browser when present", async () => {
  const m = await loadMod();
  // Case 1: no herdr.space and no herdr.tab -> skips reuse
  const { host: hNoLabel, calls: cNoLabel } = makeMockHost({
    env: { HC_TERMINAL_ID: "t1" },
    terminals: { t1: { address: "t1", state: "live", labels: {} } },
    runResult: { address: "t50" },
  });
  const r1 = await m.runOpen(m.parseOpenArgs(["https://example.com", "--reuse"]), hNoLabel);
  assert.deepEqual(r1, { terminal: "t50", status: "starting" });
  assert.equal(cNoLabel.hcLs.length, 0);
  assert.equal(cNoLabel.tbLs, 0);

  // Case 2: has herdr.tab, excludes remote address, reuses unique match
  const { host: hReuse, calls: cReuse } = makeMockHost({
    env: { HC_TERMINAL_ID: "t1" },
    terminals: {
      t1: { address: "t1", state: "live", labels: { "herdr.space": "s1", "herdr.tab": "tab1" } },
      t42: { address: "t42", state: "live", pid: 420, labels: { "herdr.tab": "tab1", "tb.managed": "1" } },
    },
    lsData: {
      hidden_finished: 0,
      terminals: [{ address: "remote/t9", state: "live" }, { address: "t42", state: "live" }],
    },
    readlink: (p) => (p === "/proc/420/fd/0" ? "/dev/pts/7" : (() => { throw new Error("ENOENT"); })()),
    tbLsData: { browsers: [{ key: "b1", tty: "/dev/pts/7", tabs: [] }] },
  });
  const r2 = await m.runOpen(m.parseOpenArgs(["https://example.com/reuse", "--reuse"]), hReuse);
  assert.deepEqual(r2, { terminal: "t42", browser: "b1", status: "reused" });
  assert.deepEqual(cReuse.hcLs[0], ["herdr.tab=tab1", "tb.managed=1"]);
  assert.deepEqual(cReuse.tbTabNew, [{ key: "b1", url: "https://example.com/reuse" }]);
  assert.equal(cReuse.hcRun.length, 0);
});

// ============================================================================
// 4. Subcommand: probe-exec (unit tests)
// ============================================================================

test("probe-exec child env, single-token argv, and strict APC buffer parser", async () => {
  const m = await loadMod();

  const parsedWithSock = m.parseProbeExecArgs([
    "--frames", "auto",
    "--terminal-socket", "/tmp/fake.sock",
    "--split-dir", "right",
    "--parent-tty", "/dev/pts/4",
    "--allow-clipboard-read",
    "--transparent",
    "--",
    "https://example.com",
  ], { lstat: () => ({ isSocket: () => true }) });

  const envWithSock = m.buildProbeChildEnv(
    { PATH: "/usr/bin", TERM_PROGRAM: "ghostty", TERMINAL_BROWSER_FRAMES: "inline" },
    parsedWithSock,
  );
  assert.equal(envWithSock.PIXEL_SKIP_GRAPHICS_CHECK, "1");
  assert.equal("TERMINAL_BROWSER_FRAMES" in envWithSock, false);
  assert.equal(envWithSock.TERMINAL_BROWSER_TERMINAL_SOCKET, "/tmp/fake.sock");
  assert.equal(envWithSock.TERM_PROGRAM, "ghostty");

  const argv = m.buildProbeChildArgv(parsedWithSock);
  assert.deepEqual(argv, [
    "open",
    "--split-dir=right",
    "--parent-tty=/dev/pts/4",
    "--allow-clipboard-read",
    "--transparent",
    "https://example.com",
  ]);
  assert.ok(!argv.includes("--no-merge"));

  // Without --terminal-socket: BOTH TERMINAL_BROWSER_TERMINAL_SOCKET and TERM_PROGRAM deleted
  const parsedNoSock = m.parseProbeExecArgs(["--frames", "inline"]);
  const envNoSock = m.buildProbeChildEnv(
    { PATH: "/usr/bin", TERM_PROGRAM: "ghostty", TERMINAL_BROWSER_TERMINAL_SOCKET: "/tmp/stale.sock" },
    parsedNoSock,
  );
  assert.equal(envNoSock.PIXEL_SKIP_GRAPHICS_CHECK, "1");
  assert.equal(envNoSock.TERMINAL_BROWSER_FRAMES, "inline");
  assert.equal("TERMINAL_BROWSER_TERMINAL_SOCKET" in envNoSock, false);
  assert.equal("TERM_PROGRAM" in envNoSock, false);
  assert.deepEqual(m.buildProbeChildArgv(parsedNoSock), ["open"]);

  // Reject non-socket path
  assert.throws(
    () => m.parseProbeExecArgs(["--terminal-socket", "/tmp/file.txt"], { lstat: () => ({ isSocket: () => false }) }),
    (e) => e.exitCode === 1,
  );

  // Strict APC parser tests
  // Exact token match: i=42070 must NOT match 4207
  assert.equal(m.parseKittyProbeBuffer("\x1b_Gi=42070;OK\x1b\\", 4207).approved, false);
  // Multi-key header with exact i=4207 token matches
  assert.equal(m.parseKittyProbeBuffer("\x1b_Ga=q,i=4207;OK\x1b\\", 4207).approved, true);
  // First ';' split with extra ';' in payload -> non-OK -> rejected
  const neg = m.parseKittyProbeBuffer("\x1b_Gi=4207;EINVAL:bad;extra\x1b\\", 4207);
  assert.equal(neg.rejected, true);
  assert.equal(neg.rejectedPayload, "EINVAL:bad;extra");
  // Incomplete APC (no ST) does NOT reject
  const partial = m.parseKittyProbeBuffer("\x1b_Gi=4207;EINVAL", 4207);
  assert.equal(partial.rejected, false);
  assert.equal(partial.approved, false);
  assert.equal(partial.remaining, "\x1b_Gi=4207;EINVAL");
  // Obsolete ID ignored
  const stale = m.parseKittyProbeBuffer("\x1b_Gi=4207;OK\x1b\\\x1b_Gi=4207;EINVAL\x1b\\", 4208);
  assert.equal(stale.approved, false);
  assert.equal(stale.rejected, false);
  // Buffer cap 16 KiB
  const huge = m.parseKittyProbeBuffer("x".repeat(20 * 1024), 4207);
  assert.equal(huge.remaining.length, 16 * 1024);
});

test("runKittyPreflight handles byte-by-byte chunking, incremental retry IDs, non-TTY, clear-before-stderr ordering, and signal cleanup", async () => {
  const m = await loadMod();

  // Non-TTY fails closed exit 4
  const nonTty = makeFakeTtyStreams();
  nonTty.stdin.isTTY = false;
  const rNonTty = await m.runKittyPreflight({ stdin: nonTty.stdin, stdout: nonTty.stdout, stderr: nonTty.stderr });
  assert.equal(rNonTty.ok, false);
  assert.equal(rNonTty.exitCode, 4);

  // Byte-by-byte chunking after DA1 + retry to 4208 (stale 4207 ignored) — driven deterministically by stdout writes
  let sentAttempt0 = false;
  let sentAttempt1 = false;
  const tty = makeFakeTtyStreams({
    onStdoutWrite(text) {
      if (!sentAttempt0 && text.includes("i=4207,")) {
        sentAttempt0 = true;
        // Attempt 0: send DA1 only -> triggers grace retry to attempt 1 (4208)
        setImmediate(() => tty.stdin.emit("data", Buffer.from("\x1b[?62;22c", "latin1")));
      } else if (!sentAttempt1 && text.includes("i=4208,")) {
        sentAttempt1 = true;
        // Attempt 1: send stale i=4207;OK (must be ignored) then byte-by-byte i=4208;OK + DA1
        setImmediate(() => {
          tty.stdin.emit("data", Buffer.from("\x1b_Gi=4207;OK\x1b\\", "latin1"));
          const seq = "\x1b_Gi=4208;OK\x1b\\\x1b[?62;22c";
          for (const ch of seq) {
            tty.stdin.emit("data", Buffer.from(ch, "latin1"));
          }
        });
      }
    },
  });
  const sigTarget = new EventEmitter();
  const res = await m.runKittyPreflight({
    stdin: tty.stdin,
    stdout: tty.stdout,
    stderr: tty.stderr,
    signalTarget: sigTarget,
    attachWaitMs: 5000,
    graceMs: 50,
    postOkDrainMs: 10,
  });
  assert.equal(res.ok, true);
  assert.equal(res.probeId, 4208);
  assert.ok(tty.stdout.text().startsWith("\x1b7"));
  assert.ok(tty.stdout.text().includes("i=4207,"));
  assert.ok(tty.stdout.text().includes("i=4208,"));
  assert.deepEqual(tty.stdin.rawModeCalls, [true, false]);
  // Probe-phase signal handlers must be removed after preflight finishes
  assert.equal(sigTarget.listenerCount("SIGINT"), 0);
  assert.equal(sigTarget.listenerCount("SIGTERM"), 0);
  assert.equal(sigTarget.listenerCount("SIGHUP"), 0);

  // Explicit negative APC: \x1b8\x1b[J on stdout MUST be emitted strictly BEFORE stderr diagnostic
  const negTty = makeFakeTtyStreams({
    onStdoutWrite(text) {
      if (text.includes("i=4207,")) {
        setImmediate(() => negTty.stdin.emit("data", Buffer.from("\x1b_Gi=4207;EINVAL:nope\x1b\\", "latin1")));
      }
    },
  });
  const negRes = await m.runKittyPreflight({
    stdin: negTty.stdin,
    stdout: negTty.stdout,
    stderr: negTty.stderr,
    attachWaitMs: 2000,
    graceMs: 100,
  });
  assert.equal(negRes.ok, false);
  assert.equal(negRes.exitCode, 4);
  const negClearIdx = negTty.events.findIndex((e) => e.stream === "stdout" && e.text.includes("\x1b8\x1b[J"));
  const negErrIdx = negTty.events.findIndex((e) => e.stream === "stderr" && e.text.includes("unsupported"));
  assert.ok(negClearIdx !== -1 && negErrIdx !== -1 && negClearIdx < negErrIdx, "clear sequence must precede stderr diagnostic on negative APC");

  // Timeout: \x1b8\x1b[J on stdout MUST be emitted strictly BEFORE stderr diagnostic
  const toTty = makeFakeTtyStreams();
  const toRes = await m.runKittyPreflight({
    stdin: toTty.stdin,
    stdout: toTty.stdout,
    stderr: toTty.stderr,
    attachWaitMs: 60,
    graceMs: 50,
  });
  assert.equal(toRes.ok, false);
  assert.equal(toRes.exitCode, 4);
  const toClearIdx = toTty.events.findIndex((e) => e.stream === "stdout" && e.text.includes("\x1b8\x1b[J"));
  const toErrIdx = toTty.events.findIndex((e) => e.stream === "stderr" && e.text.includes("timed out"));
  assert.ok(toClearIdx !== -1 && toErrIdx !== -1 && toClearIdx < toErrIdx, "clear sequence must precede stderr diagnostic on timeout");
});

test("runProbeExec removes probe listeners before spawn, never forwards SIGWINCH, deduplicates SIGTERM and SIGKILLs on timeout", async () => {
  const m = await loadMod();
  const tty = makeFakeTtyStreams({
    onStdoutWrite(text) {
      if (text.includes("i=4207,")) {
        setImmediate(() => tty.stdin.emit("data", Buffer.from("\x1b_Gi=4207;OK\x1b\\\x1b[?62;22c", "latin1")));
      }
    },
  });
  const sigTarget = new EventEmitter();
  const childKills = [];
  let probeListenersAtSpawn = -1;

  const { host } = makeMockHost({
    spawnChild() {
      probeListenersAtSpawn = sigTarget.listenerCount("SIGINT") + sigTarget.listenerCount("SIGTERM");
      const child = new EventEmitter();
      child.kill = (sig) => {
        childKills.push(sig);
        if (sig === "SIGKILL") {
          setImmediate(() => child.emit("exit", null, "SIGKILL"));
        }
      };
      // Trigger SIGWINCH (must NOT be forwarded) and duplicate SIGTERM (only 1 forwarded, then SIGKILL)
      setImmediate(() => {
        sigTarget.emit("SIGWINCH");
        sigTarget.emit("SIGTERM");
        sigTarget.emit("SIGTERM");
      });
      return child;
    },
  });

  const code = await m.runProbeExec(
    m.parseProbeExecArgs(["https://example.com"]),
    host,
    {
      stdin: tty.stdin,
      stdout: tty.stdout,
      stderr: tty.stderr,
      signalTarget: sigTarget,
      sigkillTimeoutMs: 60,
    },
  );
  assert.equal(probeListenersAtSpawn, 0, "probe signal listeners must be removed before spawning child");
  assert.deepEqual(childKills, ["SIGTERM", "SIGKILL"]);
  assert.equal(code, 143);
  assert.equal(sigTarget.listenerCount("SIGTERM"), 0);
});

// ============================================================================
// 5. Subcommand: status
// ============================================================================

test("status is read-only by default, enforces ownership on --cleanup even with --any, and classifies starting/ready/exited", async () => {
  const m = await loadMod();

  // Exited owned terminal without --cleanup: read-only, exit 1, cleaned: false
  const { host: h1, calls: c1 } = makeMockHost({
    env: { HC_TERMINAL_ID: "t1" },
    terminals: {
      t9: { address: "t9", state: "finished", exit_code: 4, parent: "t1", labels: { "tb.managed": "1", "tb.owner": "t1" } },
    },
  });
  const r1 = await m.runStatus(m.parseStatusArgs(["t9"]), h1);
  assert.equal(r1.exitCode, 1);
  assert.equal(r1.body.status, "exited");
  assert.equal(r1.body.exitCode, 4);
  assert.equal(r1.body.cleaned, false);
  assert.equal(c1.hcRm.length, 0);

  // Exited owned terminal WITH --cleanup: calls hcRm, cleaned: true
  const r2 = await m.runStatus(m.parseStatusArgs(["t9", "--cleanup"]), h1);
  assert.equal(r2.exitCode, 1);
  assert.equal(r2.body.cleaned, true);
  assert.deepEqual(c1.hcRm, ["t9"]);

  // Foreign terminal with --any --cleanup MUST fail with exit 2 and NOT mutate
  const { host: hForeign, calls: cForeign } = makeMockHost({
    env: { HC_TERMINAL_ID: "t1" },
    terminals: {
      t8: { address: "t8", state: "finished", parent: "t2", labels: { "tb.managed": "1", "tb.owner": "t2" } },
    },
  });
  await assert.rejects(
    () => m.runStatus(m.parseStatusArgs(["t8", "--any", "--cleanup"]), hForeign),
    (e) => e.exitCode === 2,
  );
  assert.equal(cForeign.hcRm.length, 0);

  // Foreign terminal with --any (read-only) succeeds
  const rForeignRead = await m.runStatus(m.parseStatusArgs(["t8", "--any"]), hForeign);
  assert.equal(rForeignRead.exitCode, 1);
  assert.equal(rForeignRead.body.cleaned, false);

  // Live terminal: starting vs ready
  const { host: hLive } = makeMockHost({
    env: { HC_TERMINAL_ID: "t1" },
    terminals: {
      t9: { address: "t9", state: "live", pid: 900, parent: "t1", labels: { "tb.managed": "1", "tb.owner": "t1" } },
    },
    readlink: (p) => (p === "/proc/900/fd/0" ? "/dev/pts/12" : ""),
    tbLsData: { browsers: [{ key: "b1", tty: "/dev/pts/12", tabs: [{ url: "https://example.com" }] }] },
  });
  const rReady = await m.runStatus(m.parseStatusArgs(["t9"]), hLive);
  assert.equal(rReady.exitCode, 0);
  assert.equal(rReady.body.status, "ready");
  assert.equal(rReady.body.browser, "b1");
  assert.equal(rReady.body.tty, "/dev/pts/12");

  const { host: hStarting } = makeMockHost({
    env: { HC_TERMINAL_ID: "t1" },
    terminals: {
      t9: { address: "t9", state: "live", pid: 900, parent: "t1", labels: { "tb.managed": "1", "tb.owner": "t1" } },
    },
    readlink: () => "/dev/pts/12",
    tbLsData: { browsers: [] },
  });
  const rStart = await m.runStatus(m.parseStatusArgs(["t9"]), hStarting);
  assert.equal(rStart.exitCode, 0);
  assert.equal(rStart.body.status, "starting");
});

// ============================================================================
// 6. Subcommand: close
// ============================================================================

test("close refuses non-managed even with --force, handles live and finished, never shuts down daemon", async () => {
  const m = await loadMod();

  // Unmanaged terminal rejected even with --force
  const { host: hUnmanaged } = makeMockHost({
    env: { HC_TERMINAL_ID: "t1" },
    terminals: { t5: { address: "t5", state: "live", parent: "t1", labels: {} } },
  });
  await assert.rejects(() => m.runClose(m.parseCloseArgs(["t5", "--force"]), hUnmanaged), (e) => e.exitCode === 2);

  // Foreign managed terminal rejected without --force, allowed with --force
  let poll = 0;
  const { host: hManaged, calls: cManaged } = makeMockHost({
    env: { HC_TERMINAL_ID: "t1" },
    hcGet: async (addr) => {
      if (addr !== "t7") throw new Error("unexpected");
      poll++;
      return {
        address: "t7",
        state: poll <= 2 ? "live" : "finished",
        parent: "t2",
        labels: { "tb.managed": "1", "tb.owner": "t2" },
      };
    },
  });
  await assert.rejects(() => m.runClose(m.parseCloseArgs(["t7"]), hManaged), (e) => e.exitCode === 2);

  const closedLive = await m.runClose(m.parseCloseArgs(["t7", "--force"]), hManaged);
  assert.deepEqual(closedLive, { terminal: "t7", status: "closed" });
  assert.deepEqual(cManaged.hcKeepOff, ["t7"]);
  assert.deepEqual(cManaged.hcKill, ["t7"]);
  assert.deepEqual(cManaged.hcRm, ["t7"]);

  // Finished managed terminal: calls hcRm directly without keep/kill
  const { host: hFin, calls: cFin } = makeMockHost({
    env: { HC_TERMINAL_ID: "t1" },
    terminals: {
      t8: { address: "t8", state: "finished", parent: "t1", labels: { "tb.managed": "1", "tb.owner": "t1" } },
    },
  });
  const closedFin = await m.runClose(m.parseCloseArgs(["t8"]), hFin);
  assert.deepEqual(closedFin, { terminal: "t8", status: "closed" });
  assert.equal(cFin.hcKeepOff.length, 0);
  assert.equal(cFin.hcKill.length, 0);
  assert.deepEqual(cFin.hcRm, ["t8"]);
});

// ============================================================================
// 7. Subcommand: refresh
// ============================================================================

test("refresh verifies ownership and Linux UID and sends SIGWINCH to -pgid", async () => {
  const m = await loadMod();

  const { host, calls } = makeMockHost({
    env: { HC_TERMINAL_ID: "t1" },
    uid: 1000,
    terminals: {
      t9: {
        address: "t9",
        state: "live",
        pid: 4000,
        foreground: { pid: 4242 },
        parent: "t1",
        labels: { "tb.managed": "1", "tb.owner": "t1" },
      },
    },
    lstat: (p) => {
      assert.equal(p, "/proc/4242");
      return { uid: 1000 };
    },
  });
  const res = await m.runRefresh(m.parseRefreshArgs(["t9"]), host);
  assert.deepEqual(res, { terminal: "t9", pgid: 4242, signal: "SIGWINCH", status: "refreshed" });
  assert.deepEqual(calls.kills, [{ pid: -4242, signal: "SIGWINCH" }]);

  // UID mismatch -> exit 2
  const { host: hBadUid, calls: cBadUid } = makeMockHost({
    env: { HC_TERMINAL_ID: "t1" },
    uid: 1000,
    terminals: {
      t9: { address: "t9", state: "live", pid: 4242, parent: "t1", labels: { "tb.managed": "1", "tb.owner": "t1" } },
    },
    lstat: () => ({ uid: 0 }),
  });
  await assert.rejects(() => m.runRefresh(m.parseRefreshArgs(["t9"]), hBadUid), (e) => e.exitCode === 2);
  assert.equal(cBadUid.kills.length, 0);
});

// ============================================================================
// 8. Subcommand: socket (unit tests)
// ============================================================================

test("socket RPC enforces hello protocol/methods, tty precedence, listPanes null tty, split allowlist, and non-socket safety", async () => {
  const m = await loadMod();

  const { host, calls } = makeMockHost({
    uid: 1000,
    terminals: {
      t1: {
        address: "t1",
        state: "live",
        pid: 111,
        cwd: "/repo",
        argv: ["/usr/bin/zsh"],
        foreground: { pid: 111, name: "claude", cwd: "/repo/sub" },
        labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
      },
      t2: {
        address: "t2",
        state: "live",
        pid: 222,
        cwd: "/other",
        argv: ["/usr/bin/bash"],
        labels: { "herdr.space": "sp2" },
      },
    },
    lsData: {
      hidden_finished: 0,
      terminals: [
        { address: "remote/t9", state: "live" },
        { address: "t1", state: "live" },
        { address: "t2", state: "live" },
      ],
    },
    readlink: (p) => {
      if (p === "/proc/111/fd/0") return "/dev/pts/3";
      if (p === "/proc/222/fd/0") return "/dev/pts/4";
      throw new Error("ENOENT");
    },
    lstat: () => ({ uid: 1000 }),
    readFile: (p) => {
      if (p === "/proc/999/environ") return Buffer.from("FOO=1\0HC_TERMINAL_ID=t2\0");
      throw new Error("ENOENT");
    },
  });

  const ctx = {
    host,
    sockPath: "/run/user/1000/herdr-browser.sock",
    slice: null,
    frames: "inline",
    attachWaitMs: 5000,
    graceMs: 400,
  };

  // hello
  assert.deepEqual(
    await m.handleSocketRpc({ id: "1", method: "hello", params: { protocol: 1 } }, ctx),
    { name: "herdr-core", methods: ["getCurrentPane", "listPanes", "split"] },
  );
  await assert.rejects(() => m.handleSocketRpc({ id: "2", method: "hello", params: { protocol: 2 } }, ctx));

  // unadvertised methods cleanly rejected
  for (const unadv of ["sendText", "pasteKey", "neighbor", "focusPane", "unknownMethod"]) {
    await assert.rejects(
      () => m.handleSocketRpc({ id: "3", method: unadv, params: {} }, ctx),
      /method not supported/,
    );
  }

  // getCurrentPane: params.tty takes precedence over stale caller.pid (which points to t2)
  assert.deepEqual(
    await m.handleSocketRpc({ id: "4", method: "getCurrentPane", params: { tty: "/dev/pts/3", cwd: "/repo" }, caller: { pid: 999 } }, ctx),
    { pane: { id: "t1", tab: "tb1" } },
  );

  // getCurrentPane: params.tty === null falls back to /proc/<caller.pid>/environ
  assert.deepEqual(
    await m.handleSocketRpc({ id: "5", method: "getCurrentPane", params: { tty: null, cwd: "/other" }, caller: { pid: 999 } }, ctx),
    { pane: { id: "t2", tab: "sp2" } },
  );

  // listPanes with params.tty === null scans all local live terminals (excluding remote/)
  const listed = await m.handleSocketRpc({ id: "6", method: "listPanes", params: { tty: null }, caller: { pid: 999 } }, ctx);
  assert.deepEqual(listed, {
    panes: [
      { id: "t1", tab: "tb1", tty: "/dev/pts/3", command: "claude" },
      { id: "t2", tab: "sp2", tty: "/dev/pts/4", command: "bash" },
    ],
  });

  // split accepts pixel .../cli/dist/main.js open with normalized target and allowlisted flags
  const splitRes = await m.handleSocketRpc({
    id: "7",
    method: "split",
    params: {
      from: { id: "t1", tab: "tb1" },
      direction: "right",
      command: [
        "/home/u/.local/share/tb/electron/pixel",
        "/home/u/.local/share/tb/cli/dist/main.js",
        "open",
        "--split-dir=right",
        "--parent-tty=/dev/pts/3",
        "--transparent",
        "localhost:5173",
      ],
      size: null,
    },
    caller: { pid: 999, cwd: "/caller/dir" },
  }, ctx);
  assert.deepEqual(splitRes, {});
  const lastRun = calls.hcRun.at(-1);
  assert.ok(lastRun.includes("--outlive-parent"));
  assert.equal(lastRun[lastRun.indexOf("--cwd") + 1], "/caller/dir");
  assert.ok(lastRun.includes("--terminal-socket"));
  assert.ok(lastRun.includes("/run/user/1000/herdr-browser.sock"));
  assert.ok(lastRun.includes("--split-dir=right"));
  assert.ok(lastRun.includes("--parent-tty=/dev/pts/3"));
  assert.ok(lastRun.includes("--transparent"));
  assert.equal(lastRun.at(-1), "http://localhost:5173");

  // split rejects disallowed commands, flags, targets, and remote from.id
  const badSplits = [
    { from: { id: "remote/t1" }, direction: "right", command: ["terminal-browser", "open"] },
    { from: { id: "t1" }, direction: "diagonal", command: ["terminal-browser", "open"] },
    { from: { id: "t1" }, direction: "right", command: ["/bin/sh", "-c", "id"] },
    { from: { id: "t1" }, direction: "right", command: ["terminal-browser", "open", "--ssh=host"] },
    { from: { id: "t1" }, direction: "right", command: ["terminal-browser", "open", "--no-merge"] },
    { from: { id: "t1" }, direction: "right", command: ["terminal-browser", "open", "--parent-tty=/dev/null"] },
    { from: { id: "t1" }, direction: "right", command: ["terminal-browser", "open", "file:///etc/passwd"] },
    { from: { id: "t1" }, direction: "right", command: ["terminal-browser", "open", "javascript:alert(1)"] },
  ];
  for (const params of badSplits) {
    await assert.rejects(() => m.handleSocketRpc({ id: "x", method: "split", params }, ctx));
  }

  // prepareSocketPath refuses regular file (never unlinks non-socket!) and rejects insecure 0755 dir
  const tmp = makeTmpDir();
  try {
    const regularFile = path.join(tmp, "not-a-sock");
    fs.writeFileSync(regularFile, "keep me");
    await assert.rejects(() => m.prepareSocketPath(regularFile), /non-socket/);
    assert.equal(fs.readFileSync(regularFile, "utf8"), "keep me");

    const openDir = path.join(tmp, "open-dir");
    fs.mkdirSync(openDir, { mode: 0o755 });
    fs.chmodSync(openDir, 0o755);
    await assert.rejects(() => m.prepareSocketPath(path.join(openDir, "tb.sock")), /0700/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("socket RPC nested sub-PTY fallback resolves descendant callers via /proc ancestry and tty_nr while rejecting foreign/detached daemons", async () => {
  const m = await loadMod();

  // parseProcStat handles spaces and parentheses in comm
  assert.deepEqual(
    m.parseProcStat("1279417 (Web Content (runner 1)) S 2605500 1279417 1279417 34951 -1 4194304 0"),
    { ppid: 2605500, ttyNr: 34951 },
  );
  assert.equal(m.parseProcStat("malformed"), null);

  // Real-process sanity test on Linux when /proc/self/stat is readable
  if (process.platform === "linux" && fs.existsSync("/proc/self/stat")) {
    const defHost = m.createDefaultHost(process.env);
    const selfStat = defHost.readProcStat(process.pid);
    assert.ok(selfStat, "expected readProcStat(process.pid) to succeed on Linux");
    assert.equal(selfStat.ppid, process.ppid);
    assert.ok(Number.isInteger(selfStat.ttyNr) && selfStat.ttyNr >= 0);
  }

  const RDEV_102 = 34918; // /dev/pts/102 (browser pane t1mk)
  const RDEV_103 = 34919; // /dev/pts/103 (agent pane t1m0)
  const RDEV_105 = 34921; // /dev/pts/105 (original browser pane t1m5)
  const RDEV_135 = 34951; // /dev/pts/135 (nested sub-PTY inside t1m0)
  const RDEV_200 = 35016; // /dev/pts/200 (standalone non-Herdr Ghostty)

  const procTable = {
    // Nested sub-PTY chain: 1279417 -> 2605500 (tool runner on /dev/pts/135) -> 2605399 (t1m0 on /dev/pts/103)
    1279417: { ppid: 2605500, ttyNr: RDEV_135 },
    2605500: { ppid: 2605399, ttyNr: RDEV_135 },
    2605399: { ppid: 1, ttyNr: RDEV_103 },

    // Shared Electron daemon still child of t1m5 (on /dev/pts/105), NO ancestor on /dev/pts/200
    3000001: { ppid: 3000000, ttyNr: 0 },
    3000000: { ppid: 1, ttyNr: RDEV_105 },

    // Detached Electron daemon reparented to PID 1
    3000002: { ppid: 1, ttyNr: 0 },
  };

  const envTable = {
    1279417: "PATH=/usr/bin\0HC_TERMINAL_ID=t1m0\0",
    3000001: "HC_TERMINAL_ID=t1m5\0",
    3000002: "HC_TERMINAL_ID=t1m5\0",
  };

  const rdevTable = {
    "/dev/pts/102": RDEV_102,
    "/dev/pts/103": RDEV_103,
    "/dev/pts/105": RDEV_105,
    "/dev/pts/135": RDEV_135,
    "/dev/pts/200": RDEV_200,
  };

  const terms = {
    t1m0: {
      address: "t1m0",
      state: "live",
      pid: 2605399,
      cwd: "/tmp/opencode",
      argv: ["/usr/bin/zsh"],
      foreground: { pid: 2605399, name: "agy" },
      labels: { "herdr.space": "spA", "herdr.tab": "tabA" },
    },
    t1mk: {
      address: "t1mk",
      state: "live",
      pid: 2700000,
      cwd: "/tmp/opencode",
      argv: ["terminal-browser", "open"],
      labels: { "herdr.space": "spA", "herdr.tab": "tabA" },
    },
    t1m5: {
      address: "t1m5",
      state: "live",
      pid: 3000000,
      cwd: "/other",
      argv: ["terminal-browser", "open"],
      labels: { "herdr.space": "spB", "herdr.tab": "tabB" },
    },
  };

  const { host, calls } = makeMockHost({
    uid: 1000,
    terminals: terms,
    hcLs: async (labels = []) => {
      const all = [
        { address: "t1m0", state: "live" },
        { address: "t1mk", state: "live" },
        { address: "t1m5", state: "live" },
      ];
      if (labels.includes("herdr.space=spA")) {
        return { hidden_finished: 0, terminals: all.filter((t) => t.address !== "t1m5") };
      }
      return { hidden_finished: 0, terminals: all };
    },
    readlink: (p) => {
      if (p === "/proc/2605399/fd/0") return "/dev/pts/103";
      if (p === "/proc/2700000/fd/0") return "/dev/pts/102";
      if (p === "/proc/3000000/fd/0") return "/dev/pts/105";
      throw new Error("ENOENT");
    },
    lstat: () => ({ uid: 1000 }),
    readFile: (p) => {
      const match = /^\/proc\/(\d+)\/environ$/.exec(p);
      if (match && envTable[Number(match[1])]) return Buffer.from(envTable[Number(match[1])]);
      throw new Error("ENOENT");
    },
    readProcStat: (pid) => procTable[pid] ?? null,
    statTtyRdev: (ttyPath) => rdevTable[ttyPath] ?? null,
  });

  const ctx = {
    host,
    sockPath: "/run/user/1000/herdr-browser.sock",
    slice: null,
    frames: "inline",
    attachWaitMs: 5000,
    graceMs: 400,
  };

  // 1. Nested sub-PTY caller resolves t1m0 via verified /proc ancestry + tty_nr
  assert.deepEqual(
    await m.handleSocketRpc(
      {
        id: "n1",
        method: "getCurrentPane",
        params: { tty: "/dev/pts/135", cwd: "/tmp/opencode" },
        caller: { pid: 1279417, cwd: "/tmp/opencode" },
      },
      ctx,
    ),
    { pane: { id: "t1m0", tab: "tabA" } },
  );

  // 2. listPanes for nested sub-PTY caller scopes to t1m0's herdr.space (spA -> t1m0, t1mk; excludes spB's t1m5)
  const scopedList = await m.handleSocketRpc(
    {
      id: "n2",
      method: "listPanes",
      params: { tty: "/dev/pts/135" },
      caller: { pid: 1279417, cwd: "/tmp/opencode" },
    },
    ctx,
  );
  assert.deepEqual(scopedList.panes.map((p) => p.id), ["t1m0", "t1mk"]);
  assert.ok(calls.hcLs.some((lbls) => lbls.includes("herdr.space=spA")));

  // 3. Shared Electron daemon negative case: child of t1m5 with stale HC_TERMINAL_ID=t1m5 querying non-Herdr /dev/pts/200 -> { pane: null }
  assert.deepEqual(
    await m.handleSocketRpc(
      {
        id: "n3",
        method: "getCurrentPane",
        params: { tty: "/dev/pts/200", cwd: "/other" },
        caller: { pid: 3000001, cwd: "/other" },
      },
      ctx,
    ),
    { pane: null },
  );

  // 4. Detached Electron daemon negative case (ppid = 1, not descendant of t1m5) -> { pane: null }
  assert.deepEqual(
    await m.handleSocketRpc(
      {
        id: "n4",
        method: "getCurrentPane",
        params: { tty: "/dev/pts/200", cwd: "/other" },
        caller: { pid: 3000002, cwd: "/other" },
      },
      ctx,
    ),
    { pane: null },
  );

  // 5. Exact TTY match precedence still wins over caller.pid's HC_TERMINAL_ID=t1m0
  assert.deepEqual(
    await m.handleSocketRpc(
      {
        id: "n5",
        method: "getCurrentPane",
        params: { tty: "/dev/pts/102", cwd: "/tmp/opencode" },
        caller: { pid: 1279417, cwd: "/tmp/opencode" },
      },
      ctx,
    ),
    { pane: { id: "t1mk", tab: "tabA" } },
  );
});

// ============================================================================
// 9. Real PTY Integration Tests for bin/herdr-browser probe-exec
// ============================================================================

function runPtyScenario(scenario, extraArgs = [], envOverrides = {}) {
  const pyDriver = `
import json, os, pty, select, signal, subprocess, sys, termios, time

scenario = sys.argv[1]
cmd = json.loads(sys.argv[2])
master_fd, slave_fd = pty.openpty()

# Set predictable canonical+echo mode before child starts
attrs = termios.tcgetattr(slave_fd)
attrs[3] |= (termios.ICANON | termios.ECHO)
termios.tcsetattr(slave_fd, termios.TCSANOW, attrs)

env = os.environ.copy()
proc = subprocess.Popen(cmd, stdin=slave_fd, stdout=slave_fd, stderr=slave_fd, env=env, close_fds=True)
os.close(slave_fd)

output = bytearray()
handled = False
sig_sent = False
start = time.monotonic()

while True:
    r, _, _ = select.select([master_fd], [], [], 0.02)
    if r:
        try:
            chunk = os.read(master_fd, 4096)
            if not chunk:
                break
            output.extend(chunk)
        except OSError:
            break

    text = output.decode("latin1", errors="ignore")
    if not handled and "\\x1b_Gi=4207," in text and "\\x1b[c" in text:
        handled = True
        if scenario == "da1-before-ok":
            os.write(master_fd, b"\\x1b[?62;22c")
            time.sleep(0.08)
            os.write(master_fd, b"\\x1b_Gi=4207;OK\\x1b\\\\")
        elif scenario == "ok-before-da1":
            os.write(master_fd, b"\\x1b_Gi=4207;OK\\x1b\\\\")
            time.sleep(0.015)
            os.write(master_fd, b"\\x1b[?62;22c")
        elif scenario == "negative-st":
            os.write(master_fd, b"\\x1b[?62;22c\\x1b_Gi=4207;EINVAL:unsupported\\x1b\\\\")
        elif scenario == "timeout":
            os.write(master_fd, b"\\x1b[?62;22c")
        elif scenario == "ctrl-c":
            time.sleep(0.02)
            os.write(master_fd, b"\\x03")
        elif scenario in ("sigterm-graceful", "sigterm-stubborn"):
            os.write(master_fd, b"\\x1b_Gi=4207;OK\\x1b\\\\\\x1b[?62;22c")

    if scenario in ("sigterm-graceful", "sigterm-stubborn") and handled and not sig_sent and b"STUB_READY" in output:
        sig_sent = True
        proc.send_signal(signal.SIGTERM)

    if proc.poll() is not None:
        # Drain any remaining bytes briefly
        for _ in range(5):
            r2, _, _ = select.select([master_fd], [], [], 0.02)
            if not r2:
                break
            try:
                c2 = os.read(master_fd, 4096)
                if not c2:
                    break
                output.extend(c2)
            except OSError:
                break
        break

    if time.monotonic() - start > 10.0:
        proc.kill()
        break

proc.wait(timeout=2)

# Read termios state from master_fd (reflects slave line discipline)
lflag = termios.tcgetattr(master_fd)[3]
icanon = bool(lflag & termios.ICANON)
echo = bool(lflag & termios.ECHO)
os.close(master_fd)

print(json.dumps({
    "exitCode": proc.returncode,
    "output": output.decode("latin1", errors="ignore"),
    "icanon": icanon,
    "echo": echo,
    "elapsedMs": int((time.monotonic() - start) * 1000),
}))
`;

  const res = spawnSync(
    "python3",
    ["-c", pyDriver, scenario, JSON.stringify([binPath, "probe-exec", ...extraArgs])],
    { encoding: "utf8", env: { ...process.env, ...envOverrides }, timeout: 15000 },
  );
  assert.equal(res.status, 0, `python PTY driver failed: ${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

test("real PTY integration: probe-exec DA1-before-OK, OK-before-DA1 drain, negative ST, timeout, 0x03, and SIGTERM", () => {
  const tmp = makeTmpDir("herdr-browser-pty-");
  try {
    const stubDir = path.join(tmp, "bin");
    fs.mkdirSync(stubDir, { mode: 0o700 });
    const recordFile = path.join(tmp, "stub-record.json");
    const stubBin = path.join(stubDir, "terminal-browser");

    fs.writeFileSync(stubBin, `#!/usr/bin/env node
const fs = require("node:fs");
const mode = process.env.TB_STUB_MODE || "record";
const recordPath = process.env.TB_STUB_RECORD;

function writeRecord(extra = {}) {
  fs.writeFileSync(recordPath, JSON.stringify({
    argv: process.argv.slice(2),
    PIXEL_SKIP_GRAPHICS_CHECK: process.env.PIXEL_SKIP_GRAPHICS_CHECK ?? null,
    TERMINAL_BROWSER_FRAMES: process.env.TERMINAL_BROWSER_FRAMES ?? null,
    TERMINAL_BROWSER_TERMINAL_SOCKET: process.env.TERMINAL_BROWSER_TERMINAL_SOCKET ?? null,
    TERM_PROGRAM: process.env.TERM_PROGRAM ?? null,
    ...extra,
  }));
}

if (mode === "read-stdin") {
  let leaked = "";
  process.stdin.setRawMode?.(true);
  process.stdin.resume();
  process.stdin.on("data", (d) => { leaked += d.toString("latin1"); });
  setTimeout(() => {
    process.stdin.setRawMode?.(false);
    process.stdin.pause();
    writeRecord({ leaked });
    process.exit(0);
  }, 60);
} else if (mode === "sigterm-graceful") {
  process.on("SIGTERM", () => {
    writeRecord({ gotSigterm: true });
    process.exit(0);
  });
  process.stdout.write("STUB_READY\\n");
  setTimeout(() => process.exit(99), 8000);
} else if (mode === "sigterm-stubborn") {
  process.on("SIGTERM", () => {
    writeRecord({ ignoredSigterm: true });
  });
  process.stdout.write("STUB_READY\\n");
  setTimeout(() => process.exit(99), 8000);
} else {
  writeRecord();
  process.exit(0);
}
`, { mode: 0o755 });

    const baseEnv = {
      PATH: `${stubDir}:${process.env.PATH}`,
      TB_STUB_RECORD: recordFile,
      TERM_PROGRAM: "ghostty",
      TERMINAL_BROWSER_TERMINAL_SOCKET: "/tmp/stale-should-be-deleted.sock",
    };

    // Case A: DA1 before OK (80ms)
    const caseA = runPtyScenario(
      "da1-before-ok",
      ["--split-dir", "right", "--parent-tty", "/dev/pts/4", "--", "https://example.com"],
      { ...baseEnv, TB_STUB_MODE: "record" },
    );
    assert.equal(caseA.exitCode, 0);
    const recA = JSON.parse(fs.readFileSync(recordFile, "utf8"));
    assert.equal(recA.PIXEL_SKIP_GRAPHICS_CHECK, "1");
    assert.equal(recA.TERMINAL_BROWSER_FRAMES, "inline");
    assert.equal(recA.TERM_PROGRAM, null);
    assert.equal(recA.TERMINAL_BROWSER_TERMINAL_SOCKET, null);
    assert.deepEqual(recA.argv, ["open", "--split-dir=right", "--parent-tty=/dev/pts/4", "https://example.com"]);
    fs.unlinkSync(recordFile);

    // Case B: OK before DA1 (15ms) -> drains late DA1, stub sees clean stdin
    const caseB = runPtyScenario("ok-before-da1", ["--", "https://example.com"], { ...baseEnv, TB_STUB_MODE: "read-stdin" });
    assert.equal(caseB.exitCode, 0);
    const recB = JSON.parse(fs.readFileSync(recordFile, "utf8"));
    assert.equal(recB.leaked, "", `expected clean stdin after DA1 drain, got ${JSON.stringify(recB.leaked)}`);
    fs.unlinkSync(recordFile);

    // Case C: Explicit negative ST -> exit 4, \x1b8\x1b[J emitted BEFORE stderr diagnostic, stub NOT run, termios restored
    const caseC = runPtyScenario("negative-st", ["--", "https://example.com"], baseEnv);
    assert.equal(caseC.exitCode, 4);
    const clearIdxC = caseC.output.indexOf("\x1b8\x1b[J");
    const diagIdxC = caseC.output.indexOf("Kitty graphics unsupported");
    assert.ok(clearIdxC !== -1 && diagIdxC !== -1 && clearIdxC < diagIdxC, "must emit \\x1b8\\x1b[J strictly before stderr diagnostic on negative APC");
    assert.equal(fs.existsSync(recordFile), false, "stub must not run on negative probe");
    assert.equal(caseC.icanon, true, "ICANON must be restored");
    assert.equal(caseC.echo, true, "ECHO must be restored");

    // Case D: Timeout (only DA1) -> exit 4, \x1b8\x1b[J emitted BEFORE stderr diagnostic, stub NOT run, termios restored
    const caseD = runPtyScenario("timeout", ["--attach-wait-ms", "450", "--grace-ms", "150", "--", "https://example.com"], baseEnv);
    assert.equal(caseD.exitCode, 4);
    const clearIdxD = caseD.output.indexOf("\x1b8\x1b[J");
    const diagIdxD = caseD.output.indexOf("Kitty graphics preflight timed out");
    assert.ok(clearIdxD !== -1 && diagIdxD !== -1 && clearIdxD < diagIdxD, "must emit \\x1b8\\x1b[J strictly before stderr diagnostic on timeout");
    assert.equal(fs.existsSync(recordFile), false, "stub must not run on timeout");
    assert.equal(caseD.icanon, true);
    assert.equal(caseD.echo, true);

    // Case E: 0x03 Ctrl+C in raw mode -> exit 130, stub NOT run, termios restored
    const caseE = runPtyScenario("ctrl-c", ["--attach-wait-ms", "2000", "--", "https://example.com"], baseEnv);
    assert.equal(caseE.exitCode, 130);
    assert.equal(fs.existsSync(recordFile), false);
    assert.equal(caseE.icanon, true);
    assert.equal(caseE.echo, true);

    // Case F1: SIGTERM graceful child exits 0 quickly (< 2.8s)
    const caseF1 = runPtyScenario("sigterm-graceful", ["--", "https://example.com"], { ...baseEnv, TB_STUB_MODE: "sigterm-graceful" });
    assert.equal(caseF1.exitCode, 0);
    assert.ok(caseF1.elapsedMs < 2800, `graceful SIGTERM took too long: ${caseF1.elapsedMs}ms`);
    assert.equal(JSON.parse(fs.readFileSync(recordFile, "utf8")).gotSigterm, true);
    fs.unlinkSync(recordFile);

    // Case F2: SIGTERM stubborn child is SIGKILL'd after 3s -> exit 143
    const caseF2 = runPtyScenario("sigterm-stubborn", ["--", "https://example.com"], { ...baseEnv, TB_STUB_MODE: "sigterm-stubborn" });
    assert.equal(caseF2.exitCode, 143);
    assert.ok(caseF2.elapsedMs >= 2800 && caseF2.elapsedMs < 8000, `expected ~3s SIGKILL timeout, got ${caseF2.elapsedMs}ms`);
    assert.equal(JSON.parse(fs.readFileSync(recordFile, "utf8")).ignoredSigterm, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 10. Real Unix Socket Integration Tests for bin/herdr-browser socket
// ============================================================================

test("real Unix socket integration: 0700/0600 permissions, roundtrip RPCs, split allowlist, and SIGTERM cleanup", async () => {
  const tmp = makeTmpDir("herdr-browser-sock-");
  const sockDir = path.join(tmp, "run");
  const sockPath = path.join(sockDir, "tb.sock");
  const stubDir = path.join(tmp, "bin");
  const runLogPath = path.join(tmp, "hc-runs.jsonl");
  fs.mkdirSync(stubDir, { mode: 0o700 });

  const stubHc = path.join(stubDir, "hc");
  fs.writeFileSync(stubHc, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const cmd = args[0];
const runLog = process.env.STUB_HC_RUN_LOG;

const terms = {
  t1: {
    address: "t1",
    state: "live",
    pid: process.ppid,
    cwd: "/work/app",
    argv: ["/usr/bin/zsh"],
    foreground: { pid: process.ppid, name: "claude", cwd: "/work/app" },
    labels: { "herdr.space": "sp1", "herdr.tab": "tab1" },
  },
  t2: {
    address: "t2",
    state: "live",
    pid: 999999,
    cwd: "/work/other",
    argv: ["/usr/bin/bash"],
    labels: { "herdr.space": "sp2" },
  },
};

if (cmd === "ls") {
  const labelFilter = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--label") labelFilter.push(args[++i]);
  }
  const all = [
    { address: "remote/t9", state: "live" },
    { address: "t1", state: "live" },
    { address: "t2", state: "live" },
  ];
  const filtered = all.filter((item) => {
    if (labelFilter.length === 0) return true;
    const t = terms[item.address];
    if (!t) return false;
    return labelFilter.every((kv) => {
      const [k, v] = kv.split("=");
      return t.labels?.[k] === v;
    });
  });
  process.stdout.write(JSON.stringify({ hidden_finished: 0, terminals: filtered }));
  process.exit(0);
}

if (cmd === "get") {
  const addr = args[1];
  if (terms[addr]) {
    process.stdout.write(JSON.stringify(terms[addr]));
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ error: { kind: "not_found", message: "no terminal" } }));
  process.exit(3);
}

if (cmd === "run") {
  fs.appendFileSync(runLog, JSON.stringify(args) + "\\n");
  process.stdout.write(JSON.stringify({ address: "t77" }));
  process.exit(0);
}

process.exit(1);
`, { mode: 0o755 });

  let serverProc;
  try {
    serverProc = spawn(binPath, ["socket", "--path", sockPath, "--frames", "inline"], {
      env: {
        ...process.env,
        PATH: `${stubDir}:${process.env.PATH}`,
        STUB_HC_RUN_LOG: runLogPath,
        HC_TERMINAL_ID: "t1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    // Wait for listening JSON line on stdout
    const readyLine = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("socket server startup timeout")), 5000);
      serverProc.stdout.setEncoding("utf8");
      serverProc.stdout.on("data", (chunk) => {
        buf += chunk;
        const nl = buf.indexOf("\n");
        if (nl !== -1) {
          clearTimeout(timer);
          resolve(buf.slice(0, nl));
        }
      });
      serverProc.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`socket server exited early with code ${code}`));
      });
    });

    const ready = JSON.parse(readyLine);
    assert.equal(ready.status, "listening");
    assert.equal(ready.socket, sockPath);

    // Verify 0700 parent dir and 0600 socket permissions
    assert.equal(fs.lstatSync(sockDir).mode & 0o777, 0o700);
    assert.equal(fs.lstatSync(sockPath).isSocket(), true);
    assert.equal(fs.lstatSync(sockPath).mode & 0o777, 0o600);

    // 1. hello v1 & v99
    const h1 = await sendUnixJsonLine(sockPath, { id: "h1", method: "hello", params: { protocol: 1 }, caller: { pid: process.pid, cwd: "/work" } });
    assert.deepEqual(h1, { id: "h1", result: { name: "herdr-core", methods: ["getCurrentPane", "listPanes", "split"] } });

    const h99 = await sendUnixJsonLine(sockPath, { id: "h99", method: "hello", params: { protocol: 99 }, caller: { pid: process.pid, cwd: "/work" } });
    assert.ok(h99.error && /unsupported protocol/.test(h99.error.message));

    // 2. Unadvertised methods return clean JSON-RPC errors
    const stErr = await sendUnixJsonLine(sockPath, { id: "e1", method: "sendText", params: { text: "hi" } });
    assert.ok(stErr.error && /method not supported/.test(stErr.error.message));
    const pkErr = await sendUnixJsonLine(sockPath, { id: "e2", method: "pasteKey", params: {} });
    assert.ok(pkErr.error && /method not supported/.test(pkErr.error.message));

    // 3. getCurrentPane with params.tty: null reads real /proc/<pid>/environ (which has HC_TERMINAL_ID=t1 on serverProc!)
    const curByEnv = await sendUnixJsonLine(sockPath, {
      id: "g1",
      method: "getCurrentPane",
      params: { tty: null, cwd: "/work" },
      caller: { pid: serverProc.pid, cwd: "/work" },
    });
    assert.deepEqual(curByEnv, { id: "g1", result: { pane: { id: "t1", tab: "tab1" } } });

    // 4. listPanes with params.tty: null excludes remote/t9
    const lp = await sendUnixJsonLine(sockPath, {
      id: "l1",
      method: "listPanes",
      params: { tty: null },
      caller: { pid: serverProc.pid, cwd: "/work" },
    });
    assert.equal(lp.result.panes.length, 2);
    assert.deepEqual(lp.result.panes.map((p) => p.id), ["t1", "t2"]);
    assert.deepEqual(lp.result.panes.map((p) => p.tab), ["tab1", "sp2"]);

    // 5. split (terminal-browser open with 1 target AND pixel .../cli/dist/main.js open with 0 targets)
    const sp1 = await sendUnixJsonLine(sockPath, {
      id: "s1",
      method: "split",
      params: {
        from: { id: "t1", tab: "tab1" },
        direction: "right",
        command: ["terminal-browser", "open", "--split-dir=right", "--parent-tty=/dev/pts/7", "example.com"],
        size: null,
      },
      caller: { pid: process.pid, cwd: "/caller/cwd" },
    });
    assert.deepEqual(sp1, { id: "s1", result: {} });

    const sp2 = await sendUnixJsonLine(sockPath, {
      id: "s2",
      method: "split",
      params: {
        from: { id: "t1", tab: "tab1" },
        direction: "down",
        command: ["/opt/tb/pixel", "/opt/tb/cli/dist/main.js", "open", "--allow-clipboard-read"],
        size: null,
      },
      caller: { pid: process.pid, cwd: "/caller/cwd2" },
    });
    assert.deepEqual(sp2, { id: "s2", result: {} });

    const runLogs = fs.readFileSync(runLogPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(runLogs.length, 2);
    assert.ok(runLogs[0].includes("--outlive-parent"));
    assert.equal(runLogs[0][runLogs[0].indexOf("--cwd") + 1], "/caller/cwd");
    assert.ok(runLogs[0].includes("--terminal-socket"));
    assert.ok(runLogs[0].includes(sockPath));
    assert.ok(runLogs[0].includes("--split-dir=right"));
    assert.ok(runLogs[0].includes("--parent-tty=/dev/pts/7"));
    assert.equal(runLogs[0].at(-1), "https://example.com");

    assert.ok(runLogs[1].includes("--allow-clipboard-read"));
    assert.ok(!runLogs[1].includes("--no-merge"));

    // 6. split rejects bad inputs
    for (const badCmd of [
      ["terminal-browser", "open", "--ssh=box"],
      ["terminal-browser", "open", "--no-merge"],
      ["terminal-browser", "open", "--parent-tty=/dev/null"],
      ["terminal-browser", "open", "file:///etc/passwd"],
      ["/bin/sh", "-c", "whoami"],
    ]) {
      const bad = await sendUnixJsonLine(sockPath, {
        id: "bad",
        method: "split",
        params: { from: { id: "t1", tab: "tab1" }, direction: "right", command: badCmd, size: null },
        caller: { pid: process.pid, cwd: "/work" },
      });
      assert.ok(bad.error, `expected error for ${JSON.stringify(badCmd)}`);
    }

    // 7. Silent live-probe connect (as used by `open`) succeeds cleanly
    const m = await loadMod();
    assert.equal(await m.probeLiveUnixSocket(sockPath, 500), true);

    // 8. SIGTERM shuts down server cleanly (exit 0) and removes socket file
    const exitCode = await new Promise((resolve) => {
      serverProc.once("exit", (code) => resolve(code));
      serverProc.kill("SIGTERM");
    });
    assert.equal(exitCode, 0);
    assert.equal(fs.existsSync(sockPath), false, "socket file must be removed on SIGTERM");
  } finally {
    if (serverProc && serverProc.exitCode === null) serverProc.kill("SIGKILL");
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CLI end-to-end: hc not_found (exit 1) vs hc unreachable (exit 3), env stripping on tb ls, listPanes space scoping, stale socket unlink, and 64 KiB cap", async () => {
  const m = await loadMod();
  const tmp = makeTmpDir("herdr-browser-e2e-");
  try {
    const stubDir = path.join(tmp, "bin");
    fs.mkdirSync(stubDir, { mode: 0o700 });
    const tbEnvLog = path.join(tmp, "tb-env.json");

    // Stub hc: returns not_found for "missing", unreachable plain stderr for "down", live for "t1"
    fs.writeFileSync(path.join(stubDir, "hc"), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "get" && args[1] === "missing") {
  process.stdout.write(JSON.stringify({ error: { kind: "not_found", message: "no terminal missing" } }));
  process.exit(3);
}
if (args[0] === "get" && args[1] === "down") {
  process.stderr.write("cannot connect to herdr-core daemon\\n");
  process.exit(1);
}
if (args[0] === "get" && args[1] === "t1") {
  process.stdout.write(JSON.stringify({
    address: "t1",
    state: "live",
    pid: process.pid,
    parent: "caller1",
    labels: { "tb.managed": "1", "tb.owner": "caller1" },
  }));
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });

    // Stub ps & terminal-browser to verify TERM_PROGRAM and TERMINAL_BROWSER_TERMINAL_SOCKET are deleted
    fs.writeFileSync(path.join(stubDir, "ps"), `#!/bin/sh\necho pts/9\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(stubDir, "terminal-browser"), `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(process.env.TB_ENV_LOG, JSON.stringify({
  TERM_PROGRAM: process.env.TERM_PROGRAM ?? null,
  TERMINAL_BROWSER_TERMINAL_SOCKET: process.env.TERMINAL_BROWSER_TERMINAL_SOCKET ?? null,
}));
process.stdout.write(JSON.stringify({ browsers: [{ key: "b9", tty: "/dev/pts/9", tabs: [] }] }));
`, { mode: 0o755 });

    const env = {
      ...process.env,
      PATH: `${stubDir}:${process.env.PATH}`,
      HC_TERMINAL_ID: "caller1",
      TERM_PROGRAM: "ghostty",
      TERMINAL_BROWSER_TERMINAL_SOCKET: "/tmp/dead.sock",
      TB_ENV_LOG: tbEnvLog,
    };

    // not_found JSON error -> exit 1 (not 3!)
    const rNotFound = spawnSync(binPath, ["status", "missing"], { encoding: "utf8", env });
    assert.equal(rNotFound.status, 1);

    // daemon unreachable plain error -> exit 3
    const rDown = spawnSync(binPath, ["status", "down"], { encoding: "utf8", env });
    assert.equal(rDown.status, 3);

    // hc missing from PATH -> exit 3
    const rMissingHc = spawnSync(process.execPath, [scriptPath, "status", "t1"], {
      encoding: "utf8",
      env: { PATH: "", HC_TERMINAL_ID: "caller1" },
    });
    assert.equal(rMissingHc.status, 3);

    // status on live terminal strips BOTH TERM_PROGRAM and TERMINAL_BROWSER_TERMINAL_SOCKET when calling terminal-browser ls
    const rLive = spawnSync(binPath, ["status", "t1"], { encoding: "utf8", env });
    assert.equal(rLive.status, 0);
    assert.equal(JSON.parse(rLive.stdout).status, "ready");
    assert.deepEqual(JSON.parse(fs.readFileSync(tbEnvLog, "utf8")), {
      TERM_PROGRAM: null,
      TERMINAL_BROWSER_TERMINAL_SOCKET: null,
    });

    // listPanes with non-empty params.tty scopes via hc ls --label herdr.space=<S>
    const { host: hSpace, calls: cSpace } = makeMockHost({
      terminals: {
        t1: { address: "t1", state: "live", pid: 101, labels: { "herdr.space": "spaceA", "herdr.tab": "tabA" } },
        t2: { address: "t2", state: "live", pid: 102, labels: { "herdr.space": "spaceB" } },
      },
      hcLs: async (labels) => {
        if (labels.includes("herdr.space=spaceA")) {
          return { hidden_finished: 0, terminals: [{ address: "t1", state: "live" }] };
        }
        return { hidden_finished: 0, terminals: [{ address: "t1", state: "live" }, { address: "t2", state: "live" }] };
      },
      readlink: (p) => (p === "/proc/101/fd/0" ? "/dev/pts/1" : "/dev/pts/2"),
    });
    const scoped = await m.handleSocketRpc(
      { id: "lp", method: "listPanes", params: { tty: "/dev/pts/1" } },
      { host: hSpace, sockPath: "/tmp/s", slice: null, frames: "inline", attachWaitMs: 5000, graceMs: 400 },
    );
    assert.deepEqual(scoped.panes.map((p) => p.id), ["t1"]);
    assert.ok(cSpace.hcLs.some((lbls) => lbls.includes("herdr.space=spaceA")));

    // Stale Unix socket (ECONNREFUSED) IS safely unlinked, and 64 KiB line cap returns JSON error
    const staleSockDir = path.join(tmp, "stale");
    fs.mkdirSync(staleSockDir, { mode: 0o700 });
    const staleSock = path.join(staleSockDir, "tb.sock");
    const dummySrv = net.createServer();
    await new Promise((res) => dummySrv.listen(staleSock, res));
    // Close without unlinking (simulate crashed server by copying/creating stale listener? Note Node unlinks on close,
    // so create a bound socket via python and exit without unlinking)
    await new Promise((res) => dummySrv.close(res));
    const pyStale = spawnSync("python3", ["-c", `import socket, sys; s = socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.listen(1)`, staleSock]);
    assert.equal(pyStale.status, 0);
    assert.equal(fs.lstatSync(staleSock).isSocket(), true);

    const handle = await m.startSocketServer(
      { sockPath: staleSock, slice: null, frames: "inline", attachWaitMs: 5000, graceMs: 400 },
      hSpace,
    );
    try {
      // Send >64 KiB line -> expect JSON-RPC error
      const bigReply = await new Promise((resolve, reject) => {
        const sock = net.connect(staleSock);
        let data = "";
        sock.setEncoding("utf8");
        sock.on("connect", () => sock.write(`${"a".repeat(70 * 1024)}\n`));
        sock.on("data", (d) => { data += d; });
        sock.on("end", () => resolve(JSON.parse(data.trim())));
        sock.on("error", reject);
      });
      assert.ok(bigReply.error && /64 KiB/.test(bigReply.error.message));
    } finally {
      await handle.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
