import test from 'node:test';
import assert from 'node:assert/strict';
import {totalBreakdown, tokenSeries, orderedTooltipSeries} from '../web/src/content/dashboard/token-series.js';
import {buildChartView} from '../web/src/content/dashboard/chart-view.js';
import {groupModels} from '../web/src/content/dashboard/models.js';
function fixture(){
  const buckets=[{id:'a',tokens:110,responses:1,efforts:{medium:110},cached:70,uncached:30,output:10,cache_unknown:0},{id:'b',tokens:55,responses:1,efforts:{high:55},cached:0,uncached:0,output:5,cache_unknown:50}];
  return {bins:[{id:'a',start_ms:0,end_ms:100},{id:'b',start_ms:100,end_ms:200}],models:[{name:'one',efforts:{medium:110,high:55},buckets,response_ids:[]},{name:'two',efforts:{medium:110,high:55},buckets,response_ids:[]}],total_buckets:[{id:'a',tokens:240,recorded:220,estimated:20,responses:2},{id:'b',tokens:120,recorded:110,estimated:10,responses:2}],totals:{total_tokens:360,recorded_tokens:330,estimated_tokens:30}};
}
for(const mode of ['effort','composition'])test(`all-model ${mode} stacks conserve totals and keep legacy estimates separate`,()=>{
  const result=fixture(),before=JSON.stringify(result),view=totalBreakdown(result,mode);
  for(const bucket of view.buckets){
    const sum=view.series.reduce((n,s)=>n+(s.key==='estimated'?bucket.estimated:mode==='effort'?bucket.efforts[s.key]||0:bucket[s.key]||0),0);
    assert.equal(sum,bucket.tokens);
  }
  assert.equal(view.efforts.medium,220);assert.equal(view.efforts.high,110);
  assert.equal(view.series.at(-1).key,'estimated');assert.equal(JSON.stringify(result),before);
  const shared=tokenSeries(mode,result.models[0].efforts,result.models[0].buckets);
  for(const s of shared)assert.equal(view.series.find(x=>x.key===s.key).color,s.color);
  assert.equal(orderedTooltipSeries(mode,view.series)[0].key,mode==='effort'?'medium':'cached');
});
test('overview and zoom keep aggregate breakdown aligned with displayed buckets',()=>{
  const result=fixture(),overview=totalBreakdown(buildChartView(result,[0,1],1),'composition');
  assert.equal(overview.buckets.length,1);assert.equal(overview.buckets[0].tokens,360);assert.equal(overview.buckets[0].cached,140);
  const zoom=totalBreakdown(buildChartView(result,[1,1]),'effort');assert.equal(zoom.buckets[0].efforts.high,110);assert.equal(zoom.buckets[0].tokens,120);
});
test('legacy-only and empty scopes keep unknown usage honest',()=>{
  const result=fixture();result.models=[];result.total_buckets=[{tokens:20,recorded:0,estimated:20}];result.totals={total_tokens:20,estimated_tokens:20};
  assert.deepEqual(totalBreakdown(result,'effort').series.map(s=>s.key),['estimated']);
  result.total_buckets=[];result.totals={total_tokens:0,estimated_tokens:0};assert.deepEqual(totalBreakdown(result,'effort').series,[]);
});

test('the tooltip names each series exactly as the legend does',()=>{
  const efforts={high:55,medium:110,xhigh:20,ultra:5};
  const shown=tokenSeries('effort',efforts,[]);
  const tooltip=orderedTooltipSeries('effort',shown);
  // The common levels lead, and nothing is left out or renamed.
  assert.deepEqual(tooltip.slice(0,2).map(s=>s.key),['medium','high']);
  assert.deepEqual([...tooltip].sort((a,b)=>a.key<b.key?-1:1).map(s=>s.key),[...shown].sort((a,b)=>a.key<b.key?-1:1).map(s=>s.key));
  for(const item of tooltip){const legend=shown.find(s=>s.key===item.key);assert.equal(item.label,legend.label);assert.equal(item.color,legend.color);}
  assert.deepEqual(tooltip.map(s=>s.label),['medium','high','xhigh','ultra']);
  // A source without the common levels keeps its own order and names.
  const sparse=tokenSeries('effort',{max:3},[]);
  assert.deepEqual(orderedTooltipSeries('effort',sparse),sparse);
  const composition=tokenSeries('composition',{},[]);
  assert.equal(orderedTooltipSeries('composition',composition),composition);
});


test('totals and cache knowledge stay on the full response range when zoomed to an empty bucket',()=>{
  const result=fixture();
  result.response_count=4;
  result.bins.push({id:'empty',start_ms:200,end_ms:300});
  result.total_buckets.push({id:'empty',tokens:0,recorded:0,estimated:0,responses:0});
  for (const model of result.models) model.buckets.push({id:'empty',tokens:0,cached:0,uncached:0,efforts:{}});
  const full=buildChartView(result,[0,2]);
  const zoomed=buildChartView(result,[2,2]);
  assert.deepEqual(full.rangeCache,{cached:140,known:true});
  assert.deepEqual(zoomed.rangeCache,full.rangeCache);
  assert.equal(zoomed.totals.recorded_tokens,330);
  assert.equal(zoomed.response_count,4);
  assert.equal(totalBreakdown(zoomed,'composition').buckets[0].cached,0);
});
test('per-model full-range cache totals survive zoom and merge across model writings',()=>{
  const b0={id:'a',tokens:100,responses:1,efforts:{medium:100},cached:80,uncached:10,output:10,cache_unknown:0};
  const b1={id:'b',tokens:0,responses:0,efforts:{},cached:0,uncached:0,output:0,cache_unknown:0};
  const result={
    timezone:'UTC',
    bins:[{id:'a',start_ms:0,end_ms:3600000},{id:'b',start_ms:3600000,end_ms:7200000}],
    models:[
      {name:'codex/gpt-6.2-sol',tokens:100,responses:1,efforts:{medium:100},buckets:[b0,b1],response_ids:['r1']},
      {name:'gpt-6.2-sol',tokens:200,responses:2,efforts:{medium:200},buckets:[{...b0,tokens:200,responses:2,cached:150,uncached:30,output:20},b1],response_ids:['r2','r3']},
    ],
    total_buckets:[{id:'a',tokens:300,recorded:300,estimated:0,responses:3},{id:'b',tokens:0,recorded:0,estimated:0,responses:0}],
    totals:{total_tokens:300,recorded_tokens:300,estimated_tokens:0},
  };
  const zoomed=buildChartView(result,[1,1]);
  assert.equal(zoomed.models[0].cached,80);
  assert.equal(zoomed.models[0].uncached,10);
  assert.equal(zoomed.models[0].buckets[0].cached,0);
  const merged=groupModels(zoomed.models,true);
  assert.equal(merged.length,1);
  assert.equal(merged[0].cached,230);
  assert.equal(merged[0].uncached,40);
  assert.equal(merged[0].output,30);
});
