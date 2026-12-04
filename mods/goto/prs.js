// GitHub PRs for local panes, refreshed off the render path.
// Pure on purpose: refreshPrs gets the host functions from main.js, so node can run it (test/prs.test.mjs) without herdr.
const FIELDS = "number,title,state,isDraft,headRefName,isCrossRepository,url";
const BOUND_FIELDS = "number,title,state,isDraft,url";
const MIN = 60_000;
const TTL = { open: 2 * MIN, done: 60 * MIN, none: 10 * MIN, failed: MIN / 2 };

// The PR a branch belongs to, from `gh pr list --json` items: same-repo heads only, an open one first, else the newest.
export function pickPr(items, branch) {
  const mine = (Array.isArray(items) ? items : []).filter((i) => i.headRefName === branch && !i.isCrossRepository);
  const open = mine.filter((i) => i.state === "OPEN");
  const pool = open.length ? open : mine;
  if (!pool.length) return null;
  const { number, title, state, isDraft, url } = pool.reduce((a, b) => (b.number > a.number ? b : a));
  return { number, title, state, isDraft: !!isDraft, url };
}

export function prText(pr) {
  if (!pr) return "";
  const tag = pr.state === "MERGED" ? " · merged" : pr.state === "CLOSED" ? " · closed" : pr.isDraft ? " · draft" : "";
  return `#${pr.number} ${pr.title}${tag}`;
}

// How long a cache entry { at, pr, failed } stays good.
export function ttlOf(entry) {
  if (entry.failed) return TTL.failed;
  if (!entry.pr) return TTL.none;
  return entry.pr.state === "OPEN" ? TTL.open : TTL.done;
}

const fresh = (entry, now) => !!entry && now - entry.at < ttlOf(entry);

// Reads `gh pr list` in `cwd`; null when it fails.
async function ghList(exec, cwd, args) {
  try {
    const r = await exec("gh", ["pr", "list", ...args, "--state", "all", "--json", FIELDS], { cwd, timeout: 15000 });
    if (r.code !== 0) return null;
    const items = JSON.parse(r.stdout);
    return Array.isArray(items) ? items : null;
  } catch { return null; }
}

async function ghBoundPr(exec, cwd, binding) {
  const [repo, number] = binding.split("#");
  try {
    const r = await exec("gh", ["pr", "view", number, "--repo", repo, "--json", BOUND_FIELDS], { cwd, timeout: 15000 });
    if (r.code !== 0) return null;
    const pr = JSON.parse(r.stdout);
    return pr?.number === Number(number) && typeof pr.title === "string" ? pr : null;
  } catch { return null; }
}

async function git(exec, cwd, args) {
  try {
    const r = await exec("git", ["-C", cwd, ...args], { timeout: 15000 });
    return r.code === 0 ? r.stdout.trim() : "";
  } catch { return ""; }
}

async function readRepoContext(exec, cwd) {
  const config = await git(exec, cwd, ["config", "--get-regexp", "^branch\\..*\\.herdr-pr$"]);
  const bindings = new Map();
  for (const line of config.split(/\r?\n/)) {
    const match = /^branch\.(\S+)\.herdr-pr[ \t]+([\w.-]+\/[\w.-]+#[1-9][0-9]*)[ \t]*$/.exec(line);
    if (match) bindings.set(match[1], match[2]);
  }
  const head = await git(exec, cwd, ["rev-parse", "--abbrev-ref", "origin/HEAD"]);
  const defaults = head.startsWith("origin/") ? [head.slice(7)] : ["main", "master"];
  return { bindings, defaults };
}

const remoteTerminal = (address) => /^[^/:]+[/:]/.test(address ?? "");
const absolute = (cwd) => /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(cwd ?? "");

export function localTerminalsByAddress(terminals) {
  return new Map(terminals.filter((t) => !t.machine && !t.machine_id && !remoteTerminal(t.address))
    .map((t) => [t.address, t]));
}

export function panePrContext(pane, space, terminals) {
  if (space.machine || space.machine_id || pane.machine || pane.machine_id || pane.mod || remoteTerminal(pane.terminal)) return null;
  const terminal = terminals.get(pane.terminal);
  const program = pane.program ?? terminal?.program;
  const names = [pane.app, program?.key, program?.name].map((name) => name?.toLowerCase());
  const label = names.some((name) => ["claude", "claude-code", "claude code"].includes(name)) ? "claude.cwd"
    : names.some((name) => name === "agy" || name === "antigravity") ? "agy.cwd" : null;
  const agentCwd = !program?.shell && program?.agent !== false && label && terminal?.labels?.[label]?.trim();
  // A statusline can report a worktree distinct from the process location.
  // Resolve that checkout's branch with git, never with pane.branch.
  if (absolute(agentCwd) && agentCwd !== pane.cwd) return { cwd: agentCwd, branch: "", key: `${agentCwd}::` };
  if (!absolute(pane.cwd) || !pane.branch || pane.branch === "HEAD") return null;
  return { cwd: pane.cwd, branch: pane.branch, key: `${pane.cwd}::${pane.branch}` };
}

async function eachLimited(items, run) {
  const jobs = items[Symbol.iterator]();
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (const item of jobs) await run(item);
  }));
}

// A blank branch in the published key denotes a label cwd; that checkout's
// branch is resolved by git and included with the PR. Never throws.
let refreshing;
export function refreshPrs(api) {
  return refreshing ??= loadPrs(api).finally(() => { refreshing = null; });
}

async function loadPrs({ exec, panes, spaces, terminals = () => [], shared, setShared }) {
  try {
    const cache = JSON.parse(JSON.stringify(shared("goto.prcache") ?? {}));
    cache.lists ??= {};
    cache.heads ??= {};
    cache.bound ??= {};
    const tabs = new Map(spaces().flatMap((s) => s.tabs.map((t) => [t.id, s])));
    const terminalMap = localTerminalsByAddress(terminals());
    const previous = shared("goto.prs") ?? {};
    const checkouts = new Map();
    const published = {};
    for (const pane of panes()) {
      const space = tabs.get(pane.tab);
      const context = space && panePrContext(pane, space, terminalMap);
      if (!context) continue;
      if (!checkouts.has(context.cwd)) checkouts.set(context.cwd, new Map());
      checkouts.get(context.cwd).set(context.key, context);
    }
    const publish = () => {
      if (JSON.stringify(published) !== JSON.stringify(shared("goto.prs") ?? null)) setShared("goto.prs", { ...published });
    };
    const stagePr = (snapshot, context, branch, pr, binding) => {
      snapshot[context.key] = pr && (binding || !context.branch) ? { ...pr, branch, ...(binding ? { binding } : {}) } : pr;
    };

    const repos = new Map();
    await eachLimited(checkouts, async ([cwd, contexts]) => {
      const key = await git(exec, cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      if (!key) return;
      const effectiveBranch = contexts.has(`${cwd}::`) ? await git(exec, cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]) : "";
      if (!repos.has(key)) {
        repos.set(key, { cwd, branches: new Map(), metadata: readRepoContext(exec, cwd) });
      }
      const { branches, metadata } = repos.get(key);
      const { bindings, defaults } = await metadata;
      for (const context of contexts.values()) {
        const branch = context.branch || effectiveBranch;
        const binding = bindings.get(branch);
        if (!branch || branch === "HEAD" || (!binding && defaults.includes(branch))) continue;
        if (!branches.has(branch)) branches.set(branch, { binding, contexts: [] });
        branches.get(branch).contexts.push(context);
        const cached = binding ? cache.bound[binding] : cache.heads[`${key}::${branch}`];
        if (cached) stagePr(published, context, branch, cached.pr, binding);
        else if (!binding && context.branch && Object.hasOwn(previous, context.key) && !previous[context.key]?.binding)
          published[context.key] = previous[context.key];
      }
    });
    publish();

    const now = Date.now();
    await eachLimited(repos, async ([key, repo]) => {
      const updates = {};
      let list = cache.lists[key];
      const stale = [...repo.branches].filter(([branch, { binding }]) => !binding && !fresh(cache.heads[`${key}::${branch}`], now));
      // The repo's list ages like an open PR: it is where state changes (merges) show up.
      const listFresh = !!list && now - list.at < (list.failed ? TTL.failed : TTL.open);
      for (const [branch, { binding, contexts }] of repo.branches) {
        if (!binding) continue;
        let entry = cache.bound[binding];
        if (!fresh(entry, now)) {
          const pr = await ghBoundPr(exec, repo.cwd, binding);
          entry = cache.bound[binding] = { at: now, pr: pr ?? entry?.pr ?? null, failed: !pr };
        }
        for (const context of contexts) stagePr(updates, context, branch, entry.pr, binding);
      }
      if (stale.length && !listFresh) {
        const items = await ghList(exec, repo.cwd, ["--author", "@me", "--limit", "100"]);
        list = cache.lists[key] = items ? { at: now, items } : { at: now, failed: true, items: list?.items ?? [] };
      }
      for (const [branch, { contexts }] of stale) {
        const id = `${key}::${branch}`;
        const old = cache.heads[id];
        let pr = list?.failed ? undefined : pickPr(list?.items, branch);
        if (pr === null) {
          const items = await ghList(exec, repo.cwd, ["--head", branch, "--limit", "5"]);
          pr = items ? pickPr(items, branch) : undefined;
        }
        if (pr === undefined) {
          cache.heads[id] = { at: now, failed: true, pr: old?.pr ?? null };
          continue;
        }
        cache.heads[id] = { at: now, pr };
        for (const context of contexts) stagePr(updates, context, branch, pr);
      }
      Object.assign(published, updates);
      publish();
    });
    if (JSON.stringify(cache) !== JSON.stringify(shared("goto.prcache") ?? null)) setShared("goto.prcache", cache);
  } catch { /* old data stays */ }
}
