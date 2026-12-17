# Upstream sync and release workflow

This repository ships `glass-insights` plus its mods. Herdr App's shipped `main`
layout and shipped mods are the base; custom glass look and mod replacements are
explicit overrides. This document is the workflow guide for keeping the pack in
sync with Herdr App, vendored mods and forked mods.

## Herdr App baseline

The supported Herdr App release is pinned in [`sync/herdr-app.json`](../sync/herdr-app.json)
(`tag` and immutable 40-hex `commit`). The normalized baseline for that pin is
checked in at `sync/baselines/<tag>.json` so checks work offline.

`sync/shipped-mod-map.json` maps every shipped mod to `replaced` (with
`replacedBy` local mods), `used-as-is`, or `not-used`. Replaced and unused
shipped mods are still tracked for upstream changes; upstream changes are never
suppressed by a replacement.

`sync/dispositions.json` stores reviewed dispositions keyed by stable item ID:
`adopted`, `deliberately-different`, or `deferred`, with `rationale`,
`evidence`, and `reviewedCommit`. A disposition does not turn an unmatched item
into adopted; adopted requires an actual match or verified evidence.

### Baseline commands

Run from the repository root (or pass `--root DIR`):

```sh
node scripts/upstream.mjs check [--json] [--offline] [--candidate TAG|SHA] [--app-dir DIR] [--out DIR]
node scripts/upstream.mjs plan  [--json] [--offline] [--candidate TAG|SHA] [--app-dir DIR] [--out DIR]
node scripts/upstream.mjs apply [--json] [--offline] [--candidate TAG|SHA] [--app-dir DIR] [--out DIR]
node scripts/upstream.mjs snapshot [--app-dir DIR] [--out FILE] [--json]
node scripts/upstream.mjs refresh-baseline [same as snapshot]
node scripts/upstream.mjs dispose <item-id> --status deliberately-different|deferred \
  --rationale TEXT --evidence VALUE [--evidence VALUE ...] --commit 40-HEX [--json]
```

- `check` is read-only. It uses the checked-in `sync/baselines/<tag>.json`
  offline and compares it to `layouts/glass-insights.json`,
  `keys.fragment.json`, and `sync/shipped-mod-map.json`. It reports layout root
  fields, `preview`, every `options` declaration, schema features (corners,
  veil, focus_lone, program_background, pane header, etc.), `keys.json` global
  and terminal defaults, shipped mods with replacement mapping, and feature
  references from `CHANGELOG.md`, `docs` (`defaults/AGENTS.md`) and
  `defaults/herdr.d.ts`. Feature checklist items are limited to CHANGELOG
  `### New` bullets newer than the pack layout's `cloned_from.version`
  (historical bullets and AGENTS/API references remain snapshot evidence, not
  blocking items); `--candidate` still surfaces every newly added feature ref
  by stable ID.
- `--candidate TAG|SHA` compares the pinned baseline against a candidate
  release (cached baseline or an `--app-dir` git checkout; otherwise fetched at
  the pinned commit's repo). Shipped mod file changes are reported with stable
  IDs such as `mods.sheet-tabs.main.js` and linked to replacement mod files.
  With `--offline`, a candidate must be cached or the command exits 2.
- `plan` emits the AI work order from the same data: Markdown by default,
  canonical JSON with `--json`. Each item has `id`, `kind`, `status`,
  `classification`, `upstreamRef`, `affectedPackFiles`, `evidence`,
  `suggestedAction`, `acceptance`, and `applyable`.
- `--out DIR` writes files: `check` writes `report.md`, `report.json`,
  `work-order.md`, `work-order.json`; `plan` writes the two work-order files;
  `apply` writes the same files as `check`.
- `apply` requires a clean git working tree. It applies only deterministic safe
  items: missing default keybindings are added add-only to `keys.fragment.json`
  without overwriting existing keys. Layout, mod, preview, feature and conflict
  work is refused and listed in `metadata.refusedSemantic`; the command exits 1
  while any blocking item remains. It never commits or pushes.
- `snapshot` regenerates `sync/baselines/<tag>.json` from the pinned commit.
  With `--app-dir`, a git checkout is read at the pinned commit (or a plain
  fixture tree is read directly). Without `--app-dir`, the pinned commit is
  fetched into a temporary checkout. Output is canonical sorted JSON with no
  timestamps or absolute host paths, so repeated runs are byte-identical.
- `dispose` records a reviewed disposition. It validates status
  (`deliberately-different` or `deferred`), non-empty rationale, a 40-hex
  `--commit`, and evidence (existing repo path or `upstream:`/`https://`/
  `commit:` reference). Invalid input exits 2 without writing.
- Exit codes for all commands: `0` clean/complete, `1` pending items, gaps,
  failures or refused semantic work, `2` usage or runtime error (including a
  missing checked-in baseline or unavailable offline candidate).

### AI workflow loop

Scripts and AI use the same output; the JSON report and work order are the
single source of truth. Every script emits the shared item schema (stable `id`,
`kind`, `status`, optional `classification`, `upstreamRef`,
`affectedPackFiles`, `evidence`, `suggestedAction`, `acceptance`, `applyable`)
and work order (`schema`, `title`, `command`, `items`, `summary`). Run the same
loop for each area:

- `node scripts/upstream.mjs check --json` / `plan --json` (baseline),
- `node scripts/deps.mjs check --json` (vendored mods and helper pins),
- `node scripts/forks.mjs check --json` (fork upstream sync),
- `node scripts/release.mjs check --json` (all dimensions together).

1. Read the report `items` and `summary`. Statuses are `ok`, `pending`,
   `missing`, `deferred`, `waived`, `unverified`, `blocked` or `failed`;
   baseline items also carry `classification` (`adopted`,
   `deliberately-different`, `missing`, `pending-review`). Exit codes are `0`
   clean, `1` pending/gaps/failures/unwaived blocked items, `2` usage/runtime
   error.
2. Apply safe deterministic updates only with explicit commands
   (`upstream.mjs apply` adds missing default keys add-only; `deps.mjs update`
   updates vendored/helper pins). Do not hand-edit layout or mod files from
   `check` output automatically.
3. Work semantic items in the work order: edit the listed
   `affectedPackFiles`, preserve option metadata and adapt `set` patches (never
   blindly copy Herdr node IDs like `sheet`/`main`/`panel` into glass), resolve
   fork conflicts with `forks.mjs sync`/`resume`, and run the listed
   `acceptance` checks (`node --test tests/*.test.cjs`, provenance validation,
   `herdr-app check`). Record evidence with the change.
4. Resolve reviewed intentional differences and holds with `upstream.mjs
   dispose`, `deps.mjs defer`, `forks.mjs defer`, or `release.mjs waive`
   (waivers are restricted to unverified/blocked items). Do not mark an item
   resolved without evidence/checks passing; `herdr-app` absence is
   `unverified`, never `ok`.
5. Re-run the relevant `check` (and `release.mjs check` before release) and
   confirm the targeted items are `ok`/`deferred`/`waived` with recorded
   evidence. Never commit, push, tag or merge from a script; commit changes via
   the repository's git/PR workflow. An OpenCode command or skill can wrap
   these same script invocations; the scripts and JSON work order remain the
   single source of truth.

## Dependency updates

Third-party vendored mods (`vendor.json`) and helper source builds
(`requirements.json` helpers) are discovered, validated, updated and deferred
with `scripts/deps.mjs`. Provenance and license validation from
`scripts/lib/provenance.mjs` is included in every dependency check.

```sh
node scripts/deps.mjs check [--json] [--offline] [--repo-map FILE|JSON] [--out DIR] [--root DIR]
node scripts/deps.mjs update <id...> | --all [--json] [--repo-map FILE|JSON] [--out DIR] [--root DIR]
node scripts/deps.mjs defer <id> --commit 40-HEX --rationale TEXT [--reviewer NAME] [--reviewed-at DATE] [--json] [--root DIR]
node scripts/deps.mjs --help
```

- `check` is read-only. For each vendored source entry and helper pin it
  reports the current pin, the latest candidate commit on the upstream default
  branch, changed paths under the tracked source paths, and provenance/license
  validation (`deps.provenance`). Offline mode uses cached discovery from
  `.herdr-glass/deps-cache.json` if present, otherwise reports each source as
  `unverified`; unreachable sources are `blocked` without stopping other
  sources. `--repo-map FILE|JSON` (or `HERDR_GLASS_REPO_MAP`) maps repository
  names to local URLs/paths for tests or mirrors.
- `update` is explicit only (`<id...>` or `--all`). It requires a clean git
  tree when the pack is a git repository, fetches the candidate commit into a
  temporary checkout, applies vendor-core source safety (no symlinks, path
  escapes or `.git` paths), refuses to overwrite locally edited vendored
  destinations (suggesting conversion to a fork), refreshes license/notice
  files and the generated `PROVENANCE.md` tables, and updates the
  `vendor.json` / `requirements.json` pin last. Failures leave that source
  unchanged and other sources are handled independently. It never commits,
  pushes, tags or rewrites history.
- `defer` records `{ reviewedCommit, rationale, reviewer?, reviewedAt? }` as an
  optional `deferral` object on the matching `vendor.json` entry or
  `requirements.json` helper. `check` reports a deferral matching the latest
  candidate as `deferred` (ok, non-blocking); a newer candidate than the
  reviewed commit shows as `pending` with a stale-deferral note.
- Exit codes: `0` clean/up-to-date (including matching deferrals), `1` updates
  pending, stale deferrals or validation failures, `2` usage or runtime errors.
  `update --offline`, missing ids, unknown ids and malformed manifests exit 2.
- `--out DIR` writes `report.md`, `report.json`, `work-order.md` and
  `work-order.json`. The work order is the AI-facing list of remaining updates,
  deferrals and validation failures from `check`.

## Fork upstream sync

Forked mods are recorded in `sync/forks.json` and synced with
`scripts/forks.mjs`. Changes are integrated as working-tree edits only; the
script never commits, pushes, rebases or rewrites history.

```sh
node scripts/forks.mjs check [--json] [--offline] [--repo-map FILE|JSON] [--out DIR] [--root DIR]
node scripts/forks.mjs sync <id> [--to REF] [--json] [--repo-map FILE|JSON] [--herdr-app PATH] [--out DIR] [--root DIR]
node scripts/forks.mjs resume <id> [--json] [--herdr-app PATH] [--out DIR] [--root DIR]
node scripts/forks.mjs verify <id> [--json] [--herdr-app PATH] [--out DIR] [--root DIR]
node scripts/forks.mjs defer <id> --commit 40-HEX --rationale TEXT [--reviewer NAME] [--reviewed-at DATE] [--json] [--root DIR]
node scripts/forks.mjs --help
```

- `check` is read-only. For every fork it resolves upstream head, lists commits
  since `baseCommit` touching `upstream.path` (detecting path moves/renames and
  reporting the new path), reports changed files and local divergence, and
  classifies the fork as `up-to-date`, `pending` (`update-available`),
  `deferred` (matching reviewed commit), stale-deferral `pending`,
  `blocked`/`unreachable` or `unverified`/`offline`. Shared upstream
  repositories are fetched once per run. `--repo-map FILE|JSON` or
  `HERDR_GLASS_REPO_MAP` maps repos to local paths/URLs; `--offline` skips all
  network access and reports per-fork offline status.
- `sync` requires a clean git working tree (when the pack is a git repo, with
  `.herdr-glass/` ignored), fetches upstream into a temporary mirror, maps the
  upstream path (or moved path) to `mods/<id>`, and performs a per-file
  three-way merge between base (upstream at `baseCommit`), theirs (candidate)
  and ours (`mods/<id>`). Text merges use `git merge-file` with conflict
  markers; clean additions/deletions are applied; binary or delete/modify
  conflicts are surfaced for manual resolution. Local edits and local-only
  files are preserved. `--to REF` selects a candidate commit instead of
  upstream head.
- On conflicts, `sync` writes conflict markers, records resumable state in
  `.herdr-glass/state/forks.json` (conflict IDs, files, upstream/base commits,
  local refs) and exits 1 without changing `baseCommit` or bumping versions.
  Resolve the markers, then run `resume <id>`: it validates markers are gone,
  runs verification, bumps the version per convention (`preview-plus` raises
  `-glass.<n>`, or resets to `<new upstream patch+1>-glass.1` when the upstream
  version changed; other versioned `mod.json` files bump patch), updates
  `baseCommit`, refreshes `PROVENANCE.md` generated tables when present, and
  clears the state. `resume` exits 1 while conflict markers remain or
  verification fails.
- Verification runs mod-specific tests found under `tests/` (matched by fork id
  or `mods/<id>` references; absent tests are recorded as skipped evidence) and
  `herdr-app check mods/<id>`. If `herdr-app` is unavailable the item is
  reported `unverified` (never `ok`); sync still finalizes base/version and
  records the unverified item for release gating. A failing test or failing
  `herdr-app check` during `sync` restores the local mod and leaves `baseCommit`
  unchanged (exit 1); during `resume` it keeps the state for retry. `verify <id>`
  runs the same checks without mutating anything and exits 1 when failed or
  unverified.
- `defer` records `{ reviewedCommit, rationale, reviewer?, reviewedAt? }` as an
  optional `deferral` object on the fork entry. A deferral matching upstream
  head is reported `deferred`; a newer candidate makes it stale and `pending`.
- Exit codes: `0` clean/complete (sync/resume finalize even when `herdr-app` is
  `unverified`), `1` pending updates, conflicts, stale deferrals, failing tests
  or unverified verification, `2` usage/runtime errors (`sync --offline`, bad
  ids, dirty tree guard, malformed manifests). `--out DIR` writes `report.md`,
  `report.json`, `work-order.md` and `work-order.json`.

## Release workflow

`scripts/release.mjs` combines every check into one deterministic report and
audit trail, records explicit waivers, and prepares local release changes
without publishing.

```sh
node scripts/release.mjs check [--json] [--offline] [--out DIR] [--root DIR] [--repo-map FILE|JSON] [--herdr-app PATH] [--last-tag REF]
node scripts/release.mjs prepare [--json] [--offline] [--out DIR] [--root DIR] [--repo-map FILE|JSON] [--herdr-app PATH] [--last-tag REF]
node scripts/release.mjs waive <item-id> --rationale TEXT --accept-by TEXT [--accept-by TEXT ...] [--json] [--root DIR]
node scripts/release.mjs --help
```

- `check` is read-only and evaluates all dimensions: Herdr App baseline gaps
  and dispositions, third-party dependency pins/updates/deferrals, fork sync
  states/deferrals, version bumps (layout root `version` and versioned
  `mod.json` versions against the last release tag or `--last-tag`; skipped
  with evidence only when no release reference exists), provenance and
  license outputs, workflow docs (`docs/upstream-sync.md`, `AGENTS.md`,
  `README.md`, `RECIPE.md`), static tests (`node --test tests/*.test.cjs`, with
  command and result recorded), live `herdr-app check mods/<id>` on affected
  mods, and static layout validation on affected layouts. `herdr-app check`
  accepts mod folders only, so `layouts/glass-insights.json` is validated as
  readable layout JSON with a root `id` and `children` array; runtime layout
  rendering is covered by the upstream baseline/check. `herdr-app` absence is
  reported `unverified` (never `ok`). Before affected mod checks, `release.mjs`
  probes `herdr-app --version` against `requirements.json`
  `herdrApp.minVersion`: when the installed app is older than the minimum,
  affected mod live items are reported `unverified` (never `failed` or `ok`)
  with the version evidence and can be waived, without running the
  incompatible `herdr-app check`; unparseable/absent version output (including
  fake binaries without `--version`) keeps the existing check behavior. The
  report metadata carries the pinned baseline, baseline dispositions,
  dependency updates/deferrals, fork states/deferrals, changed versions,
  commands/results and waivers for audit.
- `waive <item-id> --rationale TEXT --accept-by TEXT [--accept-by ...]` records
  a waiver in `sync/waivers.json` (`{ schema: 1, waivers: { "<id>": {
  rationale, acceptedBy } } }`). Waivers apply only to `unverified` or
  `blocked` items: the report shows them as `waived`, never as `ok`. Waivers
  are ignored for missing gaps, pending work or failed tests.
- `prepare` requires a clean git working tree (when the pack is a git repo).
  It bumps missing layout/versioned mod versions according to conventions
  (`preview-plus` keeps its `-glass.<n>` convention), refreshes generated
  `PROVENANCE.md` tables when present, re-runs the check, and writes local
  artifacts to `--out` (default `.herdr-glass/release`): `release-report.md`,
  `release-report.json`, `pr-body.md`, `report.md`, `report.json`,
  `work-order.md`, `work-order.json`. It prints the planned branch name
  (`chore/release-<tag>`) and commit split. It never runs `git commit`,
  `git push`, tags, opens a PR or merges; no remote mutations occur.
- Exit codes: `0` clean/complete (waived items are visible but non-blocking),
  `1` pending items, gaps, failed tests/unwaived unverified or blocked items,
  `2` usage or runtime errors (malformed manifests, invalid waiver, dirty tree
  on prepare).
- Work-order shape shared by all scripts: canonical JSON with `items` sorted by
  stable `id`; each item has `id`, `kind`, `status`, optional `classification`,
  `upstreamRef`, `affectedPackFiles`, `evidence`, `suggestedAction`,
  `acceptance`, and `applyable`. Scripts and AI consume the same report and
  work order. See [`AGENTS.md`](../AGENTS.md) for the concise AI execution
  loop and evidence rules.

### AI completion rule

An AI may mark a work item only when it has recorded the files changed, the
commands it ran, and their results, and the acceptance checks pass (or an
explicit reviewed disposition/deferral/waiver is recorded). Never mark a check
done from reading output alone, never edit layouts/mods as a blind copy of
shipped JSON, and never commit, push, tag or merge automatically.
