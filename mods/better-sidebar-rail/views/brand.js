// The sidebar's top brand row: logo, search, and the visible sidebar button.
// The button honors layoutOptions().sidebar_button: "hide" hides the sidebar
// while remembering its width, "rail" folds it to the compact rail width.
import { div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { layout, layoutOptions, run, setShared, shared, theme, window } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

function toggleSidebar() {
  const sidebar = find(layout(), "sidebar");
  if (!sidebar) return;
  const width = sidebar.size?.px;
  const expanded = typeof width === "number" && width >= 160;
  const mode = layoutOptions().sidebar_button === "hide" ? "hide" : "rail";
  if (!sidebar.hidden && expanded) {
    setShared("sidebar.width", width);
    setShared("sidebar.collapsed", true);
    if (mode === "hide") run("layout.hide", { id: "sidebar" });
    else run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : 47 });
    return;
  }
  if (expanded) setShared("sidebar.width", width);
  setShared("sidebar.collapsed", false);
  if (sidebar.hidden) run("layout.show", { id: "sidebar" });
  run("layout.resize", {
    id: "sidebar",
    px: sidebar.hidden || narrow() ? (shared("sidebar.width") ?? 268) : 47,
  });
}

export class Brand {
  init() {}

  button(t, id, label, action, icon) {
    return div()
      .id(id)
      .size(26)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(6)
      .text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(action)
      .tooltip(label)
      .accessibility_label(label)
      .child(icon);
  }

  render() {
    const t = theme();
    const collapsed = narrow();
    const sidebar = find(layout(), "sidebar");
    const hideMode = layoutOptions().sidebar_button === "hide";
    const label = sidebar?.hidden ? "Show sidebar" : hideMode ? "Hide sidebar" : "Fold sidebar";
    const w = window();
    return h_flex()
      .id("brand")
      .size_full()
      .bg(t.chrome)
      .pl(collapsed ? 6 : 14)
      .pr(10)
      .gap(4)
      .items_center()
      .text_size(13.5)
      .when(w?.platform === "macos" && !w?.fullscreen && !collapsed, (el) => el.pl(76))
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .flex_1()
            .gap(8)
            .items_center()
            .child(image("frame/welcome/herdr.png").size(20).rounded(5))
            .child(div().font_semibold().text_color(t.foreground).child("Herdr")),
        ),
      )
      .when(!collapsed, (el) =>
        el.child(this.button(t, "search", "Search or run", () => run("app.palette"), svg("mods/workspace-chrome/search.svg").size(15))),
      )
      // On the macOS rail the traffic lights fill the row; the agents list unfolds it.
      .when(!(collapsed && w?.platform === "macos"), (el) =>
        el.child(this.button(t, "sidebar-toggle", label, toggleSidebar, svg("mods/workspace-chrome/sidebar.svg").size(15))),
      );
  }
}
