#!/usr/bin/env node
// Fork upstream discovery, three-way sync, resumable conflicts, verification
// and reviewed deferrals. Node built-ins only. Never commits or pushes.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXIT, computeExitCode, createWorkOrder, readJson, renderReportMarkdown,
  renderWorkOrderMarkdown, stableStringify, writeFileAtomic,
} from "./lib/sync-common.mjs";
import {
  recordForkDeferral, runForksCheck, runForksResume, runForksSync, runForksVerify,
} from "./lib/forks.mjs";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const USAGE = `Usage: node scripts/forks.mjs <command> [options]

Commands:
  check                         Report upstream commits, path moves, divergence and deferrals.
  sync <id> [--to REF]          Three-way integrate upstream changes into mods/<id> without commits.
  resume <id>                   Validate resolved conflicts, verify, bump version and update baseCommit.
  verify <id>                   Run mod-specific tests and herdr-app check, reporting unverified honestly.
  defer <id> --commit SHA --rationale TEXT [--reviewer NAME] [--reviewed-at DATE]
                                Record a reviewed deferral for the upstream head commit.

Options:
  --root DIR                    Repository root (default: cwd when it has sync/forks.json, else this repo).
  --json                        Print canonical JSON instead of Markdown.
  --offline                     For check: never touch the network, report per-fork offline status.
  --repo-map FILE|JSON          Map upstream repos to local URLs/paths for tests/mirrors.
                                Also read from HERDR_GLASS_REPO_MAP (file path or JSON).
  --herdr-app PATH              herdr-app executable for verification (default: $HERDR_APP_BIN or herdr-app).
  --out DIR                     Write report.md, report.json, work-order.md and work-order.json.
  -h, --help                    Show this help.

Defer options:
  --commit SHA                  Reviewed upstream 40-hex commit.
  --rationale TEXT              Why the sync is deferred.
  --reviewer NAME               Optional reviewer name.
  --reviewed-at DATE            Optional review date.

Exit codes: 0 clean/complete (sync), 1 pending/conflicts/failures/unverified, 2 usage or runtime error.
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
  if (existsSync(join(cwd, "sync", "forks.json"))) return cwd;
  return DEFAULT_ROOT;
}

function parseArgs(command, argv) {
  const opts = {
    root: null,
    json: false,
    offline: false,
    repoMap: null,
    herdrApp: process.env.HERDR_APP_BIN || "herdr-app",
    out: null,
    to: null,
    commit: null,
    rationale: null,
    reviewer: null,
    reviewedAt: null,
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
    else if (arg === "--root") {
      opts.root = valueFor(arg, i);
      i++;
    } else if (arg === "--repo-map") {
      opts.repoMap = valueFor(arg, i);
      i++;
    } else if (arg === "--herdr-app") {
      opts.herdrApp = valueFor(arg, i);
      i++;
    } else if (arg === "--out") {
      opts.out = valueFor(arg, i);
      i++;
    } else if (arg === "--to" && command === "sync") {
      opts.to = valueFor(arg, i);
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
  if (!["check", "sync", "resume", "verify", "defer"].includes(command)) {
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
    const report = await runForksCheck({ root, offline: opts.offline, repoUrlFor });
    emitReport(report, opts, root);
    return computeExitCode(report);
  }

  if (command === "verify") {
    if (opts.positionals.length !== 1) throw usageError("verify requires exactly one <id>");
    const report = await runForksVerify({
      root, id: opts.positionals[0], herdrApp: opts.herdrApp,
    });
    emitReport(report, opts, root);
    return computeExitCode(report);
  }

  if (command === "sync") {
    if (opts.offline) throw cliError("sync requires upstream access; --offline is not supported for sync");
    if (opts.positionals.length !== 1) throw usageError("sync requires exactly one <id>");
    const result = await runForksSync({
      root, id: opts.positionals[0], to: opts.to, repoUrlFor, herdrApp: opts.herdrApp,
    });
    emitReport(result.report, opts, root);
    return result.exitCode;
  }

  if (command === "resume") {
    if (opts.positionals.length !== 1) throw usageError("resume requires exactly one <id>");
    const result = await runForksResume({
      root, id: opts.positionals[0], herdrApp: opts.herdrApp,
    });
    emitReport(result.report, opts, root);
    return result.exitCode;
  }

  if (command === "defer") {
    if (opts.positionals.length !== 1) throw usageError("defer requires exactly one <id>");
    const result = recordForkDeferral(root, opts.positionals[0], {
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
