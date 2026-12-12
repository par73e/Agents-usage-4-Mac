import test from 'node:test';
import assert from 'node:assert/strict';
import {exact, short, percent, roundCeiling, wallText, clockParts} from '../web/src/content/dashboard/format.js';
import {createRequire} from 'node:module';
// The chart library's own rule for the ticks of a fixed range, as its axes use it.
const {getTickValuesFixedDomain} = createRequire(import.meta.url)('../web/node_modules/recharts/lib/util/scale/getNiceTickValues.js');
// The page's own formatter for the labels of a value axis.
import {numericAxisFormatter} from '../web/src/charting/chart-theme.js';
import {splitModelName, modelKey, modelTitle, modelId, groupModels, rankModels, foldedRows} from '../web/src/content/dashboard/models.js';
import {previousRange, changePercent, quietRange, zoneMinute} from '../web/src/content/dashboard/range-compare.js';
import {timeTicks, zonedTime, roundUp, axisName, periodLabels} from '../web/src/content/dashboard/time-ticks.js';

const SH='Asia/Shanghai';
const at=text=>Date.parse(text);
// Buckets of ``minutes``, the first starting at ``from``, each named as the log names it.
function bins(from,count,minutes){
  return Array.from({length:count},(_,i)=>{const start=from+i*minutes*60000,end=start+minutes*60000,p=clockParts(start,SH);
    return{id:String(i),start_ms:start,end_ms:end,start:new Date(start).toISOString(),end:new Date(end).toISOString(),label:`${p.month}/${p.day} ${p.hour}:${p.minute}`,partial:false};});
}
const model=(name,tokens,responses=1)=>({name,tokens,responses,efforts:{high:tokens},response_ids:[`${name}-1`],
  buckets:[{tokens,responses,efforts:{high:tokens},cached:0,uncached:tokens,cache_unknown:0,output:0}]});

test('a count is written in full under one 万, and in 万 and 亿 above it',()=>{
  assert.equal(short(2277),'2,277');assert.equal(short(9999),'9,999');
  assert.equal(short(18493),'1.85万');assert.equal(short(33246004),'3324.6万');
  assert.equal(short(353044393),'3.53亿');assert.equal(short(0),'0');assert.equal(short(null),'0');
  assert.equal(exact(91481768),'91,481,768');assert.equal(exact(12.6),'13');
  assert.equal(percent(1,3),'33.3');assert.equal(percent(5,0),null);assert.equal(percent(0,10),null);
  assert.equal(wallText('2026-11-19T16:59'),'11/19 16:59');assert.equal(wallText('2026-11-19'),'11/19');assert.equal(wallText(null),'');
});

test('the top of a value axis is not below the tallest bar and leaves little room above it',()=>{
  assert.equal(roundCeiling(103000000),120000000,'a bar just over a hundred million no longer gets an axis that reaches two hundred');
  assert.equal(roundCeiling(91481768),100000000);assert.equal(roundCeiling(22500000),24000000);assert.equal(roundCeiling(74693000),80000000);
  assert.equal(roundCeiling(25100000),28000000);assert.equal(roundCeiling(4100000),4500000);assert.equal(roundCeiling(7500),8000);
  assert.equal(roundCeiling(20000000),20000000);assert.equal(roundCeiling(3000),3200);assert.equal(roundCeiling(3001),3200);assert.equal(roundCeiling(4999999),6000000);
  assert.equal(roundCeiling(0),1);assert.equal(roundCeiling(-5),1);
  // From a hundred up, a count of tokens never ends lower than three quarters of the way up.
  for (let power = 2; power < 13; power++) for (let step = 1; step < 1000; step++) {
    const bar = step / 100 * 10 ** power, top = roundCeiling(bar);
    assert.ok(top >= bar * (1 - 1e-9) && top <= bar * 1.34, `${bar}: top ${top}`);
  }
});

test('the chart library spaces its ticks evenly inside every end the axis can take, and each tick is written as it is',()=>{
  const ticksOf = (top, tickCount = 5) => getTickValuesFixedDomain([0, top], tickCount, true, "adaptive");
  const evenly = top => {
    const ticks = ticksOf(top);
    return ticks.length >= 4 && ticks.at(-1) === top
      && ticks.slice(1).every((tick, i) => Math.abs(tick - ticks[i] - (ticks[1] - ticks[0])) < 1e-6 * ticks[1]);
  };
  // The same number with every digit it has, in the notation the axis uses for it.
  const asWritten = (value, top) => new Intl.NumberFormat("zh-CN", { notation: top < 10000 ? "standard" : "compact", maximumFractionDigits: 6 }).format(value);
  const exact = top => { const ticks = ticksOf(top), written = numericAxisFormatter(ticks, { locale: "zh-CN" }); return ticks.every(tick => written(tick) === asWritten(tick, top)); };
  const ends = new Set();
  // As multiples of their own power of ten.
  for (let power = 2; power < 13; power++) for (let step = 1; step < 1000; step++) {
    const bar = step / 100 * 10 ** power;
    ends.add(Number((roundCeiling(bar) / 10 ** Math.floor(Math.log10(bar))).toFixed(2)));
  }
  assert.deepEqual([...ends].sort((a, b) => a - b), [1, 1.2, 1.6, 2, 2.4, 2.8, 3.2, 3.6, 4, 4.5, 6, 8, 10]);
  for (let power = 2; power < 13; power++) for (const end of ends) {
    assert.ok(evenly(end * 10 ** power), `${end}e${power}`);
    assert.ok(exact(end * 10 ** power), `${end}e${power}`);
  }
  assert.deepEqual(ticksOf(1.2e8), [0, 3e7, 6e7, 9e7, 1.2e8]);
  // An end a tenth off gets a last gap that is shorter than the others.
  assert.equal(evenly(1.1e8), false);
  // An end two tenths from its neighbours is spaced evenly, but the axis keeps
  // one decimal: its third tick, 1.05亿, would read 1.1亿. So 1.4 is not an end.
  assert.deepEqual(ticksOf(1.4e8), [0, 3.5e7, 7e7, 1.05e8, 1.4e8]);
  assert.equal(numericAxisFormatter(ticksOf(1.4e8), { locale: "zh-CN" })(1.05e8), '1.1亿');
  assert.equal(exact(1.4e8), false);
});

test('a model is the part of its name after the last slash',()=>{
  assert.deepEqual(splitModelName('imported-2/gpt-6.2-sol'),{model:'gpt-6.2-sol',tag:'imported-2'});
  assert.deepEqual(splitModelName('workbuddy/glm-5.3'),{model:'glm-5.3',tag:'workbuddy'});
  assert.deepEqual(splitModelName('Gemini 4 Neon'),{model:'Gemini 4 Neon',tag:''});
  assert.equal(modelTitle('workbuddy/glm-5.3'),'glm-5.3');assert.equal(modelTitle('workbuddy/glm-5.3',false),'workbuddy/glm-5.3');
  assert.equal(modelTitle('unknown'),'未知模型');assert.equal(modelTitle(undefined),'未知模型');
});

test('the same model is one key however it is written, and two models stay two',()=>{
  assert.equal(modelKey('gpt-6.2-sol'),modelKey('imported-2/GPT_6.2 sol'));
  assert.equal(modelKey('workbuddy/kimi-k3-1'),'kimik31');assert.equal(modelKey('workbuddy/kimi-k3.1-pro'),'kimik3.1pro');
  assert.notEqual(modelKey('workbuddy/kimi-k3-1'),modelKey('workbuddy/kimi-k3.1-pro'));
  assert.equal(modelKey('unknown'),'unknown');assert.equal(modelKey(''),'unknown');
  assert.equal(modelId('gpt6.2sol'),'model-gpt6-2e-2sol');assert.notEqual(modelId('glm5.3'),modelId('glm53'));
});

test('ways of writing one model are merged into one chart, and nothing is lost',()=>{
  const source=[model('imported-2/gpt-6.2-sol',50,2),model('gpt-6.2-sol',100,3),model('workbuddy/glm-5.3',20,1)];
  const before=JSON.stringify(source);
  const merged=groupModels(source,true);
  assert.deepEqual(merged.map(group=>[group.title,group.tokens,group.responses]),[['gpt-6.2-sol',150,5],['glm-5.3',20,1]]);
  assert.deepEqual(merged[0].names,['imported-2/gpt-6.2-sol','gpt-6.2-sol']);
  assert.deepEqual(merged[0].response_ids,['imported-2/gpt-6.2-sol-1','gpt-6.2-sol-1']);
  assert.equal(merged[0].buckets[0].tokens,150);assert.equal(merged[0].buckets[0].responses,5);assert.equal(merged[0].efforts.high,150);
  assert.equal(JSON.stringify(source),before);
  // Unmerged, every way of writing stays its own chart, under its whole name.
  const separate=groupModels(source,false);
  assert.deepEqual(separate.map(group=>group.title),['gpt-6.2-sol','imported-2/gpt-6.2-sol','workbuddy/glm-5.3']);
  assert.equal(separate[0].names.length,1);
});

test('the ranking puts one model on one row, split by agent, largest first',()=>{
  const rows=rankModels([
    {agent:'codex',models:[model('gpt-6.2-sol',100,3),model('imported-2/gpt-6.2-sol',50,2),model('workbuddy/glm-5.3',20,1),model('unknown',0,0)]},
    {agent:'claude',models:[model('workbuddy/glm-5.3',5,1),model('zhipu/glm-5.4',300,9)]},
  ],true);
  assert.deepEqual(rows.map(row=>[row.title,row.tokens,row.by,row.count]),[
    ['glm-5.4',300,{claude:300},9],
    ['gpt-6.2-sol',150,{codex:150},5],
    ['glm-5.3',25,{codex:20,claude:5},2],
  ]);
  assert.deepEqual(rows[1].writings,['gpt-6.2-sol','imported-2/gpt-6.2-sol']);assert.deepEqual(rows[2].names,{codex:['workbuddy/glm-5.3'],claude:['workbuddy/glm-5.3']});
  // Unmerged, each way of writing is a row of its own, and only agents that used it appear.
  const separate=rankModels([{agent:'codex',models:[model('gpt-6.2-sol',100,3),model('imported-2/gpt-6.2-sol',50,2)]}],false);
  assert.deepEqual(separate.map(row=>[row.title,row.by]),[['gpt-6.2-sol',{codex:100}],['imported-2/gpt-6.2-sol',{codex:50}]]);
});

test('a folded ranking lists its first rows and keeps a chosen row beside them',()=>{
  const rows=['a','b','c','d','e'].map(id=>({id}));
  // Without a choice only the first rows are listed, in their order.
  assert.deepEqual(foldedRows(rows,3),[{id:'a'},{id:'b'},{id:'c'}]);
  // A row among the first is not listed twice.
  assert.deepEqual(foldedRows(rows,3,row=>row.id==='b'),[{id:'a'},{id:'b'},{id:'c'}]);
  // A row chosen from further down stays listed after the first ones.
  assert.deepEqual(foldedRows(rows,3,row=>row.id==='e'),[{id:'a'},{id:'b'},{id:'c'},{id:'e'}]);
  // A choice that is not on the list changes nothing, and a short list stays whole.
  assert.deepEqual(foldedRows(rows,3,()=>false),[{id:'a'},{id:'b'},{id:'c'}]);
  assert.deepEqual(foldedRows(rows.slice(0,2),3),[{id:'a'},{id:'b'}]);
});

test('the range before is as long as the selected one and ends where it starts',()=>{
  assert.deepEqual(previousRange({start:'2026-11-19T16:59',end:'2026-11-26T16:59'}),{start:'2026-11-12T16:59',end:'2026-11-19T16:59',length:7*1440*60000});
  assert.equal(previousRange({start:'2026-11-05T10:00',end:'2026-11-10T10:00'}).start,'2026-10-31T10:00');
  assert.equal(changePercent(150,100),50);assert.equal(changePercent(75,100),-25);assert.equal(changePercent(10,0),null);assert.equal(changePercent(null,10),null);
  assert.equal(zoneMinute(at('2026-11-20T00:00:00Z'),SH),'2026-11-20T08:00');
});

test('a range that is mostly empty at one end comes with the span that holds records',()=>{
  const list=bins(at('2026-11-19T12:00:00+08:00'),10,360);
  const result={bins:list,total_buckets:list.map((bin,i)=>({tokens:i<4?100:0}))};
  const tail=quietRange(result,SH);
  assert.equal(tail.side,'tail');assert.equal(tail.empty,6);
  assert.equal(tail.since,list[3].end_ms);
  assert.deepEqual([tail.start,tail.end],[zoneMinute(list[0].start_ms,SH),zoneMinute(list[4].end_ms,SH)]);
  const head=quietRange({bins:list,total_buckets:list.map((bin,i)=>({tokens:i>=6?100:0}))},SH);
  assert.equal(head.side,'head');assert.equal(head.since,list[6].start_ms);
  assert.deepEqual([head.start,head.end],[zoneMinute(list[5].start_ms,SH),zoneMinute(list[9].end_ms,SH)]);
  // Too little empty to matter, nothing at all, or no bins: no hint.
  assert.equal(quietRange({bins:list,total_buckets:list.map((bin,i)=>({tokens:i<7?100:0}))},SH),null);
  assert.equal(quietRange({bins:list,total_buckets:list.map(()=>({tokens:0}))},SH),null);
  assert.equal(quietRange(null,SH),null);assert.equal(quietRange({bins:list,total_buckets:[]},SH),null);
});

test('clock times are found in the statistics zone',()=>{
  assert.equal(zonedTime(SH,2026,11,20,0,0),at('2026-11-19T16:00:00Z'));
  assert.equal(roundUp(at('2026-11-19T16:59:00+08:00'),SH,1440),at('2026-11-20T00:00:00+08:00'));
  assert.equal(roundUp(at('2026-11-20T00:00:00+08:00'),SH,1440),at('2026-11-20T00:00:00+08:00'));
  assert.equal(roundUp(at('2026-11-20T03:01:00+08:00'),SH,360),at('2026-11-20T06:00:00+08:00'));
  // A zone that moves its clock: the next midnight is found on the wall clock.
  assert.equal(roundUp(at('2026-03-28T12:00:00+01:00'),'Europe/Berlin',1440),at('2026-03-29T00:00:00+01:00'));
  assert.equal(roundUp(at('2026-10-24T12:00:00+02:00'),'Europe/Berlin',1440),at('2026-10-25T00:00:00+02:00'));
});

test('time labels sit at the start of each day where the buckets allow it',()=>{
  const week=bins(at('2026-11-19T12:00:00+08:00'),30,360);
  const ticks=timeTicks(week,SH,1100);
  assert.deepEqual(ticks.map(tick=>tick.text),['11/20','11/21','11/22','11/23','11/24','11/25','11/26']);
  assert.equal(ticks[0].index,2,'the label is under the bucket that starts at midnight');assert.equal(ticks.at(-1).index,26);
  assert.equal(ticks[0].at,at('2026-11-20T00:00:00+08:00'));
});

test('bars that do not start at midnight still get the day they hold',()=>{
  // Thirty days in bars from six in the evening to six in the morning, and back.
  const month=bins(at('2026-10-27T18:00:00+08:00'),60,720);
  const ticks=timeTicks(month,SH,1100);
  assert.deepEqual(ticks.slice(0,3).map(tick=>[tick.index,tick.text]),[[0,'10/28'],[6,'10/31'],[12,'11/03']]);
  assert.ok(ticks.length<=14);
});

test('a short range is labelled by round hours, and a date at midnight',()=>{
  const day=bins(at('2026-11-25T17:00:00+08:00'),28,60);
  const ticks=timeTicks(day,SH,1100);
  assert.deepEqual(ticks.map(tick=>tick.text),['18:00','11/26','06:00','12:00','18:00']);
  assert.equal(ticks[1].index,7);
  assert.deepEqual(timeTicks([],SH,1100),[]);
});

test('on an axis a bucket that starts a day is named by its date alone',()=>{
  assert.equal(axisName(bins(at('2026-11-19T12:00:00+08:00'),3,720)[1],SH),'11/20');
  assert.equal(axisName(bins(at('2026-11-19T12:00:00+08:00'),3,720)[0],SH),'11/19 12:00');
  assert.equal(axisName({label:'11/20',start_ms:at('2026-11-19T16:00:00Z')},SH),'11/20');
});


test('daily ticks include every New York date on both sides of DST changes',()=>{
  const zone='America/New_York';
  for (const [month,start,labels] of [
    [3,6,['03/06','03/07','03/08','03/09','03/10','03/11','03/12']],
    [10,30,['10/30','10/31','11/01','11/02','11/03','11/04','11/05']],
  ]) {
    const days=labels.map((_,i)=>({start_ms:zonedTime(zone,2026,month,start+i,0,0),end_ms:zonedTime(zone,2026,month,start+i+1,0,0)}));
    assert.deepEqual(timeTicks(days,zone,1100).map(tick=>tick.text),labels);
  }
  assert.equal(roundUp(at('2026-11-01T00:00:01-04:00'),zone,1440),at('2026-11-02T00:00:00-05:00'));
  assert.equal(roundUp(at('2026-11-01T01:00:00-05:00'),zone,60),at('2026-11-01T01:00:00-05:00'));
});

test('daily roundUp uses the first valid instant when midnight is skipped',()=>{
  assert.equal(roundUp(at('2026-03-07T23:57:00-05:00'),'America/Havana',1440),at('2026-03-08T01:00:00-04:00'));
  assert.equal(roundUp(at('2011-12-29T23:59:00-10:00'),'Pacific/Apia',1440),at('2011-12-31T00:00:00+14:00'));
});

test('years of daily ticks are sampled across the full displayed span',()=>{
  const tiles=bins(at('2024-01-01T00:00:00Z'),750,1440);
  const ticks=timeTicks(tiles,'UTC',1100);
  assert.equal(ticks[0].index,0);
  assert.equal(ticks.at(-1).index,749);
  assert.ok(ticks.length<=Math.floor(1100/74));
  assert.ok(ticks.every((tick,i)=>i===0 || tick.at>ticks[i-1].at));
});

test('repeated wall-clock periods include their distinct UTC offsets',()=>{
  const zone='America/New_York';
  const repeated=[
    {start_ms:at('2026-11-01T01:00:00-04:00'),label:'11/01 01:00',offset:'-0400'},
    {start_ms:at('2026-11-01T01:00:00-05:00'),label:'11/01 01:00',offset:'-0500'},
    {start_ms:at('2026-11-01T02:00:00-05:00'),label:'11/01 02:00',offset:'-0500'},
  ];
  assert.deepEqual(periodLabels(repeated,zone),['11/01 01:00 -0400','11/01 01:00 -0500','11/01 02:00']);
});
