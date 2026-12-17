# Repository instructions (herdr-glass)

This repository ships the `glass-insights` Herdr App layout and its mods. See
[`docs/upstream-sync.md`](./docs/upstream-sync.md) for the full workflow guide
and `openspec/changes/upstream-sync-release-flow/` for the OpenSpec change.

## Workflow commands

```sh
node scripts/upstream.mjs check|plan|apply|snapshot|dispose   # Herdr App baseline
node scripts/deps.mjs check|update|defer                      # vendored mods/helpers
node scripts/forks.mjs check|sync|resume|verify|defer         # forked mods
node scripts/release.mjs check|prepare|waive                  # unified release
```

Run the scripts with `--root <repo>` (defaults to the repository/cwd) and
`--json` for canonical machine-readable reports/work orders. Use
`--repo-map` or `HERDR_GLASS_REPO_MAP` for local test repositories and
`--herdr-app`/`HERDR_APP_BIN` for the Herdr App binary.

## AI execution loop

1. Run the relevant `check` (or `release.mjs check --json`) and read the JSON
   `items`/work order. Items carry stable `id`, `status`, `upstreamRef`,
   `affectedPackFiles`, `evidence`, `suggestedAction` and `acceptance`.
2. Apply only safe deterministic updates with `upstream.mjs apply` or explicit
   `deps.mjs update`. Follow the work order for semantic edits; never blindly
   copy shipped layout node IDs/set patches into `glass-insights`.
3. Verify every change with the item's acceptance commands (for example
   `node --test tests/*.test.cjs`, `node scripts/lib/provenance.mjs check`,
   and `herdr-app check mods/<id>` when available). `herdr-app` absence, or an
   installed app older than `requirements.json` `herdrApp.minVersion`, is
   reported `unverified`/`blocked`, never `ok`; affected layouts are validated
   statically because `herdr-app check` accepts mod folders only.
4. Record reviewed decisions with evidence: `upstream.mjs dispose`,
   `deps.mjs defer` / `forks.mjs defer`, or `release.mjs waive` (waivers only
   for unverified/blocked items). A work item is complete only when the
   changed files, commands run, results, and passing acceptance checks are
   recorded in the report/disposition/deferral/waiver. Do not mark items done
   without evidence.
5. `release.mjs prepare` is local-only: it may write version bumps, generated
   provenance, release report and PR body, but never runs `git commit`,
   `git push`, tags, PR creation or merge. Commit/publish only through the
   repository's normal git/PR rules and account routing.

Do not edit vendored mods under `mods/` directly (change `vendor.json` through
`deps.mjs update`), and do not edit `PROVENANCE.md` tables by hand; refresh
them from the manifests.
