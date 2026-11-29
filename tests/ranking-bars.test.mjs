import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const source = name => readFileSync(new URL(`../web/src/content/dashboard/${name}`, import.meta.url), 'utf8');
const rule = (css, selector) => (css.match(new RegExp(`${selector.replaceAll('.', '\\.')}\\s*\\{([^}]*)\\}`)) || [])[1] || '';

test('the bar of a task ranking keeps a box of its own in the styles',()=>{
  // The task ranking colours a bar with an <i> inside the fill; the model ranking colours the fill itself.
  assert.match(source('SessionRanking.jsx'), /usage-rank-fill[^>]*><i className=\{`usage-agent-\$\{provider\.key\}`\}/);
  const css = source('dashboard.css'), inside = rule(css, '.usage-rank-fill i');
  assert.match(inside, /display:\s*block/, 'the <i> is an empty inline element without this, and the bar is invisible');
  assert.match(inside, /height:\s*100%/);
  assert.match(rule(css, '.usage-rank-fill'), /overflow:\s*hidden/, 'the colour inside the fill is cut to the rounded corners of the fill');
  assert.match(source('ModelRanking.jsx'), /usage-rank-fill[^>]*background: agentGradient\(/);
});
