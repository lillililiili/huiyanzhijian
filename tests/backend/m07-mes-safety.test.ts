import test from 'node:test';
import assert from 'node:assert/strict';
import { MesClient, type MesInspectionPayload } from '../../apps/platform/modules/m07-mes/client';
import { computeDeliveryStatus } from '../../apps/platform/modules/m07-mes/service';

import { inspectionPayload } from '../../apps/platform/modules/m07-mes/report-payload';
import type { TaskFinalReport } from '../../apps/platform/modules/m06-quality/completion-api';

const client = new MesClient({ endpointUrl: 'http://127.0.0.1', apiToken: 'test', secretKey: 'test' });
const packet: MesInspectionPayload = {
  delivery_id: 'c75d61fd-3ac6-41ce-afb7-a8d9b1cc5b39', send_time: '2026-12-16T00:00:00Z',
  factory_code: 'test', work_order_code: 'wo', spool_code: 'sp', specification_code: 'spec',
  inspection_scope: {total_length_m: 500, effective_coverage_m: 0}, overall_verdict: 'FAIL',
  metric_results: [{metric_code: 'WIRE_GAP', unit: 'mm', sample_count: 2, failed_count: 1,
    min_value: 2.8, max_value: 3.8, mean_value: 3.3, verdict: 'FAIL'}],
};
const send = (body: unknown, status = 200) => client.deliverReport(packet, packet.delivery_id,
  async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), {status}));

test('MES only accepts an explicit receiver ACK and positive status, including the platform wrapper', async () => {
  const data = {status: 'ACCEPTED', ack_code: 'receiver-id'};
  for (const body of [{...data,status:'RECEIVED'}, {code:0,data}, {code:'OK',data:{code:0,data}}]) {
    const result = await send(body);
    assert.equal(result.success, true);
    assert.equal(result.ackCode, 'receiver-id');
  }
});

test('MES missing or malformed ACK stays retryable, never synthesizes a receipt', async () => {
  for (const body of ['', '<not JSON>', {}, {code: 0}, {status:'ACCEPTED'}, {ack_code:'ack'},
    {data: {ack_code:'   ',status:'RECEIVED'}}, {status:'PENDING',ack_code:'ack'},
    {status:'ACCEPTED',ack_code:5}, {status:'ACCEPTED',ack_code:'ack', delivery_id:'other'}]) {
    const r = await send(body);
    assert.equal(r.success, false, JSON.stringify(body));
    assert.equal(r.ackCode, undefined);
    assert.equal(r.httpStatus, 200);
    assert.equal(r.errorCode, 'MES_ACK_UNCONFIRMED');
  }
});

test('MES explicit rejection wins even with ACK-shaped fields, retains actual HTTP status', async () => {
  for (const [status, body] of [
    [200, {code:0, data:{status:'REJECTED',ack_code:'no'}}],
    [200, {code:'OK', data:{code:4002,error_code:'INVALID_SPOOL_CODE'}}],
    [200, {code:4002,error_code:'INVALID_SPOOL_CODE'}], [400, {message:'bad order'}],
  ] as const) {
    const result = await send(body, status);
    assert.equal(result.success, false);
    assert.equal(result.ackCode, undefined);
    assert.equal(result.httpStatus, status);
    assert.equal(result.rejected, true);
  }
  assert.equal((await send({code:503},503)).rejected, false);
});

test('MES retry classification cannot depend on arbitrary message substrings', () => {
  assert.equal(computeDeliveryStatus({state:'FAILED',last_error:'MES_REJECTED:ORDER',attempt_count:1,max_attempts:5,next_attempt_at:null}), 'REJECTED');
  assert.equal(computeDeliveryStatus({state:'FAILED',last_error:'NETWORK_ERROR: timeout 4000ms',attempt_count:1,max_attempts:5,next_attempt_at:new Date()}), 'RETRYING');
  assert.equal(computeDeliveryStatus({state:'FAILED',last_error:'MES_ACK_UNCONFIRMED',attempt_count:5,max_attempts:5,next_attempt_at:null}), 'FAILED');
});

const actor = {kind:'USER' as const, factory:'test',id:'u',permissions:['task:write'],devices:[],environment:'SIMULATED'};
const task = {
  work_order_code:'wo', spool_code:'sp', metric_code:'WIRE_GAP',
  rule_snapshot:{comparison:{operator:'LE',upper:'3.5'}},
  context_snapshot:{specification:{code:'spec'}}, planned_length_m:'500',
  started_at:new Date(0), ended_at:new Date(1),
};
const report: TaskFinalReport = {
  final_result:'PASS',
  coverage_snapshot:{total_records:2,valid_records:2,quarantined_records:0,positioned_records:2,total_covered_meters:'0.000'},
  statistics:{WIRE_GAP:{
    metric_code:'WIRE_GAP',metric_name:'铜丝屏蔽间隙',unit:'mm',rule_expression:'',total_samples:2,
    passed_samples:2,failed_samples:0,valid_samples:2,min_value:'2.800',max_value:'3.500',
    avg_value:'3.150',std_dev:'0.350',defective_meters:0,compliance_rate:100,verdict:'PASS',
  }},
};

test('MES frozen rule, equality and measured zero are independent of the planned length', () => {
  const result=inspectionPayload(actor,task,report);
  assert.equal(result.overall_verdict,'PASS');
  assert.equal(result.metric_results[0].rule_expression,'<= 3.5mm');
  assert.equal(result.metric_results[0].max_value,3.5);
  assert.equal(result.inspection_scope.effective_coverage_m,0);
  assert.equal(result.inspection_scope.total_length_m,500);
  const range=inspectionPayload(actor,{...task,rule_snapshot:{comparison:{operator:'BETWEEN',lower:'2.8',upper:'3.5'}}},report);
  assert.equal(range.metric_results[0].rule_expression,'>= 2.8mm AND <= 3.5mm');
});

test('MES v1 blocks unconfirmed report, missing positions, partial and unknown verdicts', () => {
  assert.throws(()=>inspectionPayload(actor,task),{code:'MES_REPORT_REQUIRED'});
  assert.throws(()=>inspectionPayload(actor,{...task,planned_length_m:null},report),{code:'MES_LENGTH_UNKNOWN'});
  assert.throws(()=>inspectionPayload(actor,{...task,rule_snapshot:{}},report),{code:'MES_RULE_UNKNOWN'});
  for(const positioned_records of [undefined,0,1]) {
    const coverage_snapshot={...report.coverage_snapshot,positioned_records};
    assert.throws(()=>inspectionPayload(actor,task,{...report,coverage_snapshot}),{code:'MES_COVERAGE_UNKNOWN'});
  }
  for(const final_result of ['NOT_EVALUATED','CONDITIONAL'] as const)
    assert.throws(()=>inspectionPayload(actor,task,{...report,final_result}),{code:'MES_VERDICT_UNRESOLVED'});
  for(const passed_samples of [0,1]) {
    const statistics={WIRE_GAP:{...report.statistics.WIRE_GAP,passed_samples}};
    assert.throws(()=>inspectionPayload(actor,task,{...report,statistics}),{code:'MES_VERDICT_UNRESOLVED'});
  }
  const missing={WIRE_GAP:{...report.statistics.WIRE_GAP,avg_value:null,min_value:null,max_value:null}};
  assert.throws(()=>inspectionPayload(actor,task,{...report,statistics:missing}),{code:'MES_STATISTICS_INCOMPLETE'});
  assert.throws(()=>inspectionPayload(actor,task,{...report,statistics:{}}),{code:'MES_VERDICT_UNRESOLVED'});
});
