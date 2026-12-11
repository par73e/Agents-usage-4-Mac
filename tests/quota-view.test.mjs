import test from 'node:test';
import assert from 'node:assert/strict';
import {quotaPosition, quotaView, quotaMarks, quotaEventBand, retainQuotaRows, windowLabel, planLabel, quotaLatest, quotaAccounts, quotaChartOrder, quotaTone, resetRelativeText, quotaResetState, nextResetTickMs} from '../web/src/content/dashboard/quota-view.js';
const bins = [{start_ms:100,end_ms:200},{start_ms:200,end_ms:500},{start_ms:500,end_ms:600}];
const point=(time,remaining=50)=>({timestamp_ms:time,remaining_percent:remaining,snapshot_id:String(time)});
test('exact snapshots share equal-width token bin edges, including partial bins',()=>{
  assert.equal(quotaPosition(100,bins),0);assert.equal(quotaPosition(200,bins),1/3);
  assert.equal(quotaPosition(350,bins),.5);assert.equal(quotaPosition(600,bins),1);
});
test('shared zoom preserves real timestamps, context and exclusive end',()=>{
  const w={context_before:point(50),points:[point(150),point(250),point(550)],events:[{lower_ms:150,upper_ms:250},{lower_ms:550,upper_ms:600}]};
  const v=quotaView(w,bins,[1,1]);assert.deepEqual(v.points,[point(250)]);assert.equal(v.context.timestamp_ms,150);
  assert.equal(v.start,200);assert.equal(v.end,500);assert.equal(v.events.length,1);
});
test('absence of snapshots is not converted into zero',()=>{
  const v=quotaView({context_before:point(50),points:[],events:[]},bins,[0,2]);
  assert.equal(v.points.length,0);assert.equal(v.context.remaining_percent,50);
});
test('hover thinning retains extrema and both recovery observations',()=>{
  const points=Array.from({length:1000},(_,i)=>point(100+i/10,50));points[100].remaining_percent=0;points[200].remaining_percent=100;
  const marks=quotaMarks(points,bins,50,[{lower_ms:points[321].timestamp_ms,upper_ms:points[322].timestamp_ms}]);
  for(const i of [0,100,200,321,322,999])assert.ok(marks.includes(points[i]));
  assert.ok(marks.length<50);
});
test('quota labels use recorded window lengths instead of primary assumptions',()=>{
  assert.equal(windowLabel(10080),'7 天窗口');assert.equal(windowLabel(300),'5 小时窗口');assert.equal(windowLabel(90),'90 分钟窗口');
});
test('subpixel recovery intervals retain exact duration and a separate visible cue',()=>{
  const band=quotaEventBand({lower_ms:250,upper_ms:250.01},bins,1000);
  assert.ok(band.actualWidth<1);assert.equal(band.narrow,true);assert.equal(band.cueWidth,8);
  assert.ok(band.cueStart<=band.end && band.cueStart+band.cueWidth>=band.end);
});
test('recovery cues stay inside the plot while wide intervals retain their scale',()=>{
  for(const event of [{lower_ms:99,upper_ms:100.01},{lower_ms:599.98,upper_ms:599.99}]){
    const band=quotaEventBand(event,bins,300);assert.ok(band.cueStart>=0);assert.ok(band.cueStart+band.cueWidth<=300);
  }
  const band=quotaEventBand({lower_ms:100,upper_ms:200},bins,300);
  assert.equal(band.actualWidth,100);assert.equal(band.narrow,false);
});
test('polling identical quota records preserves row and collection identity for hover',()=>{
  const before=[{id:'restore',lower_ms:100,upper_ms:200,remaining_after:100}];
  assert.equal(retainQuotaRows(before,JSON.parse(JSON.stringify(before)),'id'),before);
});
test('appending new snapshots retains the hovered historical row',()=>{
  const before=[point(100),point(200)];
  const next=retainQuotaRows(before,[...JSON.parse(JSON.stringify(before)),point(300)],'snapshot_id');
  assert.equal(next[0],before[0]);assert.equal(next[1],before[1]);assert.equal(next.length,3);
});
test('changed, removed and reordered records do not retain stale evidence',()=>{
  const before=[point(100),point(200)];
  const changed=retainQuotaRows(before,[point(100,75)],'snapshot_id');
  assert.notEqual(changed[0],before[0]);assert.equal(changed[0].remaining_percent,75);assert.equal(changed.length,1);
  const reordered=retainQuotaRows(before,[point(200),point(100)],'snapshot_id');
  assert.equal(reordered[0],before[1]);assert.equal(reordered[1],before[0]);
  const old=[{id:'one',value:1,removed:2}];
  assert.equal(retainQuotaRows(old,[{id:'one',value:1}],'id')[0].removed,undefined);
});

// A window as the query returns it: ``points`` lie in the selected range and
// ``context_before`` is the last record before it.
const window=(key,plan_type,window_minutes,points,context_before=null,slot='primary')=>({key,plan_type,window_minutes,slot,points,context_before,events:[]});
test('the summary groups windows by the plan the log states, the plan seen most recently first',()=>{
  const groups=quotaAccounts([
    window('codex:primary:10080','plus',10080,[],point(1000)),
    window('codex:primary:300','plus',300,[point(5000),point(6000)]),
    window('codex:secondary:10080','plus',10080,[point(5000),point(6000)],null,'secondary'),
    window('codex:primary:43200','free',43200,[point(5500)]),
  ]);
  assert.deepEqual(groups.map(group=>group.plan),['plus','free']);
  assert.deepEqual(groups[0].windows.map(w=>w.key),['codex:secondary:10080','codex:primary:300']);
  assert.deepEqual(groups[1].windows.map(w=>w.key),['codex:primary:43200']);
});
test('the latest observation is the last record in the range, or the one before it',()=>{
  assert.equal(quotaLatest(window('a',null,300,[point(100),point(200)])).timestamp_ms,200);
  assert.equal(quotaLatest(window('a',null,300,[],point(50))).timestamp_ms,50);
  assert.equal(quotaLatest(window('a',null,300,[])),null);
});
test('a plan without a record in the range keeps the balance of the window it was last seen in',()=>{
  const groups=quotaAccounts([
    window('codex:primary:10080','plus',10080,[],point(1000)),
    window('codex:primary:43200','free',43200,[],point(900)),
    window('codex:other:60','plus',60,[],point(300)),
  ]);
  assert.deepEqual(groups.map(group=>[group.plan,group.windows[0].key,quotaLatest(group.windows[0]).timestamp_ms]),
    [['plus','codex:primary:10080',1000],['free','codex:primary:43200',900]]);
});
test('of one plan the window seen more recently comes first, then the longer primary window above 5h',()=>{
  const groups=quotaAccounts([
    window('codex:primary:10080','plus',10080,[point(1000)]),
    window('codex:secondary:10080','plus',10080,[point(6000)],null,'secondary'),
    window('codex:primary:300','plus',300,[point(6000)]),
  ]);
  assert.deepEqual(groups[0].windows.map(w=>w.key),['codex:secondary:10080','codex:primary:300','codex:primary:10080']);
});
test('a window whose records never state a plan is not named from its length',()=>{
  assert.equal(planLabel('plus'),'Plus');assert.equal(planLabel('free'),'Free');assert.equal(planLabel('ultra'),'ultra');
  assert.equal(planLabel(null),'未注明套餐');assert.equal(planLabel(undefined),'未注明套餐');
  const groups=quotaAccounts([window('codex:primary:10080',null,10080,[point(5000)]),window('codex:primary:300','free',300,[point(5000)])]);
  assert.deepEqual(groups.map(group=>group.plan),['free','']);
});
test('windows without any record are left out',()=>{
  assert.deepEqual(quotaAccounts([window('codex:primary:300','plus',300,[])]),[]);
  assert.deepEqual(quotaAccounts([]),[]);
});
test('the charts follow the summary, a window the summary leaves out closing the list',()=>{
  const order=quotaChartOrder([
    window('codex:primary:10080','plus',10080,[],point(1000)),
    window('codex:primary:300','plus',300,[point(6000)]),
    window('codex:primary:43200','free',43200,[point(5500)]),
    window('codex:secondary:10080','plus',10080,[point(6000)],null,'secondary'),
  ]);
  assert.deepEqual(order.map(w=>w.key),['codex:secondary:10080','codex:primary:300','codex:primary:43200','codex:primary:10080']);
  // A plan seen only before the range keeps its place, after the plans seen in it.
  const quiet=quotaChartOrder([window('codex:primary:10080','plus',10080,[],point(1000)),window('codex:primary:300','plus',300,[point(6000)]),window('codex:primary:43200','free',43200,[],point(900))]);
  assert.deepEqual(quiet.map(w=>w.key),['codex:primary:300','codex:primary:43200','codex:primary:10080']);
});
test('quota tone and reset relative text reflect recorded values without inventing reset causes',()=>{
  assert.equal(quotaTone(0),'critical');assert.equal(quotaTone(5),'critical');
  assert.equal(quotaTone(6),'low');assert.equal(quotaTone(20),'low');
  assert.equal(quotaTone(21),'normal');assert.equal(quotaTone(100),'normal');
  const base = Date.parse('2026-12-11T10:00:00Z');
  assert.equal(resetRelativeText('2026-12-11T09:59:00Z', base),'已过预计时间');
  assert.equal(resetRelativeText('2026-12-11T10:35:00Z', base),'约 35 分钟后');
  assert.equal(resetRelativeText('2026-12-11T12:30:00Z', base),'约 2 小时 30 分后');
  assert.equal(resetRelativeText('2026-12-14T10:00:00Z', base),'约 3 天后');
  assert.equal(resetRelativeText(null, base),'');
});
test('antigravity quota groups place Gemini Models above Claude and GPT models with weekly above 5h',()=>{
  const windows=[
    window('antigravity:3p-5h:300','Claude and GPT models',300,[point(6000,0)]),
    window('antigravity:3p-weekly:10080','Claude and GPT models',10080,[point(6000,50)],null,'secondary'),
    window('antigravity:gemini-5h:300','Gemini Models',300,[point(6000,79)]),
    window('antigravity:gemini-weekly:10080','Gemini Models',10080,[point(6000,15)],null,'secondary'),
  ];
  assert.deepEqual(quotaAccounts(windows).map(group=>group.plan),['Gemini Models','Claude and GPT models']);
  assert.deepEqual(quotaChartOrder(windows).map(w=>w.key),[
    'antigravity:gemini-weekly:10080','antigravity:gemini-5h:300','antigravity:3p-weekly:10080','antigravity:3p-5h:300',
  ]);
});
test('quotaResetState and nextResetTickMs drive live countdowns and expected-reset indicators',()=>{
  const base = Date.parse('2026-12-11T10:00:00Z');
  const observed = base - 3600_000;
  // Already passed reset time with <100% observed before reset -> expected_reset
  const expired = quotaResetState({ remaining_percent: 0, timestamp_ms: observed, resets_at: '2026-12-11T09:59:00Z' }, base);
  assert.equal(expired.phase, 'expected_reset');assert.equal(expired.expectedReset, true);assert.equal(expired.text, '预计已重置');
  // Already 100% after reset -> past (not flagged as pending reset)
  const full = quotaResetState({ remaining_percent: 100, timestamp_ms: observed, resets_at: '2026-12-11T09:59:00Z' }, base);
  assert.equal(full.phase, 'past');assert.equal(full.expectedReset, false);
  // Within 60s -> second-level imminent countdown & 1s tick
  const soon = quotaResetState({ remaining_percent: 15, timestamp_ms: observed, resets_at: '2026-12-11T10:00:42Z' }, base);
  assert.equal(soon.phase, 'imminent');assert.equal(soon.text, '42 秒后重置');
  assert.equal(nextResetTickMs([{ resets_at: '2026-12-11T10:00:42Z' }], base), 1000);
  // Within 5m -> min + sec countdown
  const mins = quotaResetState({ remaining_percent: 15, timestamp_ms: observed, resets_at: '2026-12-11T10:02:15Z' }, base);
  assert.equal(mins.phase, 'imminent');assert.equal(mins.text, '2 分 15 秒后重置');
  // Hours away -> 15s tick; days away -> 60s tick
  assert.equal(nextResetTickMs([{ resets_at: '2026-12-11T13:00:00Z' }], base), 15_000);
  assert.equal(nextResetTickMs([{ resets_at: '2026-12-15T10:00:00Z' }], base), 60_000);
});
