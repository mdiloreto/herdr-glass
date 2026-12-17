# Proposal

## Why

`glass-insights` began as a clone of Herdr App's `glass` layout at 0.1.16 and replaces several shipped mods with local forks, while third-party mods are pinned across `vendor.json`, `requirements.json`, and prose in `PROVENANCE.md`. Nothing currently checks whether Herdr App's shipped `main` layout or shipped mods gained new options, schema fields, or fixes, whether vendored mods and the `branch-pr` helper have newer upstream commits, or whether our forks have diverged from upstream. Releases must inherit every shipped `main` option and improvement by default and keep provenance, licenses, and pins correct without relying on memory or ad-hoc commands.

## What Changes

- Add a pinned Herdr App baseline manifest and a normalized baseline of shipped `main` (layout schema, `options`/defaults, `preview`, shipped mods with hashes, default keys, feature references), with an upstream release diff that classifies every stable item as adopted, deliberately-different, missing, or pending-review.
- Add a deterministic check/plan/report workflow that produces human Markdown, stable JSON, and an AI work order; safe deterministic changes may be applied by command, while semantic port work is performed by a human or AI following the work order.
- Add machine-readable provenance for vendored sources, helpers, and forked mods (reusing `vendor.json`/`requirements.json` where practical), generated and validated `PROVENANCE.md`/`LICENSES/`/`NOTICE` output, newer-commit discovery, and safe, atomic, non-committing updates with explicit deferrals.
- Add fork upstream sync: discovery of upstream commits since each fork base, integration as new commits on our history (no rewrite/force-push), resumable conflict surfacing for AI/human resolution, verification with mod tests and `herdr-app check`, and explicit deferrals.
- Add a unified release workflow that runs all checks, records live-check status and waivers honestly, prepares release changes (branch, commits, PR body/report) without pushing or tagging, documents the AI-executable loop in the repo, and uses deterministic exit codes.

## Capabilities

### New Capabilities

- `upstream-app-baseline`: pinned Herdr App release, normalized shipped `main` baseline, upstream release diff with stable item IDs and dispositions, inherited-by-default target model, deterministic reports/work order, and safe apply of deterministic updates.
- `third-party-updates`: machine-readable provenance for vendored sources, helpers, and pack content; legal output validation; newer-pin discovery; safe update application with deferrals and rollback/failure isolation.
- `fork-upstream-sync`: fork inventory and provenance, upstream discovery since base, non-rewriting integration of upstream into forks, conflict handling and resumable state, verification, version bumps, and deferrals.
- `release-workflow`: unified release check/plan/report across baseline, dependencies, forks, versions, provenance/licenses, docs/notes, static tests, and live `herdr-app check`; release preparation without push/tag/merge; shared machine-readable results, repo AI workflow docs, and deterministic exit codes.

### Modified Capabilities

None. No OpenSpec capability specs exist in this repository yet.

## Impact

- New planning and operating assets: a Herdr App baseline manifest and cached normalized baseline, a fork manifest (or extended sync manifest), scripts for upstream baseline, dependencies, forks, and release (Node built-ins only, reusing `scripts/vendor.mjs` safety rules and `scripts/install.mjs` conventions), generated legal/provenance outputs, repo workflow docs, and tests.
- Affects `layouts/glass-insights.json` (initial adoption of `main` v0.1.21 options/schema behavior where our mods support it), forked mods and shipped-mod overrides, `keys.fragment.json`, `PROVENANCE.md`, `vendor.json`, `requirements.json`, and release/version bookkeeping.
- Does not change `scripts/install.mjs` network behavior: install-time and runtime remain offline with respect to upstream sync; sync/release scripts are explicit developer commands.
- Scripts never commit or push; release preparation respects the repository's git and account rules.
