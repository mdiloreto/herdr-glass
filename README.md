# herdr-glass

A translucent [Herdr App](https://github.com/herdrdev/herdr-app) layout for working with coding agents: spaces and agents on the left, files, diffs, pull requests and CI on the right, usage limits along the bottom.

![The glass-insights layout: spaces and agents in the sidebar, an agent and a shell side by side, the Changes panel open](docs/images/hero.webp)

The screenshots show made-up demo data in an isolated Herdr App on Linux, with the translucent window placed over a sample wallpaper. Blur behind the window depends on your system.

## Features

### Spaces, agents and Inbox

Group spaces into colored folders. Below them, agents are sorted into Needs you, Done, Working and Idle, with sub-agents nested under the agent that started them. `ctrl-space i` swaps the sidebar for an Inbox where you can settle or snooze agents.

<img src="docs/images/sidebar.webp" alt="Sidebar with space folders and grouped agents, next to the Inbox view" width="556">

The agents list and the Inbox are two views of one sidebar, shown side by side here.

### Back and Forward

In `glass-insights`, the arrows next to the workspace breadcrumb revisit tabs across spaces and restore the last focused pane and side panel. Right-click either arrow for recent workspaces, or use **Go Back** and **Go Forward** in the command palette. The optional layout shortcuts are `ctrl-space alt-left` and `ctrl-space alt-right`. The mod stores up to 100 tab visits and 100 recent workspace IDs locally across restarts.

### Changes

Stage, commit and amend, browse commit history, and open diffs inline or side by side. It does not fetch, pull, push or discard.

![A diff in the middle tab with staged and unstaged files in the Changes panel](docs/images/changes.webp)

### Files

A read-only tree of the focused pane's folder with git status marks and a file viewer. Right-click a file to send its path and a prompt to an agent.

![The Files panel with a source file open in the viewer](docs/images/files.webp)

### Markdown

Lists the repository's Markdown files (outside a repository, those up to three folders deep) and the ones your terminal mentioned. Opens a rendered preview beside the pane, with a source view that can edit and save files on this machine.

![A rendered README beside an agent, with the Markdown file list](docs/images/markdown.webp)

### Web

Web lists listening ports on the active space's machine. Enter a URL or port and choose **Terminal** to open [terminal-browser](https://terminal-browser.sh) beside your agent on that machine, or **Laptop** to open your laptop's default browser. Enter also opens the URL in Terminal.

Ctrl/Cmd-clicked links use Herdr's native browser by default—including local `localhost` links on the machine running Herdr App—while **remote** `localhost` links open in Terminal on that remote machine automatically (no ephemeral port-forwarding needed). Press **Ctrl+Space** then **u** (or **Cmd+Shift+U**) for Terminal, or **Ctrl+Space** then **Shift+U** for Laptop, before clicking any link to choose its destination once within 30 seconds. New browser panes reuse an existing `terminal-browser` in the tab (opening a new browser tab) or split into a balanced harmonic grid, and connect to a live `herdr-browser.sock` when present so agents in the tab share the session. With Web visible, **Ctrl+Space** then **Ctrl+U** opens the URL field in Laptop. See [`docs/specs/web-browser-link-routing-spec.md`](./docs/specs/web-browser-link-routing-spec.md) for the full routing matrix and design.

From a remote space, Laptop can open URLs your laptop can reach. For a remote loopback server, forward its port first (for example, `ssh -N -L 127.0.0.1:5173:127.0.0.1:5173 <ssh-host>`), then open `http://localhost:5173/` from the Web panel in a local space. A server bound to an address your laptop can reach can also be opened by that address.

<img src="docs/images/web.webp" alt="Web panel listing a local development server on port 5173" width="380">

### Pull requests and CI

For GitHub, through `gh`. Read a pull request's description, comments and checks, then comment or merge. Watch Actions runs, rerun, cancel or dispatch them, and download artifacts.

<img src="docs/images/github.webp" alt="A pull request with its reviewers next to a list of GitHub Actions runs" width="800">

The pull request and CI panels are shown side by side here; the app shows one at a time.

### Timeline

Your prompts to the focused local Claude Code, OpenCode, oh-my-pi, or Codex agent, with reply Markdown, duration, output tokens, files changed and commands run when recorded.

<img src="docs/images/timeline.webp" alt="Timeline panel listing four prompts with their duration and tokens" width="380">

### Usage limits

Claude and Codex rate-limit windows in the bottom bar; hover for reset times. OpenCode and Pi show token spend instead. Every five minutes the bar asks the `claude` and `codex` command line tools for these numbers, so install and sign in to the ones you want shown.

<img src="docs/images/usage.webp" alt="Usage card with five-hour and weekly limits above the bottom bar" width="720">

### Insights

A token dashboard built from Claude Code, Codex, OpenCode, Pi and Antigravity logs: daily history, streaks and top models. It counts tokens, not cost. With other machines connected, it also shows the Insights results cached on them.

![Insights tab with token totals and a daily heatmap](docs/images/insights.webp)

### Vitals

The Vitals panel shows a card for this computer and each connected machine: CPU, memory, swap, the `/` disk and network, with graphs for CPU, memory and network, and the battery on a Mac. Hover a CPU row for the busiest processes.

### Lanes

The Lanes panel (`ctrl-space alt-l`) shows active `herdr-spawn` lanes grouped by coordinator and ordered by urgency (`HUMAN`, `COORD`, `EXITED`, `STOPPED`, `START`, `WORK`, `DONE`). It reads live labels from `terminals()` without status polling, lets you jump straight to a lane, preview its report or escalation question inline, toggle `lane_owner=human`, and raises tiered notifications (`NOW`, `SOON`, `FYI`) with a mute control.

### Resource alerts

The `fleet-resources` daemon checks this computer and every connected machine every 15 seconds, whether or not any panel is open. It notifies you in Herdr App and on the desktop of the computer you are looking at, so a spike on another machine does not go unseen.

| Alert | Raised when | Cleared when |
| --- | --- | --- |
| CPU | 90% or more for 2 minutes | below 75% for 1 minute |
| Memory, Linux | less than 10% available for 2 minutes | 15% or more available for 1 minute |
| Memory, macOS | memory pressure critical for 2 minutes | below critical for 1 minute |
| Disk, each one | 90% full or more for 30 seconds | below 87% for 1 minute |
| Not answering | no usable sample for 2 minutes, including a machine Herdr marks unavailable | 2 samples in a row succeed |

While the reading stays over the threshold, an alert repeats every 15 minutes (a disk once a day). A repeat, like the first notice, needs the reading to have stayed there for the time in the table, so a single spike sends nothing. A machine that stops answering is announced once per outage. Any alert that clears and returns within the repeat window, including a machine that answers again and goes silent, waits for the window to end. Restarting Herdr App or switching layouts does not repeat a notice sent within that window; after it, a problem that is still there is announced again. When an alert you were told about clears, an in-app notice says it recovered, unless a restart or layout switch came more than a repeat window after the notice. CPU and memory alerts name up to three of the processes using the most CPU, without their arguments; a machine with BusyBox `top` names none.

On macOS only critical memory pressure alerts: a busy Mac can sit at "warn" pressure with its swap nearly full as a matter of course. Swap use is included in memory alerts but never raises one on either system.

Disk alerts cover every writable local disk, while the Vitals panel shows only `/`. Read-only mounts, network and pseudo filesystems, `tmpfs` (except one mounted at `/tmp`) and overlays other than `/` are left out, and a Mac's APFS system volumes count once, as `/System/Volumes/Data`. For an APFS volume the percentage is its container's, which includes the other volumes in it, so it can be higher than the one `df` shows. A single mount cannot be excluded.

The daemon also publishes each machine's latest CPU, RAM and disk % in Herdr shared state, as `fleet-resources.readings`. The disk is `/`, or on a Mac `/System/Volumes/Data` where there is one; a read-only one has no figure. In `glass-insights`, once this computer has another machine added, the bottom bar shows them at its left edge, one pill for each machine on the bar, where there is room.

The daemon runs read-only commands (`uname`, `/proc` reads, `getconf`, `iostat`, `sysctl`, `vm_stat`, `df`, `mount`, `top`, `ps`) on every connected machine, installs nothing on them and needs no root. Machines that report a system other than Linux or macOS are ignored; one that cannot run `sh` reads as not answering. Alerts exist only while a Herdr App window with `glass-insights` is open.

To change the defaults, add `props` to the `content` of the `fleet-resources-daemon` block in [your own copy of the layout](#customize), for example `"content": { "mod": "fleet-resources", "props": { "cpuPct": 95 } }`. An invalid value falls back to the default.

| Prop | Default | Meaning |
| --- | --- | --- |
| `intervalSec` | 15 | Seconds between checks, 5 or more |
| `cpuPct` | 90 | CPU use that raises an alert |
| `cpuClearPct` | 75 | CPU use below which it clears; never above `cpuPct` |
| `memAvailPct` | 10 | Linux: available memory below which it alerts; it clears 5 points higher |
| `diskPct` | 90 | Disk use that raises an alert; it clears more than 3 points lower |
| `holdSec` | 120 | How long CPU, memory or silence must last |
| `repeatMin` | 15 | Minutes between repeats; disks always wait 24 hours |
| `desktop` | `true` | Also send desktop notifications |

To turn it off, run `herdr-app do layout.hide --id fleet-resources-daemon` with the layout shown, then restart Herdr App.

### Go to anything

`ctrl-space space` (or `ctrl-shift-k`) searches agents, panes, tabs and spaces, with a preview of the highlighted terminal. It matches words however you separate them (`autoname`, `auto name`, `auto-name`), forgives small typos, and also looks at the titles pane headers show, terminal ids, terminal titles, an agent's last report and the names a tab or session had before. Earlier names are kept from the moment this version is installed. For pull requests with a local checkout open, type an exact number such as `#50`, or search by PR title or branch. Enter jumps to the matching workspace tab. To find a PR without an open checkout, look it up in the Branch PR sidebar.

<img src="docs/images/goto.webp" alt="Search popup listing agents and tabs with a terminal preview" width="800">

### More

- `ctrl-space w` picks a space and `ctrl-space alt-t` shows the session tree.
- `ctrl-space ?` shows a cheat sheet of prefix keys. It does not list the keys specific to `glass-insights`; see [`keys.fragment.json`](./keys.fragment.json).
- `ctrl-space r` shows every agent grouped by stage, with recaps for Claude Code sessions. Opening it downloads the [herdr-recap](https://github.com/mrolafsson/herdr-recap) program from its GitHub releases onto each machine running Claude Code, checks its checksum, runs it, and has it write out-of-date recaps by asking Claude under your account.
- On Linux, a desktop notification tells you when an agent needs you or finishes.
- Idle agents use the theme's idle grey ring like Herdr's default layout. An agent keeps the state it had while you are in it and updates when you leave. An idle agent with an unsent prompt in Claude Code, Codex, OpenCode or oh-my-pi gets a grey pencil and moves ahead of empty idle agents in the sidebar and `ctrl-space ↑/↓` cycle. Detection may miss custom or unrecognized terminal layouts. Set `showDrafts` to `false` in the layout's agents block to turn it off.
- When a terminal on this machine comes back as a bare shell, for example after a restart, the pack types and runs the command that resumes its Claude Code session, one session every few seconds. This needs the `claude.session` terminal label, set by a statusline or hook that the pack does not ship. A [herdr-spawn](https://github.com/mateo-di/herdr-spawn) lane also gets back its `LANE_MODE` and `LANE_COORDINATOR` variables, read from the terminal's `lane_mode` and `lane_of` labels, and its brief. To turn it off, run `herdr-app do layout.hide --id agent-resume-daemon` with the layout shown, then restart Herdr App. This affects Claude Code only. opencode sessions come back too, in any layout, through herdr-core's own resume protocol, once `~/.config/opencode/cli.json` lists `"../herdr-app/mods/agent-resume/opencode"` in `plugins` (Linux only, default Herdr App home). Hiding the daemon does not stop that. A session started with `--auto` comes back with `--auto`, so it keeps approving on its own. On Linux, `scripts/install.sh --apply` also installs and enables the systemd user path unit `herdr-glass-agent-resume.path`, running `mods/agent-resume/headless/agent-resume.sh` on every herdr-core start to resume Claude sessions even without a Herdr App window (it uses `jq`).
- The **experimental** `quota-resume` daemon (**off by default**) watches Claude Code, Codex and OpenCode sessions running **on this machine** for rate-limit hits and, after the quota resets, types `"The usage limit has reset. Continue from where you left off."` and presses Enter into that agent terminal. Each Herdr App instance manages only its own local terminals, leaving remote fleet terminals to Herdr App on that machine so connected apps do not double-send. Automatic sends use `hc send --if idle` when a terminal reports `idle` (refusing `working` or `blocked`). For `done` or `error` terminals (where `hc send --if` is not available), sends are gated by pre-send `hc get` and screen draft checks without `--force`: `herdr-core` still refuses `blocked` terminals, but a `done` or `error` terminal that becomes `working` (or exits to a shell) while `herdr-core` holds delivery can still receive the prompt. Turn it on or off, choose which agents it covers, or cancel queued resumes in the **Insights** tab under **Quota auto-resume**, or hide the daemon with `herdr-app do layout.hide --id quota-resume-daemon` and restart Herdr App. On a Linux machine without a Herdr App window, `scripts/install.sh` also writes the `herdr-glass-quota-resume.service` user unit, which runs the same engine from `hc`; it stays off until you run `systemctl --user enable --now herdr-glass-quota-resume.service`. It resumes a Claude chat stopped on its limit menu and a Codex chat stopped on its model-switch menu by pressing Esc once and never Enter or a number, so no option is chosen, and it leaves any other blocked terminal alone. A reset missed while the service was down still resumes only if it is less than 2 hours old and its full date is known: Claude Code's session file has it, but a screen message with only a time of day does not. Do not turn on both the Insights toggle and the service on one machine.
- Tabs name themselves after what runs in them. Read [what that sends](#what-tab-naming-does-and-sends).
- `herdr-org` organizes Herdr space folders from a spec file: see [docs/herdr-org.md](./docs/herdr-org.md).
- `herdr-browser` opens and manages `terminal-browser` panes in Herdr 2 with fail-closed Kitty preflight and a `TERMINAL_BROWSER_TERMINAL_SOCKET` bridge: see [docs/herdr-browser.md](./docs/herdr-browser.md).

<img src="docs/images/tree.webp" alt="Session tree listing spaces, tabs and agents with a terminal preview" width="720">

<img src="docs/images/spaces.webp" alt="Space picker showing each space's folder, its branch unless it is main, master or the space's name, and agent states" width="480">

## What tab naming does and sends

The `agent-names` mod runs in the background of the `glass-insights` layout.

**It also renames tabs you named.** Your name is passed along as a hint and may be replaced: right away for names that existed before the layout first loaded, after 10 minutes for names you type later. Tabs holding only idle shells that you have used keep your name. Unused ones on this machine are still marked and closed by tab cleanup, below, even if you named them.

**What it sends.** When a tab's task or panes change, usually at most once every 10 minutes per tab: the space name, the tab's current name, any name you typed, its role among agents that start others, and for each pane the program, session or terminal title (a shell's title can include your user name, host and path), current step, folder and branch. For an agent another one started, also its lane name, the note that agent left on it and the title of the agent that started it. For up to two panes per tab that run an agent or report a status, and have no title or step, it also reads the last 40 lines on screen and sends up to 480 characters of each.

**It corrects its own mistakes.** A name that carries a pull request or ticket the tab does not mention, misses the one in the agent's note, is a raw lane, branch or folder slug, or repeats another tab in the space is sent again, up to twice for the same task, with that name and what is wrong with it. For a repeated name it also sends the names of up to eight other tabs in that space. A name you typed is never corrected this way.

**Where it goes.** It tries these command line tools in order until one gives a usable name:

1. `agy` (a Gemini model)
2. `opencode`, with up to two of the free models listed in `~/.local/state/hierarchical-implementation/free-models.json`; skipped without that file
3. `claude` (Haiku)
4. for a tab on another machine, `claude` on that machine

Every tool it tries receives the text, even if its answer is not used, and passes it to that tool's provider under your account. If none gives a name, a local rule does. After an `agy` call the mod deletes that conversation's files when `agy` reports its id; otherwise they stay. `agy` keeps a summary entry either way. `claude` is run without saving a session, and the mod removes nothing that `opencode` stores.

**Tab cleanup.** The mod marks unused shell tabs on this machine (shells showing only their prompt) `· stale`, whether or not you named them. It closes them after 24 hours in a row with `glass-insights` running, never the focused tab or a space's last one; a break of more than 15 minutes starts the count again. It logs closed tabs to `~/.local/state/herdr-tab-cleanup.log`.

**Settings.** The times, tools and paths above are the defaults of the `settings` block in `mods/agent-names/mod.json`, documented in [herdr-agent-names](https://github.com/mdiloreto/herdr-agent-names#configuration-modjson). `tabs.enabled`, `pane_heads.enabled` and `cleanup.enabled` each turn off one part. `tabs.namers` picks the tools, and `tabs.read_screen` stops the screen reads. That file belongs to the pack. After you edit it, the installer reports the mod as edited locally and stops updating it. With `--link`, the edit is a local change in the pack's checkout.

**To turn it off**, which also stops the cleanup and the session titles in pane headers, run this with the layout shown, then restart Herdr App:

```bash
herdr-app do layout.hide --id agent-names-daemon
```

`layout.show` with the same `--id` turns it back on.

Naming starts as soon as you switch to `glass-insights`. For tab naming to send nothing from the start, delete the `agent-names-daemon` block from `~/.config/herdr-app/layouts/glass-insights.json` after installing and before switching to it. The installer then treats that file as edited and no longer updates it. Deleting the block also stops tab cleanup and the session titles in pane headers. Other calls continue: the usage bar still asks `claude` and `codex` for their limits, and opening recap still asks Claude.

## What prompt-improver does and sends

The `prompt-improver` mod sends nothing until you press `ctrl-space shift-r`.

**What it sends.** The focused agent's composer draft, after local secret redaction, the repository name, and up to 4000 characters of the repository's `AGENTS.md`. By default it goes to `opencode` with the model `google-vertex/gemini-4-neon` and an isolated agent that has no tools; if you choose another model, it goes to that model's provider instead. The text is passed to local commands as arguments, so other users of the same machine may see it while they run.

**What you see.** A floating indicator while the prompt is written, so you can keep working in any space, tab or pane. The result replaces the draft in the composer it came from, without submitting, and Undo is offered for 20 seconds. If you edited the draft meanwhile, or the result has warnings, secrets in the draft, or a leading `!`, `/`, `#`, `@` or `&` that the draft lacked, nothing is replaced and it waits for review in the indicator or **Prompts**. Later, **Prompts** can still Undo while the composer is unchanged. To always confirm first, put `{ "replace": "confirm" }` in `~/.config/herdr-app/prompt-improver.json`.

**With an edited layout.** The installer never updates a layout you edited, so the indicator and the **Prompts** tab do not appear in it, and the shortcut opens the review window over the app instead. To get them, copy the `prompt-improver` block and both `prompt-history` entries from `layouts/glass-insights.json` into yours.

**What it stores.** The **Prompts** tab keeps the last 50 originals and results on this machine, in Herdr App's storage, with detected secrets replaced by placeholders. Detection is pattern based, so an unusual secret can be stored. `"history": 0` in the same file keeps nothing on disk.

**Choosing the model.** Pick it in the **Prompts** tab, or set it for this machine in `~/.config/herdr-app/prompt-improver.json`, for example `{ "backend": "claude", "model": "claude-sonnet-5-5" }`. `claude` and `codex` run those CLIs on their subscription login, never an API key. `opencode` takes any `provider/model` it has an API key for, Vertex, or a local Ollama server. An API key is copied to a private temporary folder for the run and then deleted.

**Settings.** The Vertex project and location come from the mod's `mod.json`, or else from `opencode`'s `google-vertex` provider options in `~/.config/opencode/opencode.json`, and then from Herdr App's environment (`GOOGLE_CLOUD_PROJECT`, `GOOGLE_VERTEX_LOCATION`).

## Install

Start Herdr App once, then:

```bash
git clone https://github.com/mdiloreto/herdr-glass.git && herdr-glass/scripts/install.sh --apply
```

Then switch to the layout:

```bash
herdr-app do layout.switch --name glass-insights
```

On macOS, if `herdr-app` is not on your PATH, use `/Applications/Herdr.app/Contents/MacOS/Herdr`.

`--apply` installs the mods and the layout, builds the pull request helper from source it fetches from `munza/herdr-mods` on GitHub at a pinned commit, and adds keybindings to `keys.json`: a `ctrl-space` prefix (press it twice to send it to the terminal) and a few others. It only adds bindings, keeps yours where they clash, and backs the file up first. It never installs programs, and never overwrites a mod or layout that it did not install or that you edited. A layout file it installed and you deleted stays deleted on later runs and does not count as missing; copy it back from the checkout's `layouts/` to get it again. It lists what is missing or skipped and exits with status 1 while anything is.

| Option | Effect |
| --- | --- |
| none | Report only, write nothing |
| `--apply` | Install or update the pack |
| `--yes` | `--apply`, then install missing programs (uses sudo on Linux; for terminal-browser it may download and run its install script) |
| `--apply --no-keys` | Install and leave `keys.json` alone |
| `--apply --link` | Install the mods as symlinks to the checkout |

To update, run `git -C herdr-glass pull`, then `herdr-glass/scripts/install.sh --apply`. [`RECIPE.md`](./RECIPE.md) covers the other options and manual installation.

Releases up to v0.1.20 also shipped the layouts `glass`, `omarchy`, `omarchy-next`, `cockpit`, `herdr-t3` and `workspace`, the themes `omarchy` and `catppuccin`, and more mods. Updating from one of them leaves those in `~/.config/herdr-app`, and the installer does not report them; with `--link`, their mod links point at folders the checkout no longer has. Switch to `glass-insights` first, then delete the ones you do not use. This lists the broken mod links:

```bash
find -L ~/.config/herdr-app/mods -maxdepth 1 -type l
```

### Remount the mods after the checkout moves

With `--link`, the installed mods are symlinks into the checkout, and Herdr App does not reload a mod whose files change behind its link. After a `git pull` or a checkout of another tag, run `scripts/install.sh --apply --link`, then switch to Herdr App's own `main` layout and back:

```bash
herdr-app do layout.switch --name main
herdr-app do layout.switch --name glass-insights
```

Switching to the layout already shown does nothing, and the pack ships no second layout to pass through, so use `main`, which ships with Herdr App. Restarting Herdr App also remounts them.

## Requirements

Herdr App 0.1.19 or later, on Linux or macOS. The installer reports most missing programs and how to get them. Check `curl` and `sqlite3` yourself, and on Linux also `lsof` and `setsid`.

| Program | Used for |
| --- | --- |
| `git` | Branches, changes and files |
| `gh`, signed in | Pull requests and CI |
| Node.js 22.15 or later | Installer and Insights |
| `python3` | Timeline, Codex session figures in the usage bar, image previews on Linux, and prompt-improver replacing a draft in the pane it came from |
| `hc` | Usage limits, and prompt-improver replacing a draft (ships with Herdr App) |
| `claude`, `codex`, `opencode` (optional) | Usage bar, for the tools you use, and the one that runs prompt-improver |
| `sqlite3` | OpenCode figures in the usage bar |
| `terminal-browser` | Web pages, on the machine that opens them. On Linux its installer may ask for extra system libraries |
| `lsof` on this machine, `ss` on remote Linux machines | The Web panel's port list |
| `notify-send`, `setsid` | Desktop notifications on Linux |
| `df`, `mount`, `top`, `ps`, and on macOS `iostat` and `vm_stat` | Resource alerts and Vitals, on each machine |
| `curl` | Recap, terminal-browser's installer, and prompt-improver with a local Ollama model |
| Go | Building the pull request helper once |

## Customize

- **Layout.** The pack ships one layout, `glass-insights`. It mounts the fleet quota bar, `usage-limits-fleet-canary`, which shows quotas for every machine Herdr knows.
- **Theme.** `glass-insights` uses Herdr App's built-in `graphite` theme. On Linux the overlay below removes it, so your app theme applies. The pack ships no themes of its own.
- **Your own copy.** `herdr-app do layout.clone --name glass-insights --as my-glass`, then edit `layouts/my-glass.json` in `~/.config/herdr-app`: colors, gradient, `window_blur`, panel buttons. To keep the layout's own keys, copy the `layout:glass-insights` section of `keys.json` to `layout:my-glass`.
- **Your own glass values.** `~/.config/herdr-app/glass.local.json` patches the installed `glass-insights` layout on the next `scripts/install.sh --apply`, and wins over the pack. Patches are per node id (`root`, `main`, `panel`): objects merge, `null` deletes.

  ```json
  {
    "glass-insights": {
      "root": {
        "background": { "gradient": ["#2b3550b3", "#3a2b45b3"] },
        "colors": { "background": "#0a0c148c" }
      }
    }
  }
  ```

  On Linux [`overlays/linux.json`](./overlays/linux.json) is applied the same way automatically: the pack's layouts hold the values macOS and Windows need, and the overlay restores the more transparent pre-#15 glass.
- **Hide a block.** `herdr-app do layout.hide --id usage-limits`.
- **Keys.** [`keys.fragment.json`](./keys.fragment.json) lists every binding the pack adds. It also hands `ctrl-n` to the terminal program, so a `keys.json` that binds `ctrl-n` to the next agent no longer does that while a terminal has focus, and binds `ctrl-left` and `ctrl-right` to cycle the focused agent and its sub-agents. Your own bindings win. On Linux, Herdr App's default `keys.json` already binds both arrow keys in its `terminal` section to move by words, so inside a terminal they keep doing that. Where your `terminal` section does not bind them, the pack adds them there too, and terminal programs no longer get those keys. To cycle from a terminal too, set `ctrl-left` to `tui-prefix.prev-subagent` and `ctrl-right` to `tui-prefix.next-subagent` in the `terminal` section of `keys.json`; programs then no longer get those keys. The GitHub keys `ctrl-space alt-o` and `alt-p` need the Herdr terminal app with its `herdr-github` plugin.

## Develop

Check a mod with Herdr App, and run the pack's tests. One test checks that each program a mod names directly in an `exec()` call is in `requirements.json`; programs run through shell scripts or variables are not checked.

```bash
herdr-app check mods/<mod-name>
node --test tests/*.test.cjs
```

## Credits

Much of this pack is other people's work. [`PROVENANCE.md`](./PROVENANCE.md) records the sources, commits and changes.

| Source | What comes from it | License |
| --- | --- | --- |
| [stefanoginella/herdr-powertools](https://github.com/stefanoginella/herdr-powertools) | Our `back-and-forward` fork, from [PostHog/herdr](https://github.com/PostHog/herdr) via Herdr Power Tools | [MIT](./mods/back-and-forward/LICENSE) for the mod; [Apache-2.0](./LICENSES/stefanoginella-herdr-powertools.txt) for the upstream repository and its test helper |
| [munza/herdr-mods](https://github.com/munza/herdr-mods) | `better-alerts`; our forks `better-changes`, `better-files`, `better-tabs`, `branch-pr`, `better-sidebar-rail`, `rail-next` | Apache-2.0 |
| [JinJieBeWater/herdr-t3](https://github.com/JinJieBeWater/herdr-t3) | The `t3-inbox` (the Inbox), `t3-new-menu` and `t3-picker` mods; parts of `goto`, from its picker | Apache-2.0 |
| [linziyanleo/herdr-mods](https://github.com/linziyanleo/herdr-mods) | our fork `preview-plus` ([notices](./mods/preview-plus/THIRD_PARTY.md)) | MIT and bundled licenses |
| [nozikov/herdr-usage-limits](https://github.com/nozikov/herdr-usage-limits) | Its `usage-limits`, from which `usage-limits-fleet-canary` derives, with the panel icons upstream credits to [Lucide](https://github.com/lucide-icons/lucide) ([notice](./LICENSES/nozikov-herdr-usage-limits.lucide.txt)) | MIT; icons ISC |
| [mdiloreto/usage-insights](https://github.com/mdiloreto/usage-insights), a fork of [harshcurious/usage-insights](https://github.com/harshcurious/usage-insights) | `insights`, `usage-limits-fleet-canary` (derived from `nozikov/herdr-usage-limits`, MIT) | MIT |
| [dougcunha/herdr-mods](https://github.com/dougcunha/herdr-mods) | Our fork `ci-dash`, which bundles the ISC `yaml` library ([notice](./mods/ci-dash/yaml.LICENSE)) | MIT and ISC |
| [l4ci/herdr-mods](https://github.com/l4ci/herdr-mods) | `vitals`, whose panel design and macOS parsers come from [ozcberkay/herdr-coban](https://github.com/ozcberkay/herdr-coban) ([notice](./mods/vitals/NOTICE)) | Apache-2.0 |
| [ananjaemin/herdr-health-watch](https://github.com/ananjaemin/herdr-health-watch) | The model for the hold and recovery rules in `fleet-resources`; no code copied | MIT |
| [mrolafsson/herdr-recap](https://github.com/mrolafsson/herdr-recap) | `recap` | MIT |
| [herunan/herdr-over9k](https://github.com/herunan/herdr-over9k) | Our fork `over9k-prompts` (Timeline) | MIT |
| [ohneda/herdr-markdown-browser](https://github.com/ohneda/herdr-markdown-browser) | Our fork `markdown-browser` | MIT |
| [herdrdev/herdr-app](https://github.com/herdrdev/herdr-app) | Our fork `space-folders-next`; the search scorer, match highlighting and status marks in `goto`, from its command palette and agents list; parts of `tui-goto` and `tui-spaces`, from its picker | Apache-2.0 |
| [Lucide](https://github.com/lucide-icons/lucide) | Icons in `goto` ([notice](./LICENSES/nozikov-herdr-usage-limits.lucide.txt)) | ISC; MIT for the Feather-derived ones |

## Maintaining the pack

The pack keeps Herdr App's shipped `main` layout and shipped mods as its base,
tracks vendored and forked mods in machine-readable manifests, and uses
scripted checks that a human or AI can run from the same report:

```sh
node scripts/upstream.mjs check --json   # Herdr App baseline gaps and safe key adoption
node scripts/deps.mjs check --json       # vendored mods and helper pins
node scripts/forks.mjs check --json      # forked mods vs upstream
node scripts/release.mjs check --json    # unified release checklist and audit report
node scripts/release.mjs prepare --json  # local release report/PR body, no push/tag/commit
```

`prepare` is local-only: it never commits, pushes, tags, opens a PR or merges.
Work the generated JSON work order or `docs/upstream-sync.md`, record evidence
and reviewed dispositions/deferrals/waivers, and rerun checks. See
[`docs/upstream-sync.md`](./docs/upstream-sync.md) for commands, modes, exit
codes, conflict/resume workflow and the AI evidence rules.

## License

Original work is MIT, see [`LICENSE`](./LICENSE). Forked and vendored mods, and the third-party parts of `goto`, `tui-goto` and `tui-spaces`, keep their upstream licenses: see [`NOTICE`](./NOTICE) and [`LICENSES/`](./LICENSES/).
