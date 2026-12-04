// Desktop apps and editor tabs use this computer's paths only.
import { appHome, exec, knownAgents, readTextFile, run, setShared, shared, spaces, window } from "herdr";
import { parentOf, windowsPath } from "../files/model.js";

const FOUND = "better-files.editors";
const ERROR = "better-files.error";
const EDITORS = [
  { name: "Zed", bundle: "dev.zed.Zed", linux: ["zed", "zeditor"], windows: ["zed.exe"] },
  { name: "VS Code", bundle: "com.microsoft.VSCode", linux: ["code"], windows: ["code.cmd"] },
  { name: "Cursor", bundle: "com.todesktop.230313mzl4w4u92", linux: ["cursor"], windows: ["cursor.cmd"] },
  { name: "Windsurf", bundle: "com.exafunction.windsurf", linux: ["windsurf"], windows: ["windsurf.cmd"] },
  { name: "Sublime Text", bundle: "com.sublimetext.4", linux: ["subl"], windows: ["subl.exe"] },
  { name: "Nova", bundle: "com.panic.Nova" },
  { name: "Neovim", terminal: true, linux: ["nvim"], windows: ["nvim.exe"] },
  { name: "Vim", terminal: true, linux: ["vim"] },
  { name: "Helix", terminal: true, linux: ["hx"], windows: ["hx.exe"] },
  { name: "Nano", terminal: true, linux: ["nano"] },
];

const LOOKUP = {
  macos: (bundle) => ["mdfind", [`kMDItemCFBundleIdentifier == '${bundle}'`]],
  linux: (command) => ["sh", ["-c",
    'p=$(command -v "$1") && [ -f "$p" ] && [ -x "$p" ] && printf "%s\\n" "$p"',
    "find-editor", command]],
  windows: (command) => ["where.exe", [`$PATH:${command}`]],
};
const DESKTOP = {
  macos: {
    manager: "Open in Finder",
    revealLabel: () => "Show in Finder",
    open: (path) => ["open", [path]],
    reveal: ({ path }) => ["open", ["-R", path]],
    editor: ({ bundle }, path) => ["open", ["-b", bundle, path]],
  },
  linux: {
    manager: "Open in file manager",
    revealLabel: (dir) => dir ? "Open in file manager" : "Open containing folder",
    open: (path) => ["xdg-open", [path]],
    reveal: ({ path, dir }) => ["xdg-open", [dir ? path : parentOf(path)]],
    editor: ({ command }, path) => ["sh", ["-c",
      '[ -x "$1" ] || exit 127; "$@" </dev/null >/dev/null 2>&1 &',
      "open-editor", command, path]],
  },
  windows: {
    manager: "Open in File Explorer",
    revealLabel: (dir) => dir ? "Open in File Explorer" : "Show in File Explorer",
    open: (path) => ["rundll32.exe", ["url.dll,FileProtocolHandler", windowsPath(path)]],
    reveal: ({ path, dir }) => ["explorer.exe", dir ? [windowsPath(path)] : ["/select,", windowsPath(path)]],
    editor: ({ command }, path) => [command, [windowsPath(path)]],
  },
};

export const desktop = () => DESKTOP[window()?.platform ?? "linux"];
export const editorLabel = (editor) => `${editor.name}${editor.terminal ? " (terminal)" : ""}`;

export function foundEditors() {
  const platform = window()?.platform ?? "linux";
  const editors = shared(FOUND) ?? [];
  return platform === "macos"
    ? editors.filter((editor) => editor.bundle).map((editor) => editor.id ? editor : { ...editor, id: editor.bundle })
    : editors.filter((editor) => editor.command);
}

export const outsideMethods = {
  findEditors(cx, extra = []) {
    const platform = window()?.platform ?? "linux";
    const lookup = LOOKUP[platform];
    if (!lookup) return;
    cx.spawn(async (cx) => {
      const matches = await Promise.all([...EDITORS, ...extra].map(async (editor) => {
        if (typeof editor?.name !== "string" || !editor.name.trim()) return null;
        const candidates = platform === "macos" ? [editor.bundle] : (editor[platform] ?? [editor.command]);
        for (const candidate of candidates) {
          if (typeof candidate !== "string" || !/^[a-z\d_][\w.+-]*$/i.test(candidate)) continue;
          const [command, args] = lookup(candidate);
          const r = await exec(command, args, {}).catch(() => null);
          if (r?.code !== 0 || !r.stdout.trim()) continue;
          if (platform === "macos")
            return { id: editor.bundle, bundle: editor.bundle, name: editor.name };
          const executable = r.stdout.split(/\r?\n/, 1)[0];
          return { id: executable, command: executable, name: editor.name, terminal: editor.terminal === true };
        }
        return null;
      }));
      const found = new Map(matches.filter(Boolean).map((editor) => [editor.id, editor]));
      setShared(FOUND, [...found.values()]);
      cx.notify();
    });
  },

  // Show diff is only offered where Better Changes can answer it.
  findBetterChanges(cx) {
    cx.spawn(async (cx) => {
      const manifest = await readTextFile(`${appHome()}/mods/better-changes/mod.json`).catch(
        () => null,
      );
      setShared("better-files.has-changes", Boolean(manifest));
      cx.notify();
    });
  },

  findNewAgents(on, cx) {
    cx.spawn(async (cx) => {
      try {
        const known = await knownAgents({ on: on ?? null });
        setShared(
          "better-files.new-agents",
          known.filter((a) => a.installed).map((a) => ({ key: a.key, name: a.name, run: a.run })),
        );
      } catch {
        setShared("better-files.new-agents", []);
      }
      cx.notify();
    });
  },

  async outside([command, args], what) {
    try {
      const r = await exec(command, args, {});
      // Explorer can exit 1 after successfully forwarding the request to an existing window.
      if (r.code !== 0 && !(command === "explorer.exe" && r.code === 1 && !r.stderr?.trim()))
        throw new Error(r.stderr?.trim() || `${command} exited with ${r.code}`);
      setShared(ERROR, null);
    } catch (e) {
      setShared(ERROR, `Could not ${what}: ${e.message ?? String(e)}`);
    }
  },

  openInEditor(editor, target) {
    if (!editor || target.on || !desktop()) return;
    const { path } = target;
    if (!editor.terminal) return this.outside(desktop().editor(editor, path), `open it in ${editor.name}`);
    const space = spaces().find((s) => s.active && !s.machine);
    const folder = target.dir ? path : parentOf(path);
    try {
      const argv = [editor.command, window()?.platform === "windows" ? windowsPath(path) : path];
      if (space) run("terminal.open", { place: "tab", folder, argv });
      else run("space.new", { folder, argv, machine: null });
      setShared(ERROR, null);
    } catch (e) {
      setShared(ERROR, `Could not open it in ${editor.name}: ${e.message ?? String(e)}`);
    }
  },

  openWithDefault(target) {
    if (!target.on && desktop()) return this.outside(desktop().open(target.path), "open it");
  },

  revealInFileManager(target) {
    if (!target.on && desktop()) return this.outside(desktop().reveal(target), "show it in the file manager");
  },
};
