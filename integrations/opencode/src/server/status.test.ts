import type { DataOmObservationFailedPart, DataOmObservationStartPart } from '@mastra/memory/processors';
import { describe, expect, it } from 'vitest';
import type { StatusChange } from './contracts.js';
import { createStatusStore } from './status.js';
import { addMessages, observerOutput, scriptedModel, testEngine } from './test-engine.js';

/** Waits past the store's notification delay. */
const flushed = (ms = 120) => new Promise(resolve => setTimeout(resolve, ms));

/** Records every change the store sends. */
function listen(store: ReturnType<typeof createStatusStore>) {
  const changes: StatusChange[] = [];
  store.subscribe(change => changes.push(change));
  return changes;
}

describe('memory status of a session', () => {
  it('shows background buffering, activation, observation and reflection the way the engine reports them', async () => {
    const store = createStatusStore();
    const changes = listen(store);
    const writer = store.writer('ses_1');
    // A reflection threshold below one observation's output, so the observation reflects.
    const { om, storage } = testEngine({ observer: scriptedModel(observerOutput(80)), observationTokens: 1_000 });

    await addMessages(storage, 'ses_1', 10, 'first');
    expect((await om.buffer({ threadId: 'ses_1', writer })).buffered).toBe(true);
    expect((await om.activate({ threadId: 'ses_1', writer, checkThreshold: false })).activated).toBe(true);
    await flushed();
    expect(store.recent('ses_1').map(entry => entry.kind)).toEqual(['activation']);
    expect(store.recent('ses_1')[0]!.text).toMatch(
      /^Activated observations: -[\d.]+k msg tokens, \+[\d.]+k obs tokens$/,
    );

    await addMessages(storage, 'ses_1', 10, 'second', Date.now() + 1_000);
    const result = await om.observe({ threadId: 'ses_1', writer, force: true });
    expect(result).toMatchObject({ observed: true, reflected: true });
    await flushed();

    const recent = store.recent('ses_1');
    expect(recent.map(entry => entry.kind)).toEqual(['activation', 'observation', 'reflection']);
    expect(recent[1]!.text).toMatch(/^Observed [\d.]+k -> [\d.]+k tokens( \(\d+x compression\))? in \d/);
    expect(recent[2]!.text).toMatch(/^Reflected [\d.]+k -> [\d.]+k obs tokens in \d/);

    const record = await om.getRecord('ses_1');
    const status = store.get('ses_1');
    expect(status.phase).toBe('idle');
    // After a reflection the end marker carries the record's new total, so the footer matches it.
    expect(status.observationTokens).toBe(record!.observationTokenCount);
    expect(status.lastError).toBeUndefined();

    // Every entry also went out as an event, once, in order.
    const sent = changes.flatMap(change => (change.activity ? [change.activity] : []));
    expect(sent.map(entry => [entry.sessionID, entry.kind])).toEqual([
      ['ses_1', 'activation'],
      ['ses_1', 'observation'],
      ['ses_1', 'reflection'],
    ]);
  });

  it('fills the footer counters from the status part the turn driver emits after each step', async () => {
    const store = createStatusStore();
    const { om, storage } = testEngine({ messageTokens: 5_000 });
    await addMessages(storage, 'ses_2', 6, 'msg');
    const engineStatus = await om.getStatus({ threadId: 'ses_2' });

    await om.emitProgress({
      record: engineStatus.record,
      pendingTokens: engineStatus.pendingTokens,
      threshold: engineStatus.threshold,
      effectiveObservationTokensThreshold: 50_000,
      currentObservationTokens: engineStatus.record.observationTokenCount ?? 0,
      writer: store.writer('ses_2'),
      stepNumber: 1,
      threadId: 'ses_2',
    });

    expect(store.get('ses_2')).toMatchObject({
      phase: 'idle',
      pendingTokens: engineStatus.pendingTokens,
      messageThreshold: engineStatus.threshold,
      observationTokens: 0,
      observationThreshold: 50_000,
      bufferedChunks: 0,
    });
    expect(store.get('ses_2').pendingTokens).toBeGreaterThan(0);
  });

  it('shows buffering between steps even when no status part follows', async () => {
    const store = createStatusStore();
    const writer = store.writer('ses_3');
    const { om, storage } = testEngine({});
    await addMessages(storage, 'ses_3', 10, 'msg');
    const phases: string[] = [];
    // Reads the phase as each part lands, since the buffering cycle ends within the same call.
    const spy = {
      async custom(part: unknown) {
        await writer.custom(part);
        phases.push(store.get('ses_3').phase);
      },
    };

    await om.buffer({ threadId: 'ses_3', writer: spy });

    expect(phases).toEqual(['buffering', 'idle']);
    expect(store.get('ses_3').bufferedChunks).toBe((await om.getStatus({ threadId: 'ses_3' })).bufferedChunkCount);
    expect(store.get('ses_3').bufferedChunks).toBe(1);
  });

  it('reports a failing Observer model as a failure the sidebar and toast can show', async () => {
    const store = createStatusStore();
    const { om, storage } = testEngine({
      observer: scriptedModel('', Object.assign(new Error('model not found: openai/gpt-0'), { statusCode: 404 })),
    });
    await addMessages(storage, 'ses_4', 10, 'msg');

    await om.buffer({ threadId: 'ses_4', writer: store.writer('ses_4') }).catch(() => {});
    await om.observe({ threadId: 'ses_4', writer: store.writer('ses_4'), force: true }).catch(() => {});

    const status = store.get('ses_4');
    expect(status.phase).toBe('idle');
    expect(status.lastError?.message).toContain('model not found');
    // The role tells the TUI which agent's model to change; the text only says what happened.
    const failures = store.recent('ses_4').filter(entry => entry.kind === 'failure');
    expect(failures).toEqual([
      { at: expect.any(Number), kind: 'failure', role: 'observer', text: expect.stringMatching(/^Background observation failed: .*model not found/) },
      { at: expect.any(Number), kind: 'failure', role: 'observer', text: expect.stringMatching(/^Observation failed( \([\d.]+k tokens\))?: .*model not found/) },
    ]);
  });

  it('leaves the role out of a failure whose part does not say which operation failed', async () => {
    const store = createStatusStore();
    await store.writer('ses_9').custom({
      type: 'data-om-observation-failed',
      data: { cycleId: 'c1', failedAt: new Date().toISOString(), durationMs: 10, tokensAttempted: 0, error: 'timeout', recordId: 'r1', threadId: 'ses_9' },
    });

    expect(store.recent('ses_9')).toEqual([{ at: expect.any(Number), kind: 'failure', text: 'Memory update failed: timeout' }]);
  });

  it('keeps a reflection running while the engine retries a failed attempt', async () => {
    const store = createStatusStore();
    const writer = store.writer('ses_5');
    const start: DataOmObservationStartPart = {
      type: 'data-om-observation-start',
      data: {
        cycleId: 'c1',
        operationType: 'reflection',
        startedAt: new Date().toISOString(),
        tokensToObserve: 42_000,
        recordId: 'r1',
        threadId: 'ses_5',
        threadIds: ['ses_5'],
        config: { messageTokens: 60_000, observationTokens: 40_000, scope: 'thread' },
      },
    };
    const failed = (retrying: boolean): DataOmObservationFailedPart => ({
      type: 'data-om-observation-failed',
      data: {
        cycleId: 'c1',
        operationType: 'reflection',
        failedAt: new Date().toISOString(),
        durationMs: 900,
        tokensAttempted: 42_000,
        error: 'overloaded',
        ...(retrying ? { retrying: true as const } : {}),
        recordId: 'r1',
        threadId: 'ses_5',
      },
    });

    await writer.custom(start);
    await writer.custom(failed(true));
    expect(store.get('ses_5').phase).toBe('reflecting');
    expect(store.recent('ses_5')).toEqual([]);

    await writer.custom(failed(false));
    expect(store.get('ses_5').phase).toBe('idle');
    expect(store.recent('ses_5')).toEqual([
      { at: expect.any(Number), kind: 'failure', role: 'reflector', text: 'Reflection failed (42k tokens): overloaded' },
    ]);
  });

  it('sends one status event for a burst of parts and merges chunk activations into one entry', async () => {
    // A long delay, so both activations land in one burst however slow the machine is.
    const store = createStatusStore({ flushMs: 1_000 });
    const changes = listen(store);
    const writer = store.writer('ses_6');
    const { om, storage } = testEngine({});

    // Two buffering cycles over separate message batches leave two chunks.
    await addMessages(storage, 'ses_6', 6, 'a', Date.now() - 120_000);
    await om.buffer({ threadId: 'ses_6' });
    await addMessages(storage, 'ses_6', 6, 'b', Date.now() - 60_000);
    await om.buffer({ threadId: 'ses_6' });
    expect((await om.getStatus({ threadId: 'ses_6' })).bufferedChunkCount).toBe(2);

    // The retention floor keeps one chunk back per activation, so two calls activate both.
    await om.activate({ threadId: 'ses_6', writer, checkThreshold: false });
    await om.activate({ threadId: 'ses_6', writer, checkThreshold: false });
    expect((await om.getStatus({ threadId: 'ses_6' })).bufferedChunkCount).toBe(0);
    await flushed(1_100);

    expect(changes.filter(change => change.status)).toHaveLength(1);
    const activity = changes.flatMap(change => (change.activity ? [change.activity] : []));
    expect(activity).toHaveLength(1);
    expect(activity[0]!.text).toMatch(/^Activated 2 observations: /);
    expect(store.recent('ses_6')).toEqual([{ at: activity[0]!.at, kind: 'activation', text: activity[0]!.text }]);
  });

  it('ignores parts it cannot read without failing the engine', async () => {
    const store = createStatusStore();
    const writer = store.writer('ses_7');
    store.subscribe(() => {
      throw new Error('listener broke');
    });
    const before = store.get('ses_7');

    for (const part of [
      null,
      'text',
      42,
      {},
      { type: 'text-delta', data: { text: 'hi' } },
      { type: 'data-om-status', data: 'x' },
      { type: 'data-om-future-part', data: { cycleId: 'c' } },
    ]) {
      await expect(writer.custom(part)).resolves.toBeUndefined();
    }
    expect(store.get('ses_7')).toEqual(before);

    // A throwing listener does not reach the writer either.
    store.activity('ses_7', { at: 1, kind: 'revert', text: 'Reverted' });
    await flushed();
    expect(store.recent('ses_7')).toEqual([{ at: 1, kind: 'revert', text: 'Reverted' }]);
  });

  it('keeps the latest 50 activity entries of a session', () => {
    const store = createStatusStore();
    for (let i = 0; i < 60; i++) store.activity('ses_8', { at: i, kind: 'observation', text: `entry ${i}` });
    const recent = store.recent('ses_8');
    expect(recent).toHaveLength(50);
    expect(recent[0]!.text).toBe('entry 10');
    expect(recent.at(-1)!.text).toBe('entry 59');
  });
});
