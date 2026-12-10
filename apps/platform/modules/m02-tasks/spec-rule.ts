/**
 * TASKNO02 SQL fragments shared by M02 readers and commands (alias of m02.inspection_task = t).
 * `context_snapshot` is immutable, so "specification pending" cannot be cleared there: a task stops
 * being pending when a person confirms its specification, which inserts a m02.task_rule_revision row.
 */
/** The task was created from a task number whose specification could not be matched. */
export const pendingOriginSql=(t='t')=>`COALESCE(jsonb_typeof(${t}.context_snapshot->'specification_pending')='object',false)`;
/** The task still waits for a person to confirm its specification. */
export const pendingSpecSql=(t='t')=>`(${pendingOriginSql(t)} AND NOT EXISTS(SELECT 1 FROM m02.task_rule_revision rv WHERE rv.task_id=${t}.id))`;
/** The customer task number (device lineId) a task was created or bound for. */
export const orderLineSql=(t='t')=>`COALESCE(${t}.context_snapshot->>'odm_line_id',(SELECT o.line_id FROM m02.odm_order_binding o WHERE o.task_id=${t}.id ORDER BY o.created_at DESC LIMIT 1))`;
/**
 * The work order (alias w) holds specification `sid` only because an automatic task needed a stand-in:
 * the order itself was created by a device, or an automatic task of the order recorded that it added it.
 */
export const standInAddedSql=(w:string,sid:string)=>`(${w}.source_system='DEVICE_DISCOVERY' OR EXISTS(SELECT 1 FROM m02.inspection_task ot WHERE ot.factory_id=${w}.factory_id AND ot.work_order_id=${w}.id AND ot.context_snapshot->'specification'->>'id'=${sid} AND COALESCE((ot.context_snapshot->'specification_pending'->>'order_specification_added')::boolean,false)))`;
/** Same checks on a loaded task row. */
export const isPendingOrigin=(task:any)=>Boolean(task?.context_snapshot?.specification_pending)&&typeof task.context_snapshot.specification_pending==='object';
/**
 * Derived read-model columns every task reader returns, so pages never infer them from the frozen
 * context: still pending?, the customer task number, and who confirmed the specification.
 */
export const taskDerivedSql=(t='t')=>`${pendingSpecSql(t)} AS specification_pending,${orderLineSql(t)} AS order_line_id,(SELECT jsonb_build_object('revision',rv.revision,'specification_id',rv.specification_id,'rule_available',rv.recipe_version_id IS NOT NULL,'confirmed_at',rv.created_at,'actor_id',rv.actor_id) FROM m02.task_rule_revision rv WHERE rv.task_id=${t}.id ORDER BY rv.revision DESC LIMIT 1) AS specification_confirmation`;
