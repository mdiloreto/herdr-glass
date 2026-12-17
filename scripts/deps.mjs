#!/usr/bin/env node
// Third-party dependency discovery, safe updates and reviewed deferrals.
// Node built-ins only. Never commits, pushes or rewrites pack history.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXIT, computeExitCode, createWorkOrder, readJson, renderReportMarkdown,
  renderWorkOrderMarkdown, stableStringify, writeFileAtomic,
} from "./lib/sync-common.mjs";
import {
  recordDependencyDeferral, runDepsCheck, runDepsUpdate,
} from "./lib/deps.mjs";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const USAGE = `Usage: node scripts/deps.mjs <command> [options]

Commands:
  check                         Report every vendored source and helper pin against its upstream.
  update <id...> | --all        Explicitly update selected pins after fetch, local-edit and source validation.
  defer <id> --commit SHA --rationale TEXT [--reviewer NAME] [--reviewed-at DATE]
                                Record a reviewed deferral for the latest candidate commit.

Options:
  --root DIR                    Repository root (default: cwd when it has vendor.json, else this repo).
  --json                        Print canonical JSON instead of Markdown.
  --offline                     Never touch the network; use cached discovery or report per-source offline.
  --repo-map FILE|JSON          Map upstream repos to local URLs/paths for discovery/updates.
                                Also read from HERDR_GLASS_REPO_MAP (file path or JSON).
  --out DIR                     Write report.md, report.json, work-order.md and work-order.json.
  -h, --help                    Show this help.

Defer options:
  --commit SHA                  Reviewed candidate 40-hex commit.
  --rationale TEXT              Why the update is deferred.
  --reviewer NAME               Optional reviewer name.
  --reviewed-at DATE            Optional review date.

Exit codes: 0 clean/up-to-date, 1 updates pending/stale/validation failure, 2 usage or runtime error.
`;

function cliError(message) {
  const err = new Error(message);
  err.exitCode = EXIT.ERROR;
  return err;
}

function usageError(message) {
  const err = cliError(`${message}\n${USAGE}`);
  err.usage = true;
  return err;
}

function resolveRoot(rootFlag) {
  if (rootFlag) return resolve(rootFlag);
  const cwd = process.cwd();
  if (existsSync(join(cwd, "vendor.json"))) return cwd;
  return DEFAULT_ROOT;
}

function parseArgs(command, argv) {
  const opts = {
    root: null,
    json: false,
    offline: false,
    repoMap: null,
    out: null,
    all: false,
    commit: null,
    rationale: null,
    reviewedAt: null,
    reviewer: null,
    positionals: [],
  };
  const valueFor = (flag, index) => {
    if (index + 1 >= argv.length) throw usageError(`${flag} requires a value`);
    return argv[index + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--offline") opts.offline = true;
    else if (arg === "--all" && command === "update") opts.all = true;
    else if (arg === "--root") {
      opts.root = valueFor(arg, i);
      i++;
    } else if (arg === "--repo-map") {
      opts.repoMap = valueFor(arg, i);
      i++;
    } else if (arg === "--out") {
      opts.out = valueFor(arg, i);
      i++;
    } else if (arg === "--commit" && command === "defer") {
      opts.commit = valueFor(arg, i);
      i++;
    } else if (arg === "--rationale" && command === "defer") {
      opts.rationale = valueFor(arg, i);
      i++;
    } else if (arg === "--reviewer" && command === "defer") {
      opts.reviewer = valueFor(arg, i);
      i++;
    } else if (arg === "--reviewed-at" && command === "defer") {
      opts.reviewedAt = valueFor(arg, i);
      i++;
    } else if (arg.startsWith("-")) {
      throw usageError(`Unknown option: ${arg}`);
    } else {
      opts.positionals.push(arg);
    }
  }
  return opts;
}

function loadRepoMap(root, opts) {
  const raw = opts.repoMap ?? process.env.HERDR_GLASS_REPO_MAP ?? null;
  if (!raw) return null;
  const text = raw.trim();
  try {
    if (text.startsWith("{")) return JSON.parse(text);
    return readJson(resolve(root, raw));
  } catch (err) {
    throw cliError(`cannot read repo map ${raw}: ${err.message}`);
  }
}

function writeOutputFiles(root, out, report) {
  if (!out) return;
  const workOrder = createWorkOrder(report);
  const files = {
    "report.md": renderReportMarkdown(report),
    "report.json": stableStringify(report),
    "work-order.md": renderWorkOrderMarkdown(report),
    "work-order.json": stableStringify(workOrder),
  };
  for (const [name, content] of Object.entries(files)) {
    writeFileAtomic(resolve(root, out, name), content);
  }
}

function emitReport(report, opts, root) {
  writeOutputFiles(root, opts.out, report);
  if (opts.json) process.stdout.write(stableStringify(report));
  else process.stdout.write(renderReportMarkdown(report));
}

async function main(argv) {
  if (argv.length === 0) throw usageError("A command is required");
  if (argv[0] === "-h" || argv[0] === "--help") {
    process.stdout.write(USAGE);
    return EXIT.OK;
  }
  const command = argv[0];
  if (!["check", "update", "defer"].includes(command)) {
    throw usageError(`Unknown command: ${command}`);
  }
  const opts = parseArgs(command, argv.slice(1));
  if (opts.help) {
    process.stdout.write(USAGE);
    return EXIT.OK;
  }
  const root = resolveRoot(opts.root);
  const repoUrlFor = loadRepoMap(root, opts);

  if (command === "check") {
    if (opts.positionals.length > 0) throw usageError(`Unexpected argument: ${opts.positionals[0]}`);
    const report = await runDepsCheck({ root, offline: opts.offline, repoUrlFor });
    emitReport(report, opts, root);
    return computeExitCode(report);
  }

  if (command === "update") {
    if (opts.offline) throw cliError("update requires upstream access; --offline is not supported for update");
    if (opts.all && opts.positionals.length > 0) throw usageError("update takes source ids or --all, not both");
    if (!opts.all && opts.positionals.length === 0) throw usageError("update requires one or more source ids or --all");
    const result = await runDepsUpdate({
      root,
      ids: opts.positionals,
      all: opts.all,
      repoUrlFor,
      offline: opts.offline,
    });
    emitReport(result.report, opts, root);
    return computeExitCode(result.report);
  }

  if (command === "defer") {
    if (opts.positionals.length !== 1) throw usageError("defer requires exactly one <id>");
    const result = recordDependencyDeferral(root, opts.positionals[0], {
      commit: opts.commit,
      rationale: opts.rationale,
      reviewer: opts.reviewer,
      reviewedAt: opts.reviewedAt,
    });
    if (opts.json) process.stdout.write(stableStringify({ ok: true, ...result }));
    else process.stdout.write(`Recorded deferral for ${result.item} at ${result.deferral.reviewedCommit}\n`);
    return EXIT.OK;
  }

  throw usageError(`Unknown command: ${command}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code ?? EXIT.OK;
  }).catch((err) => {
    process.stderr.write(`${err.message ?? err}\n`);
    process.exitCode = err?.exitCode === EXIT.ERROR ? EXIT.ERROR : EXIT.ERROR;
  });
}
