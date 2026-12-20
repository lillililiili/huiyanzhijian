import type { PoolClient } from 'pg';
import type { MetricSummaryItem, QualityVerdict } from './service';

export interface TaskFinalReport {
  final_result: QualityVerdict;
  statistics: Record<string, MetricSummaryItem>;
  coverage_snapshot: {
    total_records: number;
    valid_records: number;
    quarantined_records: number;
    total_covered_meters: string;
    positioned_records?: number;
  };
}

/** Only the matching single-task final snapshot is eligible. Never substitute a spool summary. */
export async function taskFinalReport(
  db: Pick<PoolClient, 'query'>, factory: string,
  task: {id: string; spool_id: string; work_order_id: string; ended_at: Date; data_environment: string},
): Promise<TaskFinalReport | undefined> {
  const { rows } = await db.query<TaskFinalReport>(
    "SELECT final_result, statistics, coverage_snapshot FROM m06.quality_report " +
    "WHERE factory_id=$1 AND spool_id=$2 AND work_order_id=$3 AND task_ids=jsonb_build_array($4::text) " +
    "AND data_environment=$5 AND report_kind='TASK_FINAL' AND state IN ('GENERATED','PUBLISHED') " +
    "AND query_cutoff >= $6 ORDER BY query_cutoff DESC, created_at DESC, id DESC LIMIT 1",
    [factory, task.spool_id, task.work_order_id, task.id, task.data_environment, task.ended_at],
  );
  return rows[0];
}
