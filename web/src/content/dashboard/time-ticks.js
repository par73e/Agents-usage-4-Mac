// Where the time labels of a chart that draws its own axis go. Pure functions.
import { clockParts } from "./format.js";

const MINUTE = 60000, DAY = 1440 * MINUTE;

// The moment of a wall-clock time in a zone. The zone's offset at that moment
// is found in two passes, which is enough for every zone there is.
export function zonedTime(zone, year, month, day, hour, minute) {
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let moment = target;
  for (let pass = 0; pass < 2; pass++) {
    const p = clockParts(moment, zone);
    moment += target - Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute));
  }
  return moment;
}

const localDay = p => Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day));
const localTime = p => localDay(p) + (Number(p.hour) * 60 + Number(p.minute)) * MINUTE;

function dayTicks(day, zone, step) {
  // Offset changes are detected on the UTC timeline, while slots advance in
  // local calendar time. Round-tripping also distinguishes repeated times.
  const offsets = new Set([-DAY, 0, DAY, 2 * DAY].map(delta => localTime(clockParts(day + delta, zone)) - (day + delta)));
  const ticks = [];
  for (let slot = day; slot < day + DAY; slot += step * MINUTE) {
    const candidates = [...offsets].map(offset => slot - offset).sort((a, b) => a - b);
    const valid = candidates.filter(ms => localTime(clockParts(ms, zone)) === slot);
    if (step < 1440) ticks.push(...valid);
    else if (valid.length) ticks.push(valid[0]);
    else if (localDay(clockParts(candidates.at(-1), zone)) === day) {
      // If midnight was skipped, find the first valid minute of this date.
      let before = candidates[0], after = candidates.at(-1);
      while (after - before > MINUTE) {
        const middle = before + Math.floor((after - before) / (2 * MINUTE)) * MINUTE;
        if (localDay(clockParts(middle, zone)) < day) before = middle;
        else after = middle;
      }
      ticks.push(after);
    }
  }
  return ticks.sort((a, b) => a - b);
}

// The first valid cadence boundary at or after the actual instant.
export function roundUp(moment, zone, step) {
  let day = localDay(clockParts(moment, zone));
  for (;;) {
    const next = dayTicks(day, zone, step).find(ms => ms >= moment);
    if (next !== undefined) return next;
    day += DAY;
  }
}

// Cadences from coarse to fine: a day, half a day, six hours, three hours.
const CADENCES = [1440, 720, 360, 180];

// The buckets that carry a time label. A label is put where a round clock time
// falls, the start of a day wherever the buckets let it, and only as many as
// fit side by side. It names a day by its date and any other time by its clock.
// ``index`` is the bucket a label sits under, ``at`` the moment it names.
export function timeTicks(bins, timezone, width, spacing = 74) {
  if (!bins.length) return [];
  const fit = Math.max(1, Math.floor(width / spacing));
  const start = bins[0].start_ms, end = bins.at(-1).end_ms;
  const bucketOf = ms => {
    let low = 0, high = bins.length - 1;
    while (low < high) { const middle = Math.ceil((low + high) / 2); if (bins[middle].start_ms <= ms) low = middle; else high = middle - 1; }
    return low;
  };
  const dayStart = localDay(clockParts(start, timezone)), dayEnd = localDay(clockParts(end, timezone));
  const label = (ms, daily) => {
    const p = clockParts(ms, timezone);
    return daily || p.hour === "00" && p.minute === "00" ? `${p.month}/${p.day}` : `${p.hour}:${p.minute}`;
  };
  for (const step of CADENCES) {
    const once = [];
    for (let day = dayStart; day <= dayEnd; day += DAY) {
      for (const ms of dayTicks(day, timezone, step)) {
        if (ms < start || ms >= end) continue;
        const index = bucketOf(ms);
        if (!once.length || index > once.at(-1).index) once.push({ ms, index });
      }
    }
    const stride = Math.max(1, Math.ceil(once.length / fit));
    // For multi-year views, include the last label when sampling the full span.
    const ticks = once.length > 400 && stride > 1 && fit > 1
      ? Array.from({ length: fit }, (_, i) => once[Math.round(i * (once.length - 1) / (fit - 1))])
      : once.filter((_tick, order) => order % stride === 0);
    if (ticks.length >= 3 || step === CADENCES.at(-1)) return ticks.map(tick => ({ index: tick.index, text: label(tick.ms, step === 1440), at: tick.ms }));
  }
  return [];
}

// How a bucket is named on an axis: by its date alone when it starts a day,
// and by its own name otherwise. The date is taken from the bucket's own name,
// so it is written the way every other name is.
export function axisName(bin, timezone) {
  const p = clockParts(bin.start_ms, timezone);
  return p.hour === "00" && p.minute === "00" ? bin.label.split(" ")[0] : bin.label;
}

// Identical wall-clock labels on either side of a clock change carry their offset.
export function periodLabels(bins, timezone) {
  const labels = bins.map(bin => axisName(bin, timezone));
  const counts = new Map();
  for (const label of labels) counts.set(label, (counts.get(label) || 0) + 1);
  return labels.map((label, index) => counts.get(label) > 1 && bins[index].offset ? `${label} ${bins[index].offset}` : label);
}
