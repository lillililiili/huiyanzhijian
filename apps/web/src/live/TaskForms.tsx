import { selectSupplementSpool } from "./taskSupplement";
import {SpecificationPicker} from "./SpecificationPicker";
import {availableRecipes,recipeLabel} from './recipeOptions';
import { useRef, useState } from "react";
import { Modal } from "../ui/Modal";
import { Field, TextInput } from "../ui/Field";
import { Note } from "../ui/Note";
import { DataTable } from "../ui/DataTable";
import { HashLink } from "../ui/HashLink";
import { ApiError, names, deviceDisplayLabel, specificationLabel, type Commands, type Workspace, type WorkOrder, type Spool, type Task } from "./api";
import { isDeviceMetricEnabled, isDualGaugeEnabled, isMetricEnabled, isWireGapOnlyMode } from "../shared/metricScope";

type Props = { commands: Commands; data: Workspace; close: () => void; refresh: () => Promise<void>; initialOrder?:string; initialSpool?:string; onCreated?:(order:WorkOrder)=>void };
export function WorkOrderForm({ commands, data, close, refresh, onCreated, initialOrder }: Props) {
  const editing=data.orders.find(o=>o.id===initialOrder);
  if (isWireGapOnlyMode() && !editing) {
    return <Modal title="工单信息不可用" open wide hideFooter onClose={close}>
      <Note>未找到该工单，请刷新工单列表后重试。</Note>
    </Modal>;
  }
  return <Modal title={editing?"修改订单规格":"手工补录工单"} submitLabel={editing?"保存规格":"确认补录工单"} open onClose={close} onSubmit={async values => {
    if(!values.getAll("spec").length)throw Error("请至少选择一个产品规格");const created=await commands.run<WorkOrder>(editing?"/work-orders/"+editing.id+"/specifications":"/work-orders", editing?{specification_ids:values.getAll("spec")}:{ external_code: String(values.get("code")).trim(), specification_ids: values.getAll("spec") }); await refresh();onCreated?.(created);
  }}><Field label="订单编号 / 工单编号"><input name="code" required maxLength={128} defaultValue={editing?.external_code||""} readOnly={!!editing}/></Field><SpecificationPicker options={data.catalog.product_specification.filter(s=>s.enabled||editing?.specification_ids?.includes(s.id))} initial={editing?.specification_ids||(editing?[editing.specification_id]:[])}/><Note>一个订单对应一个工单。{!isWireGapOnlyMode()&&"补录线缆时选择每盘的规格。"}</Note></Modal>;
}
export function SpoolForm({ commands, data, close, refresh, initialOrder, initialSpec, onSaved }: Props & {
  initialSpec?: string;
  onSaved?: (items: Spool[], complete: boolean) => void;
}) {
  const [results, setResults] = useState<{code: string; result: string}[]>([]);
  const [codesText,setCodesText]=useState("");
  const [spoolOrder,setSpoolOrder]=useState(initialOrder||"");
  const [spoolSpec,setSpoolSpec]=useState(initialSpec||"");
  const spoolWo=data.orders.find(o=>o.id===spoolOrder);const orderSpecs=spoolWo?.specification_ids||[spoolWo?.specification_id||""];const actualSpec=spoolSpec||(orderSpecs.length===1?orderSpecs[0]:"");
  const codeCount=new Set(codesText.split(/\r?\n/).map(s=>s.trim()).filter(Boolean)).size;
  const completed = useRef(new Map<string, Spool>());
  const failedCount = results.filter(r => r.result !== "已补录").length;
  return <Modal title="手工补录线缆" open onClose={close}
    submitDisabled={!actualSpec || !spoolOrder || !codeCount || codeCount>50 || (results.length>0 && !failedCount)}
    submitLabel={failedCount ? `重试${failedCount}个失败盘号` : `补录${codeCount}盘线缆`} onSubmit={async values => {
    const wo = String(values.get("order")); const codes = [...new Set(String(values.get("codes")).split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
    if (!wo || !codes.length || codes.length > 50) throw Error("请选择工单，每次补录1～50个盘号，每行一个");
    const rows = [];
    const saved: Spool[] = [];
    for (const code of codes) {
      const signature = `${wo}:${actualSpec}:${code}`;
      try {
        const existing = completed.current.get(signature) || data.spools.find(s => s.work_order_id === wo && s.spool_code === code);
        if (existing && existing.specification_id !== actualSpec) throw Error("该盘号已关联其他规格，请使用不同盘号");
        const item = existing || await commands.run<Spool>("/spools", { work_order_id: wo, spool_code: code, specification_id: actualSpec });
        completed.current.set(signature, item);
        saved.push(item);
        rows.push({code, result: "已补录"});
      } catch (e) { rows.push({code, result: e instanceof Error ? e.message : "失败"}); }
      setResults([...rows]);
    }
    const complete = saved.length === codes.length;
    onSaved?.(saved, complete);
    await refresh();
    if (!complete) return false as const;
  }}><Field label="所属工单"><select name="order" required value={spoolOrder} onChange={e=>{setSpoolOrder(e.target.value);setSpoolSpec("");setResults([]);}}><option value="">请选择</option>{data.orders.map(o => <option key={o.id} value={o.id}>{o.external_code}</option>)}</select></Field>
    <Field label="本批线缆规格"><select required value={actualSpec} onChange={e=>{setSpoolSpec(e.target.value);setResults([])}}><option value="">请选择本批线缆规格</option>{data.catalog.product_specification.filter(s=>orderSpecs.includes(s.id)).map(s=><option key={s.id} value={s.id}>{specificationLabel(s)}</option>)}</select></Field><Field label="线缆盘号（每行一个，相同规格）"><textarea name="codes" value={codesText} onChange={e=>{setCodesText(e.target.value);setResults([]);}} rows={5} required maxLength={6500} /></Field>
    <Note>{!spoolOrder?"请先选择所属工单。":codeCount>50?"每批最多补录50盘，请分批补录。":"每盘独立保存，同工单同盘号只补录一次。"}</Note>
    {!!results.length && <DataTable headers={["盘号", "结果"]} rows={results.map(r => [r.code,r.result])} />}
  </Modal>;
}
// 列表页的普通刷新不重载工单和线盘。补录期间先用命令回执，刷新后以工作区数据为准。
function withSaved<T extends {id: string}>(items: T[], saved: T[]) {
  if (!saved.length) return items;
  return [...new Map([...saved, ...items].map(item => [item.id, item])).values()];
}

export function TaskForm({ commands, data: workspace, close, refresh, collect, initialOrder, initialSpool }: Props & { collect?: (items: Record<string, unknown>[]) => void }) {
  const [creatingOrder, setCreatingOrder] = useState(false);
  const [savedOrders, setSavedOrders] = useState<WorkOrder[]>([]);
  const [savedSpools, setSavedSpools] = useState<Spool[]>([]);
  const data = {...workspace, orders: withSaved(workspace.orders, savedOrders), spools: withSaved(workspace.spools, savedSpools)};
  const [length, setLength] = useState("100");
  const [recipes, setRecipes] = useState<Record<string, string>>({});
  const [register,setRegister]=useState(false);
  const [order, setOrder] = useState(initialOrder||"");
  const [selected, setSelected] = useState<string[]>(initialSpool?[initialSpool]:[]);
  const [deviceIds, setDeviceIds] = useState<string[]>([]);
  const [results, setResults] = useState<{label: string; id?: string; error?: string}[]>([]);
  const done = useRef(new Map<string, Task>());
  const wo = data.orders.find(o => o.id === order);
  const [specChoice,setSpecChoice]=useState(data.spools.find(s=>s.id===initialSpool)?.specification_id||"");
  const allowedSpecs=wo?.specification_ids||[wo?.specification_id||""];
  const specId=specChoice||(allowedSpecs.length===1?allowedSpecs[0]:"");
  const spools = data.spools.filter(s => s.work_order_id === order && s.specification_id===specId);
  const devices = data.catalog.device.filter(d => d.enabled && isDeviceMetricEnabled(d.metric_code) && data.catalog.specification_applicability.some(a => a.specification_id === specId && a.process_id === d.process_id && a.metric_code === d.metric_code));
  const taskCount=selected.length*deviceIds.reduce((n,id)=>n+(devices.find(d=>d.id===id)?.metric_code==="OVALITY"&&isMetricEnabled("SHEATH_THICKNESS")?2:1),0);
  const toggle = (list: string[], id: string) => list.includes(id) ? list.filter(x => x !== id) : [...list,id];
  function selectOrder(id: string, specification = "") {
    setOrder(id);
    setSpecChoice(specification);
    setSelected([]);
    setDeviceIds([]);
    setRecipes({});
    setResults([]);
  }
  if (creatingOrder) return <WorkOrderForm commands={commands} data={data} refresh={refresh}
    close={() => setCreatingOrder(false)} onCreated={w => {
      setSavedOrders(previous => [...previous, w]);
      selectOrder(w.id);
      setCreatingOrder(false);
    }}/>;
  if (register) return <SpoolForm commands={commands} data={data} refresh={refresh}
    initialOrder={order} initialSpec={specId} close={() => setRegister(false)}
    onSaved={(items, complete) => {
      setSavedSpools(previous => withSaved(items, previous));
      const [first] = items;
      if (complete && first && (first.work_order_id !== order || first.specification_id !== specId)) {
        selectOrder(first.work_order_id, first.specification_id);
      }
    }}/>;
  return <Modal title={collect?"添加计划执行项":"手工补录任务"} open onClose={close} submitDisabled={!wo || !selected.length || !deviceIds.length || taskCount>50} submitLabel={collect?`加入${selected.length*deviceIds.length}个执行项`:results.some(r=>r.error)?`重试${results.filter(r=>r.error).length}个失败项`:`补录${taskCount}个任务`} onSubmit={async values => {
    if (!wo || !selected.length || !deviceIds.length) throw Error("请选择工单、线缆和执行设备");
    if (taskCount > 50) throw Error("每批最多50个执行任务，请分批提交");
    const rows: typeof results = [];
    if (collect) { collect(selected.flatMap(spoolId => deviceIds.map(deviceId => { const d = devices.find(x => x.id === deviceId)!; return {work_order_id: wo.id, spool_id: spoolId, specification_id: specId, process_id: d.process_id, device_id: d.id, metric_code: d.metric_code, recipe_version_id: values.get(`recipe-${d.id}`)||null, ...(d.metric_code==='OVALITY'?{sheath_recipe_version_id:values.get(`sheath-${d.id}`)}:{}), planned_length_m: String(values.get("length"))}; }))); return; }
    for (const spoolId of selected) for (const deviceId of deviceIds) {
      const device = devices.find(d => d.id === deviceId); if (!device) throw Error("设备适用关系已变化，请重新选择");
      const body = { work_order_id: wo.id, spool_id: spoolId, specification_id: specId, process_id: device.process_id, device_id: device.id, metric_code: device.metric_code,
        recipe_version_id: values.get(`recipe-${device.id}`) || null, ...(device.metric_code==='OVALITY'?{sheath_recipe_version_id:values.get(`sheath-${device.id}`)}:{}), planned_length_m: String(values.get("length")) };
      const signature = JSON.stringify(body), label = `${spools.find(s => s.id === spoolId)?.spool_code} · ${deviceDisplayLabel(data,device.id)} · ${names[device.metric_code]}`;
      try { const task = done.current.get(signature) || await commands.run<Task>("/tasks", body); done.current.set(signature,task); rows.push({label,id:task.id});for(const paired of task.simultaneous_tasks||[])if(paired.id!==task.id)rows.push({label:`${spools.find(s=>s.id===spoolId)?.spool_code} · ${deviceDisplayLabel(data,device.id)} · ${names[paired.metric_code]}（同步采集）`,id:paired.id}); }
      catch (e) { rows.push({label,error:e instanceof Error ? e.message : "补录失败"}); }
      setResults([...rows]);
    }
    await refresh(); if (rows.some(r => Boolean(r.error))) return false as const;
  }}>
    <div className="row" style={{alignItems:"flex-end"}}>
      <Field label="工单"><select name="order" value={order} onChange={e => selectOrder(e.target.value)} required>
        <option value="">请选择已有工单</option>
        {data.orders.map(o => <option key={o.id} value={o.id}>{o.external_code} · {(o.specification_ids||[o.specification_id]).length}种规格</option>)}
      </select></Field>
      <button className="btn" type="button" onClick={() => setCreatingOrder(true)}>补录工单</button>
    </div>
    <Field label="本批任务规格"><select required value={specId} onChange={e=>selectOrder(order,e.target.value)}>
      <option value="">请选择订单中的规格</option>
      {data.catalog.product_specification.filter(s=>allowedSpecs.includes(s.id)).map(s=><option key={s.id} value={s.id}>{specificationLabel(s)}</option>)}
    </select></Field>
    <fieldset className="b2-group"><legend>线缆（可多选）</legend>
      <div className="b2-choices">
        {spools.map(s => <label key={s.id}><input type="checkbox" checked={selected.includes(s.id)} onChange={() => {setSelected(toggle(selected,s.id));setResults([]);}} />{s.spool_code}</label>)}
        {wo && specId && <>
          {!spools.length && <span>当前规格尚无线缆。</span>}
          <button className="btn" type="button" onClick={()=>setRegister(true)}>补录线缆</button>
        </>}
      </div>
    </fieldset>
    <fieldset className="b2-group"><legend>执行设备与检测项（可多选）</legend>{!devices.length&&<Note>{specId?"该规格没有可用设备。":"选择规格后显示适用设备。"}</Note>}<div className="b2-choices">{devices.map(d => <label key={d.id}><input type="checkbox" checked={deviceIds.includes(d.id)} onChange={() => {setDeviceIds(toggle(deviceIds,d.id));setResults([]);}} />{deviceDisplayLabel(data,d.id)} · {d.metric_code==="OVALITY"&&isMetricEnabled("SHEATH_THICKNESS")?"电缆不圆度 ＋ 护套厚度（同时检测两项）":names[d.metric_code]}</label>)}</div></fieldset>
    {devices.filter(d => deviceIds.includes(d.id)).map(d => {
      const recipeName = `recipe-${d.id}`, sheathName = `sheath-${d.id}`;
      const deviceName = deviceDisplayLabel(data, d.id);
      return <div key={d.id}>
        <Field label={`${deviceName} · ${names[d.metric_code]}配方`}>
          <select required name={recipeName} value={recipes[recipeName]||""} onChange={e=>setRecipes({...recipes,[recipeName]:e.target.value})}>
            <option value="">请选择判定配方</option>
            {availableRecipes(data.catalog.recipes,d,specId).map(r => <option key={r.id} value={r.id}>{recipeLabel(r)}</option>)}
          </select>
        </Field>
        {d.metric_code==='OVALITY'&&isMetricEnabled('SHEATH_THICKNESS')&&<Field label={`${deviceName} · 护套厚度配方（当前规格）`}>
          <select required name={sheathName} value={recipes[sheathName]||""} onChange={e=>setRecipes({...recipes,[sheathName]:e.target.value})}>
            <option value="">请选择护套配方</option>
            {availableRecipes(data.catalog.recipes,{...d,metric_code:'SHEATH_THICKNESS'},specId).map(r=><option key={r.id} value={r.id}>{recipeLabel(r)}</option>)}
          </select>
          <small>无可选项时，先在配方中设置该规格的护套标准值。</small>
        </Field>}
      </div>;
    })}
    <Field label="每个任务计划长度 / m"><TextInput name="length" type="number" value={length} onChange={e=>setLength(e.target.value)} required min="0.0000000001" step="any" /></Field>
    <Note>{!wo ? "请先选择工单。客户系统未下发时，可点击“补录工单”。" : !specId ? "请选择本批任务规格。" : !selected.length ? "请选择需要检测的线缆。" : !deviceIds.length ? "请选择执行设备与检测项。" : taskCount>50 ? "本次超过50个任务，请减少选择或分批提交。" : collect ? `共 ${taskCount} 个任务。` : `将补录 ${taskCount} 个独立任务。`} {isDualGaugeEnabled()?"双测径设备同时检测不圆度和护套厚度。同设备换盘前先结束上一组。":"同设备换盘前先结束上一任务。"}</Note>
    {!!results.length && <DataTable headers={["线缆 / 设备 / 指标", "逐项结果"]} rows={results.map(r => [r.label, r.id ? <HashLink route={`task?id=${r.id}`}>已补录 · 查看任务</HashLink> : r.error])} />}
  </Modal>;
}

/** 单次弹窗保留成功回执，接口请求未确认时由 Commands 复用原幂等键。 */
export function TaskSupplementForm({ commands, data, close, refresh }: Props) {
  const { catalog } = data;
  const wireGapOnly = isWireGapOnlyMode();
  const applicable = catalog.specification_applicability.filter(a => isDeviceMetricEnabled(a.metric_code));
  const specs = catalog.product_specification.filter(s => s.enabled && applicable.some(a => a.specification_id === s.id));
  const [taskOrderNo, setTaskOrderNo] = useState("");
  const [specId, setSpecId] = useState(() => (wireGapOnly ? (specs[0]?.id || "") : (specs.length === 1 ? specs[0].id : "")));
  const [checked, setChecked] = useState<string[] | null>(null);
  const [recipes, setRecipes] = useState<Record<string, string>>({});
  const [length, setLength] = useState("100");
  const [locked, setLocked] = useState(false);
  const savedOrders = useRef(new Map<string, WorkOrder>());
  const savedSpools = useRef(new Map<string, Spool>());
  const completed = useRef(new Set<string>());
  const submitting = useRef(false);
  const effectiveSpecId = wireGapOnly ? (specId || specs[0]?.id || "") : specId;
  const spec = specs.find(s => s.id === effectiveSpecId);
  const devices = catalog.device.filter(d => d.enabled && (wireGapOnly ? d.metric_code === "WIRE_GAP" : Boolean(spec && applicable.some(a =>
    a.specification_id === spec.id && a.process_id === d.process_id && a.metric_code === d.metric_code))));
  const selected = checked ?? (devices.length === 1 ? [devices[0].id] : []);
  const selections = devices.filter(d => selected.includes(d.id)).map(device => {
    const dual = device.metric_code === "OVALITY" && isDualGaugeEnabled();
    const options = (key: string, metric_code: string) => {
      const choices = availableRecipes(catalog.recipes, { ...device, metric_code }, effectiveSpecId);
      const value = choices.find(r => r.id === recipes[key])?.id || (choices.length === 1 ? choices[0].id : "");
      return { key, choices, value };
    };
    return {
      device,
      rule: options("recipe-" + device.id, device.metric_code),
      sheath: dual ? options("sheath-" + device.id, "SHEATH_THICKNESS") : null
    };
  });
  const ready = Boolean(spec) && selections.length > 0 && (wireGapOnly || selections.every(({ rule, sheath }) => rule.value && (!sheath || sheath.value)));
  function recipeField(label: string, { key, value, choices }: typeof selections[number]["rule"]) {
    return <Field label={label}>
      <select name={key} disabled={locked} required value={value} onChange={e => setRecipes({ ...recipes, [key]: e.target.value })}>
        <option value="">{choices.length ? "请选择判定配方" : "暂无可用配方，请先配置检测标准"}</option>
        {choices.map(r => <option key={r.id} value={r.id}>{recipeLabel(r)}</option>)}
      </select>
    </Field>;
  }

  async function submit() {
    if (submitting.current) return false as const;
    const code = taskOrderNo.trim();
    if (!code || code.length > 128) throw Error("请输入 1 至 128 个字符的任务单号");
    if (!spec || !ready) throw Error(wireGapOnly ? "请选择执行设备" : "请选择适用规格、设备和判定配方");
    if (!/^\d{1,14}(\.\d{1,10})?$/.test(length) || Number(length) <= 0) {
      throw Error("计划长度须为正数，整数最多 14 位，小数最多 10 位");
    }
    submitting.current = true;
    setLocked(true);
    let startedTasks = false;
    try {
      let wo = savedOrders.current.get(code) || data.orders.find(o => o.external_code === code);
      const allSpools = [...savedSpools.current.values(), ...data.spools];
      const existingMasterSpool = wireGapOnly && wo
        ? allSpools.find(s => s.work_order_id === wo!.id && s.spool_code === code && !s.canonical_spool_id)
        : undefined;
      const targetSpec = existingMasterSpool
        ? (catalog.product_specification.find(s => s.id === existingMasterSpool.specification_id && s.enabled) || spec)
        : spec;
      const target = wo ? selectSupplementSpool(allSpools, wo.id, code, targetSpec) : { spool: undefined, targetSpoolCode: code };
      const sources = selections.map(s => s.device.data_environment);
      if (target.spool) {
        for (const t of data.tasks) {
          if ((t.canonical_spool_id || t.spool_id) === target.spool.id) sources.push(t.data_environment);
        }
      }
      if (new Set(sources.filter(Boolean)).size > 1) {
        throw Error("设备与任务单不匹配，请分开补录或更换设备。");
      }
      if (!wo) {
        wo = await commands.run<WorkOrder>("/work-orders", { external_code: code, specification_ids: [targetSpec.id] });
      } else {
        const ids = wo.specification_ids || [wo.specification_id];
        if (!ids.includes(targetSpec.id)) {
          if (wo.source_system && wo.source_system !== "PLATFORM") throw Error("该任务单由外部下发，请到任务详情页完善任务信息。");
          if (ids.length >= 100) throw Error("该任务单已有 100 个规格，无法继续追加。");
          wo = await commands.run<WorkOrder>("/work-orders/" + wo.id + "/specifications", { specification_ids: [...ids, targetSpec.id] });
        }
      }
      savedOrders.current.set(code, wo);
      const spool = target.spool || await commands.run<Spool>("/spools", {
        work_order_id: wo.id, spool_code: target.targetSpoolCode, specification_id: targetSpec.id
      });
      savedSpools.current.set(spool.id, spool);

      startedTasks = true;
      for (const { device, rule, sheath } of selections) {
        const body = {
          work_order_id: wo.id, spool_id: spool.id, specification_id: targetSpec.id,
          process_id: device.process_id, device_id: device.id, metric_code: device.metric_code,
          recipe_version_id: wireGapOnly ? null : rule.value, ...(sheath ? { sheath_recipe_version_id: sheath.value } : {}),
          planned_length_m: length
        };
        const signature = JSON.stringify([spool.id, device.id]);
        if (completed.current.has(signature)) continue;
        try {
          await commands.run<Task>("/tasks", body);
          completed.current.add(signature);
        } catch (error) {
          // 部分成功或响应丢失后保持原请求，沿用 Commands 的幂等键。
          if (!completed.current.size && error instanceof ApiError && error.status >= 400 && error.status < 500) setLocked(false);
          const reason = error instanceof Error ? error.message : "补录失败";
          throw Error(deviceDisplayLabel(data, device.id) + " · " + reason + "。可重试，已成功的任务不会重复提交。");
        }
      }
      await refresh(); // Modal 在提交成功后统一关闭，失败则留在当前表单。
    } catch (error) {
      if (!startedTasks && !(error instanceof ApiError && !error.status)) setLocked(false);
      throw error;
    } finally {
      submitting.current = false;
    }
  }

  return <Modal title="手工补录任务" open onClose={() => { if (!submitting.current) close(); }}
    submitLabel="确认补录" submitDisabled={!ready || !taskOrderNo.trim()} onSubmit={submit}>
    <Field label="任务单号">
      <input name="task_order_no" disabled={locked} required maxLength={128} value={taskOrderNo} onChange={e => setTaskOrderNo(e.target.value)}
        placeholder="请输入现场任务单号，如 RW-20261213-09" />
    </Field>
    {!wireGapOnly && <Field label="产品规格">
      <select name="specification_id" disabled={locked} required value={specId} onChange={e => {
        setSpecId(e.target.value); setChecked(null); setRecipes({});
      }}>
        <option value="">{specs.length ? "请选择产品规格" : "暂无适用规格，请先启用产品规格"}</option>
        {specs.map(s => <option key={s.id} value={s.id}>{specificationLabel(s)}</option>)}
      </select>
    </Field>}
    <fieldset className="b2-group">
      <legend>执行设备{devices.length > 1 && "（可多选）"}</legend>
      <div className="b2-choices">
        {!devices.length && <span className="muted">{wireGapOnly ? "暂无可用检测设备。" : (spec ? "该规格暂无可用设备。" : "选择规格后显示适用设备。")}</span>}
        {devices.map(d => <label key={d.id}>
          <input type="checkbox" name="device_id" disabled={locked} value={d.id} checked={selected.includes(d.id)}
            onChange={e => setChecked(e.target.checked ? [...selected, d.id] : selected.filter(id => id !== d.id))} />
          {deviceDisplayLabel(data, d.id)} · {names[d.metric_code]}
        </label>)}
      </div>
    </fieldset>
    {!wireGapOnly && selections.map(({ device, rule, sheath }) => {
      const prefix = selections.length > 1 ? deviceDisplayLabel(data, device.id) + " · " : "";
      return <div key={device.id}>
        {recipeField(prefix + "判定配方", rule)}
        {sheath && recipeField(prefix + "护套厚度配方", sheath)}
      </div>;
    })}
    <Field label="计划长度（m）">
      <input type="number" name="planned_length_m" disabled={locked} value={length} onChange={e => setLength(e.target.value)}
        required min="0.0000000001" step="any" />
    </Field>
    <Note>{wireGapOnly ? "正常由设备输入任务单号自动建单，并按设备标准间隙自动判定；未下发时在此一步补录。" : <>正常由设备上报任务单号自动建单；未下发时在此一步补录。{selections.some(s => s.sheath) && "双测径设备同步检测不圆度和护套厚度。"}</>}</Note>
  </Modal>;
}
