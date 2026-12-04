// CI Dash for the Herdr app: GitHub Actions runs, dispatch and artifacts of the
// focused repository. Port of the ci-dash TUI plugin.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, TextView } from "gpui-base";
import { spaces, panes, terminals, focused, exec, window, theme, notify, props, shared, setShared, closeOverlay, pickFolder } from "herdr";
import { Gh, resolveRepo, errorHint, safeName } from "./gh.js";
import { relTime, duration, bytes, stateOf, mapLimit, fileType, GLYPH } from "./format.js";
import { Dispatch } from "./dispatch.js";
import { icon, pill, section, searchBox, filterChip, busy, dialogKeys, segmented } from "./ui.js";

// The mods-hub can turn this mod off (shared "herdr-mods.disabled", a list of mod names). Then the mod draws
// nothing, closes its dialog and skips its timed work. The bars hide its blocks and buttons.
const kitOff = () => { const v = shared("herdr-mods.disabled"); return Array.isArray(v) && v.includes("ci-dash"); };
const offView = () => { const o = props()?.overlay; if (o) closeOverlay(o); return div(); };
// A dialog of this mod's own (not a panel dialog of the dock, whose title row has its own ×): the header shows an ×.
const ownDialog = () => { const o = props()?.overlay; return o && shared("kanban.panelDialog")?.id !== o ? o : null; };

// A folder on another machine: a server icon and the machine name, in a hue that no agent status uses.
// (The same chip as in the tabs-dock and kanban bars.)
const machineChip = (t, machine) => {
  const color = t.ansi5 || t.accent;
  const tint = /^#[0-9a-f]{6}$/i.test(color || "") ? (a) => color + a : () => color;
  return h_flex().id("machine-chip").h(20).px(7).gap(4).flex_none().max_w(140).items_center().rounded(6).text_size(11).font_semibold()
    .bg(tint("26")).border_1().border_color(tint("66")).text_color(color)
    .tooltip(`On ${machine}`)
    .child(svg("mods/workspace-chrome/server.svg").size(11).flex_none())
    .child(div().truncate().child(machine));
};

const POLL_MS = 5000;

// Runs are grouped by what the person has to do about them.
const RUN_GROUPS = [
  { id: "live", label: "IN PROGRESS", filter: "Running", color: (t) => t.working },
  { id: "attention", label: "NEEDS ATTENTION", filter: "Failed", color: (t) => t.ansi1 },
  { id: "passed", label: "PASSED", filter: "Passed", color: (t) => t.ansi2 },
  { id: "other", label: "OTHER", filter: "Other", color: (t) => t.dim },
];
const groupOf = (run) => {
  const kind = stateOf(run).kind;
  if (kind === "running" || kind === "queued") return "live";
  if (kind === "failure" || kind === "warning") return "attention";
  return kind === "success" ? "passed" : "other";
};

/** The workflow of a run: its id when GitHub gives one, else its name. */
const workflowKey = (run) => String(run.workflow_id ?? run.name ?? "");

// The order of the runs in each group. GitHub lists runs by creation, so a rerun stays at its old
// place; "Recent" uses the last start instead.
const startOf = (r) => Date.parse(r.run_started_at || r.created_at || "") || 0;
const byName = (a, b) => (a || "").localeCompare(b || "", undefined, { sensitivity: "base" });
const RUN_SORTS = {
  Recent: (a, b) => startOf(b) - startOf(a),
  Oldest: (a, b) => startOf(a) - startOf(b),
  Workflow: (a, b) => byName(a.name, b.name) || startOf(b) - startOf(a),
  Branch: (a, b) => byName(a.head_branch, b.head_branch) || startOf(b) - startOf(a),
};
const SORT_KEY = "ci-dash.runSort";
const loadSort = () => { try { const v = localStorage.getItem(SORT_KEY); return RUN_SORTS[v] ? v : "Recent"; } catch { return "Recent"; } };

/** A fence for markdown code that is longer than any run of backticks in `text`. */
const fenceFor = (text) => "`".repeat(Math.max(3, ...[...String(text).matchAll(/`+/g)].map((m) => m[0].length + 1)));

const ART_GROUPS = [
  { id: "available", filter: "Available", color: (t) => t.accent },
  { id: "downloaded", filter: "Downloaded", color: (t) => t.ansi2 },
  { id: "expired", filter: "Expired", color: (t) => t.ansi1 },
];

const sep = (root) => (root.includes("\\") ? "\\" : "/");
const join = (root, ...parts) => [root.replace(/[\\/]+$/, ""), ...parts].join(sep(root));

// Download settings (the Settings tab of mods-hub writes them). An empty folder means `<repo>/.ci-dash/artifacts`.
const DIR_KEY = "ci-dash.downloadDir";
const OPEN_KEY = "ci-dash.openAfterDownload";
const customDir = () => { const v = shared(DIR_KEY); return typeof v === "string" ? v.trim() : ""; };
const openAfter = () => shared(OPEN_KEY) === true;

const lastCwd = new Map();
const machineOf = (address) => address.includes("/") ? address.split("/")[0] : null;

function terminalLocation(pane, liveCwd = pane?.cwd) {
  // Claude's process can stay in the original checkout while it works elsewhere.
  const label = pane?.app === "claude-code"
    ? terminals().find((terminal) => terminal.address === pane.terminal)?.labels?.["claude.cwd"]
    : null;
  const cwd = (typeof label === "string" && label.trim()) || liveCwd;
  return { cwd, branch: cwd === pane?.cwd ? pane?.branch ?? null : null, readBranch: Boolean(cwd && cwd !== pane?.cwd) };
}

function location() {
  const space = spaces().find((s) => s.active);
  const tab = space?.tabs?.find((t) => t.active)?.id;
  const focus = focused();
  const spaceMachine = space?.machine ?? null;
  const inTab = space && tab && focus?.space === space.id && focus.tab === tab;
  const here = inTab && (!focus.terminal || focus.pane === null || machineOf(focus.terminal) === spaceMachine)
    ? focus : null;
  const detached = here?.pane === null && here.terminal;
  const on = detached ? machineOf(detached) : spaceMachine;
  const candidates = tab && on === spaceMachine
    ? panes().filter((p) => p.tab === tab && p.terminal && machineOf(p.terminal) === on)
    : [];
  const pane = here?.terminal ? candidates.find((p) => p.terminal === here.terminal) : candidates.find((p) => p.focused);
  const current = terminalLocation(pane, here?.terminal ? here.cwd ?? pane?.cwd : pane?.cwd);
  const selected = current.cwd ? current : candidates.map((p) => terminalLocation(p)).find((p) => p.cwd);
  const spaceKey = JSON.stringify([on, space?.id]);
  if (space && selected) lastCwd.set(spaceKey, selected.cwd);
  const cwd = selected?.cwd || (space && lastCwd.get(spaceKey)) || (on === spaceMachine ? space?.folder : undefined) || undefined;
  return { cwd, on, branch: selected?.branch ?? null, readBranch: selected?.readBranch, key: JSON.stringify([on, space?.id, cwd]) };
}

async function gitValue(args, { cwd, on }) {
  const result = await exec("git", args, { cwd, on }).catch(() => null);
  return result?.code === 0 ? result.stdout.trim() || null : null;
}

async function dirExists(dir) {
  const windows = window()?.platform === "windows";
  const result = windows
    ? await exec("pwsh", ["-NoProfile", "-Command", `Test-Path -LiteralPath '${dir.replace(/'/g, "''")}' -PathType Container`]).catch(() => null)
    : await exec("test", ["-d", dir]).catch(() => null);
  return result?.code === 0 && (!windows || result.stdout.trim() === "True");
}

async function openFolder(dir) {
  const platform = window()?.platform;
  const cmd = platform === "windows" ? "explorer.exe" : platform === "macos" ? "open" : "xdg-open";
  const result = await exec(cmd, [dir]);
  // Explorer can return 1 after a successful handoff.
  if (platform !== "windows" && result.code !== 0) {
    throw new Error(result.stderr.trim() || `${cmd} exited with status ${result.code}`);
  }
}

export default class CiDash extends View {
  init(given, cx) {
    // Read props once, here, and keep them: props() inside a later callback can
    // answer for another copy. Fall back to props() when the argument is empty.
    this.props = (given && Object.keys(given).length ? given : props()) || {};
    this.keys = cx.focus_handle(); // the panel's keyboard in a dialog, for Esc (see dialogKeys)
    const first = this.props.tab;
    this.tab = ["runs", "dispatch", "artifacts"].includes(first) ? first : "runs";
    this.context = null; this.resolvedKey = null; this.branch = null;
    this.resolving = false;
    this.repo = null; this.gh = null; this.root = null; this.error = null;
    this.dsp = new Dispatch(this);
    this.runFilter = this.makeFilter("Filter runs…");
    this.artFilter = this.makeFilter("Filter artifacts…");
    this.runSort = loadSort();
    this.reset();
    cx.timer.every(POLL_MS, (cx) => kitOff() || this.tick(cx));
  }

  makeFilter(placeholder) {
    const state = InputState.new({ placeholder });
    state.on("change", (_e, cx) => cx.notify());
    return state;
  }

  reset() {
    this.runs = []; this.runsLoading = false; this.runsError = null; this.runsLoaded = false;
    this.detail = null; this.file = null;
    this.art = { groups: [], failed: 0, loaded: false, loading: false, error: null };
    this.clearDownloads();
    this.runStatus = "all"; this.runWorkflow = "all"; this.artStatus = "all"; this.artType = "all";
    this.runFilter.set_value(""); this.artFilter.set_value("");
    this.dsp.reset();
  }

  clearDownloads() {
    this.dl = {}; this.lastDir = ""; this.note = "";
  }

  /** Props `filter` and `status` pre-fill the filter box and chip of the Runs and Artifacts tabs, once. */
  applyFilterProps() {
    if (this.filterPropsApplied) return;
    this.filterPropsApplied = true;
    const { filter, status, type } = this.props;
    if (filter) { this.runFilter.set_value(String(filter)); this.artFilter.set_value(String(filter)); }
    if (RUN_GROUPS.some((g) => g.id === status)) this.runStatus = status;
    if (ART_GROUPS.some((g) => g.id === status)) this.artStatus = status;
    if (type) this.artType = String(type).toLowerCase().replace(/^\./, "");
  }

  /** Loads what a tab needs the first time it is shown. */
  enterTab(cx) {
    if (this.tab === "dispatch") this.dsp.load(cx);
    else if (this.tab === "artifacts" && !this.art.loaded && !this.art.loading) this.loadArtifactTab(cx);
  }

  // ---- repository --------------------------------------------------------

  ensureContext(cx, pollBranch = false) {
    const previous = this.context;
    const current = this.context = location();
    if (current.key !== previous?.key) {
      this.branch = null;
      this.branchRead = null;
      if (!this.resolving) this.resolve(cx, current);
      return;
    }
    if (current.key === this.resolvedKey) {
      if (!current.readBranch) {
        this.branchRead = null;
        this.branch = current.branch;
      } else if (pollBranch || !previous.readBranch) {
        if (!previous.readBranch) this.branch = null;
        this.refreshBranch(cx, current);
      }
    }
  }

  refreshBranch(cx, current) {
    if (this.branchRead) return;
    this.branchRead = current;
    cx.spawn(async (cx) => {
      const branch = await gitValue(["symbolic-ref", "--quiet", "--short", "HEAD"], current);
      if (this.branchRead !== current) return;
      this.branchRead = null;
      this.branch = branch;
      cx.notify();
    });
  }

  resolve(cx, current) {
    const { cwd, on, key } = current;
    this.resolving = true;
    const override = this.props.repo;
    cx.spawn(async (cx) => {
      try {
        if (!cwd && !override) throw new Error("No folder to look for a repository in.");
        const repo = await resolveRepo({ cwd, on, override });
        const gitRoot = cwd ? await gitValue(["rev-parse", "--show-toplevel"], current) : null;
        const root = gitRoot ?? (override ? cwd : null);
        if (this.context.key !== key) return;
        this.ensureContext(cx);
        if (this.context.key !== key) return;
        const changed = !this.repo || this.repo.slug !== repo.slug || this.repo.host !== repo.host;
        const checkoutChanged = this.gh?.on !== on || this.root !== root;
        this.root = root;
        this.resolvedKey = key;
        this.error = null;
        this.branch = this.context.branch;
        if (this.context.readBranch) this.refreshBranch(cx, this.context);
        if (changed) {
          this.repo = repo; this.gh = new Gh({ repo, cwd, on }); this.reset();
          this.applyFilterProps();
          this.loadRuns(cx);
          this.enterTab(cx);
        } else {
          this.gh.cwd = cwd; this.gh.on = on;
          if (checkoutChanged) this.clearDownloads();
        }
      } catch (e) {
        // Keep browsing the last repository after leaving its checkout.
        if (this.context.key === key && !this.repo) this.error = e;
      } finally {
        this.resolving = false;
        if (this.context.key !== key) this.resolve(cx, this.context);
        cx.notify();
      }
    });
  }

  // ---- polling -----------------------------------------------------------

  tick(cx) {
    this.ensureContext(cx, true);
    if (!this.gh) return;
    if (this.dsp.locate) this.dsp.tryLocate(cx);
    const d = this.detail;
    if (d) {
      const holding = d.hold && Date.now() < d.hold;
      const live = !stateOf(d.run).done || holding;
      // Back off like the TUI: every 5 s at first, then 10 s, then 30 s.
      const due = d.tick <= 12 || (d.tick <= 60 ? d.tick % 2 === 0 : d.tick % 6 === 0);
      if (live && due) this.pollDetail(cx);
      else cx.notify(); // keeps "3m ago" and running durations fresh
      return;
    }
    if (this.tab === "runs" && this.runs.some((r) => !stateOf(r).done)) this.loadRuns(cx, true);
  }

  // ---- runs --------------------------------------------------------------

  loadRuns(cx, silent = false) {
    const gh = this.gh;
    if (!gh || this.runsLoading) return;
    this.runsLoading = true;
    if (!silent) this.runsError = null;
    cx.spawn(async (cx) => {
      try {
        const runs = await gh.listRuns(30);
        if (this.gh !== gh) return;
        if (this.runsLoaded) {
          const before = new Map(this.runs.map((r) => [r.id, stateOf(r).done]));
          for (const r of runs) if (before.get(r.id) === false && stateOf(r).done) this.announce(r);
        }
        this.runs = runs; this.runsLoaded = true; this.runsError = null;
      } catch (e) {
        if (this.gh === gh && (!silent || !this.runs.length)) this.runsError = e;
      } finally {
        this.runsLoading = false;
        cx.notify();
      }
    });
    cx.notify();
  }

  announce(run) {
    const st = stateOf(run);
    notify({
      title: `CI ${st.label}: ${run.name || "workflow"}`,
      body: `#${run.run_number ?? "?"} · ${run.head_branch || ""} · ${duration(run.run_started_at || run.created_at, run.updated_at)}`,
      level: st.kind === "success" ? "success" : st.kind === "failure" ? "error" : "info",
    });
  }

  openRun(id, cx) {
    this.detail = { id, run: this.runs.find((r) => r.id === id) || null, jobs: [], artifacts: [], artLoaded: false, artError: null, error: null, tick: 0, inFlight: false, live: false, hold: 0, attempt: 0 };
    this.tab = "runs";
    this.note = "";
    this.pollDetail(cx);
    cx.notify();
  }

  pollDetail(cx) {
    const d = this.detail, gh = this.gh;
    if (!d || !gh || d.inFlight) return;
    d.inFlight = true;
    cx.spawn(async (cx) => {
      try {
        const [run, jobs] = await Promise.all([gh.getRun(d.id), gh.listJobs(d.id)]);
        if (this.detail !== d) return;
        // Right after a rerun GitHub can still answer with the old attempt.
        const stale = d.hold && Date.now() < d.hold && run.run_attempt === d.attempt;
        d.run = stale ? { ...run, status: "queued", conclusion: null } : run;
        d.jobs = stale ? [] : jobs;
        d.error = null; d.tick += 1;
        const st = stateOf(d.run);
        if (!st.done) d.live = true;
        if (st.done) {
          if (!d.artLoaded) {
            d.artifacts = await gh.listArtifacts(d.id).catch((e) => { d.artError = e; return []; });
            d.artLoaded = true;
          }
          if (d.live) { d.live = false; this.announce(run); }
        }
      } catch (e) {
        if (this.detail === d) d.error = e;
      } finally {
        d.inFlight = false;
        cx.notify();
      }
    });
  }

  act(label, fn, cx) {
    this.note = `${label}…`;
    cx.notify();
    cx.spawn(async (cx) => {
      try { await fn(); this.note = ""; } catch (e) { this.note = `${label} failed: ${e.message || e}`; }
      cx.notify();
    });
  }

  cancel(cx) {
    const d = this.detail;
    if (d) this.act("Cancel", async () => { await this.gh.cancelRun(d.id); this.pollDetail(cx); }, cx);
  }

  rerun(cx) {
    const d = this.detail;
    if (!d) return;
    this.act("Rerun", async () => {
      await this.gh.rerunRun(d.id);
      Object.assign(d, { artLoaded: false, artifacts: [], tick: 0, live: false, hold: Date.now() + 20000, attempt: d.run?.run_attempt ?? 0 });
      this.pollDetail(cx);
    }, cx);
  }

  /**
   * Opens the run in the browser of this computer. `gh run view --web` runs where the folder is,
   * so for a folder on another machine the browser opened there, not here.
   */
  openWeb(cx) {
    const d = this.detail;
    if (!d || !this.repo) return;
    cx.open_url(d.run?.html_url || `https://${this.repo.host}/${this.repo.slug}/actions/runs/${d.id}`);
  }

  // ---- workflow file -----------------------------------------------------

  /** Shows a workflow file at `ref` (a branch or a commit). `text` skips the download when it is known. */
  showFile(path, ref, cx, text = null) {
    const gh = this.gh;
    if (!gh || !path) return;
    const file = { path, ref: ref || this.repo.defaultBranch, text, error: null };
    this.file = file;
    if (text == null) {
      cx.spawn(async (cx) => {
        try { file.text = await gh.rawFile(path, file.ref); } catch (e) { file.error = e; }
        cx.notify();
      });
    }
    cx.notify();
  }

  fileUrl(f) {
    const ref = String(f.ref).split("/").map(encodeURIComponent).join("/");
    return `https://${this.repo.host}/${this.repo.slug}/blob/${ref}/${f.path}`;
  }

  fileView(t) {
    const f = this.file;
    const ref = /^[0-9a-f]{40}$/i.test(f.ref) ? f.ref.slice(0, 7) : f.ref;
    let body;
    if (f.error) body = this.errorView(t, f.error);
    else if (f.text == null) body = busy(t, `Reading ${f.path}…`);
    else {
      const fence = fenceFor(f.text);
      body = v_flex().id("file-scroll").flex_1().min_h(0).overflow_y_scrollbar().px(14).py(8)
        .child(TextView.markdown(`file-${f.path}-${f.ref}`, `${fence}yaml\n${f.text.replace(/\s+$/, "")}\n${fence}`)
          .w_full().text_size(12).text_color(t.foreground).selectable(true).scrollable(false));
    }
    return v_flex().flex_1().min_h(0)
      .child(h_flex().flex_none().px(12).py(8).gap(8).items_center().border_b(1).border_color(t.border)
        .child(this.button("file-back", "‹ Back", (cx) => { this.file = null; cx.notify(); }, t))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(f.path))
        .when(Boolean(ref), (e) => e.child(pill(t, { label: ref, symbol: "branch", code: true })))
        .child(this.button("file-web", "GitHub ↗", (cx) => cx.open_url(this.fileUrl(f)), t)))
      .child(body);
  }

  // ---- artifacts ---------------------------------------------------------

  loadArtifactTab(cx) {
    const gh = this.gh, art = this.art;
    if (!gh || art.loading) return;
    art.loading = true; art.error = null;
    cx.spawn(async (cx) => {
      let failed = 0, firstError = null;
      try {
        const list = await gh.listWorkflows();
        const workflows = list.filter((w) => w.path?.startsWith(".github/workflows/") && w.state !== "deleted");
        const groups = await mapLimit(workflows, 6, async (workflow) => {
          try {
            for (const run of await gh.latestRuns(workflow.id, 5)) {
              const artifacts = await gh.listArtifacts(run.id);
              if (artifacts.length) return { workflow, run, artifacts };
            }
            return null;
          } catch (e) { failed += 1; firstError = firstError || e; return null; }
        });
        const found = groups.filter(Boolean);
        if (!found.length && firstError) throw firstError;
        const newest = (g) => Math.max(0, ...g.artifacts.map((a) => Date.parse(a.created_at || "") || 0));
        if (this.gh !== gh) return;
        art.groups = found.sort((a, b) => newest(b) - newest(a));
        art.failed = failed; art.loaded = true;
      } catch (e) {
        if (this.gh === gh) art.error = e;
      } finally {
        art.loading = false;
        cx.notify();
      }
    });
    cx.notify();
  }

  download(runId, artifact, cx) {
    const key = `${runId}:${artifact.id}`;
    const contextKey = this.resolvedKey;
    if (!this.hasCheckout() || location().key !== contextKey || this.dl[key]?.state === "busy") return;
    if (artifact.expired) { this.note = `Artifact "${artifact.name}" has expired.`; cx.notify(); return; }
    const dir = join(this.artifactsRoot(), String(runId), safeName(artifact.name));
    const gh = this.gh, downloads = this.dl;
    downloads[key] = { state: "busy" };
    cx.spawn(async (cx) => {
      try {
        if (downloads !== this.dl || location().key !== contextKey) { delete downloads[key]; return; }
        await gh.downloadArtifact(runId, artifact.name, dir);
        if (downloads !== this.dl) return;
        downloads[key] = { state: "done", dir };
        this.lastDir = dir;
        if (openAfter() && !gh.on && location().key === contextKey) {
          try { await openFolder(dir); } catch (e) {
            if (downloads === this.dl && location().key === contextKey) this.note = `Could not open ${dir}: ${e}`;
          }
        }
      } catch (e) {
        downloads[key] = { state: "error", msg: String(e.message || e) };
      } finally {
        cx.notify();
      }
    });
    cx.notify();
  }

  /**
   * The folder that gets the artifacts: the folder of the setting, else `<repo>/.ci-dash/artifacts`.
   * The setting is a folder of this computer, so a repository on another machine always uses its own folder.
   */
  artifactsRoot() {
    const dir = this.gh?.on ? "" : customDir();
    return dir || join(this.root, ".ci-dash", "artifacts");
  }

  hasCheckout() {
    return Boolean(this.root && !this.resolving && this.context?.key === this.resolvedKey);
  }

  /** Opens the system's folder picker and keeps the folder in the shared setting. */
  chooseDownloadFolder(cx) {
    pickFolder({ prompt: "Download artifacts to" }).then((p) => {
      if (!p) return;
      setShared(DIR_KEY, p);
      this.note = `Artifacts go to ${p}`;
      cx.notify();
    });
  }

  openArtifactsFolder(cx) {
    const contextKey = this.resolvedKey;
    if (!this.hasCheckout() || this.gh.on || location().key !== contextKey) return;
    const candidates = [this.lastDir, this.artifactsRoot()].filter(Boolean);
    cx.spawn(async (cx) => {
      for (const dir of candidates) {
        if (await dirExists(dir)) {
          if (location().key !== contextKey) return;
          let note;
          try { await openFolder(dir); note = `Opened ${dir}`; } catch (e) { note = `Could not open ${dir}: ${e}`; }
          if (location().key === contextKey) this.note = note;
          cx.notify();
          return;
        }
      }
      if (location().key === contextKey) this.note = `No artifacts downloaded yet. They go to ${candidates[candidates.length - 1]}`;
      cx.notify();
    });
  }

  // ---- UI pieces ---------------------------------------------------------

  color(kind, t) {
    return { success: t.ansi2, failure: t.ansi1, warning: t.ansi3, running: t.working, queued: t.blocked, neutral: t.dim }[kind] ?? t.dim;
  }

  icon(state, t) {
    if (state.kind === "running") return svg(icon("spinner")).size(14).flex_none().text_color(t.working).spin(900);
    return div().w(14).flex_none().text_center().text_size(13).text_color(this.color(state.kind, t)).child(GLYPH[state.kind] ?? "•");
  }

  /** The tinted status pill: `passed`, `failed`, `running`… */
  statePill(state, t) {
    const label = state.label === "success" ? "passed" : state.label;
    return pill(t, { label, color: this.color(state.kind, t), glyph: state.kind === "running" ? undefined : GLYPH[state.kind], spin: state.kind === "running" });
  }

  button(id, label, onClick, t, { primary = false, active = false, disabled = false } = {}) {
    return div().id(id).h(26).px(10).flex_none().flex().items_center().rounded(7).text_size(12)
      .border_1().border_color(active || primary ? t.accent : t.border)
      .text_color(disabled ? t.dim : active || primary ? t.accent : t.muted)
      .when(!disabled, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => onClick(cx)))
      .child(label);
  }

  header(t, cx) {
    const onArtifacts = this.tab === "artifacts";
    const tab = (id, label, count) => {
      const active = this.tab === id;
      return h_flex().id(`tab-${id}`).h(28).px(10).gap(6).flex_none().items_center().rounded(8).text_size(12)
        .bg(active ? t.raised : t.background).border_1().border_color(active ? t.border : t.background)
        .text_color(active ? t.foreground : t.muted).cursor_pointer().hover((s) => s.bg(active ? t.raised : t.hover))
        .on_click((_e, cx) => {
          this.tab = id; this.note = ""; this.file = null;
          if (id === "runs") this.detail = null;
          this.enterTab(cx);
          cx.notify();
        })
        .child(label)
        .when(count != null, (e) => e.child(div().h(16).px(6).rounded(8).flex().items_center().text_size(10)
          .bg(active ? t.hover : t.raised).text_color(t.dim).child(String(count))));
    };
    const artifactCount = this.art.groups.reduce((sum, g) => sum + g.artifacts.length, 0);
    return v_flex().flex_none()
      .child(h_flex().h(38).flex_none().px(12).gap(8).items_center()
        .child(div().font_semibold().flex_none().child("CI Dash"))
        .when(Boolean(this.repo && this.gh?.on), (e) => e.child(machineChip(t, this.gh.on)))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(this.repo ? this.repo.slug : ""))
        .when(onArtifacts && !this.gh?.on, (e) => e.child(div().id("pick-folder-tip").tooltip(`Download folder: ${this.hasCheckout() ? this.artifactsRoot() : "(no repository)"}`)
          .child(this.button("pick-folder", "Folder…", (cx) => this.chooseDownloadFolder(cx), t))))
        .when(onArtifacts, (e) => e.child(this.button("folder", "↗", (cx) => this.openArtifactsFolder(cx), t, { disabled: !this.hasCheckout() || Boolean(this.gh?.on) })))
        .child(this.button("refresh", "⟳", (cx) => {
          if (this.tab === "artifacts") this.loadArtifactTab(cx);
          else if (this.tab === "dispatch") { this.dsp.loaded = false; this.dsp.reset(); this.dsp.load(cx); }
          else if (this.detail) { this.detail.artLoaded = false; this.pollDetail(cx); }
          else this.loadRuns(cx);
        }, t, { disabled: !this.gh }))
        .when(Boolean(ownDialog()), (e) => e.child(div().id("ci-close").size(26).flex_none().flex().items_center().justify_center().rounded(7)
          .cursor_pointer().hover((s) => s.bg(t.hover)).tooltip("Close")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); closeOverlay(ownDialog()); })
          .child(svg(icon("close")).size(13).text_color(t.muted)))))
      .child(h_flex().h(40).flex_none().px(10).gap(4).items_center().border_b(1).border_color(t.border)
        .child(tab("runs", "Runs", this.runsLoaded ? this.runs.length : null))
        .child(tab("dispatch", "Dispatch", this.dsp.loaded ? this.dsp.workflows.length : null))
        .child(tab("artifacts", "Artifacts", this.art.loaded ? artifactCount : null)));
  }

  message(t, title, detail) {
    return v_flex().flex_1().min_h(0).p(16).gap(6).child(div().text_color(t.foreground).child(title)).when(Boolean(detail), (e) => e.child(div().text_size(12).text_color(t.dim).child(detail)));
  }

  errorView(t, error) {
    const text = error?.message || String(error);
    return this.message(t, text, errorHint(error));
  }

  /** Title and #number on top, then pills: branch, status, duration, trigger. */
  runRow(r, t) {
    const st = stateOf(r), now = Date.now();
    const dur = duration(r.run_started_at || r.created_at, st.done ? r.updated_at : now);
    const by = [r.name, r.actor?.login].filter(Boolean).join(" · ");
    return v_flex().id(`run-${r.id}`).w_full().flex_none().px(14).py(8).gap(6).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.openRun(r.id, cx))
      .child(h_flex().gap(10).items_center()
        .child(this.icon(st, t))
        .child(div().flex_1().min_w(0).truncate().text_size(14).child(r.display_title || r.name || `Run ${r.id}`))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(`#${r.run_number}`))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(relTime(r.created_at, now))))
      .child(h_flex().pl(24).flex_wrap().gap(6).items_center()
        .when(Boolean(r.head_branch), (e) => e.child(pill(t, { label: r.head_branch, symbol: "branch", code: true })))
        .child(this.statePill(st, t))
        .when(Boolean(dur), (e) => e.child(pill(t, { label: dur })))
        .when(Boolean(r.event) && r.event !== "push", (e) => e.child(pill(t, { label: r.event.replace(/_/g, " "), color: t.accent })))
        .when((r.run_attempt ?? 1) > 1, (e) => e.child(pill(t, { label: `attempt ${r.run_attempt}` })))
        .when(Boolean(by), (e) => e.child(div().min_w(0).truncate().text_size(11).text_color(t.dim).child(by))));
  }

  clearRunFilters(cx) { this.runFilter.set_value(""); this.runStatus = "all"; this.runWorkflow = "all"; cx.notify(); }

  runsView(t) {
    if (this.runsError && !this.runs.length) return this.errorView(t, this.runsError);
    if (!this.runsLoaded) return busy(t, "Loading runs…");
    if (!this.runs.length) return this.message(t, "No workflow runs yet.", "Runs appear here after a workflow executes.");

    const q = this.runFilter.value().trim().toLowerCase();
    const matches = this.runs.filter((r) => !q || [r.display_title, r.name, r.head_branch, r.actor?.login, r.event, `#${r.run_number}`]
      .filter(Boolean).join(" ").toLowerCase().includes(q));
    const statusOk = (r) => this.runStatus === "all" || groupOf(r) === this.runStatus;
    const workflowOk = (r) => this.runWorkflow === "all" || workflowKey(r) === this.runWorkflow;
    const shown = matches.filter((r) => statusOk(r) && workflowOk(r));

    // Each row of chips counts what the other one already allows, so a number
    // is always what you get by clicking that chip.
    const byStatus = matches.filter(workflowOk), byWorkflow = matches.filter(statusOk);
    const count = (id) => byStatus.filter((r) => groupOf(r) === id).length;
    const chips = [filterChip(t, "rf-all", "All", byStatus.length, this.runStatus === "all", (cx) => { this.runStatus = "all"; cx.notify(); })];
    for (const g of RUN_GROUPS) {
      if (count(g.id) > 0 || this.runStatus === g.id) {
        chips.push(filterChip(t, `rf-${g.id}`, g.filter, count(g.id), this.runStatus === g.id, (cx) => { this.runStatus = g.id; cx.notify(); }, g.color(t)));
      }
    }

    // Workflows come from the loaded runs, most runs first. The row shows only
    // when the runs come from more than 1 workflow, or when one is selected.
    const workflows = new Map();
    for (const r of this.runs) if (!workflows.has(workflowKey(r))) workflows.set(workflowKey(r), r.name || `Workflow ${r.workflow_id}`);
    const wfCounts = new Map([...workflows.keys()].map((k) => [k, 0]));
    for (const r of byWorkflow) wfCounts.set(workflowKey(r), (wfCounts.get(workflowKey(r)) || 0) + 1);
    const wfIds = [...workflows.keys()].sort((a, b) => wfCounts.get(b) - wfCounts.get(a) || workflows.get(a).localeCompare(workflows.get(b)));
    const wfChips = workflows.size > 1 || this.runWorkflow !== "all"
      ? [filterChip(t, "rw-all", "All workflows", byWorkflow.length, this.runWorkflow === "all", (cx) => { this.runWorkflow = "all"; cx.notify(); }),
        ...wfIds.filter((id) => wfCounts.get(id) > 0 || this.runWorkflow === id)
          .map((id) => filterChip(t, `rw-${id}`, workflows.get(id), wfCounts.get(id), this.runWorkflow === id, (cx) => { this.runWorkflow = id; cx.notify(); }))]
      : [];
    const filtering = q || this.runStatus !== "all" || this.runWorkflow !== "all";

    const rows = [];
    for (const g of RUN_GROUPS) {
      const inGroup = shown.filter((r) => groupOf(r) === g.id).sort(RUN_SORTS[this.runSort]);
      if (!inGroup.length) continue;
      rows.push(section(t, g.label, inGroup.length, g.color(t)));
      for (const r of inGroup) rows.push(this.runRow(r, t));
    }

    return v_flex().flex_1().min_h(0)
      .child(v_flex().flex_none().px(12).pt(10).pb(2).gap(8)
        .child(searchBox(t, "run-filter", this.runFilter, { right: filtering ? `${shown.length}/${this.runs.length}` : `${this.runs.length}`, onClear: (cx) => { this.runFilter.set_value(""); cx.notify(); } }))
        .child(h_flex().flex_wrap().gap(4).children(chips))
        .when(wfChips.length > 0, (e) => e.child(h_flex().flex_wrap().gap(4).items_center()
          .child(div().px(4).flex_none().text_size(11).text_color(t.dim).child("Workflow"))
          .children(wfChips)))
        .child(h_flex().flex_wrap().gap(4).items_center()
          .child(div().px(4).flex_none().text_size(11).text_color(t.dim).child("Sort"))
          .child(segmented(t, "run-sort", Object.keys(RUN_SORTS), this.runSort, (v, cx) => {
            this.runSort = v;
            try { localStorage.setItem(SORT_KEY, v); } catch {}
            cx.notify();
          }))))
      .child(v_flex().id("runs-scroll").flex_1().min_h(0).overflow_y_scrollbar().pb(8).children(rows)
        .when(!shown.length, (e) => e.child(v_flex().p(16).gap(8).items_start()
          .child(div().text_size(12).text_color(t.dim).child("No run matches the filters."))
          .child(this.button("clear-run-filters", "Clear filters", (cx) => this.clearRunFilters(cx), t)))));
  }

  stepRow(s, t) {
    const st = stateOf(s);
    return h_flex().h(22).flex_none().pl(32).pr(14).gap(8).items_center().text_size(12).text_color(st.done ? t.muted : t.foreground)
      .child(this.icon(st, t))
      .child(div().flex_1().min_w(0).truncate().child(s.name))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(s.started_at && s.completed_at ? duration(s.started_at, s.completed_at) : ""));
  }

  jobBlock(j, t) {
    const st = stateOf(j), now = Date.now();
    return v_flex().flex_none().pb(4)
      .child(h_flex().h(28).flex_none().px(14).gap(8).items_center().font_semibold()
        .child(this.icon(st, t))
        .child(div().flex_1().min_w(0).truncate().child(j.name))
        .child(div().flex_none().text_size(11).text_color(t.muted).child(j.started_at ? duration(j.started_at, j.completed_at ? Date.parse(j.completed_at) : now) : "")))
      .children((j.steps || []).map((s) => this.stepRow(s, t)));
  }

  artifactStatus(runId, a) {
    if (a.expired) return "expired";
    return this.dl[`${runId}:${a.id}`]?.state === "done" ? "downloaded" : "available";
  }

  /** Name and action on top, then pills: size, age, and what happened to it. */
  artifactRow(runId, a, t) {
    const key = `${runId}:${a.id}`, dl = this.dl[key];
    const busy = dl?.state === "busy";
    const canDownload = !a.expired && this.hasCheckout();
    const action = !canDownload ? "" : busy ? "Downloading…" : dl?.state === "error" ? "Retry" : dl?.state === "done" ? "Again" : "Download";
    return v_flex().id(`art-${key}`).w_full().flex_none().px(14).py(8).gap(6)
      .when(canDownload && !busy, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.download(runId, a, cx)))
      .child(h_flex().gap(10).items_center()
        .child(svg(icon("package")).size(15).flex_none().text_color(a.expired ? t.dim : t.accent))
        .child(div().flex_1().min_w(0).truncate().text_size(14).text_color(a.expired ? t.dim : t.foreground).child(a.name))
        .child(div().flex_none().text_size(11).text_color(t.accent).child(action)))
      .child(h_flex().pl(25).flex_wrap().gap(6).items_center()
        .when(Boolean(fileType(a.name)), (e) => e.child(pill(t, { label: `.${fileType(a.name)}`, color: t.accent, code: true })))
        .when(Number.isFinite(a.size_in_bytes), (e) => e.child(pill(t, { label: bytes(a.size_in_bytes) })))
        .when(Boolean(a.created_at), (e) => e.child(pill(t, { label: relTime(a.created_at) })))
        .when(a.expired, (e) => e.child(pill(t, { label: "expired", color: t.ansi1 })))
        .when(dl?.state === "done", (e) => e.child(pill(t, { label: "downloaded", glyph: "✓", color: t.ansi2 })))
        .when(dl?.state === "error", (e) => e.child(pill(t, { label: "failed", glyph: "✕", color: t.ansi1 })))
        .when(busy, (e) => e.child(pill(t, { label: "downloading", spin: true, color: t.working })))
        .when(dl?.state === "done" || dl?.state === "error", (e) => e.child(div().min_w(0).truncate().text_size(11)
          .text_color(dl?.state === "error" ? t.ansi1 : t.dim).child(dl.state === "error" ? dl.msg : dl.dir))));
  }

  detailView(t) {
    const d = this.detail, run = d.run;
    if (!run) return d.error ? this.errorView(t, d.error) : busy(t, "Loading run…");
    const st = stateOf(run), now = Date.now();
    const dur = duration(run.run_started_at || run.created_at, st.done ? run.updated_at : now);
    return v_flex().flex_1().min_h(0)
      .child(h_flex().flex_none().px(12).py(8).gap(8).items_center().border_b(1).border_color(t.border)
        .child(this.button("back", "‹ Runs", (cx) => { this.detail = null; cx.notify(); }, t))
        .child(div().flex_1())
        .when(Boolean(run.path?.startsWith(".github/workflows/")), (e) => e.child(this.button("run-file", "Workflow", (cx) => this.showFile(run.path, run.head_sha || run.head_branch, cx), t)))
        .child(this.button("web", "Open", (cx) => this.openWeb(cx), t))
        .when(!st.done, (e) => e.child(this.button("cancel", "Cancel", (cx) => this.cancel(cx), t)))
        .when(st.done, (e) => e.child(this.button("rerun", "Rerun", (cx) => this.rerun(cx), t, { primary: true }))))
      .child(v_flex().id("detail-scroll").flex_1().min_h(0).overflow_y_scrollbar()
        .child(v_flex().flex_none().px(14).py(12).gap(8)
          .child(h_flex().gap(10).items_center().child(this.icon(st, t))
            .child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().child(run.display_title || run.name))
            .child(div().flex_none().text_size(11).text_color(t.dim).child(`#${run.run_number}`)))
          .child(h_flex().pl(24).flex_wrap().gap(6).items_center()
            .child(this.statePill(st, t))
            .when(Boolean(dur), (e) => e.child(pill(t, { label: dur })))
            .when(Boolean(run.head_branch), (e) => e.child(pill(t, { label: run.head_branch, symbol: "branch", code: true })))
            .when(Boolean(run.event), (e) => e.child(pill(t, { label: run.event.replace(/_/g, " "), color: t.accent })))
            .when((run.run_attempt ?? 1) > 1, (e) => e.child(pill(t, { label: `attempt ${run.run_attempt}` }))))
          .child(div().pl(24).text_size(11).text_color(t.dim).child([run.name, run.actor?.login, relTime(run.created_at, now)].filter(Boolean).join(" · "))))
        .when(d.error, (e) => e.child(div().px(12).pb(6).text_size(11).text_color(t.ansi1).child(`Update failed: ${d.error.message || d.error}`)))
        .children(d.jobs.map((j) => this.jobBlock(j, t)))
        .when(!d.jobs.length && !d.error, (e) => e.child(div().px(12).py(6).text_size(12).text_color(t.dim).child("Waiting for jobs…")))
        .when(st.done && (d.artifacts.length > 0 || d.artError), (e) => e
          .child(section(t, "ARTIFACTS", d.artifacts.length, t.muted))
          .when(Boolean(d.artError), (x) => x.child(div().px(14).text_size(11).text_color(t.ansi1).child(`Could not list artifacts: ${d.artError.message}`)))
          .children(d.artifacts.map((a) => this.artifactRow(run.id, a, t)))));
  }

  artifactsView(t) {
    const art = this.art;
    if (art.error) return this.errorView(t, art.error);
    if (art.loading && !art.loaded) return busy(t, "Loading artifacts…", "Reading the latest runs of every workflow.");
    if (!art.loaded) return busy(t, "Loading artifacts…");
    if (!art.groups.length) return this.message(t, "No artifacts found.", "None of the latest runs of any workflow produced artifacts.");

    const q = this.artFilter.value().trim().toLowerCase();
    const matches = art.groups.flatMap((g) => g.artifacts
      .filter((a) => !q || `${a.name} ${g.workflow.name} ${g.run.head_branch || ""}`.toLowerCase().includes(q))
      .map((a) => ({ g, a, status: this.artifactStatus(g.run.id, a), type: fileType(a.name) || "other" })));
    const total = art.groups.reduce((sum, g) => sum + g.artifacts.length, 0);
    const statusOk = (m) => this.artStatus === "all" || m.status === this.artStatus;
    const typeOk = (m) => this.artType === "all" || m.type === this.artType;
    const shown = matches.filter((m) => statusOk(m) && typeOk(m));

    // Each row of chips counts what the other one already allows, so a number
    // is always what you get by clicking that chip.
    const byStatus = matches.filter(typeOk), byType = matches.filter(statusOk);
    const count = (id) => byStatus.filter((m) => m.status === id).length;
    const chips = [filterChip(t, "af-all", "All", byStatus.length, this.artStatus === "all", (cx) => { this.artStatus = "all"; cx.notify(); })];
    for (const g of ART_GROUPS) {
      if (count(g.id) > 0 || this.artStatus === g.id) {
        chips.push(filterChip(t, `af-${g.id}`, g.filter, count(g.id), this.artStatus === g.id, (cx) => { this.artStatus = g.id; cx.notify(); }, g.color(t)));
      }
    }

    // File types come from the names that are on screen, most common first;
    // names without a known extension are grouped as "other".
    const typeCounts = new Map();
    for (const m of byType) typeCounts.set(m.type, (typeCounts.get(m.type) || 0) + 1);
    if (this.artType !== "all" && !typeCounts.has(this.artType)) typeCounts.set(this.artType, 0);
    const typeIds = [...typeCounts.keys()].sort((a, b) => (a === "other") - (b === "other") || typeCounts.get(b) - typeCounts.get(a) || a.localeCompare(b));
    const hasTypes = art.groups.some((g) => g.artifacts.some((a) => fileType(a.name)));
    const typeChips = hasTypes ? [filterChip(t, "at-all", "All types", byType.length, this.artType === "all", (cx) => { this.artType = "all"; cx.notify(); }),
      ...typeIds.map((id) => filterChip(t, `at-${id}`, id === "other" ? "other" : `.${id}`, typeCounts.get(id), this.artType === id, (cx) => { this.artType = id; cx.notify(); }))] : [];
    const filtering = q || this.artStatus !== "all" || this.artType !== "all";

    const rows = [];
    for (const g of art.groups) {
      const inGroup = shown.filter((m) => m.g === g);
      if (!inGroup.length) continue;
      rows.push(section(t, g.workflow.name.toUpperCase(), inGroup.length, t.muted, `#${g.run.run_number} · ${g.run.head_branch || ""}`));
      for (const m of inGroup) rows.push(this.artifactRow(g.run.id, m.a, t));
    }

    return v_flex().flex_1().min_h(0)
      .child(v_flex().flex_none().px(12).pt(10).pb(2).gap(8)
        .child(searchBox(t, "art-filter", this.artFilter, { right: filtering ? `${shown.length}/${total}` : `${total}`, onClear: (cx) => { this.artFilter.set_value(""); cx.notify(); } }))
        .child(h_flex().flex_wrap().gap(4).children(chips))
        .when(typeChips.length > 0, (e) => e.child(h_flex().flex_wrap().gap(4).items_center()
          .child(div().px(4).flex_none().text_size(11).text_color(t.dim).child("Type"))
          .children(typeChips))))
      .child(v_flex().id("art-scroll").flex_1().min_h(0).overflow_y_scrollbar().pb(8)
        .when(art.failed > 0, (e) => e.child(div().px(14).pt(8).text_size(11).text_color(t.blocked).child(`${art.failed} workflow(s) could not be read.`)))
        .children(rows)
        .when(!shown.length, (e) => e.child(v_flex().p(16).gap(8).items_start()
          .child(div().text_size(12).text_color(t.dim).child("No artifact matches the filters."))
          .child(this.button("clear-art-filters", "Clear filters", (cx) => { this.artFilter.set_value(""); this.artStatus = "all"; this.artType = "all"; cx.notify(); }, t)))));
  }

  render(cx) {
    if (kitOff()) return offView();
    this.ensureContext(cx);
    const t = theme();
    let body;
    if (!this.repo) body = this.error ? this.errorView(t, this.error) : this.message(t, "Looking for a GitHub repository…");
    else if (this.file) body = this.fileView(t);
    else if (this.tab === "artifacts") body = this.artifactsView(t);
    else if (this.tab === "dispatch") body = this.dsp.view(t);
    else body = this.detail ? this.detailView(t) : this.runsView(t);

    return dialogKeys(v_flex().id("ci-dash").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13), this.keys)
      .child(this.header(t, cx))
      .child(body)
      .when(Boolean(this.note), (e) => e.child(div().flex_none().px(12).py(6).border_t(1).border_color(t.border).text_size(11).text_color(t.blocked).truncate().child(this.note)));
  }
}
