const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const repo = path.resolve(__dirname, "..");
const lib = (name) => import(pathToFileURL(path.join(repo, "scripts", "lib", name)).href);
const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const SHA3 = "3".repeat(40);
const SHA4 = "4".repeat(40);

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "glass-prov-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ["mods/orig-one", "mods/helper-mod", "mods/fork-one", "mods/vendor-one", "layouts"]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  write(path.join(root, "mods/orig-one/mod.json"), "{}\n");
  write(path.join(root, "mods/helper-mod/mod.json"), "{}\n");
  write(path.join(root, "mods/fork-one/main.js"), "fork\n");
  write(path.join(root, "mods/vendor-one/main.js"), "vendor\n");
  write(path.join(root, "layouts/main.json"), JSON.stringify({ id: "root", children: [{ mod: "vendor-one" }] }));
  write(path.join(root, "sync/herdr-app.json"), JSON.stringify({
    schema: 1,
    herdrApp: { repo: "herdrdev/herdr-app", tag: "v0.1.21", commit: SHA1 },
    shippedLayouts: ["main"],
    shippedMods: ["defaults/mods/*"],
  }));
  write(path.join(root, "sync/forks.json"), JSON.stringify({
    schema: 1,
    forks: [{
      id: "fork-one",
      mod: "mods/fork-one",
      upstream: { repo: "example/fork", path: "mods/fork-one" },
      baseCommit: SHA2,
      license: "MIT",
      licenseDetail: "[license](./LICENSES/example-fork.txt)",
      notes: "Changed locally.",
    }],
  }));
  write(path.join(root, "sync/shipped-mod-map.json"), JSON.stringify({
    schema: 1,
    shipped: {
      files: { status: "replaced", replacedBy: ["vendor-one"], notes: "Uses vendor-one." },
      changes: { status: "used-as-is" },
      agents: { status: "not-used" },
    },
  }));
  write(path.join(root, "sync/dispositions.json"), JSON.stringify({ schema: 1, items: {} }));
  write(path.join(root, "vendor.json"), JSON.stringify([{
    repo: "example/vendor",
    commit: SHA3,
    license: "MIT",
    paths: { "mods/vendor-one": "mods/vendor-one" },
  }]));
  write(path.join(root, "requirements.json"), JSON.stringify({
    herdrApp: { minVersion: "0.1.16" },
    system: ["git"],
    programs: {},
    helpers: {
      helper1: {
        why: "Test helper.",
        mod: "helper-mod",
        repo: "example/helper",
        commit: SHA4,
        package: "helper",
        binary: "bin/hp",
        stamp: "bin/.hp.rev",
        needs: ["git"],
      },
    },
  }));
  write(path.join(root, "LICENSE"), "MIT\n");
  write(path.join(root, "NOTICE"), "example/vendor\nexample/helper\nexample/fork\n");
  write(path.join(root, "LICENSES/example-vendor.txt"), "MIT vendor\n");
  write(path.join(root, "LICENSES/example-helper.txt"), "MIT helper\n");
  write(path.join(root, "LICENSES/example-fork.txt"), "MIT fork\n");
  write(path.join(root, "PROVENANCE.md"), [
    "# Mod provenance", "", "Hand-written intro.", "",
    "## Original mods (MIT)", "", "<!-- generated:originals begin -->", "<!-- generated:originals end -->", "",
    "Hand-written third-party code table stays here.", "",
    "## Forks", "", "<!-- generated:forks begin -->", "<!-- generated:forks end -->", "",
    "## Vendored", "", "<!-- generated:vendored begin -->", "<!-- generated:vendored end -->", "",
    "## Helpers", "", "<!-- generated:helpers begin -->", "<!-- generated:helpers end -->", "",
    "## Layouts", "", "Hand-written layouts section.", "",
  ].join("\n"));
  return root;
}

async function preparedFixture(t) {
  const prov = await lib("provenance.mjs");
  const root = fixture(t);
  prov.updateProvenanceFile(root, { write: true });
  return { root, prov };
}

function hasCode(result, code) {
  return result.errors.some((error) => error.code === code);
}

test("manifest validation covers SHAs, required fields, fork paths and shipped-mod coverage", async (t) => {
  const { root, prov } = await preparedFixture(t);
  const ok = prov.validateManifests(root, { shippedModIds: ["files", "changes", "agents"] });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.ok, true);

  const missing = prov.validateManifests(root, { shippedModIds: ["files", "changes", "agents", "tabs"] });
  assert.equal(missing.ok, false);
  assert.ok(hasCode(missing, "missing.shipped-mod"));

  const appPath = path.join(root, "sync/herdr-app.json");
  const app = JSON.parse(fs.readFileSync(appPath, "utf8"));
  app.herdrApp.commit = "not-a-sha";
  app.shippedLayouts = [];
  fs.writeFileSync(appPath, JSON.stringify(app));
  const badApp = prov.validateManifests(root, { shippedModIds: ["files", "changes", "agents"] });
  assert.ok(hasCode(badApp, "manifest.herdr-app"));

  const forksPath = path.join(root, "sync/forks.json");
  const forks = JSON.parse(fs.readFileSync(forksPath, "utf8"));
  forks.forks[0].mod = "mods/missing-fork";
  forks.forks[0].baseCommit = "bad";
  forks.forks[0].notes = "";
  fs.writeFileSync(forksPath, JSON.stringify(forks));
  const badFork = prov.validateManifests(root, { shippedModIds: ["files", "changes", "agents"] });
  assert.ok(hasCode(badFork, "manifest.forks"));
  assert.ok(hasCode(badFork, "missing.fork-mod"));
});

test("duplicate and conflicting pins are rejected with both sources named", async (t) => {
  const { root, prov } = await preparedFixture(t);
  const vendorPath = path.join(root, "vendor.json");
  const vendor = JSON.parse(fs.readFileSync(vendorPath, "utf8"));
  vendor.push({
    repo: "example/vendor",
    commit: SHA4,
    license: "MIT",
    paths: { "mods/vendor-one": "mods/vendor-one" },
  });
  fs.writeFileSync(vendorPath, JSON.stringify(vendor));
  const dupDest = prov.validateManifests(root, { shippedModIds: ["files", "changes", "agents"] });
  assert.ok(hasCode(dupDest, "duplicate.pin"));
  assert.ok(dupDest.errors.some((e) => e.message.includes("mods/vendor-one") && e.message.includes("vendor")));

  // Same upstream source pinned to two commits is a conflicting pin.
  fs.mkdirSync(path.join(root, "mods/vendor-two"), { recursive: true });
  const conflict = [
    { repo: "example/vendor", commit: SHA3, license: "MIT", paths: { "mods/vendor-one": "mods/vendor-one" } },
    { repo: "example/vendor", commit: SHA4, license: "MIT", paths: { "mods/vendor-two": "mods/vendor-one" } },
  ];
  fs.writeFileSync(vendorPath, JSON.stringify(conflict));
  const conflictResult = prov.validateManifests(root, { shippedModIds: ["files", "changes", "agents"] });
  assert.ok(hasCode(conflictResult, "duplicate.pin"));
  assert.ok(conflictResult.errors.some((e) => e.message.includes("example/vendor:mods/vendor-one")));

  // A fork and a vendored mod claiming the same destination conflict.
  const forksPath = path.join(root, "sync/forks.json");
  const forks = JSON.parse(fs.readFileSync(forksPath, "utf8"));
  forks.forks.push({
    id: "fork-two",
    mod: "mods/vendor-one",
    upstream: { repo: "example/fork", path: "mods/fork-one" },
    baseCommit: SHA2,
    license: "MIT",
    notes: "Conflict.",
  });
  fs.writeFileSync(forksPath, JSON.stringify(forks));
  const forkConflict = prov.validateManifests(root, { shippedModIds: ["files", "changes", "agents"] });
  assert.ok(forkConflict.errors.some((e) => e.code === "duplicate.pin" && e.message.includes("fork fork-two") && e.message.includes("vendor")));
});

test("provenance model classifies every mod once and builds all generated tables", async (t) => {
  const { root, prov } = await preparedFixture(t);
  const result = prov.validateProvenance(root, { shippedModIds: ["files", "changes", "agents"] });
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
  const { model } = result;
  assert.deepEqual(model.originals.map((m) => m.id), ["helper-mod", "orig-one"]);
  assert.deepEqual(model.forks.map((f) => f.id), ["fork-one"]);
  assert.deepEqual(model.vendored.map((v) => v.repo), ["example/vendor"]);
  assert.deepEqual(model.helpers.map((h) => h.id), ["helper1"]);
  assert.deepEqual(model.vendored[0].mods.map((m) => m.id), ["vendor-one"]);

  const text = fs.readFileSync(path.join(root, "PROVENANCE.md"), "utf8");
  for (const needle of [
    "<!-- generated:originals begin -->", "`orig-one` | Original (MIT)",
    "<!-- generated:forks begin -->", "`fork-one` | `example/fork:mods/fork-one`",
    "<!-- generated:vendored begin -->", "`example/vendor` | `" + SHA3 + "`",
    "`vendor-one`*",
    "<!-- generated:helpers begin -->", "`helper1` | `helper-mod`",
    "Hand-written third-party code table stays here.",
    "## Layouts", "Hand-written layouts section.",
  ]) assert.ok(text.includes(needle), needle);
});

test("PROVENANCE drift and missing markers fail validation", async (t) => {
  const { root, prov } = await preparedFixture(t);
  const file = path.join(root, "PROVENANCE.md");
  const original = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, original.replace(SHA2, SHA3));
  const drift = prov.validateProvenance(root, { shippedModIds: ["files", "changes", "agents"] });
  assert.ok(hasCode(drift, "provenance.drift"));

  fs.writeFileSync(file, original.replace("<!-- generated:forks begin -->", ""));
  const missing = prov.validateProvenance(root, { shippedModIds: ["files", "changes", "agents"] });
  assert.ok(hasCode(missing, "provenance.missing-block"));
});

test("legal outputs require license files, linked license targets and NOTICE coverage", async (t) => {
  const { root, prov } = await preparedFixture(t);
  const base = { shippedModIds: ["files", "changes", "agents"] };

  fs.rmSync(path.join(root, "LICENSES/example-vendor.txt"));
  const noVendorLicense = prov.validateProvenance(root, base);
  assert.ok(hasCode(noVendorLicense, "legal.missing-license"));
  assert.ok(noVendorLicense.errors.some((e) => e.message.includes("example/vendor")));
  write(path.join(root, "LICENSES/example-vendor.txt"), "MIT vendor\n");

  // A commit-suffixed license file is accepted for shared upstream-license naming.
  fs.rmSync(path.join(root, "LICENSES/example-vendor.txt"));
  write(path.join(root, "LICENSES/example-vendor-3333333.txt"), "MIT vendor\n");
  assert.equal(prov.validateProvenance(root, base).ok, true);

  fs.rmSync(path.join(root, "LICENSES/example-fork.txt"));
  const badLink = prov.validateProvenance(root, base);
  assert.ok(hasCode(badLink, "legal.missing-link"));
  write(path.join(root, "LICENSES/example-fork.txt"), "MIT fork\n");

  write(path.join(root, "NOTICE"), "example/vendor\nexample/helper\n");
  const missingNotice = prov.validateProvenance(root, base);
  assert.ok(hasCode(missingNotice, "legal.notice-missing-repo"));
  assert.ok(missingNotice.errors.some((e) => e.message.includes("example/fork")));
});

test("repository manifests, fork inventory and provenance outputs validate", async () => {
  const prov = await lib("provenance.mjs");
  const shipped = [
    "agents", "changes", "confirm", "files", "help", "machine-add", "menu",
    "new-menu", "pane", "peek", "picker", "prompt", "sheet-pane", "sheet-side",
    "sheet-tabs", "spaces", "tabs", "terminals-bar", "terminals-pane", "toast",
    "win98", "workspace-chrome", "workspace-status", "worktree",
  ];
  const manifests = prov.validateManifests(repo, { shippedModIds: shipped });
  assert.deepEqual(manifests.errors, []);
  const result = prov.validateProvenance(repo, { shippedModIds: shipped });
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
  assert.equal(result.model.forks.length, 12);
  const railIds = result.model.forks.filter((f) => f.upstream.path === "better-sidebar/mods/better-sidebar").map((f) => f.id);
  assert.deepEqual(railIds, ["better-sidebar-rail", "rail-next"]);
  assert.equal(result.model.herdrApp.commit, "4e6c8b3b3a146925aeae9069d4c06d328c2c44a1");
});

test("vendor and helper deferrals are tolerated and validated", async (t) => {
  const { root, prov } = await preparedFixture(t);
  const base = { shippedModIds: ["files", "changes", "agents"] };
  const reqPath = path.join(root, "requirements.json");
  const req = JSON.parse(fs.readFileSync(reqPath, "utf8"));
  req.helpers.helper1.deferral = {
    reviewedCommit: SHA2, rationale: "Wait for next release", reviewer: "tester", reviewedAt: "2026-12-17",
  };
  fs.writeFileSync(reqPath, JSON.stringify(req));
  const vendorPath = path.join(root, "vendor.json");
  const vendor = JSON.parse(fs.readFileSync(vendorPath, "utf8"));
  vendor[0].deferral = { reviewedCommit: SHA2, rationale: "Hold update" };
  fs.writeFileSync(vendorPath, JSON.stringify(vendor));
  assert.equal(prov.validateProvenance(root, base).ok, true);

  req.helpers.helper1.deferral.reviewer = "";
  fs.writeFileSync(reqPath, JSON.stringify(req));
  const badHelper = prov.validateProvenance(root, base);
  assert.ok(hasCode(badHelper, "manifest.deferral"));

  req.helpers.helper1.deferral = { reviewedCommit: "bad", rationale: "" };
  fs.writeFileSync(reqPath, JSON.stringify(req));
  const badVendor = prov.validateProvenance(root, base);
  assert.ok(hasCode(badVendor, "manifest.deferral"));
});

test("provenance CLI checks and writes fixture roots with deterministic exit codes", async (t) => {
  const { root, prov } = await preparedFixture(t);
  const script = path.join(repo, "scripts", "lib", "provenance.mjs");
  const check = spawnSync(process.execPath, [script, "check", "--root", root, "--json"], { encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
  assert.deepEqual(JSON.parse(check.stdout), { ok: true, errors: [] });

  write(path.join(root, "PROVENANCE.md"), fs.readFileSync(path.join(root, "PROVENANCE.md"), "utf8").replace(SHA2, SHA3));
  const drift = spawnSync(process.execPath, [script, "check", "--root", root, "--json"], { encoding: "utf8" });
  assert.equal(drift.status, 1, drift.stderr);
  const parsed = JSON.parse(drift.stdout);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.errors.some((e) => e.code === "provenance.drift"));

  const badArg = spawnSync(process.execPath, [script, "check", "--root", root, "--bogus"], { encoding: "utf8" });
  assert.equal(badArg.status, 2);

  const written = spawnSync(process.execPath, [script, "write", "--root", root], { encoding: "utf8" });
  assert.equal(written.status, 0, written.stderr);
  assert.equal(prov.validateProvenance(root, { shippedModIds: ["files", "changes", "agents"] }).ok, true);
});
