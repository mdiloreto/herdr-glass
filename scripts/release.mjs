#!/usr/bin/env node
// Unified release check, local-only release preparation and exact waivers.
// Node built-ins only. Never commits, pushes, tags, opens PRs or merges.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXIT, computeExitCode, readJson, renderReportMarkdown, stableStringify,
  writeFileAtomic,
} from "./lib/sync-common.mjs";
import {
  recordReleaseWaiver, renderReleaseMarkdown, runReleaseCheck, runReleasePrepare,
} from "./lib/release.mjs";
import { createWorkOrder, renderWorkOrderMarkdown } from "./lib/sync-common.mjs";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const USAGE = `Usage: node scripts/release.mjs <command> [options]

Commands:
  check                         Run the unified release checklist (read-only).
  prepare                       Require a clean tree, prepare version/provenance updates,
                                report and PR body, and print a planned branch/commit split.
                                Never commits, pushes, tags, opens a PR or merges.
  waive <item-id>               Record an explicit waiver for an unverified or blocked item.

Options:
  --root DIR                    Repository root (default: cwd when it has sync/herdr-app.json, else this repo).
  --json                        Print canonical JSON instead of Markdown.
  --offline                     Avoid network discovery for dependencies and forks.
  --out DIR                     Output directory for reports/work order (prepare default: .herdr-glass/release).
  --repo-map FILE|JSON          Map upstream repos to local URLs/paths (default: $HERDR_GLASS_REPO_MAP).
  --herdr-app PATH              herdr-app executable for live checks (default: $HERDR_APP_BIN or herdr-app).
  --last-tag REF                Last release tag/reference for version bump checks.
  -h, --help                    Show this help.

Waive options:
  --rationale TEXT              Why the unverified/blocked item is accepted.
  --accept-by TEXT              Who or what accepted it (repeatable; at least one required).

Exit codes: 0 clean/complete, 1 pending/gaps/failures/unwaived blocked items, 2 usage/runtime error.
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
  if (existsSync(join(cwd, "sync", "herdr-app.json"))) return cwd;
  return DEFAULT_ROOT;
}

function parseArgs(command, argv) {
  const opts = {
    root: null,
    json: false,
    offline: false,
    out: null,
    repoMap: null,
    herdrApp: process.env.HERDR_APP_BIN || "herdr-app",
    lastTag: null,
    rationale: null,
    acceptBy: [],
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
    } else if (arg === "--out") {
      opts.out = valueFor(arg, i);
      i++;
    } else if (arg === "--repo-map") {
      opts.repoMap = valueFor(arg, i);
      i++;
    } else if (arg === "--herdr-app") {
      opts.herdrApp = valueFor(arg, i);
      i++;
    } else if (arg === "--last-tag") {
      opts.lastTag = valueFor(arg, i);
      i++;
    } else if (arg === "--rationale" && command === "waive") {
      opts.rationale = valueFor(arg, i);
      i++;
    } else if (arg === "--accept-by" && command === "waive") {
      opts.acceptBy.push(valueFor(arg, i));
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

function writeCheckOutputs(root, out, report) {
  if (!out) return;
  const dir = resolve(root, out);
  const workOrder = createWorkOrder(report);
  const files = {
    "report.md": renderReleaseMarkdown(report),
    "report.json": stableStringify(report),
    "work-order.md": renderWorkOrderMarkdown(report),
    "work-order.json": stableStringify(workOrder),
  };
  for (const [name, content] of Object.entries(files)) writeFileAtomic(join(dir, name), content);
}

function emitCheckReport(report, opts, root) {
  writeCheckOutputs(root, opts.out, report);
  if (opts.json) process.stdout.write(stableStringify(report));
  else process.stdout.write(renderReleaseMarkdown(report));
}

async function main(argv) {
  if (argv.length === 0) throw usageError("A command is required");
  if (argv[0] === "-h" || argv[0] === "--help") {
    process.stdout.write(USAGE);
    return EXIT.OK;
  }
  const command = argv[0];
  if (!["check", "prepare", "waive"].includes(command)) {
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
    const report = await runReleaseCheck({
      root,
      offline: opts.offline,
      repoUrlFor,
      herdrApp: opts.herdrApp,
      lastTag: opts.lastTag,
    });
    emitCheckReport(report, opts, root);
    return computeExitCode(report);
  }

  if (command === "prepare") {
    if (opts.positionals.length > 0) throw usageError(`Unexpected argument: ${opts.positionals[0]}`);
    const result = await runReleasePrepare({
      root,
      out: opts.out,
      offline: opts.offline,
      repoUrlFor,
      herdrApp: opts.herdrApp,
      lastTag: opts.lastTag,
    });
    if (opts.json) {
      process.stdout.write(stableStringify(result.report));
    } else {
      process.stdout.write(renderReleaseMarkdown(result.report));
      process.stdout.write(`\nPlanned branch: ${result.branchName}\n`);
      process.stdout.write("Commit split:\n");
      for (const commit of result.commitSplit) {
        process.stdout.write(`  - ${commit.message} (${commit.files.length ? commit.files.join(", ") : "no files"})\n`);
      }
      if (result.preparedUpdates.length > 0) {
        process.stdout.write("Prepared updates:\n");
        for (const update of result.preparedUpdates) {
          process.stdout.write(`  - ${update.path}: ${update.from ?? "none"} -> ${update.to ?? "updated"}\n`);
        }
      }
      process.stdout.write(`Artifacts: ${result.files.map((file) => resolve(root, file)).map((file) => file.startsWith(root) ? file.slice(root.length + 1) : file).join(", ")}\n`);
    }
    return computeExitCode(result.report);
  }

  if (command === "waive") {
    if (opts.positionals.length !== 1) throw usageError("waive requires exactly one <item-id>");
    const result = recordReleaseWaiver(root, opts.positionals[0], {
      rationale: opts.rationale,
      acceptBy: opts.acceptBy,
    });
    if (opts.json) process.stdout.write(stableStringify({ ok: true, ...result }));
    else process.stdout.write(`Recorded waiver for ${result.item}\n`);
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
