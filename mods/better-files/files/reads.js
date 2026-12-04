// Reading the folder tree, and Git's view of it, for the focused pane's folder.
import { spaces, panes, focused, terminals, exec, readTextFile, watchFolder, window } from "herdr";
import { MAX_CHARS, PER_FOLDER, baseName, isWindowsPath, joinPath, normalizePath, parentOf, parseStatus, sortEntries, viewable } from "./model.js";

const WINDOWS_SHELL = "powershell.exe";
const POWERSHELL = ["-NoProfile", "-NonInteractive", "-Command"];
const UTF8_OUTPUT = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)";
const windowsHost = (path, on) => on ? isWindowsPath(path) || path.startsWith("//") : window()?.platform === "windows";

// Each read of a folder is bounded, and the names come back null-separated, so no file name
// can break the list. Adapted from Herdr's shipped Files mod.
async function directory(path, on) {
  if (windowsHost(path, on)) {
    const script = `${UTF8_OUTPUT}; $ErrorActionPreference = 'Stop';
      $items = @(Get-ChildItem -LiteralPath (Get-Location).ProviderPath -Force |
        Where-Object Name -ne '.git' | Select-Object -First ${PER_FOLDER + 1} |
        ForEach-Object { @{name=$_.Name; dir=$_.PSIsContainer} });
      ConvertTo-Json -InputObject $items -Compress`;
    const r = await exec(WINDOWS_SHELL, [...POWERSHELL, script], { cwd: path, on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder.");
    return JSON.parse(r.stdout);
  }
  const script = `n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=\${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt ${PER_FOLDER} ] && break; done; test -d "$1"`;
  const r = await exec("sh", ["-c", script, "files", path], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder.");
  const fields = r.stdout.split("\0");
  const out = [];
  for (let i = 0; i + 1 < fields.length; i += 2)
    out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export async function readViewable({ path, on }) {
  try {
    return viewable(await readTextFile(path, { on }));
  } catch (e) {
    if (!String(e?.message ?? e).includes("Text file exceeds 1 MiB"))
      return { problem: "This file can't be read." };
  }

  // Read enough for the character cap even when every UTF-16 unit takes three UTF-8 bytes.
  // Only the limit error is retried; missing, inaccessible and non-regular files stay distinct.
  let result;
  try {
    if (windowsHost(path, on)) {
      // Encode the name as digits before passing it to PowerShell, never as script syntax.
      const name = baseName(path).split("").map((ch) => ch.charCodeAt(0)).join(",");
      const script = `${UTF8_OUTPUT}; $ErrorActionPreference = 'Stop';
        $path = [IO.Path]::Combine((Get-Location).ProviderPath, (-join [char[]](${name})));
        $reader = [IO.StreamReader]::new($path, [Text.UTF8Encoding]::new($false, $true), $false);
        try {
          $buffer = New-Object char[] ${MAX_CHARS + 1};
          $length = $reader.ReadBlock($buffer, 0, $buffer.Length);
          [Console]::Write([string]::new($buffer, 0, $length));
        } finally { $reader.Dispose() }`;
      result = await exec(WINDOWS_SHELL, [...POWERSHELL, script], { cwd: parentOf(path), on });
    } else {
      const script = `[ -f "$1" ] && head -c ${3 * (MAX_CHARS + 1)} < "$1"`;
      result = await exec("sh", ["-c", script, "read-preview", path], { on });
    }
  } catch {
    return { problem: "This file can't be read." };
  }
  return result.code === 0 ? viewable(result.stdout) : { problem: "This file can't be read." };
}

export const readMethods = {
  // The focused pane's folder. A file or diff tab has no folder of its own, so looking at
  // one keeps the tree where it was instead of jumping back to the space's.
  location() {
    const space = spaces().find((s) => s.active);
    const f = focused();
    const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
    const terminal = f?.shown ?? f?.terminal ?? pane?.terminal;
    const replaced = Boolean(f?.shown || (terminal && pane?.terminal !== terminal));
    const on = terminal
      ? terminal.includes("/") ? terminal.split("/")[0] : null
      : (space?.machine ?? null);
    const liveCwd = f?.cwd || (!replaced && pane?.cwd);
    const term = terminal && (replaced || pane?.app === "claude-code" || !liveCwd)
      ? terminals().find((t) => t.address === terminal)
      : null;
    // Claude's statusline reports its worktree even when the process hasn't changed cwd.
    // Ignore the persisted label once the terminal is no longer running Claude.
    const app = replaced ? term?.report?.app : pane?.app;
    const claudeCwd = app === "claude-code" ? term?.labels?.["claude.cwd"] : null;
    const cwd = claudeCwd || liveCwd || term?.cwd;
    if (!cwd && this.place?.space === space?.id && this.place?.cwd) return this.place;
    return (this.place = {
      cwd: normalizePath(cwd || space?.folder || ""),
      on: cwd ? on : (space?.machine ?? null),
      space: space?.id,
    });
  },

  placeKey() {
    return JSON.stringify(this.location());
  },

  // A folder's own state is kept, so coming back to it is where you left it.
  refresh(cx) {
    const { cwd, on } = this.location();
    const key = this.placeKey();
    if (key !== this.key) {
      if (this.key) this.saved.set(this.key, { folders: this.folders });
      const kept = this.saved.get(key);
      this.key = key;
      this.root = cwd;
      this.on = on;
      this.entries = new Map();
      this.folders = kept?.folders ?? new Set();
      this.marks = {};
      this.top = null;
      this.treeError = null;
      this.watch(cx);
    }
    if (!cwd || this.loading === key) return;
    const token = key;
    this.loading = key;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        for (const path of ["", ...this.folders]) {
          if (this.key !== token) return;
          await this.loadFolder(path, cwd, on, token);
        }
        await this.loadMarks(cwd, on, token);
        if (this.key === token) this.treeError = null;
      } catch (e) {
        if (this.key === token) this.treeError = e.message ?? String(e);
      } finally {
        if (this.loading === token) this.loading = null;
        cx.notify();
      }
    });
  },

  async loadFolder(path, root, on, token) {
    const list = await directory(path ? joinPath(root, path) : root, on);
    if (this.key !== token) return;
    this.entries.set(path, sortEntries(list));
  },

  // Writes nothing under .git, or the folder watch would see its own read and refresh again.
  async loadMarks(root, on, token) {
    const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: root, on }).catch(
      () => null,
    );
    if (this.key !== token) return;
    if (top?.code !== 0) {
      this.top = null;
      this.marks = {};
      return;
    }
    const status = await exec(
      "git",
      [
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "status",
        "--porcelain=v1",
        "-z",
        "--no-renames",
        "--untracked-files=all",
      ],
      { cwd: root, on },
    ).catch(() => null);
    if (this.key !== token) return;
    this.top = normalizePath(top.stdout.replace(/\r?\n$/, ""));
    if (status?.code === 0) this.marks = parseStatus(status.stdout, this.top);
  },

  // A local folder says when it changes; another machine's is read on the timer alone.
  watch(cx) {
    const { root, on, key } = this;
    if (on || !root || this.watched === key) return;
    this.watched = key;
    cx.spawn(async (cx) => {
      try {
        while (this.key === key) {
          await watchFolder(root);
          if (this.key === key) this.refresh(cx);
        }
      } catch {
        // No watcher here: the timer still refreshes.
      }
      if (this.watched === key) this.watched = null;
    });
  },

  toggleFolder(path, cx) {
    if (!this.folders.delete(path)) {
      this.folders.add(path);
      const { root, on, key } = this;
      cx.spawn(async (cx) => {
        try {
          await this.loadFolder(path, root, on, key);
        } catch (e) {
          if (this.key === key) this.treeError = e.message ?? String(e);
        }
        cx.notify();
      });
    }
    cx.notify();
  },

};
