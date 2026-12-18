import type { PoolClient } from 'pg';

/** Task-scoped context for a completion event, with the frozen specification and rule. */
export async function completedTaskContext(db: Pick<PoolClient, 'query'>, factory: string, id: string) {
  const { rows } = await db.query(
    "SELECT t.id,t.state,t.work_order_id,t.spool_id,t.metric_code,t.rule_snapshot,t.context_snapshot, " +
    "t.planned_length_m,t.started_at,t.ended_at,t.data_environment,s.spool_code,w.external_code AS work_order_code " +
    "FROM m02.inspection_task t " +
    "JOIN m02.cable_spool s ON s.factory_id=t.factory_id AND s.id=t.spool_id " +
    "JOIN m02.work_order w ON w.factory_id=t.factory_id AND w.id=t.work_order_id " +
    "WHERE t.factory_id=$1 AND t.id=$2", [factory, id]);
  return rows[0];
}
