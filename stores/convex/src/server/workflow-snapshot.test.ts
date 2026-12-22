import { describe, expect, it } from 'vitest';
import { createEmptyWorkflowSnapshot, mergeWorkflowStepResult } from './workflow-snapshot';

describe('mergeWorkflowStepResult', () => {
  it('claims queued recovery slots without applying stale child metadata', () => {
    const snapshot = createEmptyWorkflowSnapshot('run-1');
    snapshot.context.foreach = {
      status: 'running',
      startedAt: 1,
      payload: [1, 2],
      output: [{ __mastra_foreach_queued__: true, nestedRunId: 'child-0' }, 'done'],
      metadata: { foreachNestedRunIds: { 0: 'child-0' } },
    };
    mergeWorkflowStepResult({
      snapshot,
      stepId: 'foreach',
      requestContext: {},
      result: {
        status: 'running',
        startedAt: 1,
        payload: [1, 2],
        output: [{ __mastra_pending__: true }, 'stale'],
        metadata: { foreachNestedRunIds: { 0: 'stale-child' } },
      },
    });
    expect(snapshot.context.foreach?.output).toEqual([null, 'done']);
    expect(snapshot.context.foreach?.metadata?.foreachNestedRunIds).toEqual({ 0: 'child-0' });
  });
  it('preserves per-iteration child identities across partial and stale foreach writes', () => {
    const snapshot = createEmptyWorkflowSnapshot('run-1');
    const write = (metadata: Record<string, unknown> | undefined) =>
      mergeWorkflowStepResult({
        snapshot,
        stepId: 'foreach',
        result: { status: 'running', startedAt: 1, payload: [1, 2], output: [null, null], metadata },
        requestContext: {},
      });

    write({ nestedRunId: 'child-0', foreachNestedRunIds: { 0: 'child-0' } });
    write({ nestedRunId: 'child-1', foreachNestedRunIds: { 1: 'child-1' } });
    write({ nestedRunId: 'child-0', foreachNestedRunIds: { 0: 'child-0' } });
    write(undefined);

    expect(snapshot.context.foreach?.metadata?.foreachNestedRunIds).toEqual({ 0: 'child-0', 1: 'child-1' });
  });
  it('keeps a failed foreach failed with its first failure when siblings settle late', () => {
    const snapshot = createEmptyWorkflowSnapshot('run-1');
    const write = (result: Record<string, unknown>) =>
      mergeWorkflowStepResult({
        snapshot,
        stepId: 'foreach',
        result: { startedAt: 1, payload: [1, 2, 3], ...result } as any,
        requestContext: {},
      });

    write({
      status: 'failed',
      error: new Error('first'),
      endedAt: 2,
      output: [null, null, null],
      metadata: { foreachFailedIndex: 1 },
    });
    write({ status: 'running', output: [10, null, null] });
    write({
      status: 'failed',
      error: new Error('second'),
      endedAt: 3,
      output: [null, null, null],
      metadata: { foreachFailedIndex: 2 },
    });

    const foreach = snapshot.context.foreach as any;
    expect(foreach.status).toBe('failed');
    expect(foreach.error.message).toBe('first');
    expect(foreach.endedAt).toBe(2);
    expect(foreach.metadata.foreachFailedIndex).toBe(1);
    expect(foreach.output).toEqual([10, null, null]);
  });
  it('unwraps completed-null foreach markers once the foreach finishes, and keeps them while running', () => {
    const marker = (kind: 'null' | 'undefined') => ({ __mastra_foreach_completed_null__: kind });
    for (const status of ['running', 'success', 'failed'] as const) {
      const snapshot = createEmptyWorkflowSnapshot('run-1');
      snapshot.context.foreach = {
        status: 'running',
        startedAt: 1,
        payload: [1, 2, 3],
        output: [10, marker('null'), null],
      };
      mergeWorkflowStepResult({
        snapshot,
        stepId: 'foreach',
        requestContext: {},
        result: { status, startedAt: 1, payload: [1, 2, 3], output: [10, marker('null'), marker('undefined')] },
      });
      expect(snapshot.context.foreach?.output).toEqual(
        status === 'running' ? [10, marker('null'), marker('undefined')] : [10, null, undefined],
      );
    }
  });
});
