// The sidebar: its tabs, options menu, file groups and commit views.
import { div } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list } from "gpui-base";
import { theme, shared, setShared } from "herdr";
import { timeAgo } from "../git/model.js";
import {
  TEXT,
  SIZE,
  SPIN_MS,
  codeFont,
  Icon,
  Chevron,
  Panel,
  PanelHeader,
  HeaderTab,
  IconButton,
  TextButton,
  GroupHeader,
  Row,
  DiffStat,
  StatusLetter,
  Message,
  Menu,
  MenuLabel,
  MenuDivider,
  MenuOption,
  TextBox,
  SplitButton,
  SplitTrigger,
} from "./ui.js";
import {
  FILE_ACTION_HIT_WIDTH,
  GROUP_DIVIDER_GAP,
  NOTICE_HEIGHT,
  buildChangesList,
  buildCommitChangesList,
  pressFromRight,
  isActionHit,
} from "./changes-list.js";

const VIEWS = [
  { id: "flat", label: "Flat", icon: "flat" },
  { id: "tree", label: "Tree", icon: "tree" },
];
const LAYOUTS = [
  { id: "inline", label: "Inline", icon: "diff-inline" },
  { id: "split", label: "Side by side", icon: "diff-split" },
];

export const sidebarMethods = {
  // ── Preferences ───────────────────────────────────────────────────────────

  setTab(tab, cx) {
    this.tab = tab;
    localStorage.setItem("tab", tab);
    if (tab === "commit") this.loadCommits(cx);
    cx.notify();
  },

  setView(view, cx) {
    this.view = view;
    localStorage.setItem("view", view);
    cx.notify();
  },

  toggleGroup(scope, cx) {
    if (!this.collapsed.delete(scope)) this.collapsed.add(scope);
    this.collapsedVersion = (this.collapsedVersion ?? 0) + 1;
    localStorage.setItem("collapsed", JSON.stringify([...this.collapsed]));
    cx.notify();
  },

  toggleFolder(scope, path, cx) {
    const key = `${scope}:${path}`;
    if (!this.closed.delete(key)) this.closed.add(key);
    this.closedVersion = (this.closedVersion ?? 0) + 1;
    cx.notify();
  },

  setDiffLayout(style, cx) {
    this.diffLayout = style;
    localStorage.setItem("diff-layout", style);
    setShared("better-changes.diff-layout", style);
    cx.notify();
  },

  // ── Sidebar ───────────────────────────────────────────────────────────────

  render() {
    if (this.mode === "panel-key") return div();
    if (this.mode === "pane-header") return this.renderPaneHeader();
    if (this.mode === "diff") return this.renderDiff();
    return Panel({ id: "better-changes" })
      .child(this.renderHeader())
      .child(
        this.tab === "commit"
          ? this.selectedCommit
            ? this.renderCommit()
            : this.renderHistory()
          : this.renderChanges(),
      );
  },

  renderHeader() {
    const unpushed = this.committed?.unpushed.size;
    return PanelHeader()
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .ml(-8) // Lines the pills up with the list rows below.
          .gap(4)
          .items_center()
          .role("tab_list")
          .child(
            HeaderTab({
              id: "tab-changes",
              label: "Changes",
              count: this.total || null,
              active: this.tab === "changes",
              onClick: (cx) => this.setTab("changes", cx),
            }),
          )
          .child(
            HeaderTab({
              id: "tab-commit",
              label: "Commits",
              count: unpushed,
              active: this.tab === "commit",
              onClick: (cx) => this.setTab("commit", cx),
            }),
          ),
      )
      .child(
        IconButton({
          id: "refresh",
          icon: "refresh",
          label: "Refresh",
          spinning: this.refreshSpinning,
          onClick: (cx) => this.refreshAll(cx),
        }),
      )
      .child(this.renderMore());
  },

  refreshAll(cx) {
    this.refresh(cx);
    if (this.tab === "commit") this.loadCommits(cx);
    if (this.refreshSpinning) return;
    this.refreshSpinning = true;
    cx.notify();
    cx.timer.after(SPIN_MS, (cx) => this.stopSpinningWhenRead(cx));
  },

  // Git usually answers at once, so the icon always makes a full turn to be seen.
  stopSpinningWhenRead(cx) {
    if (this.loading || this.commitsLoading) {
      cx.timer.after(SPIN_MS, (cx) => this.stopSpinningWhenRead(cx));
      return;
    }
    this.refreshSpinning = false;
    cx.notify();
  },

  renderMore() {
    const option = (group, choice, selected, set) =>
      MenuOption({
        id: `${group}-${choice.id}`,
        icon: choice.icon,
        label: choice.label,
        selected,
        onClick: (cx) => {
          this.menuOpen = false;
          set(choice.id, cx);
          cx.notify();
        },
      });
    return Menu({
      id: "more",
      open: this.menuOpen,
      focus: this.menuFocus,
      onOpenChange: (open, cx) => {
        this.menuOpen = open;
        cx.notify();
      },
      trigger: IconButton({ id: "more-trigger", icon: "more", label: "Options" }),
      children: [
        MenuLabel("Changes"),
        ...VIEWS.map((v) =>
          option("view", v, this.view === v.id, (id, cx) => this.setView(id, cx)),
        ),
        MenuDivider(),
        MenuLabel("Diff"),
        ...LAYOUTS.map((l) =>
          option("layout", l, this.diffLayout === l.id, (id, cx) => this.setDiffLayout(id, cx)),
        ),
      ],
    });
  },

  getChangesList() {
    const limit = this.settings.limits.files;
    const collapsedVersion = this.collapsedVersion ?? 0;
    const closedVersion = this.closedVersion ?? 0;
    const cache = this.changesListCache;
    if (
      cache &&
      cache.files === this.files &&
      cache.committed === this.committed &&
      cache.view === this.view &&
      cache.collapsedVersion === collapsedVersion &&
      cache.closedVersion === closedVersion &&
      cache.total === this.total &&
      cache.limit === limit
    ) {
      return cache.list;
    }
    const list = buildChangesList({
      files: this.files,
      committed: this.committed,
      view: this.view,
      collapsed: this.collapsed,
      closed: this.closed,
      total: this.total,
      limit,
      rowHeight: SIZE.row,
      groupHeight: SIZE.group,
    });
    this.changesListCache = {
      files: this.files,
      committed: this.committed,
      view: this.view,
      collapsedVersion,
      closedVersion,
      total: this.total,
      limit,
      list,
    };
    return list;
  },

  getCommitChangesList() {
    const closedVersion = this.closedVersion ?? 0;
    const cache = this.commitListCache;
    if (
      cache &&
      cache.files === this.commitFiles &&
      cache.view === this.view &&
      cache.closedVersion === closedVersion
    ) {
      return cache.list;
    }
    const list = buildCommitChangesList({
      files: this.commitFiles,
      view: this.view,
      closed: this.closed,
      rowHeight: SIZE.row,
      groupHeight: SIZE.group,
    });
    this.commitListCache = {
      files: this.commitFiles,
      view: this.view,
      closedVersion,
      list,
    };
    return list;
  },

  recordListPress(event) {
    this.lastPressFromRight = pressFromRight(event);
  },

  handleChangesItemClick(key, byKey, cx) {
    const fromRight = this.lastPressFromRight ?? null;
    this.lastPressFromRight = null;
    const item = byKey.get(key);
    if (!item) return;
    if (item.kind === "file") {
      if (
        (item.scope === "unstaged" || item.scope === "staged") &&
        isActionHit(fromRight, FILE_ACTION_HIT_WIDTH)
      ) {
        this.indexAction(item.scope === "unstaged" ? "stage" : "unstage", item.file.path, cx);
        return;
      }
      this.pick(item.file, item.scope, cx);
      return;
    }
    if (item.kind === "group") {
      if (item.bulk && isActionHit(fromRight, item.actionHitWidth)) {
        this.indexAction(item.bulk.action, null, cx);
        return;
      }
      if (item.collapsible) this.toggleGroup(item.scope, cx);
      return;
    }
    if (item.kind === "folder") {
      this.toggleFolder(item.scope, item.path, cx);
    }
  },

  handleCommitItemClick(key, byKey, cx) {
    const item = byKey.get(key);
    if (!item) return;
    if (item.kind === "file") {
      this.pick(item.file, "commit", cx);
      return;
    }
    if (item.kind === "folder") {
      this.toggleFolder("commit", item.path, cx);
    }
  },

  renderChanges() {
    const list = v_flex().id("changes-list").flex_1().min_h(0).p(6);
    if (this.error) return list.child(Message(this.error, true));
    const { items, sizes, byKey } = this.getChangesList();
    if (!items.length) {
      list.child(Message(this.loading || !this.root ? "Loading changes…" : "No changes"));
      return v_flex().id("changes").flex_1().min_h(0).child(list).child(this.renderCommitBox());
    }
    const listId = `changes-list-${this.context ?? "none"}`;
    const virtualList = v_virtual_list(
      listId,
      items.length,
      sizes,
      (i) => items[i].key,
      (range) => {
        const t = theme();
        const open = shared("better-changes.selection");
        return items
          .slice(range.start, range.end)
          .map((item) => this.renderVirtualItem(item, t, open));
      },
    )
      .size_full()
      .on_item_click((key, cx) => this.handleChangesItemClick(key, byKey, cx));

    list.child(
      div()
        .id("changes-list-box")
        .relative()
        .flex_1()
        .min_h(0)
        .w_full()
        .on_mouse_down("left", (e) => this.recordListPress(e))
        .child(virtualList)
        .child(Scrollbar.vertical(listId).viewport_from_layout().absolute().inset_0()),
    );
    return v_flex().id("changes").flex_1().min_h(0).child(list).child(this.renderCommitBox());
  },

  renderCommitBox() {
    const t = theme();
    const hint = this.commitBoxHint();
    return v_flex()
      .id("commit-box")
      .flex_none()
      .p(10)
      .gap(8)
      .border_t(1)
      .border_color(t.border)
      .when(Boolean(this.note), (el) =>
        el.child(
          div()
            .text_size(TEXT.small)
            .text_color(t.ansi1)
            .whitespace_normal()
            .child(this.note ?? ""),
        ),
      )
      .child(
        TextBox({
          id: "commit-message",
          state: this.input,
          focused: this.typing,
          label: "Commit message",
        }),
      )
      .child(this.renderCommitButton())
      .when(Boolean(hint), (el) =>
        el.child(
          div()
            .text_size(TEXT.caption)
            .text_color(this.commitMode === "amend" ? t.working : t.dim)
            .whitespace_normal()
            .child(hint ?? ""),
        ),
      );
  },

  commitBoxHint() {
    if (this.amendLoading) return "Loading the latest commit…";
    if (this.conflicts) return "Resolve conflicts and stage the files before committing.";
    if (this.commitMode === "amend") {
      return "Amend rewrites the latest commit. Unstaged changes stay untouched.";
    }
    return null;
  },

  commitButtonLabel() {
    if (this.operation === "commit") return "Committing…";
    if (this.operation === "amend") return "Amending…";
    return this.commitMode === "amend" ? "Amend" : "Commit";
  },

  renderCommitButton() {
    const amend = this.commitMode === "amend";
    return SplitButton({
      id: "commit",
      icon: amend ? "amend" : "commit",
      label: this.commitButtonLabel(),
      enabled: this.canCommit(),
      primary: !amend,
      onClick: (cx) => this.commit(cx),
      menu: this.renderCommitMenu(),
    });
  },

  renderCommitMenu() {
    const amend = this.commitMode === "amend";
    const choose = (mode) => (cx) => this.setCommitMode(mode, cx);
    const options = [
      MenuOption({
        id: "mode-commit",
        icon: "commit",
        label: "Commit",
        selected: !amend,
        onClick: choose("commit"),
      }),
    ];
    if (this.hasHead) {
      options.push(
        MenuOption({
          id: "mode-amend",
          icon: "amend",
          label: "Amend",
          selected: amend,
          onClick: choose("amend"),
        }),
      );
    }
    return Menu({
      id: "commit-menu",
      open: this.commitMenuOpen,
      focus: this.commitMenuFocus,
      anchor: "bottom_right",
      onOpenChange: (open, cx) => {
        this.commitMenuOpen = open;
        cx.notify();
      },
      trigger: SplitTrigger({ id: "commit-options", label: "Commit options" }),
      children: options,
    });
  },

  renderVirtualItem(item, t, open) {
    if (item.kind === "group") return this.virtualGroupRow(item, t);
    if (item.kind === "folder") return this.virtualFolderRow(item, t);
    if (item.kind === "file") return this.virtualFileRow(item, t, open);
    return Message(item.text, false, t).w_full().h(NOTICE_HEIGHT);
  },

  virtualGroupRow(item, t) {
    const header = GroupHeader({
      id: `group-${item.scope}`,
      label: item.label,
      count: item.count,
      detail: item.detail,
      danger: item.danger,
      collapsed: item.collapsed,
      divided: item.divided,
      divideMargin: false,
      collapsible: item.collapsible,
      action:
        item.bulk &&
        TextButton({
          id: `${item.bulk.action}-all`,
          icon: item.bulk.icon,
          label: item.bulk.label,
          t,
        }),
      t,
    });
    return item.divided
      ? div()
          .w_full()
          .h(SIZE.group + GROUP_DIVIDER_GAP)
          .pt(GROUP_DIVIDER_GAP)
          .child(header)
      : header;
  },

  virtualFolderRow(item, t) {
    const key = `${item.scope}:${item.path}`;
    return Row({
      id: `folder-${key}`,
      depth: item.depth,
      stem: !item.closed,
      t,
    })
      .child(Chevron(!item.closed, t))
      .child(div().flex_1().min_w(0).truncate().child(item.name));
  },

  virtualFileRow(item, t, open) {
    const { file, scope, depth } = item;
    const parts = file.path.split("/");
    const name = parts.pop();
    const tree = this.view === "tree";
    const stats =
      scope === "staged" ? file.stagedStats : scope === "unstaged" ? file.unstagedStats : file;
    const status =
      scope === "staged"
        ? file.stagedStatus
        : scope === "unstaged"
          ? file.unstagedStatus
          : file.status;
    const row = Row({
      id: `file-${scope}-${file.path}`,
      depth,
      selected: open?.path === file.path && open?.scope === scope,
      t,
    }).child(Icon("file", 14).text_color(t.muted));
    if (tree) row.child(div().flex_1().min_w(0).truncate().child(name));
    else
      row.child(
        h_flex()
          .flex_1()
          .min_w(0)
          .gap(6)
          .items_center()
          .child(div().max_w(190).flex_none().truncate().child(name))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(TEXT.small)
              .text_color(t.dim)
              .child(parts.join("/")),
          ),
      );
    if (file.conflict)
      row.child(
        div().flex_none().text_size(TEXT.caption).text_color(t.ansi1).child(file.conflictKind),
      );
    else row.child(DiffStat(stats, t)).child(StatusLetter(status, t));
    if (scope === "unstaged")
      row.child(
        IconButton({
          id: `stage-${file.path}`,
          icon: "plus",
          label: "Stage",
          small: true,
          t,
        }),
      );
    if (scope === "staged")
      row.child(
        IconButton({
          id: `unstage-${file.path}`,
          icon: "minus",
          label: "Unstage",
          small: true,
          t,
        }),
      );
    return row;
  },

  renderHistory() {
    const list = v_flex().id("commit-list").flex_1().min_h(0).overflow_y_scrollbar().p(6);
    if (this.commitsError) return list.child(Message(this.commitsError, true));
    if (!this.commits.length)
      return list.child(
        Message(this.commitsLoading || !this.root ? "Loading history…" : "No commits yet"),
      );
    this.groupsDrawn = 0;
    const remote = this.committed;
    const more = this.commitsDone ? "" : "+";
    const local = this.branch ?? "HEAD";
    if (!remote) {
      this.addCommits(list, {
        scope: "branch",
        label: local,
        count: `${this.commits.length}${more}`,
        commits: this.commits,
        withMore: true,
      });
      return list;
    }
    const notPulled = (n) => (n ? `${n} not pulled` : null);
    const detail = (...parts) => parts.filter(Boolean).join(" · ");
    const head = this.remoteHead;
    const pushed = this.commits.filter((c) => !remote.unpushed.has(c.hash));
    this.addCommits(list, {
      scope: "branch",
      label: local,
      count: remote.unpushed.size,
      commits: this.commits.filter((c) => remote.unpushed.has(c.hash)),
    });
    if (head && head.target !== remote.name) {
      // A feature branch: what the remote branch has, then the default branch under it.
      const onBranch = pushed.filter((c) => head.ahead.has(c.hash));
      const onDefault = pushed.filter((c) => !head.ahead.has(c.hash));
      this.addCommits(list, {
        scope: "remote",
        label: remote.name,
        count: onBranch.length,
        commits: onBranch,
        detail: notPulled(this.behind),
      });
      this.addCommits(list, {
        scope: "default",
        label: head.name,
        count: `${onDefault.length}${more}`,
        commits: onDefault,
        detail: detail(head.target, notPulled(head.behind)),
        withMore: true,
      });
      return list;
    }
    this.addCommits(list, {
      scope: "remote",
      label: remote.name,
      count: `${pushed.length}${more}`,
      commits: pushed,
      detail: detail(head?.name, notPulled(this.behind)),
      withMore: true,
    });
    return list;
  },

  addCommits(list, { scope, label, count, commits, detail, withMore = false }) {
    if (!commits.length) return;
    const t = theme();
    const collapsed = this.collapsed.has(scope);
    list.child(
      GroupHeader({
        id: `group-${scope}`,
        label,
        count,
        detail,
        collapsed,
        divided: this.groupsDrawn++ > 0,
        onClick: (cx) => this.toggleGroup(scope, cx),
      }),
    );
    if (collapsed) return;
    for (const commit of commits) list.child(this.commitRow(commit));
    if (withMore && !this.commitsDone)
      list.child(
        Row({ id: "commits-more", onClick: (cx) => this.loadCommits(cx, true) })
          .justify_center()
          .text_size(TEXT.small)
          .text_color(t.muted)
          .child(this.commitsLoading ? "Loading…" : "Load more"),
      );
  },

  commitRow(commit) {
    const t = theme();
    return h_flex()
      .id(`commit-${commit.hash}`)
      .flex_none()
      .px(8)
      .py(6)
      .gap(8)
      .items_center()
      .rounded(7)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.openCommit(commit, cx))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(1)
          .child(div().truncate().child(commit.subject))
          .child(
            div()
              .truncate()
              .text_size(TEXT.caption)
              .text_color(t.dim)
              .child(`${commit.author} · ${timeAgo(commit.at)}`),
          ),
      )
      .child(
        div()
          .flex_none()
          .text_size(TEXT.caption)
          .text_color(t.dim)
          .font_family(codeFont())
          .child(commit.short),
      );
  },

  renderCommit() {
    return v_flex()
      .id("commit-detail")
      .flex_1()
      .min_h(0)
      .child(this.renderCommitTopRow())
      .child(this.renderCommitAbout())
      .child(this.renderCommitChanges());
  },

  // Only a commit the remote has can be opened there.
  commitUrl(commit) {
    if (!this.repo || this.committed?.unpushed.has(commit.hash)) return null;
    return `https://github.com/${this.repo}/commit/${commit.hash}`;
  },

  renderCommitTopRow() {
    const t = theme();
    const commit = this.selectedCommit;
    const url = this.commitUrl(commit);
    const row = PanelHeader()
      .px(8)
      .gap(4)
      .child(
        IconButton({
          id: "commit-back",
          icon: "chevron-left",
          label: "Back to commits",
          onClick: (cx) => {
            this.selectedCommit = null;
            this.commitToken++;
            cx.notify();
          },
        }),
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(TEXT.small)
          .text_color(t.dim)
          .font_family(codeFont())
          .child(commit.short),
      );
    if (url) {
      row.child(
        IconButton({
          id: "commit-open",
          icon: "external-link",
          label: "Open on GitHub",
          onClick: (cx) => cx.open_url(url),
        }),
      );
    }
    return row;
  },

  renderCommitAbout() {
    const t = theme();
    const commit = this.selectedCommit;
    const when = new Date(commit.at * 1000).toLocaleString();
    const about = v_flex()
      .id("commit-about")
      .flex_none()
      .max_h(220)
      .overflow_y_scrollbar()
      .px(14)
      .py(10)
      .gap(4)
      .border_b(1)
      .border_color(t.border)
      .child(div().font_medium().whitespace_normal().child(commit.subject))
      .child(
        div()
          .text_size(TEXT.caption)
          .text_color(t.dim)
          .whitespace_normal()
          .child(`${commit.author} · ${when}`),
      );
    if (commit.body) {
      about.child(
        div()
          .pt(6)
          .text_size(TEXT.small)
          .text_color(t.muted)
          .whitespace_normal()
          .child(commit.body),
      );
    }
    return about;
  },

  renderCommitChanges() {
    const changes = v_flex().id("commit-changes").flex_1().min_h(0).p(6);
    if (this.commitFilesError) return changes.child(Message(this.commitFilesError, true));
    if (this.commitFilesLoading) return changes.child(Message("Loading changes…"));
    const { items, sizes, byKey } = this.getCommitChangesList();
    if (!items.length) return changes;
    const listId = `commit-changes-${this.selectedCommit?.hash ?? "none"}`;
    const virtualList = v_virtual_list(
      listId,
      items.length,
      sizes,
      (i) => items[i].key,
      (range) => {
        const t = theme();
        const open = shared("better-changes.selection");
        return items
          .slice(range.start, range.end)
          .map((item) => this.renderVirtualItem(item, t, open));
      },
    )
      .size_full()
      .on_item_click((key, cx) => this.handleCommitItemClick(key, byKey, cx));

    return changes.child(
      div()
        .id("commit-changes-box")
        .relative()
        .flex_1()
        .min_h(0)
        .w_full()
        .child(virtualList)
        .child(Scrollbar.vertical(listId).viewport_from_layout().absolute().inset_0()),
    );
  },
};
