#!/usr/bin/env node
// Herdr App baseline check, plan, safe apply, snapshot and disposition CLI.
// Node built-ins only. Never commits, pushes or edits layouts/mods implicitly.
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXIT, assertCleanTree, computeExitCode, createWorkOrder, renderReportMarkdown,
  renderWorkOrderMarkdown, sortKeys, stableStringify, writeFileAtomic,
} from "./lib/sync-common.mjs";
import {
  applySafeKeyAdoptions, buildReport, createSnapshot, recordDisposition,
  runBaselineCheck,
} from "./lib/upstream-baseline.mjs";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const USAGE = `Usage: node scripts/upstream.mjs <command> [options]

Commands:
  check               Read-only baseline check against the checked-in pinned baseline.
  plan                Emit the AI work order from the same data as check.
  apply               Apply only safe deterministic updates (add-only default keys to
                      keys.fragment.json); semantic item edits are refused and reported.
  snapshot            Regenerate sync/baselines/<tag>.json from the pinned Herdr App commit.
  refresh-baseline    Alias for snapshot.
  dispose <item-id>   Record a reviewed disposition in sync/dispositions.json.

Options:
  --root DIR          Repository root (default: cwd when it has sync/, else this repo).
  --json              Print canonical JSON instead of Markdown.
  --offline           Never fetch upstream; only checked-in/cached baselines work.
  --candidate REF     Compare pinned baseline against a candidate tag or 40-hex commit.
  --app-dir DIR       Herdr App checkout used by snapshot and candidate analysis.
  --out DIR_OR_FILE   Output directory for check/plan/apply, or file for snapshot.
  -h, --help          Show this help.

Dispose options:
  --status STATUS     deliberately-different | deferred
  --rationale TEXT    Why the item is intentionally different or deferred.
  --evidence VALUE    Existing repo path or upstream: reference (repeatable).
  --commit SHA        Reviewed upstream 40-hex commit.

Exit codes: 0 clean/complete, 1 pending items/gaps/failures, 2 usage or runtime error.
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
    candidate: null,
    appDir: null,
    out: null,
    status: null,
    rationale: null,
    evidence: [],
    commit: null,
    positionals: [],
  };
  const valueFor = (arg, index, flag) => {
    if (index + 1 >= argv.length) throw usageError(`${flag} requires a value`);
    return argv[index + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--offline") {
      opts.offline = true;
    } else if (arg === "--root") {
      opts.root = valueFor(arg, i, arg);
      i++;
    } else if (arg === "--candidate") {
      opts.candidate = valueFor(arg, i, arg);
      i++;
    } else if (arg === "--app-dir") {
      opts.appDir = valueFor(arg, i, arg);
      i++;
    } else if (arg === "--out") {
      opts.out = valueFor(arg, i, arg);
      i++;
    } else if (arg === "--status" && command === "dispose") {
      opts.status = valueFor(arg, i, arg);
      i++;
    } else if (arg === "--rationale" && command === "dispose") {
      opts.rationale = valueFor(arg, i, arg);
      i++;
    } else if (arg === "--evidence" && command === "dispose") {
      opts.evidence.push(valueFor(arg, i, arg));
      i++;
    } else if (arg === "--commit" && command === "dispose") {
      opts.commit = valueFor(arg, i, arg);
      i++;
    } else if (arg.startsWith("-")) {
      throw usageError(`Unknown option: ${arg}`);
    } else {
      opts.positionals.push(arg);
    }
  }
  return opts;
}

function writeOutputFiles(root, out, files) {
  if (!out) return;
  for (const [name, content] of Object.entries(files)) {
    writeFileAtomic(resolve(root, out, name), content);
  }
}

function emitCheckOutput(report, opts, { root, kind }) {
  const workOrder = createWorkOrder(report);
  const files = kind === "plan"
    ? {
      "work-order.json": stableStringify(workOrder),
      "work-order.md": renderWorkOrderMarkdown(report),
    }
    : {
      "report.json": stableStringify(report),
      "report.md": renderReportMarkdown(report),
      "work-order.json": stableStringify(workOrder),
      "work-order.md": renderWorkOrderMarkdown(report),
    };
  writeOutputFiles(root, opts.out, files);
  if (opts.json) {
    process.stdout.write(stableStringify(kind === "plan" ? workOrder : report));
  } else if (kind === "plan") {
    process.stdout.write(renderWorkOrderMarkdown(report));
  } else {
    process.stdout.write(renderReportMarkdown(report));
  }
}

async function runCheckLike(command, opts, root) {
  if (opts.positionals.length > 0) throw usageError(`Unexpected argument: ${opts.positionals[0]}`);
  const result = await runBaselineCheck({
    root,
    offline: opts.offline,
    candidate: opts.candidate,
    appDir: opts.appDir,
  });
  emitCheckOutput(result.report, opts, { root, kind: command === "plan" ? "plan" : "check" });
  return computeExitCode(result.report);
}

async function runApply(opts, root) {
  if (opts.positionals.length > 0) throw usageError(`Unexpected argument: ${opts.positionals[0]}`);
  const result = await runBaselineCheck({
    root,
    offline: opts.offline,
    candidate: opts.candidate,
    appDir: opts.appDir,
  });
  if (existsSync(join(root, ".git"))) assertCleanTree(root);
  const { applied, refused } = applySafeKeyAdoptions(root, result.report);
  let report = result.report;
  if (applied.length > 0) {
    const target = result.candidateBaseline ?? result.pinnedBaseline;
    report = buildReport({
      root,
      baseline: target,
      oldBaseline: result.candidateBaseline ? result.pinnedBaseline : null,
      repo: result.manifest.repo,
    });
  }
  report = {
    ...report,
    command: "scripts/upstream.mjs apply",
    metadata: sortKeys({
      ...report.metadata,
      appliedKeys: applied.map((entry) => ({
        itemId: entry.itemId,
        section: entry.section,
        key: entry.key,
      })),
      refusedSemantic: refused,
    }),
  };
  emitCheckOutput(report, opts, { root, kind: "check" });
  return computeExitCode(report);
}

async function runSnapshot(opts, root) {
  if (opts.positionals.length > 0) throw usageError(`Unexpected argument: ${opts.positionals[0]}`);
  const result = await createSnapshot({ root, appDir: opts.appDir, out: opts.out });
  const display = opts.out
    ? opts.out
    : relative(root, result.file).split("\\").join("/");
  if (opts.json) {
    process.stdout.write(stableStringify({
      ok: true,
      file: display,
      herdrApp: result.baseline.herdrApp,
      schemaVersion: result.baseline.schemaVersion,
    }));
  } else {
    process.stdout.write(`baseline ${result.baseline.herdrApp.tag} written to ${display}\n`);
  }
  return EXIT.OK;
}

async function runDispose(opts, root) {
  if (opts.positionals.length !== 1) {
    throw usageError("dispose requires exactly one <item-id>");
  }
  const id = opts.positionals[0];
  const entry = recordDisposition(root, id, {
    status: opts.status,
    rationale: opts.rationale,
    evidence: opts.evidence,
    reviewedCommit: opts.commit,
  });
  if (opts.json) {
    process.stdout.write(stableStringify({ ok: true, item: id, disposition: entry }));
  } else {
    process.stdout.write(`Recorded ${entry.status} disposition for ${id}\n`);
  }
  return EXIT.OK;
}

async function main(argv) {
  if (argv.length === 0) throw usageError("A command is required");
  if (argv[0] === "-h" || argv[0] === "--help") {
    process.stdout.write(USAGE);
    return EXIT.OK;
  }
  const command = argv[0];
  const known = new Set(["check", "plan", "apply", "snapshot", "refresh-baseline", "dispose"]);
  if (!known.has(command)) throw usageError(`Unknown command: ${command}`);
  const opts = parseArgs(command, argv.slice(1));
  if (opts.help) {
    process.stdout.write(USAGE);
    return EXIT.OK;
  }
  const root = resolveRoot(opts.root);
  switch (command) {
    case "check":
    case "plan":
      return runCheckLike(command, opts, root);
    case "apply":
      return runApply(opts, root);
    case "snapshot":
    case "refresh-baseline":
      return runSnapshot(opts, root);
    case "dispose":
      return runDispose(opts, root);
    default:
      throw usageError(`Unknown command: ${command}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code ?? EXIT.OK;
  }).catch((err) => {
    process.stderr.write(`${err.message ?? err}\n`);
    process.exitCode = err?.exitCode === EXIT.ERROR ? EXIT.ERROR : EXIT.ERROR;
  });
}
