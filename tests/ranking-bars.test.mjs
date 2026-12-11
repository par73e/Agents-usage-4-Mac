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

test('both rankings open with three rows, and the rest wait behind one button',()=>{
  for (const name of ['ModelRanking.jsx', 'SessionRanking.jsx']) {
    const jsx = source(name);
    assert.match(jsx, /const SHOWN = 3;/);
    assert.match(jsx, /const shown = all \? rows : foldedRows\(rows, SHOWN/);
    assert.match(jsx, /className="usage-rank-more"[^\n]*aria-expanded=\{all\}/);
    assert.match(jsx, /\{all \? "收起" : `展开其余 \$\{rows\.length - shown\.length\} 条`\}/);
  }
  // A session the charts are narrowed to stays on the list whatever its rank, and its number is its rank.
  assert.match(source('SessionRanking.jsx'), /foldedRows\(rows, SHOWN, row => row\.id === onlyId\)/);
  assert.match(source('SessionRanking.jsx'), /new Map\(rows\.map\(\(row, index\) => \[row\.id, index \+ 1\]\)\)/);
  assert.match(source('SessionRanking.jsx'), /className="usage-rank-order">\{rankOf\.get\(row\.id\)\}/);
  assert.doesNotMatch(source('SessionRanking.jsx'), /usage-rank-order">\{index \+ 1\}/);
});
