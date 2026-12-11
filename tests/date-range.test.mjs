import test from 'node:test';
import assert from 'node:assert/strict';
import { localMinute, presetRange, rangeError, rememberRange, restoreHistory, validMinute, moveEndpointDay, shiftRange } from '../web/src/content/dashboard/date-range.js';

const now = Date.parse('2026-10-26T02:36:40Z');
const fixed = { start:'2026-10-23T01:37', end:'2026-10-26T12:04', timezone:'Asia/Shanghai' };
test('arbitrary minutes and leap years validate without browser timezone coercion', () => {
  assert.equal(rangeError(fixed), '');
  assert.equal(validMinute('2024-02-29T23:59'), true);
  for (const value of ['2026-02-29T01:30','2026-04-31T00:00','2026-01-01T24:00','2026-01-01T12:60','0000-01-01T00:00']) assert.equal(validMinute(value), false);
});
test('empty, reversed and same-minute ranges are rejected', () => {
  for (const value of [{...fixed,start:''},{...fixed,end:fixed.start},{...fixed,start:fixed.end,end:fixed.start},{...fixed,timezone:'wrong/zone'}]) assert.notEqual(rangeError(value), '');
});
test('selected zone controls wall-clock fields and year rollover', () => {
  assert.equal(localMinute(new Date('2026-12-31T16:05:00Z'),'Asia/Shanghai'),'2027-01-01T00:05');
  assert.equal(localMinute(new Date(now),'UTC'),'2026-10-26T02:36');
});
test('last six hours uses exact duration with exclusive current-minute end', () => {
  assert.deepEqual(presetRange('last6h','Asia/Shanghai',now), {start:'2026-10-26T04:37',end:'2026-10-26T10:37',timezone:'Asia/Shanghai'});
});
test('relative window moves both ends together as now advances', () => {
  const first = presetRange('last1h','UTC',now), next = presetRange('last1h','UTC',now+120000);
  assert.equal(Date.parse(next.start+':00Z')-Date.parse(first.start+':00Z'),120000);
  assert.equal(Date.parse(next.end+':00Z')-Date.parse(first.end+':00Z'),120000);
});
test('today and yesterday follow selected-zone calendar boundaries', () => {
  const at = Date.parse('2026-01-01T01:37:45Z');
  assert.deepEqual(presetRange('yesterday','Asia/Shanghai',at), {start:'2025-12-31T00:00',end:'2026-01-01T00:00',timezone:'Asia/Shanghai'});
  assert.equal(presetRange('today','Asia/Shanghai',at).start,'2026-01-01T00:00');
});
test('today at 23:59 includes the last minute without moving the start to tomorrow', () => {
  const result = presetRange('today','Asia/Shanghai',Date.parse('2026-10-26T15:59:40Z'));
  assert.equal(result.start,'2026-10-26T00:00');assert.equal(result.end,'2026-10-27T00:00');
});
test('history retains exact minutes and zone, deduplicates, and limits to five', () => {
  let history=rememberRange([],fixed);history=rememberRange(history,{...fixed});assert.equal(history.length,1);
  for(let i=1;i<7;i++)history=rememberRange(history,{...fixed,start:`2026-10-${String(i).padStart(2,'0')}T01:37`});
  assert.equal(history.length,5);assert.equal(history[0].start,'2026-10-06T01:37');assert.equal(history[0].end,fixed.end);
});
test('relative history deduplicates by preset and timezone rather than stale timestamps', () => {
  const one={...fixed,followNow:true,relativeKey:'last6h'};
  assert.equal(rememberRange([one],{...one,start:'2026-10-24T01:37'}).length,1);
  assert.equal(rememberRange([one],{...one,timezone:'UTC'}).length,2);
});
test('invalid stored history is ignored', () => {
  assert.deepEqual(restoreHistory(null),[]);
  assert.deepEqual(restoreHistory([null,{},fixed,{...fixed,relativeKey:'unknown'}]),[fixed]);
});
test('dragging either endpoint preserves its hours and arbitrary minutes', () => {
  const range=[fixed.start,fixed.end];
  assert.deepEqual(moveEndpointDay(range,1,'2026-10-25'),[fixed.start,'2026-10-25T12:04']);
  assert.deepEqual(moveEndpointDay(range,0,'2026-10-22'),['2026-10-22T01:37',fixed.end]);
  assert.deepEqual(range,[fixed.start,fixed.end]);
});
test('dragging across a month or year preserves the other endpoint', () => {
  assert.deepEqual(moveEndpointDay([fixed.start,fixed.end],1,'2027-01-03'),[fixed.start,'2027-01-03T12:04']);
});
test('endpoints cannot cross or land on invalid dates', () => {
  assert.equal(moveEndpointDay([fixed.start,fixed.end],1,'2026-10-22'),null);
  assert.equal(moveEndpointDay([fixed.start,fixed.end],0,'2026-10-27'),null);
  assert.equal(moveEndpointDay([fixed.start,fixed.end],1,'2026-02-30'),null);
});
test('same-day endpoints remain independently movable when times are ordered', () => {
  assert.deepEqual(moveEndpointDay([fixed.start,fixed.end],1,'2026-10-23'),[fixed.start,'2026-10-23T12:04']);
});
test('stepping a range backward and forward preserves wall-clock span and clamps at now', () => {
  const day = { start:'2026-10-24T00:00', end:'2026-10-25T00:00', timezone:'Asia/Shanghai' };
  assert.deepEqual(shiftRange(day, -1, null, now), { start:'2026-10-23T00:00', end:'2026-10-24T00:00', timezone:'Asia/Shanghai' });
  assert.deepEqual(shiftRange(day, 1, null, now), { start:'2026-10-25T00:00', end:'2026-10-26T00:00', timezone:'Asia/Shanghai' });
  const today = presetRange('today', 'Asia/Shanghai', now);
  assert.deepEqual(shiftRange(today, -1, 'today', now), presetRange('yesterday', 'Asia/Shanghai', now));
  assert.equal(shiftRange(today, 1, 'today', now), null);
});
test('thisWeek starts on Monday 00:00 in the selected timezone and steps back to last natural week', () => {
  // 2026-10-26 is a Monday in Asia/Shanghai -> starts on 2026-10-26T00:00.
  assert.deepEqual(presetRange('thisWeek', 'Asia/Shanghai', now), { start:'2026-10-26T00:00', end:'2026-10-26T10:37', timezone:'Asia/Shanghai' });
  // 2026-12-11 is a Friday -> Monday is 2026-12-07.
  const friday = Date.parse('2026-12-11T14:52:00Z'); // 22:52 Asia/Shanghai
  assert.deepEqual(presetRange('thisWeek', 'Asia/Shanghai', friday), { start:'2026-12-07T00:00', end:'2026-12-11T22:53', timezone:'Asia/Shanghai' });
  // 2026-12-13 is a Sunday -> Monday is still 2026-12-07.
  const sunday = Date.parse('2026-12-13T10:00:00Z'); // 18:00 Asia/Shanghai
  assert.deepEqual(presetRange('thisWeek', 'Asia/Shanghai', sunday), { start:'2026-12-07T00:00', end:'2026-12-13T18:01', timezone:'Asia/Shanghai' });
  // Stepping back from thisWeek lands on the full previous natural week (Mon 00:00 -> Mon 00:00).
  const week = presetRange('thisWeek', 'Asia/Shanghai', friday);
  assert.deepEqual(shiftRange(week, -1, 'thisWeek', friday), { start:'2026-11-30T00:00', end:'2026-12-07T00:00', timezone:'Asia/Shanghai' });
});
