import { describe, expect, it } from 'vitest';
import { AgentStreamEventTypes } from '../streams/constants';
import { threadPartsOfEvent } from './stream-parts';

// A follower of a produced run reads the parts the producers write from their run-stream events. A part the mapping
// gets wrong reaches every follower, with no reader in between to fix it.
describe('threadPartsOfEvent', () => {
  const runId = 'run-1';

  it('ends an aborted run with an abort before its finish, as a reader does', () => {
    const parts = threadPartsOfEvent({
      type: AgentStreamEventTypes.FINISH,
      runId,
      data: {
        output: { text: 'partial', steps: [] },
        stepResult: { reason: 'abort', abortReason: 'lease lost', warnings: [], isContinued: false },
      },
    });
    expect(parts[0]).toMatchObject({ payload: { reason: 'lease lost' } });
    expect(parts.map(part => (part as { type: string }).type)).toEqual(['abort', 'finish']);
  });

  it('keeps the stop cause on the finish, which the playground reads to explain a max-steps stop', () => {
    const [finish] = threadPartsOfEvent({
      type: AgentStreamEventTypes.FINISH,
      runId,
      data: {
        output: { text: 'done', steps: [] },
        stepResult: { reason: 'stop', warnings: [], isContinued: false },
        stopCause: { kind: 'max-steps' } as never,
      },
    });
    expect(finish).toMatchObject({ type: 'finish', payload: { stopCause: { kind: 'max-steps' } } });
  });

  it('writes no part for an error the caller receives as a rejected stream', () => {
    expect(
      threadPartsOfEvent({
        type: AgentStreamEventTypes.ERROR,
        runId,
        data: { error: { name: 'Error', message: 'refused' }, delivery: 'reject' },
      }),
    ).toEqual([]);
  });

  it('writes an error part with the error rebuilt from what crossed the pubsub', () => {
    const [part] = threadPartsOfEvent({
      type: AgentStreamEventTypes.ERROR,
      runId,
      data: { error: { id: 'MODEL_FAILED', name: 'APICallError', message: 'model failed' } },
    }) as Array<{ type: string; payload: { error: Error & { id?: string } } }>;
    expect(part!.type).toBe('error');
    expect(part!.payload.error).toBeInstanceOf(Error);
    expect(part!.payload.error).toMatchObject({ name: 'APICallError', message: 'model failed', id: 'MODEL_FAILED' });
  });

  it('drops the response-message diff of a step-finish, which only the producer cursor can apply', () => {
    const [part] = threadPartsOfEvent({
      type: AgentStreamEventTypes.CHUNK,
      runId,
      data: {
        type: 'step-finish',
        runId,
        payload: { output: { usage: { totalTokens: 3 } }, _durableResponseMessagesDiff: { seq: 1, messages: [] } },
      },
    }) as Array<{ payload: Record<string, unknown> }>;
    expect(part!.payload).toEqual({ output: { usage: { totalTokens: 3 } } });
  });

  it.each([
    AgentStreamEventTypes.SUSPENDED,
    AgentStreamEventTypes.ITERATION_START,
    AgentStreamEventTypes.ITERATION_COMPLETE,
    AgentStreamEventTypes.OWNERSHIP_CLAIMED,
    AgentStreamEventTypes.STEP_FINISH,
  ])('writes no part for a %s event', type => {
    expect(threadPartsOfEvent({ type, runId, data: {} })).toEqual([]);
  });
});
