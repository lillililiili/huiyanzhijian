import type {PoolClient} from 'pg';

export interface MeterComparison {
  key: number;
  original: string;
  repeat: string;
  metric: string;
  lo: string;
  hi: string;
}
export interface MeterEvidence {
  key: number;
  has_samples: boolean;
  ambiguous_position: boolean;
  failed: boolean;
  unusable: boolean;
  original_points: number;
  both_ends: boolean;
  missing: boolean;
}

/** One batch of indexed reads on per-metre summaries. Never expand alarm JSON
 * or scan the raw sample tables from a polling alarm list. */
export async function meterEvidence(db: Pick<PoolClient,'query'>, factory: string, requests: MeterComparison[]) {
  if (!requests.length) return new Map<number,MeterEvidence>();
  const result=await db.query<MeterEvidence>(`
    WITH requested AS (
      SELECT * FROM jsonb_to_recordset($2::jsonb)
        AS r(key int,original text,repeat text,metric text,lo numeric,hi numeric)
    )
    SELECT r.key,
      EXISTS (SELECT 1 FROM m04.reinspection_meter m
        WHERE m.factory_id=$1 AND m.task_id=r.repeat AND m.metric_code=r.metric AND m.samples>0) AS has_samples,
      EXISTS (
        SELECT 1 FROM (VALUES(r.original),(r.repeat)) AS t(id)
        WHERE EXISTS (SELECT 1 FROM m04.reinspection_meter m
          WHERE m.factory_id=$1 AND m.task_id=t.id AND m.metric_code=r.metric
            AND m.verdict IN ('PASS','FAIL','UNUSABLE') AND m.samples>0 AND m.position_m IS NULL)
          OR (SELECT min(segment_id)<>max(segment_id) FROM m04.reinspection_meter m
            WHERE m.factory_id=$1 AND m.task_id=t.id AND m.metric_code=r.metric AND m.samples>0)
      ) AS ambiguous_position,
      EXISTS (SELECT 1 FROM m04.reinspection_meter m
        WHERE m.factory_id=$1 AND m.task_id=r.repeat AND m.metric_code=r.metric
          AND m.verdict='FAIL' AND m.samples>0 AND m.position_m BETWEEN r.lo AND r.hi) AS failed,
      EXISTS (SELECT 1 FROM m04.reinspection_meter m
        WHERE m.factory_id=$1 AND m.task_id=r.repeat AND m.metric_code=r.metric
          AND m.verdict='UNUSABLE' AND m.samples>0 AND m.position_m BETWEEN r.lo AND r.hi) AS unusable,
      points.*
    FROM requested r
    CROSS JOIN LATERAL (
      SELECT COALESCE(sum(o.samples),0)::int AS original_points,
        min(o.position_m)=r.lo AND max(o.position_m)=r.hi AS both_ends,
        bool_or(NOT EXISTS (SELECT 1 FROM m04.reinspection_meter n
          WHERE n.factory_id=$1 AND n.task_id=r.repeat AND n.metric_code=r.metric
            AND n.verdict='PASS' AND n.position_m=o.position_m AND n.samples>0)) AS missing
      FROM m04.reinspection_meter o
      WHERE o.factory_id=$1 AND o.task_id=r.original AND o.metric_code=r.metric
        AND o.verdict='FAIL' AND o.samples>0 AND o.position_m BETWEEN r.lo AND r.hi
    ) points`,[factory,JSON.stringify(requests)]);
  return new Map(result.rows.map(row=>[row.key,row]));
}
