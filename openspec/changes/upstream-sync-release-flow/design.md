# Design

## Context

See `proposal.md` for motivation and the four capability specs for required behavior.

Current repository facts that shape the design:

- The pack ships one layout, `layouts/glass-insights.json` (`version` at layout root, currently `1.0.6`, `cloned_from` from our old `glass` layout at Herdr 0.1.16), mods under `mods/`, `keys.fragment.json`, `overlays/`, and `scripts/install.mjs` (check/apply, ownership record `<app-home>/.herdr-glass.json`, RFC 7386 layout composition, add-only key merge, per-mod `herdr-app check`, helper builds).
- `scripts/vendor.mjs` copies unchanged vendored mods from `vendor.json` at immutable 40-hex commits in two phases: validate/fetch into temp checkouts with symlink/path-escape refusal, then write pack files and `LICENSES/` files. It does not commit or push.
- `requirements.json` records programs, `herdrApp.minVersion`, and the `helpers.branch-pr` source build pin (`munza/herdr-mods` commit `9bd1f7e9...`, package `branch-pr/helper`, binary `bin/herdr-pr`).
- `PROVENANCE.md` is prose: original mods, third-party code lines inside original mods, forked mods with upstream repo/path/base commit/license, vendored mods, and layout origin. Fork definitions and deferrals exist only in prose today.
- There are no runtime dependencies: scripts are Node ESM using built-ins, tests use the Node test runner (`node --test tests/*.test.cjs`), and `mods/preview-plus/mod.json` plus the layout root carry release versions to bump.
- `herdr-app` may be absent in CI or on a development machine, and the pack's install path must remain offline with respect to upstream sync.

## Goals / Non-Goals

**Goals:**

- One machine-readable source of truth per concern, with one shared analysis/report core producing Markdown, stable JSON, and an AI work order.
- Read-only checks, explicit mutation commands, clean-tree guards, no script commits or pushes, deterministic ordering and exit codes.
- Reuse of `vendor.mjs` safety semantics and `install.mjs` atomic/ownership conventions and existing manifest pins.
- Initial baseline pin at Herdr App `v0.1.21` with seeded gap items and functional adoption of shipped `main` options in the pack.

**Non-Goals:**

- No automatic install-time or runtime upstream discovery; `install.mjs` stays offline.
- No automatic semantic porting, conflict resolution, release tagging, pushing, PR creation, or merging.
- No migration to external packages, a database, or a hosted service; Node built-ins only.
- No rewrite of existing third-party attribution prose that is not representable as pins unless needed for validation.

## Decisions

### 1. Manifest layout and existing-file integration

Add a `sync/` directory and keep existing manifests authoritative where they already exist:

- `sync/herdr-app.json` — pinned Herdr App target: `{ "schema": 1, "herdrApp": { "tag": "v0.1.21", "commit": "<40-hex>" }, "shippedLayouts": ["main"], "shippedMods": ["defaults/mods/*"] }`. Normalized baseline is generated from this commit. `requirements.json.herdrApp.minVersion` remains the install compatibility floor and is validated against the pin rather than replacing it.
- `sync/baselines/<tag>.json` — checked-in compact normalized baseline for the pinned release (deterministic JSON, sorted keys, no timestamps or host paths). Checked in so offline check and reviewable diffs work on a fresh clone. Additional candidate commits are fetched into temp checkouts, never committed unless promoted with an explicit baseline-refresh command.
- `sync/dispositions.json` — keyed by stable item ID: `{ "status": "adopted" | "deliberately-different" | "deferred", "rationale": "...", "evidence": ["path or command"], "reviewedCommit": "<sha>", "reviewedAt": "<ISO date>" }`. Missing items without a disposition are derived as `missing`/`pending-review`; dispositions never silently turn an unverified item into adopted.
- `sync/forks.json` — fork inventory: `{ "id": "better-tabs", "mod": "mods/better-tabs", "upstream": { "repo": "munza/herdr-mods", "path": "better-tabs/mods/better-tabs" }, "baseCommit": "<40-hex>", "license": "Apache-2.0", "notes": "...", "deferral": { "reviewedCommit": "<sha>", "rationale": "...", "reviewedAt": "..." } }`. `better-sidebar-rail` and `rail-next` are separate entries sharing upstream/base.
- `sync/shipped-mod-map.json` (or a `replaces` map inside `sync/herdr-app.json`) — maps each shipped mod replaced by the pack (`sheet-side`, `sheet-tabs`, `sheet-pane`, `files`, `changes`, etc.) to one or more local mods, so upstream changes are linked to the replacement instead of ignored. Shipped mods still used directly (`new-menu`, `menu`, `worktree`, `toast`, `prompt`, `confirm`, `peek`, `picker`, `help`, `machine-add`, `workspace-chrome`, `workspace-status`, etc.) are listed as used-as-is and still compared for upstream changes.
- `vendor.json` and `requirements.json.helpers` stay the source of truth for vendored mods and helpers. Optional `deferral` objects are added per entry (ignored by current consumers, validated by the new workflow). A shared loader merges them into one provenance view and rejects duplicate destinations or conflicting pins.
- Local cache and transient state live under `.herdr-glass/` (gitignored): fetched repo cache index, resumable fork-sync state, generated reports/work orders when `--out` is not given, and validated provenance snapshots. Nothing under `.herdr-glass/` is required for a clean offline check against the checked-in baseline, since the pinned baseline is checked in.

Alternative considered: put everything in one `sync.json`. Rejected because pins, dispositions, and fork entries change at different cadences and produce noisy diffs and conflicts; separate small files map cleanly to existing `vendor.json`/`requirements.json`.

### 2. Shared core and script/CLI layout

Add `scripts/lib/` modules and thin CLIs:

- `scripts/lib/sync-common.mjs` — deterministic JSON read/write/stringify, canonical sorting, stable ID helper, item/report types, Markdown/JSON/work-order renderers, exit-code mapping (0 clean, 1 pending/failure/gaps, 2 usage/runtime), atomic write helper (temp file + rename, no partial writes), clean-tree guard, and spawn wrappers with recorded command/results.
- `scripts/lib/git-pin.mjs` — temp checkout/fetch at immutable commits (`git init`, remote add, `--filter=blob:none --depth=1` fetch, detached checkout), ref resolution for tags/branches to commit SHAs, change listing restricted to paths, and guaranteed temp cleanup.
- `scripts/lib/vendor-core.mjs` — extracted from `scripts/vendor.mjs`: repo/commit/destination validation, `safeSource` symlink/path-escape/`.git` refusal, license/notice discovery, two-phase plan/apply. `scripts/vendor.mjs` becomes a thin wrapper preserving its current behavior and messages; `scripts/deps.mjs` reuses it.

CLIs:

- `scripts/upstream.mjs check|plan|apply|snapshot|dispose|refresh-baseline`
  - `check` read-only: compares pinned baseline vs pack (and old pin vs candidate when `--candidate <tag|sha>` is given), emits human Markdown, `--json`, and work order. Offline uses checked-in baseline; missing baseline/cache fails with exit 2 and instructions.
  - `plan` is the work-order view (same data, AI-oriented item list) and can write `work-order.json`/`work-order.md` with `--out`.
  - `apply` performs only deterministic, `applyable` items: add-only adoption of recommended default keys into `keys.fragment.json` (never overwriting existing bindings), disposition bookkeeping that already carries evidence, and pinned baseline snapshot refresh if `--snapshot` is combined. Semantic layout/mod changes are refused with the work-order reference. Requires clean tree; never commits.
  - `snapshot`/`refresh-baseline` explicitly fetches the pinned commit and writes `sync/baselines/<tag>.json` deterministically.
  - `dispose <id> --status deliberately-different|deferred --rationale ... --evidence ... --commit ...` records a reviewed disposition; it validates evidence paths/commit format before writing.
- `scripts/deps.mjs check|update|defer`
  - `check` lists every vendored source and helper with current pin, latest candidate, changed paths, local-edit status, and provenance/license validation. `--offline` uses a local cache only and reports explicit offline errors per source without crashing other sources.
  - `update [id...]` (or `--all`) is explicit, runs per-source validation/fetch/copy with the vendor-core safety rules, refreshes license/notice files, updates the pin only after success, leaves other sources untouched on failure, refuses destinations whose content differs from the recorded vendored content (suggesting a fork entry), and never commits/pushes.
  - `defer <id> --commit <sha> --rationale ...` records a reviewed deferral in the manifest.
- `scripts/forks.mjs check|sync|resume|defer|verify`
  - `check` discovers upstream commits since each base touching the fork path, detects moves/restructures, and reports upstream head, local divergence, and pending/deferred state. Shared repositories are fetched once per run.
  - `sync <id> [--to <sha>]` requires a clean pack working tree, fetches upstream, builds base/theirs snapshots and merges against `mods/<id>` using three-way file merges (`git merge-file` semantics for text; explicit add/delete/binary handling), preserving local edits, storing resumable state under `.herdr-glass/state/forks.json`. It never commits or rewrites history. On conflicts it leaves conflict markers, records item IDs/files/upstream and local refs, exits 1, and writes no base update.
  - `resume <id>` continues a recorded sync after conflict resolution.
  - `verify <id>` runs the fork's tests and `herdr-app check` when available; records unverified/blocked honestly.
  - Base commit in `sync/forks.json` is updated only after integration succeeds and required verification passes; on failure it stays at the old base.
  - `defer <id> --commit <sha> --rationale ...` records a reviewed upstream SHA.
- `scripts/release.mjs check|prepare|waive`
  - `check` runs all dimensions and emits the unified report/JSON/work order with exit codes 0/1/2.
  - `prepare` requires a clean tree, applies no remote operations, writes the release report/PR body and prepared local file updates (version bumps, provenance), and prints the planned branch name and commit split for a human/AI to execute under repository git rules. It does not run `git commit`, `git push`, tag, open a PR, or merge.
  - `waive <item> --rationale ... --accept-by ...` records an explicit waiver for unverified/blocked checks in a tracked waiver/supplement file; waivers are shown as waived, not passed.

Common flags: `--json`, `--out <dir>`, `--offline`, `--help`; unknown flags or missing/invalid arguments exit 2. All CLIs share option parsing and report item schema:

```json
{
  "id": "layout.option.pane_gaps",
  "kind": "baseline|dependency|fork|version|legal|test|live|docs",
  "status": "ok|pending|missing|blocked|unverified|deferred|waived|failed",
  "upstreamRef": { "repo": "...", "commit": "...", "path": "...", "tag": "..." },
  "affectedPackFiles": ["layouts/glass-insights.json", "mods/rail-next/main.js"],
  "evidence": ["..."],
  "suggestedAction": "...",
  "acceptance": ["command or check"],
  "applyable": false
}
```

Items are sorted by stable ID; reports include run metadata but canonical JSON used for equality/diffs omits timestamps and absolute paths.

Alternative considered: one monolithic `scripts/sync.mjs`. Rejected because a single file becomes hard to test and mixes network, git, and release concerns; shared libs keep safety logic in one place.

### 3. Herdr App baseline normalization and diffing

The snapshot analyzer reads a Herdr App checkout at the pinned commit:

- `defaults/layouts/main.json` — root fields, layout `options` declarations with type/default/description, `preview`, node schema fields (`veil`, `focus_lone`, `rounded`/corners, `program_background`, pane headers, stack/row/column schema fields, hidden-tab behavior references), and node content mod references.
- `defaults/keys.json` and `defaults/keys.macos.json` — normalized binding tables (`section`, `key`, `action`), with platform differences retained.
- `defaults/mods/*` — inventory of mod IDs, file lists, and content hashes.
- Feature references — selected `CHANGELOG` sections, `herdr.d.ts` / `defaults/AGENTS.md` symbols, command names, and layout schema docs that explain option/behavior changes. References are included as evidence, not parsed as an unstable full AST.

Normalized baseline schema (versioned): `schemaVersion`, `herdrApp {tag, commit}`, `layout { root, schema, options, preview }`, `keys { global, layout:<id>, mod:<id> }`, `mods [{ id, files[{path, sha256}] }]`, `features [{ id, ref, summary }]`.

Stable item IDs are derived from canonical normalized paths, never array positions, e.g. `layout.option.pane_gaps`, `layout.root.preview`, `layout.node.veil`, `keys.layout:glass-insights.alt-1`, `mods.sheet-tabs`, `feature.<slug>`. For shipped mod changes, diff items are keyed by mod ID plus the upstream changed file path (e.g. `mods.sheet-tabs.main.js`) with old/new hashes in evidence, so repeated runs and unrelated rebuilds are stable.

Classifications:

- Pack value/behavior matches baseline → `adopted`.
- Pack intentionally differs and a disposition with evidence/rationale exists → `deliberately-different` (or `deferred` while explicitly reviewed).
- Baseline item absent from pack with no disposition → `missing`; new upstream item not yet reviewed → `pending-review`.
- Replaced shipped mods are compared through `shipped-mod-map`; each upstream change maps to our replacement mod and must be ported or declined with evidence. Used-as-is shipped mods are compared but never copied over our custom versions implicitly.

Comparison modes: pinned-baseline vs pack (always offline), and old-pin vs candidate (`--candidate`) to show what changed upstream; both use the same IDs and classification rules.

Target adoption mechanics:

- `layouts/glass-insights.json` root gains an `options` object matching shipped `main` defaults (`pane_gaps`, `sidebar_button`, `space_marks`, `helpers`) unless an explicit override disposition exists; `preview`, `veil`/`focus_lone`, rounded corners, `program_background`, pane header branch labels, hidden-tab overflow, and heading counts are ported into our layout and mods.
- Options are functional, not decorative: pack mods read layout options or mapped props (`layoutOptions()`-style host access where supported) so changing an option in Settings > Look visibly affects our sidebar/tabs/panels; work-order acceptance includes a live `herdr-app check` or runtime verification.
- Shipped `main.json` option declarations embed `set` patches referencing Herdr main node IDs (e.g. `sheet`, `main`, `panel`) that do not exist verbatim in `glass-insights`. Adoption MUST preserve option metadata (`kind`, `label`, `description`, `default`, `choices`) and either rewrite each `set` target to the corresponding glass node ID where semantically valid, or implement the behavior in our pack mods via `layoutOptions()`/props and omit or adapt incompatible `set` patches. Blindly copying `set` patches is invalid.
- Initial pin is v0.1.21 (resolve and record its exact tag commit SHA during implementation). Seeded initial gap items from analysis: default keys (`f2`, `shift-f2`, `ctrl-?`, `alt-1..9`), hidden-tab overflow counts/popups, missing `options`, `preview`, folder+branch pane headers, `veil`/corners/`program_background`, Agents heading counts, `helpers` fold persistence, and an operational note for stale layout/symlink cleanup (not an automatic destructive action).
- Safe deterministic apply covers keys added add-only to `keys.fragment.json` and bookkeeping only. Everything semantic remains in the work order for human/AI execution and evidence capture.

Alternative considered: automatically overwrite `glass-insights.json` from `main` plus a mask. Rejected because the layout is extensively customized and replacement mods differ; explicit dispositions plus functional checks are safer and auditable.

### 4. Provenance, dependency updates, and legal outputs

- A loader builds one provenance model from `sync/forks.json`, `vendor.json`, `requirements.json.helpers`, and original mod directories. Every directory under `mods/` must be classified; every vendor destination and helper source must appear once.
- `PROVENANCE.md` keeps generated tables for original/forked/vendored/helper sections, bounded by markers, populated from the model; hand-written sections (third-party code line tables, icon notes) stay outside the markers. Validation checks that every manifest entry appears, base commits/licenses match, and `NOTICE`/`LICENSES` files exist for every external source. `NOTICE` is validated against the model and license files; missing or mismatched outputs fail `deps check` and release.
- Update flow per source: fetch candidate commit into temp checkout, validate source path (same checks as `vendor.mjs`), compare destination content against the current pinned upstream content hash (local edit detection), plan file/legal updates, then write atomically per source (temp staging + rename) and update the pin last. Failure rolls back that source only.
- `requirements.json.helpers` updates use the same source fetch/validation and refresh the helper build pin; the binary is rebuilt by `install.mjs` as before, not committed.
- A deferral records `reviewedCommit`, `rationale`, and reviewer/date. Release check distinguishes a deferral matching the current candidate from a forgotten stale pin.

### 5. Fork sync mechanics

- Fetch upstream into temp checkout, list commits in `baseCommit..candidate` touching the upstream path using `git log --name-status`; follow renames/path moves when the old path disappears and report the new path.
- Build three snapshots: base content (upstream at base), theirs (upstream at candidate), ours (`mods/<id>`). Map relative paths so upstream-relative layout maps to our mod-relative layout.
- Integrate per file with three-way merge: text files via `git merge-file`; added/deleted files handled explicitly (add if absent locally, preserve local edits; delete only if locally unchanged); binary files surfaced as conflicts for explicit decision.
- On success, run fork tests and `herdr-app check` (recorded unverified if absent), bump version per convention (`preview-plus` patch/`-glass.<n>` rule; layout version bump when layout changes), and update `sync/forks.json` base commit in the same working-tree change set. On conflict or test failure, base stays unchanged, state is stored for `resume`, and exit is 1.
- No git history rewriting or commits by the script; the human/AI commits the resulting change as new conventional commits. Shared upstream bases still sync independently.

### 6. Release workflow and AI loop

- `release.mjs check` runs: baseline check (offline-capable), deps check (online unless `--offline`), forks check, version-bump validation (layout `version`, versioned mods like `preview-plus` when changed vs last tag), provenance/licenses validation, docs/release-notes presence check, static tests (`node --test tests/*.test.cjs`), and live `herdr-app check` on affected mods/layout. Live commands record command, exit code, and output summary; absence of `herdr-app` yields `unverified`/`blocked`, never `ok`.
- The release gate fails (exit 1) for missing/pending baseline items, stale pins without deferral, pending fork syncs without deferral, missing version bumps, provenance/test failures, or unwaived unverified/blocked items. Waivers require explicit item ID, rationale, and acceptor and are written to a tracked release waivers file (or the release report when preparing a PR), and shown as `waived`.
- `release.mjs prepare` requires clean tree, writes the release report (pinned target, dispositions, updates/deferrals, fork states, versions, commands/results), PR body, and prepared file updates (version bumps, generated provenance) to the working tree, and prints the planned branch name and commit split. It never runs commit/push/tag/PR/merge.
- Repo documentation: add `AGENTS.md` at repo root and a `docs/upstream-sync.md` (or `docs/release-workflow.md`) workflow guide describing commands, modes, outputs, exit codes, and the AI loop: run the check script, read the work order JSON/Markdown, apply safe deterministic updates via command, perform semantic porting in code, record disposition evidence, rerun checks, never mark done without evidence. Optionally add an OpenCode command/skill that invokes the same scripts and works the plan; the scripts remain the single source of truth.
- Deterministic exit codes across all four CLIs: 0 clean/complete, 1 pending/gaps/failures/unwaived, 2 usage or runtime error (bad args, unreadable manifest, missing required local prerequisite).

Alternative considered: have the AI drive ad-hoc git commands directly. Rejected because results would not be deterministic or auditable; the scripts produce the plan and acceptance checks and the AI executes the semantic items.

### 7. Testing and verification

- Add fixture-based tests under `tests/` using the Node test runner and temporary directories/repos only:
  - baseline analyzer fixtures for shipped `main` layouts/keys/mods, stable IDs and ordering, offline cache success/missing-cache failure, disposition persistence, replaced-mod mapping, add-only key merge preserving existing bindings.
  - dependency tests: local git fixture repos for newer-commit discovery, unchanged/up-to-date, offline/unreachable error, update success with license refresh, symlink/path-escape refusal, fetch/missing-commit failure rollback, local-edit refusal, deferral vs stale classification, duplicate-pin validation.
  - fork tests: clean 3-way sync preserving local edits, conflict detection and resumable state, path move detection, deferral recording, base update only after verification, version bump detection, clean-tree guard.
  - release tests: exit codes 0/1/2, waiver handling, `herdr-app` absent reported unverified/blocked, PR body/report contains required audit fields, prepare makes no git remote changes.
  - AI work-order schema test verifying required item fields and deterministic sorting.
- Reuse existing `scripts/vendor.mjs` safety tests/behavior by running existing suite plus new tests; verify `node --test tests/*.test.cjs` passes. Integration test runs `herdr-app check` when available and records unverified when absent (tests must not require it). All tests use built-ins only, temp dirs cleaned up, and no network dependency by default (network paths tested via local bare repos or injected command stubs).

## Risks / Trade-offs

- [Fork 3-way merges conflict or mismatch when upstream restructures paths] → Detect path moves, keep per-file three-way handling, surface conflicts with resumable state, allow explicit deferral with reviewed SHA.
- [Replacing shipped mods could still hide upstream improvements] → Enforce `shipped-mod-map` coverage and require port or evidence-backed decline per changed shipped mod.
- [Copying options into layout JSON without behavior] → Work-order acceptance checks require option behavior in mods and verification; status cannot be adopted without evidence.
- [Blindly copying `main.json` option `set` patches that target absent Herdr node IDs (e.g. `sheet`, `main`, `panel`)] → Preserve option metadata, rewrite targets to glass node IDs only where semantically valid or implement via `layoutOptions()`/props, and verify behavior with `herdr-app check` or tests; incompatible patches are adapted or omitted rather than copied.
- [Local edits overwritten by vendor update] → Hash/content check against recorded pin, refuse and recommend fork conversion, atomic per-source writes.
- [`herdr-app` unavailable leading to false green] → Treat as `unverified`/`blocked`; release gate requires explicit waiver.
- [Network failures or slow fetches] → `--offline` with checked-in baseline and cache, blobless shallow fetches, per-source error isolation, temp cleanup.
- [Determinism drift from timestamps/host paths/order] → Sort keys/items, canonical JSON without timestamps or absolute paths in compared outputs, stable ID derivation.
- [Scripts accidentally committing/pushing] → No git write commands in sync/update/release prepare; clean-tree guard; tests assert no refs/remotes change.
- [Duplicate or contradictory pins across old and new manifests] → Shared loader validation fails with both sources named; preserve existing `vendor.json`/`requirements.json` fields.

## Migration Plan

1. Land manifests (`sync/herdr-app.json`, `sync/forks.json`, `sync/dispositions.json`, `sync/shipped-mod-map.json`), baseline snapshot for v0.1.21, shared libs, and extracted vendor core with parity tests.
2. Add CLIs, tests, and docs/`AGENTS.md`; keep existing `scripts/vendor.mjs`, `scripts/install.mjs`, and tests working.
3. Seed initial baseline gaps (keys, hidden tabs, options, preview, pane header branch, veil/corners/`program_background`, heading counts, helper fold persistence) as pending items, then adopt them in follow-up implementation work until the baseline check is clean or explicitly disposed.
4. Rollback is ordinary revert of the added files/commits; existing install path and vendored pins remain untouched until explicit update commands are run.

## Open Questions

None blocking. The exact commit SHA for tag `v0.1.21` must be resolved from upstream during implementation and recorded in the manifest; whether to add an optional OpenCode command wrapper can be decided after the docs and scripts exist without affecting requirements or tasks.
