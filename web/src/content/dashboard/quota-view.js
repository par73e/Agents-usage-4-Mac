import { localMinute } from "./date-range.js";

export const QUOTA_LEFT = 72, QUOTA_RIGHT = 8;
// Log snapshot IDs are stable across fetches. Preserve unchanged evidence rows
// so shared hover marks do not mistake a refresh for a different observation.
export function retainQuotaRows(previous, incoming, key) {
  const oldRows = new Map(previous.map(row => [row[key], row]));
  const next = incoming.map(row => {
    const old = oldRows.get(row[key]);
    return old && Object.keys(old).length === Object.keys(row).length
      && Object.keys(row).every(field => Object.is(old[field], row[field])) ? old : row;
  });
  return next.length === previous.length && next.every((row, index) => row === previous[index]) ? previous : next;
}
export function windowLabel(minutes) {
  if (minutes % 1440 === 0) return `${minutes / 1440} 天窗口`;
  if (minutes % 60 === 0) return `${minutes / 60} 小时窗口`;
  return `${minutes} 分钟窗口`;
}
// The plans the logs name, as the summary writes them. A plan is not an account: the
// logs carry no account identity, so accounts on one plan share a line. A window whose
// records never state a plan is left unnamed; its length is not read as a plan.
const PLAN_NAMES = { free: "Free", plus: "Plus", pro: "Pro", go: "Go", team: "Team", business: "Business", enterprise: "Enterprise", edu: "Edu" };
const PLAN_ORDER = { "Gemini Models": 0, "Claude and GPT models": 1 };
const planOrder = plan => Object.hasOwn(PLAN_ORDER, plan) ? PLAN_ORDER[plan] : 99;
export const planLabel = plan => PLAN_NAMES[plan] || plan || "未注明套餐";
export const quotaLatest = window => window.points.at(-1) || window.context_before;

// Visual severity for remaining quota percentages: critical (<= 5%), low (<= 20%), or normal.
export function quotaTone(percent) {
  const value = Number(percent);
  if (!Number.isFinite(value)) return "normal";
  if (value <= 5) return "critical";
  if (value <= 20) return "low";
  return "normal";
}

// Pure arithmetic offset from ``now`` to a recorded ``resets_at`` timestamp.
// Never claims whether the server actually reset; only states clock distance.
export function resetRelativeText(resetsAt, now = Date.now()) {
  if (!resetsAt) return "";
  const target = Date.parse(resetsAt);
  if (!Number.isFinite(target)) return "";
  const diffMinutes = Math.round((target - now) / 60000);
  if (diffMinutes <= 0) return "已过预计时间";
  if (diffMinutes < 60) return `约 ${diffMinutes} 分钟后`;
  const hours = Math.floor(diffMinutes / 60), minutes = diffMinutes % 60;
  if (hours < 24) return minutes >= 15 ? `约 ${hours} 小时 ${minutes} 分后` : `约 ${hours} 小时后`;
  const days = Math.floor(hours / 24), remHours = hours % 24;
  return days <= 3 && remHours >= 2 ? `约 ${days} 天 ${remHours} 小时后` : `约 ${days} 天后`;
}

// Live reset status for one observed quota snapshot against the current clock.
// Never invents a new observed percentage; distinguishes a passed reset deadline
// ("expected_reset") from an active countdown ("imminent" / "counting").
export function quotaResetState(point, now = Date.now()) {
  if (!point?.resets_at) return { phase: "none", text: "", expectedReset: false, msLeft: null };
  const target = Date.parse(point.resets_at);
  if (!Number.isFinite(target)) return { phase: "none", text: "", expectedReset: false, msLeft: null };
  const msLeft = target - now;
  const consumedBeforeReset = Number(point.remaining_percent) < 100 && (!Number.isFinite(point.timestamp_ms) || point.timestamp_ms < target);
  if (msLeft <= 0) {
    if (consumedBeforeReset) return { phase: "expected_reset", text: "预计已重置", expectedReset: true, msLeft };
    return { phase: "past", text: "已过预计时间", expectedReset: false, msLeft };
  }
  if (msLeft <= 60_000) {
    const secs = Math.max(1, Math.ceil(msLeft / 1000));
    return { phase: "imminent", text: `${secs} 秒后重置`, expectedReset: false, msLeft };
  }
  if (msLeft <= 5 * 60_000) {
    const totalSecs = Math.ceil(msLeft / 1000);
    const mins = Math.floor(totalSecs / 60), secs = totalSecs % 60;
    return { phase: "imminent", text: secs ? `${mins} 分 ${secs} 秒后重置` : `${mins} 分钟后重置`, expectedReset: false, msLeft };
  }
  return { phase: "counting", text: resetRelativeText(point.resets_at, now), expectedReset: false, msLeft };
}

// Choose a low-overhead tick interval: 1s near reset, 15s within a day, 60s otherwise.
export function nextResetTickMs(points, now = Date.now(), checkAt = Infinity) {
  let minPositive = Infinity;
  for (const point of points || []) {
    if (!point?.resets_at) continue;
    const target = Date.parse(point.resets_at);
    if (!Number.isFinite(target)) continue;
    const left = target - now;
    if (left > 0 && left < minPositive) minPositive = left;
  }
  const clockTick = minPositive <= 5 * 60_000 ? 1000 : minPositive <= 24 * 3600_000 ? 15_000 : 60_000;
  return Math.min(clockTick, Math.max(1, checkAt - now));
}

export function quotaCheckAt(point, record) {
  const resetAt = Date.parse(point?.resets_at);
  if (!quotaResetState(point, resetAt).expectedReset) return Infinity;
  if (!record) return resetAt + 3000;
  return record.count === 1 ? record.lastAt + 35_000 : Infinity;
}
// The summary's lines: one group per plan, the plan seen most recently first. A plan
// shows the windows with a record in the selected range, the one seen most recently
// first. A plan without any shows the one window it was last seen in, so a plan not
// used in the range keeps its last balance, beside the age of that observation.
export function quotaAccounts(windows) {
  const groups = new Map();
  for (const window of windows) {
    if (!quotaLatest(window)) continue;
    const plan = window.plan_type || "";
    const group = groups.get(plan) || { plan, inRange: [], latest: null };
    if (window.points.length) group.inRange.push(window);
    if (!group.latest || quotaLatest(window).timestamp_ms > quotaLatest(group.latest).timestamp_ms) group.latest = window;
    groups.set(plan, group);
  }
  const seen = window => quotaLatest(window).timestamp_ms;
  return [...groups.values()].map(group => ({ plan: group.plan,
    windows: (group.inRange.length ? group.inRange : [group.latest]).slice()
      // A window seen more recently comes first; of two seen together, the longer (primary) window leads and 5h follows below.
      .sort((a, b) => seen(b) - seen(a) || b.window_minutes - a.window_minutes || (a.slot === "secondary") - (b.slot === "secondary")) }))
    .sort((a, b) => seen(b.windows[0]) - seen(a.windows[0]) || (a.plan === "") - (b.plan === "") || planOrder(a.plan) - planOrder(b.plan));
}
// The charts under the summary follow its order, so each is below the line it
// belongs to. A window the summary leaves out, because its plan has a record in
// the range in another window, closes the list.
export function quotaChartOrder(windows) {
  const summary = quotaAccounts(windows).flatMap(group => group.windows);
  const shown = new Set(summary.map(window => window.key));
  return [...summary, ...windows.filter(window => !shown.has(window.key))];
}
// What the summary shows: Magpie's reading of each Codex account, or the logs.
// Magpie names each account, which the logs do not, so its latest reading
// stands in while the range reaches into the present. It reads in spells, not
// all day: a reading a day old or more is history, as a log record is, and the
// logs answer instead.
export function accountSummary(accounts, end, now) {
  if (!accounts?.length || end < now - 15 * 60_000) return null;
  const populated = accounts.map(group => ({ ...group, windows: (group.windows || []).filter(window => Number.isFinite(quotaLatest(window)?.timestamp_ms)) }))
    .filter(group => group.windows.length > 0);
  if (!populated.length) return null;
  const read = Math.max(...populated.flatMap(group => group.windows.map(window => quotaLatest(window).timestamp_ms)));
  if (read < now - 86_400_000) return null;
  return populated.length === accounts.length && populated.every((group, i) => group.windows.length === accounts[i].windows.length)
    ? accounts : populated;
}
// How long ago Magpie read a balance, once that is longer than a gap: it reads
// in spells of about a minute. Under that, the time beside it is enough.
export function readingAge(sampledMs, now) {
  const minutes = Math.floor((now - sampledMs) / 60_000);
  if (minutes < 15) return "";
  if (minutes < 60) return `已 ${minutes} 分钟没有新读数`;
  const hours = Math.floor(minutes / 60);
  return `已 ${hours < 24 ? `${hours} 小时` : `${Math.floor(hours / 24)} 天`}没有新读数`;
}
export function quotaView(window, bins, zoom) {
  const visibleBins = bins.slice(zoom[0], zoom[1] + 1);
  if (!visibleBins.length) return { bins: [], points: [], context: null, events: [], start: 0, end: 1 };
  const start = visibleBins[0].start_ms, end = visibleBins.at(-1).end_ms;
  const history = [window.context_before, ...window.points].filter(Boolean);
  return { bins: visibleBins, start, end,
    points: history.filter(p => p.timestamp_ms >= start && p.timestamp_ms < end),
    context: history.filter(p => p.timestamp_ms < start).at(-1) || null,
    events: window.events.filter(e => e.upper_ms >= start && e.upper_ms < end) };
}
// Token bars have equal-width bins, including a clipped first/last bucket. Map
// each exact snapshot into its matching bin so both plots share those edges.
export function quotaPosition(timestamp, bins) {
  if (!bins.length) return 0;
  let low = 0, high = bins.length - 1;
  while (low < high) { const middle = Math.ceil((low + high) / 2); if (bins[middle].start_ms <= timestamp) low = middle; else high = middle - 1; }
  const bin = bins[low];
  return (low + (timestamp - bin.start_ms) / Math.max(1, bin.end_ms - bin.start_ms)) / bins.length;
}
export function quotaEventBand(event, bins, width) {
  const start = Math.max(0, Math.min(width, quotaPosition(event.lower_ms, bins) * width));
  const end = Math.max(0, Math.min(width, quotaPosition(event.upper_ms, bins) * width));
  const actualWidth = Math.max(0, end - start), cueWidth = Math.min(8, width);
  return { start, end, actualWidth, narrow: actualWidth < cueWidth,
    cueStart: Math.max(0, Math.min(width - cueWidth, end - cueWidth / 2)), cueWidth };
}
// Keep the reviewed evidence. Only thin overlapping plotted hover
// buttons, retaining extrema and the endpoints of every observed recovery.
export function quotaMarks(points, bins, width, events) {
  const mandatory = new Set(events.flatMap(e => [e.lower_ms, e.upper_ms]));
  const cells = new Map(), keep = new Map();
  points.forEach((point, index) => {
    const cell = Math.floor(quotaPosition(point.timestamp_ms, bins) * width / 12);
    const group = cells.get(cell) || []; group.push(point); cells.set(cell, group);
    if (index === 0 || index === points.length - 1 || mandatory.has(point.timestamp_ms)) keep.set(point.snapshot_id, point);
  });
  for (const group of cells.values()) {
    const low = group.reduce((a, b) => a.remaining_percent < b.remaining_percent ? a : b);
    const high = group.reduce((a, b) => a.remaining_percent > b.remaining_percent ? a : b);
    for (const point of [group[0], group.at(-1), low, high]) keep.set(point.snapshot_id, point);
  }
  return [...keep.values()].sort((a, b) => a.timestamp_ms - b.timestamp_ms);
}

const SHORT_PLANS = { "Gemini Models": "Gemini", "Claude and GPT models": "Claude/GPT" };
const shortPlan = plan => SHORT_PLANS[plan] || planLabel(plan);
const shortAccount = label => {
  if (!label) return "";
  const at = label.indexOf("@");
  return at > 0 ? label.slice(0, at) : label;
};

function compactClock(wall, today, sameDayAs = "") {
  const day = wall.slice(0, 10), hm = wall.slice(11, 16);
  if (sameDayAs) return day === sameDayAs ? hm : `${wall.slice(5, 7)}/${wall.slice(8, 10)} ${hm}`;
  if (day === today) return hm;
  return `${wall.slice(5, 7)}/${wall.slice(8, 10)} ${hm}`;
}

function buildCycle({ key, plan, accountLabel = "", minutes, row, resetsMs, timezone, today, now, nowEndMs }) {
  const windowMs = minutes * 60_000;
  const active = resetsMs > now;
  // Skip ancient cycles whose reset passed long ago (over max(window, 7 days)).
  if (!active && now - resetsMs > Math.max(windowMs, 7 * 86_400_000)) return null;
  const startMs = resetsMs - windowMs;
  const endMs = active
    ? Math.max(nowEndMs, startMs + 60_000)
    : Math.max(Math.ceil(resetsMs / 60_000) * 60_000, startMs + 60_000);
  const start = localMinute(new Date(startMs), timezone);
  const end = localMinute(new Date(endMs), timezone);
  const windowText = windowLabel(minutes).replace("窗口", "");
  const shortGroup = shortPlan(plan);
  const handle = shortAccount(accountLabel);
  const startText = compactClock(start, today);
  const spanText = active
    ? `${startText} ～ 现在`
    : `${startText} ～ ${compactClock(end, today, start.slice(0, 10))}`;
  return {
    key,
    plan,
    account: accountLabel,
    groupLabel: accountLabel ? `${planLabel(plan)} · ${accountLabel}` : planLabel(plan),
    shortGroup: handle ? `${shortGroup} ${handle}` : shortGroup,
    windowMinutes: minutes,
    windowText,
    pillLabel: `${handle ? `${shortGroup} ${handle}` : shortGroup} ${windowText.replace(/\s+/g, "")}`,
    start, end, startMs, endMs,
    resetsAt: row.resets_at,
    active,
    followNow: active,
    remainingPercent: row.remaining_percent,
    spanText,
    timestampMs: row.timestamp_ms,
  };
}

// Derive selectable quota-cycle ranges from Magpie per-account balances when fresh,
// otherwise from the full snapshot history of one provider. Each window's cycle start
// is ``resets_at - window_minutes``. Active cycles follow "now"; recently expired
// cycles offer the completed window that just ended.
export function quotaCycles(quotaRows, timezone, now = Date.now(), accounts = null) {
  const today = localMinute(new Date(now), timezone).slice(0, 10);
  const nowEndMs = Math.floor(now / 60_000) * 60_000 + 60_000;
  const freshAccounts = accountSummary(accounts, now, now);
  if (freshAccounts) {
    const groups = [];
    for (const group of freshAccounts) {
      const cycles = [];
      let latestAt = -Infinity;
      for (const window of group.windows || []) {
        const row = quotaLatest(window);
        const resetsMs = row?.resets_at ? Date.parse(row.resets_at) : NaN;
        const minutes = Number(window?.window_minutes);
        if (!Number.isFinite(resetsMs) || !(minutes > 0)) continue;
        const cycle = buildCycle({ key: window.key, plan: group.plan || "", accountLabel: group.label || "", minutes, row, resetsMs, timezone, today, now, nowEndMs });
        if (!cycle) continue;
        if (row.timestamp_ms > latestAt) latestAt = row.timestamp_ms;
        cycles.push(cycle);
      }
      if (!cycles.length) continue;
      cycles.sort((a, b) => b.windowMinutes - a.windowMinutes || Number(b.active) - Number(a.active));
      const handle = shortAccount(group.label);
      groups.push({
        key: `${group.plan || ""}:${group.label || ""}`,
        plan: group.plan || "",
        account: group.label || "",
        label: group.label ? `${planLabel(group.plan)} · ${group.label}` : planLabel(group.plan),
        shortLabel: handle ? `${shortPlan(group.plan)} ${handle}` : shortPlan(group.plan),
        latestAt,
        cycles,
      });
    }
    if (groups.length) return groups;
  }
  if (!Array.isArray(quotaRows) || !quotaRows.length) return [];
  const byWindow = new Map();
  for (const row of quotaRows) {
    if (!row?.window_key || !Number.isFinite(row.timestamp_ms)) continue;
    const entry = byWindow.get(row.window_key) || { latest: null, plan: null, planAt: -Infinity };
    if (!entry.latest || row.timestamp_ms > entry.latest.timestamp_ms) entry.latest = row;
    if (row.plan_type && row.timestamp_ms >= entry.planAt) { entry.plan = row.plan_type; entry.planAt = row.timestamp_ms; }
    byWindow.set(row.window_key, entry);
  }
  // Deduplicate by (plan, window_minutes) so superseded legacy slot keys do not linger.
  const deduped = new Map();
  for (const [windowKey, entry] of byWindow.entries()) {
    const row = entry.latest;
    const resetsMs = row?.resets_at ? Date.parse(row.resets_at) : NaN;
    const minutes = Number(row?.window_minutes);
    if (!Number.isFinite(resetsMs) || !(minutes > 0)) continue;
    const plan = entry.plan || "";
    const slotKey = `${plan}\0${minutes}`;
    const prev = deduped.get(slotKey);
    if (!prev || row.timestamp_ms > prev.row.timestamp_ms) deduped.set(slotKey, { windowKey, plan, row, resetsMs, minutes });
  }
  const groups = new Map();
  for (const item of deduped.values()) {
    const cycle = buildCycle({ key: item.windowKey, plan: item.plan, minutes: item.minutes, row: item.row, resetsMs: item.resetsMs, timezone, today, now, nowEndMs });
    if (!cycle) continue;
    const group = groups.get(item.plan) || { key: item.plan || "unnamed", plan: item.plan, account: "", label: planLabel(item.plan), shortLabel: shortPlan(item.plan), latestAt: -Infinity, cycles: [] };
    if (item.row.timestamp_ms > group.latestAt) group.latestAt = item.row.timestamp_ms;
    group.cycles.push(cycle);
    groups.set(item.plan, group);
  }
  return [...groups.values()]
    .map(group => ({
      ...group,
      cycles: group.cycles.sort((a, b) => b.windowMinutes - a.windowMinutes || Number(b.active) - Number(a.active)),
    }))
    .sort((a, b) => b.latestAt - a.latestAt || (a.plan === "") - (b.plan === "") || planOrder(a.plan) - planOrder(b.plan));
}

export function matchQuotaCycle(groups, applied, followNow, relativeKey) {
  if (relativeKey || !applied || !Array.isArray(groups)) return null;
  for (const group of groups) {
    for (const cycle of group.cycles || []) {
      if (cycle.active && followNow && applied.start === cycle.start) return cycle;
      if (!cycle.active && !followNow && applied.start === cycle.start && applied.end === cycle.end) return cycle;
    }
  }
  return null;
}

export function previousCycleRange(cycle, timezone) {
  if (!cycle || !(cycle.windowMinutes > 0) || !Number.isFinite(cycle.startMs)) return null;
  const prevStartMs = cycle.startMs - cycle.windowMinutes * 60_000;
  return {
    start: localMinute(new Date(prevStartMs), timezone),
    end: localMinute(new Date(cycle.startMs), timezone),
    timezone,
  };
}
