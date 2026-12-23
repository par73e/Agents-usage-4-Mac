import test from 'node:test';
import assert from 'node:assert/strict';
import {quotaPosition, quotaView, quotaMarks, quotaEventBand, retainQuotaRows, windowLabel, planLabel, quotaLatest, quotaAccounts, quotaChartOrder, accountSummary, readingAge, quotaTone, resetRelativeText, quotaResetState, nextResetTickMs, quotaCheckAt, quotaCycles, matchQuotaCycle, previousCycleRange} from '../web/src/content/dashboard/quota-view.js';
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

test('quotaCycles derives independent pool cycles, deduplicates legacy keys, and steps back cleanly',()=>{
  const now = Date.parse('2026-12-11T15:50:00Z'); // 23:50 Asia/Shanghai
  const agRows = [
    { window_key: 'antigravity:3p-5h:300', plan_type: 'Claude and GPT models', window_minutes: 300, timestamp_ms: now - 60_000, remaining_percent: 44, resets_at: '2026-12-11T18:57:15Z' },
    { window_key: 'antigravity:3p-weekly:10080', plan_type: 'Claude and GPT models', window_minutes: 10080, timestamp_ms: now - 60_000, remaining_percent: 22, resets_at: '2026-12-18T08:44:35Z' },
    { window_key: 'antigravity:gemini-5h:300', plan_type: 'Gemini Models', window_minutes: 300, timestamp_ms: now - 60_000, remaining_percent: 52, resets_at: '2026-12-11T15:51:44Z' },
    { window_key: 'antigravity:gemini-weekly:10080', plan_type: 'Gemini Models', window_minutes: 10080, timestamp_ms: now - 60_000, remaining_percent: 9, resets_at: '2026-12-13T03:25:50Z' },
  ];
  const groups = quotaCycles(agRows, 'Asia/Shanghai', now);
  assert.deepEqual(groups.map(g => g.label), ['Gemini Models', 'Claude and GPT models']);
  assert.deepEqual(groups[0].cycles.map(c => c.pillLabel), ['Gemini 7天', 'Gemini 5小时']);
  assert.deepEqual(groups[1].cycles.map(c => c.pillLabel), ['Claude/GPT 7天', 'Claude/GPT 5小时']);
  const gemini7d = groups[0].cycles[0];
  assert.equal(gemini7d.start, '2026-12-06T11:25');
  assert.equal(gemini7d.active, true);
  assert.equal(gemini7d.followNow, true);
  // Match active cycle and step back by one full 7-day cycle
  assert.equal(matchQuotaCycle(groups, { start: '2026-12-06T11:25', end: '2026-12-11T23:51' }, true, null)?.key, gemini7d.key);
  assert.equal(matchQuotaCycle(groups, { start: '2026-12-06T11:25', end: '2026-12-11T23:51' }, true, 'last7d'), null);
  assert.deepEqual(previousCycleRange(gemini7d, 'Asia/Shanghai'), { start: '2026-11-29T11:25', end: '2026-12-06T11:25', timezone: 'Asia/Shanghai' });

  // Codex: deduplicate legacy primary 7d slot, keep recently expired 5h as previous cycle, drop month-old expired unnamed window
  const codexRows = [
    { window_key: 'codex:primary:10080', plan_type: 'plus', window_minutes: 10080, timestamp_ms: Date.parse('2026-11-10T00:00:00Z'), remaining_percent: 10, resets_at: '2026-11-17T00:00:00Z' },
    { window_key: 'codex:secondary:10080', plan_type: 'plus', window_minutes: 10080, timestamp_ms: Date.parse('2026-12-11T09:31:00Z'), remaining_percent: 68, resets_at: '2026-12-14T11:43:15Z' },
    { window_key: 'codex:primary:300', plan_type: 'plus', window_minutes: 300, timestamp_ms: Date.parse('2026-12-11T09:31:00Z'), remaining_percent: 0, resets_at: '2026-12-11T09:32:38Z' },
  ];
  const codexGroups = quotaCycles(codexRows, 'Asia/Shanghai', now);
  assert.equal(codexGroups.length, 1);
  assert.deepEqual(codexGroups[0].cycles.map(c => c.pillLabel), ['Plus 7天', 'Plus 5小时']);
  assert.equal(codexGroups[0].cycles[0].start, '2026-12-07T19:43');
  assert.equal(codexGroups[0].cycles[0].active, true);
  assert.equal(codexGroups[0].cycles[1].active, false);
  assert.equal(codexGroups[0].cycles[1].start, '2026-12-11T12:32');
  assert.equal(codexGroups[0].cycles[1].end, '2026-12-11T17:33');
  assert.equal(matchQuotaCycle(codexGroups, { start: '2026-12-11T12:32', end: '2026-12-11T17:33' }, false, null)?.pillLabel, 'Plus 5小时');
});


test('quota clock observes five-minute countdowns and the two exact verification deadlines',()=>{
  const reset=Date.parse('2026-12-11T10:00:00Z');
  const point={resets_at:new Date(reset).toISOString(),remaining_percent:70,timestamp_ms:reset-300_000};
  assert.equal(nextResetTickMs([point],reset-183_000),1000);
  assert.equal(quotaCheckAt(point),reset+3000);
  assert.equal(nextResetTickMs([point],reset-1,quotaCheckAt(point)),1000);
  assert.equal(nextResetTickMs([point],reset+1000,quotaCheckAt(point)),2000);
  const firstAt=reset+19_000;
  const retry=quotaCheckAt(point,{count:1,lastAt:firstAt});
  assert.equal(retry,reset+54_000);
  assert.equal(nextResetTickMs([point],firstAt,retry),35_000);
  assert.equal(quotaCheckAt(point,{count:2,lastAt:retry}),Infinity);
  assert.equal(quotaCheckAt({...point,remaining_percent:100}),Infinity);
});
const NOW=Date.parse('2026-12-15T03:30:00Z'),GAP=15*60_000,DAY=86_400_000;
// A reading Magpie made of one account: its label tells accounts apart, each window holds one reading.
const account=(at,label='a•••ne@example.com')=>({label,plan:'plus',windows:[10080,300].map(window_minutes=>({key:`${label}:${window_minutes}`,window_minutes,points:[{timestamp_ms:at,remaining_percent:40}]}))});
test("Magpie's reading stands in while the range reaches the present and it is not a day old",()=>{
  const accounts=[account(NOW-60_000)];
  assert.equal(accountSummary(accounts,NOW,NOW),accounts);
  // The logs may hold newer records: the reading still names each account, which they cannot.
  assert.equal(accountSummary(accounts,NOW+60_000,NOW),accounts);
  // A reading exactly a day old is still shown; one older is history.
  assert.equal(accountSummary([account(NOW-DAY)],NOW,NOW).length,1);
  assert.equal(accountSummary([account(NOW-DAY-1)],NOW,NOW),null);
});
test("the logs' summary is shown for a range that ends before the present, or without a reading",()=>{
  assert.equal(accountSummary([account(NOW)],NOW-GAP-1,NOW),null);
  // A range ending within a gap of the present still reaches it.
  assert.equal(accountSummary([account(NOW)],NOW-GAP,NOW).length,1);
  for(const accounts of [null,undefined,[],[{label:'a',plan:'plus',windows:[]}],[{label:'a',plan:'plus',windows:[{key:'empty',points:[]}]}]])assert.equal(accountSummary(accounts,NOW,NOW),null);
  // What counts is the newest reading, not the account listed first.
  assert.equal(accountSummary([account(NOW-DAY,'o•••ld@example.com'),account(NOW,'n•••ew@example.com')],NOW,NOW).length,2);
});
test('a reading older than a gap is said beside its time, in minutes, then hours, then days',()=>{
  assert.equal(readingAge(NOW-14*60_000,NOW),'');
  assert.equal(readingAge(NOW-15*60_000,NOW),'已 15 分钟没有新读数');
  assert.equal(readingAge(NOW-59*60_000-59_000,NOW),'已 59 分钟没有新读数');
  assert.equal(readingAge(NOW-3*3600_000,NOW),'已 3 小时没有新读数');
  assert.equal(readingAge(NOW-26*3600_000,NOW),'已 1 天没有新读数');
});
test('quotaCycles prefers fresh Magpie per-account balances and keeps end date on cross-day expired cycles',()=>{
  const now=Date.parse('2026-12-15T07:26:00Z'); // 15:26 Asia/Shanghai
  const accounts=[
    { label:'a···07@gmail.com', plan:'plus', windows:[
      { key:'a7', window_minutes:10080, points:[{ timestamp_ms:now-60_000, remaining_percent:82, resets_at:'2026-12-21T10:54:00Z' }] },
      { key:'a5', window_minutes:300, points:[{ timestamp_ms:now-60_000, remaining_percent:0, resets_at:'2026-12-15T07:41:00Z' }] },
    ]},
    { label:'w···05@gmail.com', plan:'plus', windows:[
      { key:'w7', window_minutes:10080, points:[{ timestamp_ms:now-120_000, remaining_percent:5, resets_at:'2026-12-19T05:16:00Z' }] },
    ]},
  ];
  const groups=quotaCycles([], 'Asia/Shanghai', now, accounts);
  assert.deepEqual(groups.map(g=>g.label), ['Plus · a···07@gmail.com', 'Plus · w···05@gmail.com']);
  assert.equal(groups[0].cycles[0].pillLabel, 'Plus a···07 7天');
  assert.equal(groups[0].cycles[0].start, '2026-12-14T18:54');
  assert.equal(groups[1].cycles[0].pillLabel, 'Plus w···05 7天');
  // Cross-day expired cycle ending today keeps both month/day labels (not "11/15 14:33 ～ 14:34").
  const expiredRow=[{ window_key:'codex:primary:43200', plan_type:'free', window_minutes:43200, timestamp_ms:now-DAY, remaining_percent:91, resets_at:'2026-12-15T06:33:12Z' }];
  const fallback=quotaCycles(expiredRow, 'Asia/Shanghai', now, null);
  assert.equal(fallback[0].cycles[0].spanText, '11/15 14:33 ～ 12/15 14:34');
});
