import type {PoolClient} from 'pg';

export interface RepeatExecution {
  original_id: string;
  spool_id: string;
  work_order_id: string;
  device_id: string;
  metric_code: string;
  task_id: string;
  round: number;
  state: 'RUNNING' | 'ENDED';
  started_at: string;
  ended_at: string | null;
}

/** Use the explicit scan family, not a displayed order number or the last upload. */
export async function repeatExecutions(db: Pick<PoolClient,'query'>, factory: string, originals: string[], latestOnly: boolean) {
  if (!originals.length) return [];
  const rows = await db.query<RepeatExecution>(`
    SELECT s.id AS original_id, s.spool_id, s.work_order_id, s.device_id, s.metric_code,
      t.id AS task_id,t.round,t.state,t.started_at,t.ended_at
    FROM m02.inspection_task s
    CROSS JOIN LATERAL (
      SELECT n.id,n.state,(n.context_snapshot #>> '{scan_execution,round}')::int AS round,
        to_char(n.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS started_at,
        to_char(n.ended_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ended_at
      FROM m02.inspection_task n
      WHERE n.factory_id=s.factory_id
        AND n.context_snapshot #>> '{scan_execution,source_task_id}' =
          COALESCE(s.context_snapshot #>> '{scan_execution,source_task_id}',s.id)
        AND n.context_snapshot->>'odm_line_id' IS NOT DISTINCT FROM s.context_snapshot->>'odm_line_id'
        AND n.spool_id=s.spool_id AND n.work_order_id=s.work_order_id
        AND n.metric_code=s.metric_code AND n.process_id=s.process_id
        AND n.device_id=s.device_id AND n.data_environment=s.data_environment
        AND n.state IN ('RUNNING','ENDED') AND n.started_at>=s.ended_at
        AND (n.context_snapshot #>> '{scan_execution,round}')::int >
          COALESCE((s.context_snapshot #>> '{scan_execution,round}')::int,1)
      ORDER BY round DESC,n.started_at DESC,n.id DESC LIMIT $3
    ) t
    WHERE s.factory_id=$1 AND s.id=ANY($2::text[]) AND s.state='ENDED'
    ORDER BY s.id,t.round,t.started_at,t.id`,[factory,originals,latestOnly ? 1 : null]);
  return rows.rows;
}
