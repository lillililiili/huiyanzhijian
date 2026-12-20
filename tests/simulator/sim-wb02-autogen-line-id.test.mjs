import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createRequire} from 'node:module';

const require = createRequire(resolve('apps/web/package.json'));
const {JSDOM} = require('jsdom');

function todayStampBjt() {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const get = t => parts.find(p => p.type === t)?.value || '01';
  return `${get('year')}${get('month')}${get('day')}`;
}

async function mountWorkbenchDom(dispatchFixture, onEmit = null) {
  const html = readFileSync(resolve('tools/simulator/web/index.html'), 'utf8');
  const script = readFileSync(resolve('tools/simulator/web/workbench.js'), 'utf8');
  const dom = new JSDOM(html, {
    url: 'http://127.0.0.1:4196/',
    runScripts: 'outside-only',
  });
  const {window} = dom;
  Object.defineProperty(window.document, 'hidden', {value: false, configurable: true});
  const intervals = [];
  window.setInterval = (fn, ms) => {
    const id = intervals.length + 1;
    intervals.push({id, fn, ms});
    return id;
  };
  window.clearInterval = () => {};

  if (!window.HTMLDialogElement.prototype.showModal) {
    window.HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
      this.setAttribute('open', '');
    };
  }
  if (!window.HTMLDialogElement.prototype.close) {
    window.HTMLDialogElement.prototype.close = function () {
      this.open = false;
      this.removeAttribute('open');
    };
  }

  window.$ = id => window.document.getElementById(id);
  window.escape = value =>
    String(value ?? '—').replace(/[&<>"']/g, c => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  window.labels = {
    SHIELD_OVERLAP_RATE: '金属屏蔽搭盖率',
    WIRE_GAP: '铜丝屏蔽间隙',
    OVALITY: '电缆不圆度',
  };
  window.csrf = 'test-csrf-token';
  window.activeTab = 'workbench';
  window.chooseTab = tab => {
    window.activeTab = tab;
  };
  window.signedIn = yes => {
    window.document.getElementById('login-view').hidden = yes;
    window.document.getElementById('app-view').hidden = !yes;
  };
  window.error = msg => {
    window.__lastError = msg;
  };
  window.api = async (path, body) => {
    if (path.startsWith('/workbench/dispatch-orders')) {
      return dispatchFixture;
    }
    if (path.startsWith('/workbench/state')) {
      return {
        metric: 'WIRE_GAP',
        device_id: 'HY-JX-01',
        collector_paused: false,
        stream: {active: false, emitted_in_stream: 0},
        samples: [],
        vendor_http_preview: {method: 'POST', endpoint: '/sys/copperStrip/getGapRealTimeData', body: {}},
      };
    }
    if (path === '/workbench/emit') {
      if (onEmit) onEmit(body);
      return {record_id: 'wb-gap-1', collector_paused: false};
    }
    throw new Error('Unexpected API call: ' + path);
  };

  window.eval(script);
  window.signedIn(true);
  await new Promise(r => setTimeout(r, 30));
  return {dom, window};
}

test('SIMWB02: single-column device workbench removes customer spec mapping column and decouples auto-generate button from <label>', async () => {
  const {dom, window} = await mountWorkbenchDom({
    connected: true,
    total_orders: 0,
    truncated: false,
    devices: [],
    specifications: [],
    orders: [],
    unbound_auto_tasks: [],
  });
  try {
    const doc = window.document;
    assert.equal(doc.querySelector('.wb-customer-col'), null, 'customer task-to-spec mapping column must be removed');
    assert.equal(doc.getElementById('wb-order-dialog'), null, 'customer order spec dialog must be removed');
    const genBtn = doc.getElementById('wb-gen-line-id');
    assert.ok(genBtn, '#wb-gen-line-id button exists on main device workbench');
    assert.equal(genBtn.closest('label'), null, '#wb-gen-line-id button must not be nested inside a <label> element');
    const explicitLabel = doc.querySelector('label[for="wb-line-input"]');
    assert.ok(explicitLabel, 'input#wb-line-input must have an explicit <label for="wb-line-input">');
  } finally {
    dom.window.close();
  }
});

test('SIMWB02: initial load auto-populates unused lineId, clicking auto-generate advances monotonically, and emit sends process_width_mm', async () => {
  const stamp = todayStampBjt();
  const prefix = `SIM-RW-${stamp}-`;
  const emittedBodies = [];

  const fixture = {
    connected: true,
    total_orders: 5,
    truncated: false,
    next_suggested_line_id: `${prefix}04`,
    devices: [{id: 'HY-JX-01', code: 'HY-JX-01', name: '铜丝间隙检测仪', metric_code: 'WIRE_GAP', enabled: true}],
    specifications: [],
    orders: [
      {line_id: `${prefix}99`, simulator_owned: true, matches: [], tasks: []},
      {line_id: `${prefix}03`, simulator_owned: true, matches: [], tasks: []},
      {line_id: `${prefix}02`, simulator_owned: true, matches: [], tasks: []},
      {line_id: `${prefix}01`, simulator_owned: true, matches: [], tasks: []},
      {line_id: `${prefix}06`, simulator_owned: true, matches: [], tasks: []},
    ],
    unbound_auto_tasks: [
      {line_id: `${prefix}07`, device_id: 'HY-JX-01', metric_code: 'WIRE_GAP', task_id: 't-07', task_code: '202612140007', state: 'RUNNING'},
    ],
  };

  const {dom, window} = await mountWorkbenchDom(fixture, body => emittedBodies.push(body));
  try {
    const doc = window.document;
    const genBtn = doc.getElementById('wb-gen-line-id');
    const emptyBtn = doc.getElementById('wb-fill-empty');
    const lineInput = doc.getElementById('wb-line-input');
    const pwInput = doc.getElementById('wb-inp-process-width');

    // 1. Initial load picks first unused sequence past existing & unbound auto tasks (01,02,03,06,07,99 -> 08)
    assert.equal(lineInput.value, `${prefix}08`, 'initial load auto-fills first unused lineId');
    assert.equal(pwInput.value, '3.00');

    // 2. Clicking "自动生成新单号" advances monotonically and skips reserved 99
    genBtn.click();
    assert.equal(lineInput.value, `${prefix}09`, '1st click advances from 08 to 09');
    genBtn.click();
    assert.equal(lineInput.value, `${prefix}10`, '2nd click advances to 10');

    lineInput.value = `${prefix}98`;
    genBtn.click();
    assert.equal(lineInput.value, `${prefix}100`, 'skips reserved -99 and advances from 98 to 100');

    // 3. Clicking "测空单号暖机" clears lineId, and clicking "自动生成新单号" restores clean base unused lineId
    emptyBtn.click();
    assert.equal(lineInput.value, '');
    genBtn.click();
    assert.equal(lineInput.value, `${prefix}08`, 'empty input resets to base unused lineId');

    // 4. Emitting WIRE_GAP sends line_id and process_width_mm directly
    pwInput.value = '4.00';
    doc.getElementById('wb-emit-normal').click();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(emittedBodies.length, 1);
    assert.equal(emittedBodies[0].line_id, `${prefix}08`);
    assert.equal(emittedBodies[0].process_width_mm, 4);
  } finally {
    dom.window.close();
  }
});
