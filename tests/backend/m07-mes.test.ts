import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';

const require = createRequire(resolve('package.json')), { Pool } = require('pg');
const root = resolve('../..');
const local = Object.fromEntries(
  readFileSync(resolve(root, 'runtime/b1/local.env'), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map(s => {
      const i = s.indexOf('=');
      return [s.slice(0, i), s.slice(i + 1)];
    })
);
const access = JSON.parse(readFileSync(resolve(root, 'runtime/b1/access.json'), 'utf8'));

const name = 'hy_m07_test_' + Date.now();
const port = Number(process.env.M07_TEST_PORT || 4220);
assert.ok(Number.isInteger(port) && port > 1024 && port < 65535);
function testDatabase(connection: string) {
  const url = new URL(connection);
  assert.ok(['127.0.0.1','localhost','[::1]'].includes(url.hostname), 'M07 tests require a local PostgreSQL fixture');
  url.pathname = '/' + name;
  return url.toString();
}
const env = {
  MES_MOCK_RECEIVER: 'on',
  ...process.env,
  ...local,
  DATABASE_URL: testDatabase(local.DATABASE_URL),
  MIGRATION_DATABASE_URL: testDatabase(local.MIGRATION_DATABASE_URL),
  PORT: String(port),
};

const evidence = resolve(root, '临时文件夹/M07_MES出站队列与ACK闭环', name);
mkdirSync(evidence, { recursive: true });

let api: ChildProcess, logs = '';
const url = 'http://127.0.0.1:' + port + '/api/v1';
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

async function req(path: string, b?: any, h: any = {}, key = randomUUID()) {
  const r = await fetch(url + path, {
    method: b === undefined ? 'GET' : 'POST',
    headers: { ...h, 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: b === undefined ? undefined : JSON.stringify(b),
  });
  return { status: r.status, body: await r.json(), cookies: r.headers.getSetCookie() };
}

async function login(user: string) {
  const r = await req('/auth/login', { username: user, password: access.users[user] });
  assert.equal(r.status, 200);
  return {
    Cookie: r.cookies.map(s => s.split(';')[0]).join('; '),
    'X-CSRF-Token': r.body.data.csrf_token,
  };
}

const ok = (r: any) => {
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.data;
};

test('M07 Customer MES Outbound Queue, HMAC-SHA256 Delivery, Business ACK & Retry Lifecycle', { timeout: 90000 }, async t => {
  const bootstrap = new Pool({ connectionString: local.MIGRATION_DATABASE_URL });
  await bootstrap.query('CREATE DATABASE ' + name);
  await bootstrap.end();

  // 运行迁移与引导种子
  for (const script of ['migrate', 'migrate', 'bootstrap']) {
    execFileSync(process.execPath, ['--import', 'tsx', 'db/' + script + '.ts'], { env, stdio: 'pipe' });
  }

  const owner = new Pool({ connectionString: env.MIGRATION_DATABASE_URL });

  try {
    // 重新构建 platform 生产代码
    execFileSync(process.execPath, [require.resolve('typescript/bin/tsc')], { stdio: 'pipe' });

    api = spawn(process.execPath, ['dist/composition/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    api.stdout!.on('data', s => logs += s);
    api.stderr!.on('data', s => logs += s);

    let ready = false;
    for (let n = 0; n < 80; n++) {
      try {
        if ((await fetch(url + '/health/ready')).ok) {
          ready = true;
          break;
        }
      } catch {}
      await pause(100);
    }
    assert.ok(ready, 'API must become ready');

    const admin = await login('admin');
    const viewer = await login('viewer');

    await t.test('initial mes outbox queue is empty and permissions guard works', async () => {
      const list = ok(await req('/mes/outbox', undefined, admin));
      assert.equal(list.items.length, 0);

      // 未登录拒绝
      assert.equal((await req('/mes/outbox')).status, 401);
      // viewer 用户不能将任务推入出站队列
      assert.equal((await req('/mes/enqueue-task', { task_id: 't1' }, viewer)).status, 403);
    });

    let createdTaskId = '', automaticId = '';
    await t.test('prepare task, spool and measurements for MES outbound', async () => {
      // 1. 创建工单
      const wo = ok(await req('/work-orders', { external_code: 'WO-MES-20261028-01', specification_id: 'SP035-400' }, admin));

      // 2. 创建线缆盘
      const spool = ok(await req('/spools', {
        spool_code: 'SP-MES-20261028-A',
        work_order_id: wo.id,
      }, admin));

      // 3. 创建任务
      const task = ok(await req('/tasks', {
        work_order_id: wo.id,
        spool_id: spool.id,
        device_id: 'HY-DG-01',
        specification_id: 'SP035-400',
        process_id: 'process-dg',
        metric_code: 'SHIELD_OVERLAP_RATE',
        recipe_version_id: 'DG-V1.0',
        planned_length_m: '1000',
      }, admin));
      createdTaskId = task.id;

      // Bind one simulated task and ingest through M04 so projections and the final report agree.
      await owner.query("UPDATE m07.mes_endpoint SET base_url=$1 WHERE id='mes-mock-default'", [url+'/mes/mock-receiver']);
      ok(await req('/tasks/'+task.id+':start', {}, {...admin, 'If-Match': String(task.version)}));
      const unready = await req('/mes/enqueue-task', {task_id: task.id}, admin);
      assert.equal(unready.status,422);
      assert.equal(unready.body.code,'MES_TASK_NOT_ENDED');
      const device = {Authorization:'Bearer ' + access.device_token};
      const assignment = ok(await req('/devices/HY-DG-01/assignment',undefined,device)).assignment;
      const session = ok(await req('/device-sessions',{
        schema_version:'1.0', device_id:'HY-DG-01', data_environment:'SIMULATED',
        client_session_id:randomUUID(), producer_version:'test',
      },device));
      const capture = randomUUID();
      ok(await req('/devices/HY-DG-01/assignment-acks',{
        schema_version:'1.0', ack_id:randomUUID(), connection_id:session.connection_id,
        binding_id:assignment.binding_id, binding_version:assignment.binding_version,
        snapshot_hash:assignment.snapshot_hash, result:'APPLIED', effective_at:new Date().toISOString(),
        capture_session_id:capture, first_capture_sequence:'1', reason_code:null,
      },device));
      const records = ['14.5','15','16'].map((value,i)=>({
        record_id:'mes-'+i, device_id:'HY-DG-01', capture_session_id:capture, capture_sequence:String(i+1),
        source_record_id:'mes-'+i, source_session_id:null, source_sequence:null, sample_kind:'NEW_SAMPLE',
        task_id:task.id, binding_id:assignment.binding_id, binding_version:assignment.binding_version,
        sample_time:new Date().toISOString(), time_source:'SIMULATOR', position_m:String(10+i*10),
        position_quality:'KNOWN', position_segment_id:'segment-1', source_type:'DEVICE', data_environment:'SIMULATED',
        data_status:'VALID', recipe_version_id:assignment.recipe_version_id, evidence_refs:[],
        raw:{schema_version:'overlap-sim.v1',data:{test:true}},
        values:[{metric_code:'SHIELD_OVERLAP_RATE',value,unit:'%',data_status:'VALID',
          source_quality_result:'NOT_EVALUATED',method_id:'test-dg',reason_code:null,
          window:{kind:'INSTANT',definition_id:null,start:null,end:null,position_from_m:null,position_to_m:null}}],
      }));
      const batch = ok(await req('/measurements:ingest',{
        schema_version:'1.0', batch_id:randomUUID(), sent_at:new Date().toISOString(), records,
      },device));
      assert.deepEqual(batch.items.map((x:any)=>x.receipt_status),['STORED','STORED','STORED']);
      const current = ok(await req('/tasks/'+task.id,undefined,admin));
      const end = ok(await req('/tasks/'+task.id+':end',{reason:'测试完工'},{...admin,'If-Match':String(current.version)}));
      assert.equal(end.auto_report.final_result,'PASS');
      assert.equal(end.auto_mes.status,'ACKNOWLEDGED');
      automaticId = end.auto_mes.delivery_id;
    });

    let deliveryId = '';
    await t.test('enqueue task quality result to MES outbox, compute HMAC signature and handshake ACK', async () => {
      // Replaying completion reuses the original delivery and frozen ACK.
      const res = ok(await req('/mes/enqueue-task', { task_id: createdTaskId }, admin));
      assert.equal(res.delivery_id,automaticId);
      assert.ok(res.delivery_id, '必须生成 delivery_id');
      assert.equal(res.state, 'SENT');
      assert.equal(res.status, 'ACKNOWLEDGED');
      assert.ok(res.ack_code.startsWith('MES-ACK-'), '必须成功获取客户 MES 返回的业务 ACK');
      assert.equal(res.verdict, 'PASS');
      deliveryId = res.delivery_id;

      // 通过管理员控制接口 GET /api/v1/mes/outbox 检查队列与状态
      const outbox = ok(await req('/mes/outbox', undefined, admin));
      assert.ok(outbox.items.length >= 1);
      const item = outbox.items.find((d: any) => d.id === deliveryId);
      assert.ok(item);
      assert.equal(item.status, 'ACKNOWLEDGED');
      assert.equal(item.business_ack, res.ack_code);
      assert.equal(item.attempt_count, 1);
      assert.equal(item.payload.metric_results.length,1);
      assert.equal(item.payload.metric_results[0].metric_code,'SHIELD_OVERLAP_RATE');
      assert.equal(item.payload.metric_results[0].sample_count,3);
      assert.equal(item.payload.metric_results[0].mean_value,15.167);
      assert.equal(item.payload.inspection_scope.effective_coverage_m,20);
      assert.equal(item.payload.delivery_id,deliveryId);
      assert.equal(item.payload.overall_verdict,'PASS');
      const replay = await Promise.all(Array.from({length:12},()=>req('/mes/enqueue-task',{task_id:createdTaskId},admin)));
      for (const r of replay) assert.equal(ok(r).delivery_id,deliveryId);

      // 验证兼容视图 m07.measurement_outbox
      const viewRes = await owner.query('SELECT * FROM m07.measurement_outbox WHERE id = $1', [deliveryId]);
      assert.equal(viewRes.rowCount, 1, 'm07.measurement_outbox 视图必须能被正常查询');
    });

    await t.test('manual retry endpoint: POST /api/v1/mes/outbox/:id/retry and exponential backoff on errors', async () => {
      // 1. 手动触发已有记录重试
      const retryRes = ok(await req(`/mes/outbox/${deliveryId}/retry`, {}, admin));
      assert.equal(retryRes.status, 'ACKNOWLEDGED');
      assert.ok(retryRes.ack_code);
      const done = ok(await req('/mes/deliveries?task_id='+createdTaskId,undefined,admin));
      assert.equal(done.items.length,1);
      assert.equal(done.items[0].attempt_count,1);
      assert.equal(done.items[0].business_ack,retryRes.ack_code);

      // 2. 模拟网络异常或故障端点
      const fakeDeliveryId = randomUUID();
      await owner.query(`
        INSERT INTO m07.mes_delivery(
          id, factory_id, endpoint_id, task_id, business_key, message_type,
          state, attempt_count, max_attempts, payload, payload_hash, next_attempt_at
        ) VALUES(
          $1, 'factory-local', 'mes-mock-default', $2, 'TASK-QC:fake-01', 'INSPECTION_REPORT',
          'FAILED', 1, 5, jsonb_build_object('spool_code','SP-ERR','delivery_id',$1::uuid), 'hash-fake', now()
        )
      `, [fakeDeliveryId, createdTaskId]);

      // Only contact our own fault receiver; an unused-looking port might belong to another process.
      const drop = createServer(req => req.socket.destroy());
      drop.listen(port+1,'127.0.0.1');
      await once(drop,'listening');
      try {
        await owner.query("UPDATE m07.mes_endpoint SET base_url=$1 WHERE id='mes-mock-default'", ['http://127.0.0.1:' + (port+1) + '/unreachable']);

        const failRetry = ok(await req(`/mes/outbox/${fakeDeliveryId}/retry`, {}, admin));
        assert.equal(failRetry.state, 'FAILED');
        assert.equal(failRetry.status, 'RETRYING', '失败但未超最大重试次数应标记为 RETRYING');

        // 检查指数退避 next_attempt_at 确实被写入
        const failRow = await owner.query('SELECT attempt_count, next_attempt_at FROM m07.mes_delivery WHERE id = $1', [fakeDeliveryId]);
        assert.equal(failRow.rows[0].attempt_count, 2);
        assert.ok(failRow.rows[0].next_attempt_at, '指数退避重试时间必须被设置');
      } finally {
        drop.close();
      }

      // 3. 模拟业务拒绝（如 400 Bad Request）
      // 将端点恢复为 mock receiver，但修改 payload 使得缺失 spool_code
      await owner.query("UPDATE m07.mes_endpoint SET base_url=$1 WHERE id='mes-mock-default'", [url + '/mes/mock-receiver']);
      await owner.query("UPDATE m07.mes_delivery SET payload = payload - 'spool_code' WHERE id = $1", [fakeDeliveryId]);

      const rejectRetry = ok(await req(`/mes/outbox/${fakeDeliveryId}/retry`, {}, admin));
      assert.equal(rejectRetry.state, 'FAILED');
      assert.equal(rejectRetry.status, 'REJECTED', '业务校验拒绝应标记为 REJECTED');
    });

    await t.test('outbox worker batch polling process', async () => {
      // 触发 Worker 批量处理接口
      const procRes = ok(await req('/mes/outbox/process', { batch_size: 5 }, admin));
      assert.equal(procRes.processed,0,'已拒收和已确认任务不得自动补发');
      assert.ok(typeof procRes.success === 'number');
      assert.ok(typeof procRes.failed === 'number');
    });
  } finally {
    if (api && !api.killed) {
      api.kill();
    }
    await owner.end();
  }
});
