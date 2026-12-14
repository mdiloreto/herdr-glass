# herdr-browser

`herdr-browser` is a command-line tool and `TERMINAL_BROWSER_TERMINAL_SOCKET` v1 bridge for running [terminal-browser](https://terminal-browser.sh) reliably inside Herdr 2 (`herdr-core` / `hc`) — locally or viewed remotely from Herdr App over SSH.

It ships in the pack as `scripts/herdr-browser.mjs` (Node.js built-ins only, zero external dependencies) with a `bin/herdr-browser` POSIX wrapper.

## What it does

- Launches `terminal-browser` directly via `hc run --bg --no-notify --outlive-parent` (no shell wrapper or `hc send` injection), inheriting `herdr.space` and `herdr.tab` from the calling terminal and tagging managed panes with `tb.managed=1` and `tb.owner=<caller>`.
- Runs a fail-closed Kitty graphics preflight (`probe-exec`) inside the target PTY so an early DA1 response from `herdr-core` before Herdr App attaches does not falsely fail startup, while still refusing to bypass graphics verification when Kitty graphics are unsupported or timed out.
- Defaults to inline Kitty frame transport (`TERMINAL_BROWSER_FRAMES=inline`) for safe remote rendering over SSH (assuming global `render.transport` stays `auto`), with opt-out via `--frames auto`.
- Provides read-only status inspection (`status`), safe single-session teardown (`close` — never calling `terminal-browser shutdown`), and full redraw signaling (`refresh` via `SIGWINCH` to the foreground process group).
- Exposes a local Unix domain socket server (`socket`) implementing `TERMINAL_BROWSER_TERMINAL_SOCKET` v1 (`getCurrentPane`, `listPanes`, `split`) so native `terminal-browser open --split` and `terminal-browser ls` work seamlessly in Herdr 2.

## Commands

```text
herdr-browser open <url> [--slice <name>] [--frames inline|auto] [--attach-wait-ms <ms>] [--grace-ms <ms>] [--reuse]
herdr-browser probe-exec [--attach-wait-ms <ms>] [--grace-ms <ms>] [--frames inline|auto] [--terminal-socket <path>] [--split-dir <dir>] [--parent-tty <tty>] [--allow-clipboard-read] [--transparent] [-- <url>]
herdr-browser status <terminal> [--any] [--cleanup]
herdr-browser close <terminal> [--force]
herdr-browser refresh <terminal>
herdr-browser socket [--path <sock>] [--slice <name>] [--frames inline|auto] [--attach-wait-ms <ms>] [--grace-ms <ms>]
```

### open

Requires `HC_TERMINAL_ID` in the environment and a strict absolute `http://` or `https://` URL.

- Reads `herdr.space` and `herdr.tab` from `hc get $HC_TERMINAL_ID --json` so Herdr App adopts the pane in the same space and tab.
- With `--reuse`, looks for a unique live `tb.managed=1` local terminal in the same `herdr.tab` (or `herdr.space` if `herdr.tab` is absent) and opens a new tab in it via `terminal-browser action --browser <key> -- tab new <url>`. Skips reuse if neither label is present on the caller.
- If `TERMINAL_BROWSER_TERMINAL_SOCKET` is set and answers a quick liveness probe, passes `--terminal-socket <path>` to `probe-exec`; otherwise leaves it unset so a stale socket cannot break startup.
- With `--slice <name>` (e.g. `terminal-browser.slice`), wraps execution with `systemd-run --user --scope --slice=<name> --`.
- Prints `{ "terminal": "<address>", "status": "starting" }` (or `"reused"`). If an error occurs after spawning, cleans up the created terminal (`hc keep --off` → `hc kill` → wait → `hc rm`).

### probe-exec

Executed directly inside the newly spawned PTY by `open` or `socket split`.

- Requires `stdin` and `stdout` to be a TTY; otherwise fails closed with exit `4`.
- Saves cursor (`\x1b7`), switches stdin to raw mode with a 16 KiB buffer cap, and sends Kitty graphics query + DA1 (`\x1b_Gi=<id>,a=q,t=d,f=24,s=1,v=1;AAAA\x1b\\\x1b[c`) with incremental ID `4207 + attempt`.
- Consumes early DA1 responses (`\x1b[?...c`) as inconclusive and retries after `--grace-ms` (default `400` ms) up to `--attach-wait-ms` (default `5000` ms), discarding obsolete probe IDs.
- Accepts only a complete ST-terminated APC (`\x1b_G...\x1b\\`) matching `i=<id>` with payload `OK`, draining a trailing DA1 for up to `50` ms before spawning `terminal-browser`.
- Fails closed immediately (`exit 4`) with `\x1b8\x1b[J` on any complete non-`OK` response for the active ID or on timeout; restores the TTY and exits `130` on `0x03` (`Ctrl+C`) or `SIGINT`.
- Only after positive `OK`, restores the TTY, removes probe-phase signal handlers, sets `PIXEL_SKIP_GRAPHICS_CHECK=1`, sets `TERMINAL_BROWSER_FRAMES=inline` (or unsets it for `--frames auto`), sets `TERMINAL_BROWSER_TERMINAL_SOCKET` if `--terminal-socket` was passed (or unsets both `TERMINAL_BROWSER_TERMINAL_SOCKET` and `TERM_PROGRAM` otherwise), and spawns `terminal-browser open` using single-token `--split-dir=<dir>` / `--parent-tty=<tty>` flags (without `--no-merge`).
- Does not forward `SIGWINCH` (delivered natively to the foreground process group). Deduplicates `SIGINT`/`SIGTERM`/`SIGHUP` forwarding with a 3 s `SIGKILL` fallback and propagates the child's exit status.

### status

Read-only by default so exited terminals keep their diagnostic output in `hc read <terminal>`.

- Without `--any`, requires `tb.managed=1` and caller ownership (`parent === HC_TERMINAL_ID` or `tb.owner === HC_TERMINAL_ID`); otherwise exits `2`.
- Passing `--cleanup` on an unmanaged or non-owned terminal is always refused with exit `2` (even with `--any`).
- For non-live terminals, emits `{ "terminal", "status": "exited", "state", "exitCode", "cleaned", "reason" }` and exits `1` (removing the terminal only when `--cleanup` is passed and ownership checks pass).
- For live terminals, resolves the validated TTY (`/proc/<pid>/fd/0` on Linux with fallback to `term.pid` and `ps -o tty=`), runs `terminal-browser ls --all --json` with both `TERM_PROGRAM` and `TERMINAL_BROWSER_TERMINAL_SOCKET` removed, and reports `"starting"` (0 matches) or `"ready"` with `browser` and `tabs` (1 match).

### close

Closes a single managed browser pane without affecting other browser sessions.

- Always refuses terminals missing `tb.managed=1` (exit `2`), even with `--force`.
- Without `--force`, requires caller ownership (`exit 2`).
- For live terminals, runs `hc keep <terminal> --off` → `hc kill <terminal>` → bounded wait until not live → `hc rm <terminal>`. For finished terminals, runs `hc rm <terminal>`.
- Never calls `terminal-browser shutdown`.

### refresh

Triggers a full terminal-browser redraw (useful after SSH reconnect or `herdr-core` `MAX_PENDING` recovery).

- Requires `tb.managed=1`, caller ownership (`exit 2`), and `state === "live"` (`exit 1`).
- Verifies process UID on Linux via `/proc/<pgid>` (`pgid = foreground.pid ?? pid`) and sends `SIGWINCH` to `-pgid`.

### socket

Runs a `TERMINAL_BROWSER_TERMINAL_SOCKET` v1 JSON-lines server backed by `hc`.

- Socket path: `--path`, else `$TERMINAL_BROWSER_TERMINAL_SOCKET`, else `$XDG_RUNTIME_DIR/herdr-browser.sock`, else `$TMPDIR/herdr-browser-<uid>/herdr-browser.sock`.
- Enforces a `0700` UID-owned non-symlink parent directory before `listen()`, verifies `lstatSync(path).isSocket()` before unlinking a stale socket on `ECONNREFUSED`, applies `0600` to the socket, caps request lines at `64 KiB`, and cleans up the socket on `SIGINT`/`SIGTERM`.
- `hello` requires `protocol === 1` and advertises only `["getCurrentPane", "listPanes", "split"]`. Unadvertised or unknown methods (`sendText`, `pasteKey`, `neighbor`, `focusPane`, etc.) return clean JSON-RPC errors.
- `getCurrentPane` prioritizes `params.tty` (scanning local live terminals only, excluding remote `machine/tN` addresses). If `params.tty` does not directly match a Herdr terminal (for example, an agent running inside a nested sub-PTY), it falls back to `HC_TERMINAL_ID` in `/proc/<caller.pid>/environ` only after verifying via Linux `/proc` process ancestry and `tty_nr` (with UID checks) that `caller.pid` is inside that live terminal on `params.tty`; when `params.tty` is null or empty, it falls back directly to `/proc/<caller.pid>/environ`.
- `listPanes` scopes to `herdr.space` when `params.tty` resolves to a terminal with that label (including verified nested sub-PTY callers), or scans all local live terminals when `params.tty` is null or empty.
- `split` validates local `from.id`, direction, allowlisted commands (`terminal-browser open` or `node`/`pixel` `.../cli/dist/main.js open`), 0 or 1 normalized HTTP(S)/loopback/host target, and allowlisted flags (`--split-dir=`, `--parent-tty=`, `--allow-clipboard-read`, `--transparent`), launches `probe-exec` with `--terminal-socket <sockPath>` via `hc run`, and returns `{}` immediately.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success (`open`, `status` live, `close`, `refresh`, clean `socket` shutdown, or `probe-exec` child exit `0`) |
| `1` | Usage/validation error, missing `HC_TERMINAL_ID`, terminal `not_found`, or `status` on an exited terminal |
| `2` | Ownership or security policy violation |
| `3` | `hc` or `terminal-browser` missing or unreachable |
| `4` | Kitty graphics preflight failed closed in `probe-exec` |
| `130` | Interrupted by `Ctrl+C` (`0x03` / `SIGINT`) during `probe-exec` |

Once `probe-exec` passes preflight and spawns `terminal-browser`, it propagates the child's exit code (or `128 + signal`).

## Safety rules

- Local `<terminal>` addresses only (`/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/`); remote `machine/tN` addresses and leading `-` flags are rejected everywhere.
- Strict TTY path validation (`/^\/dev\/(?:pts\/\d+|tty[A-Za-z0-9._-]+)$/`, no `..`) on `--parent-tty` and `/proc/<pid>/fd/0`.
- Strict `http://`/`https://` URL validation (no whitespace, control characters, `file://`, `javascript:`, or `data:`).
- `terminal-browser ls` and `action` are always invoked with both `TERM_PROGRAM` and `TERMINAL_BROWSER_TERMINAL_SOCKET` unset so a stale socket cannot break queries.
- Never pass secrets, credentials, cookies, or tokens in CLI arguments, URLs, or automated `terminal-browser action` calls. Keep logins, 2FA, and CAPTCHAs human-interactive.
