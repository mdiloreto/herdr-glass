import { div, svg } from "gpui-kit";
import { Button, HoverCard, Popover, h_flex } from "gpui-base";
import { DIMMED, divider, levelColor, limitNumberColor, modIcon, providerIcon, sessionNumberColor, usageBar } from "./kit.js";
import { DENSITY } from "../lib/view.js";
import { PANEL_CLOSE_DELAY_MS } from "../lib/mod.js";
import { hostChip } from "../fleet/model.js";

const BAR_W = 30;
const PANEL_OPEN_DELAY_MS = 350;

const label = (text, t) => div().text_size(10.5).text_color(t.muted).child(text);

function segment(s, density, t) {
  return h_flex().gap(5).items_center().flex_none()
    .when(density < DENSITY.NO_LABELS, (e) => e.child(label(s.short, t)))
    .when(density === DENSITY.FULL, (e) => e.child(usageBar(BAR_W, s.fill, s.tick, levelColor(s.level, t), t)))
    .child(div().whitespace_nowrap().text_color(limitNumberColor(s.level, s.text, t)).child(density === DENSITY.BRIEF ? s.brief : s.text));
}

function spendSegment(today, t) {
  return h_flex().gap(5).items_center().flex_none()
    .child(label("today", t))
    .child(div().whitespace_nowrap().text_color(t.foreground).child(today));
}

function frame(id, density, t) {
  return h_flex().id(id).gap(density === DENSITY.FULL ? 10 : 8).items_center().flex_none()
    .h(20).px(6).rounded(5).border(1).border_color(t.border).bg(t.raised);
}

export function providerGroup(g, density, t, prefix = "ul", nameOnHover = false) {
  return frame(`${prefix}-${g.providerId}`, density, t)
    .opacity(g.dim ? DIMMED : 1)
    .when(nameOnHover, (e) => e.tooltip(g.name))
    .child(providerIcon(g.providerId, g.name, t.foreground))
    .when(g.mark != null, (e) => e.child(div().text_color(t.dim).child(g.mark)))
    .children(g.segments.map((s) => segment(s, density, t)))
    .when(g.spend != null, (e) => e.child(spendSegment(g.spend, t)));
}

const machineName = (t) => div().text_size(10.5).text_color(t.foreground).font_semibold().flex_none().whitespace_nowrap();

function resourcePill(id, { name, label: shortName, segments }, density, t) {
  return frame(id, density, t)
    .tooltip([name, ...segments.map((s) => `${s.short} ${s.text}`)].join(" · "))
    .when(shortName != null, (e) => e.child(machineName(t).child(shortName)))
    .children(segments.map((s) => segment(s, density, t)));
}

function sessionNumbers(numbers, t) {
  return h_flex().gap(10).items_center().flex_none()
    .children(numbers.map((n) => div().whitespace_nowrap().text_color(sessionNumberColor(n.level, n.text, t)).child(n.text)));
}

function limitsTrigger({ model, numbers, density, onHover }, t) {
  const content = h_flex().id("ul-content").gap(8).items_center().flex_none().on_hover(onHover);
  if (numbers.length) {
    content.child(sessionNumbers(numbers, t));
    if (!model.empty) content.child(divider(t));
  }
  if (model.empty) content.child(div().id("ul-empty").child(svg(modIcon("gauge")).size(14)));
  return content.children(model.groups.map((g) => providerGroup(g, density, t)));
}

function details(id, name, bar, t) {
  const popup = Popover.new(`ul-fleet-${id}`).anchor("bottom_right").open(bar.detailsOpen === id)
    .on_open_change((open, cx) => bar.toggleDetails(id, open, cx))
    .trigger(Button.new(`ul-fleet-details-${id}`).h(20).min_w(0).px(0).text_color(t.muted).bg(t.chrome).cursor_pointer()
      .hover((s) => s.text_color(t.foreground)).accessibility_label(`${name ? `${name} · ` : ""}Quota details`)
      .tooltip(name ? `${name} · Quota details` : "Quota details")
      .child(name ? div().min_w(0).truncate().child(name) : svg(modIcon("gauge")).size(14)));
  if (bar.detailsOpen === id) popup.content(bar.panel);
  return popup;
}

function fleetTrigger(bar, t) {
  const { numbers, groups, density, labels, meters = [], meterDensity } = bar.fleet;
  // The left side gets only the width the right side leaves, so it is the one that clips. A right side wider
  // than the whole bar stays anchored at the right edge.
  const left = h_flex().id("ul-left").gap(8).items_center().flex_1().min_w(0).overflow_hidden();
  if (numbers.length) left.child(sessionNumbers(numbers, t));
  if (numbers.length && meters.length) left.child(divider(t));
  left.children(meters.map((meter, i) => resourcePill(`ul-resources-${i}`, meter, meterDensity, t)));
  const right = h_flex().id("ul-right").gap(8).items_center();
  if (labels) {
    right.min_w(0)
      .children(labels.map((name, i) => div().min_w(0).flex_shrink(1).child(details(String(i), name, bar, t))));
  } else {
    right.flex_none();
    groups.forEach((host, i) => {
      if (i > 0) right.child(divider(t));
      right.child(h_flex().id(`ul-machine-${i}`).gap(8).items_center().flex_none()
        .child(machineName(t).px(5).child(hostChip(host)))
        .children(host.groups.map((g) => providerGroup(g, density, t, `ul-fleet-provider-${i}`, bar.nameOnHover))));
    });
    right.child(details("all", null, bar, t));
  }
  // Attaching an element consumes it, so both sides are complete by now.
  return h_flex().id("ul-content").items_center().justify_end().w_full().min_w(0).on_hover(bar.onHover)
    .when(numbers.length > 0 || meters.length > 0, (e) => e.gap(8))
    .child(left).child(right);
}

export function statusBar(bar, t) {
  const root = h_flex().id("root").size_full().px(bar.fleet?.padding ?? 12).items_center().justify_end().overflow_hidden()
    .bg(t.chrome).when(bar.border !== false, (e) => e.border_t(1).border_color(t.border)).text_size(11.8).text_color(t.muted)
    .on_size_change(bar.onResize);
  if (bar.fleet) return root.child(fleetTrigger(bar, t));
  const card = HoverCard.new("ul-panel").anchor("bottom_right").open_delay(PANEL_OPEN_DELAY_MS).close_delay(PANEL_CLOSE_DELAY_MS)
    .trigger(limitsTrigger(bar, t))
    .content(bar.panel);
  if (!bar.meter) return root.child(card);
  // The Local-only bar's meter is on a left side, so it is the one that clips; the quota side stays as it
  // is, on the right, with its own hover card.
  const left = h_flex().id("ul-left").gap(8).items_center().flex_1().min_w(0).overflow_hidden()
    .children(bar.meter.meters.map((meter, i) => resourcePill(`ul-resources-${i}`, meter, bar.meter.meterDensity, t)));
  const right = h_flex().id("ul-right").gap(8).items_center().flex_none().child(card);
  return root.child(h_flex().id("ul-local").gap(8).items_center().justify_end().w_full().min_w(0)
    .child(left).child(right));
}
