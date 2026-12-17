// The header row above each pane, as Herdr's own `pane` mod draws it, with one
// addition: a Better Changes diff shows the file instead of the mod's name.
// A layout turns it on with { "header": { "content": { "mod": "better-changes" } } }.
import { div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, props, run, theme, home, shared } from "herdr";

function programIcon(program, size, color) {
  if (!program?.icon) return null;
  if (program.tint) return svg(program.icon).size(size).flex_none().text_color(color);
  return image(program.icon).w(size).h(size).flex_none();
}

function shortFolder(cwd) {
  if (!cwd) return "";
  const homeFolder = home();
  if (cwd === homeFolder) return "~";
  return cwd.startsWith(`${homeFolder}/`) ? `~${cwd.slice(homeFolder.length)}` : cwd;
}

// A program-colored header paints its own solid background; choose the ink
// that reads on it, matching upstream sheet-pane contrast rules.
function programInk(base, background) {
  if (!/^#[0-9a-f]{6}$/i.test(background ?? "")) return base;
  const rgb = [1, 3, 5].map((i) => parseInt(background.slice(i, i + 2), 16));
  const linear = (channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
  const black = (light + 0.05) / 0.05;
  const white = 1.05 / (light + 0.05);
  const ink = black >= white ? 0 : 255;
  const mix = (weight) =>
    "#" + rgb.map((channel) =>
      Math.round(channel + (ink - channel) * weight).toString(16).padStart(2, "0"),
    ).join("");
  const foreground = mix(1);
  return {
    ...base,
    foreground,
    muted: foreground,
    dim: mix(0.78),
    hover: mix(0.12),
    accent: foreground,
    working: foreground,
    blocked: foreground,
    done: foreground,
  };
}

export const paneHeaderMethods = {
  paneButton(t, id, icon, command, args) {
    return div()
      .id(id)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/better-changes/icons/${icon}.svg`).size(14));
  },

  renderPaneHeader() {
    const base = theme();
    const allPanes = panes();
    const p = allPanes.find((candidate) => candidate.pane === props()?.pane);
    if (!p) return div();
    const background = p.program_background;
    const t = background ? programInk(base, background) : base;

    const isProgram = p.program?.agent || p.program?.shell;
    const name = (isProgram && p.program.name) || p.title || p.program?.name || "shell";
    const head = shared("pane-heads")?.[p.pane];
    const pic = head?.icon
      ? svg(head.icon).size(14).flex_none().text_color(t.dim)
      : programIcon(p.program, 14, p.focused ? t.foreground : t.dim);
    const pane = p.pane;
    const folderBranch = p.branch ? `${shortFolder(p.cwd)} · ${p.branch}` : shortFolder(p.cwd);
    const tabPanes = allPanes.filter((other) => other.tab === p.tab).length;

    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(10)
      .gap(8)
      .items_center()
      .when(!background, (el) => el.bg(t.background).border_b(1).border_color(t.border))
      .text_size(12)
      .on_hover((hovered, cx) => {
        this.hovered = hovered;
        cx.notify();
      })
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(pic), (el) => el.child(div().flex_none().opacity(p.focused || background ? 1 : 0.6).child(pic)))
      .child(
        div()
          .flex_none()
          .truncate()
          .max_w(260)
          .font_medium()
          .text_color(p.focused ? t.foreground : t.muted)
          .child(head?.title ?? name),
      )
      .when(p.zoomed, (el) =>
        el.child(
          h_flex()
            .id(`ph-zoomed-${pane}`)
            .flex_none()
            .h(20)
            .px(7)
            .gap(5)
            .items_center()
            .rounded(6)
            .bg(t.accent + "24")
            .text_size(11)
            .font_medium()
            .text_color(t.accent)
            .cursor_pointer()
            .hover((s) => s.bg(t.accent + "38"))
            .tooltip("Show all panes")
            .on_click((_e, cx) => {
              cx.stop_propagation();
              run("pane.zoom", { pane });
            })
            .child(svg("mods/better-changes/icons/unzoom.svg").size(12))
            .child(`Zoomed · ${tabPanes} panes`),
        ),
      )
      .child(
        div()
          .flex_1()
          .truncate()
          .text_color(t.dim)
          .child(head?.detail ?? folderBranch),
      )
      .when(head?.add > 0, (el) =>
        el.child(div().flex_none().text_color(t.ansi2).child(`+${head.add}`)),
      )
      .when(head?.del > 0, (el) =>
        el.child(div().flex_none().text_color(t.ansi1).child(`−${head.del}`)),
      )
      .when(p.status === "working", (el) =>
        el.child(
          svg("mods/workspace-chrome/spinner.svg")
            .size(12)
            .flex_none()
            .text_color(t.working)
            .spin(900),
        ),
      )
      .when(p.status === "blocked", (el) =>
        el.child(
          div()
            .flex_none()
            .px(6)
            .h(18)
            .flex()
            .items_center()
            .rounded(5)
            .bg(`${t.blocked}26`)
            .text_size(10.5)
            .font_semibold()
            .text_color(t.blocked)
            .child("Needs you"),
        ),
      )
      .when(p.status === "done", (el) => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .when(Boolean(this.hovered), (el) =>
        el
          .when(p.mod === "better-changes", (el) => el.child(this.FullFileButton()))
          .child(
            this.paneButton(t, `ph-r-${pane}`, "split-right", "pane.split", {
              direction: "right",
              pane,
            }),
          )
          .child(
            this.paneButton(t, `ph-d-${pane}`, "split-down", "pane.split", {
              direction: "down",
              pane,
            }),
          )
          .child(
            this.paneButton(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }),
          )
          .child(this.paneButton(t, `ph-x-${pane}`, "close", "pane.close", { pane })),
      );
  },
};
