#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SIGILS = {
  "folder-create": "+",
  "folder-update": "~",
  "prune": "-",
  "rename": "~",
  "file": "~",
  "refile": "?",
  "prefix": "?",
  "unfiled": "!",
};

function err(msg, code) { const e = new Error(msg); e.exitCode = code; return e; }

export function validateSpec(spec) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw err("spec must be an object", 1);
  if (!Array.isArray(spec.folders)) throw err("spec.folders is required and must be an array", 1);
  const seen = new Set();
  const folders = [];
  for (const f of spec.folders) {
    if (!f || typeof f !== "object" || Array.isArray(f)) throw err("each folder must be an object", 1);
    const allowed = new Set(["name", "prefix", "color", "match", "path"]);
    for (const k of Object.keys(f)) if (!allowed.has(k)) throw err(`unknown key "${k}" in folder spec`, 1);
    if (typeof f.name !== "string" || !f.name.trim()) throw err("folder.name is required", 1);
    const key = f.name.toLowerCase();
    if (seen.has(key)) throw err(`duplicate folder name "${f.name}"`, 1);
    seen.add(key);
    for (const opt of ["prefix", "color", "match", "path"]) {
      if (f[opt] !== undefined && typeof f[opt] !== "string") throw err(`folder.${opt} must be a string`, 1);
    }
    folders.push({ name: f.name, prefix: f.prefix, color: f.color, match: f.match, path: f.path });
  }
  const prefs = folders.map((f) => f.prefix).filter(Boolean);
  for (let i = 0; i < prefs.length; i++) {
    for (let j = i + 1; j < prefs.length; j++) {
      const a = prefs[i].toLowerCase();
      const b = prefs[j].toLowerCase();
      if (a.startsWith(b) || b.startsWith(a)) throw err(`overlapping prefixes "${prefs[i]}" and "${prefs[j]}"`, 1);
    }
  }
  return { folders };
}

function loadSpecFromFile(p) {
  let raw;
  try { raw = readFileSync(p, "utf8"); } catch (e) { throw err(`cannot read spec file: ${p}`, 1); }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (e) { throw err(`spec file is not valid JSON: ${p}`, 1); }
  return validateSpec(parsed);
}

export function rule(pattern) {
  // mods/space-folders-next/main.js:104
  const p = String(pattern ?? "").trim().replace(/\/+$/, "");
  if (!p) return null;
  const body = p.replace(/^~/, "\u0000").split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")
    .replace("\u0000", "(?:/home/[^/]+|/Users/[^/]+|/root)");
  return new RegExp(`${/^[/~]/.test(p) ? "^" : "(?:^|/)"}${body}(?:/|$)`);
}

function collects(f, path) {
  if (!path) return false;
  return String(f.match ?? "").split(",").some((p) => { const r = rule(p.trim()); return r ? r.test(path) : false; });
}

function localSpaces(lsData) { return (lsData?.spaces ?? []).filter((s) => s.machine === null); }
function findSpecFolder(spec, name) { return spec.folders.find((f) => f.name.toLowerCase() === String(name).toLowerCase()) || null; }
function findFileFolder(foldersData, name) { return (foldersData.list ?? []).find((f) => f.name.toLowerCase() === String(name).toLowerCase()) || null; }
function adoptedFolder(foldersData, specFolder) { return (foldersData.list ?? []).find((f) => f.name.toLowerCase() === specFolder.name.toLowerCase()) || null; }
function prefixMatch(spec, spaceName) {
  for (const f of spec.folders) {
    if (!f.prefix) continue;
    if (String(spaceName).toLowerCase().startsWith(f.prefix.toLowerCase())) return f;
  }
  return null;
}
function canonicalName(specFolder, spaceName) { return specFolder.prefix + String(spaceName).slice(specFolder.prefix.length); }
const KEEP_OUT = Symbol("kept-out");
function liveFolderId(foldersData, spaceId) {
  const id = (foldersData.of ?? {})[spaceId];
  if (id === undefined) return null;
  if (id === "") return KEEP_OUT;
  if (!(foldersData.list ?? []).some((f) => f.id === id)) return null;
  return id;
}
function folderHasPrefix(spec, folder) {
  if (!folder) return false;
  const sf = findSpecFolder(spec, folder.name);
  return Boolean(sf && sf.prefix);
}
function matchReachesAny(foldersData, spaceFolder) {
  if (!spaceFolder) return false;
  for (const f of foldersData.list ?? []) if (collects(f, spaceFolder)) return true;
  return false;
}

export function planActions(spec, lsData, foldersData) {
  spec = validateSpec(spec);
  const actions = [];
  const locals = localSpaces(lsData);
  const zeroLocal = locals.length === 0;

  for (const sf of spec.folders) {
    const af = adoptedFolder(foldersData, sf);
    if (!af) actions.push({ id: `folder-create:${sf.name}`, kind: "folder-create", level: "safe", text: `create folder "${sf.name}"` });
    else {
      let differs = false;
      if (sf.color !== undefined && af.color !== sf.color) differs = true;
      if (sf.match !== undefined && af.match !== sf.match) differs = true;
      if (sf.path !== undefined && af.path !== sf.path) differs = true;
      if (differs) actions.push({ id: `folder-update:${sf.name}`, kind: "folder-update", level: "safe", text: `update folder "${sf.name}" declared fields` });
    }
  }

  if (zeroLocal) actions.push({ id: "prune:all", kind: "prune", level: "note", text: "no local spaces; skipping prune of stale folder entries" });
  else for (const key of Object.keys(foldersData.of ?? {})) if (!locals.some((s) => s.id === key)) actions.push({ id: `prune:${key}`, kind: "prune", level: "safe", text: `prune stale entry for space "${key}"` });

  for (const s of locals) {
    const pm = prefixMatch(spec, s.name);
    const lf = liveFolderId(foldersData, s.id);
    if (pm) {
      const canon = canonicalName(pm, s.name);
      if (s.name !== canon) actions.push({ id: `rename:${s.id}`, kind: "rename", level: "safe", text: `rename space "${s.name}" to "${canon}"` });
      const af = adoptedFolder(foldersData, pm);
      const prefixFolderId = af ? af.id : null;
      if (lf === KEEP_OUT) actions.push({ id: `refile:${s.id}`, kind: "refile", level: "confirm", text: `move space "${s.name}" into "${pm.name}"; it was kept out of folders` });
      else if (lf === null) actions.push({ id: `file:${s.id}`, kind: "file", level: "safe", text: `file space "${s.name}" into folder "${pm.name}"` });
      else if (prefixFolderId !== null && lf !== prefixFolderId) actions.push({ id: `refile:${s.id}`, kind: "refile", level: "confirm", text: `move space "${s.name}" from its current folder into "${pm.name}"` });
      else if (prefixFolderId === null && lf !== null) actions.push({ id: `refile:${s.id}`, kind: "refile", level: "confirm", text: `move space "${s.name}" into "${pm.name}"` });
    } else {
      if (lf !== null) {
        const folder = (foldersData.list ?? []).find((f) => f.id === lf);
        if (folderHasPrefix(spec, folder)) {
          const sf = findSpecFolder(spec, folder.name);
          actions.push({ id: `prefix:${s.id}`, kind: "prefix", level: "confirm", text: `rename space "${s.name}" to "${sf.prefix + s.name}"` });
        }
      } else if (!matchReachesAny(foldersData, s.folder)) {
        actions.push({ id: `unfiled:${s.id}`, kind: "unfiled", level: "note", text: `space "${s.name}" is unfiled` });
      }
    }
  }
  return actions;
}

export async function plan(spec, host) {
  if (typeof spec === "string") spec = JSON.parse(spec);
  spec = validateSpec(spec);
  let lsData;
  try { lsData = host.ls(); } catch (e) { throw err("Herdr unreachable", 3); }
  const foldersData = host.readFolders ? host.readFolders() : { list: [], of: {}, at: 0 };
  const normalized = foldersData ?? { list: [], of: {}, at: 0 };
  const base = { list: normalized.list ?? [], of: normalized.of ?? {}, at: normalized.at ?? 0 };
  const actions = planActions(spec, lsData, base);
  return { at: base.at, actions, lsData, foldersData: base };
}

function uniqueFolderId(list) {
  const ids = new Set((list ?? []).map((f) => f.id));
  let n = 0;
  let id = "f" + Date.now().toString(36);
  while (ids.has(id)) { n++; id = "f" + (Date.now() + n).toString(36); }
  return id;
}

export async function apply(spec, host, opts = {}) {
  if (typeof spec === "string") spec = JSON.parse(spec);
  spec = validateSpec(spec);
  let lsData;
  try { lsData = host.ls(); } catch (e) { throw err("Herdr unreachable", 3); }
  const initialFolders = host.readFolders ? host.readFolders() : { list: [], of: {}, at: 0 };
  const foldersData = initialFolders ?? { list: [], of: {}, at: 0 };
  const base = { list: [...(foldersData.list ?? [])], of: { ...(foldersData.of ?? {}) }, at: foldersData.at ?? 0 };

  const actions = planActions(spec, lsData, { list: base.list, of: base.of, at: base.at });

  const only = opts.only ?? null;
  const onlySet = only ? new Set(only) : null;
  if (onlySet) {
    for (const id of onlySet) {
      if (!actions.some((x) => x.id === id)) throw err(`unknown action id: ${id}`, 1);
      const act = actions.find((x) => x.id === id);
      if (act.level === "note") throw err(`cannot apply note action: ${id}`, 1);
    }
  }
  const selected = onlySet ? actions.filter((x) => onlySet.has(x.id)) : actions.filter((x) => x.level === "safe");

  const folderIdMap = new Map();
  for (const sf of spec.folders) {
    const af = adoptedFolder(base, sf);
    if (af) folderIdMap.set(sf.name.toLowerCase(), af.id);
  }

  const folderActs = selected.filter((x) => x.kind === "folder-create" || x.kind === "folder-update");
  const ofActs = selected.filter((x) => x.kind === "prune" || x.kind === "file" || x.kind === "refile");
  const renameActs = selected.filter((x) => x.kind === "rename" || x.kind === "prefix");

  const applied = [];
  const failed = [];
  const writeNeeded = folderActs.length > 0 || ofActs.length > 0;

  for (const a of folderActs) {
    if (a.kind === "folder-create") {
      const name = a.id.slice("folder-create:".length);
      const sf = findSpecFolder(spec, name);
      const id = uniqueFolderId(base.list);
      const nf = { id, name: sf.name, folded: false };
      if (sf.color !== undefined) nf.color = sf.color;
      if (sf.match !== undefined) nf.match = sf.match;
      if (sf.path !== undefined) nf.path = sf.path;
      base.list.push(nf);
      folderIdMap.set(sf.name.toLowerCase(), id);
    } else if (a.kind === "folder-update") {
      const name = a.id.slice("folder-update:".length);
      const sf = findSpecFolder(spec, name);
      const af = base.list.find((f) => f.name.toLowerCase() === sf.name.toLowerCase());
      if (af) {
        if (sf.color !== undefined) af.color = sf.color;
        if (sf.match !== undefined) af.match = sf.match;
        if (sf.path !== undefined) af.path = sf.path;
      }
    }
    applied.push(a);
  }

  if (writeNeeded) {
    for (const a of ofActs) {
      if (a.kind === "prune") {
        delete base.of[a.id.slice("prune:".length)];
      } else if (a.kind === "file" || a.kind === "refile") {
        const spaceId = a.id.slice(`${a.kind}:`.length);
        const space = (lsData.spaces ?? []).find((s) => s.id === spaceId);
        const pm = space ? prefixMatch(spec, space.name) : null;
        let folderId = null;
        if (pm) {
          const id = folderIdMap.get(pm.name.toLowerCase());
          if (id) folderId = id;
          else {
            const af = adoptedFolder(base, pm);
            if (af) folderId = af.id;
          }
        }
        if (!folderId) {
          process.stderr.write(`cannot apply ${a.id}: target folder not found; create it first\n`);
          failed.push(a);
          continue;
        }
        base.of[spaceId] = folderId;
      }
      applied.push(a);
    }
    const latest = host.readFolders ? host.readFolders() : { at: base.at };
    if ((latest?.at ?? 0) !== (initialFolders?.at ?? 0)) throw err("folders file changed during apply", 4);
    const out = { list: base.list, of: base.of, at: Date.now() };
    if (host.writeFolders) host.writeFolders(out);
    base.at = out.at;
  }

  for (const a of renameActs) {
    const spaceId = a.id.slice(`${a.kind}:`.length);
    const space = (lsData.spaces ?? []).find((s) => s.id === spaceId);
    let newName = null;
    if (a.kind === "rename") {
      const pm = space ? prefixMatch(spec, space.name) : null;
      if (pm) newName = canonicalName(pm, space.name);
    } else if (a.kind === "prefix") {
      const lf = liveFolderId({ list: base.list, of: base.of }, spaceId);
      const folder = (base.list ?? []).find((f) => f.id === lf);
      const sf = folder ? findSpecFolder(spec, folder.name) : null;
      if (sf && sf.prefix && space) newName = sf.prefix + space.name;
    }
    if (!newName) { failed.push(a); continue; }
    if (!host.run) { applied.push(a); continue; }
    const res = host.run("space.rename", { id: spaceId, name: newName });
    if (res && res.code !== 0) {
      process.stderr.write(`action ${a.id} failed: ${res.stderr || "space.rename failed"}\n`);
      failed.push(a);
      continue;
    }
    applied.push(a);
  }

  const appliedIds = new Set(applied.map((x) => x.id));
  const remaining = actions.filter((x) => !appliedIds.has(x.id));
  return { applied, remaining, failed };
}

export async function ensure(opts, spec, host) {
  if (typeof spec === "string") spec = JSON.parse(spec);
  spec = validateSpec(spec);

  const name = opts.name;
  if (!name) throw err("ensure requires --name", 1);
  let folderName = opts.folder;
  if (!folderName) {
    const sf = spec.folders.find((f) => f.prefix && String(name).toLowerCase().startsWith(f.prefix.toLowerCase()));
    if (sf) folderName = sf.name;
    else throw err("ensure requires --folder or a matching spec prefix", 1);
  }

  let lsData;
  try { lsData = host.ls(); } catch (e) { throw err("Herdr unreachable", 3); }
  const initialFolders = host.readFolders ? host.readFolders() : { list: [], of: {}, at: 0 };
  const base = { list: [...(initialFolders.list ?? [])], of: { ...(initialFolders.of ?? {}) }, at: initialFolders.at ?? 0 };

  const specFolder = findSpecFolder(spec, folderName);
  let fileFolder = findFileFolder(base, folderName);
  if (!fileFolder) {
    if (specFolder) {
      const id = uniqueFolderId(base.list);
      const nf = { id, name: specFolder.name, folded: false };
      if (specFolder.color !== undefined) nf.color = specFolder.color;
      if (specFolder.match !== undefined) nf.match = specFolder.match;
      if (specFolder.path !== undefined) nf.path = specFolder.path;
      base.list.push(nf);
      fileFolder = nf;
    } else throw err(`folder "${folderName}" not in file or spec`, 1);
  }
  const folderId = fileFolder.id;

  const locals = localSpaces(lsData);
  const existing = locals.find((s) => String(s.name).toLowerCase() === String(name).toLowerCase());

  let spaceId = null;
  let created = false;
  if (existing) {
    spaceId = existing.id;
    const lf = liveFolderId(base, spaceId);
    if (lf === null) base.of[spaceId] = folderId;
    else if (lf !== folderId) {
      if (typeof process !== "undefined") process.stderr.write(`warning: space "${name}" is already in another folder; not moved\n`);
    }
  } else {
    const cwd = opts.cwd ?? process.cwd();
    const beforeIds = new Set(locals.map((s) => s.id));
    if (host.run) {
      const res = host.run("space.new", { name, folder: cwd, focus: false });
      if (res && res.code !== 0) throw err(`space.new failed for "${name}": ${res.stderr || "unknown error"}`, 1);
    }
    created = true;
    let newId = null;
    const sleep = host.sleep ? host.sleep.bind(host) : (ms) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 10; i++) {
      await sleep(500);
      let after;
      try { after = host.ls(); } catch (e) { after = null; }
      if (!after) continue;
      const cand = localSpaces(after).find((s) => !beforeIds.has(s.id));
      if (cand) { newId = cand.id; lsData = after; break; }
    }
    if (!newId) throw err(`new space "${name}" did not appear`, 1);
    spaceId = newId;
    base.of[spaceId] = folderId;
  }

  const latest = host.readFolders ? host.readFolders() : { at: base.at };
  if ((latest?.at ?? 0) !== (initialFolders?.at ?? 0)) throw err("folders file changed during ensure", 4);
  const out = { list: base.list, of: base.of, at: Date.now() };
  if (host.writeFolders) host.writeFolders(out);

  return { id: spaceId, name, folder: folderName, created };
}

function parseArgs(argv) {
  const out = { _: [], only: [] };
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (a === "--spec") out.spec = argv[++i];
    else if (a === "--json") out.json = true;
    else if (a === "--only") out.only.push(argv[++i]);
    else if (a === "--name") out.name = argv[++i];
    else if (a === "--folder") out.folder = argv[++i];
    else if (a === "--cwd") out.cwd = argv[++i];
    else if (a.startsWith("--")) throw err(`unknown option ${a}`, 1);
    else out._.push(a);
    i++;
  }
  return out;
}

function resolveSpecPath(opts) {
  if (opts.spec) return opts.spec;
  if (process.env.HERDR_ORG_SPEC) return process.env.HERDR_ORG_SPEC;
  return join(homedir(), ".config", "herdr-org", "spec.json");
}
function resolveFoldersPath() {
  if (process.env.HERDR_SPACE_FOLDERS) return process.env.HERDR_SPACE_FOLDERS;
  return join(homedir(), ".config", "herdr-space-folders.json");
}

function makeHost(foldersPath) {
  return {
    ls() {
      const r = spawnSync("herdr-app", ["ls"], { encoding: "utf8", timeout: 10000 });
      if (r.status !== 0) throw new Error(r.stderr || "herdr-app ls failed");
      let data;
      try { data = JSON.parse(r.stdout); } catch (e) { throw new Error("herdr-app ls returned non-JSON"); }
      if (!data || !Array.isArray(data.spaces)) throw new Error("herdr-app ls bad shape");
      return data;
    },
    readFolders() {
      try {
        const raw = readFileSync(foldersPath, "utf8");
        const d = JSON.parse(raw);
        return { list: d.list ?? [], of: d.of ?? {}, at: d.at ?? 0 };
      } catch (e) {
        if (e.code === "ENOENT") return { list: [], of: {}, at: 0 };
        throw e;
      }
    },
    writeFolders(data) {
      const dir = dirname(foldersPath);
      mkdirSync(dir, { recursive: true });
      const tmp = foldersPath + `.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(data));
      renameSync(tmp, foldersPath);
    },
    run(cmd, args) {
      const r = spawnSync("herdr-app", ["do", cmd, JSON.stringify(args ?? {})], { encoding: "utf8", timeout: 10000 });
      return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    },
    sleep(ms) { return new Promise((r) => setTimeout(r, ms)); },
  };
}

function printAction(a) { console.log(`${SIGILS[a.kind] ?? "~"} ${a.id} ${a.text}`); }
function summaryCounts(actions) {
  let safe = 0, confirm = 0, note = 0;
  for (const a of actions) {
    if (a.level === "safe") safe++;
    else if (a.level === "confirm") confirm++;
    else if (a.level === "note") note++;
  }
  return { safe, confirm, note };
}

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { return e.exitCode ?? 1; }
  const cmd = opts._[0];
  if (!cmd || !["plan", "apply", "ensure"].includes(cmd)) {
    console.error("usage: herdr-org plan|apply|ensure ...");
    return 1;
  }
  const foldersPath = resolveFoldersPath();
  const host = makeHost(foldersPath);

  let spec;
  try { spec = loadSpecFromFile(resolveSpecPath(opts)); }
  catch (e) { console.error(e.message); return e.exitCode ?? 1; }

  if (cmd === "plan") {
    let result;
    try { result = await plan(spec, host); }
    catch (e) {
      if (e.exitCode === 3) { console.error("Herdr unreachable"); return 3; }
      console.error(e.message); return e.exitCode ?? 1;
    }
    const { actions, at } = result;
    if (opts.json) console.log(JSON.stringify({ at, actions }));
    else {
      for (const a of actions) printAction(a);
      const c = summaryCounts(actions);
      console.log(`Plan: ${c.safe} safe, ${c.confirm} to confirm, ${c.note} note.`);
    }
    return actions.length === 0 ? 0 : 2;
  }

  if (cmd === "apply") {
    let result;
    try { result = await apply(spec, host, { only: opts.only.length ? opts.only : null }); }
    catch (e) {
      if (e.exitCode === 3) { console.error("Herdr unreachable"); return 3; }
      if (e.exitCode === 4) { console.error("folders file changed during apply"); return 4; }
      console.error(e.message); return e.exitCode ?? 1;
    }
    if (opts.json) console.log(JSON.stringify({ applied: result.applied, remaining: result.remaining }));
    else {
      for (const a of result.applied) printAction(a);
      console.log(`Applied ${result.applied.length}, remaining ${result.remaining.length}.`);
    }
    return result.failed && result.failed.length > 0 ? 1 : 0;
  }

  if (cmd === "ensure") {
    let result;
    try { result = await ensure({ name: opts.name, folder: opts.folder, cwd: opts.cwd }, spec, host); }
    catch (e) {
      if (e.exitCode === 3) { console.error("Herdr unreachable"); return 3; }
      if (e.exitCode === 4) { console.error("folders file changed during ensure"); return 4; }
      console.error(e.message); return e.exitCode ?? 1;
    }
    if (opts.json) console.log(JSON.stringify(result));
    else console.log(`ensured ${result.name} -> ${result.id} (${result.folder})`);
    return 0;
  }

  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code ?? 0));
}
