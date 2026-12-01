import { describe, expect, it } from 'vitest';
import { omEventFromChunk } from './index';

describe('omEventFromChunk', () => {
  it('ignores non-OM parts and OM parts without data', () => {
    expect(omEventFromChunk({ type: 'text-delta', data: { text: 'hi' } })).toBeUndefined();
    expect(omEventFromChunk({ type: 'data-om-status' })).toBeUndefined();
  });

  it('reads window budgets from a status part, defaulting missing numbers to zero', () => {
    expect(
      omEventFromChunk({
        type: 'data-om-status',
        data: {
          windows: {
            active: { messages: { tokens: 1200, threshold: 30000 }, observations: { tokens: 400 } },
            buffered: { observations: { status: 'running', chunks: 2 }, reflection: { status: 'bogus' } },
          },
          recordId: 'rec-1',
          threadId: 'thread-1',
          stepNumber: 3,
        },
      }),
    ).toEqual({
      type: 'om_status',
      windows: {
        active: { messages: { tokens: 1200, threshold: 30000 }, observations: { tokens: 400, threshold: 0 } },
        buffered: {
          observations: {
            status: 'running',
            chunks: 2,
            messageTokens: 0,
            projectedMessageRemoval: 0,
            observationTokens: 0,
          },
          reflection: { status: 'idle', inputObservationTokens: 0, observationTokens: 0 },
        },
      },
      recordId: 'rec-1',
      threadId: 'thread-1',
      stepNumber: 3,
      generationCount: 0,
    });
  });

  it('drops a status part without windows', () => {
    expect(omEventFromChunk({ type: 'data-om-status', data: { status: 'ready' } })).toBeUndefined();
  });

  it('splits observation starts and ends into observation and reflection events', () => {
    expect(
      omEventFromChunk({
        type: 'data-om-observation-start',
        data: { cycleId: 'c1', operationType: 'observation', tokensToObserve: 900 },
      }),
    ).toEqual({ type: 'om_observation_start', cycleId: 'c1', operationType: 'observation', tokensToObserve: 900 });
    expect(
      omEventFromChunk({
        type: 'data-om-observation-start',
        data: { cycleId: 'c2', operationType: 'reflection', tokensToObserve: 5000 },
      }),
    ).toEqual({ type: 'om_reflection_start', cycleId: 'c2', tokensToReflect: 5000 });
    expect(
      omEventFromChunk({
        type: 'data-om-observation-end',
        data: { cycleId: 'c2', operationType: 'reflection', durationMs: 40, observationTokens: 800 },
      }),
    ).toEqual({
      type: 'om_reflection_end',
      cycleId: 'c2',
      durationMs: 40,
      compressedTokens: 800,
      observations: undefined,
    });
    expect(
      omEventFromChunk({
        type: 'data-om-observation-end',
        data: { cycleId: 'c1', tokensObserved: 900, observationTokens: 120, currentTask: 'Fix login' },
      }),
    ).toMatchObject({ type: 'om_observation_end', cycleId: 'c1', tokensObserved: 900, currentTask: 'Fix login' });
  });

  it('needs a cycle id for lifecycle parts but not for failures', () => {
    expect(omEventFromChunk({ type: 'data-om-observation-start', data: {} })).toBeUndefined();
    expect(omEventFromChunk({ type: 'data-om-buffering-end', data: {} })).toBeUndefined();
    expect(omEventFromChunk({ type: 'data-om-observation-failed', data: { operationType: 'reflection' } })).toEqual({
      type: 'om_reflection_failed',
      cycleId: 'unknown',
      error: 'Unknown error',
      durationMs: 0,
    });
    expect(omEventFromChunk({ type: 'data-om-buffering-failed', data: { error: 'boom' } })).toEqual({
      type: 'om_buffering_failed',
      cycleId: 'unknown',
      operationType: 'observation',
      error: 'boom',
    });
  });

  it('maps buffering and activation parts', () => {
    expect(omEventFromChunk({ type: 'data-om-buffering-start', data: { cycleId: 'b1', tokensToBuffer: 300 } })).toEqual(
      { type: 'om_buffering_start', cycleId: 'b1', operationType: 'observation', tokensToBuffer: 300 },
    );
    expect(
      omEventFromChunk({
        type: 'data-om-activation',
        data: { cycleId: 'a1', chunksActivated: 2, triggeredBy: 'ttl', config: { activateAfterIdle: 60000 } },
      }),
    ).toMatchObject({
      type: 'om_activation',
      cycleId: 'a1',
      chunksActivated: 2,
      triggeredBy: 'ttl',
      activateAfterIdle: 60000,
    });
  });

  it('falls back to the caller thread id for a title update and needs a new title', () => {
    expect(
      omEventFromChunk({ type: 'data-om-thread-update', data: { cycleId: 't1', newTitle: 'Login fix' } }, 'thread-9'),
    ).toEqual({
      type: 'om_thread_title_updated',
      cycleId: 't1',
      threadId: 'thread-9',
      oldTitle: undefined,
      newTitle: 'Login fix',
    });
    expect(omEventFromChunk({ type: 'data-om-thread-update', data: { cycleId: 't1' } })).toBeUndefined();
  });
});
