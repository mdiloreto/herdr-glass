import { makeWindow, okReport, errorReport, unavailableReport, toEpoch, jsonLines } from "../lib/report.js";

const SOURCE = "claude CLI";
const HOUR = 3600;
const WEEK = 7 * 24 * HOUR;

function scopeName(scope) {
  return scope?.model?.display_name || scope?.surface || null;
}

function windowFromLimit(l) {
  const kind = String(l.kind ?? "limit");
  const scope = scopeName(l.scope);
  const resetsAt = toEpoch(l.resets_at);
  if (kind === "session") return makeWindow({ id: "session", short: "5h", long: "5-hour", percent: l.percent, resetsAt, durationSec: 5 * HOUR });
  if (kind === "weekly_all") return makeWindow({ id: "weekly_all", short: "wk", long: "Weekly", percent: l.percent, resetsAt, durationSec: WEEK });
  if (kind === "weekly_scoped" && scope) {
    return makeWindow({ id: `weekly_scoped:${scope}`, short: scope, long: `Weekly · ${scope}`, percent: l.percent, resetsAt, durationSec: WEEK });
  }
  const name = scope ?? kind.replace(/_/g, " ");
  return makeWindow({ id: scope ? `${kind}:${scope}` : kind, short: name, long: name, percent: l.percent, resetsAt });
}

function legacyWindows(rl) {
  const out = [];
  if (rl.five_hour?.utilization != null) {
    out.push(makeWindow({ id: "session", short: "5h", long: "5-hour", percent: rl.five_hour.utilization, resetsAt: toEpoch(rl.five_hour.resets_at), durationSec: 5 * HOUR }));
  }
  if (rl.seven_day?.utilization != null) {
    out.push(makeWindow({ id: "weekly_all", short: "wk", long: "Weekly", percent: rl.seven_day.utilization, resetsAt: toEpoch(rl.seven_day.resets_at), durationSec: WEEK }));
  }
  return out;
}

const isObject = (v) => v != null && typeof v === "object";
const finite = (v) => typeof v === "number" && Number.isFinite(v);
const positiveMinor = (v) => Number.isSafeInteger(v) && v > 0;

const clampPercent = (p) => Math.min(100, Math.max(0, p));
const ID_MAX = 64;

// The fleet protocol's local rules accept only this label alphabet, starting with a letter or digit.
function displayLabel(label) {
  const clean = label.replace(/[^A-Za-z0-9 ._·()-]+/gu, " ").replace(/ {2,}/g, " ").trim().slice(0, ID_MAX).trim();
  return /^[A-Za-z0-9]/.test(clean) ? clean : "Credit";
}

function creditId(label) {
  const prefix = "credit:";
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, ID_MAX - prefix.length).replace(/^-+|-+$/g, "");
  return slug ? prefix + slug : "credit";
}

// The fleet protocol rejects a whole reading over 32 windows or a reset past year 9999.
const MAX_WINDOWS = 32;
const MAX_EPOCH = 253402300799;

function creditWindows(rl, seen, room) {
  const out = [];
  for (const c of Array.isArray(rl.promo_credits) ? rl.promo_credits : []) {
    if (!isObject(c) || c.locked_reason || !(finite(c.limit_dollars) && c.limit_dollars > 0) || !(finite(c.used_dollars) && c.used_dollars >= 0)) continue;
    const label = typeof c.label === "string" ? c.label : "";
    const id = creditId(label);
    if (out.length >= room || seen.has(id)) continue;
    seen.add(id);
    const resetsAt = toEpoch(c.resets_at);
    out.push(makeWindow({
      id, short: "cr", long: displayLabel(label),
      percent: clampPercent(finite(c.utilization) ? c.utilization : (c.used_dollars / c.limit_dollars) * 100),
      resetsAt: resetsAt >= 0 && resetsAt <= MAX_EPOCH ? resetsAt : null,
      money: { currency: "USD", usedMinor: Math.round(c.used_dollars * 100), limitMinor: Math.round(c.limit_dollars * 100), exponent: 2 },
    }));
  }
  return out;
}

function spendWindow(rl) {
  let limit, used, percent, currency, exponent;
  if (isObject(rl.spend)) {
    const s = rl.spend;
    if (s.enabled === false) return [];
    limit = s.limit?.amount_minor;
    used = s.used?.amount_minor;
    percent = s.percent;
    currency = s.limit?.currency ?? s.used?.currency;
    exponent = s.limit?.exponent;
  } else if (isObject(rl.extra_usage)) {
    const e = rl.extra_usage;
    if (e.is_enabled === false) return [];
    limit = e.monthly_limit;
    used = e.used_credits;
    percent = e.utilization;
    currency = e.currency;
    exponent = e.decimal_places;
  } else {
    return [];
  }
  exponent ??= 2;
  if (!positiveMinor(limit) || !Number.isSafeInteger(used) || used < 0 || !Number.isInteger(exponent) || exponent < 0 || exponent > 6) return [];
  return [makeWindow({
    id: "spend", short: "usd", long: "Usage credits",
    percent: clampPercent(finite(percent) ? percent : (used / limit) * 100),
    money: { currency: typeof currency === "string" && currency ? currency : "USD", usedMinor: used, limitMinor: limit, exponent },
  })];
}

export function parse(text, now) {
  const msg = jsonLines(text).find((m) => m.type === "control_response");
  if (!msg) return errorReport(SOURCE, "No reply from the claude CLI", now);
  const res = msg.response ?? {};
  if (res.subtype !== "success") return errorReport(SOURCE, String(res.error ?? "claude CLI could not read usage"), now);
  const body = res.response ?? {};
  const rl = body.rate_limits ?? {};
  const plan = Array.isArray(rl.limits)
    ? rl.limits.filter((l) => l && l.percent != null).map(windowFromLimit)
    : legacyWindows(rl);
  const taken = new Set(plan.map((w) => w.id));
  const credits = creditWindows(rl, taken, MAX_WINDOWS - plan.length - 1);
  const spend = taken.has("spend") ? [] : spendWindow(rl);
  const windows = [...plan, ...credits, ...spend];
  if (windows.length === 0) return unavailableReport(SOURCE, "No subscription limits", now);
  return okReport(SOURCE, now, windows, body.subscription_type ?? null);
}

export default {
  id: "claude",
  name: "Claude",
  icon: "icons/claude.svg",
  helper: "helpers/claude-usage.sh",
  parse,
};
