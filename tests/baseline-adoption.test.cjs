const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { runInNewContext } = require("node:vm");

const repo = path.resolve(__dirname, "..");
const layout = JSON.parse(fs.readFileSync(path.join(repo, "layouts/glass-insights.json"), "utf8"));
const baseline = JSON.parse(fs.readFileSync(path.join(repo, "sync/baselines/v0.1.21.json"), "utf8"));

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function allNodeIds(node, out = new Set()) {
  if (node?.id) out.add(node.id);
  for (const child of node?.children ?? []) allNodeIds(child, out);
  return out;
}

function normalizedMetadata(option) {
  const out = {
    kind: option.kind,
    label: option.label,
    default: option.default,
  };
  if (option.description !== undefined) out.description = option.description;
  if (option.choices !== undefined) out.choices = option.choices.map((c) => ({ label: c.label, value: c.value }));
  return out;
}

test("glass layout adopts shipped main option metadata and adapted pane_gaps set patches", () => {
  const options = layout.options ?? {};
  assert.deepEqual(Object.keys(options).sort(), Object.keys(baseline.layout.options).sort());
  for (const name of Object.keys(baseline.layout.options)) {
    assert.deepEqual(
      normalizedMetadata(options[name]),
      normalizedMetadata(baseline.layout.options[name]),
      `option ${name} metadata matches shipped main`,
    );
  }
  const ids = allNodeIds(layout);
  for (const [value, patch] of Object.entries(options.pane_gaps.set)) {
    for (const target of Object.keys(patch)) {
      assert.ok(ids.has(target), `pane_gaps.set.${value} targets existing glass node ${target}`);
    }
  }
  assert.ok(ids.has("work-body") && ids.has("main"));
  assert.equal(options.pane_gaps.set["4"]["main"].content.pane.gap, 4);
  assert.equal(options.pane_gaps.set["8"]["work-body"].gap, 8);
  assert.equal(options.pane_gaps.set["12"]["main"].content.pane.gap, 12);
  // Only pane_gaps carries set patches; other options use metadata + mod behavior.
  for (const name of ["sidebar_button", "space_marks", "helpers"]) {
    assert.equal(options[name].set, undefined);
  }
});

test("glass layout adopts schema fields and safe layout preview", () => {
  const main = findNode(layout, "main");
  assert.equal(main.content.pane.veil, 0.15);
  assert.equal(main.content.pane.focus_lone, false);
  assert.equal(main.content.pane.header.program_background, true);
  assert.ok(Array.isArray(main.content.pane.corners?.radii) && main.content.pane.corners.radii.length === 4);
  assert.equal(layout.preview, "layouts/glass-insights.svg");
  const svg = fs.readFileSync(path.join(repo, layout.preview), "utf8");
  assert.match(svg, /^<svg /);
  assert.ok(svg.includes("<rect"));
  assert.ok(!/(?:href|src)\s*=\s*["']https?:|url\(["']?https?:/i.test(svg), "preview SVG uses no remote assets");
  const requirements = JSON.parse(fs.readFileSync(path.join(repo, "requirements.json"), "utf8"));
  assert.ok(requirements.herdrApp.minVersion >= "0.1.19", "layout options require Herdr 0.1.19 or newer");
});

// A small chainable view stub for executing the brand and pane-header modules.
function chain() {
  const rawNodes = new WeakMap();
  function make(kind = "div") {
    const node = { kind, idVal: null, text: [], kids: [], props: {}, handlers: {}, style: {} };
    const styleProxy = new Proxy({}, {
      get(_target, key) {
        if (key === "then") return undefined;
        return () => styleProxy;
      },
    });
    const proxy = new Proxy(node, {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (prop === "id") return (v) => { target.idVal = v; return proxy; };
        if (prop === "child") return (c) => {
          if (typeof c === "string" || typeof c === "number") target.text.push(String(c));
          else if (c) target.kids.push(c);
          return proxy;
        };
        if (prop === "children") return (arr) => {
          for (const c of arr ?? []) {
            if (typeof c === "string" || typeof c === "number") target.text.push(String(c));
            else if (c) target.kids.push(c);
          }
          return proxy;
        };
        if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
        if (prop === "hover" || prop === "active") return (fn) => {
          if (typeof fn === "function") fn(styleProxy);
          return proxy;
        };
        if (prop === "on_click" || prop === "on_mouse_down" || prop === "on_mouse_up") {
          return (...args) => {
            target.handlers[prop] = args[args.length - 1];
            return proxy;
          };
        }
        return (...args) => {
          target.props[prop] = args.length <= 1 ? (args[0] ?? true) : args;
          return proxy;
        };
      },
    });
    rawNodes.set(proxy, node);
    return proxy;
  }
  const rawOf = (node) => (node && typeof node === "object" && rawNodes.has(node) ? rawNodes.get(node) : node);
  const findById = (root, id) => {
    const raw = rawOf(root);
    if (!raw || typeof raw !== "object") return null;
    if (raw.idVal === id) return raw;
    for (const child of raw.kids ?? []) {
      const found = findById(child, id);
      if (found) return found;
    }
    return null;
  };
  const texts = (root, out = []) => {
    const raw = rawOf(root);
    if (!raw || typeof raw !== "object") return out;
    for (const t of raw.text ?? []) out.push(t);
    for (const child of raw.kids ?? []) texts(child, out);
    return out;
  };
  return { make, findById, texts };
}

test("brand view honors sidebar_button rail vs hide and remembers the sidebar width", () => {
  const source = fs.readFileSync(path.join(repo, "mods/better-sidebar-rail/views/brand.js"), "utf8")
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];$/gm, "")
    .replace("export class Brand", "class Brand");
  const calls = [];
  const sharedState = new Map();
  let options = { sidebar_button: "rail" };
  const sidebar = { id: "sidebar", size: { px: 268 }, hidden: false };
  const layoutRoot = { id: "root", children: [sidebar] };
  const c = chain();
  const host = {
    div: () => c.make("div"),
    image: () => c.make("image"),
    svg: () => c.make("svg"),
    h_flex: () => c.make("h_flex"),
    theme: () => ({ chrome: "#111", muted: "#999", hover: "#333", foreground: "#eee" }),
    layout: () => layoutRoot,
    layoutOptions: () => options,
    run: (...args) => calls.push(args),
    setShared: (key, value) => sharedState.set(key, value),
    shared: (key) => sharedState.get(key),
    window: () => ({ platform: "linux", fullscreen: false }),
  };
  const brand = runInNewContext(`${source}\nnew Brand()`, host, { filename: "brand.js" });

  let tree = brand.render();
  let toggle = c.findById(tree, "sidebar-toggle");
  assert.ok(toggle, "visible sidebar button exists");
  toggle.handlers.on_click();
  assert.equal(sharedState.get("sidebar.width"), 268);
  assert.ok(calls.some(([cmd, args]) => cmd === "layout.resize" && args.id === "sidebar" && args.px === 47));
  assert.ok(!calls.some(([cmd]) => cmd === "layout.hide"));

  calls.length = 0;
  sidebar.hidden = false;
  sidebar.size = { px: 268 };
  options = { sidebar_button: "hide" };
  tree = brand.render();
  toggle = c.findById(tree, "sidebar-toggle");
  toggle.handlers.on_click();
  assert.ok(calls.some(([cmd, args]) => cmd === "layout.hide" && args.id === "sidebar"));
  assert.ok(!calls.some(([cmd]) => cmd === "layout.resize"));

  calls.length = 0;
  sidebar.hidden = true;
  tree = brand.render();
  toggle = c.findById(tree, "sidebar-toggle");
  toggle.handlers.on_click();
  assert.ok(calls.some(([cmd, args]) => cmd === "layout.show" && args.id === "sidebar"));
  assert.ok(calls.some(([cmd, args]) => cmd === "layout.resize" && args.id === "sidebar" && args.px === 268));
});

test("space marks helper switches between color dots and letter monograms", async () => {
  const marks = await import(pathToFileURL(path.join(repo, "mods/space-folders-next/marks.js")).href);
  assert.equal(marks.markKind(undefined), "color");
  assert.equal(marks.markKind("color"), "color");
  assert.equal(marks.markKind("letter"), "letter");
  const color = marks.avatarSpec("feature-auth", "#78b79e", 18, "color");
  assert.equal(color.kind, "color");
  assert.equal(color.dotSize, 7);
  assert.equal(color.dotColor, "#78b79e");
  const letter = marks.avatarSpec("feature-auth", "#78b79e", 18, "letter");
  assert.equal(letter.kind, "letter");
  assert.equal(letter.glyph, "FA");
  assert.ok(letter.bg !== color.bg);
  const source = fs.readFileSync(path.join(repo, "mods/space-folders-next/main.js"), "utf8");
  assert.match(source, /layoutOptions\(\)\.space_marks/);
  assert.match(source, /avatarSpec\(/);
});

test("better-changes pane header shows folder · branch, program contrast and zoomed badge", () => {
  const source = fs.readFileSync(path.join(repo, "mods/better-changes/views/pane-header.js"), "utf8")
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];$/gm, "")
    .replace("export const paneHeaderMethods =", "const paneHeaderMethods =");
  const c = chain();
  const theme = {
    background: "#111111", foreground: "#eeeeee", muted: "#999999", dim: "#777777",
    hover: "#333333", border: "#222222", blocked: "#ff0000", working: "#00ffff",
    done: "#00ff00", ansi1: "#ff5555", ansi2: "#55ff55", accent: "#00aaff",
  };
  let panesList = [];
  let paneProps = { pane: "p1" };
  const host = {
    div: () => c.make("div"),
    svg: () => c.make("svg"),
    image: () => c.make("image"),
    h_flex: () => c.make("h_flex"),
    panes: () => panesList,
    props: () => paneProps,
    run: () => {},
    theme: () => ({ ...theme }),
    home: () => "/home/user",
    shared: () => undefined,
  };
  const methods = runInNewContext(`${source}\n;paneHeaderMethods`, host, { filename: "pane-header.js" });
  const context = { hovered: false, FullFileButton: () => c.make("full"), paneButton: () => c.make("btn") };
  const pane = {
    pane: "p1", tab: "tb1", cwd: "/home/user/repo", branch: "feat/x",
    program: { name: "shell", shell: true, icon: null },
    status: null, focused: true,
  };
  panesList = [pane, { pane: "p2", tab: "tb1" }, { pane: "p3", tab: "tb1" }];
  pane.zoomed = true;
  let tree = methods.renderPaneHeader.call(context);
  let text = c.texts(tree).join(" | ");
  assert.ok(text.includes("~/repo · feat/x"), text);
  assert.ok(text.includes("Zoomed · 3 panes"), text);
  assert.ok(c.findById(tree, "ph-zoomed-p1"), "zoomed badge has an id");

  // Program background uses contrast ink and skips the default header background.
  panesList = [{ ...pane, zoomed: false, program_background: "#101010" }];
  tree = methods.renderPaneHeader.call(context);
  const rawRoot = c.findById(tree, "pane-head-p1") ?? tree;
  assert.equal(rawRoot.props.bg, undefined, "program-colored header lets the app paint the background");
  const colors = [];
  const visit = (node) => {
    const raw = node && typeof node === "object" ? node : null;
    if (!raw) return;
    if (raw.props?.text_color) colors.push(raw.props.text_color);
    for (const child of raw.kids ?? []) visit(child);
  };
  visit(tree);
  assert.ok(colors.includes("#ffffff"), `expected light ink on dark program background, got ${colors.join(",")}`);
  panesList = [{ ...pane, zoomed: false, program_background: "#ffffff" }];
  tree = methods.renderPaneHeader.call(context);
  const lightColors = [];
  const visitLight = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.props?.text_color) lightColors.push(node.props.text_color);
    for (const child of node.kids ?? []) visitLight(child);
  };
  visitLight(tree);
  assert.ok(lightColors.includes("#000000"), `expected dark ink on light program background, got ${lightColors.join(",")}`);
});

test("better-tabs hidden tab count logic and popup wiring", async () => {
  const meta = await import(pathToFileURL(path.join(repo, "mods/better-tabs/views/tab-meta.js")).href);
  const tabs = ["a", "b", "c", "d"].map((id) => ({ id, name: id, status: null }));
  const widths = new Map([["a", 100], ["b", 100], ["c", 100], ["d", 100]]);
  assert.deepEqual(meta.computeHiddenTabs(tabs, widths, { offset: 100, viewport: 100, gap: 0 }), {
    left: ["a"], right: ["c", "d"],
  });
  assert.deepEqual(meta.computeHiddenTabs(tabs, widths, { offset: 250, viewport: 200, gap: 0 }), {
    left: ["c", "b", "a"], right: [],
  });
  assert.deepEqual(meta.computeHiddenTabs(tabs, new Map(), { offset: 0, viewport: 200 }), { left: [], right: [] });
  assert.deepEqual(meta.computeHiddenTabs(tabs, widths, { offset: 0, viewport: 0 }), { left: [], right: [] });

  const barSource = fs.readFileSync(path.join(repo, "mods/better-tabs/views/tab-bar.js"), "utf8");
  assert.match(barSource, /computeHiddenTabs/);
  assert.match(barSource, /hiddenTabsButton/);
  assert.match(barSource, /`‹ \$\{hiddenIds\.length\}`/);
  assert.match(barSource, /`\$\{hiddenIds\.length\} ›`/);
  assert.match(barSource, /hidden-tab-\$\{tab\.id\}/);
  assert.match(barSource, /openOverlay\(\{\s*mod: "better-tabs",\s*kind: "popup",[\s\S]*?props: \{ hidden: hiddenIds \}/);
  const mainSource = fs.readFileSync(path.join(repo, "mods/better-tabs/main.js"), "utf8");
  assert.match(mainSource, /Array\.isArray\(props\(\)\?\.hidden\)/);
  assert.match(barSource, /restoreSidebarButton/);
  assert.match(barSource, /id\("restore-sidebar"\)/);
  assert.match(barSource, /run\("layout\.show", \{ id: "sidebar" \}\)/);

  const stripped = barSource
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];$/gm, "")
    .replace("export const tabBarMethods =", "const tabBarMethods =");
  const c = chain();
  const opened = [];
  const selected = [];
  const host = {
    div: () => c.make("div"),
    v_flex: () => c.make("v_flex"),
    h_flex: () => c.make("h_flex"),
    svg: () => c.make("svg"),
    image: () => c.make("image"),
    Icon: () => c.make("icon"),
    IconButton: () => c.make("icon-btn"),
    TEXT: { tab: 12.5, menu: 12.8, button: 12 },
    buildTerminalIndex: meta.buildTerminalIndex,
    paneCountBadge: meta.paneCountBadge,
    tabTooltip: meta.tabTooltip,
    theme: () => ({ popover: "#222", foreground: "#eee", hover: "#333", raised: "#444", muted: "#999", working: "#0ff", blocked: "#f00", done: "#0f0" }),
    spaces: () => [{ id: "s1", active: true, tabs: [{ id: "t1", name: "One" }, { id: "t2", name: "Two" }, { id: "t3", name: "Three" }] }],
    panes: () => [],
    terminals: () => [],
    props: () => ({ overlay: "ov" }),
    closeOverlay: (overlay) => opened.push(["close", overlay]),
    run: (...args) => selected.push(args),
    openOverlay: (spec) => opened.push(["open", spec]),
    settings: () => ({ zoom: 1 }),
  };
  const methods = runInNewContext(`${stripped}\n;tabBarMethods`, host, { filename: "tab-bar.js" });
  const t = host.theme();
  const left = methods.hiddenTabsButton("left", ["t2", "t3"], t);
  assert.ok(c.texts(left).includes("‹ 2"));
  c.findById(left, "more-left").handlers.on_click();
  const right = methods.hiddenTabsButton("right", ["t2"], t);
  assert.ok(c.texts(right).includes("1 ›"));
  c.findById(right, "more-right").handlers.on_click();
  assert.equal(opened[0][1].mod, "better-tabs");
  assert.deepEqual([...opened[0][1].props.hidden], ["t2", "t3"]);
  const popup = methods.renderHiddenTabs.call({ tabIcon: () => null }, t, ["t2", "t3"]);
  assert.ok(c.findById(popup, "hidden-tab-t2"));
  assert.ok(c.findById(popup, "hidden-tab-t3"));
  c.findById(popup, "hidden-tab-t2").handlers.on_click();
  assert.ok(selected.some(([cmd, args]) => cmd === "tab.select" && args.id === "t2"));
  assert.ok(opened.some(([kind]) => kind === "close"));
});

test("sidebar button option is shared by the brand, sidebar rail and tui-prefix toggle", () => {
  for (const rel of [
    "mods/better-sidebar-rail/views/brand.js",
    "mods/better-sidebar-rail/views/agents.js",
    "mods/rail-next/views/agents.js",
    "mods/tui-prefix/main.js",
  ]) {
    const source = fs.readFileSync(path.join(repo, rel), "utf8");
    assert.match(source, /layoutOptions\(\)\.sidebar_button/, `${rel} reads sidebar_button`);
    assert.match(source, /layout\.hide/, `${rel} hides the sidebar`);
    assert.match(source, /layout\.resize/, `${rel} resizes the sidebar`);
  }
});
