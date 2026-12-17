import type { WorkflowRunState } from './types';

/**
 * Evented runs ended before #29759 hold the last step's result record as `snapshot.result`
 * instead of the workflow output. Runs ended since carry `resultFormat: 'output'`, so the
 * format is read from that marker and never guessed from the output's own shape.
 */
export function isLegacyStepResultRecord(snapshot: Pick<WorkflowRunState, 'result' | 'resultFormat'>): boolean {
  const result = snapshot.result;
  return (
    snapshot.resultFormat !== 'output' &&
    typeof result === 'object' &&
    result !== null &&
    !Array.isArray(result) &&
    typeof result.status === 'string'
  );
}
