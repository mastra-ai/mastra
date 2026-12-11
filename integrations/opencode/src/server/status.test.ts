import type {
  DataOmObservationEndPart,
  DataOmObservationFailedPart,
  DataOmObservationStartPart,
  ObservationalMemory,
} from '@mastra/memory/processors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addMessages, observerOutput, scriptedModel, testEngine } from '../../test/support/engine.js';
import type { StatusChange } from './contracts.js';
import { createStatusStore } from './status.js';

/** Waits past the store's notification delay. */
const flushed = (ms = 120) => new Promise(resolve => setTimeout(resolve, ms));

/** Records every change the store sends. */
function listen(store: ReturnType<typeof createStatusStore>) {
  const changes: StatusChange[] = [];
  store.subscribe(change => changes.push(change));
  return changes;
}

/** A writer that keeps the engine's parts, to replay them into a store later. */
function capture() {
  const parts: unknown[] = [];
  return {
    parts,
    writer: {
      /** Keeps the part as the engine sent it. */
      async custom(part: unknown) {
        parts.push(part);
      },
    },
  };
}

/** The status part the turn driver has the engine emit after a step. */
async function emitStatus(om: ObservationalMemory, threadId: string, writer: { custom(part: unknown): Promise<void> }) {
  const engineStatus = await om.getStatus({ threadId });
  await om.emitProgress({
    record: engineStatus.record,
    pendingTokens: engineStatus.pendingTokens,
    threshold: engineStatus.threshold,
    effectiveObservationTokensThreshold: 50_000,
    currentObservationTokens: engineStatus.record.observationTokenCount ?? 0,
    writer,
    stepNumber: 1,
    threadId,
  });
  return engineStatus;
}

/** A start marker of a blocking cycle, shaped by the engine's own part type. */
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

/** A failed marker of a blocking cycle; `operationType` is left out when undefined. */
function failedPart(
  cycleId: string,
  operationType: 'observation' | 'reflection' | undefined,
  options: { error?: string; retrying?: boolean } = {},
): DataOmObservationFailedPart {
  const data: DataOmObservationFailedPart['data'] = {
    cycleId,
    operationType: operationType ?? 'observation',
    failedAt: new Date().toISOString(),
    durationMs: 900,
    tokensAttempted: 42_000,
    error: options.error ?? 'overloaded',
    ...(options.retrying ? { retrying: true as const } : {}),
    recordId: 'r1',
    threadId: 'ses',
  };
  // An older engine wrote failed markers without the field.
  if (operationType === undefined) delete (data as Partial<typeof data>).operationType;
  return { type: 'data-om-observation-failed', data };
}

/** An end marker of a blocking observation. */
function endPart(cycleId: string): DataOmObservationEndPart {
  return {
    type: 'data-om-observation-end',
    data: {
      cycleId,
      operationType: 'observation',
      completedAt: new Date().toISOString(),
      durationMs: 1_200,
      tokensObserved: 12_000,
      observationTokens: 1_000,
      recordId: 'r1',
      threadId: 'ses',
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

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
    expect(recent[2]!.text).toMatch(/^Reflected [\d.]+k -> [\d.]+k observation tokens in \d/);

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

    const engineStatus = await emitStatus(om, 'ses_2', store.writer('ses_2'));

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
      /** Passes the part on, then notes the phase it produced. */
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
    // Provider errors arrive as multi-line JSON; only the first line fits a toast.
    const providerError = `model not found: openai/gpt-0 ${'x'.repeat(300)}\n{\n  "error": { "code": 404 }\n}`;
    const { om, storage } = testEngine({
      observer: scriptedModel('', Object.assign(new Error(providerError), { statusCode: 404 })),
    });
    await addMessages(storage, 'ses_4', 10, 'msg');

    await om.buffer({ threadId: 'ses_4', writer: store.writer('ses_4') }).catch(() => {});
    await om.observe({ threadId: 'ses_4', writer: store.writer('ses_4'), force: true }).catch(() => {});

    const status = store.get('ses_4');
    expect(status.phase).toBe('idle');
    expect(status.lastError?.message).toMatch(/^.*model not found: openai\/gpt-0 x+$/);
    expect(status.lastError!.message.length).toBeLessThanOrEqual(200);
    // The role tells the TUI which agent's model to change; the text only says what happened.
    const failures = store.recent('ses_4').filter(entry => entry.kind === 'failure');
    expect(failures).toEqual([
      {
        at: expect.any(Number),
        kind: 'failure',
        role: 'observer',
        text: expect.stringMatching(/^Background observation failed: .*model not found[^\n]*$/),
      },
      {
        at: expect.any(Number),
        kind: 'failure',
        role: 'observer',
        text: expect.stringMatching(/^Observation failed( \([\d.]+k tokens\))?: .*model not found[^\n]*$/),
      },
    ]);
    expect(failures.every(entry => !entry.text.includes('{'))).toBe(true);
  });

  it('leaves the role out of a failure whose part does not say which operation failed', async () => {
    const store = createStatusStore();
    const writer = store.writer('ses_9');
    await writer.custom(startPart('c1', 'observation'));
    await writer.custom(failedPart('c1', undefined, { error: 'timeout' }));

    expect(store.recent('ses_9')).toEqual([
      { at: expect.any(Number), kind: 'failure', text: 'Memory update failed (42k tokens): timeout' },
    ]);
  });

  // The engine retries a reflection under a new cycle id and never closes the first one
  // (reflector-runner.ts:658-688): start c1, failed c1 retrying, start c2, then c2's outcome.
  it('keeps a reflection running while the engine retries it, and ends with the retry', async () => {
    const store = createStatusStore();
    const writer = store.writer('ses_5');

    await writer.custom(startPart('c1', 'reflection'));
    await writer.custom(failedPart('c1', 'reflection', { retrying: true }));
    expect(store.get('ses_5').phase).toBe('reflecting');
    await writer.custom(startPart('c2', 'reflection'));
    expect(store.get('ses_5').phase).toBe('reflecting');
    expect(store.recent('ses_5')).toEqual([]);

    await writer.custom(failedPart('c2', 'reflection'));
    expect(store.get('ses_5').phase).toBe('idle');
    expect(store.recent('ses_5')).toEqual([
      { at: expect.any(Number), kind: 'failure', role: 'reflector', text: 'Reflection failed (42k tokens): overloaded' },
    ]);
  });

  it('is idle once a retried reflection succeeds', async () => {
    const store = createStatusStore();
    const writer = store.writer('ses_15');
    const end: DataOmObservationEndPart = { ...endPart('c2'), data: { ...endPart('c2').data, operationType: 'reflection' } };

    await writer.custom(startPart('c1', 'reflection'));
    await writer.custom(failedPart('c1', 'reflection', { retrying: true }));
    await writer.custom(startPart('c2', 'reflection'));
    await writer.custom(end);

    expect(store.get('ses_15').phase).toBe('idle');
    expect(store.recent('ses_15')).toEqual([
      expect.objectContaining({ kind: 'reflection', text: expect.stringMatching(/^Reflected 42k -> 1k observation tokens/) }),
    ]);
  });

  it('closes only the cycle a failure belongs to', async () => {
    const store = createStatusStore();
    const writer = store.writer('ses_10');

    await writer.custom(startPart('c1', 'observation'));
    await writer.custom(failedPart('other', 'observation'));

    expect(store.get('ses_10').phase).toBe('observing');
    expect(store.recent('ses_10')).toEqual([]);
  });

  it('leaves observing when the user aborted and the engine sent no end part', async () => {
    const store = createStatusStore();
    const writer = store.writer('ses_11');
    const { om, storage } = testEngine({});
    await addMessages(storage, 'ses_11', 4, 'msg');

    // An aborted blocking observation stops after its start marker (observation-strategies/base.ts:228).
    await writer.custom(startPart('c1', 'observation'));
    expect(store.get('ses_11').phase).toBe('observing');
    await emitStatus(om, 'ses_11', writer);

    expect(store.get('ses_11').phase).toBe('idle');
    // The lost cycle's end, if it ever came, changes nothing.
    await writer.custom(endPart('c1'));
    expect(store.recent('ses_11')).toEqual([]);
  });

  it('stays idle after another module sets idle, even when a stale part of the old cycle follows', async () => {
    const store = createStatusStore();
    const writer = store.writer('ses_12');

    await writer.custom(startPart('c1', 'observation'));
    store.set('ses_12', { phase: 'idle' });
    await writer.custom(endPart('c1'));
    await writer.custom(failedPart('c1', 'observation'));

    expect(store.get('ses_12').phase).toBe('idle');
    expect(store.get('ses_12').observationTokens).toBe(0);
    expect(store.recent('ses_12')).toEqual([]);
  });

  it('does not bring counters back from a buffering cycle that started before the session was cleared', async () => {
    const store = createStatusStore({ flushMs: 10 });
    const changes = listen(store);
    const { om, storage } = testEngine({});
    await addMessages(storage, 'ses_13', 10, 'msg');
    const engine = capture();
    await om.buffer({ threadId: 'ses_13', writer: engine.writer });
    const [start, end] = engine.parts;

    const writer = store.writer('ses_13');
    await writer.custom(start);
    store.activity('ses_13', { at: 1, kind: 'revert', text: 'Reverted' });
    store.reset('ses_13');
    await writer.custom(end);
    await flushed();

    expect(store.get('ses_13')).toEqual({ ...store.get('ses_new'), sessionID: 'ses_13' });
    expect(store.recent('ses_13')).toEqual([]);
    // Listeners hear the reset as a status, and never hear of the dropped entry.
    expect(changes.map(change => change.status?.bufferedChunks ?? change.activity?.kind)).toEqual([0]);

    // A cycle that starts after the reset counts again.
    await addMessages(storage, 'ses_13', 10, 'later', Date.now() + 1_000);
    expect((await om.buffer({ threadId: 'ses_13', writer })).buffered).toBe(true);
    expect(store.get('ses_13').bufferedChunks).toBe(1);
  });

  it('moves the footer of every known session to new thresholds without inventing sessions', async () => {
    const store = createStatusStore({ flushMs: 10 });
    const changes = listen(store);
    store.set('ses_14', { managed: true, messageThreshold: 60_000, observationThreshold: 40_000 });
    // Reads and an attach that ends never create a session.
    store.get('ses_unknown');
    store.recent('ses_unknown');
    store.set('ses_unknown', { attach: undefined });

    // The guard clamped this session's reflection threshold; a message change must keep it.
    store.set('ses_16', { managed: true, messageThreshold: 60_000, observationThreshold: 25_000 });
    // Memory is off for this one, so it has no thresholds to follow.
    store.set('ses_17', { managed: false, reason: 'child' });

    store.requested({ messageTokens: 80_000 });
    await flushed();

    expect(store.get('ses_14')).toMatchObject({ messageThreshold: 80_000, observationThreshold: 40_000 });
    expect(store.get('ses_16')).toMatchObject({ messageThreshold: 80_000, observationThreshold: 25_000 });
    expect(store.get('ses_17')).toMatchObject({ messageThreshold: 0, observationThreshold: 0 });
    expect(changes.map(change => change.status?.sessionID)).toEqual(['ses_14', 'ses_16', 'ses_17']);
  });

  it('sends one status event for a burst of parts and merges chunk activations into one entry', async () => {
    const { om, storage } = testEngine({});

    // Two buffering cycles over separate message batches leave two chunks.
    await addMessages(storage, 'ses_6', 6, 'a', Date.now() - 120_000);
    await om.buffer({ threadId: 'ses_6' });
    await addMessages(storage, 'ses_6', 6, 'b', Date.now() - 60_000);
    await om.buffer({ threadId: 'ses_6' });
    expect((await om.getStatus({ threadId: 'ses_6' })).bufferedChunkCount).toBe(2);

    // The retention floor keeps one chunk back per activation, so two calls activate both.
    const engine = capture();
    await om.activate({ threadId: 'ses_6', writer: engine.writer, checkThreshold: false });
    await om.activate({ threadId: 'ses_6', writer: engine.writer, checkThreshold: false });
    expect(engine.parts).toHaveLength(2);

    // The engine's parts are replayed under fake timers, so the burst does not depend on how fast
    // the machine ran the two activations.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const store = createStatusStore();
    const changes = listen(store);
    const writer = store.writer('ses_6');
    for (const part of engine.parts) await writer.custom(part);
    expect(changes).toEqual([]);
    vi.advanceTimersByTime(50);

    expect(changes.filter(change => change.status)).toHaveLength(1);
    const activity = changes.flatMap(change => (change.activity ? [change.activity] : []));
    expect(activity).toHaveLength(1);
    expect(activity[0]!.text).toMatch(/^Activated 2 observations: /);
    expect(store.recent('ses_6')).toEqual([
      { at: activity[0]!.at, kind: 'activation', role: 'observer', text: activity[0]!.text },
    ]);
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
