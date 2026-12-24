const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const repo = path.resolve(__dirname, "..");
const COMMIT = "9bd1f7e9a55a264563bfd82d2552502fda1cca6d";

function write(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  if (mode) fs.chmodSync(file, mode);
}

function systemTool(name) {
  for (const d of ["/usr/bin", "/bin", "/usr/local/bin"]) {
    if (fs.existsSync(path.join(d, name))) return path.join(d, name);
  }
  throw new Error(`system tool not found: ${name}`);
}

// PATH holds only fake programs and the few system tools the scripts need,
// so the host's real node, pacman, sudo, go and brew never leak in.
function makeBin(dir, withNode) {
  fs.mkdirSync(dir, { recursive: true });
  for (const t of ["sh", "dirname", "chmod", "git", "mktemp", "rm", "mkdir"]) fs.symlinkSync(systemTool(t), path.join(dir, t));
  if (withNode) fs.symlinkSync(process.execPath, path.join(dir, "node"));
}

function build(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "glass-install-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const pack = path.join(tmp, "pack");
  const app = path.join(tmp, "app");
  const bin = path.join(tmp, "bin");
  const log = path.join(tmp, "calls.log");
  for (const f of ["install.mjs", "install.sh"]) {
    write(path.join(pack, "scripts", f), fs.readFileSync(path.join(repo, "scripts", f)), 0o755);
  }
  write(
    path.join(pack, "requirements.json"),
    JSON.stringify({
      herdrApp: { minVersion: "0.1.16" },
      system: ["sh"],
      programs: {
        node: { why: "Runs mods.", required: true, mods: ["insights"], version: { min: "18.0.0" }, install: { hint: "https://nodejs.org" } },
        "tool-a": {
          why: "Alpha tool.",
          required: true,
          mods: ["alpha"],
          os: ["darwin", "linux"],
          install: { brew: "tool-a", pacman: "tool-a", apt: "tool-a", dnf: "tool-a" },
        },
      },
      helpers: {
        "branch-pr": {
          why: "PR helper.",
          mod: "branch-pr",
          repo: "example/herdr-mods",
          commit: COMMIT,
          package: "branch-pr/helper",
          binary: "bin/herdr-pr",
          stamp: "bin/.herdr-pr.rev",
          needs: ["git", "go"],
        },
      },
    }),
  );
  for (const m of ["alpha", "insights", "branch-pr"]) {
    write(path.join(pack, "mods", m, "mod.json"), JSON.stringify({ name: m }));
    write(path.join(pack, "mods", m, "main.js"), `// ${m} v1\n`);
  }
  write(
    path.join(pack, "layouts", "glass.json"),
    JSON.stringify({
      id: "root",
      link_handlers: ["alpha"],
      background: { gradient: ["#13182696", "#1c142896"], angle: 135 },
      colors: { canvas: "#00000000", background: "#0a0c1400", chrome: "#090c1412", accent: "#9ad0ff" },
      children: [
        {
          id: "main",
          type: "block",
          content: {
            mod: "alpha",
            props: { buttons: [{ id: "files", label: "Files" }] },
            pane: { background: "#07091030", radius: 12 },
          },
        },
        {
          id: "panel",
          type: "column",
          background: "#07091030",
          radius: 10,
          children: [{ id: "nope", type: "block", content: { mod: "nope" } }],
        },
      ],
    }),
  );
  write(path.join(pack, "layouts", "glass.svg"), "<svg/>");
  write(path.join(pack, "themes", "glass.json"), JSON.stringify({ name: "glass" }));
  write(
    path.join(pack, "keys.fragment.json"),
    JSON.stringify({
      $comment: "fixture",
      global: { "ctrl-space c": "tab.new", "ctrl-space N": { command: "space.new", args: { folder: "" } } },
      "layout:glass": { "alt-1": "pane.focus" },
    }),
  );

  makeBin(bin, true);
  write(path.join(bin, "herdr-app"), `#!/bin/sh\ncase "$1" in\n  --version) echo "herdr-app 0.1.18" ;;\n  check) echo "$@" >> "${log}" ;;\nesac\n`, 0o755);
  write(path.join(bin, "tool-a"), "#!/bin/sh\necho tool-a 1.0.0\n", 0o755);
  return { tmp, pack, app, bin, log };
}

function run(f, args, { path: pathEnv = f.bin, env = {} } = {}) {
  const r = spawnSync(process.execPath, [path.join(f.pack, "scripts", "install.mjs"), ...args, "--app-home", f.app], {
    encoding: "utf8",
    env: { PATH: pathEnv, HOME: f.tmp, ...env },
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

function dump(dir) {
  const out = {};
  const walk = (d) => {
    for (const n of fs.readdirSync(d).sort()) {
      const p = path.join(d, n);
      const l = fs.lstatSync(p);
      const rel = path.relative(dir, p);
      if (l.isSymbolicLink()) out[rel] = `-> ${fs.readlinkSync(p)}`;
      else if (l.isDirectory()) {
        out[rel] = "dir";
        walk(p);
      } else out[rel] = `${fs.readFileSync(p, "utf8")}@${l.mtimeMs}`;
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

const read = (...p) => fs.readFileSync(path.join(...p), "utf8");
const stampHelper = (f) => {
  write(path.join(f.app, "mods", "branch-pr", "bin", "herdr-pr"), "#!/bin/sh\n", 0o755);
  write(path.join(f.app, "mods", "branch-pr", "bin", ".herdr-pr.rev"), `${COMMIT}\n`);
};
const addAgentResume = (f) => {
  write(path.join(f.pack, "mods", "agent-resume", "mod.json"), JSON.stringify({ place: "none", title: "Agent resume" }));
  write(path.join(f.pack, "mods", "agent-resume", "main.js"), "// agent-resume\n");
  write(
    path.join(f.pack, "mods", "agent-resume", "headless", "agent-resume.sh"),
    "#!/bin/bash\n# fixture resume script\nexit 0\n",
    0o755,
  );
};

// ---- overlays --------------------------------------------------------------

function linuxOnly(t) {
  if (process.platform === "linux") return true;
  t.skip("overlays are read from overlays/<platform>.json");
  return false;
}

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const k of ["children", "floating"]) {
    if (!Array.isArray(node[k])) continue;
    for (const child of node[k]) {
      const hit = findNode(child, id);
      if (hit) return hit;
    }
  }
  return null;
}

const LINUX_OVERLAY = {
  $comment: "fixture",
  glass: {
    root: { background: { gradient: ["#2b3550b3", "#3a2b45b3"] }, colors: { background: "#0a0c148c", chrome: "#ffffff0f" } },
    main: { content: { pane: { background: "background" } } },
    panel: { background: null },
  },
};

const overlay = (f, obj) => write(path.join(f.pack, "overlays", "linux.json"), JSON.stringify(obj));

test("default check reports installs and writes nothing", (t) => {
  const f = build(t);
  const r = run(f, []);
  assert.equal(r.status, 1);
  assert.match(r.out, /install\s+mods\/alpha/);
  assert.equal(fs.existsSync(f.app), false);

  const keys = '{"mine":{"a":"b"}}\n';
  write(path.join(f.app, "keys.json"), keys);
  run(f, []);
  assert.equal(read(f.app, "keys.json"), keys);
  assert.deepEqual(fs.readdirSync(f.app), ["keys.json"]);
});

test("apply installs everything; a second apply changes nothing", (t) => {
  const f = build(t);
  const first = run(f, ["--apply"]);
  assert.equal(first.status, 1, "helper cannot build without go");
  for (const p of ["mods/alpha/main.js", "mods/insights/main.js", "layouts/glass.json", "layouts/glass.svg", "themes/glass.json", "keys.json"]) {
    assert.ok(fs.existsSync(path.join(f.app, p)), p);
  }
  const manifest = JSON.parse(read(f.app, ".herdr-glass.json"));
  assert.equal(manifest.root, f.pack);
  assert.ok(manifest.items["mods/alpha"].files["main.js"]);
  assert.ok(manifest.items["layouts/glass.json"].sha256);
  assert.equal(JSON.parse(read(f.app, "keys.json")).global["ctrl-space c"], "tab.new");
  assert.deepEqual(JSON.parse(read(f.app, "mods/insights/runtime.json")), { node: path.join(f.bin, "node") });
  const calls = read(f.log).trim().split("\n").sort();
  assert.deepEqual(calls, ["alpha", "branch-pr", "insights"].map((m) => `check ${path.join(f.app, "mods", m)}`));

  stampHelper(f);
  const before = dump(f.app);
  const second = run(f, ["--apply"]);
  assert.equal(second.status, 0, second.out);
  assert.deepEqual(dump(f.app), before);
  assert.equal(read(f.log).trim().split("\n").length, 3);
});

test("agent-resume headless systemd units: check reports, apply installs and enables, repeat is ok", (t) => {
  if (process.platform !== "linux") return t.skip("systemd user units are Linux only");
  const f = build(t);
  addAgentResume(f);
  const scLog = path.join(f.tmp, "systemctl.log");
  write(path.join(f.bin, "systemctl"), `#!/bin/sh\necho "$*" >> "${scLog}"\n`, 0o755);
  const unitDir = path.join(f.tmp, ".config", "systemd", "user");
  const service = path.join(unitDir, "herdr-glass-agent-resume.service");
  const pathUnit = path.join(unitDir, "herdr-glass-agent-resume.path");
  const script = path.join(f.app, "mods", "agent-resume", "headless", "agent-resume.sh");

  const check = run(f, []);
  assert.equal(check.status, 1);
  assert.match(check.out, /install\s+systemd\/user\/herdr-glass-agent-resume\.service/);
  assert.match(check.out, /install\s+systemd\/user\/herdr-glass-agent-resume\.path/);
  assert.equal(fs.existsSync(unitDir), false);
  assert.equal(fs.existsSync(scLog), false);

  const applied = run(f, ["--apply"]);
  assert.match(applied.out, /install\s+systemd\/user\/herdr-glass-agent-resume\.service/);
  assert.match(applied.out, /install\s+systemd\/user\/herdr-glass-agent-resume\.path/);
  assert.equal(fs.statSync(service).mode & 0o777, 0o644);
  assert.equal(fs.statSync(pathUnit).mode & 0o777, 0o644);
  assert.equal(fs.statSync(script).mode & 0o777, 0o755);
  const svc = read(service);
  assert.match(svc, /^\[Unit\]\nDescription=Resume Claude sessions/m);
  assert.ok(svc.includes(`ConditionPathExists=${script}`));
  assert.match(svc, /^Type=oneshot$/m);
  assert.match(svc, /^Environment="PATH=%h\/\.local\/bin:\/usr\/local\/bin:\/usr\/bin:\/bin"$/m);
  assert.ok(svc.includes(`ExecStart="${script}"`));
  assert.match(svc, /^NoNewPrivileges=true$/m);
  const pathText = read(pathUnit);
  assert.match(pathText, /^PathModified=%h\/\.local\/state\/herdr-core\/default\/core\.lock$/m);
  assert.match(pathText, /^Unit=herdr-glass-agent-resume\.service$/m);
  assert.match(pathText, /^WantedBy=default\.target$/m);
  assert.deepEqual(read(scLog).trim().split("\n"), [
    "--user daemon-reload",
    "--user enable --now herdr-glass-agent-resume.path",
  ]);
  assert.doesNotMatch(applied.out, /failed\s+systemd\//);

  stampHelper(f);
  const beforeConfig = dump(path.join(f.tmp, ".config"));
  const beforeApp = dump(f.app);
  const second = run(f, ["--apply"]);
  assert.equal(second.status, 0, second.out);
  assert.match(second.out, /ok\s+systemd\/user\/herdr-glass-agent-resume\.service/);
  assert.match(second.out, /ok\s+systemd\/user\/herdr-glass-agent-resume\.path/);
  assert.doesNotMatch(second.out, /^ +(install|update) /m);
  assert.deepEqual(dump(path.join(f.tmp, ".config")), beforeConfig);
  assert.deepEqual(dump(f.app), beforeApp);
  assert.equal(read(scLog).trim().split("\n").length, 2);
});

test("agent-resume headless units warn without systemctl and still install files", (t) => {
  if (process.platform !== "linux") return t.skip("systemd user units are Linux only");
  const f = build(t);
  addAgentResume(f);
  const unitDir = path.join(f.tmp, ".config", "systemd", "user");
  const r = run(f, ["--apply"]);
  assert.match(r.out, /warn\s+systemctl not found on PATH/);
  assert.equal(fs.existsSync(path.join(unitDir, "herdr-glass-agent-resume.service")), true);
  assert.equal(fs.existsSync(path.join(unitDir, "herdr-glass-agent-resume.path")), true);
  assert.doesNotMatch(r.out, /failed\s+systemd\//);
});

const addQuotaResume = (f) => {
  write(path.join(f.pack, "mods", "quota-resume", "mod.json"), JSON.stringify({ place: "none", title: "Quota resume" }));
  write(path.join(f.pack, "mods", "quota-resume", "main.js"), "// quota-resume\n");
  write(path.join(f.pack, "mods", "quota-resume", "headless", "quota-resume.mjs"), "// fixture runner\n");
};

test("quota-resume headless unit: written, never enabled or started, restarted only when its code changes", (t) => {
  if (process.platform !== "linux") return t.skip("systemd user units are Linux only");
  const f = build(t);
  addQuotaResume(f);
  const scLog = path.join(f.tmp, "systemctl.log");
  // is-enabled answers "not enabled"; everything else succeeds.
  write(
    path.join(f.bin, "systemctl"),
    `#!/bin/sh\necho "$*" >> "${scLog}"\ncase "$*" in *is-enabled*) exit 1 ;; esac\n`,
    0o755,
  );
  const unitDir = path.join(f.tmp, ".config", "systemd", "user");
  const unit = path.join(unitDir, "herdr-glass-quota-resume.service");
  const script = path.join(f.app, "mods", "quota-resume", "headless", "quota-resume.mjs");
  const calls = () => (fs.existsSync(scLog) ? read(scLog).trim().split("\n") : []);
  const mutating = () => calls().filter((c) => !/is-enabled/.test(c));

  const check = run(f, []);
  assert.equal(check.status, 1);
  assert.match(check.out, /install\s+systemd\/user\/herdr-glass-quota-resume\.service/);
  assert.match(check.out, /warn\s+herdr-glass-quota-resume\.service is off; enable it with: systemctl --user enable --now herdr-glass-quota-resume\.service/);
  assert.equal(fs.existsSync(unitDir), false);
  assert.deepEqual(mutating(), []);

  const applied = run(f, ["--apply"]);
  assert.match(applied.out, /install\s+systemd\/user\/herdr-glass-quota-resume\.service/);
  assert.match(applied.out, /warn\s+herdr-glass-quota-resume\.service is off; enable it with: systemctl --user enable --now herdr-glass-quota-resume\.service/);
  assert.equal(fs.statSync(unit).mode & 0o777, 0o644);
  const text = read(unit);
  assert.ok(text.includes(`ConditionPathExists=${script}`));
  assert.match(text, /^Type=simple$/m);
  assert.ok(text.includes(`ExecStart="${path.join(f.bin, "node")}" "${script}"`), text);
  assert.match(text, /^Environment="PATH=[^"]*"$/m);
  assert.ok(text.split("\n").find((l) => l.startsWith("Environment=")).includes(`PATH=${f.bin}:%h/.local/bin:/usr/local/bin:/usr/bin:/bin`));
  assert.match(text, /^Restart=on-failure$/m);
  assert.match(text, /^RestartSec=30$/m);
  assert.match(text, /^NoNewPrivileges=true$/m);
  assert.match(text, /^WantedBy=default\.target$/m);
  assert.deepEqual(mutating(), ["--user daemon-reload", "--user try-restart herdr-glass-quota-resume.service"]);
  assert.doesNotMatch(applied.out, /failed\s+systemd\//);
  assert.equal(
    calls().some((c) => /\b(enable|start|reenable|link)\b/.test(c.replace("try-restart", "")) && !/is-enabled/.test(c)),
    false,
    "the opt-in service is never enabled or started by the installer",
  );

  stampHelper(f);
  const second = run(f, ["--apply"]);
  assert.equal(second.status, 0, second.out);
  assert.match(second.out, /ok\s+systemd\/user\/herdr-glass-quota-resume\.service/);
  assert.deepEqual(mutating(), ["--user daemon-reload", "--user try-restart herdr-glass-quota-resume.service"], "nothing changed, nothing restarted");

  // New runner code in the pack: the unit is unchanged but a running service must pick the code up.
  write(path.join(f.pack, "mods", "quota-resume", "headless", "quota-resume.mjs"), "// fixture runner v2\n");
  const third = run(f, ["--apply"]);
  assert.match(third.out, /update\s+mods\/quota-resume/);
  assert.deepEqual(mutating(), [
    "--user daemon-reload",
    "--user try-restart herdr-glass-quota-resume.service",
    "--user try-restart herdr-glass-quota-resume.service",
  ]);
});

test("quota-resume headless unit: no enable hint when it is already enabled, and no unit without the mod", (t) => {
  if (process.platform !== "linux") return t.skip("systemd user units are Linux only");
  const f = build(t);
  addQuotaResume(f);
  write(path.join(f.bin, "systemctl"), "#!/bin/sh\nexit 0\n", 0o755);
  const r = run(f, ["--apply"]);
  assert.doesNotMatch(r.out, /is off; enable it/);

  const g = build(t);
  write(path.join(g.bin, "systemctl"), "#!/bin/sh\nexit 0\n", 0o755);
  const none = run(g, ["--apply"]);
  assert.doesNotMatch(none.out, /quota-resume/);
  assert.equal(fs.existsSync(path.join(g.tmp, ".config", "systemd", "user", "herdr-glass-quota-resume.service")), false);
});

test("local edit survives a pack update and is reported", (t) => {
  const f = build(t);
  run(f, ["--apply"]);
  write(path.join(f.app, "mods", "alpha", "main.js"), "// mine\n");
  write(path.join(f.pack, "mods", "alpha", "main.js"), "// alpha v2\n");
  const r = run(f, ["--apply"]);
  assert.equal(r.status, 1);
  assert.match(r.out, /skip\s+mods\/alpha: edited locally: main\.js/);
  assert.equal(read(f.app, "mods/alpha/main.js"), "// mine\n");
});

test("a deleted owned layout is not reinstalled until copied back", (t) => {
  const f = build(t);
  run(f, ["--apply"]);
  stampHelper(f);
  fs.rmSync(path.join(f.app, "layouts", "glass.json"));
  const r = run(f, ["--apply"]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /removed\s+layouts\/glass\.json: deleted locally, left out/);
  assert.equal(fs.existsSync(path.join(f.app, "layouts", "glass.json")), false);
  assert.ok(fs.existsSync(path.join(f.app, "layouts", "glass.svg")));

  fs.copyFileSync(path.join(f.pack, "layouts", "glass.json"), path.join(f.app, "layouts", "glass.json"));
  assert.match(run(f, ["--apply"]).out, /ok\s+layouts\/glass\.json/);
});

test("an unreadable layouts path is a failure, not a deletion", (t) => {
  const f = build(t);
  run(f, ["--apply"]);
  fs.rmSync(path.join(f.app, "layouts"), { recursive: true });
  write(path.join(f.app, "layouts"), "not a folder\n");
  const r = run(f, ["--apply"]);
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.out, /removed\s+layouts\//);
  assert.match(r.out, /failed\s+layouts\/glass\.json/);
});

test("unedited owned mod is updated, new files added, dropped files removed", (t) => {
  const f = build(t);
  write(path.join(f.pack, "mods", "alpha", "old.js"), "old\n");
  run(f, ["--apply"]);
  assert.ok(fs.existsSync(path.join(f.app, "mods/alpha/old.js")));
  write(path.join(f.pack, "mods", "alpha", "main.js"), "// alpha v2\n");
  write(path.join(f.pack, "mods", "alpha", "lib", "new.js"), "new\n");
  fs.rmSync(path.join(f.pack, "mods", "alpha", "old.js"));
  const r = run(f, ["--apply"]);
  assert.match(r.out, /update\s+mods\/alpha/);
  assert.equal(read(f.app, "mods/alpha/main.js"), "// alpha v2\n");
  assert.equal(read(f.app, "mods/alpha/lib/new.js"), "new\n");
  assert.equal(fs.existsSync(path.join(f.app, "mods/alpha/old.js")), false);
});

test("foreign mod with other content is left alone and reported", (t) => {
  const f = build(t);
  write(path.join(f.app, "mods", "alpha", "main.js"), "// foreign\n");
  const r = run(f, ["--apply"]);
  assert.equal(r.status, 1);
  assert.match(r.out, /skip\s+mods\/alpha: not installed by herdr-glass/);
  assert.equal(read(f.app, "mods/alpha/main.js"), "// foreign\n");
  assert.deepEqual(fs.readdirSync(path.join(f.app, "mods", "alpha")), ["main.js"]);
});

test("items listed in installed.json are never written", (t) => {
  const f = build(t);
  write(path.join(f.app, "installed.json"), JSON.stringify({ alpha: {}, "layout:glass": {} }));
  const r = run(f, ["--apply"]);
  assert.match(r.out, /shipped by Herdr/);
  assert.equal(fs.existsSync(path.join(f.app, "mods", "alpha")), false);
  assert.equal(fs.existsSync(path.join(f.app, "layouts", "glass.json")), false);
  assert.equal(fs.existsSync(path.join(f.app, "layouts", "glass.svg")), false);
  assert.ok(fs.existsSync(path.join(f.app, "themes", "glass.json")));
});

test("keys merge is add-only, backs up, and compares objects deeply", (t) => {
  const f = build(t);
  const original = {
    global: { "ctrl-space c": "other", "ctrl-space N": { args: { folder: "" }, command: "space.new" }, mine: "x" },
    custom: { a: "b" },
  };
  write(path.join(f.app, "keys.json"), JSON.stringify(original));
  const r = run(f, ["--apply"]);
  assert.match(r.out, /conflict\s+keys\.json \[global\] ctrl-space c: yours "other", pack "tab\.new"/);
  assert.doesNotMatch(r.out, /conflict.*ctrl-space N/);
  const keys = JSON.parse(read(f.app, "keys.json"));
  assert.equal(keys.global["ctrl-space c"], "other");
  assert.equal(keys.global.mine, "x");
  assert.deepEqual(keys.global["ctrl-space N"], original.global["ctrl-space N"]);
  assert.deepEqual(keys.custom, { a: "b" });
  assert.deepEqual(keys["layout:glass"], { "alt-1": "pane.focus" });
  assert.equal(keys.$comment, undefined);
  const backups = fs.readdirSync(f.app).filter((n) => /^keys\.json\.bak-herdr-glass-\d{14}$/.test(n));
  assert.equal(backups.length, 1);
  assert.deepEqual(JSON.parse(read(f.app, backups[0])), original);
});

test("keys.json that does not parse is left alone", (t) => {
  const f = build(t);
  write(path.join(f.app, "keys.json"), "{ nope");
  const r = run(f, ["--apply"]);
  assert.equal(r.status, 1);
  assert.match(r.out, /failed\s+keys\.json does not parse/);
  assert.equal(read(f.app, "keys.json"), "{ nope");
});

test("--link makes mods symlinks, is idempotent, and replaces identical copies", (t) => {
  const f = build(t);
  run(f, ["--apply"]);
  assert.equal(fs.lstatSync(path.join(f.app, "mods", "alpha")).isDirectory(), true);
  run(f, ["--apply", "--link"]);
  for (const m of ["alpha", "insights", "branch-pr"]) {
    const p = path.join(f.app, "mods", m);
    assert.equal(fs.lstatSync(p).isSymbolicLink(), true, m);
    assert.equal(fs.readlinkSync(p), path.join(f.pack, "mods", m));
  }
  assert.equal(fs.lstatSync(path.join(f.app, "layouts", "glass.json")).isSymbolicLink(), false);
  const before = dump(f.app);
  const again = run(f, ["--apply", "--link"]);
  assert.doesNotMatch(again.out, /^ +(install|update) /m);
  assert.deepEqual(dump(f.app), before);
});

test("helper without go is reported missing and nothing is fetched", (t) => {
  const f = build(t);
  const r = run(f, []);
  assert.equal(r.status, 1);
  assert.match(r.out, /missing\s+branch-pr: needs go/);
  const a = run(f, ["--apply"]);
  assert.match(a.out, /missing\s+branch-pr: needs go/);
  assert.equal(fs.existsSync(path.join(f.app, "mods", "branch-pr", "bin")), false);
});

test("--yes installs a missing program through the system package manager", (t) => {
  const f = build(t);
  fs.rmSync(path.join(f.bin, "tool-a"));
  const create = `printf '#!/bin/sh\\necho tool-a 1.0.0\\n' > "${path.join(f.bin, "tool-a")}"\nchmod +x "${path.join(f.bin, "tool-a")}"\n`;
  let expected;
  if (process.platform === "darwin") {
    write(path.join(f.bin, "brew"), `#!/bin/sh\necho "brew $@" >> "${f.log}.pm"\n${create}`, 0o755);
    expected = "brew install tool-a";
  } else {
    write(path.join(f.bin, "pacman"), `#!/bin/sh\necho "pacman $@" >> "${f.log}.pm"\n${create}`, 0o755);
    write(path.join(f.bin, "sudo"), '#!/bin/sh\nexec "$@"\n', 0o755);
    expected = "pacman -S --needed --noconfirm tool-a";
  }
  const r = run(f, ["--yes"]);
  assert.equal(read(`${f.log}.pm`).trim(), expected);
  const [first, final] = r.out.split("Report after installing programs");
  assert.match(first, /missing\s+tool-a/);
  assert.match(final, /ok\s+tool-a/);
});

test("layout referencing a mod outside the pack warns", (t) => {
  const f = build(t);
  assert.match(run(f, []).out, /warn\s+installed\.json not found/);
  write(path.join(f.app, "installed.json"), JSON.stringify({ agents: {} }));
  const r = run(f, []);
  assert.match(r.out, /warn\s+layouts\/glass\.json needs mod nope/);
  assert.doesNotMatch(r.out, /needs mod alpha/);
});

test("unknown option exits 2", (t) => {
  const f = build(t);
  const r = run(f, ["--bogus"]);
  assert.equal(r.status, 2);
  assert.match(r.err, /Unknown option: --bogus/);
  assert.match(r.err, /Usage:/);
});

test("install.sh runs the report, and explains when node is missing", (t) => {
  const f = build(t);
  const direct = run(f, ["--check"]);
  const viaSh = spawnSync("/bin/sh", [path.join(f.pack, "scripts", "install.sh"), "--check", "--app-home", f.app], {
    encoding: "utf8",
    env: { PATH: f.bin, HOME: f.tmp },
  });
  assert.equal(viaSh.status, 1);
  assert.equal(viaSh.stdout, direct.out);

  const bare = path.join(f.tmp, "bare");
  makeBin(bare, false);
  const noNode = spawnSync("/bin/sh", [path.join(f.pack, "scripts", "install.sh"), "--check"], {
    encoding: "utf8",
    env: { PATH: bare, HOME: f.tmp },
  });
  assert.equal(noNode.status, 1);
  assert.match(noNode.stderr, /Node\.js 22\.15\+ is required.*https:\/\/nodejs\.org/);
});

const editReq = (f, fn) => {
  const file = path.join(f.pack, "requirements.json");
  const req = JSON.parse(fs.readFileSync(file, "utf8"));
  fn(req);
  fs.writeFileSync(file, JSON.stringify(req));
};

function fakeGitAndGo(f, goBody) {
  fs.rmSync(path.join(f.bin, "git"));
  write(
    path.join(f.bin, "git"),
    `#!/bin/sh\necho "$1 GIT_DIR=\${GIT_DIR-unset} CA=\${GIT_SSL_CAINFO-unset}" >> "${f.log}.git"\n[ "$1" = checkout ] && mkdir -p branch-pr/helper\nexit 0\n`,
    0o755,
  );
  write(path.join(f.bin, "go"), `#!/bin/sh\n${goBody}\n`, 0o755);
}

test("helper builds with a clean git env, stamps it, and cleans up on failure", (t) => {
  const f = build(t);
  const binDir = path.join(f.app, "mods", "branch-pr", "bin");
  fakeGitAndGo(f, 'echo boom >&2; exit 1');
  const bad = run(f, ["--apply"], { env: { GIT_DIR: "/nonexistent", GIT_SSL_CAINFO: "/ca.pem" } });
  assert.match(bad.out, /failed\s+branch-pr: .*boom/);
  assert.deepEqual(fs.existsSync(binDir) ? fs.readdirSync(binDir) : [], []);

  fakeGitAndGo(f, `printf '#!/bin/sh\\n' > "$3"; chmod +x "$3"`);
  const ok = run(f, ["--apply"], { env: { GIT_DIR: "/nonexistent", GIT_SSL_CAINFO: "/ca.pem" } });
  assert.equal(ok.status, 0, ok.out);
  assert.ok(fs.existsSync(path.join(binDir, "herdr-pr")));
  assert.equal(read(binDir, ".herdr-pr.rev"), `${COMMIT}\n`);
  const gitLog = read(`${f.log}.git`).trim().split("\n");
  assert.ok(gitLog.length >= 3);
  assert.ok(gitLog.every((l) => l.endsWith("GIT_DIR=unset CA=/ca.pem")), gitLog.join("\n"));
});

test("keys.json symlink and mode survive the merge", (t) => {
  const f = build(t);
  const real = path.join(f.tmp, "real-keys.json");
  write(real, '{"mine":{"a":"b"}}\n', 0o600);
  fs.mkdirSync(f.app, { recursive: true });
  fs.symlinkSync(real, path.join(f.app, "keys.json"));
  run(f, ["--apply"]);
  assert.equal(fs.lstatSync(path.join(f.app, "keys.json")).isSymbolicLink(), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(real, "utf8"))["layout:glass"], { "alt-1": "pane.focus" });
  assert.equal(fs.statSync(real).mode & 0o777, 0o600);
});

test("keys.json linked into a read-only dir fails that step, not the run", (t) => {
  if (process.getuid?.() === 0) return t.skip("root ignores directory permissions");
  const f = build(t);
  const ro = path.join(f.tmp, "ro");
  write(path.join(ro, "keys.json"), "{}\n");
  fs.chmodSync(ro, 0o555);
  fs.mkdirSync(f.app, { recursive: true });
  fs.symlinkSync(path.join(ro, "keys.json"), path.join(f.app, "keys.json"));
  const r = run(f, ["--apply"]);
  fs.chmodSync(ro, 0o755);
  assert.match(r.out, /failed\s+keys\.json: EACCES/);
  assert.ok(fs.existsSync(path.join(f.app, ".herdr-glass.json")));
});

test("script installer does not run a failed download", (t) => {
  const f = build(t);
  editReq(f, (r) => {
    r.programs["tool-s"] = { why: "Script tool.", required: true, install: { script: "https://example.invalid/install", env: { K: "V" } } };
  });
  write(path.join(f.bin, "curl"), "#!/bin/sh\nexit 22\n", 0o755);
  write(path.join(f.bin, "bash"), `#!/bin/sh\necho "$K $@" >> "${f.log}.bash"\n`, 0o755);
  const bad = run(f, ["--yes"]);
  assert.match(bad.out, /failed\s+tool-s: installer exited 22/);
  assert.equal(fs.existsSync(`${f.log}.bash`), false);

  write(path.join(f.bin, "curl"), '#!/bin/sh\necho "#!/bin/sh" > "$4"\n', 0o755);
  run(f, ["--yes"]);
  assert.match(read(`${f.log}.bash`), /^V /);
});

test("dangling symlink inside an installed mod is reported, not a crash", (t) => {
  const f = build(t);
  run(f, ["--apply"]);
  fs.symlinkSync("nowhere", path.join(f.app, "mods", "alpha", "dangling"));
  const r = run(f, ["--check"]);
  assert.equal(r.status, 1);
  assert.equal(r.err, "");
  assert.match(r.out, /skip\s+mods\/alpha: edited locally: dangling/);
});

test("one item failing to copy does not stop the rest or the manifest", (t) => {
  if (process.getuid?.() === 0) return t.skip("root ignores directory permissions");
  const f = build(t);
  write(path.join(f.pack, "mods", "alpha", "sub", "x.js"), "v1\n");
  run(f, ["--apply"]);
  const before = JSON.parse(read(f.app, ".herdr-glass.json"));
  write(path.join(f.pack, "mods", "alpha", "sub", "x.js"), "v2\n");
  write(path.join(f.pack, "mods", "insights", "main.js"), "// insights v2\n");
  const sub = path.join(f.app, "mods", "alpha", "sub");
  fs.chmodSync(sub, 0o555);
  let r;
  try {
    r = run(f, ["--apply"]);
  } finally {
    fs.chmodSync(sub, 0o755);
  }
  assert.match(r.out, /failed\s+mods\/alpha: /);
  assert.equal(r.status, 1);
  assert.equal(read(f.app, "mods/insights/main.js"), "// insights v2\n");
  assert.deepEqual(fs.readdirSync(sub), ["x.js"]);
  const after = JSON.parse(read(f.app, ".herdr-glass.json"));
  assert.deepEqual(after.items["mods/alpha"], before.items["mods/alpha"]);
  assert.notDeepEqual(after.items["mods/insights"], before.items["mods/insights"]);
});

test("an unreadable file in an installed mod fails that item, not the run", (t) => {
  if (process.getuid?.() === 0) return t.skip("root ignores file permissions");
  const f = build(t);
  write(path.join(f.pack, "mods", "alpha", "y.js"), "y\n");
  run(f, ["--apply"]);
  write(path.join(f.pack, "mods", "insights", "main.js"), "// insights v2\n");
  const y = path.join(f.app, "mods", "alpha", "y.js");
  fs.chmodSync(y, 0o000);
  let r;
  try {
    r = run(f, ["--apply"]);
  } finally {
    fs.chmodSync(y, 0o644);
  }
  assert.match(r.out, /failed\s+mods\/alpha: EACCES/);
  assert.equal(r.status, 1);
  assert.equal(read(f.app, "mods/insights/main.js"), "// insights v2\n");
  assert.ok(fs.existsSync(path.join(f.app, ".herdr-glass.json")));
});

test("a copy that fails partway is recorded, so the next run finishes it", (t) => {
  const f = build(t);
  // The temp name of an over-long file name exceeds the limit, so only that copy fails.
  const long = `${"x".repeat(250)}.js`;
  write(path.join(f.pack, "mods", "alpha", "a.js"), "a\n");
  write(path.join(f.pack, "mods", "alpha", long), "b\n");
  const one = run(f, ["--apply"]);
  assert.match(one.out, /failed\s+mods\/alpha: /);
  fs.renameSync(path.join(f.pack, "mods", "alpha", long), path.join(f.pack, "mods", "alpha", "b.js"));
  run(f, ["--apply"]);
  assert.equal(read(f.app, "mods/alpha/b.js"), "b\n");
  const three = run(f, ["--apply"]);
  assert.doesNotMatch(three.out, /^ +(skip|failed) /m);
  assert.match(three.out, /ok\s+mods\/alpha/);
});

test("a symlink inside a pack mod is installed as a symlink and stays ok", (t) => {
  const f = build(t);
  write(path.join(f.pack, "mods", "alpha", "a.js"), "a\n");
  fs.symlinkSync("a.js", path.join(f.pack, "mods", "alpha", "c"));
  run(f, ["--apply"]);
  const two = run(f, ["--apply"]);
  assert.match(two.out, /ok\s+mods\/alpha/);
  assert.doesNotMatch(two.out, /^ +skip /m);
  assert.equal(fs.readlinkSync(path.join(f.app, "mods", "alpha", "c")), "a.js");
});

test("stale mod dir without mod.json and main.js is ignored on install, check, and layoutRefs", (t) => {
  const f = build(t);
  write(path.join(f.pack, "mods", "retired-mod", "gpui-kit.d.ts"), "// generated\n");
  write(path.join(f.pack, "mods", "retired-mod", "jsconfig.json"), "{}\n");
  write(
    path.join(f.pack, "layouts", "retired.json"),
    JSON.stringify({ id: "root", children: [{ id: "r", type: "block", content: { mod: "retired-mod" } }] }),
  );
  write(path.join(f.app, "installed.json"), JSON.stringify({ agents: {} }));

  const runSh = (args) =>
    spawnSync("/bin/sh", [path.join(f.pack, "scripts", "install.sh"), ...args, "--app-home", f.app], {
      encoding: "utf8",
      env: { PATH: f.bin, HOME: f.tmp },
    });

  const applied = runSh(["--apply", "--link", "--no-keys"]);
  assert.equal(fs.existsSync(path.join(f.app, "mods", "retired-mod")), false);
  assert.doesNotMatch(applied.stdout, /mods\/retired-mod/);
  const calls = read(f.log).trim().split("\n").sort();
  assert.deepEqual(calls, ["alpha", "branch-pr", "insights"].map((m) => `check ${path.join(f.app, "mods", m)}`));
  assert.match(applied.stdout, /warn\s+layouts\/retired\.json needs mod retired-mod/);

  stampHelper(f);
  const checked = runSh(["--check", "--link", "--no-keys"]);
  assert.equal(checked.status, 0, checked.stdout);
  assert.equal(fs.existsSync(path.join(f.app, "mods", "retired-mod")), false);
  assert.doesNotMatch(checked.stdout, /mods\/retired-mod/);
  assert.match(checked.stdout, /warn\s+layouts\/retired\.json needs mod retired-mod/);

  // Even a leftover symlink in app/mods pointing to a stale pack dir does not count as an available mod.
  fs.symlinkSync(path.join(f.pack, "mods", "retired-mod"), path.join(f.app, "mods", "retired-mod"));
  const withStaleLink = runSh(["--check", "--link", "--no-keys"]);
  assert.equal(withStaleLink.status, 0, withStaleLink.stdout);
  assert.doesNotMatch(withStaleLink.stdout, /mods\/retired-mod/);
  assert.match(withStaleLink.stdout, /warn\s+layouts\/retired\.json needs mod retired-mod/);
});

// ---- layout overlays -------------------------------------------------------

test("apply composes a layout with overlays/linux.json and changes only what it patches", (t) => {
  if (!linuxOnly(t)) return;
  const f = build(t);
  overlay(f, LINUX_OVERLAY);
  const r = run(f, ["--apply"]);
  assert.match(r.out, /install\s+layouts\/glass\.json \(overlays\/linux\.json\)/);

  const packLayout = JSON.parse(read(f.pack, "layouts", "glass.json"));
  const installed = JSON.parse(read(f.app, "layouts", "glass.json"));
  assert.deepEqual(installed.background.gradient, ["#2b3550b3", "#3a2b45b3"]);
  assert.equal(installed.background.angle, 135);
  assert.equal(installed.colors.background, "#0a0c148c");
  assert.equal(installed.colors.chrome, "#ffffff0f");
  assert.equal(findNode(installed, "main").content.pane.background, "background");
  assert.equal(findNode(installed, "panel").background, undefined);
  assert.equal(findNode(installed, "panel").radius, 10);
  assert.equal(read(f.app, "layouts", "glass.json"), `${JSON.stringify(installed, null, 2)}\n`);

  const strip = (layout) => {
    const copy = structuredClone(layout);
    delete copy.background.gradient;
    delete copy.colors.background;
    delete copy.colors.chrome;
    delete findNode(copy, "main").content.pane.background;
    delete findNode(copy, "panel").background;
    return copy;
  };
  assert.deepEqual(strip(installed), strip(packLayout));
});

test("without an overlays dir the installed layout is the pack file byte for byte", (t) => {
  const f = build(t);
  run(f, ["--apply"]);
  assert.equal(read(f.app, "layouts", "glass.json"), read(f.pack, "layouts", "glass.json"));
});

test("glass.local.json wins on the next apply and its removal restores the overlay", (t) => {
  if (!linuxOnly(t)) return;
  const f = build(t);
  overlay(f, LINUX_OVERLAY);
  run(f, ["--apply"]);
  assert.equal(JSON.parse(read(f.app, "layouts", "glass.json")).colors.background, "#0a0c148c");

  write(path.join(f.app, "glass.local.json"), JSON.stringify({ $comment: "mine", glass: { root: { colors: { background: "#11223344" } } } }));
  const r = run(f, ["--apply"]);
  assert.match(r.out, /layouts\/glass\.json \(overlays\/linux\.json, glass\.local\.json\)/);
  assert.equal(JSON.parse(read(f.app, "layouts", "glass.json")).colors.background, "#11223344");

  fs.rmSync(path.join(f.app, "glass.local.json"));
  run(f, ["--apply"]);
  assert.equal(JSON.parse(read(f.app, "layouts", "glass.json")).colors.background, "#0a0c148c");
  assert.match(run(f, ["--check"]).out, /ok\s+layouts\/glass\.json \(overlays\/linux\.json\)/);
});

test("an invalid glass.local.json fails once and leaves the installed layouts alone", (t) => {
  const f = build(t);
  overlay(f, LINUX_OVERLAY);
  run(f, ["--apply"]);
  const before = dump(path.join(f.app, "layouts"));

  write(path.join(f.app, "glass.local.json"), "{ nope");
  fs.rmSync(path.join(f.app, "themes", "glass.json"));
  const bad = run(f, ["--apply"]);
  assert.equal(bad.status, 1);
  assert.equal(bad.out.match(/failed\s+glass\.local\.json does not parse/g).length, 1);
  assert.deepEqual(dump(path.join(f.app, "layouts")), before);
  assert.ok(fs.existsSync(path.join(f.app, "themes", "glass.json")), "themes still install");

  write(path.join(f.app, "glass.local.json"), "[]");
  const notObject = run(f, ["--apply"]);
  assert.equal(notObject.status, 1);
  assert.equal(notObject.out.match(/failed\s+glass\.local\.json is not an object/g).length, 1);
  assert.deepEqual(dump(path.join(f.app, "layouts")), before);
});

test("an unknown layout name or node id warns and the rest still applies", (t) => {
  if (!linuxOnly(t)) return;
  const f = build(t);
  overlay(f, { glass: { root: { colors: { background: "#01020304" } }, ghost: { x: {} } }, "no-such-layout": { root: {} } });
  const r = run(f, ["--apply"]);
  assert.match(r.out, /warn\s+overlays\/linux\.json: no-such-layout is not a layout in the pack/);
  assert.match(r.out, /warn\s+overlays\/linux\.json: glass has no node ghost/);
  assert.equal(JSON.parse(read(f.app, "layouts", "glass.json")).colors.background, "#01020304");
});

test("an unowned installed layout identical to the pack file is adopted and composed", (t) => {
  if (!linuxOnly(t)) return;
  const f = build(t);
  overlay(f, LINUX_OVERLAY);
  write(path.join(f.app, "layouts", "glass.json"), read(f.pack, "layouts", "glass.json"));
  const r = run(f, ["--apply"]);
  assert.match(r.out, /update\s+layouts\/glass\.json \(overlays\/linux\.json\): adopted from the pack file/);
  assert.equal(JSON.parse(read(f.app, "layouts", "glass.json")).colors.background, "#0a0c148c");
});

test("a hand-edited installed layout stays skipped as edited locally with an overlay", (t) => {
  if (!linuxOnly(t)) return;
  const f = build(t);
  overlay(f, LINUX_OVERLAY);
  run(f, ["--apply"]);
  const mine = JSON.parse(read(f.app, "layouts", "glass.json"));
  mine.link_handlers.push("mine");
  write(path.join(f.app, "layouts", "glass.json"), `${JSON.stringify(mine, null, 2)}\n`);
  overlay(f, { glass: { root: { colors: { background: "#0a0c1499" } } } });
  const r = run(f, ["--apply"]);
  assert.match(r.out, /skip\s+layouts\/glass\.json: edited locally/);
  assert.deepEqual(JSON.parse(read(f.app, "layouts", "glass.json")).link_handlers, ["alpha", "mine"]);
});

test("a null patch deletes a key and button ids inside content are not patched", (t) => {
  if (!linuxOnly(t)) return;
  const f = build(t);
  overlay(f, { glass: { panel: { background: null, radius: 4 }, files: { label: "Patched" } } });
  const r = run(f, ["--apply"]);
  assert.match(r.out, /warn\s+overlays\/linux\.json: glass has no node files/);
  const installed = JSON.parse(read(f.app, "layouts", "glass.json"));
  const panel = findNode(installed, "panel");
  assert.equal(Object.hasOwn(panel, "background"), false);
  assert.equal(panel.radius, 4);
  assert.equal(findNode(installed, "main").content.props.buttons[0].label, "Files");
});

test("a __proto__ patch neither pollutes objects nor claims a foreign layout", (t) => {
  if (!linuxOnly(t)) return;
  const f = build(t);
  overlay(f, LINUX_OVERLAY);
  const foreign = '{"mine":true}\n';
  const hash = crypto.createHash("sha256").update(foreign).digest("hex");
  write(path.join(f.app, "layouts", "glass.json"), foreign);
  write(
    path.join(f.app, "glass.local.json"),
    `{"glass":{"root":{"__proto__":{"layouts/glass.json":{"type":"file","sha256":"${hash}"}},"constructor":{"prototype":{"polluted":{"a":1}}},"colors":{"background":"#0a0c1499"}}}}`,
  );
  const r = run(f, ["--apply"]);
  assert.match(r.out, /skip\s+layouts\/glass\.json: not installed by herdr-glass/);
  assert.equal(read(f.app, "layouts", "glass.json"), foreign);

  fs.rmSync(path.join(f.app, "layouts", "glass.json"));
  run(f, ["--apply"]);
  const text = read(f.app, "layouts", "glass.json");
  assert.doesNotMatch(text, /__proto__|"constructor"|"prototype"|polluted/);
  assert.equal(JSON.parse(text).colors.background, "#0a0c1499");
});

test("a glass.local.json that cannot be read fails once and leaves layouts alone", (t) => {
  const f = build(t);
  overlay(f, LINUX_OVERLAY);
  write(path.join(f.app, "glass.local.json"), JSON.stringify({ glass: { root: { colors: { background: "#11223344" } } } }));
  run(f, ["--apply"]);
  const before = read(f.app, "layouts", "glass.json");
  assert.match(before, /#11223344/);

  fs.rmSync(path.join(f.app, "glass.local.json"));
  fs.mkdirSync(path.join(f.app, "glass.local.json"));
  const r = run(f, ["--apply"]);
  assert.equal(r.status, 1);
  assert.equal(r.out.match(/failed\s+glass\.local\.json cannot be read/g).length, 1);
  assert.equal(read(f.app, "layouts", "glass.json"), before);
});
