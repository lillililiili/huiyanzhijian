import type {MeterEvidence} from '../m04-measurements/reinspection-api';

export type ReinspectionResult =
  | {state:'RUNNING'; reason:'IN_PROGRESS'}
  | {state:'FAILED'; reason:'LIMIT_EXCEEDED'}
  | {state:'PASSED'; reason:'MATCHED'}
  | {state:'INCOMPLETE'; reason:'NO_DATA'|'POSITION_UNKNOWN'|'INVALID_DATA'|'RANGE_NOT_COVERED'};

/** This compares the alarm's original source-metre points within one scan family.
 * It does not certify continuous physical coverage, change an evaluation or release a spool. */
export function compareAlarmPoints(
  state: 'RUNNING'|'ENDED', originalCount: number, evidence?: MeterEvidence
): ReinspectionResult {
  if (state==='RUNNING') return {state:'RUNNING',reason:'IN_PROGRESS'};
  if (!evidence) return {state:'INCOMPLETE',reason:'POSITION_UNKNOWN'};
  if (!evidence.has_samples) return {state:'INCOMPLETE',reason:'NO_DATA'};
  if (evidence.failed) return {state:'FAILED',reason:'LIMIT_EXCEEDED'};
  if (evidence.ambiguous_position) return {state:'INCOMPLETE',reason:'POSITION_UNKNOWN'};
  if (evidence.unusable) return {state:'INCOMPLETE',reason:'INVALID_DATA'};
  if (!(originalCount>0) || evidence.original_points!==originalCount || !evidence.both_ends || evidence.missing!==false) {
    return {state:'INCOMPLETE',reason:'RANGE_NOT_COVERED'};
  }
  return {state:'PASSED',reason:'MATCHED'};
}
