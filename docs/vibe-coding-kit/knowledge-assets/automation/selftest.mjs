import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {knowledge,evidence,tutor} from './lib/bots.mjs';
import {reconcile} from './lib/ci.mjs';
const local=name=>fileURLToPath(new URL(name,import.meta.url));
const read=name=>JSON.parse(readFileSync(local('./fixtures/'+name+'.json'),'utf8'));
for(let i=1;i<=9;i++) {
  const id='B'+String(i).padStart(2,'0');
  for(const [name,code] of [['pass',0],['fail',1]]){
    test(id+' '+name+' 真实 CLI 退出码与 JSON',()=>{
      const r=spawnSync(process.execPath,[local('./run.mjs'),id,local('./fixtures/'+id+'-'+name+'.json')],{encoding:'utf8'});
      assert.equal(r.status,code,r.stderr);assert.equal(JSON.parse(r.stdout).ok,code===0);
    });
  }
}
test('B02 多阶段事件适配',()=>{
  const r=spawnSync(process.execPath,[local('./adapt-chain.mjs'),local('./fixtures/chain.ndjson')],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).records,1);
});
test('B01 隔离样本故意破坏断言，阻止后续构建',()=>{
  const args=[local('./run.mjs'),'B01',local('./fixtures/negative-workspace/changes.json'),'--execute','--workspace',local('./fixtures/negative-workspace/')];
  const run=spawnSync(process.execPath,args,{encoding:'utf8'});assert.equal(run.status,1,run.stderr);
  const result=JSON.parse(run.stdout);
  assert.equal(result.ok,false);assert.equal(result.checks.length,1);assert.equal(result.checks[0].task,'test');
  assert.notEqual(result.checks[0].code,0);
  assert.ok(result.checks[0].failedCases.some(s=>s.includes('known failing precision assertion')));
  const injection=spawnSync(process.execPath,[...args,'--command','not-allowed'],{encoding:'utf8'});
  assert.equal(injection.status,2);assert.match(injection.stderr,/无效参数/);
});
test('B02 缺输入与单位不匹配',()=>{
  const x=read('B02-pass');delete x.binding;assert.equal(reconcile(x).ok,false);
  const y=read('B02-pass');y.archive[0].unit='%';assert.equal(reconcile(y).ok,false);
});
test('B07 草稿剔除额外私密字段，缺真实现场证据不填通过',()=>{
  const out=evidence(read('B07-pass'));
  assert.equal(JSON.stringify(out).includes('FAKE-PRIVATE-MARKER'),false);
  assert.equal(out.report.find(r=>r.scope==='真机').decision,'待验');assert.equal(out.draft,true);
});
test('B08 重复记录只计一次，已有技能优先',()=>{
  const r=knowledge(read('B08-pass'));assert.equal(r.candidates.length,1);
  assert.deepEqual(r.candidates[0].cases,['DF-01','DF-02']);assert.equal(r.candidates[0].existing,'SK-01');
});
test('B09 旧版本、他型号、相互冲突的来源分别交人',()=>{
  for(const key of ['revision','model']){
    const x=read('B09-pass');x.library[0][key]=key==='revision'?'v0.9.0':'MOD-02';assert.equal(tutor(x).ok,false);
  }
  const x=read('B09-pass');x.library.push({...x.library[0]});assert.equal(tutor(x).ok,false);
});
test('格式错误单独返回 2',()=>{
  const r=spawnSync(process.execPath,[local('./run.mjs'),'B07',local('./fixtures/filter.html')],{encoding:'utf8'});
  assert.equal(r.status,2);assert.match(r.stderr,/JSON/);
});
