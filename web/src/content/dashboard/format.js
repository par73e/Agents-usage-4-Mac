// How counts are written on the page. Two ways only: an exact count with
// thousands separators, kept for hover text and export, and a short form in 万
// and 亿 for headlines, legends, axes and tables.
const exactFormat = new Intl.NumberFormat("zh-CN");
const shortFormat = new Intl.NumberFormat("zh-CN", { notation: "compact", maximumFractionDigits: 2 });

export const exact = value => exactFormat.format(Math.round(Number(value) || 0));

// Counts under one 万 are written in full; from there up, 万 and 亿 take over.
export function short(value) {
  const count = Number(value) || 0;
  return Math.abs(count) < 1e4 ? exactFormat.format(Math.round(count)) : shortFormat.format(count);
}

// A share in percent as text, or null when there is nothing to take a share of.
export function percent(part, whole, digits = 1) {
  if (!(whole > 0) || !(part > 0)) return null;
  return (part / whole * 100).toFixed(digits);
}

// The upper ends of a value axis, as multiples of a power of ten. Two things
// have to hold for each. The chart library spaces its ticks evenly inside
// these: it rounds a step up, so most other ends get a last gap that is
// shorter. And the axis writes each of their ticks exactly: it keeps one
// decimal, so 1.35亿 would appear as 1.4亿. That leaves 1 and the multiples of
// 0.4 up to four (an end of 1.8 has 1.35亿 for its third tick), then 4.5, 6,
// 8 and 10. No bar falls below three quarters of the way up.
const AXIS_ENDS = [1, 1.2, 1.6, 2, 2.4, 2.8, 3.2, 3.6, 4, 4.5, 6, 8, 10];

// The upper end of a value axis: the smallest of those ends that is not below
// the tallest bar.
export function roundCeiling(value) {
  if (!(value > 0)) return 1;
  const unit = 10 ** Math.floor(Math.log10(value));
  return (AXIS_ENDS.find(end => end * unit >= value * (1 - 1e-9)) || 10) * unit;
}

// Wall-clock fields of a moment in a zone, zero-padded.
const zoneFormats = new Map();
export function clockParts(value, timezone) {
  let format = zoneFormats.get(timezone);
  if (!format) {
    if (zoneFormats.size >= 12) zoneFormats.delete(zoneFormats.keys().next().value);
    format = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    zoneFormats.set(timezone, format);
  }
  const parts = {};
  for (const part of format.formatToParts(new Date(value))) if (part.type !== "literal") parts[part.type] = part.value;
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute };
}

// "11/25 18:09" in the zone.
export function dayTime(value, timezone) {
  const p = clockParts(value, timezone);
  return `${Number(p.month)}/${Number(p.day)} ${p.hour}:${p.minute}`;
}

// "2026/11/25 18:09:12" in the zone.
export function fullTime(value, timezone) {
  return new Intl.DateTimeFormat("zh-CN", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(new Date(value));
}

// How many whole days a moment lies in the past, rounded down; negative for the future.
export const daysAgo = (then, now = Date.now()) => Math.floor((now - then) / 86400000);

// "11/19 16:59" for a wall-clock string such as "2026-11-19T16:59". It names
// clock times in the statistics zone, so it is never read as a Date.
export const wallText = value => {
  const [date, time] = String(value ?? "").split("T");
  if (!date) return "";
  const [, month, day] = date.split("-");
  return time ? `${Number(month)}/${Number(day)} ${time}` : `${Number(month)}/${Number(day)}`;
};
