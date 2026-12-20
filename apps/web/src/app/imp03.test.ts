import {it,expect,vi} from 'vitest';
import {getVisibleBusinessImportKinds,businessImportKinds as kinds,prepareBusinessImport as prep,resolveBusinessCommand as resolve,verifyBusinessImport as verify} from '../live/importBusiness';
import {headersFor,type Refs} from '../live/importRegistry';import {csvText,parseCsv,readImportCsv,importTemplate} from '../live/importCsv';import {markImportRow} from '../live/importValidation';
const user={id:'u',name:'u',username:'u',factory_id:'f',permissions:['task:write','catalog:write','rules:write']};
const refs=():Refs=>({catalog:{product_specification:[{id:'s',code:'S',enabled:true,version:'1'}],device:[{id:'d-id',code:'D',process_id:'p',metric_code:'WIRE_GAP',enabled:true,data_environment:'SIMULATED'}],recipes:[{id:'r',code:'R',revision:'V1.0',metric_code:'WIRE_GAP',enabled:true,approval_state:'TEST_ONLY',specification_ids:['s']}],inspection_process:[{id:'p',code:'P',name:'铜丝屏蔽'}],specification_applicability:[{specification_id:'s',process_id:'p',metric_code:'WIRE_GAP'}]},orders:[],spools:[],profiles:[],users:[],settings:null,edge:[],factories:[]});
const row=(kind:string,v:Record<string,string>,n=3)=>markImportRow({...Object.fromEntries(headersFor(kinds.find(k=>k.id===kind)!).map(h=>[h,''])),'行类型':'数据',...v},n);
const order=(v={})=>row('order',{'操作':'新增','工单编号':'W','规格编号':'S','线缆编号':'X','设备编号':'D','检测标准编号':'R','标准版本':'V1.0','计划长度m':'100',...v});
const api={request:vi.fn(async()=>({total:0}))} as any;
it.each(kinds.map(k=>[k.id,k] as const))('IMP03 %s rejects example and contains no internal identifier fields',(_,k)=>{expect(k.fields.some(f=>f.label.includes('ID'))).toBe(false);expect(()=>readImportCsv(importTemplate(k),headersFor(k),k)).toThrow('第3行');});
it('orders build dependency steps and resolve actual saved identities',async()=>{const c=await prep(api,'order',[order()],refs(),user);expect(c.map(x=>x.kind)).toEqual(['order','spool','task']);expect(()=>resolve(c[1],c)).toThrow('前置');c[0].status='saved';c[0].result={id:'w-real'};expect(resolve(c[1],c).body.work_order_id).toBe('w-real');c[1].status='saved';c[1].result={id:'sp-real'};const t=resolve(c[2],c);expect(t.body).toMatchObject({work_order_id:'w-real',spool_id:'sp-real',recipe_version_id:'r',device_id:'d-id',metric_code:'WIRE_GAP'});expect(t.path).toBe('/tasks');});
it('mixed specifications, spool conflicts and duplicate execution are rejected before writes',async()=>{await expect(prep(api,'order',[order({'规格编号':'UNKNOWN'})],refs(),user)).rejects.toThrow('第3行 · 字段「规格编号」');await expect(prep(api,'order',[order(),order()],refs(),user)).rejects.toThrow('同盘同设备');await expect(prep(api,'order',[order({'规格编号':'S;S'})],refs(),user)).rejects.toThrow('一行只能');});
it('supplement adds to existing specification set and reuses matching spool',async()=>{const r=refs();r.orders=[{id:'w',external_code:'W',specification_ids:['s','old']}];r.spools=[{id:'sp',work_order_id:'w',spool_code:'X',specification_id:'s'}];const c=await prep(api,'order',[order({'操作':'补充'})],r,user);expect(c.map(x=>x.kind)).toEqual(['order','task']);expect(c[0].body.specification_ids).toEqual(['s','old']);expect(c[1].body.spool_id).toBe('sp');});
it('rejects disabled, wrong-scope and unavailable devices like manual task entry',async()=>{const r=refs();r.catalog.recipes[0].enabled=false;await expect(prep(api,'order',[order()],r,user)).rejects.toThrow('配方已停用');r.catalog.recipes[0].enabled=true;r.catalog.recipes[0].specification_ids=['other'];await expect(prep(api,'order',[order()],r,user)).rejects.toThrow('规格不符');r.catalog.specification_applicability=[];await expect(prep(api,'order',[order()],r,user)).rejects.toThrow('适用工序');});
it('uses explicit recipe revision and rejects no-write permission',async()=>{await expect(prep(api,'order',[order({'标准版本':'最新'})],refs(),user)).rejects.toThrow('版本');await expect(prep(api,'order',[order()],refs(),{...user,permissions:[]})).rejects.toThrow('权限');});
it('does not claim success when saved identity exists but fields mismatch',async()=>{const c=(await prep(api,'order',[order({'线缆编号':'','设备编号':'','检测标准编号':'','标准版本':'','计划长度m':''})],refs(),user))[0];c.result={id:'w'};resolve(c,[c]);await expect(verify({request:async()=>({id:'w',external_code:'W',specification_ids:['wrong']})} as any,c)).rejects.toThrow('订单规格集合核对不一致');await verify({request:async()=>({id:'w',external_code:'W',specification_ids:['s']})} as any,c);expect(c.destination).toBe('workorders?id=w');});
it('recipe import synchronizes specification applicability before creating rules',async()=>{const r=refs();r.catalog.product_specification[0].applicability=[];const v=row('recipe',{'操作':'新增','配方编号':'NEW','配方名称':'新标准','检测项':'铜丝间隙','判定方式':'上限','上限':'3','规格编号':'S','标准依据':'合同','变更原因':'批量维护'});const c=await prep(api,'recipe',[v],r,user);expect(c.map(x=>x.kind)).toEqual(['spec','recipe']);expect(c[1].depends).toEqual([c[0].key]);expect(c[0].body.applicability).toEqual([{process_id:'p',metric_code:'WIRE_GAP'}]);expect(c[1].body.unit).toBe('mm');await expect(prep(api,'recipe',[v],r,{...user,permissions:['rules:write']})).rejects.toThrow('规格维护权限');});
it('source spool and master are resolved by order plus code, never ambiguous names',async()=>{const r=refs();r.orders=[{id:'w',external_code:'W'}];r.spools=[{id:'x',work_order_id:'w',spool_code:'X',specification_id:'s',version:1},{id:'m',work_order_id:'w',spool_code:'M',specification_id:'s'}];const c=await prep(api,'spool-edit',[row('spool-edit',{'工单编号':'W','原线缆编号':'X','线缆编号':'X2','主盘所属工单':'W','主盘编号':'M','变更原因':'同盘归组'})],r,user);expect(c[0].body.canonical_spool_id).toBe('m');expect(c[0].version).toBe('1');});

const sheet=(raw='SHIELD_OVERLAP_RATE')=>getVisibleBusinessImportKinds(raw).find(k=>k.id==='task')!;
const taskOrder=(v={})=>({'任务单号':'RW-01','规格编号':'S','设备编号':'D','检测标准编号':'R','标准版本':'V1.0','计划长度m':'100',...v});
it('UI13 downloads only task-order fields, with paired recipes only for dual gauges, and omits spec/rule in WIRE_GAP-only mode',async()=>{
 const k=sheet(),columns=Object.keys(taskOrder());
 expect(getVisibleBusinessImportKinds('ALL').map(k=>k.id)).toEqual(['spec','recipe','recipe-state','task']);
 expect(getVisibleBusinessImportKinds('WIRE_GAP').map(k=>k.id)).toEqual(['task']);
 expect(parseCsv(importTemplate(sheet('WIRE_GAP')))[0]).toEqual(['任务单号','设备编号','计划长度m']);
 const gapSteps=await prep(api,'task',[{'任务单号':'RW-GAP-01','设备编号':'D','计划长度m':'150'}],refs(),user);
 expect(gapSteps.map(c=>c.kind)).toEqual(['order','spool','task']);
 expect(gapSteps[2].body).toMatchObject({device_id:'d-id',metric_code:'WIRE_GAP',recipe_version_id:null,planned_length_m:'150'});
 const [head,guide]=parseCsv(importTemplate(k));
 expect(head).toEqual(columns);
 expect(parseCsv(importTemplate(sheet('OVALITY')))[0]).toEqual([...columns.slice(0,-1),'护套标准编号','护套标准版本','计划长度m']);
 const rows=readImportCsv(csvText([head,guide,Object.values(taskOrder())]),headersFor(k),k);
 expect(rows).toEqual([{'行类型':'数据',...taskOrder()}]);
 expect(()=>readImportCsv(importTemplate(k),headersFor(k),k)).toThrow('第3行');
 expect(()=>readImportCsv(csvText([head,guide,Object.values(taskOrder({'计划长度m':'0'}))]),headersFor(k),k)).toThrow('第3行 · 字段「计划长度m」');
});
it('UI13 merges new rows by task order and specification while resolving saved IDs for each task',async()=>{
 const r=refs();
 r.catalog.device.push({...r.catalog.device[0],id:'d2',code:'D2'});
 r.catalog.product_specification.push({...r.catalog.product_specification[0],id:'s2',code:'S2'});
 r.catalog.specification_applicability.push({...r.catalog.specification_applicability[0],specification_id:'s2'});
 r.catalog.recipes[0].specification_ids.push('s2');
 const rows=[taskOrder(),taskOrder({'设备编号':'D2'}),taskOrder({'规格编号':'S2'})];
 const steps=await prep(api,'task',rows,r,user);
 expect(steps.map(c=>c.kind)).toEqual(['order','spool','spool','task','task','task']);
 expect(steps[0].body).toEqual({external_code:'RW-01',specification_ids:['s','s2']});
 expect(steps[1].body.spool_code).toBe('RW-01');
 expect(steps[2].body.spool_code).toBe('RW-01-S2');
 expect(()=>resolve(steps[3],steps)).toThrow('前置');
 for(const [i,id] of ['w','sp','sp2'].entries()){
  if(i)expect(resolve(steps[i],steps).body.work_order_id).toBe('w');
  steps[i].status='saved';steps[i].result={id};
 }
 expect(steps.slice(3).map(c=>resolve(c,steps).body.spool_id)).toEqual(['sp','sp','sp2']);
 expect(steps[3].display).toEqual(rows[0]);
 expect(r.orders).toEqual([]);expect(r.spools).toEqual([]);
});
it('UI13 reuses existing associations, extends specifications once and blocks repeated imports',async()=>{
 const r=refs();
 r.orders=[{id:'w',external_code:'RW-01',specification_ids:['other'],source_system:'PLATFORM'}];
 r.spools=[{id:'sp',spool_code:'RW-01',work_order_id:'w',specification_id:'other'}];
 const steps=await prep(api,'task',[taskOrder()],r,user);
 expect(steps.map(c=>c.path)).toEqual(['/work-orders/w/specifications','/spools','/tasks']);
 expect(steps[0].body.specification_ids).toEqual(['other','s']);
 expect(steps[1].body.spool_code).toEqual('RW-01-S');
 expect(()=>resolve(steps[1],steps)).toThrow('前置');
 r.orders[0].specification_ids.push('s');
 r.spools.push({...r.spools[0],id:'alt',spool_code:'RW-01-S',specification_id:'s'});
 const reused=await prep(api,'task',[taskOrder()],r,user);
 expect(reused.map(c=>c.kind)).toEqual(['task']);
 expect(reused[0].body.spool_id).toBe('alt');
 expect(api.request).toHaveBeenCalledWith('/production/tasks?spool_id=alt&device_id=d-id&limit=1');
 await expect(prep({request:async()=>({total:1})} as any,'task',[taskOrder()],r,user)).rejects.toThrow('已有该设备的任务');
 r.spools[1].canonical_spool_id='merged';
 await expect(prep(api,'task',[taskOrder()],r,user)).rejects.toThrow('规格关联存在冲突');
});
it('UI13 rejects duplicate task orders, invalid codes and unavailable devices before writing',async()=>{
 const r=refs();
 await expect(prep(api,'task',[taskOrder(),taskOrder({'计划长度m':'99'})],r,user)).rejects.toThrow('重复补录');
 await expect(prep(api,'task',[taskOrder({'任务单号':'X'.repeat(129)})],r,user)).rejects.toThrow('最多128');
 await expect(prep(api,'task',[taskOrder({'任务单号':' '})],r,user)).rejects.toThrow('任务单号');
 await expect(prep(api,'task',[taskOrder({'规格编号':'S;S'})],r,user)).rejects.toThrow('一行只能');
 r.catalog.device[0].enabled=false;
 await expect(prep(api,'task',[taskOrder()],r,user)).rejects.toThrow('适用工序');
 r.orders.push({id:'w',external_code:'RW-01',specification_ids:['other'],source_system:'ODM'});
 await expect(prep(api,'task',[taskOrder()],r,user)).rejects.toThrow('完善任务信息');
});
it('UI13 binds the second recipe to the same device when importing a dual gauge task',async()=>{
 const r=refs();
 r.catalog.device[0].metric_code=r.catalog.recipes[0].metric_code=r.catalog.specification_applicability[0].metric_code='OVALITY';
 r.catalog.recipes.push({...r.catalog.recipes[0],id:'h',code:'SH',metric_code:'SHEATH_THICKNESS'});
 const steps=await prep(api,'task',[taskOrder({'护套标准编号':'SH','护套标准版本':'V1.0'})],r,user);
 expect(steps[2].body).toMatchObject({metric_code:'OVALITY',recipe_version_id:'r',sheath_recipe_version_id:'h'});
});
it('UI13 treats customer numbers as data even when they contain a dependency marker',async()=>{
 const code='RW-@imp:abcd',steps=await prep(api,'task',[taskOrder({'任务单号':code})],refs(),user);
 expect(resolve(steps[0],steps).body.external_code).toBe(code);
 steps[0].status='saved';steps[0].result={id:'w'};
 expect(resolve(steps[1],steps).body).toMatchObject({work_order_id:'w',spool_code:code});
});
it('UI13 enforces server length precision before preparing any task-order dependencies',async()=>{
 const local={request:vi.fn()} as any;
 for(const value of ['100000000000000','0.12345678901']){
  await expect(prep(local,'task',[markImportRow(taskOrder({'计划长度m':value}),7)],refs(),user)).rejects.toThrow('第7行 · 字段「计划长度m」');
 }
 const max='99999999999999.9999999999';
 expect((await prep(local,'task',[taskOrder({'计划长度m':max})],refs(),user))[2].body.planned_length_m).toBe(max);
 expect(local.request).not.toHaveBeenCalled();
});
it('UI13 rejects incompatible devices only within the same task order and specification',async()=>{
 const r=refs();
 r.catalog.recipes[0].approval_state='APPROVED';
 r.catalog.device.push({...r.catalog.device[0],code:'D2',id:'d2',data_environment:'REAL'});
 const first=taskOrder(),second=taskOrder({'设备编号':'D2'});
 await expect(prep(api,'task',[first,second],r,user)).rejects.toThrow('第3行 · 字段「设备编号」');
 r.catalog.product_specification.push({...r.catalog.product_specification[0],code:'S2',id:'s2'});
 r.catalog.specification_applicability.push({...r.catalog.specification_applicability[0],specification_id:'s2'});
 r.catalog.recipes[0].specification_ids.push('s2');
 expect((await prep(api,'task',[first,{...second,'规格编号':'S2'}],r,user)).filter(c=>c.kind==='task')).toHaveLength(2);
 delete r.catalog.device[1].data_environment;
 expect((await prep(api,'task',[first,second],r,user)).filter(c=>c.kind==='task')).toHaveLength(2);
});
