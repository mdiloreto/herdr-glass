# Tasks

## 1. Manifests, shared core, and provenance model

- [x] 1.1 Add `sync/herdr-app.json` pinned to Herdr App release `v0.1.21` with its resolved immutable 40-hex commit, `sync/shipped-mod-map.json` mapping shipped/replaced/used-as-is mods, `sync/forks.json` with all existing forks from `PROVENANCE.md` (repo, path, base commit, license, notes), an empty/initial `sync/dispositions.json`, and `.herdr-glass/` to `.gitignore`; verify a manifest validation test passes that checks SHAs, required fields, every fork mod path exists, and no duplicate destinations.

- [x] 1.2 Extract `scripts/lib/vendor-core.mjs` from `scripts/vendor.mjs` and add `scripts/lib/sync-common.mjs` and `scripts/lib/git-pin.mjs` (item/report schema, deterministic sorting and canonical JSON, Markdown/JSON/work-order renderers, atomic writes, clean-tree guard, exit codes 0/1/2, temp pinned git checkouts with cleanup); verify existing vendor safety behavior and tests still pass and new core tests in `tests/sync-common.test.cjs` pass.

- [x] 1.3 Implement the unified provenance loader/validator across `sync/forks.json`, `vendor.json`, `requirements.json.helpers`, and `mods/`, generating/validating the manifest-backed `PROVENANCE.md` tables and checking `LICENSES/`/`NOTICE` against upstream commits; verify `tests/provenance.test.cjs` covers complete inventory, drift in generated provenance, duplicate/conflicting pins, and missing license files, and run it.

## 2. Herdr App baseline analysis and initial adoption

- [x] 2.1 Implement the baseline snapshot analyzer for a pinned Herdr App checkout covering `defaults/layouts/main.json` schema/options/preview/node fields, shipped keys files, shipped mods with content hashes, and feature references; generate and check in `sync/baselines/v0.1.21.json`; verify determinism (two runs byte-identical) and analyzer fixture tests in `tests/upstream-baseline.test.cjs` pass.

- [x] 2.2 Implement baseline comparison and classification (pinned baseline vs pack, old pin vs candidate, stable path-derived IDs, shipped-mod replacement mapping so upstream changes to replaced mods are never suppressed, dispositions persistence, offline cached-baseline mode and clear missing-cache failure); verify `tests/upstream-baseline.test.cjs` covers stable IDs, replaced-mod changes, disposition persistence, offline success, and missing baseline exit 2.

- [x] 2.3 Implement `scripts/upstream.mjs` (`check`, `plan`, `apply`, `snapshot`, `dispose`) with Markdown/JSON/work order outputs containing item IDs, upstream refs, affected files, evidence, suggested action, and acceptance checks; deterministic apply only handles add-only default key adoption into `keys.fragment.json` and bookkeeping; verify `tests/upstream-cli.test.cjs` covers exit codes, read-only check, add-only key merge preserving existing keys, refusal of semantic apply, and work-order schema, and document the baseline commands in `docs/upstream-sync.md`.

- [x] 2.4 Adopt the seeded layout-level baseline items in `layouts/glass-insights.json` (`options` with shipped `main` defaults `pane_gaps`, `sidebar_button`, `space_marks`, `helpers`; `preview`; schema fields; add-only default keys `f2`/`shift-f2`/`ctrl-?`/`alt-1..9` where appropriate) with functional option handling in the relevant pack mods rather than JSON-only copying; preserve option metadata (`kind`, `label`, `description`, `default`, `choices`) and adapt option `set` patches targeting absent Herdr node IDs (e.g. `sheet`, `main`, `panel`) by rewriting them to valid glass node IDs where semantically valid or implementing the behavior in pack mods via `layoutOptions()`/props; verify `node --test tests/*.test.cjs`, choosing each option visibly changes the intended glass behavior, `herdr-app check` passes when available (otherwise recorded unverified), run `scripts/upstream.mjs check --json` reporting these items adopted or explicitly disposed with evidence, and record dispositions.

- [x] 2.5 Port the seeded mod-level baseline gaps into the pack's mods (hidden-tab overflow counts/popups, folder+branch pane headers, pane `veil`/corners/`program_background`, Agents heading counts, `helpers` fold persistence, and option-driven behavior in sidebar/tabs/panels) with tests covering the changed mod behavior; verify new/updated mod tests pass, `scripts/upstream.mjs check --json` has no unresolved missing/pending items for these, and any intentionally declined item has a `deliberately-different` disposition with evidence and rationale.

## 3. Third-party dependency updates

- [x] 3.1 Implement `scripts/deps.mjs check` discovery for every vendored source and helper pin, reporting current pin, latest candidate commit/release, changed paths, and provenance/license validation, with per-source offline/unreachable errors and no partial writes; verify `tests/deps.test.cjs` using local bare git fixtures covers newer commit, up-to-date, offline/unreachable, local-edit detection, and duplicate-pin failure.

- [x] 3.2 Implement `scripts/deps.mjs update` for explicit per-source or all updates with vendor-core validation (no symlinks/path escapes/`.git`), license/notice refresh, atomic per-source writes, pin update only after success, rollback/isolation on failure, refusal to overwrite locally edited destinations with a fork suggestion, and no commits/pushes; verify `tests/deps.test.cjs` covers success, symlink/path-escape refusal, fetch failure rollback, local-edit refusal, and unchanged untouched sources.

- [x] 3.3 Implement `scripts/deps.mjs defer` with reviewed commit/rationale recording and wire dependency statuses into the unified item model so explicit deferrals differ from forgotten stale pins; verify tests cover deferral matching candidate vs stale unreviewed pins and update the dependency section of `docs/upstream-sync.md` with the documented commands passing a `--help`/doc consistency check.

## 4. Fork upstream sync

- [x] 4.1 Implement `scripts/forks.mjs check` discovery of upstream commits since each fork's recorded base touching the fork path, including path moves/restructures, upstream head/local divergence, shared-repo fetch deduplication, and up-to-date/deferral states; verify `tests/forks.test.cjs` with local git fixture repos covers commits touching path, path move, up-to-date, and unreachable upstream.

- [x] 4.2 Implement `scripts/forks.mjs sync` and `resume` with clean-tree guard, temp checkouts, three-way per-file integration preserving local edits, add/delete/binary handling, conflict items with IDs/files/commits and resumable ignored state, base commit update only after successful integration and verification, version bump conventions (`preview-plus` and layout root when changed), and no commits or history rewriting; verify `tests/forks.test.cjs` covers clean sync, conflicting sync, resume after resolution, failure keeping base unchanged, and clean-tree refusal.

- [x] 4.3 Implement `scripts/forks.mjs verify` and `defer`, recording mod tests and `herdr-app check` results honestly (unverified/blocked when absent) and reviewed deferrals; verify tests cover verification pass/fail/unavailable and deferral versus pending classification, and add the fork commands and workflow to `docs/upstream-sync.md`.

## 5. Unified release workflow

- [x] 5.1 Implement `scripts/release.mjs check` combining baseline, dependencies, forks, version bumps (layout root and versioned mods), provenance/licenses, docs/release notes, static tests (`node --test tests/*.test.cjs`), and live `herdr-app check`, with honest `unverified`/`blocked` status when the app is unavailable, explicit recorded waivers, and deterministic exit codes 0/1/2; verify `tests/release.test.cjs` covers clean 0, pending/gap/failure 1, usage/runtime 2, unwaived unavailable app, and waived item.

- [x] 5.2 Implement `scripts/release.mjs prepare` writing the release report (pinned baseline target, dispositions, updates/deferrals, fork states, changed versions, commands/results), PR body, and planned branch/commit split without running commit/push/tag/PR/merge and with a clean-tree guard; verify `tests/release.test.cjs` checks required audit fields, prepared files, and that git refs/remotes are unchanged.

- [x] 5.3 Implement `scripts/release.mjs waive` recording explicit waivers and update `docs/upstream-sync.md` plus `README.md`/`RECIPE.md` workflow notes for release check/prepare/waive; verify documented commands match `--help`, waiver tests pass, and run `node --test tests/*.test.cjs`.

## 6. AI workflow and integration verification

- [x] 6.1 Add root `AGENTS.md` and finish the AI-executable loop documentation in `docs/upstream-sync.md` (commands, modes, exit codes, JSON/work-order schema, evidence requirements, disposition/deferral recording, optional OpenCode command or skill that invokes the scripts); verify a documentation test or command check confirms documented paths/scripts exist and the work-order schema test in `tests/sync-common.test.cjs` passes.

- [x] 6.2 Run the full verification pass: `node --test tests/*.test.cjs`, provenance/legal validation, `scripts/upstream.mjs check --offline --json`, `scripts/deps.mjs check --json`, `scripts/forks.mjs check --json`, and `scripts/release.mjs check --json`, recording `herdr-app check` as unverified if the app is absent; verify exit codes follow the documented contract, no script performed commits/pushes, and the initial seeded baseline items are adopted or explicitly disposed with evidence.
