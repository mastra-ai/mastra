/**
 * Evented runs stored before #29759 hold a step result record as `snapshot.result`
 * instead of the workflow output. Tell the two apart from the run's own `context`,
 * not from the shape of the result alone, so workflow output that happens to look
 * like a step record is never mistaken for one.
 *
 * Legacy records were either a copy of a step's record (same status and timings as
 * that step in `context`), a `{ status, output }` aggregate whose output is keyed by
 * step ids (parallel and branch endings), or a bare `{ status }` mirror.
 */
export function isLegacyStepResultRecord(result: unknown, context: Record<string, unknown> | undefined): boolean {
  if (!isRecord(result) || typeof result.status !== 'string') return false;
  const keys = Object.keys(result);
  if (keys.length === 1) return true;

  const steps = context ?? {};
  if (typeof result.startedAt === 'number' && typeof result.endedAt === 'number') {
    return Object.entries(steps).some(
      ([id, step]) =>
        id !== 'input' &&
        isRecord(step) &&
        step.status === result.status &&
        step.startedAt === result.startedAt &&
        step.endedAt === result.endedAt,
    );
  }

  const output = result.output;
  return (
    keys.length === 2 &&
    'output' in result &&
    isRecord(output) &&
    Object.keys(output).length > 0 &&
    Object.keys(output).every(id => id !== 'input' && isRecord(steps[id]) && typeof steps[id].status === 'string')
  );
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
