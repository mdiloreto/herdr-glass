import { timeLeft, level, pace, ago, tokens, moneyDetail } from "./format.js";
import { isShown, inPanel, isFolded, spendOnBar, effectivePrefs } from "./prefs.js";
import { PROVIDERS } from "../providers/index.js";
import { PROVIDER_ICONS } from "../ui/icons.js";

const STALE_AFTER_S = 15 * 60;
export const NO_READING = "—";
const FAILED_MARK = "!";
const LOADING_MARK = "…";

export const DENSITY = { FULL: 0, NO_BARS: 1, NO_LABELS: 2, BRIEF: 3 };

const fillOf = (percent) => Math.min(1, Math.max(0, percent / 100));
const passed = (w, now) => w.resetsAt != null && w.resetsAt <= now;
const isSpend = (p) => p.kind === "spend";
const usedThisWeek = (reading) => reading?.spend?.week > 0;
export const isStale = (reading, now) => now - reading.observedAt > STALE_AFTER_S;
const shownReading = (st) => (st?.report?.status === "ok" ? st.report : st?.lastGood ?? null);

export function segmentView(w, now, showResetTime = false) {
  if (passed(w, now)) {
    return { id: w.id, short: w.short, text: NO_READING, brief: NO_READING, level: "ok", fill: 0, tick: null, expired: true };
  }
  const lv = level(w.percent);
  const timeToReset = w.resetsAt != null ? ` · ${timeLeft(w.resetsAt - now)}` : "";
  const brief = `${w.percent}%${lv !== "ok" ? timeToReset : ""}`;
  return {
    id: w.id,
    short: w.short,
    text: showResetTime ? `${w.percent}%${timeToReset}` : brief,
    brief,
    level: lv,
    fill: fillOf(w.percent),
    tick: pace(w, now)?.elapsed ?? null,
    expired: false,
  };
}

const capitalized = (s) => s.charAt(0).toUpperCase() + s.slice(1);

const VERDICT = { "on pace": "you're on pace", ahead: "you're using it up too fast", under: "you have room to spare" };

function tickHint(percent, p) {
  if (!p) return null;
  return `Tick: ${Math.round(p.elapsed * 100)}% of the time has passed.\nYou've used ${percent}%, so ${VERDICT[p.verdict]}.`;
}

function cardRow(w, now) {
  if (passed(w, now)) {
    return { id: w.id, long: w.long, percent: NO_READING, level: "ok", fill: 0, tick: null, hint: null, left: "", detail: "reset, waiting for a new reading" };
  }
  const p = pace(w, now);
  return {
    id: w.id,
    long: w.long,
    percent: `${w.percent}%`,
    level: level(w.percent),
    fill: fillOf(w.percent),
    tick: p?.elapsed ?? null,
    hint: tickHint(w.percent, p),
    left: w.resetsAt != null ? timeLeft(w.resetsAt - now) : "",
    detail: w.money ? moneyDetail(w.money) : "",
  };
}

const resetOrLater = (w) => w.resetsAt ?? Infinity;

function closerToRunningOut(w, best, now) {
  if (passed(w, now) !== passed(best, now)) return passed(best, now);
  return w.percent > best.percent || (w.percent === best.percent && resetOrLater(w) < resetOrLater(best));
}

export function tightest(windows, now) {
  return (windows ?? []).reduce((best, w) => (best == null || closerToRunningOut(w, best, now) ? w : best), null);
}

export function hasLimits(states, providers = PROVIDERS) {
  return providers.some((p) => !isSpend(p) && states[p.id]?.installed !== false && (shownReading(states[p.id])?.windows.length ?? 0) > 0);
}

export function limitsSettled(states, prefs, providers = PROVIDERS) {
  return providers.every((p) => isSpend(p) || !wanted(prefs, p, states, providers) || states[p.id]?.installed === false || states[p.id]?.report != null);
}

const spendDefault = (states, prefs, providers) => limitsSettled(states, prefs, providers) && !hasLimits(states, providers);

export function wanted(prefs, p, states, providers = PROVIDERS) {
  if (inPanel(prefs, p.id)) return true;
  return isSpend(p) ? spendOnBar(prefs, p.id, spendDefault(states, prefs, providers)) : isShown(prefs, p.id);
}

function readingStatus(report, lastGood, now) {
  if (report.status === "ok") return { status: `updated ${ago(report.observedAt, now)}`, failed: false, dim: isStale(report, now), age: null };
  return {
    status: report.message ?? report.status,
    failed: true,
    dim: true,
    age: lastGood ? `Last reading ${ago(lastGood.observedAt, now)}` : null,
  };
}

function spendGroup(p, st, now) {
  const { report = null, lastGood = null } = st ?? {};
  if (!report) return null;
  const source = shownReading(st);
  if (source && !usedThisWeek(source)) return null;
  return {
    providerId: p.id, name: p.name, kind: "spend", plan: null, rows: [], folded: false, summary: null,
    ...readingStatus(report, lastGood, now),
    today: source ? tokens(source.spend.today) : null,
    week: source ? tokens(source.spend.week) : null,
  };
}

const LOADING = { status: "loading…", failed: false, dim: false, age: null };

function limitsGroup(p, st, now, prefs) {
  const { report = null, lastGood = null } = st ?? {};
  const windows = (report?.status === "ok" ? report.windows : lastGood?.windows) ?? [];
  const closest = tightest(windows, now);
  return {
    providerId: p.id, name: p.name,
    plan: report?.status === "ok" && report.plan ? capitalized(report.plan) : null,
    ...(report ? readingStatus(report, lastGood, now) : LOADING),
    rows: report ? windows.map((w) => cardRow(w, now)) : [],
    kind: "limits",
    folded: isFolded(prefs, p.id),
    summary: report && closest ? cardRow(closest, now) : null,
  };
}

function panelGroup(p, st, now, prefs) {
  if (!inPanel(prefs, p.id) || st?.installed === false) return null;
  return isSpend(p) ? spendGroup(p, st, now) : limitsGroup(p, st, now, prefs);
}

export function cardModel(states, now, providers = PROVIDERS, prefs = effectivePrefs()) {
  const groups = providers.map((p) => panelGroup(p, states[p.id], now, prefs)).filter(Boolean);
  return { groups, empty: groups.length === 0, arrows: groups.length >= 3 };
}

export const PANEL = { LIMITS: "limits", SETTINGS: "settings" };

export const closedSinceLeft = (leftAt, nowMs, closeDelay) => leftAt != null && nowMs - leftAt > closeDelay;

export function panelOnEnter(panel, leftAt, nowMs, closeDelay) {
  return closedSinceLeft(leftAt, nowMs, closeDelay) ? PANEL.LIMITS : panel;
}

export function hoveredAfter(hovered, id, on) {
  if (on) return id;
  return hovered === id ? null : hovered;
}

function spendBarGroup(p, st, now, spendShown) {
  const source = shownReading(st);
  if (!st?.report || st.installed === false || !usedThisWeek(source) || !spendShown()) return null;
  const failing = st.report.status !== "ok";
  return {
    providerId: p.id, name: p.name,
    mark: failing ? FAILED_MARK : null,
    dim: failing || isStale(source, now),
    segments: [],
    spend: tokens(source.spend.today),
  };
}

function barReading(report, lastGood) {
  if (!report) return { mark: LOADING_MARK, source: null };
  if (report.status !== "ok") return { mark: FAILED_MARK, source: lastGood };
  return { mark: null, source: report };
}

export const isOffBar = (p, w) => p?.offBar?.includes(w.id) === true;

function limitsBarGroup(p, st, now, prefs) {
  if (!isShown(prefs, p.id) || st?.installed === false) return null;
  const { mark, source } = barReading(st?.report ?? null, st?.lastGood ?? null);
  const segments = (source?.windows ?? [])
    .filter((w) => isShown(prefs, p.id, w.id) && !isOffBar(p, w))
    .map((w) => segmentView(w, now, prefs.showResetTime));
  const dim = mark === FAILED_MARK || (source != null && isStale(source, now));
  return { providerId: p.id, name: p.name, mark, dim, segments };
}

export function barModel(states, prefs, now, providers = PROVIDERS) {
  let spendDefaultOn = null;
  const spendShown = (id) => () => {
    spendDefaultOn ??= spendDefault(states, prefs, providers);
    return spendOnBar(prefs, id, spendDefaultOn);
  };
  const groups = providers
    .map((p) => (isSpend(p) ? spendBarGroup(p, states[p.id], now, spendShown(p.id)) : limitsBarGroup(p, states[p.id], now, prefs)))
    .filter(Boolean);
  return { groups, empty: groups.length === 0 };
}

// A frame: padding and border (14) and the space to the next one (8).
const FRAME_W = 22;
// A provider frame adds its icon (14).
const GROUP_W = FRAME_W + 14;
// The text tag beside a shared glyph.
const ICON_TAG_W = 11;
const CHAR_W = 7;
const LABEL_CHAR_W = 6.5;
const SEGMENT_BAR_W = 30;
const GAP_W = 12;
const BARLESS_GAP_W = 8;
const LABEL_GAP_W = 8;

const spendWidth = (g) => LABEL_GAP_W + LABEL_CHAR_W * "today".length + CHAR_W * g.spend.length + GAP_W;

function segmentWidth(s, density) {
  const gap = density === DENSITY.FULL ? GAP_W : BARLESS_GAP_W;
  const text = CHAR_W * (density === DENSITY.BRIEF ? s.brief : s.text).length + gap;
  if (density >= DENSITY.NO_LABELS) return text;
  const label = LABEL_GAP_W + LABEL_CHAR_W * s.short.length;
  return density === DENSITY.NO_BARS ? label + text : label + SEGMENT_BAR_W + text;
}

const segmentsWidth = (segments, density) => segments.reduce((a, s) => a + segmentWidth(s, density), 0);

export const groupWidth = (g, density) => GROUP_W + (PROVIDER_ICONS[g.providerId]?.tag ? ICON_TAG_W : 0)
  + (g.spend != null ? spendWidth(g) : 0) + segmentsWidth(g.segments, density);

export const pillWidth = (segments, density) => FRAME_W + segmentsWidth(segments, density);

export function chooseDensity(model, widthPx, showBars = true) {
  const steps = showBars ? [DENSITY.FULL, DENSITY.NO_BARS, DENSITY.NO_LABELS, DENSITY.BRIEF] : [DENSITY.NO_BARS, DENSITY.NO_LABELS, DENSITY.BRIEF];
  return steps.find((d) => model.groups.reduce((sum, g) => sum + groupWidth(g, d), 0) <= widthPx) ?? DENSITY.BRIEF;
}

const SESSION_NUMBER_GAP_W = 14;

export function sessionNumbersWidth(numbers) {
  return numbers.reduce((w, n) => w + CHAR_W * n.text.length + SESSION_NUMBER_GAP_W, numbers.length ? SESSION_NUMBER_GAP_W : 0);
}
