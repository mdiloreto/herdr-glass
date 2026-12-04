// Pure helpers for flattening, sizing, and hit-testing virtualized change lists.
import { fileTree } from "../git/model.js";

export const FILE_ACTION_HIT_WIDTH = 32;
export const GROUP_DIVIDER_GAP = 4;
export const NOTICE_HEIGHT = 48;

export const BULK_ACTIONS = {
  unstaged: { action: "stage", icon: "plus", label: "Stage all", hitWidth: 88 },
  staged: { action: "unstage", icon: "minus", label: "Unstage all", hitWidth: 100 },
};

const EMPTY_SET = new Set();

function closedForScope(closed, scope) {
  if (!closed?.size) return EMPTY_SET;
  const prefix = `${scope}:`;
  const scoped = new Set();
  for (const key of closed) {
    if (key.startsWith(prefix)) scoped.add(key.slice(prefix.length));
  }
  return scoped;
}

function appendScopeRows(target, scope, files, view, closed, rowHeight) {
  const { items, sizes, byKey } = target;
  if (view === "flat") {
    for (const file of files) {
      const key = `file:${scope}:${file.path}`;
      const item = { kind: "file", key, scope, file, depth: 0 };
      items.push(item);
      sizes.push(rowHeight);
      byKey.set(key, item);
    }
    return;
  }
  const scopedClosed = closedForScope(closed, scope);
  for (const row of fileTree(files, scopedClosed)) {
    if (row.kind === "folder") {
      const key = `folder:${scope}:${row.path}`;
      const item = {
        kind: "folder",
        key,
        scope,
        path: row.path,
        name: row.name,
        depth: row.depth,
        closed: scopedClosed.has(row.path),
      };
      items.push(item);
      sizes.push(rowHeight);
      byKey.set(key, item);
    } else {
      const key = `file:${scope}:${row.file.path}`;
      const item = { kind: "file", key, scope, file: row.file, depth: row.depth };
      items.push(item);
      sizes.push(rowHeight);
      byKey.set(key, item);
    }
  }
}

export function buildChangesList({
  files,
  committed,
  view,
  collapsed,
  closed,
  total,
  limit,
  rowHeight = 28,
  groupHeight = 30,
  noticeHeight = NOTICE_HEIGHT,
}) {
  const conflicts = [];
  const staged = [];
  const unstaged = [];
  for (const file of files) {
    if (file.conflict) conflicts.push(file);
    else if (file.unstaged) unstaged.push(file);
    if (file.staged) staged.push(file);
  }

  const target = { items: [], sizes: [], byKey: new Map() };
  let groupsDrawn = 0;

  const addGroup = (scope, label, groupFiles, detail = null, count = groupFiles.length) => {
    if (!groupFiles.length) return;
    const divided = groupsDrawn++ > 0;
    const isCollapsed = collapsed.has(scope);
    const bulk = BULK_ACTIONS[scope] ?? null;
    const key = `group:${scope}`;
    const item = {
      kind: "group",
      key,
      scope,
      label,
      count,
      detail,
      danger: scope === "conflict",
      collapsed: isCollapsed,
      divided,
      collapsible: true,
      bulk,
      actionHitWidth: bulk?.hitWidth ?? 0,
    };
    target.items.push(item);
    target.sizes.push(divided ? groupHeight + GROUP_DIVIDER_GAP : groupHeight);
    target.byKey.set(key, item);
    if (!isCollapsed) appendScopeRows(target, scope, groupFiles, view, closed, rowHeight);
  };

  addGroup("conflict", "Conflicts", conflicts);
  addGroup("staged", "Staged", staged);
  addGroup("unstaged", "Unstaged", unstaged);
  if (committed?.total) {
    addGroup(
      "committed",
      "Committed",
      committed.files,
      `not on ${committed.name}`,
      committed.total,
    );
  }

  if (files.length && total > limit) {
    const key = "notice:limit";
    const item = {
      kind: "notice",
      key,
      text: `Showing the first ${limit.toLocaleString()} changed files.`,
    };
    target.items.push(item);
    target.sizes.push(noticeHeight);
    target.byKey.set(key, item);
  }

  return target;
}

export function buildCommitChangesList({
  files,
  view,
  closed,
  rowHeight = 28,
  groupHeight = 30,
}) {
  const target = { items: [], sizes: [], byKey: new Map() };
  if (!files.length) return target;

  const key = "group:commit";
  const header = {
    kind: "group",
    key,
    scope: "commit",
    label: "Changes",
    count: files.length,
    detail: null,
    danger: false,
    collapsed: false,
    divided: false,
    collapsible: false,
    bulk: null,
    actionHitWidth: 0,
  };
  target.items.push(header);
  target.sizes.push(groupHeight);
  target.byKey.set(key, header);

  appendScopeRows(target, "commit", files, view, closed, rowHeight);
  return target;
}

export function pressFromRight(event) {
  const width = event?.bounds?.width;
  const x = event?.local_position?.x;
  if (typeof width !== "number" || typeof x !== "number") return null;
  if (!Number.isFinite(width) || !Number.isFinite(x)) return null;
  return width - x;
}

export function isActionHit(fromRight, hitWidth) {
  return fromRight !== null && hitWidth > 0 && fromRight >= 0 && fromRight <= hitWidth;
}
