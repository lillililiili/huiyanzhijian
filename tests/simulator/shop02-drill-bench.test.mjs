import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createRequire} from 'node:module';

const require = createRequire(resolve('apps/web/package.json'));
const {JSDOM} = require('jsdom');
const {DatabaseSync} = require('node:sqlite');
const {initVendorStore, readVendorPicture} = require('../../tools/simulator/dist/vendor-http.js');
const {DRILL_CARDS, FULL_68_CATALOG, ShopfloorDrillRunner} = require('../../tools/simulator/dist/shopfloor-drills.js');

test('SHOP02: vendor_pic_delay simulates transient HTTP 404 for N reads then serves valid PNG', () => {
  const db = new DatabaseSync(':memory:');
  initVendorStore(db);
  const recId = '910001-0';
  const wire = {
    id: recId,
    lineId: 'SIM-DRILL-PIC-01',
    dataType: 'GAP',
    processWidth: 3.0,
    buildWidth: 3.65,
    buildPicPath: `/sys/copperStrip/pic/${recId}.png`,
    dataCreateTime: String(Date.now()),
  };
  db.prepare(
    'INSERT INTO vendor_http_sample(record_id,device_id,line_id,metric,sample_ms,wire_json,context_json) VALUES(?,?,?,?,?,?,?)'
  ).run(recId, 'HY-JX-01', wire.lineId, 'WIRE_GAP', Date.now(), JSON.stringify(wire), '{}');
  db.prepare(
    'INSERT INTO vendor_pic_delay(record_id,remaining_404,updated_at) VALUES(?,2,?)'
  ).run(recId, new Date().toISOString());

  assert.equal(readVendorPicture(db, recId), null, '1st read returns null -> 404');
  assert.equal(readVendorPicture(db, recId), null, '2nd read returns null -> 404');
  const png = readVendorPicture(db, recId);
  assert.ok(Buffer.isBuffer(png) && png.length > 100, '3rd read returns valid PNG buffer');
  assert.equal(png.subarray(0, 4).toString('hex'), '89504e47');

  const runner = new ShopfloorDrillRunner({
    db,
    apiUrl: 'http://127.0.0.1:4192',
    platformUrl: 'http://127.0.0.1:4181',
    deviceToken: 'tok-test',
    hasActiveStream: () => false,
    activeStreamLineId: () => '',
    prepareForDrill: async () => ({wasCollectorPaused: false}),
    restoreAfterDrill: () => {},
    pollDeviceNow: async () => ({}),
    getOdmCollector: () => null,
    syncHandled: () => {},
    bumpCount: () => {},
    nextWorkbenchSeq: () => 1,
  });
  const selfCheck = runner.vendorProtocolSelfCheck();
  assert.deepEqual(selfCheck, {passed: 10, total: 10, ok: true});
});

test('SHOP02: 4196 drill bench renders 8 plain-Chinese story cards, 68-item catalog modal, manual toggle, and Step 2 & 3 live playback', async () => {
  assert.equal(DRILL_CARDS.length, 8);
  const total68 = FULL_68_CATALOG.filter(g => !g.stage.startsWith('★')).reduce((n, g) => n + g.count, 0);
  assert.equal(total68, 68);

  const html = readFileSync(resolve('tools/simulator/web/index.html'), 'utf8');
  const drillsJs = readFileSync(resolve('tools/simulator/web/drills.js'), 'utf8');
  const dom = new JSDOM(html, {url: 'http://127.0.0.1:4196/', runScripts: 'outside-only'});
  const {window} = dom;
  window.$ = id => window.document.getElementById(id);
  window.escape = v => String(v ?? '—').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
  window.csrf = 'csrf-shop02';
  window.activeTab = 'drills';
  window.chooseTab = tab => {
    window.activeTab = tab;
    for (const name of ['drills', 'workbench']) {
      const el = window.$(name + '-module');
      if (el) el.hidden = name !== tab;
    }
  };
  window.signedIn = () => {};
  window.error = msg => { window.__err = msg; };
  if (!window.HTMLDialogElement.prototype.showModal) {
    window.HTMLDialogElement.prototype.showModal = function () { this.open = true; this.setAttribute('open', ''); };
  }
  if (!window.HTMLDialogElement.prototype.close) {
    window.HTMLDialogElement.prototype.close = function () { this.open = false; this.removeAttribute('open'); };
  }
  window.api = async path => {
    if (path === '/drills/catalog') return {cards: DRILL_CARDS, full_68: FULL_68_CATALOG};
    if (path === '/drills/vendor-check') return {passed: 10, total: 10, ok: true};
    return {};
  };
  window.fetch = async (url) => {
    if (url === '/api/drills/run') {
      return {
        ok: true,
        json: async () => ({
          run_id: 'drill-test-1',
          scenario_id: 'rush_insert',
          scenario_title: '生产中途插了个急单',
          total_frames: 5,
          total_emitted_records: 5,
          overall_status: 'PASS',
          pass_count: 5,
          total_checks: 5,
          acts: [
            {actNo: 1, timeLabel: '14:00:00', title: '正在生产甲线盘', tag: '1处超限', tone: 'red', lines: ['12m超限']},
            {actNo: 2, timeLabel: '14:02:00', title: '中途插做急单乙线盘', tag: '换单', tone: 'blue', lines: ['5m合格']},
          ],
          checks: [
            {index: 1, status: 'PASS', title: '一条数据都没丢', detail: '共拍 5 次，入库 5 条'},
          ],
          links: {primary_url: 'http://127.0.0.1:4181/#tasks', primary_label: '打开主系统查看'},
          raw_debug: {line_ids: ['SIM-DRILL-JIA'], vendor_samples: [], platform_inspect: {}},
        }),
      };
    }
    throw new Error('Unexpected fetch ' + url);
  };

  window.eval(drillsJs);
  await new Promise(r => setTimeout(r, 30));

  const cards = window.document.querySelectorAll('[data-drill-card]');
  assert.equal(cards.length, 8);
  assert.ok(window.document.body.textContent.includes('生产中途插了个急单'));
  assert.ok(window.document.body.textContent.includes('厂家真机接口内建快速自检 10/10 项通过'));

  // Open 68-scenario catalog modal
  window.$('drill-open-68').click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(window.$('drill-68-dialog').open, true);
  assert.ok(window.$('drill-68-body').textContent.includes('★ 连环叠加意外'));
  window.$('drill-68-dialog').close();

  // Trigger a drill -> transitions to Step 2 & Step 3 split view
  window.document.querySelector('[data-run-drill="rush_insert"]').click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(window.$('drill-stage-result').hidden, false);
  assert.ok(window.$('drill-verdict-title').textContent.includes('全部处理正确'));
  assert.ok(window.$('drill-checks-list').textContent.includes('一条数据都没丢'));

  // Toggle to manual developer workbench
  window.$('drill-step-btn-1').click();
  window.$('toggle-manual-workbench').click();
  assert.equal(window.activeTab, 'workbench');
  assert.equal(window.$('workbench-module').hidden, false);
  dom.window.close();
});
