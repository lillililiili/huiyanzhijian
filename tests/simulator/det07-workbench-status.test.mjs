import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const { JSDOM } = createRequire(new URL('../../apps/web/package.json', import.meta.url))('jsdom');
const readWeb = file => readFileSync(new URL('../../tools/simulator/web/' + file, import.meta.url), 'utf8');

test('单栏工作台填单不虚报采集中，切换单号后历史回执链接保持原任务', async t => {
  const { window } = new JSDOM(readWeb('index.html'), { runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => window.close());
  const get = id => window.document.getElementById(id);
  const task = (device_id, task_code, state) => ({
    device_id, task_code, state, task_id: 'id-' + task_code, summary: { total: 1, failed: 0 }
  });
  const dispatch = {
    connected: true,
    devices: [{ id: 'jx', metric_code: 'WIRE_GAP', name: '间隙检测', enabled: true }],
    orders: [
      { line_id: 'first', tasks: [
        task('jx', 'new', 'RUNNING'), task('jx', 'old', 'ENDED'), task('dg', 'other', 'ENDED')
      ] },
      { line_id: 'second', tasks: [] }
    ]
  };
  Object.assign(window, {
    $: get, escape: String, csrf: 'test', activeTab: 'workbench',
    chooseTab() {}, signedIn() { get('app-view').hidden = false; },
    platformUrl: route => '#' + route,
    api: async path => path.startsWith('/workbench/dispatch-orders') ? dispatch : {
      metric: 'WIRE_GAP', device_id: 'jx', stream: { active: false },
      samples: [{ ...task('jx', 'old', 'ENDED'), line_id: 'first', value_text: '1.35', process_width_text: '3', unit: 'mm' }]
    }
  });
  window.eval(readWeb('workbench.js'));
  window.signedIn(true);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(get('wb-order-list'), null, '左栏客户任务单与规格对应表已移除');
  assert.doesNotMatch(get('wb-match-banner').textContent, /送检中|采集中/);
  assert.equal(get('wb-samples-tbody').querySelector('a').hash, '#detection?task=id-old');

  get('wb-gen-line-id').click();
  assert.notEqual(get('wb-line-input').value, 'first');
  assert.equal(get('wb-samples-tbody').querySelector('a').hash, '#detection?task=id-old', '切换新任务单号后历史回执仍指向原任务');
});
