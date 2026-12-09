import { makeWindow, okReport, errorReport } from "../lib/report.js";

// Reads the same saved state as the remote path's parser (scripts/quota/agy.mjs) and must agree with
// it. The mod is installed on its own, so it cannot import that one.
const SOURCE = "agy CLI";
const STALE_AFTER_S = 15 * 60;
const HISTORY_S = 14 * 86_400;
const CLOCK_SKEW_S = 60;
const MAX_ENTRIES = 8;
const FIVE_HOURS_S = 5 * 3600;
const WEEK_S = 7 * 86_400;
// By bucket id, in the order shown.
const WINDOWS = [
  ["gemini-5h", { id: "session", short: "5h", long: "5-hour", durationSec: FIVE_HOURS_S }],
  ["gemini-weekly", { id: "weekly_all", short: "wk", long: "Weekly", durationSec: WEEK_S }],
  ["3p-5h", { id: "3p_session", short: "C+G 5h", long: "Claude and GPT · 5-hour", durationSec: FIVE_HOURS_S }],
  ["3p-weekly", { id: "3p_weekly", short: "C+G wk", long: "Claude and GPT · Weekly", durationSec: WEEK_S }],
];
const MESSAGES = new Map([
  ["ok", "Antigravity reading is out of date"],
  ["failed", "agy did not report usage"],
  ["signed-out", "agy is signed out; sign in to agy again"],
  ["unsupported", "This agy cannot report usage; update agy"],
  ["pending", "Waiting for the first agy reading"],
]);
const UNREADABLE = "Couldn't read the Antigravity usage report";
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isList = (value) => Array.isArray(value) && value.length <= MAX_ENTRIES;

// A used fraction becomes an integer percent that never reads 100 while capacity is left.
const percentOf = (remaining) => (remaining === 0 ? 100 : Math.min(99, Math.round((1 - remaining) * 100)));

// Null means no reset time; undefined means an unreadable one.
function resetOf(value) {
  if (value === undefined) return null;
  const seconds = typeof value === "string" && ISO_TIME.test(value) ? Math.floor(Date.parse(value) / 1000) : NaN;
  if (Number.isNaN(seconds)) return undefined;
  return seconds > 0 ? seconds : null;
}

function bucketsOf(report) {
  if (report?.status !== "SUCCESS" || report.num_turns !== 0 || report.command?.name !== "usage") return null;
  const groups = report.command.data?.groups;
  if (!isList(groups) || !groups.every((group) => isList(group?.buckets))) return null;
  const buckets = groups.flatMap((group) => group.buckets);
  return buckets.every(isObject) ? buckets : null;
}

function windowsOf(report) {
  const buckets = bucketsOf(report);
  if (!buckets) return null;
  const windows = [];
  for (const [bucketId, kind] of WINDOWS) {
    const found = buckets.filter((bucket) => bucket.id === bucketId);
    if (found.length > 1) return null;
    const [bucket] = found;
    if (!bucket || bucket.disabled === true) continue;
    const remaining = bucket.remaining_fraction;
    const resetsAt = resetOf(bucket.reset_time);
    if (typeof remaining !== "number" || !(remaining >= 0 && remaining <= 1) || resetsAt === undefined) return null;
    windows.push(makeWindow({ ...kind, percent: percentOf(remaining), resetsAt }));
  }
  return windows.length ? windows : null;
}

function savedOf(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function parse(text, now) {
  const failed = (message) => errorReport(SOURCE, message, now);
  const saved = savedOf(text);
  const message = MESSAGES.get(saved?.outcome);
  const observedAt = saved?.observedAt;
  if (!message || !Number.isSafeInteger(observedAt) || observedAt < 0) return failed(UNREADABLE);
  if (saved.report === null) return failed(message);
  const windows = windowsOf(saved.report);
  if (!windows) return failed(UNREADABLE);
  if (observedAt === 0 || observedAt > now + CLOCK_SKEW_S || now - observedAt >= HISTORY_S) return failed(message);
  const reading = okReport(SOURCE, now, windows, null, observedAt);
  const current = now - observedAt < STALE_AFTER_S && windows.some((w) => w.resetsAt === null || w.resetsAt > now);
  return current ? reading : { ...failed(message), fallback: reading };
}

export default {
  id: "agy",
  name: "Antigravity",
  icon: "icons/antigravity.svg",
  optional: true,
  // Windows that stay in the details panel and Insights but never take bar width.
  offBar: ["3p_session", "3p_weekly"],
  helper: "helpers/agy-usage.sh",
  // The helper decides whether a run of agy is due, and one run may take most of its deadline.
  everyS: 60,
  deadlineMs: 90_000,
  parse,
};
