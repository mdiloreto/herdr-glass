// Adapted from Herdr's shipped agents mod, with grouping by main space and by
// name prefix. Agents in grouped or priority views; parents take their most urgent sub-agent's place.
// A focused agent keeps the status, rank, section and draft flag it had until focus leaves it.

import * as fs from "fs/promises";
import { div, image, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import {
  agents,
  checking,
  hc,
  machines,
  props,
  terminals,
  panes,
  focused,
  spaces,
  run,
  theme,
  shared,
  setShared,
  setAgentOrder,
  layout,
  layoutOptions,
  appHome,
  readTextFile,
} from "herdr";
import { findNode } from "./find-node.js";
import { TEXT, Icon, IconButton, GroupHeader, Menu, MenuLabel, MenuOption } from "./ui.js";
import { createDraftMonitor, idleColor, idleRingColor, promoteDrafts } from "./agent-drafts.mjs";

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (findNode(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// Fold to the compact 47px rail, hide according to layoutOptions().sidebar_button,
// or return to the width the sidebar had.
function toggleSidebar() {
  const sidebar = findNode(layout(), "sidebar");
  if (!sidebar) return;
  const width = sidebar?.size?.px;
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

const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();

function lead(tab, all = panes()) {
  const mine = all.filter((p) => p.tab === tab.id && p.terminal);
  return mine.find((p) => p.program?.agent) ?? mine.find((p) => p.focused) ?? mine[0];
}

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  const bare = l?.terminal?.split("/").pop();
  const telling =
    live &&
    live !== prog &&
    live !== l?.terminal &&
    (!bare || live !== bare) &&
    !/^[~/]|^[A-Za-z]:\\/.test(live) &&
    !live.includes("@") &&
    live.toLowerCase() !== l?.program?.key;
  return tab.name === prog && telling ? live : tab.name;
}
const RANK = { blocked: 4, done: 3, working: 2, draft: 1.5, idle: 1 };
// A kept sub-agent (one with a pane, so in agents()) keeps its own status, done included.
// One without a pane gives its raw word, error counting as blocked and done as idle:
// it reports to its parent, and the parent's done is the news.
const kidStatus = (k, listed) => {
  if (listed.has(k.address)) return listed.get(k.address);
  return k.status === "error" ? "blocked" : k.status === "done" ? "idle" : k.status;
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
  { id: "parent", label: "Grouped by main space", icon: "git-branch" },
  { id: "prefix", label: "Grouped by prefix", icon: "tag" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1.5: "Drafts", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

// Agent address -> helpers folded (true) or shown (false), as the person last chose.
// Read fresh each time so copies of the mod share the same store.
function helperChoices() {
  try {
    const value = JSON.parse(localStorage.getItem("helpers.folded") ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}
const saveHelperChoices = (choices) => localStorage.setItem("helpers.folded", JSON.stringify(choices));

// PR-12, INS-4 and PLAT-work, also after a folder such as feature/INS-4: capitals
// need nothing more, while lower case needs a number so herdr-mods is no prefix.
const PREFIX = /(?:^|\/)(?:([A-Z][A-Z0-9]*)-\S|([A-Za-z][A-Za-z0-9]*)-\d)/;
export function namePrefix(...names) {
  for (const name of names) {
    const match = PREFIX.exec(name ?? "");
    if (match) return (match[1] ?? match[2]).toUpperCase();
  }
  return null;
}

// How `sort` gathers agents: a group's key and heading. Null keeps priority's sections.
function grouping(sort, tabName) {
  if (sort === "grouped") return (a) => ({ id: `sp-${a.space}`, label: a.space_name || "" });
  if (sort === "parent") {
    const parents = shared("better-sidebar.space-parents") ?? {};
    return (a) => {
      const parent = parents[a.space];
      return parent
        ? { id: `repo-${parent.key}`, label: parent.label }
        : { id: `sp-${a.space}`, label: a.space_name || "" };
    };
  }
  if (sort === "prefix")
    return (a) => {
      const prefix = namePrefix(a.space_name, tabName(a));
      return prefix
        ? { id: `prefix-${prefix}`, label: `${prefix}-` }
        : { id: "prefix-none", label: "No prefix" };
    };
  return null;
}

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint
    ? svg(p.icon).size(size).flex_none().text_color(color)
    : image(p.icon).w(size).h(size).flex_none();
}

// What a row calls an agent: its tab's title, or failing that its own.
function agentLabel(all = panes()) {
  const tabs = spaces().flatMap((s) => s.tabs);
  return (a) => {
    const tab = tabs.find((candidate) => candidate.id === a.tab);
    if (tab) return title(tab, lead(tab, all));
    const bare = a.address?.split("/").pop();
    const raw = (a.title ?? "").trim();
    const fallback = raw && raw !== a.address && raw !== bare ? raw : "";
    return fallback || a.program?.name || "";
  };
}

// A row's title is a tab someone named, never an automatic tab number unless two
// rows would read the same; null leaves the row to the agent's own title.
function agentDetails(list, label) {
  const isNumber = (text) => /^\d+$/.test(text);
  const details = new Map(list.map((a) => [a.address, isNumber(label(a)) ? null : label(a)]));
  const seen = {};
  for (const a of list) {
    const key = `${a.space_name}\u0000${details.get(a.address) ?? ""}`;
    seen[key] = (seen[key] ?? 0) + 1;
  }
  for (const a of list) {
    if (details.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1)
      details.set(a.address, label(a));
  }
  return details;
}

// Same group next to each other, so the list reads, and next-agent keys move, in order.
function gatherGroups(list, groupOf, sortId, drafts, statusOf) {
  const gathered = new Map();
  for (const a of list) {
    const { id } = groupOf(a);
    gathered.set(id, [...(gathered.get(id) ?? []), a]);
  }
  const ids = [...gathered.keys()];
  if (sortId === "prefix")
    ids.sort((x, y) => (x === "prefix-none") - (y === "prefix-none") || x.localeCompare(y));
  return ids.flatMap((id) => promoteDrafts(gathered.get(id), drafts, statusOf));
}

export class Agents {
  init(_props, cx) {
    this.sortOpen = false;
    this.sortFocus = cx.focus_handle();
    this.folded = new Set();
    // Scrolls the list to the agent in front when it or the view changes.
    this.scroll = ScrollHandle.new();
    this.activeEl = null;
    this.reveal = 0;
    this.seenShown = undefined;
    this.seenCollapsed = undefined;
    this.unfoldFor = null;
    this.frozen = null;
    // Each agent's last state and when it changed (ms), kept across restarts.
    this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}");
    this.pins = JSON.parse(localStorage.getItem("pins") ?? "[]");
    this.showDrafts = props()?.showDrafts === true;
    cx.timer.every(30000, (cx) => cx.notify());
    if (!checking() && this.showDrafts) {
      this.drafts = createDraftMonitor(
        () => {
          const offline = new Set(machines().filter((m) => m.layout === "unavailable").map((m) => m.name));
          return agents().filter(({ address }) => {
            const machine = address.includes("/") ? address.split("/")[0] : null;
            return !offline.has(machine);
          });
        },
        (address) => hc(["read", address, "--json", "--lines", "0"]),
      );
      const refresh = (cx) => cx.spawn(async (cx) => {
        await this.drafts.refresh(() => cx.notify());
      });
      this.draftTimer = cx.timer.every(2500, refresh);
      refresh(cx);
    }
    // localStorage is per mod, so a copy starts empty: take the original's pins and stamps once.
    if (localStorage.getItem("changed") == null && localStorage.getItem("pins") == null)
      cx.spawn(async (cx) => {
        const dir = `${appHome()}/data/better-sidebar-rail`;
        try {
          for (const file of await fs.readdir(dir)) {
            const store = JSON.parse((await readTextFile(`${dir}/${file}`)) ?? "{}");
            if (store.changed == null && store.pins == null) continue;
            this.changed = JSON.parse(store.changed ?? "{}");
            this.pins = JSON.parse(store.pins ?? "[]");
            localStorage.setItem("changed", JSON.stringify(this.changed));
            localStorage.setItem("pins", JSON.stringify(this.pins));
            cx.notify();
            return;
          }
        } catch (e) {
          console.log("rail-next: no state to carry over", e);
        }
      });
  }

  close() {
    this.draftTimer?.cancel();
    this.drafts?.close();
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed))
      if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  setPins(pins) {
    this.pins = pins;
    localStorage.setItem("pins", JSON.stringify(pins));
  }

  // Drops pins of agents that ended. Only for machines the list has heard from:
  // right after a start, or while a machine connects, its agents aren't listed yet.
  prunePins(all) {
    const machine = (addr) => (addr.includes("/") ? addr.split("/")[0] : "");
    const heard = new Set(all.map((k) => machine(k.address)));
    const live = new Set(all.filter((k) => k.state === "live").map((k) => k.address));
    const kept = this.pins.filter((p) => !heard.has(machine(p)) || live.has(p));
    if (kept.length !== this.pins.length) this.setPins(kept);
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  // While an agent is focused, its status and draft flag stay as they were when
  // focus arrived; moving focus anywhere else releases them to their live values.
  // The "need you" count, sections and group headers use the shown status on purpose,
  // so a focused agent that turns blocked is counted once focus leaves.
  freeze(list, liveDrafts) {
    const cur = list.find((a) => a.focused);
    if (!cur) {
      this.frozen = null;
      return;
    }
    if (this.frozen?.address === cur.address) return;
    // Freeze what the list showed before focus arrived: looking can turn done into
    // idle before this render sees the focus.
    this.frozen = {
      address: cur.address,
      status: this.listed?.get(cur.address) ?? cur.status,
      draft: this.draftAddresses?.has(cur.address) ?? liveDrafts.has(cur.address),
    };
  }

  shownStatus(a) {
    return this.frozen?.address === a.address ? this.frozen.status : a.status;
  }

  shownDraft(a, liveDrafts) {
    return this.frozen?.address === a.address ? this.frozen.draft : liveDrafts.has(a.address);
  }

  rank(a) {
    return this.draftAddresses.has(a.address)
      ? RANK.draft
      : (RANK[this.shownStatus(a)] ?? 0);
  }

  sortOptions() {
    const on = sortOf().id;
    return SORTS.map((s) =>
      MenuOption({
        id: `sort-${s.id}`,
        icon: s.icon,
        label: s.label,
        selected: s.id === on,
        onClick: (cx) => {
          setShared("agents.sort", s.id);
          this.sortOpen = false;
          cx.notify();
        },
      }),
    );
  }

  renderSortMenu(sort) {
    return Menu({
      id: "ag-sort-menu",
      open: this.sortOpen,
      focus: this.sortFocus,
      onOpenChange: (open, cx) => {
        this.sortOpen = open;
        cx.notify();
      },
      trigger: IconButton({
        id: "ag-sort",
        icon: sort.icon,
        label: `Sort agents: ${sort.label}`,
        iconSize: 14,
        muted: true,
      }),
      children: [MenuLabel("Sort agents"), ...this.sortOptions()],
    });
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // A kept sub-agent (one with a pane) is focused there; any other is peeked at.
  openSub(k) {
    if (this.listed.has(k.address)) run("pane.focus", { terminal: k.address });
    else this.peek(k.address);
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  // Only agents: a server or test run an agent starts with `hc run` is not one.
  tree(all, addr, lead = []) {
    const kids = all.filter((k) => k.parent === addr && k.state === "live" && k.program?.agent);
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  subRow(t, s, shown, compact) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(on, (el) => el.bg(t.raised))
      .when(this.draftAddresses.has(k.address), (el) => el.tooltip("Unsent draft"))
      .hover((s) => s.bg(t.hover))
      .on_click(() => this.openSub(k))
      .children(
        s.lines.map((l) =>
          div()
            .self_start()
            .mt(-4)
            .w(9)
            .h(17)
            .mr(4)
            .flex_none()
            .when(Boolean(l), (el) => el.border_l(1.5).border_color(t.input))
            .when(l === "└" || l === "├", (el) => el.border_b(1.5).rounded_bl(6)),
        ),
      )
      .when(Boolean(pic), (el) => el.child(div().mr(8).child(pic)))
      .child(
        div()
          .flex_1()
          .truncate()
          .text_color(on ? t.foreground : t.muted)
          .child(k.name || k.template || k.program?.name || k.address),
      )
      .child(this.status(t, { status: st, address: k.address }, compact));
  }

  // compact: a ! for blocked where a header already says "Needs you".
  status(t, a, compact = false) {
    const st = a.address !== undefined ? this.shownStatus(a) : a.status;
    const color = t[st] ?? t.dim;
    if (st === "working")
      return Icon("spinner").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (st === "blocked" && compact)
      return div()
        .size(14)
        .flex_none()
        .rounded(4)
        .bg(t.blocked + "26")
        .text_size(TEXT.avatar)
        .font_bold()
        .text_color(t.blocked)
        .flex()
        .items_center()
        .justify_center()
        .child("!");
    if (st === "blocked")
      return div()
        .flex_none()
        .px(6)
        .h(18)
        .rounded(5)
        .bg(t.blocked + "26")
        .text_size(TEXT.avatar)
        .font_semibold()
        .text_color(t.blocked)
        .flex()
        .items_center()
        .child("Needs you");
    // Idle: a ring, or a pencil while a draft waits; done: a dot.
    if (st === "idle") {
      if (this.showDrafts && this.draftAddresses.has(a.address))
        return Icon("pencil", 12).size(12).mx(1).flex_none().text_color(t.muted);
      return div()
        .size(7)
        .mx(3)
        .flex_none()
        .rounded(4)
        .border(1.5)
        .border_color(idleColor(t));
    }
    return div()
      .size(7)
      .mx(3)
      .flex_none()
      .rounded(4)
      .bg(st === "done" ? color : t.dim + "00");
  }

  render() {
    const t = theme();
    const view = this.readView();
    const order = view.list.map((a) => a.address);
    setAgentOrder(order);
    const published = shared("agents.order");
    const layoutName = shared("layout");
    if (
      published?.layout !== layoutName ||
      !Array.isArray(published.order) ||
      published.order.join("\n") !== order.join("\n")
    )
      setShared("agents.order", { layout: layoutName, order });
    if (view.shown !== this.seenShown || view.collapsed !== this.seenCollapsed) {
      this.seenShown = view.shown;
      this.seenCollapsed = view.collapsed;
      this.reveal = Date.now() + 3000;
      this.unfoldFor = view.collapsed ? null : view.shown;
    }
    // Pending until the front agent is listed, so a late agents() still opens its group.
    if (this.reveal && this.unfoldFor && this.unfoldFront(view)) this.unfoldFor = null;
    this.activeEl = null;
    const rows = view.collapsed
      ? view.list.flatMap((a, i) => this.agentWithSubs(a, i, view, t))
      : view.groups.flatMap((group, index) => this.groupRows(group, index, view, t));
    const at = this.activeEl ? rows.indexOf(this.activeEl) : -1;
    if (this.reveal && at >= 0) {
      this.scroll.scroll_to_item(at);
      this.reveal = 0;
    } else if (Date.now() > this.reveal) this.reveal = 0;

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .when(!view.collapsed, (el) => el.border_t(1).border_color(t.border))
      .when(view.collapsed, (el) => el.border_t(1).border_color(t.border))
      .text_size(TEXT.body)
      .when(view.collapsed, (el) => el.child(this.railHeader(view, t)))
      .when(!view.collapsed, (el) => el.child(this.heading(view.sort, t)))
      .when(view.list.length === 0 && !view.collapsed, (el) => el.child(this.emptyMessage(t)))
      .child(
        v_flex()
          .id("ag-list")
          .flex_1()
          .min_h(0)
          .px(view.collapsed ? 0 : 8)
          .overflow_y_scroll()
          .track_scroll(this.scroll)
          .children(rows),
      )
      .when(view.collapsed, (el) => el.child(this.expandRow(t)));
  }

  // ── What to show ──────────────────────────────────────────────────────────

  // Everything one render needs: the agents in order, in their groups.
  readView() {
    const sort = sortOf();
    const all = terminals();
    const now = Date.now();
    const unordered = agents();
    const liveDrafts = new Set(unordered.filter((a) => this.drafts?.has(a)).map((a) => a.address));
    this.freeze(unordered, liveDrafts);
    this.draftAddresses = new Set(
      unordered.filter((a) => this.shownDraft(a, liveDrafts)).map((a) => a.address),
    );
    this.listed = new Map(unordered.map((a) => [a.address, this.shownStatus(a)]));
    this.track(unordered, now);
    this.prunePins(all);
    // A kept sub-agent is in agents() too: under its parent's tree it gets no row of its own, unless pinned.
    const nested = new Set(unordered.flatMap((a) => this.tree(all, a.address).map((s) => s.t.address)));
    const top = unordered.filter((a) => this.pins.includes(a.address) || !nested.has(a.address));

    const byPriority = sort.id === "priority";
    const urgency = this.urgencies(top, all);
    const ordered = byPriority ? this.byUrgency(top, urgency) : top;
    const pinned = this.pins.map((p) => ordered.find((a) => a.address === p)).filter(Boolean);
    const unpinned = ordered.filter((a) => !this.pins.includes(a.address));

    const allPanes = panes();
    const paneBranches = new Map(allPanes.map((p) => [p.pane, p.branch]));
    const label = agentLabel(allPanes);
    const groupOf = grouping(sort.id, label);
    const rest = groupOf
      ? gatherGroups(unpinned, groupOf, sort.id, this.draftAddresses, (a) => this.shownStatus(a))
      : unpinned;
    const list = [...pinned, ...rest];
    return {
      sort,
      all,
      now,
      byPriority,
      collapsed: narrow(),
      shown: focused()?.agent,
      list,
      label,
      paneBranches,
      details: agentDetails(list, label),
      groups: this.makeGroups(pinned, rest, groupOf, byPriority, urgency),
    };
  }

  // An agent's urgency is its own or its most urgent sub-agent's.
  urgencies(list, all) {
    // A helper's done is its own tile's news and does not lift the parent.
    const kids = (a) =>
      this.tree(all, a.address).map((s) => {
        const st = kidStatus(s.t, this.listed);
        return RANK[st === "done" ? "idle" : st] ?? 0;
      });
    return new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...kids(a))]));
  }

  byUrgency(list, urgency) {
    const rankOf = (a) => urgency.get(a.address);
    return [...list].sort(
      (x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq,
    );
  }

  // Groups in list order: spaces (grouped) or priority sections. Agents of a
  // space are next to each other in agents(), so neighbours make a group.
  makeGroups(pinned, rest, groupOf, byPriority, urgency) {
    const groups = pinned.length
      ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }]
      : [];
    for (const a of rest) {
      const rank = urgency.get(a.address) || RANK.idle;
      const group = groupOf ? groupOf(a) : { id: `sec-${rank}`, label: SECTION[rank] };
      if (groups.at(-1)?.id === group.id) groups.at(-1).members.push(a);
      else
        groups.push({ ...group, status: byPriority ? SECTION_STATUS[rank] : null, members: [a] });
    }
    return groups;
  }

  // A helper fold: the person's last choice wins over layoutOptions().helpers;
  // a helper that needs you is always shown (forced) until it clears.
  helperFold(address, subs) {
    const listed = this.listed ?? new Map();
    const forced = subs.some((s) => kidStatus(s.t, listed) === "blocked");
    const choices = helperChoices();
    const byDefault = (layoutOptions()?.helpers ?? "show") === "folded";
    return (choices[address] ?? byDefault) && !forced;
  }

  toggleFold(id, cx) {
    const isAgent = this.listed?.has(id) || agents().some((a) => a.address === id);
    if (isAgent) {
      const subs = this.tree(terminals(), id);
      const folded = this.helperFold(id, subs);
      saveHelperChoices({ ...helperChoices(), [id]: !folded });
      if (!folded) this.folded.add(id);
      else this.folded.delete(id);
    } else if (!this.folded.delete(id)) {
      this.folded.add(id);
    }
    cx.notify();
  }

  // ── Drawing ───────────────────────────────────────────────────────────────

  heading(sort, t) {
    const list = agents();
    const needs = list.filter((a) => this.shownStatus(a) === "blocked").length;
    const title = h_flex()
      .gap(6)
      .items_center()
      .child(div().text_size(TEXT.label).font_medium().text_color(t.dim).child("Agents"))
      .when(list.length > 0, (el) =>
        el.child(div().text_size(TEXT.label).text_color(t.dim).opacity(0.8).child(String(list.length))),
      )
      .when(needs > 0, (el) =>
        el.child(div().text_size(TEXT.label).text_color(t.blocked).child(`${needs} ${needs === 1 ? "needs" : "need"} you`)),
      );
    return h_flex()
      .px(16)
      .h(41)
      .pt(14)
      .pb(5)
      .flex_none()
      .items_center()
      .justify_between()
      .child(title)
      .child(this.renderSortMenu(sort));
  }

  emptyMessage(t) {
    return div()
      .px(12)
      .text_size(TEXT.small)
      .text_color(t.dim)
      .child(
        "No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not.",
      );
  }

  // Under the compact rail, the way back to the full sidebar.
  railHeader(view, t) {
    // A small pill like the tiles' number badges, so the count reads as part of the rail.
    return h_flex()
      .h(30)
      .flex_none()
      .items_center()
      .justify_center()
      .child(
        h_flex()
          .h(20)
          .px(5)
          .gap(3)
          .items_center()
          .rounded(10)
          .bg(t.foreground + "0a")
          .border(1)
          .border_color(t.border)
          .child(Icon("bot", 11).text_color(t.muted))
          .child(
            div()
              .font_family("JetBrains Mono")
              .text_size(10)
              .font_medium()
              .text_color(t.muted)
              .child(String(view.list.length)),
          ),
      );
  }

  expandRow(t) {
    return h_flex()
      .h(28)
      .items_center()
      .justify_center()
      .child(
        div()
          .id("collapse")
          .text_size(TEXT.body)
          .text_color(t.dim)
          .hover((s) => s.text_color(t.foreground))
          .on_click(toggleSidebar)
          .child("»"),
      );
  }

  // Opens the group holding the agent in front, so its row exists; true once one holds it.
  unfoldFront(view) {
    let found = false;
    for (const group of view.groups) {
      const holds = group.members.some(
        (a) =>
          a.address === view.shown ||
          this.tree(view.all, a.address).some((s) => s.t.address === view.shown),
      );
      if (!holds) continue;
      found = true;
      this.folded.delete(group.id);
    }
    return found;
  }

  groupRows(group, index, view, t) {
    const members = this.folded.has(group.id)
      ? []
      : group.members.flatMap((a, i) => this.agentWithSubs(a, i, view, t));
    return [this.groupHeader(group, index, view, t), ...members];
  }

  // Folded, a group's header also says its most urgent state.
  groupHeader(group, index, view, t) {
    const folded = this.folded.has(group.id);
    const top = group.members.reduce(
      (most, a) => {
        const st = this.shownStatus(a);
        return (RANK[st] ?? 0) > (RANK[most] ?? 0) ? st : most;
      },
      null,
    );
    const showTop = folded && !view.byPriority && top && top !== "idle";
    return GroupHeader({
      id: group.id,
      label: group.label,
      count: group.members.length,
      labelColor: t[group.status],
      folded,
      divided: index > 0,
      action: showTop ? this.status(t, { status: top }, true) : null,
      onClick: (cx) => this.toggleFold(group.id, cx),
    });
  }

  agentWithSubs(a, i, view, t) {
    const subs = this.tree(view.all, a.address);
    const folded = this.helperFold(a.address, subs);
    const row = view.collapsed ? this.railRow(a, i, t, view) : this.agentRow(a, subs, view, t, folded);
    const shownAt = subs.findIndex((s) => s.t.address === view.shown);
    // A sub-agent in front under a folded helper tree has no row: its parent's stands in.
    if (a.focused || (shownAt >= 0 && !view.collapsed && folded)) this.activeEl = row;
    if (!view.collapsed && folded) return [row];
    const sub = view.collapsed
      ? (s, j) => this.railSubRow(s, t, view, j === subs.length - 1)
      : (s) => this.subRow(t, s, view.shown, view.byPriority);
    const rows = [row, ...subs.map(sub)];
    if (shownAt >= 0) this.activeEl = rows[shownAt + 1];
    return rows;
  }

  // Rail sub-agent: a small tile on a line down from its parent's tile, ringed by its status.
  // The rail has no room to indent deeper levels, so every descendant hangs off the same line.
  railSubRow(s, t, view, last) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const draft = this.draftAddresses.has(k.address);
    const label = k.name || k.template || k.program?.name || k.address;
    const ring = st === "idle"
      ? idleRingColor(t, this.showDrafts, draft)
      : ({ working: t.working + "40", blocked: t.blocked, done: t.done }[st] ?? t.border);
    const mark = icon(k.program, 10, k.program?.color ?? t.foreground);
    return h_flex()
      .id(`rail-sub-${k.address}`)
      .h(24)
      .flex_none()
      .justify_center()
      .when(k.address === view.shown, (el) => el.bg(t.selected))
      .tooltip(draft ? label + " · Draft" : label)
      .hover((el) => el.bg(t.hover))
      .on_click(() => this.openSub(k))
      .child(
        div()
          .relative()
          .w(28)
          .h(24)
          .when(!last, (el) =>
            el.child(div().absolute().left(4).top(0).w(6).h(24).border_l(1.5).border_color(t.input)),
          )
          .child(
            div()
              .absolute()
              .left(4)
              .top(-5)
              .w(6)
              .h(17)
              .border_l(1.5)
              .border_b(1.5)
              .rounded_bl(5)
              .border_color(t.input),
          )
          .child(
            div()
              .absolute()
              .left(10)
              .top(3)
              .size(18)
              .rounded_full()
              .bg(t.surface)
              .border(1.5)
              .border_color(ring)
              .flex()
              .items_center()
              .justify_center()
              .when(Boolean(mark), (el) => el.child(mark))
              .when(st === "working", (el) =>
                el.child(Icon("ring-gap", 18).absolute().left(-1.5).top(-1.5).text_color(t.working).spin(1100)),
              ),
          )
          .when(this.showDrafts && draft, (el) =>
            el.child(
              div()
                .absolute()
                .right(0)
                .top(0)
                .size(10)
                .rounded(5)
                .bg(t.raised)
                .border(1)
                .border_color(t.border)
                .flex()
                .items_center()
                .justify_center()
                .child(Icon("pencil", 7).text_color(t.muted)),
            ),
          ),
      );
  }

  // Compact row: the agent's tile alone.
  railRow(a, i, t, view) {
    return h_flex()
      .id(`ag-${a.address}`)
      .relative()
      .h(38)
      .flex_none()
      .items_center()
      .justify_center()
      .when(a.focused, (el) =>
        el.bg(t.selected).child(
          div()
            .absolute()
            .left(0)
            .top(8)
            .bottom(8)
            .w(3)
            .bg(t.accent)
            .rounded_r(2),
        ),
      )
      .tooltip(this.draftAddresses.has(a.address) ? view.label(a) + " · Draft" : view.label(a))
      .hover((s) => s.bg(t.hover))
      .on_click(() => run("pane.focus", { pane: a.pane }))
      .child(this.tile(a, i, t));
  }

  // The agent's icon on a round tile whose ring is its status, and its number
  // as a badge on the tile's corner.
  tile(a, i, t) {
    const st = this.shownStatus(a);
    const draft = this.draftAddresses.has(a.address);
    const ring = st === "idle"
      ? idleRingColor(t, this.showDrafts, draft)
      : ({ working: t.working + "40", blocked: t.blocked, done: t.done }[st] ?? t.border);
    const p = a.program;
    const mark = icon(p, 14, p?.color ?? t.foreground);
    return div()
      .relative()
      .size(28)
      .flex_none()
      .when(st === "blocked", (el) =>
        el.child(div().absolute().left(-3).top(-3).size(34).rounded_full().bg(t.blocked + "26")),
      )
      .child(
        div()
          .size(28)
          .rounded_full()
          .bg(t.surface)
          .border(2)
          .border_color(ring)
          .flex()
          .items_center()
          .justify_center()
          .child(
            mark ??
              div()
                .text_size(TEXT.small)
                .text_color(t.muted)
                .child((p?.name ?? "?").slice(0, 1).toUpperCase()),
          ),
      )
      .when(st === "working", (el) =>
        el.child(Icon("ring-gap", 28).absolute().left(0).top(0).text_color(t.working).spin(1100)),
      )
      .when(this.showDrafts && draft, (el) =>
        el.child(
          div()
            .absolute()
            .right(-4)
            .top(-4)
            .size(13)
            .rounded(7)
            .bg(t.raised)
            .border(1)
            .border_color(t.border)
            .flex()
            .items_center()
            .justify_center()
            .child(Icon("pencil", 8).text_color(t.muted)),
        ),
      )
      .child(
        div()
          .absolute()
          .right(-5)
          .bottom(-3)
          .min_w(13)
          .h(13)
          .px(3)
          .rounded(7)
          .bg(t.raised)
          .border(1)
          .border_color(t.border)
          .flex()
          .items_center()
          .justify_center()
          .font_family("JetBrains Mono")
          .text_size(9)
          .text_color(a.focused ? t.foreground : t.muted)
          .child(String(i + 1)),
      );
  }

  // Expanded row: the rail's tile, then the agent's task over where it runs and for how long.
  agentRow(a, subs, view, t, folded = false) {
    const hovered = this.hovered === a.address;
    const when = this.since(a);
    // An agent on another machine (`vps/t7`) says which.
    const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
    const branch = view.paneBranches.get(a.pane);
    const facts = [machine, a.space_name, branch, when ? duration(view.now - when) : null];
    // Without a named tab, the agent's own title, unless it is a path, user@host or the program's name.
    const own = clean(a.title);
    const bare = (a.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, "");
    const telling =
      own && own !== a.program?.name && !/^[~/]|^[A-Za-z]:\\/.test(bare) && !own.includes("@");
    const task = view.details.get(a.address) ?? (telling ? own : a.program?.name || view.label(a));
    const idle = this.shownStatus(a) === "idle" && !a.focused;
    return h_flex()
      .id(`ag-${a.address}`)
      .px(8)
      .py(6)
      .flex_none()
      .rounded(8)
      .items_center()
      .gap(10)
      .when(a.focused, (el) => el.bg(t.selected))
      .when(this.draftAddresses.has(a.address), (el) => el.tooltip("Unsent draft"))
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_hover((on, cx) => {
        if (on) this.hovered = a.address;
        else if (hovered) this.hovered = null;
        cx.notify();
      })
      .on_click(() => run("pane.focus", { pane: a.pane }))
      .child(this.agentIcon(a, this.tile(a, view.list.indexOf(a), t), subs))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(2)
          .child(div().truncate().font_medium().text_color(idle ? t.muted : t.foreground).child(task))
          .child(
            div()
              .truncate()
              .text_size(TEXT.caption)
              .text_color(t.muted)
              .child(facts.filter(Boolean).join(" · ")),
          ),
      )
      .when(subs.length > 0, (el) => el.child(this.foldButton(a, subs, t, folded)))
      .when(hovered, (el) => el.child(this.pinButton(a, t)));
  }

  // With sub-agents, clicking the icon folds them.
  agentIcon(a, pic, subs) {
    return div()
      .id(`agent-fold-${a.address}`)
      .when(subs.length > 0, (el) =>
        el.on_click((_e, cx) => {
          cx.stop_propagation();
          this.toggleFold(a.address, cx);
        }),
      )
      .child(pic);
  }

  // The fold chevron; folded, the count too, colored by the most urgent one.
  foldButton(a, subs, t, folded = false) {
    const statuses = subs.map((s) => kidStatus(s.t, this.listed));
    const top = statuses.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
    const open = !folded;
    return div()
      .id(`fold-${a.address}`)
      .h(18)
      .px(3)
      .gap(3)
      .flex()
      .items_center()
      .rounded(4)
      .text_size(TEXT.caption)
      .text_color(open ? t.dim : top === "idle" ? idleColor(t) : (t[top] ?? t.dim))
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.toggleFold(a.address, cx);
      })
      .child(Icon(`chevron-${open ? "down" : "right"}`, 11))
      .when(!open, (el) => el.child(String(subs.length)));
  }

  pinButton(a, t) {
    const pinned = this.pins.includes(a.address);
    return div()
      .id(`pin-${a.address}`)
      .flex_none()
      .p(2)
      .rounded(4)
      .text_color(t.dim)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(pinned ? "Unpin" : "Pin to the top")
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.setPins(pinned ? this.pins.filter((p) => p !== a.address) : [...this.pins, a.address]);
        // The row moves away from under the pointer, and no hover-out comes.
        this.hovered = null;
        cx.notify();
      })
      .child(Icon(pinned ? "pin-off" : "pin", 13));
  }
}
