// Pure status derivation, sorting, grouping, and alert transitions for the Lanes panel.
// Mirrors herdr-spawn's `lane.sh board` semantics without spawning processes.

export const STATUS_ORDER = [
  "needs-human",
  "needs-coordinator",
  "exited",
  "stopped",
  "starting",
  "working",
  "done",
  "unknown",
];

export const STATUS_META = {
  "needs-human":       { label: "HUMAN",   section: "Needs human",       color: "blocked", alert: "now" },
  "needs-coordinator": { label: "COORD",   section: "Needs coordinator", color: "ansi3",   alert: "soon" },
  exited:              { label: "EXITED",  section: "Exited",            color: "blocked", alert: "now" },
  stopped:             { label: "STOPPED", section: "Stopped",           color: "ansi3",   alert: "soon" },
  starting:            { label: "START",   section: "Starting",          color: "muted",   alert: "none" },
  working:             { label: "WORK",    section: "Working",           color: "working", alert: "none" },
  done:                { label: "DONE",    section: "Done",              color: "done",    alert: "fyi" },
  unknown:             { label: "UNKNOWN", section: "Unknown",           color: "dim",     alert: "none" },
};

const CTRL_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const NOTE_MAX = 80;
export const REPORT_PREVIEW_MAX = 2400;
export const REPORT_MAX_BYTES = 8192;
export const REPORT_PATH_RE = /^\/tmp\/herdr-spawn-reports-(\d+)\/(\d{9,13}-\d+-\d+)\.md$/;

// POSIX sh bounded reader: verifies exact user-owned 0700 report dir, rejects
// symlinks/non-regular files/wrong owners, and caps bytes before stdout.
export const READ_REPORT_SCRIPT = [
  'p=$1',
  'max=$2',
  'd=${p%/*}',
  'uid=$(id -u)',
  '[ "$d" = "/tmp/herdr-spawn-reports-$uid" ] || exit 11',
  '[ -d "$d" ] && [ ! -L "$d" ] || exit 11',
  '[ -n "$(find "$d" -prune -user "$uid" -perm 0700 -print 2>/dev/null)" ] || exit 11',
  'if [ ! -e "$p" ] && [ ! -L "$p" ]; then exit 10; fi',
  '[ -f "$p" ] && [ ! -L "$p" ] || exit 11',
  '[ -n "$(find "$p" -prune -user "$uid" -type f -print 2>/dev/null)" ] || exit 11',
  'head -c "$max" < "$p"',
].join("\n");

export function parseSafeReportPath(value) {
  if (typeof value !== "string") return null;
  const match = REPORT_PATH_RE.exec(value);
  if (!match) return null;
  return {
    path: value,
    uid: match[1],
    dir: `/tmp/herdr-spawn-reports-${match[1]}`,
    name: `${match[2]}.md`,
  };
}

function utf8ByteLength(str) {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

export function cleanText(value) {
  if (value == null) return "";
  return String(value).replace(CTRL_RE, " ").replace(/\s+/g, " ").trim();
}

export function cleanPreview(value, maxChars = REPORT_PREVIEW_MAX) {
  if (value == null) return "";
  const lines = String(value)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(CTRL_RE, " ").trimEnd());
  const text = lines.join("\n").trim();
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

export function formatBoundedReport(raw, { maxBytes = REPORT_MAX_BYTES, maxChars = REPORT_PREVIEW_MAX } = {}) {
  const input = typeof raw === "string" ? raw : "";
  let truncatedByBytes = utf8ByteLength(input) > maxBytes;
  let slice = input;
  if (truncatedByBytes) {
    // Drop trailing bytes/characters until within maxBytes, plus any trailing U+FFFD from a split UTF-8 codepoint.
    while (slice.length > 0 && utf8ByteLength(slice) > maxBytes) {
      slice = slice.slice(0, -1);
    }
    slice = slice.replace(/\uFFFD+$/, "");
  }
  const preview = cleanPreview(slice, maxChars);
  if (truncatedByBytes && !preview.endsWith("…")) {
    return preview.length >= maxChars ? `${preview.slice(0, maxChars - 1)}…` : `${preview}…`;
  }
  return preview;
}

export async function readBoundedReport(reportPath, { exec, on = null, maxBytes = REPORT_MAX_BYTES, maxChars = REPORT_PREVIEW_MAX } = {}) {
  const parsed = parseSafeReportPath(reportPath);
  if (!parsed) {
    return { ok: false, error: "Report path rejected (not a Herdr lane report path)." };
  }
  if (typeof exec !== "function") {
    return { ok: false, error: "Report reader unavailable." };
  }
  try {
    const result = await exec(
      "sh",
      ["-c", READ_REPORT_SCRIPT, "lanes-board-report", parsed.path, String(maxBytes + 1)],
      { on, timeout: 5000 },
    );
    if (result?.code === 10) {
      return { ok: false, error: "Report file not found (may have expired from /tmp)." };
    }
    if (result?.code === 11) {
      return { ok: false, error: "Report path rejected (unsafe directory, symlink, or owner)." };
    }
    if (result?.code !== 0) {
      return { ok: false, error: "Could not read report file." };
    }
    return { ok: true, text: formatBoundedReport(result.stdout ?? "", { maxBytes, maxChars }) };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  }
}

export function epochOfReport(report, createdMs) {
  if (typeof report === "string" && report.length > 0) {
    const base = (report.split("/").pop() ?? "").replace(/\.md$/, "");
    const first = base.split("-")[0] ?? "";
    if (/^\d+$/.test(first)) return Number(first);
  }
  if (typeof createdMs === "number" && Number.isFinite(createdMs) && createdMs > 0) {
    return Math.floor(createdMs / 1000);
  }
  return null;
}

function pad2(n) {
  return n < 10 ? `0${n}` : String(n);
}

export function formatAge(epochSec, nowSec) {
  if (epochSec == null || !Number.isFinite(epochSec)) return "-";
  const elapsed = Math.max(0, Math.floor(nowSec - epochSec));
  if (elapsed < 60) return `${elapsed}s`;
  if (elapsed < 3600) return `${Math.floor(elapsed / 60)}m`;
  if (elapsed < 86400) {
    return `${Math.floor(elapsed / 3600)}h${pad2(Math.floor((elapsed % 3600) / 60))}m`;
  }
  return `${Math.floor(elapsed / 86400)}d${pad2(Math.floor((elapsed % 86400) / 3600))}h`;
}

export function isLaunchLive(term) {
  if (term?.state !== "live") return false;
  if (!Array.isArray(term.argv) || term.argv.length <= 1) return false;
  const fg = term.foreground?.argv;
  if (!Array.isArray(fg) || fg.length === 0) return false;
  if (fg.length === term.argv.length && fg.every((v, i) => v === term.argv[i])) return true;
  const fgBase = String(fg[0] ?? "").split("/").pop().replace(/^-+/, "");
  const argvBase = String(term.argv[0] ?? "").split("/").pop();
  return fgBase !== argvBase;
}

function readAgentStatus(term) {
  if (typeof term?.status === "string" && term.status.length > 0) return term.status;
  if (term?.status && typeof term.status === "object" && typeof term.status.state === "string") {
    return term.status.state;
  }
  return null;
}

function readAgentMsg(term) {
  if (term?.report && typeof term.report === "object" && typeof term.report.msg === "string") {
    return term.report.msg;
  }
  if (term?.status && typeof term.status === "object" && typeof term.status.msg === "string") {
    return term.status.msg;
  }
  return null;
}

export function deriveStatus(term) {
  const labels = term?.labels && typeof term.labels === "object" ? term.labels : {};
  const agentStatus = readAgentStatus(term);
  const laneState = typeof labels.lane_state === "string" ? labels.lane_state : null;
  const goalStartup = typeof labels.goal_startup === "string" ? labels.goal_startup : null;

  if (agentStatus === "blocked" || goalStartup === "blocked" || goalStartup === "failed") {
    return "needs-human";
  }
  if (laneState === "escalated") return "needs-coordinator";
  if (goalStartup === "pending") return "starting";
  if (
    laneState !== "done" &&
    (term?.state !== "live" || (agentStatus == null && !isLaunchLive(term)))
  ) {
    return "exited";
  }
  if (laneState === "working" && (agentStatus === "idle" || agentStatus === "done")) {
    return "stopped";
  }
  if (laneState === "working") return "working";
  if (laneState === "done") return "done";
  return "unknown";
}

export function statusRank(status) {
  const idx = STATUS_ORDER.indexOf(status);
  return idx >= 0 ? idx : STATUS_ORDER.length - 1;
}

export function buildBoard(terminalList, nowMs = Date.now(), { filterCoordinator = null } = {}) {
  const list = Array.isArray(terminalList) ? terminalList : [];
  const nowSec = Math.floor(nowMs / 1000);
  const byAddress = new Map();
  for (const term of list) {
    if (term?.address) byAddress.set(String(term.address), term);
  }

  const lanes = [];
  for (const term of list) {
    const labels = term?.labels && typeof term.labels === "object" ? term.labels : null;
    const coordinator = labels?.lane_of ? cleanText(labels.lane_of) : "";
    if (!coordinator) continue;
    if (filterCoordinator && coordinator !== filterCoordinator) continue;

    const status = deriveStatus(term);
    const rank = statusRank(status);
    const laneReport = typeof labels.lane_report === "string" ? labels.lane_report : "";
    const epoch = epochOfReport(laneReport, term.created_ms);
    const sortEpoch = epoch ?? nowSec;
    const ageSec = epoch == null ? null : Math.max(0, nowSec - epoch);
    const age = formatAge(epoch, nowSec);

    const agentMsg = readAgentMsg(term);
    const useAgentMsg =
      (status === "stopped" || status === "working" || status === "needs-human") &&
      typeof agentMsg === "string" &&
      agentMsg.length > 0;
    const rawNote = useAgentMsg ? agentMsg : (labels.lane_note ?? "");
    const cleaned = cleanText(rawNote);
    const note = cleaned.length > NOTE_MAX ? `${cleaned.slice(0, NOTE_MAX - 3)}...` : cleaned;

    const safeReport = parseSafeReportPath(laneReport);
    const reportPath =
      safeReport && (status === "done" || status === "needs-coordinator" || status === "working")
        ? safeReport.path
        : null;

    const coordTerm = byAddress.get(coordinator);
    const coordinatorName = coordTerm
      ? cleanText(coordTerm.name || coordTerm.where || coordTerm.title || coordinator)
      : coordinator;

    lanes.push({
      address: cleanText(term.address),
      name: cleanText(term.name || term.address),
      coordinator,
      coordinatorName,
      status,
      rank,
      epoch,
      sortEpoch,
      ageSec,
      age,
      note,
      reportPath,
      humanOwned: labels.lane_owner === "human",
      mode: cleanText(labels.lane_mode || ""),
      goalId: cleanText(labels.goal_id || ""),
      where: cleanText(labels.where || term.where || ""),
    });
  }

  lanes.sort((a, b) => a.rank - b.rank || a.sortEpoch - b.sortEpoch || a.name.localeCompare(b.name));

  const groupMap = new Map();
  for (const lane of lanes) {
    let group = groupMap.get(lane.coordinator);
    if (!group) {
      group = {
        id: lane.coordinator,
        label: lane.coordinatorName,
        minRank: lane.rank,
        lanes: [],
      };
      groupMap.set(lane.coordinator, group);
    }
    if (lane.rank < group.minRank) group.minRank = lane.rank;
    group.lanes.push(lane);
  }
  const groups = [...groupMap.values()].sort(
    (a, b) => a.minRank - b.minRank || a.label.localeCompare(b.label),
  );

  const counts = {
    needsHuman: 0,
    needsCoordinator: 0,
    exited: 0,
    stopped: 0,
    starting: 0,
    working: 0,
    done: 0,
    unknown: 0,
    total: lanes.length,
  };
  for (const lane of lanes) {
    if (lane.status === "needs-human") counts.needsHuman += 1;
    else if (lane.status === "needs-coordinator") counts.needsCoordinator += 1;
    else if (lane.status === "exited") counts.exited += 1;
    else if (lane.status === "stopped") counts.stopped += 1;
    else if (lane.status === "starting") counts.starting += 1;
    else if (lane.status === "working") counts.working += 1;
    else if (lane.status === "done") counts.done += 1;
    else counts.unknown += 1;
  }

  return { lanes, groups, counts };
}

export function evaluateAlerts(lanes, prevMap, { escalationSoonSec = 600 } = {}) {
  const nextMap = new Map();
  const alerts = [];
  const seeded = prevMap instanceof Map;

  for (const lane of lanes) {
    const prev = seeded ? prevMap.get(lane.address) : null;
    const key = `${lane.status}|${lane.reportPath ?? ""}|${lane.epoch ?? ""}`;
    let alertedTier = prev && prev.key === key ? prev.alertedTier : null;

    if (seeded) {
      if ((lane.status === "needs-human" || lane.status === "exited") && alertedTier !== "now") {
        if (!prev || prev.status !== lane.status || prev.key !== key) {
          alerts.push({
            tier: "now",
            level: "error",
            sound: "blocked",
            lane: lane.name,
            address: lane.address,
            status: lane.status,
            title:
              lane.status === "needs-human"
                ? `Lane ${lane.name} needs you`
                : `Lane ${lane.name} exited`,
            body: lane.note || `${lane.coordinatorName} (${lane.age})`,
          });
          alertedTier = "now";
        }
      } else if (
        lane.status === "needs-coordinator" &&
        lane.ageSec != null &&
        lane.ageSec >= escalationSoonSec &&
        alertedTier !== "soon"
      ) {
        alerts.push({
          tier: "soon",
          level: "warning",
          sound: null,
          lane: lane.name,
          address: lane.address,
          status: lane.status,
          title: `Lane ${lane.name} escalation waiting ${lane.age}`,
          body: lane.note || `Coordinator ${lane.coordinatorName}`,
        });
        alertedTier = "soon";
      } else if (
        lane.status === "stopped" &&
        !lane.humanOwned &&
        alertedTier !== "soon" &&
        (!prev || prev.status !== "stopped")
      ) {
        alerts.push({
          tier: "soon",
          level: "warning",
          sound: null,
          lane: lane.name,
          address: lane.address,
          status: lane.status,
          title: `Lane ${lane.name} stopped quietly`,
          body: lane.note || `Coordinator ${lane.coordinatorName}`,
        });
        alertedTier = "soon";
      } else if (
        lane.status === "done" &&
        alertedTier !== "fyi" &&
        prev &&
        prev.status !== "done"
      ) {
        alerts.push({
          tier: "fyi",
          level: "success",
          sound: null,
          lane: lane.name,
          address: lane.address,
          status: lane.status,
          title: `Lane ${lane.name} finished`,
          body: lane.note || `Coordinator ${lane.coordinatorName}`,
        });
        alertedTier = "fyi";
      }
    } else {
      // Initial snapshot seeds state without firing historical notifications.
      if (lane.status === "needs-human" || lane.status === "exited") alertedTier = "now";
      else if (lane.status === "stopped") alertedTier = "soon";
      else if (lane.status === "needs-coordinator" && lane.ageSec != null && lane.ageSec >= escalationSoonSec) {
        alertedTier = "soon";
      } else if (lane.status === "done") alertedTier = "fyi";
    }

    nextMap.set(lane.address, { status: lane.status, key, alertedTier });
  }

  return { alerts, nextMap };
}
