# Herdr Layout Recipe — `glass-insights`

This repository packages the `glass-insights` Herdr App layout and all the mods it uses (original, forked and vendored third-party), following the `herdr-layout` layout-pack convention.

## Compatibility

- **Herdr App:** `>= 0.1.19` (relies on shipped mods `workspace-chrome`, `workspace-status`, `worktree`, `agents`, and `picker` — none of which are overwritten by this pack).
- **Platforms:** Linux and macOS.
- **Provenance:** See [`PROVENANCE.md`](./PROVENANCE.md) for forked mods, base commits, and the third-party mods shipped unchanged (commits in `vendor.json`).

## Contents

- `layouts/`
  - `glass-insights.json` — translucent layout with sidebar rail, T3 inbox stack, right panel (`better-files`, `better-changes`, `markdown-browser`, `web-browser`, `branch-pr`, `ci-dash`, `over9k-prompts`, `vitals`, `lanes-board`), an Insights tab (`insights`), `usage-limits-fleet-canary` bar, and background daemons (`tui-prefix`, `agent-names`, `agent-resume`, `quota-resume` — off by default and toggled in the Insights tab, `fleet-resources`, `goto`).
- `mods/` — every mod the layout uses: original mods, forks, and third-party mods shipped unchanged (see `PROVENANCE.md`). The third-party content is copied by `scripts/vendor.mjs` from the commits in `vendor.json`.
- `requirements.json` — the programs the mods run, with install hints, plus the pinned `branch-pr` helper. `scripts/install.sh` reads it.
- `scripts/install.sh` — installs the pack into the Herdr App home (see Installation).
- `keys.fragment.json` — the `ctrl-space` prefix map (`ctrl-space ?` opens the cheatsheet), recommended `layout:glass-insights` and mod-scoped keybinding fragments, plus a `terminal` section that hands `ctrl-n` to the focused program, so Neovim keeps completion (Herdr App bindings cannot depend on the program, herdrdev/herdr-app#745), and binds `ctrl-left`/`ctrl-right` everywhere to `tui-prefix.prev-subagent`/`next-subagent`, which cycle the focused coordinator and its sub-agents; programs no longer get those keys. The merge is add-only, so an existing keys.json keeps its own `ctrl-left`/`ctrl-right`. `ctrl-n` then no longer runs `agent.next` while a terminal has focus; bind `agent.next` to another key if you use it.

## Installation

### Script (recommended)

```bash
git clone https://github.com/mdiloreto/herdr-glass.git
cd herdr-glass
scripts/install.sh                 # report only, writes nothing
scripts/install.sh --apply         # install or update the pack
scripts/install.sh --yes           # optional: --apply, then install missing programs
herdr-app do layout.switch --name glass-insights
```

Options:

- `--check`: the default. Reports what is missing or out of date. Exits 0 when nothing is, 1 otherwise.
- `--apply`: installs or updates the pack's mods and layout in the app home. Merges `keys.fragment.json` into `keys.json` add-only (backup `keys.json.bak-herdr-glass-<time>`). Builds the `branch-pr` helper at its pin, writes `mods/insights/runtime.json`, and runs `herdr-app check` on each mod it installed or updated. It never installs programs. It never overwrites Herdr App's shipped items, items it did not install, or files edited locally: it reports them. Ownership is recorded in `<app-home>/.herdr-glass.json`.
- `--yes`: `--apply`, then installs missing programs. It uses brew on macOS, and pacman, apt-get or dnf with sudo on Linux. For `terminal-browser` it runs the installer from `https://terminal-browser.sh/install` with `TERMINAL_BROWSER_SKIP_SETUP=1`, so it adds no agent skills.
- `--link`: symlinks mods to this checkout instead of copying them. Use it for a checkout kept current with `git pull`.
- `--no-keys`: leaves `keys.json` alone.
- `--app-home DIR`: the Herdr App home. Default: `$HERDR_APP_HOME` or `~/.config/herdr-app`.

Layouts are composed as they are installed: the pack's `layouts/<name>.json`, then `overlays/<platform>.json`, then `<app-home>/glass.local.json`, each an RFC 7386 merge patch per node id. Linux gets `overlays/linux.json` automatically, because macOS and Windows add their layers' alpha in the renderer and Linux does not.

For agents following Herdr's layout-sharing convention: run `scripts/install.sh` first and show the person the report. Get the person's yes before `--apply`, because it fetches and builds the `branch-pr` helper and adds global bindings to `keys.json`, and again before `--yes`, which implies `--apply` and also runs package managers with sudo and downloads terminal-browser's installer.

### Via `dotfiles-plugins`

This pack is tracked under `config.plugins.herdr-glass` in `mdiloreto/dotfiles`:

```bash
# Sync from remote main (cloned into ~/.local/share/dotfiles-plugins/herdr-glass)
dotfiles-plugins sync --only herdr-glass

# Or develop directly against a local clone
HERDR_LAYOUT_ROOT=~/vscode/herdr-glass dotfiles-plugins sync --only herdr-glass
```

`dotfiles-plugins` symlinks each mod listed in `modDirs` from the clone into `~/.config/herdr-app/mods/` (and runs `touch -h` on the links after a pull so Herdr reloads them). It still copies the listed layouts and themes, refusing to overwrite Herdr App shipped files (`layouts/main.json`, `layouts/.state/`, shipped mods, etc.). An existing mod directory is replaced by the link only when it is byte-identical to the clone's copy. After its sync, dotfiles now runs `scripts/install.sh --apply --link --no-keys`.

### Manual installation

1. Copy `layouts/glass-insights.json` into `~/.config/herdr-app/layouts/`.
2. Symlink or copy each folder in `mods/` into `~/.config/herdr-app/mods/`. `scripts/install.sh --apply` also builds the `branch-pr` helper and writes `mods/insights/runtime.json`. By hand, follow `helpers` in `requirements.json` for the helper and put this machine's absolute Node path in `mods/insights/runtime.json`.
3. Merge the sections from `keys.fragment.json` into `~/.config/herdr-app/keys.json`. Add the keys into a section that already exists (such as `terminal`) instead of replacing it, so its other bindings survive.
4. Select `glass-insights` via `layout.switch` in Herdr App.

## Upstream sync and release workflow

Maintaining `glass-insights` follows [`docs/upstream-sync.md`](./docs/upstream-sync.md):

- `node scripts/upstream.mjs check|plan|apply|snapshot|dispose` compares the
  checked-in Herdr App baseline with the layout/keys, emits an AI work order,
  applies only safe add-only key updates, and records reviewed dispositions.
- `node scripts/deps.mjs check|update|defer` validates provenance/licenses,
  discovers newer vendored/helper pins, applies validated updates and records
  reviewed deferrals.
- `node scripts/forks.mjs check|sync|resume|verify|defer` discovers upstream
  fork commits (including moved paths), performs resumable three-way merges
  without rewriting history, verifies tests and `herdr-app check`, and bumps
  versions per convention.
- `node scripts/release.mjs check|prepare|waive` runs the unified release
  checklist and audit report, records explicit waivers for unverified/blocked
  items, and prepares local release artifacts/version bumps. `prepare` never
  commits, pushes, tags, opens a PR or merges.

Work-order items require recorded files/commands/evidence before being marked
resolved. See [`AGENTS.md`](./AGENTS.md) for the concise AI loop.

## Prerequisites

[`requirements.json`](./requirements.json) lists every program the mods run, which mods need it, and how to install it. `scripts/install.sh` reports the missing ones.

## License

MIT, see [`LICENSE`](./LICENSE). Forked mods keep their upstream licenses: see [`NOTICE`](./NOTICE) and [`LICENSES/`](./LICENSES/).
