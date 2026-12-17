// The bar: one line of tabs that scrolls sideways, the + after them, then the toolbar and ⋮.
import { div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { spaces, panes, terminals, run, openOverlay, closeOverlay, props, theme, window, shared, layout, settings } from "herdr";
import { find } from "../actions/engine.js";
import { TEXT, Icon, IconButton, DropLine } from "./ui.js";
import { buildTerminalIndex, computeHiddenTabs, paneCountBadge, tabTooltip } from "./tab-meta.js";

const CHAR_WIDTH = 8; // Roughly, to size the drag preview.
const TAB_HEIGHT = 29;
const TAB_GAP = 6; // Wide enough for the drop line to stand clear of both tabs.
const BAR_HEIGHT = 42;
const BAR_PADDING = BAR_HEIGHT - TAB_HEIGHT;

function findLayoutNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findLayoutNode(child, id);
    if (found) return found;
  }
  return null;
}

const contains = (bounds, point) =>
  bounds &&
  point.x >= bounds.x &&
  point.x <= bounds.x + bounds.width &&
  point.y >= bounds.y &&
  point.y <= bounds.y + bounds.height;

export const tabBarMethods = {
  // A small button that ignores the click a drag's release can leave behind.
  simple(id, content, label, action) {
    return IconButton({
      id,
      content,
      label,
      onClick: (event, cx) => {
        if (!(Date.now() < this.ignoreClickUntil)) action(event, cx);
      },
    });
  },

  tabIcon(tab, ps, t) {
    const mine = ps.filter((p) => p.tab === tab.id);
    const program = (mine.find((p) => p.program?.agent) ?? mine[0])?.program;
    if (program?.icon) {
      return program.tint
        ? svg(program.icon).size(14).text_color(t.muted)
        : image(program.icon).size(14);
    }
    // Mod panes carry no program, but a mod may publish an icon for itself.
    const modIcon = shared("mod-icons")?.[mine.find((p) => p.mod)?.mod];
    return modIcon ? svg(modIcon).size(14).text_color(t.muted) : null;
  },

  tabItem(tab, space, ps, termMap, t) {
    const icon = this.tabIcon(tab, ps, t);
    const mine = ps.filter((pane) => pane.tab === tab.id);
    const count = paneCountBadge(mine);
    const drag = this.tabDrag;
    return h_flex()
      .id(`tab-${tab.id}`)
      .relative()
      .h(TAB_HEIGHT)
      .px(10)
      .gap(7)
      .rounded(7)
      .items_center()
      .flex_none()
      .text_size(TEXT.tab)
      .border(1)
      .border_color(tab.active ? t.border : t.chrome)
      .bg(tab.active ? t.raised : t.chrome)
      .text_color(tab.active ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover))
      .on_size_change((size, cx) => {
        if (!this.tabWidths) this.tabWidths = new Map();
        this.tabWidths.set(tab.id, size.width / (settings().zoom || 1));
        if (tab.active && this.tabScroll?.scroll_to_item) this.tabScroll.scroll_to_item(this.shownIndex ?? 0);
        cx.notify();
      })
      .when(drag?.active && drag.id === tab.id, (el) => el.opacity(0.35))
      .on_mouse_down("left", (event, cx) => this.beginTabDrag(tab, event, cx))
      .on_mouse_move((event, cx) => this.hoverTab(tab, event, cx))
      .on_mouse_up("left", (event, cx) => this.finishTabDrag(tab, event, cx))
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        this.cancelDrags(cx);
        openOverlay({
          mod: "menu",
          kind: "popup",
          width: 200,
          props: { tab: "tab", target: { id: tab.id, space: space.id } },
        });
      })
      .when(Boolean(icon), (el) => el.child(icon))
      .child(
        div()
          .max_w(this.settings.tabs.max_width)
          .truncate()
          .tooltip(tabTooltip(tab, mine, termMap, space))
          .child(tab.zoomed ? `${tab.name} Z` : tab.name),
      )
      .when(Boolean(count), (el) =>
        el.child(
          div()
            .flex_none()
            .px(5)
            .rounded(4)
            .bg(t.raised)
            .text_size(10)
            .text_color(t.muted)
            .child(count),
        ),
      )
      .when(tab.status === "working", (el) =>
        el.child(Icon("spinner", 12).text_color(t.working).spin(900)),
      )
      .when(["blocked", "done"].includes(tab.status), (el) =>
        el.child(div().size(6).rounded(3).bg(t[tab.status])),
      )
      .when(tab.active, (el) => el.child(this.closeTabButton(tab)))
      .when(drag?.active && drag.target?.id === tab.id, (el) =>
        el.child(DropLine(drag.target.after)),
      );
  },

  closeTabButton(tab) {
    return this.simple(`close-${tab.id}`, Icon("close", 12), "Close tab", (_e, cx) => {
      this.cancelDrags(cx);
      run("tab.close", { id: tab.id });
    }).on_mouse_up("left", (_e, cx) => cx.stop_propagation());
  },

  dragPreview(t) {
    const drag = this.tabDrag?.active ? this.tabDrag : this.actionDrag();
    if (!drag?.active) return null;
    const width = Math.min(
      200,
      Math.max(90, String(drag.label).length * CHAR_WIDTH + (drag.icon ? 52 : 32)),
    );
    const x = drag.point.x - (this.barBounds?.x ?? 0);
    // Offset the preview from the pointer so it cannot cover the drop hitbox.
    const left = x + width + 12 < (this.width ?? 1200) ? x + 12 : Math.max(0, x - width - 12);
    return h_flex()
      .id("drag-preview")
      .absolute()
      .left(left)
      .top(4)
      .h(29)
      .w(width)
      .px(9)
      .gap(5)
      .items_center()
      .rounded(7)
      .border(1)
      .border_color(t.accent)
      .bg(t.raised)
      .text_color(t.foreground)
      .opacity(0.95)
      .when(Boolean(drag.icon), (el) => el.child(Icon(drag.icon)))
      .child(div().min_w(0).truncate().child(drag.label));
  },

  // The bar keeps one height: resizing the layout resizes every terminal under it, and a
  // full-screen program redraws on each. The layout keeps the last height it was given, so
  // the bar sets its own when it loads.
  fixHeight() {
    const node = find(layout(), "tabs-row") ?? find(layout(), "tabs");
    if (node && node.size?.px !== BAR_HEIGHT) run("layout.resize", { id: node.id, px: BAR_HEIGHT });
  },

  // Room for the macOS traffic lights when the sidebar doesn't already clear them.
  leftPadding() {
    const root = layout();
    const w = window();
    if (w?.platform !== "macos" || w.titlebar !== "none" || w.fullscreen || !root?.traffic_lights)
      return 10;
    const sidebar = find(root, "sidebar");
    const lights = (root.traffic_lights[0] + 64) / (settings().zoom || 1);
    return Math.max(10, lights - (sidebar?.hidden ? 0 : (sidebar?.size?.px ?? 0)));
  },

  render() {
    const hiddenIds = props()?.hidden;
    if (Array.isArray(hiddenIds)) return this.renderHiddenTabs(theme(), hiddenIds);
    if (this.config().mode === "overflow") return this.renderOverflow();
    this.dropIfTaken();
    const t = theme();
    const bar = h_flex()
      .id("better-tabs-root")
      .relative()
      .text_size(TEXT.tab)
      .size_full()
      .min_w(0)
      .px(10)
      .pl(this.leftPadding())
      .pt(BAR_PADDING / 2)
      .gap(TAB_GAP)
      .items_start()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .on_size_change((size, cx) => {
        if (this.width !== size.width) {
          this.width = size.width;
          cx.notify();
        }
      })
      .on_mouse_move((event, cx) => this.movePointer(event, cx))
      .on_mouse_down("left", () => this.clearTabDrag())
      .on_mouse_up("left", (_event, cx) => {
        this.commitTabDrag(cx);
        this.finishActionDrag(cx);
      })
      .on_mouse_down_out((_event, cx) => this.cancelDrags(cx))
      .on_hover((hovered, cx) => {
        if (!hovered) this.leaveBar(cx);
      })
      .child(this.renderTabList(t))
      .child(this.renderToolbar(t));
    if (window()?.buttons) bar.children(this.windowButtons());
    const preview = this.dragPreview(t);
    if (preview) bar.child(preview);
    return bar;
  },

  renderTabList(t) {
    const space = spaces().find((s) => s.active);
    const tabs = space?.tabs ?? [];
    const ps = panes();
    const termMap = buildTerminalIndex(terminals());
    const shown = tabs.findIndex((tab) => tab.active);
    this.shownIndex = shown;
    if (shown >= 0 && tabs[shown].id !== this.revealedTab) {
      this.revealedTab = tabs[shown].id;
      this.tabScroll.scroll_to_item(shown);
    }
    if (!this.tabWidths) this.tabWidths = new Map();
    const ids = new Set(tabs.map((tab) => tab.id));
    for (const id of this.tabWidths.keys()) if (!ids.has(id)) this.tabWidths.delete(id);
    const offset = this.tabScroll?.offset?.().x ?? 0;
    const viewport = this.tabScroll?.viewport_size?.().width ?? 0;
    const hidden = computeHiddenTabs(tabs, this.tabWidths, { offset, viewport, gap: TAB_GAP });
    const hiddenLeft = hidden.left.filter((id) => ids.has(id));
    const hiddenRight = hidden.right.filter((id) => ids.has(id));
    return h_flex()
      .flex_1()
      .min_w(0)
      .items_center()
      .gap(TAB_GAP)
      .when(Boolean(findLayoutNode(layout(), "sidebar")?.hidden), (el) => el.child(this.restoreSidebarButton(t)))
      .when(hiddenLeft.length > 0, (el) => el.child(this.hiddenTabsButton("left", hiddenLeft, t)))
      .child(
        h_flex()
          .id("tab-scroll")
          .min_w(0)
          .px(4) // Room inside the scroll area for the drop line beside the first and last tab.
          .overflow_x_scroll()
          .track_scroll(this.tabScroll)
          .items_center()
          .gap(TAB_GAP)
          .on_scroll_wheel((_event, cx) => {
            if (cx?.timer?.after) cx.timer.after(16, () => cx.notify());
            else cx.notify();
          })
          .children(tabs.map((tab) => this.tabItem(tab, space, ps, termMap, t))),
      )
      .when(hiddenRight.length > 0, (el) => el.child(this.hiddenTabsButton("right", hiddenRight, t)))
      .child(this.newTabButton(tabs));
  },

  restoreSidebarButton(t) {
    return h_flex()
      .id("restore-sidebar")
      .h(28)
      .flex_none()
      .px(7)
      .items_center()
      .justify_center()
      .rounded(6)
      .text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label("Show sidebar")
      .tooltip("Show sidebar")
      .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
      .on_click(() => {
        run("layout.show", { id: "sidebar" });
        run("layout.resize", { id: "sidebar", px: shared("sidebar.width") ?? 268 });
      })
      .child(svg("mods/workspace-chrome/sidebar.svg").size(15));
  },

  hiddenTabsButton(side, hiddenIds, t) {
    return h_flex()
      .id(`more-${side}`)
      .h(22)
      .self_end()
      .flex_none()
      .px(7)
      .items_center()
      .rounded(11)
      .bg(t.raised)
      .text_color(t.muted)
      .text_size(11.5)
      .font_medium()
      .accessibility_label(`${hiddenIds.length} more tabs`)
      .tooltip(`${hiddenIds.length} more`)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
      .on_click(() =>
        openOverlay({
          mod: "better-tabs",
          kind: "popup",
          width: 220,
          height: Math.min(310, hiddenIds.length * 31 + 10),
          props: { hidden: hiddenIds },
        }),
      )
      .child(side === "left" ? `‹ ${hiddenIds.length}` : `${hiddenIds.length} ›`);
  },

  renderHiddenTabs(t, hiddenIds) {
    const space = spaces().find((s) => s.active);
    const allTabs = space?.tabs ?? [];
    const ps = panes();
    const termMap = buildTerminalIndex(terminals());
    const tabs = hiddenIds.map((id) => allTabs.find((tab) => tab.id === id)).filter(Boolean);
    const close = () => closeOverlay(props().overlay);
    return v_flex()
      .id("hidden-tabs")
      .w_full()
      .min_h(0)
      .p(5)
      .bg(t.popover)
      .text_size(TEXT.menu)
      .when(tabs.length > 9, (el) => el.h(300).overflow_y_scrollbar().mode("hover"))
      .children(
        tabs.map((tab) => {
          const icon = this.tabIcon(tab, ps, t);
          return h_flex()
            .id(`hidden-tab-${tab.id}`)
            .h(31)
            .px(8)
            .gap(9)
            .rounded(7)
            .items_center()
            .flex_none()
            .text_color(t.foreground)
            .hover((s) => s.bg(t.hover))
            .cursor_pointer()
            .on_click(() => {
              close();
              run("tab.select", { id: tab.id });
            })
            .when(Boolean(icon), (el) => el.child(icon))
            .child(div().flex_1().min_w(0).truncate().child(tab.zoomed ? `${tab.name} Z` : tab.name))
            .when(tab.status === "working", (el) =>
              el.child(Icon("spinner", 12).text_color(t.working).spin(900)),
            )
            .when(["blocked", "done"].includes(tab.status), (el) =>
              el.child(div().size(6).rounded(3).flex_none().bg(t[tab.status])),
            );
        }),
      );
  },

  // Dropping a tab on the + puts it last.
  newTabButton(tabs) {
    const asLast = (event) => ({ ...event, local_position: { x: Infinity } });
    return this.simple("tab-new", Icon("plus", 14), "New tab", () =>
      openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 }),
    )
      .on_mouse_move((event, cx) => {
        if (tabs.length) this.hoverTab(tabs.at(-1), asLast(event), cx);
      })
      .on_mouse_up("left", (event, cx) => {
        if (this.tabDrag && tabs.length) this.finishTabDrag(tabs.at(-1), asLast(event), cx);
      });
  },

  renderToolbar(t) {
    const { visible, overflow } = this.toolbar();
    const toolbar = h_flex()
      .id("action-toolbar")
      .h(TAB_HEIGHT)
      .gap(TAB_GAP)
      .items_center()
      .flex_none()
      .on_mouse_move((event, cx) => {
        const drag = this.actionDrag();
        if (!drag || contains(drag.target?.bounds, event.position ?? drag.point)) return;
        this.moveActionDrag(event, cx, {
          kind: "toolbar",
          id: visible.at(-1)?.id ?? null,
          after: true,
          bounds: event.bounds,
        });
      })
      .on_hover((hovered, cx) => {
        if (!hovered && this.actionDrag()?.target) this.moveActionDrag({}, cx, null);
      });
    let group;
    for (const entry of visible) {
      if (group !== undefined && entry.group !== group)
        toolbar.child(div().w(1).h(16).mx(4).bg(t.border));
      group = entry.group;
      toolbar.child(this.actionButton(entry));
    }
    return toolbar.child(this.moreButton(overflow, t));
  },

  // The ⋮: lists hidden actions, and takes a dragged action to hide it.
  moreButton(overflow, t) {
    const drag = this.actionDrag();
    return this.simple(
      "actions-more",
      Icon("more-vertical", 16),
      "More actions · drop a toolbar action here to hide it",
      () => this.openActions(overflow),
    )
      .when(drag?.active && drag.target?.kind === "overflow", (el) =>
        el.bg(t.selected).border(1).border_color(t.accent),
      )
      .on_mouse_down("left", (event, cx) => {
        cx.stop_propagation();
        this.moreBounds = event.bounds ?? this.moreBounds;
      })
      .on_mouse_move((event, cx) => {
        this.moreBounds = event.bounds ?? this.moreBounds;
        this.moveActionDrag(event, cx, { kind: "overflow", bounds: event.bounds });
      })
      .on_mouse_up("left", (_event, cx) => {
        cx.stop_propagation();
        this.finishActionDrag(cx);
      });
  },

  // Windows and Linux draw their own window controls.
  windowButtons() {
    const w = window();
    const windows = w.platform === "windows";
    return [
      this.simple("minimize", windows ? Icon("win-min", 16) : "−", "Minimize", () =>
        run("window.minimize"),
      ),
      this.simple(
        "maximize",
        windows ? Icon(w.maximized ? "win-restore" : "win-max", 16) : "□",
        "Maximize",
        () => run("window.maximize"),
      ),
      this.simple("close-window", Icon("close", 13), "Close window", () => run("window.close")),
    ];
  },
};
