// Resumes a Claude session in a terminal that came back as a bare shell, as
// the herdr TUI's resume_agents_on_restore did. herdr-core keeps a terminal
// across a reboot or core restart but restarts it as a new shell in its last
// folder; the Claude statusline left the session in the claude.session and
// claude.dir labels, and the SessionEnd hook removes them when a session ends
// on purpose. This remembers each terminal's shell pid while Claude runs in
// it: the same labels on a shell with a new pid mean the terminal was lost.
// Memory outlives terminals the core doesn't list for a moment, a session
// already running in another terminal on this machine is never resumed, and
// each loss is tried once: it is marked only after its send was attempted, so
// a reload before then retries it. Every lost session is resumed, a few
// seconds apart, after checking again that the terminal is still that shell.
// Only this machine's terminals. Runs as a zero-size block in the layout.
// opencode sessions come back through herdr-core's own resume protocol,
// reported by the plugin in opencode/, so this daemon handles Claude only.
import { View, div } from "gpui-kit";
import { terminals, shared, setShared, hc, notify, checking, home, readTextFile } from "herdr";

const SEEN = "agent-resume.seen";
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const CONTROL = /[\x00-\x1f\x7f]/;
const GAP_MS = 3000;

// A lane's role reached Claude as variables of the shell herdr-spawn started,
// which is gone; the labels it left hold the same values. Both are typed into
// a shell, so only values herdr-spawn could have written count.
const LANE_MODE = /^(unit|driver|orchestrator)$/;
const LANE_OF = /^[A-Za-z0-9][A-Za-z0-9_:.-]*$/;
const laneEnv = ({ lane_mode: mode = "", lane_of: of = "" }) =>
  LANE_MODE.test(mode) && LANE_OF.test(of) ? `LANE_MODE=${mode} LANE_COORDINATOR=${of} ` : "";

// A Claude started by a wrapper script has that script's shell in the
// foreground until it reports itself, but not the terminal's own shell.
const bareShell = (t) => t.program?.shell && (!t.foreground?.pid || t.foreground.pid === t.pid);

const quote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;

// Claude rebuilds the system prompt from its launch options at each compaction,
// so a lane resumed without its brief file loses the brief at the next one.
// Another session opened later in the lane's terminal keeps the lane's labels
// but not the session name herdr-spawn gave the lane, and gets no brief. The
// file is checked first because Claude doesn't start without it.
const GOAL_ID = /^g\.[A-Za-z0-9]{12}$/;
async function laneBrief({ name, labels }) {
  const goal = labels.goal_id ?? "";
  if (!laneEnv(labels) || !GOAL_ID.test(goal)) return "";
  if (!name || labels["claude.title"] !== `lane-${name.replace(/^lane-/, "")}`) return "";
  const file = `${home()}/.local/state/herdr-spawn/goals/${goal}/brief.md`;
  const text = await readTextFile(file).catch(() => null);
  return text ? ` --append-system-prompt-file ${quote(file)}` : "";
}

export default class AgentResume extends View {
  // Resumes wait in one queue so each is sent GAP_MS after the previous one.
  queue = [];
  draining = false;

  enqueue(cx, job) {
    this.queue.push(job);
    if (this.draining) return;
    this.draining = true;
    cx.spawn(async (taskCx) => {
      try {
        while (this.queue.length) {
          try {
            await this.queue.shift()();
          } catch (err) {
            console.log(`agent-resume: ${err?.stack ?? err}`);
          }
          if (this.queue.length) await taskCx.sleep(GAP_MS);
        }
      } finally {
        this.draining = false;
      }
    });
  }

  // Sessions queued or being sent by this instance.
  pending = new Set();

  markSeen(address, session, pid) {
    setShared(SEEN, { ...(shared(SEEN) ?? {}), [address]: { session, pid } });
  }

  resume(t, session, line) {
    return async () => {
      const brief = await laneBrief(t);
      const cur = terminals().find((c) => c.address === t.address);
      const lost =
        cur?.state === "live" &&
        bareShell(cur) &&
        cur.pid === t.pid &&
        cur.labels?.["claude.session"] === session &&
        !terminals().some(
          (c) => !c.address.includes("/") && c.state === "live" && c.program?.agent && c.labels?.["claude.session"] === session,
        );
      if (!lost) {
        this.pending.delete(session);
        return;
      }
      // Not awaited: hc send waits on an unfinished draft and has no timeout.
      hc(["send", t.address, line + brief])
        .catch((e) => ({ code: 1, stderr: String(e) }))
        .then((result) => {
          this.markSeen(t.address, session, t.pid);
          this.pending.delete(session);
          notify(
            result.code === 0
              ? { title: "Resumed Claude", body: t.labels["claude.title"] || session, level: "info" }
              : { title: `Couldn't resume Claude in ${t.address}`, body: result.stderr, level: "error" },
          );
        });
    };
  }

  render(cx) {
    if (checking()) return div().id("agent-resume").size(0);
    const all = terminals().filter((t) => !t.address.includes("/"));
    if (!all.length) return div().id("agent-resume").size(0);
    const seen = shared(SEEN) ?? {};
    const running = new Set(
      all.filter((t) => t.state === "live" && t.program?.agent).map((t) => t.labels?.["claude.session"]),
    );
    const next = Object.fromEntries(
      Object.entries(seen).filter(([address]) => !all.some((t) => t.address === address)),
    );
    for (const t of all) {
      const session = t.labels?.["claude.session"];
      const before = seen[t.address];
      if (t.state !== "live") {
        if (before) next[t.address] = before;
        continue;
      }
      if (!session) continue;
      if (!t.pid || !t.foreground || !bareShell(t)) {
        if (t.program?.agent && t.pid) next[t.address] = { session, pid: t.pid };
        else if (before) next[t.address] = before;
        continue;
      }
      if (before) next[t.address] = before;
      if (!before || before.session !== session || before.pid === t.pid) continue;
      if (!SESSION_ID.test(session) || running.has(session) || this.pending.has(session)) continue;
      const dir = t.labels["claude.dir"];
      // Control characters in the folder would run as typed input in the shell.
      if (dir && CONTROL.test(dir)) continue;
      const line = `${dir ? `cd ${quote(dir)} && ` : ""}${laneEnv(t.labels)}\${HERDR_CLAUDE_BIN:-claude} --resume ${session}`;
      this.pending.add(session);
      this.enqueue(cx, this.resume(t, session, line));
    }
    if (JSON.stringify(seen) !== JSON.stringify(next)) setShared(SEEN, next);
    return div().id("agent-resume").size(0);
  }
}
