# Spec: `web-browser` Link Routing, Harmonic Grid Splits, and Shared Agent Sessions

- **Status:** Implemented (`herdr-glass` `v0.1.31`)
- **Owner:** `mdiloreto/herdr-glass`
- **Related spec:** `docs/specs/terminal-browser-herdr2-spec.md` (`herdr-browser` CLI & socket bridge)

---

## 1. Confirmed Statement of Intent

- **Outcome:** Predictable, low-friction link routing in Herdr App across local (macOS) and remote (Arch Linux via `hc`/SSH) panes:
  - **Normal `Cmd+Click` (unarmed):**
    - Internet URL (local or remote pane) → **pass through** to the native browser of the machine running Herdr App (macOS).
    - `localhost` / loopback URL in a **local** pane (`source.machine === null`) → **pass through** to the native browser of the machine running Herdr App (macOS).
    - `localhost` / loopback URL in a **remote** pane (`source.machine !== null`) → open in **`terminal-browser` on that remote host**, rendered inside Herdr App (avoiding ephemeral SSH port-forwarding).
  - **Prefix / Armed `Cmd+Click` (Terminal mode):**
    - **Always** opens in **`terminal-browser` on the pane's owning machine** (macOS if local, Linux if remote), regardless of whether the URL is Internet or `localhost`.
  - **Reuse & shared agent sessions:**
    - If a `terminal-browser` pane already exists in the Herdr tab (opened by a click or by an agent via `herdr-browser` / `terminal-browser --split`), open the URL as a **new browser tab** inside that existing browser and focus its pane.
    - New `terminal-browser` panes opened by `web-browser` connect to the machine's live `herdr-browser.sock` (`TERMINAL_BROWSER_TERMINAL_SOCKET`) when present, so agents in the same tab immediately see `inCurrentTab: true` and control the page with `terminal-browser action` without `--browser`.
  - **Harmonic grid layout:**
    - When opening a new `terminal-browser` pane in the same Herdr tab, place it in a balanced/square grid instead of always splitting right on the clicked pane:
      - 1 pane `[A]` → split `right` on `A` (2 vertical columns).
      - 2 vertical panes `[A | B]` (click in `A`) → split `down` on the **adjacent** pane `B` (never shrinking `A`).
      - 3 panes (`[A(0.5×1) | B(0.5×0.5) / C(0.5×0.5)]`) → split `down` on `A` → exact **2×2** square grid.
      - 4+ panes → split the largest-area pane (preferring non-source/adjacent panes on ties) along its wider visual axis (`1 → 2 cols → 2×2 → 3×2 → 3×3`).
- **Out of scope:** Ephemeral SSH port-forwarding (Rex-style) to open remote `localhost` in macOS Chrome/Safari; sharing cookies/profiles between macOS native browsers and Linux `terminal-browser`; replacing the ~60 native `ctrl-space <key>` bindings in `keys.json`.

---

## 2. Decision Matrix

| Source pane machine | URL kind | Normal `Cmd+Click` | Armed Terminal (`Ctrl+Space u` / `Cmd+Shift+U` + `Cmd+Click`) | Armed Laptop (`Ctrl+Space U` + `Cmd+Click`) |
|---|---|---|---|---|
| **Local** (`machine: null`, macOS) | Internet (`https://...`) | `"pass"` → Native macOS browser | `"handled"` → Local macOS `terminal-browser` | `"handled"` → Native macOS browser |
| **Local** (`machine: null`, macOS) | Loopback (`localhost`, `127.0.0.1`, `[::1]`) | `"pass"` → Native macOS browser | `"handled"` → Local macOS `terminal-browser` | `"handled"` → Native macOS browser |
| **Remote** (`machine: "linux"`) | Internet (`https://...`) | `"pass"` → Native macOS browser | `"handled"` → Remote Linux `terminal-browser` (`inline`) | `"handled"` → Native macOS browser |
| **Remote** (`machine: "linux"`) | Loopback (`localhost`, `127.0.0.1`, `[::1]`) | `"handled"` → Remote Linux `terminal-browser` (`inline`) | `"handled"` → Remote Linux `terminal-browser` (`inline`) | `"handled"` → Warning toast (SSH forward hint, never opens wrong local port) |

---

## 3. Verified `herdr-app 0.1.21` Constraint: Direct `Ctrl+Space` + `Cmd+Click`

The desired ideal gesture is pressing **`Ctrl+Space`** (the Herdr prefix) and immediately **`Cmd+Click`** without an intermediate `u` key.

### Verified API limitation (`herdr-app 0.1.21`, inspected on macOS)
1. `~/.config/herdr-app/herdr.d.ts` (`LinkClick`, lines 496–519) passes only `{ link, source }` to `handleLink` — it exposes **no** `modifiers` and **no** `pending_keystrokes` / `prefix` flag.
2. `~/.config/herdr-app/gpui-kit.d.ts` exposes **no** `on_window_key_down` listener; `on_key_down` fires only on a focused element.
3. In `keys.json`, `ctrl-space` is the first stroke of ~60 native GPUI 2-stroke sequences (`ctrl-space %`, `ctrl-space c`, `ctrl-space h/j/k/l`, etc.). Pressing `ctrl-space` alone buffers the stroke inside GPUI without dispatching any mod command.
4. Replacing all 60 native `ctrl-space <key>` bindings with a single `"ctrl-space": "tui-prefix.enter"` JS overlay is **explicitly rejected**: `openOverlay` + `focus()` is asynchronous across frames, so fast `Ctrl+Space c` / `Ctrl+Space %` chords would leak the second character into the active terminal, and macOS menu-bar shortcut labels would be lost.

### Resolution
- **Active today in `herdr-glass`:** Use the one-shot arm bindings already shipped in `keys.fragment.json` and `keys.json.tmpl` — **`Ctrl+Space u`** (or **`Cmd+Shift+U`**) followed by **`Cmd+Click`** for Terminal mode, and **`Ctrl+Space U`** + **`Cmd+Click`** for Laptop mode — and surface `u`, `U`, and `B` in `mods/tui-prefix/main.js` so `Ctrl+Space ?` documents them clearly.
- **Exact upstream request for `herdrdev/herdr-app`:** Add optional `prefix?: string | null` (e.g., `"ctrl-space"` when a chord prefix is pending, clearing the pending chord if handled) and/or `modifiers?: { shift: boolean; alt: boolean; control: boolean; platform: boolean }` to `LinkClick` in `herdr-app`. Once `herdr-app` provides `click.prefix`, `mods/web-browser/link.js` can treat `Boolean(click.prefix)` identically to `arm.mode === "terminal"` in a 1-line change without touching `keys.json`.

---

## 4. Harmonic Grid Split Algorithm (`mods/web-browser/grid.js`)

Given `sourcePaneId`, the tab's panes (`tabPanes`), and an optional layout tree (`root` from `herdr-core` `doc.get("herdr-app")`):

1. **ID normalization:** Strip optional `<machine>/` prefix when matching `doc.get("herdr-app")` node IDs (`"adopt:p:t1hx"`) against app pane IDs (`"linux/adopt:p:t1hx"`), and return the full app pane ID for `run("pane.split", { pane, direction, argv })`.
2. **Tree rectangle projection (`layoutRects(root)`):**
   - Start at normalized rectangle `{ x: 0, y: 0, w: 1, h: 1 }`.
   - For `type === "row"`, partition `w` proportionally by child `size.weight` (default `1`).
   - For `type === "column"`, partition `h` proportionally by child `size.weight` (default `1`).
   - Collect each leaf block `{ id, x, y, w, h, area: w * h }`.
3. **Target & axis selection (`chooseHarmonicSplit`):**
   - If `tabPanes.length <= 1`: return `{ pane: sourcePaneId, direction: "right" }`.
   - When layout rectangles cover the tab's panes:
     - Sort candidates by:
       1. Largest `area` descending (tolerance `1e-4` for ties).
       2. On equal area, prefer a pane **other than `sourcePaneId`** (adjacent pane first, preserving the pane the user is reading).
       3. Deterministic order by `tabPanes` index.
     - Choose split direction using widescreen aspect ratio `ASPECT = 1.6`:
       - `candidate.w * 1.6 >= candidate.h` → `"right"`
       - otherwise → `"down"`
     - This yields the exact progression:
       - 1 pane `(1, 1)` → `right` on `A` → `[A(0.5, 1) | B(0.5, 1)]`
       - 2 panes (click `A`) → tie `0.5`, pick adjacent `B`, `0.5 * 1.6 = 0.8 < 1` → `down` on `B` → `[A(0.5, 1) | B(0.5, 0.5) / C(0.5, 0.5)]`
       - 3 panes → largest is `A(0.5)`, `0.5 * 1.6 = 0.8 < 1` → `down` on `A` → exact **2×2** square grid
       - 4 panes (2×2, all `(0.5, 0.5)`) → tie `0.25`, pick adjacent, `0.5 * 1.6 = 0.8 >= 0.5` → `right` → 3×2 → 3×3.
   - **Fallback when `doc.get("herdr-app")` is unavailable:**
     - 1 pane → `{ pane: sourcePaneId, direction: "right" }`.
     - 2 panes `[A, B]` → `{ pane: otherPane, direction: "down" }`.
     - 3 panes `[A, B, C]` → `{ pane: firstPane, direction: "down" }`.
     - 4+ panes → `{ pane: adjacentOrLast, direction: tabPanes.length % 2 === 0 ? "right" : "down" }`.

---

## 5. Shared Browser Reuse & Live Agent Socket Wiring (`mods/web-browser/open.js`)

1. **Reuse:** `reuse()` scans panes in the target tab matching `isBrowserTerminal(term)` (recognizing `tb.managed=1`, `herdr-browser probe-exec`, `terminal-browser open`, `pixel .../cli/dist/main.js open`, and `systemd-run`/`env` wrappers), resolves the pane TTY via `ps`, finds its browser key via `terminal-browser ls --all --json`, opens a new browser tab via `action --browser <key> -- tab new <url>`, and focuses the browser pane.
2. **Live `herdr-browser.sock` pass-through:**
   - Before `pane.split`, `liveTerminalSocket(machine)` probes whether `$XDG_RUNTIME_DIR/herdr-browser.sock` is **actively accepting connections** on `machine` (via a short-timeout Unix socket connect check — never trusting `-S` alone, which could be stale).
   - If a live socket responds: pass `TERMINAL_BROWSER_TERMINAL_SOCKET=<socketPath>` in `pane.split`'s `env` argv. The Electron daemon then resolves the pane through `herdr-browser socket`, so agents in the same tab immediately see `"inCurrentTab": true` and can drive it via `terminal-browser action -- ...` without `--browser`.
   - If no live socket responds: pass `-u TERMINAL_BROWSER_TERMINAL_SOCKET` so `terminal-browser` never crashes on a stale socket.
3. **Remote frame transport:** Keep `TERMINAL_BROWSER_FRAMES=inline` when `machine !== null`, and omit `--no-merge` (removed in `terminal-browser v0.19.0`).

---

## 6. Dependent Files Updated

- `mods/web-browser/link.js` — local loopback returns `"pass"`; remote loopback and armed clicks handled; ready for future `click.prefix`.
- `mods/web-browser/grid.js` — pure harmonic grid split planner + `herdr-app` layout doc lookup helper.
- `mods/web-browser/open.js` — wires `chooseHarmonicSplit` and `liveTerminalSocket` into `openUrl()`.
- `mods/web-browser/main.js` — clarifies armed banner and Web panel shortcut hints.
- `mods/tui-prefix/main.js` — adds `B` (Web panel), `u` (Next link → Terminal), and `U` (Next link → Laptop) to `BINDINGS` so `Ctrl+Space ?` stays aligned with `keys.fragment.json`.
- `tests/web-browser.test.cjs` — full matrix tests, harmonic grid tests (1/2/3/4 panes + tree & fallback + remote prefixes), live vs stale socket tests, and `tui-prefix` binding coverage.
- `README.md` / `RECIPE.md` — updated Web link-routing summary.
