// Live Lanes Board panel for herdr-spawn lanes in Herdr App.
// Reads lane labels directly from terminals() (zero status polling) and groups
// lanes by coordinator, sorted by urgency matching `lane.sh board`.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  checking,
  focused,
  hc,
  notify,
  panes,
  playSound,
  readTextFile,
  run,
  terminals,
  theme,
} from "herdr";
import {
  STATUS_META,
  buildBoard,
  cleanPreview,
  evaluateAlerts,
} from "./board.mjs";

const ALERT_TICK_MS = 2000;
const AGE_TICK_MS = 30000;
const ESCALATION_SOON_SEC = 600;
const MUTE_KEY = "lanes-board.muted";

export default class LanesBoard extends View {
  init(_props, cx) {
    this.filterCoord = null; // null = all coordinators
    this.expandedReport = null; // { address, path, text, loading, error }
    this.busyOwner = new Set();
    this.alertState = null;
    this.muted = localStorage.getItem(MUTE_KEY) === "1";

    if (!checking()) {
      const { lanes } = buildBoard(terminals(), Date.now());
      this.alertState = evaluateAlerts(lanes, null, { escalationSoonSec: ESCALATION_SOON_SEC }).nextMap;
      this.alertTimer = cx.timer.every(ALERT_TICK_MS, () => this.checkAlerts());
      this.ageTimer = cx.timer.every(AGE_TICK_MS, (cx) => cx.notify());
    }
  }

  close() {
    this.alertTimer?.cancel();
    this.ageTimer?.cancel();
  }

  toggleMute(cx) {
    this.muted = !this.muted;
    localStorage.setItem(MUTE_KEY, this.muted ? "1" : "0");
    cx.notify();
  }

  checkAlerts(lanesInput) {
    if (checking()) return;
    const lanes = lanesInput ?? buildBoard(terminals(), Date.now()).lanes;
    const { alerts, nextMap } = evaluateAlerts(lanes, this.alertState, {
      escalationSoonSec: ESCALATION_SOON_SEC,
    });
    this.alertState = nextMap;
    if (this.muted) return;
    for (const alert of alerts) {
      notify({
        title: alert.title,
        body: alert.body,
        level: alert.level,
        action: { name: "agent.focus", args: { terminal: alert.address } },
      });
      if (alert.sound) playSound(alert.sound);
    }
  }

  focusLane(lane, paneTerminals) {
    if (paneTerminals.has(lane.address)) {
      run("pane.focus", { terminal: lane.address });
    } else {
      run("terminal.peek", { terminal: lane.address });
    }
  }

  toggleReport(lane, cx) {
    if (!lane.reportPath) return;
    if (this.expandedReport?.address === lane.address && this.expandedReport?.path === lane.reportPath) {
      this.expandedReport = null;
      cx.notify();
      return;
    }
    const target = { address: lane.address, path: lane.reportPath, text: null, loading: true, error: null };
    this.expandedReport = target;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const raw = await readTextFile(lane.reportPath);
        if (this.expandedReport !== target) return;
        target.loading = false;
        if (raw == null) target.error = "Report file not found (may have expired from /tmp).";
        else target.text = cleanPreview(raw);
      } catch (err) {
        if (this.expandedReport !== target) return;
        target.loading = false;
        target.error = String(err?.message ?? err);
      }
      cx.notify();
    });
  }

  toggleHumanOwner(lane, cx) {
    if (checking() || this.busyOwner.has(lane.address)) return;
    this.busyOwner.add(lane.address);
    const nextValue = lane.humanOwned ? "" : "human";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await hc(["label", lane.address, `lane_owner=${nextValue}`]);
      } catch (err) {
        notify({
          title: `Could not update owner for ${lane.name}`,
          body: String(err?.message ?? err),
          level: "error",
        });
      } finally {
        this.busyOwner.delete(lane.address);
        cx.notify();
      }
    });
  }

  badge(label, color, t) {
    return div()
      .flex_none()
      .px(5)
      .py(1)
      .rounded(4)
      .bg(color + "24")
      .border_1()
      .border_color(color + "55")
      .font_family("JetBrains Mono")
      .text_size(9.5)
      .font_semibold()
      .text_color(color)
      .child(label);
  }

  actionButton(id, label, t, { active = false, onClick }) {
    return div()
      .id(id)
      .flex_none()
      .px(6)
      .py(2)
      .rounded(5)
      .border_1()
      .border_color(active ? t.accent : t.border)
      .bg(active ? t.accent + "22" : t.raised)
      .text_size(10.5)
      .text_color(active ? t.accent : t.muted)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onClick(cx);
      })
      .child(label);
  }

  summaryPill(count, label, color) {
    return h_flex()
      .flex_none()
      .px(6)
      .py(1)
      .gap(4)
      .items_center()
      .rounded(10)
      .bg(color + "22")
      .border_1()
      .border_color(color + "44")
      .child(div().size(6).rounded_full().bg(color))
      .child(
        div()
          .font_family("JetBrains Mono")
          .text_size(10)
          .font_medium()
          .text_color(color)
          .child(`${count} ${label}`),
      );
  }

  renderHeader(allBoard, focusedCoord, t) {
    const { counts } = allBoard;
    const attention = counts.needsHuman + counts.exited;
    const coordCount = counts.needsCoordinator + counts.stopped;
    const filterActive = this.filterCoord !== null;
    const canFilter = Boolean(focusedCoord) || filterActive;

    return v_flex()
      .flex_none()
      .px(12)
      .py(10)
      .gap(8)
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .items_center()
          .gap(8)
          .child(svg("mods/lanes-board/lanes.svg").size(14).flex_none().text_color(t.muted))
          .child(div().font_semibold().text_size(13).text_color(t.foreground).child("Lanes"))
          .child(
            div()
              .font_family("JetBrains Mono")
              .text_size(10.5)
              .text_color(t.muted)
              .child(String(counts.total)),
          )
          .child(div().flex_1())
          .when(canFilter, (el) =>
            el.child(
              this.actionButton("lb-filter", filterActive ? `Coord: ${this.filterCoord}` : "Focused", t, {
                active: filterActive,
                onClick: (cx) => {
                  this.filterCoord = filterActive ? null : focusedCoord;
                  cx.notify();
                },
              }),
            ),
          )
          .child(
            this.actionButton("lb-mute", this.muted ? "Muted" : "Alerts", t, {
              active: !this.muted,
              onClick: (cx) => this.toggleMute(cx),
            }),
          ),
      )
      .when(counts.total > 0, (el) =>
        el.child(
          h_flex()
            .flex_wrap()
            .gap(6)
            .when(attention > 0, (row) => row.child(this.summaryPill(attention, "human", t.blocked)))
            .when(coordCount > 0, (row) => row.child(this.summaryPill(coordCount, "coord", t.ansi3 ?? t.accent)))
            .when(counts.working > 0, (row) => row.child(this.summaryPill(counts.working, "work", t.working)))
            .when(counts.done > 0, (row) => row.child(this.summaryPill(counts.done, "done", t.done))),
        ),
      );
  }

  renderLaneRow(lane, paneTerminals, focusedTerm, t) {
    const meta = STATUS_META[lane.status] ?? STATUS_META.unknown;
    const color = t[meta.color] ?? t.muted;
    const isFocused = focusedTerm === lane.address;
    const reportOpen =
      this.expandedReport?.address === lane.address && this.expandedReport?.path === lane.reportPath;
    const reportLabel = lane.status === "needs-coordinator" ? "Question" : "Report";
    const ownerBusy = this.busyOwner.has(lane.address);

    return v_flex()
      .id(`lb-lane-${lane.address}`)
      .flex_none()
      .rounded(8)
      .border_1()
      .border_color(isFocused ? t.accent : t.border)
      .bg(isFocused ? t.selected : t.background)
      .overflow_hidden()
      .child(
        v_flex()
          .px(10)
          .py(8)
          .gap(5)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click(() => this.focusLane(lane, paneTerminals))
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .child(this.badge(meta.label, color, t))
              .when(lane.humanOwned, (el) => el.child(this.badge("OWNER:YOU", t.accent, t)))
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .font_medium()
                  .text_size(12.5)
                  .text_color(t.foreground)
                  .child(lane.name),
              )
              .child(
                div()
                  .flex_none()
                  .font_family("JetBrains Mono")
                  .text_size(10.5)
                  .text_color(t.muted)
                  .child(lane.age),
              ),
          )
          .when(Boolean(lane.note), (el) =>
            el.child(
              div()
                .text_size(11.5)
                .text_color(t.muted)
                .truncate()
                .child(lane.note),
            ),
          )
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .font_family("JetBrains Mono")
                  .text_size(10)
                  .text_color(t.dim)
                  .child([lane.address, lane.mode || null].filter(Boolean).join(" · ")),
              )
              .when(Boolean(lane.reportPath), (el) =>
                el.child(
                  this.actionButton(`lb-rep-${lane.address}`, reportOpen ? "Hide" : reportLabel, t, {
                    active: reportOpen,
                    onClick: (cx) => this.toggleReport(lane, cx),
                  }),
                ),
              )
              .child(
                this.actionButton(
                  `lb-own-${lane.address}`,
                  ownerBusy ? "…" : lane.humanOwned ? "Release" : "Take",
                  t,
                  {
                    active: lane.humanOwned,
                    onClick: (cx) => this.toggleHumanOwner(lane, cx),
                  },
                ),
              ),
          ),
      )
      .when(reportOpen, (el) =>
        el.child(
          v_flex()
            .px(10)
            .py(8)
            .gap(4)
            .border_t(1)
            .border_color(t.border)
            .bg(t.chrome)
            .child(
              div()
                .font_family("JetBrains Mono")
                .text_size(9.5)
                .text_color(t.dim)
                .truncate()
                .child(this.expandedReport.path),
            )
            .child(
              div()
                .font_family("JetBrains Mono")
                .text_size(10.5)
                .text_color(this.expandedReport.error ? t.blocked : t.foreground)
                .child(
                  this.expandedReport.loading
                    ? "Loading…"
                    : this.expandedReport.error ?? this.expandedReport.text ?? "",
                ),
            ),
        ),
      );
  }

  renderGroup(group, paneTerminals, focusedTerm, t) {
    return v_flex()
      .id(`lb-coord-${group.id}`)
      .flex_none()
      .gap(6)
      .child(
        h_flex()
          .px(2)
          .gap(6)
          .items_center()
          .child(
            div()
              .min_w(0)
              .truncate()
              .font_semibold()
              .text_size(11.5)
              .text_color(t.muted)
              .child(group.label),
          )
          .child(
            div()
              .flex_none()
              .font_family("JetBrains Mono")
              .text_size(10)
              .text_color(t.dim)
              .child(`${group.id} · ${group.lanes.length}`),
          ),
      )
      .children(group.lanes.map((lane) => this.renderLaneRow(lane, paneTerminals, focusedTerm, t)));
  }

  render() {
    const t = theme();
    const allTerminals = terminals();
    const nowMs = Date.now();
    const allBoard = buildBoard(allTerminals, nowMs);

    const focusedState = focused();
    const focusedTerm = focusedState?.terminal ?? focusedState?.agent ?? null;
    const focusedRecord = allTerminals.find((term) => term?.address === focusedTerm);
    const focusedCoord = focusedRecord?.labels?.lane_of
      ? String(focusedRecord.labels.lane_of)
      : allBoard.groups.some((g) => g.id === focusedTerm)
        ? focusedTerm
        : null;

    const shownBoard =
      this.filterCoord && allBoard.groups.some((g) => g.id === this.filterCoord)
        ? buildBoard(allTerminals, nowMs, { filterCoordinator: this.filterCoord })
        : allBoard;

    const paneTerminals = new Set(panes().map((p) => p.terminal).filter(Boolean));

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.background)
      .text_color(t.foreground)
      .child(this.renderHeader(allBoard, focusedCoord, t))
      .child(
        v_flex()
          .id("lb-scroll")
          .flex_1()
          .min_h(0)
          .p(10)
          .gap(12)
          .overflow_y_scroll()
          .when(shownBoard.groups.length === 0, (el) =>
            el.child(
              div()
                .px(8)
                .py(12)
                .text_size(12)
                .text_color(t.dim)
                .child("No active herdr-spawn lanes. Spawn lanes with `spawn.sh --lane` to see them here."),
            ),
          )
          .children(shownBoard.groups.map((group) => this.renderGroup(group, paneTerminals, focusedTerm, t))),
      );
  }
}
