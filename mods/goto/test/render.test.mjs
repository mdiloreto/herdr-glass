// Plain node, no dependencies: node mods/goto/test/render.test.mjs
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// The world the index reads: panes, tabs, spaces, terminals and shared state.
const sharedMap = {};
const spacesList = [{ id: "s1", name: "Work", tabs: [{ id: "t1", name: "Tab one", named: true }] }];
const panesList = [{ pane: "p1", tab: "t1", terminal: "term1" }];
const terminalsList = [{ address: "term1", labels: {} }];
let panesCalls = 0;
const themeStub = { selected: "#s", foreground: "#f", accent: "#a", muted: "#m", dim: "#d", border: "#b", popover: "#p", hover: "#h", blocked: "#r", idle: "#i", done: "#t", working: "#w" };
const host = {
  spaces: () => spacesList,
  panes: () => { panesCalls += 1; return panesList; },
  terminals: () => terminalsList,
  home: () => "/home/me",
  focused: () => null,
  shared: (key) => sharedMap[key],
  setShared: (key, value) => { sharedMap[key] = value; },
  checking: () => false,
  theme: () => themeStub,
  props: () => ({}),
  run: () => {},
  hc: async () => ({ code: 1, stdout: "", stderr: "" }),
  closeOverlay: () => {},
  openOverlay: () => {},
  nextCommand: async () => "x",
  notify: () => {},
  exec: async () => ({ code: 1, stdout: "", stderr: "" }),
  settings: () => ({ zoom: 1, font_family: "F" }),
  agents: () => [],
  layout: () => null,
  machines: () => [],
};
globalThis.gotoRenderHost = host;

const HERDR_NAMES = ["theme", "run", "hc", "closeOverlay", "openOverlay", "nextCommand", "notify", "props", "focused", "shared", "setShared", "settings", "exec", "panes", "spaces", "terminals", "checking", "agents", "layout", "machines", "home"];
const herdrSource = HERDR_NAMES.map((n) => `export const ${n} = (...a) => globalThis.gotoRenderHost.${n}(...a);`).join("\n");

// gpui builders are a Proxy over a function: every property and call returns the same proxy.
const proxySource = "const proxy = new Proxy(function () {}, { get: (t, p) => proxy, apply: () => proxy });";
const gpuiKitSource = proxySource + `
export class View {
  constructor(props, cx) { this.init(props, cx); }
}
export const div = proxy;
export const svg = proxy;
export const image = proxy;
`;
// InputState is a stub: new(), on() keeping the handler, value(), set_value(), focus().
const gpuiBaseSource = proxySource + `
export class InputState {
  constructor(opts) { this.text = opts?.placeholder ?? ""; this.handlers = {}; }
  static new(opts) { return new InputState(opts); }
  on(event, fn) { (this.handlers[event] ??= []).push(fn); return this; }
  value() { return this.text; }
  set_value(v) { this.text = v; return this; }
  focus() {}
}
export const h_flex = proxy;
export const v_flex = proxy;
export const Input = proxy;
`;

const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "herdr") return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(herdrSource) };
    if (specifier === "gpui-kit") return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(gpuiKitSource) };
    if (specifier === "gpui-base") return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(gpuiBaseSource) };
    return next(specifier, context);
  },
});

const { default: Goto } = await import("../main.js");
hook.deregister();

const cx = {
  notifyCount: 0,
  notify() { cx.notifyCount += 1; },
  sleep: async () => {},
  timer: { every() {} },
  tasks: [],
  spawn(fn) { const p = fn(cx); cx.tasks.push(p); return p; },
};
const settle = async () => {
  const tasks = cx.tasks.splice(0, cx.tasks.length);
  for (const task of tasks) await task;
};

// After init, the first render(cx) already has the pane in view.rows, and calls panes() zero times while render runs.
{
  const view = new Goto({}, cx);
  await settle(cx);
  const calls = panesCalls;
  view.render(cx);
  assert.equal(panesCalls, calls, "render must not read panes()");
  assert.ok(view.rows.some((it) => it.id === "pane:p1"));
}

// With nothing changed, settling the tasks causes no notify.
{
  const view = new Goto({}, cx);
  await settle(cx);
  const before = cx.notifyCount;
  view.render(cx);
  await settle(cx);
  assert.equal(cx.notifyCount, before);
}

// After the pane list changes: render + settle gives exactly one notify, the next render shows the new pane,
// and settling again adds no notify.
{
  const view = new Goto({}, cx);
  await settle(cx);
  const before = cx.notifyCount;
  panesList.push({ pane: "p2", tab: "t1", terminal: "term2" });
  terminalsList.push({ address: "term2", labels: {} });
  view.render(cx);
  await settle(cx);
  assert.equal(cx.notifyCount, before + 1);
  view.render(cx);
  assert.ok(view.rows.some((it) => it.id === "pane:p2"));
  const after = cx.notifyCount;
  await settle(cx);
  assert.equal(cx.notifyCount, after);
}

// Typing then render lists only the match, with zero panes() calls while render runs.
{
  const view = new Goto({}, cx);
  await settle(cx);
  const calls = panesCalls;
  view.input.set_value("@term1");
  for (const fn of view.input.handlers.change) fn(null, cx);
  view.render(cx);
  assert.equal(panesCalls, calls, "render must not read panes()");
  assert.deepEqual(view.rows.map((it) => it.id), ["pane:p1"]);
  await settle(cx);
}

// Two render(cx) calls before the tasks settle start one refresh, not two.
{
  const view = new Goto({}, cx);
  await settle(cx);
  view.render(cx);
  view.render(cx);
  assert.equal(cx.tasks.length, 1);
  await settle(cx);
  assert.equal(cx.tasks.length, 0);
}

// A refresh that settles after await view.close() neither reads panes() nor notifies.
{
  const view = new Goto({}, cx);
  await settle(cx);
  const calls = panesCalls;
  const before = cx.notifyCount;
  view.render(cx);
  await view.close();
  await settle(cx);
  assert.equal(panesCalls, calls);
  assert.equal(cx.notifyCount, before);
}

// Typing ranks in its own event: the render after it reuses that result.
{
  const view = new Goto({}, cx);
  await settle(cx);
  view.input.set_value("term1");
  for (const fn of view.input.handlers.change) fn(null, cx);
  const ranked = view.built;
  assert.equal(ranked.q, "term1");
  view.render(cx);
  assert.equal(view.built, ranked);
  await settle(cx);
}

// With a query typed, a live change is ranked by the refresh, and the render after it reuses that result.
{
  const view = new Goto({}, cx);
  await settle(cx);
  view.input.set_value("term");
  for (const fn of view.input.handlers.change) fn(null, cx);
  view.render(cx);
  panesList.push({ pane: "p3", tab: "t1", terminal: "term3" });
  await settle(cx);
  const ranked = view.built;
  assert.equal(view.builtIndex, view.index);
  view.render(cx);
  assert.equal(view.built, ranked);
  assert.ok(view.rows.some((it) => it.id === "pane:p3"));
  await settle(cx);
}
