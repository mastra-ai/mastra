import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import type { DataOmObservationFailedPart, DataOmObservationStartPart } from '@mastra/memory/processors';
import { describe, expect, it } from 'vitest';
import { addMessages, observerOutput, testEngine, textModel } from '../../__tests__/test-utils/engine.js';
import { createStatusStore, errorLine } from '../status.js';
import type { StatusChange } from '../status.js';

const flushed = (ms = 120) => new Promise(resolve => setTimeout(resolve, ms));

function startPart(cycleId: string, operationType: 'observation' | 'reflection'): DataOmObservationStartPart {
  return {
    type: 'data-om-observation-start',
    data: {
      cycleId,
      operationType,
      startedAt: new Date().toISOString(),
      tokensToObserve: 42_000,
      recordId: 'r1',
      threadId: 'ses',
      threadIds: ['ses'],
      config: { messageTokens: 60_000, observationTokens: 40_000, scope: 'thread' },
    },
  };
}

function failedPart(cycleId: string, retrying: boolean): DataOmObservationFailedPart {
  return {
    type: 'data-om-observation-failed',
    data: {
      cycleId,
      operationType: 'reflection',
      failedAt: new Date().toISOString(),
      durationMs: 900,
      tokensAttempted: 42_000,
      error: 'overloaded',
      ...(retrying ? { retrying: true as const } : {}),
      recordId: 'r1',
      threadId: 'ses',
    },
  };
}

describe('memory status of a session', () => {
  it('shows background buffering, activation, observation and reflection the way the engine reports them', async () => {
    const store = createStatusStore();
    const changes: StatusChange[] = [];
    store.subscribe(change => changes.push(change));
    const writer = store.writer('ses_1');
    // A reflection threshold below one observation's output, so the observation reflects.
    const { om, storage } = testEngine({ observer: textModel(observerOutput(80)), observationTokens: 1_000 });

    await addMessages(storage, 'ses_1', 10, 'first');
    expect((await om.buffer({ threadId: 'ses_1', writer })).buffered).toBe(true);
    expect((await om.activate({ threadId: 'ses_1', writer, checkThreshold: false })).activated).toBe(true);
    await flushed();
    expect(store.recent('ses_1').map(entry => entry.kind)).toEqual(['activation']);
    expect(store.recent('ses_1')[0]!.text).toMatch(
      /^[\d.]+k tokens of messages replaced by [\d.]+k tokens of observations\.$/,
    );

    await addMessages(storage, 'ses_1', 10, 'second', Date.now() + 1_000);
    const result = await om.observe({ threadId: 'ses_1', writer, force: true });
    expect(result).toMatchObject({ observed: true, reflected: true });
    await flushed();

    const recent = store.recent('ses_1');
    expect(recent.map(entry => entry.kind)).toEqual(['activation', 'observation', 'reflection']);
    expect(recent[1]!.text).toMatch(/^[\d.]+k tokens of messages condensed into [\d.]+k tokens of observations\.$/);
    expect(recent[2]!.text).toMatch(/^Observations shortened from [\d.]+k to [\d.]+k tokens\.$/);

    const record = await om.getRecord('ses_1');
    const status = store.get('ses_1');
    expect(status.phase).toBe('idle');
    expect(status.observationTokens).toBe(record!.observationTokenCount);
    expect(status.lastError).toBeUndefined();

    const sent = changes.flatMap(change => (change.activity ? [change.activity] : []));
    expect(sent.map(entry => [entry.sessionID, entry.kind])).toEqual([
      ['ses_1', 'activation'],
      ['ses_1', 'observation'],
      ['ses_1', 'reflection'],
    ]);
  });

  it('shows buffering between steps even when no status part follows', async () => {
    const store = createStatusStore();
    const writer = store.writer('ses_3');
    const { om, storage } = testEngine({});
    await addMessages(storage, 'ses_3', 10, 'msg');
    const phases: string[] = [];
    const spy = {
      async custom(part: unknown) {
        await writer.custom(part);
        phases.push(store.get('ses_3').phase);
      },
    };

    await om.buffer({ threadId: 'ses_3', writer: spy });

    expect(phases).toEqual(['buffering', 'idle']);
    expect(store.get('ses_3').bufferedChunks).toBe(1);
  });

  it('reports a failing Observer model with its role and the first line of the error', async () => {
    const store = createStatusStore();
    const providerError = `model not found: openai/gpt-0 ${'x'.repeat(300)}\n{\n  "error": { "code": 404 }\n}`;
    const { om, storage } = testEngine({
      observer: new MockLanguageModelV2({
        doStream: async () => {
          throw Object.assign(new Error(providerError), { statusCode: 404 });
        },
      }),
    });
    await addMessages(storage, 'ses_4', 10, 'msg');

    await om.observe({ threadId: 'ses_4', writer: store.writer('ses_4'), force: true }).catch(() => {});

    const status = store.get('ses_4');
    expect(status.phase).toBe('idle');
    expect(status.lastError?.message).toMatch(/^.*model not found: openai\/gpt-0 x+\.\.\.$/);
    expect(status.lastError!.message.length).toBeLessThanOrEqual(200);
    expect(store.recent('ses_4')).toEqual([
      {
        at: expect.any(Number),
        kind: 'failure',
        role: 'observer',
        text: expect.stringMatching(/^Observation failed( \([\d.]+k tokens\))?: .*model not found[^\n{]*$/),
      },
    ]);
  });

  it('says a background failure once, though the engine joins the error with its cause', async () => {
    const store = createStatusStore();
    const cause = 'The observer model call failed: The model is not on your plan. Check your billing.';
    const writer = store.writer('ses_6');
    const part = (type: string, data: object) => ({
      type,
      data: { cycleId: 'c1', operationType: 'observation', recordId: 'r', threadId: 'ses_6', ...data },
    });
    await writer.custom(part('data-om-buffering-start', {}));
    const error = `${cause}: HTTP 400: ${cause}: HTTP 400`;
    await writer.custom(part('data-om-buffering-failed', { error, tokensAttempted: 100 }));

    const once = 'The observer model call failed: The model is not on your plan. Check your billing: HTTP 400';
    expect(store.get('ses_6').lastError?.message).toBe(once);
    expect(store.recent('ses_6').at(-1)?.text).toBe(`Background observation failed: ${once}`);
    expect(errorLine(`${cause}: HTTP 400: ${cause}`)).toBe(once);
    expect(errorLine('Timed out: no answer')).toBe('Timed out: no answer');
  });

  // The engine retries a reflection under a new cycle id and never closes the first one
  // (reflector-runner.ts).
  it('keeps a reflection running while the engine retries it, and ends with the retry', async () => {
    const store = createStatusStore();
    const writer = store.writer('ses_5');

    await writer.custom(startPart('c1', 'reflection'));
    await writer.custom(failedPart('c1', true));
    await writer.custom(startPart('c2', 'reflection'));
    expect(store.get('ses_5').phase).toBe('reflecting');
    expect(store.recent('ses_5')).toEqual([]);

    await writer.custom(failedPart('c2', false));
    expect(store.get('ses_5').phase).toBe('idle');
    expect(store.recent('ses_5')).toEqual([
      {
        at: expect.any(Number),
        kind: 'failure',
        role: 'reflector',
        text: 'Reflection failed (42k tokens): overloaded',
      },
    ]);
  });

  it('leaves observing when the user aborted and the engine sent no end part', async () => {
    const store = createStatusStore();
    const writer = store.writer('ses_11');
    const { om, storage } = testEngine({});
    await addMessages(storage, 'ses_11', 4, 'msg');

    // An aborted blocking observation stops after its start marker (observation-strategies/base.ts).
    await writer.custom(startPart('c1', 'observation'));
    expect(store.get('ses_11').phase).toBe('observing');
    // The status part the turn driver has the engine emit after a step.
    const engineStatus = await om.getStatus({ threadId: 'ses_11' });
    await om.emitProgress({
      record: engineStatus.record,
      pendingTokens: engineStatus.pendingTokens,
      threshold: engineStatus.threshold,
      effectiveObservationTokensThreshold: 50_000,
      currentObservationTokens: 0,
      writer,
      stepNumber: 1,
      threadId: 'ses_11',
    });

    expect(store.get('ses_11').phase).toBe('idle');
  });
});
