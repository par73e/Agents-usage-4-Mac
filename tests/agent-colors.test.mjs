import test from 'node:test';
import assert from 'node:assert/strict';
import {agentGradient} from '../web/src/content/dashboard/agent-colors.js';

const BLEND='min(0.6%, 6px)';
const codex=['var(--agent-codex-start)','var(--agent-codex-end)'],claude='var(--agent-claude)',google=['var(--agent-antigravity-start)','var(--agent-antigravity-mid1)','var(--agent-antigravity-mid2)','var(--agent-antigravity-end)'];
// The colour stops of a fill, as written. A stop ends at a comma that is outside every bracket.
const stops=fill=>{const body=fill.replace(/^linear-gradient\(90deg, |\)$/g,'');const out=[];let depth=0,start=0;
  for(let i=0;i<=body.length;i++){const c=body[i];if(c==='(')depth++;else if(c===')')depth--;else if((c===','&&depth===0)||c===undefined){out.push(body.slice(start,i).trim());start=i+1;}}
  return out;};

test('a bar of one agent is that agent\'s own gradient from end to end',()=>{
  assert.equal(agentGradient([{agent:'codex',share:3}]),`linear-gradient(90deg, ${codex[0]} 0%, ${codex[1]} 100%)`);
  assert.equal(agentGradient([{agent:'claude',share:3}]),`linear-gradient(90deg, ${claude} 0%, ${claude} 100%)`);
  assert.deepEqual(stops(agentGradient([{agent:'antigravity',share:3}])),[`${google[0]} 0%`,`${google[1]} 33.3333%`,`${google[2]} 66.6667%`,`${google[3]} 100%`]);
});

test('each agent covers its share, and hands over to the next in a short blend',()=>{
  assert.deepEqual(stops(agentGradient([{agent:'codex',share:1},{agent:'claude',share:2},{agent:'antigravity',share:1}])),[
    `${codex[0]} 0%`,`${codex[1]} calc(25% - ${BLEND})`,
    `color-mix(in oklch, ${codex[1]} 50%, ${claude}) 25%`,
    `${claude} calc(25% + ${BLEND})`,`${claude} calc(75% - ${BLEND})`,
    `color-mix(in oklch, ${claude} 50%, ${google[0]}) 75%`,
    `${google[0]} calc(75% + ${BLEND})`,`${google[1]} 83.3333%`,`${google[2]} 91.6667%`,`${google[3]} 100%`]);
  // The rainbow keeps its shape inside its own share.
  assert.deepEqual(stops(agentGradient([{agent:'antigravity',share:1},{agent:'claude',share:1}])),[
    `${google[0]} 0%`,`${google[1]} 16.6667%`,`${google[2]} 33.3333%`,`${google[3]} calc(50% - ${BLEND})`,
    `color-mix(in oklch, ${google[3]} 50%, ${claude}) 50%`,`${claude} calc(50% + ${BLEND})`,`${claude} 100%`]);
});

test('shares are shares of their sum, whatever unit they are in',()=>{
  const half=agentGradient([{agent:'codex',share:500000},{agent:'claude',share:1500000}]);
  assert.ok(half.includes(`${codex[1]} calc(25% - ${BLEND})`));
  assert.ok(agentGradient([{agent:'codex',share:0.5},{agent:'claude',share:0.5}]).includes(') 50%'));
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
