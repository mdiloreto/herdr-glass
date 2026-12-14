// The Web panel: open a URL or listener beside the agent or in the laptop browser.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { theme, spaces, panes, terminals, focused, exec, run, checking, props, layout, nextCommand, notify, shared, setShared } from "herdr";
import { activeArm, openUrl, isBrowserTerminal, ARMED_KEY, ARM_DURATION_MS } from "./open.js";

const TIMEOUT = 5000;
const HIDDEN = [
  "terminal-browser", "electron", "herdr", "herdr-core", "rapportd", "controlcenter",
  "claude", "agy", "opencode", "opencode.exe", "codex", "basic-memory", "spotify",
];

// lsof truncates names to nine characters and ss to fifteen, so a hidden name also matches its
// prefix, but only one that long: a short name like "c" is its own process.
const hidden = (name) => {
  const n = String(name ?? "").toLowerCase();
  return Boolean(n) && HIDDEN.some((h) => n === h || (n.length >= 9 && h.startsWith(n)));
};

// A local address ("127.0.0.1:3000", "[::1]:3000", "*:3000") as the host a browser reachable
// from this machine would use. Wildcard and loopback listeners are localhost; another address is
// kept, bracketed for IPv6.
function addressOf(addr) {
  const s = String(addr ?? "");
  const cut = s.lastIndexOf(":");
  if (cut < 0) return null;
  const port = Number(s.slice(cut + 1));
  if (!Number.isInteger(port) || port < 1) return null;
  let raw = s.slice(0, cut);
  const bracketed = raw.startsWith("[") && raw.endsWith("]");
  if (bracketed) raw = raw.slice(1, -1);
  raw = raw.replace(/%.*$/, "");
  const local = /^(?:\*|0\.0\.0\.0|::|::1|127(?:\.\d{1,3}){3})$/i.test(raw);
  const host = local ? "localhost" : (bracketed || raw.includes(":") ? `[${raw}]` : raw);
  return { port, host };
}

// A port a hidden process holds stays hidden, whatever helper shares its socket. A port bound on
// a loopback and another address is shown as localhost.
function onePerPort(rows) {
  const skip = new Set(rows.filter((r) => hidden(r.name)).map((r) => r.port));
  const byPort = new Map();
  for (const { port, name, host } of rows) {
    if (skip.has(port)) continue;
    const seen = byPort.get(port);
    if (!seen || (seen.host !== "localhost" && host === "localhost")) byPort.set(port, { port, name: String(name), host });
  }
  return [...byPort.values()].sort((a, b) => a.port - b.port);
}

function parseLsof(out) {
  const rows = [];
  let name = "";
  for (const line of out.split(/\r?\n/)) {
    if (!line) continue;
    if (line[0] === "c") name = line.slice(1);
    else if (line[0] === "n") {
      const addr = addressOf(line.slice(1));
      if (addr) rows.push({ name, ...addr });
    }
  }
  return rows;
}

// Only rows with a process of the user's: a socket another user owns has no users:(...) here.
function parseSs(out) {
  const rows = [];
  for (const line of out.split(/\r?\n/)) {
    const [endpoints, users = ""] = line.split("users:");
    const local = endpoints.trim().split(/\s+/).at(-2);
    const addr = addressOf(local);
    if (addr) {
      for (const [, name] of users.matchAll(/\("([^"]+)",pid=\d+/g)) rows.push({ name, ...addr });
    }
  }
  return rows;
}

async function listeningPorts(machine) {
  const opts = machine === null ? { timeout: TIMEOUT } : { on: machine, timeout: TIMEOUT };
  const lsof = ["lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"], parseLsof];
  const ss = ["ss", ["-Hltnp"], parseSs];
  const errors = [];
  for (const [command, args, parse] of machine === null ? [lsof, ss] : [ss, lsof]) {
    try {
      const { code, stdout = "", stderr = "" } = await exec(command, args, opts);
      // lsof also exits 1 with no output when nothing matches.
      if (code === 0 || (command === "lsof" && code === 1 && (stdout.trim() || !stderr.trim()))) {
        return onePerPort(parse(stdout));
      }
      errors.push(stderr.trim() || `exit code ${code}`);
    } catch (err) {
      errors.push(String(err?.message ?? err));
    }
  }
  throw new Error(`Couldn't list listening ports (ss or lsof): ${errors.join("; ")}`);
}

function targetKey({ machine, tab, space }) {
  return JSON.stringify([machine, tab, space]);
}

function expireArm(cx, until, delay) {
  cx.timer.after(delay, () => {
    const value = shared(ARMED_KEY);
    if ((typeof value === "number" ? value : value?.until) === until) setShared(ARMED_KEY, 0);
  });
}

function findBlock(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findBlock(child, id);
    if (found) return found;
  }
  return null;
}

export default class WebBrowser extends View {
  init(_props, cx) {
    this.isDaemon = Boolean(props()?.daemon);
    if (this.isDaemon) {
      this.rightClickApplied = new Set();
      if (!checking()) {
        const arm = activeArm();
        if (arm) expireArm(cx, arm.until, Math.max(1, arm.until - Date.now()));
        cx.spawn(async (cx) => {
          for (;;) {
            const c = await nextCommand();
            if (!c) continue;
            try {
              if (c === "arm" || c === "arm-terminal" || c === "arm-laptop") {
                const until = Date.now() + ARM_DURATION_MS;
                const laptop = c === "arm-laptop";
                setShared(ARMED_KEY, laptop ? { mode: "laptop", until } : until);
                expireArm(cx, until, ARM_DURATION_MS);
                notify({ title: "Web", body: `Next link opens on ${laptop ? "Laptop" : "Terminal"} (30s)`, level: "info" });
              }
            } catch (err) {
              console.log(`web-browser: command "${c}" failed: ${err?.stack ?? err}`);
            }
            cx.notify();
          }
        });
      }
      return;
    }
    this.url = InputState.new({ placeholder: "URL or port: 3000, localhost:5173, example.com" });
    this.url.on("change", () => {
      this.inputKey = targetKey(this.target());
    });
    this.url.on("submit", (_e, cx) => this.open(this.url.value(), "terminal", this.target(), cx));
    this.ports = [];
    this.error = null;
    this.loading = true;
    this.key = null;
    this.request = 0;
    this.closed = false;
    if (!checking()) {
      cx.spawn(async (cx) => {
        while (!this.closed) {
          const command = await nextCommand();
          if (this.closed || command !== "open-laptop") continue;
          const root = layout();
          const stack = findBlock(root, "panel-body");
          if (findBlock(root, "panel")?.hidden || (stack && stack.active !== "web")) continue;
          const target = this.target();
          if (this.key && this.inputKey === targetKey(target)) this.open(this.url.value(), "laptop", target, cx);
        }
      });
    }
  }

  close() {
    this.closed = true;
  }

  // The focused tab, its space's machine, and the tab's terminal to split beside. With the panel
  // focused there is no focused pane, only the tab.
  target() {
    const f = focused();
    const allSpaces = spaces();
    const space = allSpaces.find((s) => s.id === f?.space) ?? allSpaces.find((s) => s.active);
    const all = panes();
    const tab = f?.tab ?? space?.tabs?.find((t) => t.active)?.id ?? null;
    const pane = f?.pane ? all.find((p) => p.pane === f.pane && p.tab === tab) : null;
    const term = pane?.terminal ? pane : (all.find((p) => p.tab === tab && p.terminal) ?? null);
    return { machine: space?.machine ?? null, space: space?.id ?? null, pane: term?.pane ?? null, tab };
  }

  open(url, mode, target, cx) {
    if (!url.trim()) return;
    const key = targetKey(target);
    const current = () => !this.closed && targetKey(this.target()) === key;
    if (!current()) return;
    cx.spawn((cx) => openUrl({ url, mode, ...target, current, cx }));
  }

  refresh(cx, target = this.target()) {
    const key = targetKey(target);
    if (this.key !== key) this.ports = [];
    this.key = key;
    // A check renders the panel once: no port query, which would outlive it.
    if (checking()) return void (this.loading = false);
    const request = ++this.request;
    this.loading = true;
    this.error = null;
    cx.spawn(async (cx) => {
      let ports = [], error = null;
      try {
        ports = await listeningPorts(target.machine);
      } catch (e) {
        error = String(e?.message ?? e);
      }
      if (request !== this.request || targetKey(this.target()) !== key) return;
      this.ports = ports;
      this.error = error;
      this.loading = false;
      cx.notify();
    });
  }

  syncBrowserRightClick() {
    const allTerminals = terminals() ?? [];
    const allPanes = panes() ?? [];
    const present = new Set(allTerminals.map((t) => t?.address).filter(Boolean));
    for (const addr of this.rightClickApplied) {
      if (!present.has(addr)) this.rightClickApplied.delete(addr);
    }
    const mounted = new Set(allPanes.map((p) => p?.terminal).filter(Boolean));
    for (const t of allTerminals) {
      if (!t?.address || t.state === "finished" || !mounted.has(t.address) ||
          !isBrowserTerminal(t) || this.rightClickApplied.has(t.address)) continue;
      try {
        run("terminal.right_click", { to: "program", terminal: t.address });
        this.rightClickApplied.add(t.address);
      } catch (err) {
        console.log(`web-browser: terminal.right_click failed for ${t.address}: ${err?.stack ?? err}`);
      }
    }
  }

  render(cx) {
    if (this.isDaemon) {
      if (!checking()) this.syncBrowserRightClick();
      return div().id("web-browser-daemon").size(0);
    }
    const t = theme();
    const target = this.target();
    if (targetKey(target) !== this.key) this.refresh(cx, target);
    const { machine } = target;
    const name = machine ?? "This computer";
    const arm = activeArm();
    const actions = (id, url) => ["Terminal", "Laptop"].map((label) =>
      div().id(`${id}-${label.toLowerCase()}`).flex_none().px(5).py(3).rounded(5)
        .border_1().border_color(t.border).text_size(11).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          const current = this.target();
          if (targetKey(current) === targetKey(target)) this.open(url(), label.toLowerCase(), current, cx);
        })
        .child(label));

    const body = this.error
      ? div().px(14).py(6).text_size(11.5).text_color(t.dim).child(this.error)
      : this.loading && !this.ports.length
        ? div().px(14).py(6).text_size(12).text_color(t.dim).child("Loading…")
        : !this.ports.length
          ? div().px(14).py(6).text_size(12).text_color(t.dim).child(`No listening ports on ${name}`)
          : v_flex().id("web-ports").flex_1().min_h(0).p(6).gap(1).overflow_y_scrollbar()
            .children(this.ports.map(({ port, name: proc, host }) =>
              h_flex().id(`web-port-${port}`).h(30).px(6).gap(4).items_center().rounded(7)
                .child(div().flex_none().font_semibold().child(`:${port}`))
                .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(proc))
                .when(host !== "localhost", (el) => el.child(
                  div().min_w(0).truncate().text_size(11).text_color(t.dim).child(host)))
                .children(actions(`web-port-${port}`, () => `http://${host}:${port}/`))));

    return v_flex().id("web-browser").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background)
      .border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Web"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim).child(name))
        .child(div().id("web-refresh").flex_none().px(4).rounded(5).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.refresh(cx))
          .child("↻")))
      .child(h_flex().id("web-url").flex_none().mx(8).mt(8).h(32).gap(4).items_center()
        .child(div().flex_1().min_w(0).h_full().px(6).flex().items_center().rounded(8)
          .border_1().border_color(t.border).cursor_text()
          .child(Input.new(this.url).flex_1().min_w(0).h_full().text_size(12.5).text_color(t.foreground)))
        .children(actions("web-url", () => this.url.value())))
      .when(arm, (el) => el.child(div().id("web-armed").px(12).pt(6).text_size(11).text_color(t.accent)
        .child(`Next link: ${arm.mode === "laptop" ? "Laptop" : "Terminal"} · armed for up to 30s`)))
      .child(div().px(12).pt(10).pb(4).text_size(11).font_semibold().text_color(t.dim).child("Listening ports"))
      .child(body);
  }
}
