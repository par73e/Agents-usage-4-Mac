import test from 'node:test';
import assert from 'node:assert/strict';
import {agentGradient} from '../web/src/content/dashboard/agent-colors.js';

const codex=['var(--agent-codex-start)','var(--agent-codex-end)'],claude='var(--agent-claude)',google=['var(--agent-antigravity-start)','var(--agent-antigravity-mid1)','var(--agent-antigravity-mid2)','var(--agent-antigravity-end)'];
// The colour stops of a fill, as written. A stop ends at a comma that is outside every bracket.
const stops=fill=>{const body=fill.replace(/^linear-gradient\(90deg, |\)$/g,'');const out=[];let depth=0,start=0;
  for(let i=0;i<=body.length;i++){const c=body[i];if(c==='(')depth++;else if(c===')')depth--;else if((c===','&&depth===0)||c===undefined){out.push(body.slice(start,i).trim());start=i+1;}}
  return out;};
// Where a stop sits along the bar: the last thing written in it.
const places=fill=>stops(fill).map(stop=>stop.slice(stop.lastIndexOf(' ')+1));

test('a bar of one agent is that agent\'s own gradient from end to end',()=>{
  assert.equal(agentGradient([{agent:'codex',share:3}]),`linear-gradient(90deg, ${codex[0]} 0%, ${codex[1]} 100%)`);
  assert.equal(agentGradient([{agent:'claude',share:3}]),`linear-gradient(90deg, ${claude} 0%, ${claude} 100%)`);
  assert.deepEqual(stops(agentGradient([{agent:'antigravity',share:3}])),[`${google[0]} 0%`,`${google[1]} 33.3333%`,`${google[2]} 66.6667%`,`${google[3]} 100%`]);
});

test('each agent covers its share, and the line between two is straight: there is no blend',()=>{
  assert.deepEqual(stops(agentGradient([{agent:'codex',share:1},{agent:'claude',share:2},{agent:'antigravity',share:1}])),[
    `${codex[0]} 0%`,`${codex[1]} 25%`,
    `${claude} 25%`,`${claude} 75%`,
    `${google[0]} 75%`,`${google[1]} 83.3333%`,`${google[2]} 91.6667%`,`${google[3]} 100%`]);
  // The rainbow keeps its shape inside its own share.
  assert.deepEqual(stops(agentGradient([{agent:'antigravity',share:1},{agent:'claude',share:1}])),[
    `${google[0]} 0%`,`${google[1]} 16.6667%`,`${google[2]} 33.3333%`,`${google[3]} 50%`,
    `${claude} 50%`,`${claude} 100%`]);
});

test('the two sides of every line between agents sit at exactly the same place',()=>{
  const bars=[
    [{agent:'codex',share:3.7},{agent:'claude',share:0.91},{agent:'antigravity',share:12.003}],
    [{agent:'antigravity',share:5},{agent:'codex',share:7}],
    [{agent:'claude',share:2},{agent:'codex',share:5},{agent:'antigravity',share:1},{agent:'claude',share:9}],
    [{agent:'other',share:4},{agent:'antigravity',share:4}]];
  for(let round=0;round<300;round++) bars.push([{agent:'codex',share:Math.random()},{agent:'claude',share:Math.random()},{agent:'antigravity',share:Math.random()}]);
  for(const bar of bars){
    const fill=agentGradient(bar),where=places(fill);
    assert.ok(!fill.includes('color-mix')&&!fill.includes('calc('),fill);
    assert.equal(where[0],'0%');assert.equal(where.at(-1),'100%');
    // Stops never move back, and one place is written at most twice: once for each side of a line.
    where.slice(1).forEach((at,i)=>{
      assert.ok(parseFloat(at)>=parseFloat(where[i]),`${where[i]} then ${at} in ${fill}`);
      assert.ok(!(at===where[i]&&where[i]===where[i-1]),`three stops at ${at} in ${fill}`);
    });
    // Each agent's share is its part of the sum.
    const whole=bar.reduce((sum,part)=>sum+part.share,0);let run=0;
    bar.slice(0,-1).forEach(part=>{run+=part.share;assert.ok(where.includes(`${Number((run/whole*100).toFixed(4))}%`),`${fill} misses ${run/whole*100}`);});
  }
});

test('shares are shares of their sum, whatever unit they are in',()=>{
  assert.deepEqual(stops(agentGradient([{agent:'codex',share:500000},{agent:'claude',share:1500000}])),[`${codex[0]} 0%`,`${codex[1]} 25%`,`${claude} 25%`,`${claude} 100%`]);
  assert.deepEqual(stops(agentGradient([{agent:'codex',share:0.5},{agent:'claude',share:0.5}])),[`${codex[0]} 0%`,`${codex[1]} 50%`,`${claude} 50%`,`${claude} 100%`]);
});

test('an agent with nothing in a bar leaves no trace',()=>{
  assert.deepEqual(stops(agentGradient([{agent:'codex',share:0},{agent:'claude',share:3}])),[`${claude} 0%`,`${claude} 100%`]);
  assert.deepEqual(stops(agentGradient([{agent:'claude',share:3},{agent:'antigravity',share:0}])),[`${claude} 0%`,`${claude} 100%`]);
});

test('nothing to show is no fill, and an agent without a colour is grey',()=>{
  assert.equal(agentGradient([]),'none');
  assert.equal(agentGradient([{agent:'codex',share:0}]),'none');
  assert.deepEqual(stops(agentGradient([{agent:'other',share:1}])),['var(--chart-8) 0%','var(--chart-8) 100%']);
});
