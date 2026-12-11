import { readFileSync } from 'node:fs';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { reportTiming } from '../../test/support/timing.js';
import {
  checkpointText,
  Conversation,
  cleanupDrivers,
  filler,
  ids,
  observations,
  startDriver,
  textOf,
} from '../../test/support/turn.js';
import type { Driver, DriverOptions } from '../../test/support/turn.js';
import type { HookMessage } from './contracts.js';
import { resourceIdOf } from './mirror.js';
import { HostModelError } from './model.js';
import { settingsOf } from './settings.js';
import { REVERT_NOTE } from './turn-engine.js';
import { PAUSE_MS } from './turn-pause.js';
import { existingMemo, noteRevert } from './turn-state.js';

// The turn driver against the plugin's real runtime: LibSQL in a temp directory, the real mirror,
// status store, settings and engine, driven through the registered `context` hook with
// hook-shaped messages over many calls. Only OpenCode and the Observer and Reflector models are
// scripted. Every call of a managed session is checked for the context invariant (see
// test/support/coverage.ts); a violation fails the test in `afterEach`.

let driver: Driver | undefined;

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  const violations = driver?.violations ?? [];
  await driver?.close();
  driver = undefined;
  expect(violations).toEqual([]);
});

afterAll(() => cleanupDrivers());

/** Starts a driver for the test; closed afterwards, after its calls were checked. */
async function start(options: DriverOptions = {}): Promise<Driver> {
  driver = await startDriver(options);
  return driver;
}

/** Whether the request has the continuation message right before message `id`. */
function continuationBefore(messages: HookMessage[], id: string): boolean {
  const index = ids(messages).indexOf(id);
  return index > 0 && textOf(messages[index - 1]).includes('<system-reminder>');
}

/** The system parts the plugin appended after OpenCode's own. */
function added(event: { system: Array<{ text: string }> }): string[] {
  return event.system.slice(1).map((part) => part.text);
}

/** The continuation message of a request, or undefined. */
function continuation(messages: HookMessage[]): HookMessage | undefined {
  return messages.find((message) => (message as { id?: string }).id === undefined && textOf(message).includes('<system-reminder>'));
}

/** The session's OM record. */
async function record(d: Driver, sessionID: string) {
  return d.runtime.engine(sessionID).getRecord(sessionID, resourceIdOf(sessionID));
}

/** The number of observation chunks the record's active observations split into. */
function chunkCount(observationsText: string | undefined): number {
  return (observationsText ?? '').split(/--- message boundary \(/).filter((chunk) => chunk.trim() !== '').length;
}

/** A deferred value, for scripted model calls that finish when the test says so. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

/**
 * A finished first turn of about 3,000 tokens, then the user's next message, then one tool step
 * whose result alone is `blocking` tokens: the next call is past the blocking threshold.
 */
function blockingSession(chat: Conversation, blocking = 9_000) {
  const old = chat.user('Explain the build.');
  const oldReply = chat.tools([{ name: 'read', output: filler('OLDREAD', 2_500) }], 'Reading the build file.');
  const oldAnswer = chat.reply(filler('OLDANSWER', 300));
  const user = chat.user('Now fix the date test.');
  return { old, oldReply, oldAnswer, user, step: () => chat.tools([{ name: 'read', output: filler('BIGREAD', blocking) }]) };
}

/** Observer calls whose prompt holds `marker`, which tells a blocking call from background buffering. */
function observerCalls(d: Driver, marker: string): number {
  return d.calls.filter((call) => call.role === 'observer' && call.prompt.includes(marker)).length;
}

describe('first call', () => {
  it('stores the user message and sends the request unchanged before anything is observed', async () => {
    const d = await start();
    const chat = new Conversation();
    const userId = chat.user('Fix the date test.');

    const event = await d.call('ses_first', chat.messages);

    expect(event.messages).toEqual(chat.messages);
    expect(event.system.map((part) => part.text)).toEqual(['OpenCode system prompt']);
    expect((await d.rows('ses_first')).map((row) => row.id)).toEqual([userId]);
    expect(d.lastStep('ses_first')).toBe(0);
    expect(d.runtime.status.get('ses_first')).toMatchObject({ managed: true, messageThreshold: 5_000 });
    expect(d.storage.get('session/ses_first')).toMatchObject({ managed: true });
    expect(d.calls).toEqual([]);
  });

  it('reports the progress part the engine emits to the status store', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Fix the date test.');
    await d.call('ses_progress', chat.messages);
    chat.tools([{ name: 'read', output: filler('READ', 1_200) }]);

    await d.call('ses_progress', chat.messages);

    const status = d.runtime.status.get('ses_progress');
    expect(status.pendingTokens).toBeGreaterThan(1_000);
    expect((await record(d, 'ses_progress'))?.pendingMessageTokens).toBe(status.pendingTokens);
  });
});

describe('tool loop', () => {
  it('numbers the steps of a turn, starts again at 0 for the next user message, and stores every row once', async () => {
    const d = await start({ messageTokens: 50_000 });
    const chat = new Conversation();
    chat.user('Fix the date test.');
    const steps: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      await d.call('ses_loop', chat.messages);
      steps.push(d.lastStep('ses_loop'));
      chat.tools([{ name: 'read', output: filler(`READ${i}`, 300) }]);
    }
    chat.user('Thanks. Also check CI.');
    await d.call('ses_loop', chat.messages);
    steps.push(d.lastStep('ses_loop'));

    expect(steps).toEqual([0, 1, 2, 3, 0]);
    const rows = await d.rows('ses_loop');
    expect(rows).toHaveLength(6);
    const times = rows.map((row) => new Date(row.createdAt).getTime());
    for (let i = 1; i < times.length; i += 1) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(2);
    // The producing model is the previous call's: OpenCode writes one assistant row per call.
    expect(rows[1]!.content.metadata).toMatchObject({ provider: 'anthropic', modelId: 'claude-sonnet' });
  });

  it('buffers in the background, activates at the next user message and keeps the system prefix stable', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Refactor the date module.');
    for (let i = 0; i < 7; i += 1) {
      await d.call('ses_buffer', chat.messages);
      await d.runtime.engine('ses_buffer').settled({ threadId: 'ses_buffer' });
      chat.tools([{ name: 'read', output: filler(`CHUNK${i}`, 900) }]);
    }
    expect(d.calls.filter((call) => call.role === 'observer').length).toBeGreaterThan(0);
    const next = chat.user('Now update the changelog.');

    const event = await d.call('ses_buffer', chat.messages);

    expect(d.lastStep('ses_buffer')).toBe(0);
    const active = (await record(d, 'ses_buffer'))?.activeObservations;
    const system = added(event);
    // The preamble with the instructions, then one part per observation chunk.
    expect(system[0]).not.toMatch(/^<observations>/);
    expect(system.slice(1)).toHaveLength(chunkCount(active));
    expect(system.slice(1).every((part) => part.startsWith('<observations>'))).toBe(true);
    expect(event.messages.length).toBeLessThan(chat.messages.length);
    expect(ids(event.messages)).toContain(next);
    const firstUnit = ids(event.messages).find((id) => id !== '-')!;
    expect(continuationBefore(event.messages, firstUnit)).toBe(true);
    expect(textOf(event.messages[0])).toContain('<current-task>');
    expect(d.calls.every((call) => call.sessionID === 'ses_buffer')).toBe(true);

    // A call that observes nothing new sends the same system parts, so the provider cache holds.
    chat.reply('Updating the changelog.');
    const again = await d.call('ses_buffer', chat.messages);
    expect(added(again)).toEqual(system);
  });
});

describe('blocking observation', () => {
  it('observes before the call returns, drops old units and keeps the current turn and its unread result', async () => {
    const d = await start();
    const chat = new Conversation();
    const session = blockingSession(chat);
    await d.call('ses_block', chat.messages);
    const unread = session.step();

    const event = await d.call('ses_block', chat.messages);

    expect(d.lastStep('ses_block')).toBe(1);
    const observed = d.calls.filter((call) => call.role === 'observer' && call.prompt.includes('BIGREAD'));
    expect(observed).toHaveLength(1);
    expect(observed[0]!.sessionID).toBe('ses_block');
    expect((await record(d, 'ses_block'))?.activeObservations).toContain('Observer note');
    const kept = ids(event.messages);
    expect(kept).not.toContain(session.old);
    expect(kept).toContain(session.user);
    expect(kept).toContain(unread);
    expect(continuationBefore(event.messages, kept.find((id) => id !== '-')!)).toBe(true);
  });

  it('blocks at a later step of a long tool loop', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Audit the repository.');
    await d.call('ses_late', chat.messages);
    chat.tools([{ name: 'read', output: filler('FIRST', 400) }]);
    await d.call('ses_late', chat.messages);
    chat.tools([{ name: 'read', output: filler('SECOND', 400) }]);
    await d.call('ses_late', chat.messages);
    const unread = chat.tools([{ name: 'read', output: filler('LATE', 9_000) }]);

    const event = await d.call('ses_late', chat.messages);

    expect(d.lastStep('ses_late')).toBe(3);
    expect(observerCalls(d, 'LATE')).toBe(1);
    expect(ids(event.messages)).toContain(unread);
  });

  it('treats an identical list as a retry: same step, one Observer call, the same request, no new rows', async () => {
    const d = await start();
    const chat = new Conversation();
    const session = blockingSession(chat);
    await d.call('ses_retry', chat.messages);
    session.step();

    const first = await d.call('ses_retry', chat.messages);
    const rowsAfterFirst = (await d.rows('ses_retry')).map((row) => row.id);
    const callsAfterFirst = d.calls.length;
    const second = await d.call('ses_retry', chat.messages);

    expect(d.lastStep('ses_retry')).toBe(1);
    expect(observerCalls(d, 'BIGREAD')).toBe(1);
    expect(d.calls).toHaveLength(callsAfterFirst);
    expect(ids(second.messages)).toEqual(ids(first.messages));
    expect(added(second)).toEqual(added(first));
    expect((await d.rows('ses_retry')).map((row) => row.id)).toEqual(rowsAfterFirst);
  });

  it('treats an identical list at step 0 as a retry of that step', async () => {
    const d = await start();
    const chat = new Conversation();
    // A first message this large would make a new session a backlog, so the session starts small.
    chat.user('Hello.');
    await d.call('ses_retry0', chat.messages);
    chat.reply('Hi.');
    const user = chat.user(filler('PASTED', 9_000));

    const first = await d.call('ses_retry0', chat.messages);
    const second = await d.call('ses_retry0', chat.messages);

    expect(d.lastStep('ses_retry0')).toBe(0);
    expect(observerCalls(d, 'PASTED')).toBe(1);
    expect(ids(first.messages)).toContain(user);
    // The request the model has not answered stays. The previous reply may leave on the retry:
    // the first attempt wrote its end marker there, and the engine's step-0 filter removes a
    // fully observed marker message.
    expect(ids(second.messages)).toContain(user);
    expect(added(second)).toEqual(added(first));
  });

  it('keeps a unit the mirror could not store, which the engine never saw', async () => {
    const d = await start();
    const chat = new Conversation();
    const session = blockingSession(chat);
    // The engine's persistence drops working-memory tool calls, so this row has no stored copy.
    const unstored = chat.tools([{ name: 'updateWorkingMemory', output: 'ok' }]);
    await d.call('ses_unstored', chat.messages);
    session.step();

    const event = await d.call('ses_unstored', chat.messages);

    expect((await d.rows('ses_unstored')).map((row) => row.id)).not.toContain(unstored);
    expect(ids(event.messages)).not.toContain(session.old);
    expect(ids(event.messages)).toContain(unstored);
  });
});

describe('reflection', () => {
  it('reflects when the observations pass the reflection threshold and sends the new generation', async () => {
    const d = await start({
      observationTokens: 1_000,
      observer: (call) => observations(filler(`FACT${call}`, 60), 12),
      reflector: () => observations('REFLECTED: the user ran three tasks on the build.', 2),
    });
    const chat = new Conversation();
    for (let turn = 0; turn < 3; turn += 1) {
      chat.user(`Task ${turn}.`);
      await d.call('ses_reflect', chat.messages);
      chat.tools([{ name: 'read', output: filler(`TURN${turn}`, 8_000) }]);
      await d.call('ses_reflect', chat.messages);
      chat.reply(`Done with task ${turn}.`);
    }
    await d.runtime.engine('ses_reflect').settled({ threadId: 'ses_reflect' });
    chat.user('Next task.');
    const event = await d.call('ses_reflect', chat.messages);

    expect(d.calls.some((call) => call.role === 'reflector')).toBe(true);
    const current = await record(d, 'ses_reflect');
    expect(current?.generationCount).toBeGreaterThan(0);
    expect(added(event).join('\n')).toContain('REFLECTED');
    expect(added(event).slice(1)).toHaveLength(chunkCount(current?.activeObservations));
    expect(d.calls.every((call) => call.sessionID === 'ses_reflect')).toBe(true);
  });
});

describe('failures', () => {
  it('filters by the saved observations when the Observer throws a plain error, and says so', async () => {
    const d = await start({
      // A cause that ends in a period, which the status sentence must not double.
      observer: (call) => (call === 0 ? observations('First observation of the build.') : new Error('boom.')),
    });
    const chat = new Conversation();
    const session = blockingSession(chat);
    await d.call('ses_fail', chat.messages);
    session.step();
    await d.call('ses_fail', chat.messages);
    chat.reply('The build works.');
    const user = chat.user('Second task.');
    await d.call('ses_fail', chat.messages);
    chat.tools([{ name: 'read', output: filler('SECONDBIG', 9_000) }]);

    const event = await d.call('ses_fail', chat.messages);

    expect(d.runtime.status.get('ses_fail').lastError?.message).toBe(
      'Memory could not update before this request, so it used the saved observations. Cause: boom. Details are in the server log.',
    );
    expect(ids(event.messages)).not.toContain(session.old);
    expect(ids(event.messages)).toContain(user);
    expect(added(event).join('\n')).toContain('First observation of the build.');
  });

  it('goes on without observing when the Observer fails like a provider, and reports the failure', async () => {
    const d = await start({ observer: () => new HostModelError('observer', 'Invalid API key', { status: 401 }) });
    const chat = new Conversation();
    const session = blockingSession(chat);
    await d.call('ses_provider', chat.messages);
    session.step();

    const event = await d.call('ses_provider', chat.messages);

    expect((await record(d, 'ses_provider'))?.activeObservations ?? '').toBe('');
    expect(event.messages).toEqual(chat.messages);
    expect(d.runtime.status.get('ses_provider').lastError?.message).toContain('Invalid API key');
  });

  it('stops blocking for five minutes after the Observer fails for good, then tries again', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-11T09:00:00Z') });
    let down = true;
    const d = await start({
      observer: () =>
        down ? new HostModelError('observer', 'Invalid API key', { status: 401 }) : observations('The outage is over.'),
    });
    // The session's pinned zone, so the time in the message does not depend on the machine.
    d.storage.set('session/ses_pause', { managed: true, timeZone: 'UTC' });
    const chat = new Conversation();
    const session = blockingSession(chat);
    await d.call('ses_pause', chat.messages);
    session.step();

    await d.call('ses_pause', chat.messages);
    expect(observerCalls(d, 'BIGREAD')).toBe(1);
    expect(d.runtime.status.get('ses_pause').lastError?.message).toBe(
      "Memory is paused until 9:05 AM UTC because the Observer model failed (Invalid API key: HTTP 401). Check that model's provider settings and key; memory tries again after that time.",
    );

    // Inside the pause the failed messages are still pending past the blocking threshold, but no
    // step calls the model.
    vi.setSystemTime(new Date('2026-12-11T09:03:00Z'));
    chat.tools([{ name: 'read', output: filler('PAUSED', 300) }]);
    const before = d.calls.length;
    const paused = await d.call('ses_pause', chat.messages);
    expect(d.calls).toHaveLength(before);
    expect(ids(paused.messages)).toEqual(ids(chat.messages));
    expect(d.runtime.status.get('ses_pause').lastError?.message).toContain('paused until 9:05 AM UTC');

    down = false;
    vi.setSystemTime(new Date('2026-12-11T09:06:00Z'));
    chat.tools([{ name: 'read', output: filler('AFTER', 300) }]);
    const after = await d.call('ses_pause', chat.messages);
    // The first blocking attempt after the pause observes the messages the failed one could not.
    expect(d.calls.slice(before).some((call) => call.role === 'observer' && call.prompt.includes('BIGREAD'))).toBe(true);
    expect(added(after).join('\n')).toContain('The outage is over.');
    expect(d.runtime.status.get('ses_pause').lastError).toBeUndefined();
  });

  it('activates buffered observations during a pause without calling the model', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Refactor the date module.');
    for (let i = 0; i < 4; i += 1) {
      await d.call('ses_pauseact', chat.messages);
      await d.runtime.engine('ses_pauseact').settled({ threadId: 'ses_pauseact' });
      chat.tools([{ name: 'read', output: filler(`CHUNK${i}`, 900) }]);
    }
    await d.call('ses_pauseact', chat.messages);
    await d.runtime.engine('ses_pauseact').settled({ threadId: 'ses_pauseact' });
    expect((await record(d, 'ses_pauseact'))?.bufferedObservationChunks?.length ?? 0).toBeGreaterThan(0);
    // As if a blocking call had just failed for good.
    existingMemo(d.runtime, 'ses_pauseact')!.pausedUntil = Date.now() + PAUSE_MS;
    chat.tools([{ name: 'read', output: filler('BIG', 9_000) }]);
    const before = d.calls.length;

    const event = await d.call('ses_pauseact', chat.messages);

    expect(d.calls).toHaveLength(before);
    const current = await record(d, 'ses_pauseact');
    expect(current?.activeObservations).toContain('Observer note');
    expect(current?.bufferedObservationChunks ?? []).toHaveLength(0);
    expect(d.runtime.status.recent('ses_pauseact').some((entry) => entry.kind === 'activation')).toBe(true);
    expect(added(event).length).toBeGreaterThan(1);
  });

  it('leaves the request unchanged when saving a step fails', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Fix the date test.');
    await d.call('ses_storage', chat.messages);
    chat.tools([{ name: 'read', output: filler('READ', 400) }]);
    const storage = d.runtime.engine('ses_storage').getStorage();
    const save = storage.saveMessages.bind(storage);
    // Fail only re-saves of stored rows, which the step's drain makes; the mirror only inserts.
    vi.spyOn(storage, 'saveMessages').mockImplementation(async (input) => {
      const stored = new Set((await d.rows('ses_storage')).map((row) => row.id));
      if (input.messages.every((message) => stored.has(message.id))) throw new Error('disk full');
      return save(input);
    });

    const event = await d.call('ses_storage', chat.messages);

    expect(d.runtime.status.get('ses_storage').lastError?.message).toContain('Cause: disk full.');
    expect(event.messages).toEqual(chat.messages);
  });

  it('returns the request untouched when the session is interrupted during a blocking observation', async () => {
    const release = deferred<string>();
    const d = await start({ observer: () => release.promise });
    const chat = new Conversation();
    const session = blockingSession(chat);
    await d.call('ses_abort', chat.messages);
    session.step();

    const pending = d.call('ses_abort', chat.messages, { unchecked: true });
    await vi.waitFor(() => expect(d.calls.some((call) => call.role === 'observer')).toBe(true), { timeout: 10_000 });
    await d.emit('session.execution.interrupted', 'ses_abort');
    const event = await pending;
    release.resolve(observations('Too late.'));

    expect(event.messages).toEqual(chat.messages);
    expect(added(event)).toEqual([]);
    expect(d.runtime.status.get('ses_abort').lastError).toBeUndefined();
    expect(d.runtime.session('ses_abort').abort.signal.aborted).toBe(false);
  });

  it('leaves the request untouched when the session was aborted before the call', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Fix the date test.');
    await d.call('ses_preabort', chat.messages);
    chat.tools([{ name: 'read', output: filler('READ', 400) }]);
    d.runtime.session('ses_preabort').abort.abort();

    const event = await d.call('ses_preabort', chat.messages, { unchecked: true });

    expect(event.messages).toEqual(chat.messages);
    expect(added(event)).toEqual([]);
    expect(d.runtime.status.get('ses_preabort').lastError).toBeUndefined();
  });
});

describe('thresholds', () => {
  it('applies a /memory threshold change on the next call', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Fix the date test.');
    await d.call('ses_settings', chat.messages);
    const before = d.runtime.engine('ses_settings');

    await settingsOf(d.runtime).set(d.ctx.storage, { messageTokens: 8_000 });
    chat.reply('On it.');
    await d.call('ses_settings', chat.messages);

    expect(d.runtime.session('ses_settings').thresholds?.messageTokens).toBe(8_000);
    expect(d.runtime.engine('ses_settings')).not.toBe(before);
    expect(d.runtime.status.get('ses_settings').messageThreshold).toBe(8_000);
  });

  it('keeps a buffer that was in flight when another engine took over after a threshold change', async () => {
    const release = deferred<string>();
    let buffered = 0;
    const d = await start({
      observer: (call) => (call === 0 ? release.promise.then(() => observations(`Buffered ${(buffered += 1)}.`)) : observations(`Note ${call}.`)),
    });
    const chat = new Conversation();
    chat.user('Refactor the date module.');
    await d.call('ses_swap', chat.messages);
    chat.tools([{ name: 'read', output: filler('CHUNK', 1_500) }]);
    await d.call('ses_swap', chat.messages);
    await vi.waitFor(() => expect(d.calls.some((call) => call.role === 'observer')).toBe(true), { timeout: 10_000 });
    const old = d.runtime.engine('ses_swap');

    await settingsOf(d.runtime).set(d.ctx.storage, { messageTokens: 8_000 });
    chat.tools([{ name: 'read', output: filler('MORE', 400) }]);
    await d.call('ses_swap', chat.messages);
    expect(d.runtime.engine('ses_swap')).not.toBe(old);
    release.resolve('');
    await old.settled({ threadId: 'ses_swap' });

    const stored = await record(d, 'ses_swap');
    expect((stored?.bufferedObservationChunks?.length ?? 0) + (stored?.activeObservations ? 1 : 0)).toBeGreaterThan(0);
    chat.user('Next.');
    await d.call('ses_swap', chat.messages);
  });

  // The default thresholds (60,000 and 40,000) against three windows. The budget is the
  // compaction ceiling less one step of 22k and 30k of system and tools, over 1.15 for the
  // estimators; the blocking points take 1.5 x the message threshold plus 1.1 x the reflection one.
  it.each([
    // 1M: ceiling 850k, budget 693,913; 134,000 fits.
    [1_000_000, { messageTokens: 60_000, observationTokens: 40_000 }],
    // 200k: ceiling 170k, budget 102,609; the message threshold alone falls to (102,609 - 44,000) / 1.5.
    [200_000, { messageTokens: 39_072, observationTokens: 40_000 }],
    // 128k: ceiling 108,800, budget 49,391; even 30,000 does not fit, so both scale by
    // 49,391 / 89,000 from 30,000 and 40,000.
    [128_000, { messageTokens: 16_648, observationTokens: 22_198 }],
  ])('fits the default thresholds to a %i-token window', async (window, expected) => {
    const d = await start({ messageTokens: 60_000, observationTokens: 40_000, contextWindow: window });
    const chat = new Conversation();
    chat.user('Fix the date test.');
    await d.call('ses_guard', chat.messages);

    expect(d.runtime.session('ses_guard').thresholds).toEqual(expected);
    expect(d.runtime.status.get('ses_guard')).toMatchObject({
      messageThreshold: expected.messageTokens,
      observationThreshold: expected.observationTokens,
    });
  });

  it('turns memory off with a reason while the model window is too small, and back on with a larger model', async () => {
    const d = await start({ contextWindow: 40_000, models: { 'claude-large': 1_000_000 } });
    const chat = new Conversation();
    chat.user('Fix the date test.');

    const event = await d.call('ses_tiny', chat.messages, { unchecked: true });

    expect(event.messages).toEqual(chat.messages);
    expect(await d.rows('ses_tiny')).toEqual([]);
    expect(d.runtime.status.get('ses_tiny')).toMatchObject({ managed: false, reason: 'error' });
    expect(d.runtime.status.get('ses_tiny').lastError?.message).toContain('too small for memory');

    await d.call('ses_tiny', chat.messages, { model: { providerID: 'anthropic', id: 'claude-large' } as never });

    expect(d.runtime.status.get('ses_tiny')).toMatchObject({ managed: true });
    expect(d.runtime.status.get('ses_tiny').lastError).toBeUndefined();
    expect(d.runtime.status.get('ses_tiny').reason).toBeUndefined();
  });
});

describe('unmanaged sessions', () => {
  it('leaves a child session alone', async () => {
    const d = await start({ parents: { ses_child: 'ses_parent' } });
    const chat = new Conversation();
    chat.user('Search the repository.');

    const event = await d.call('ses_child', chat.messages);

    expect(event.messages).toEqual(chat.messages);
    expect(await d.rows('ses_child')).toEqual([]);
    expect(d.runtime.status.get('ses_child')).toMatchObject({ managed: false, reason: 'child' });
  });

  it('leaves a session that already holds more than a blocking threshold of history to /memory attach', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Old work.');
    chat.tools([{ name: 'read', output: filler('BACKLOG', 9_000) }]);
    chat.user('Continue.');

    const event = await d.call('ses_backlog', chat.messages);
    const again = await d.call('ses_backlog', chat.messages);

    expect(event.messages).toEqual(chat.messages);
    expect(again.messages).toEqual(chat.messages);
    expect(await d.rows('ses_backlog')).toEqual([]);
    expect(d.runtime.status.get('ses_backlog')).toMatchObject({ managed: false, reason: 'backlog' });
    expect(d.storage.get('session/ses_backlog')).toMatchObject({ managed: false, reason: 'backlog' });
  });

  it('stops a backlog attach on interrupt, although the session is not managed yet', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Old work.');
    chat.tools([{ name: 'read', output: filler('BACKLOG', 9_000) }]);
    await d.call('ses_attach', chat.messages);
    const attaching = d.runtime.session('ses_attach').abort.signal;

    await d.emit('session.execution.interrupted', 'ses_attach');

    expect(attaching.aborted).toBe(true);
    expect(d.runtime.session('ses_attach').abort.signal.aborted).toBe(false);
  });

  it('leaves every session alone when the options turn memory off', async () => {
    const d = await start({ enabled: false });
    const chat = new Conversation();
    chat.user('Fix it.');
    const event = await d.call('ses_off', chat.messages);
    expect(event.messages).toEqual(chat.messages);
    expect(d.runtime.status.get('ses_off')).toMatchObject({ managed: false, reason: 'disabled' });
  });
});

describe('restart', () => {
  it('continues a turn at step 1 after a restart, and starts a new one at step 0', async () => {
    const first = await startDriver();
    const chat = new Conversation();
    chat.user('Refactor the parser.');
    await first.call('ses_restart', chat.messages);
    chat.tools([{ name: 'read', output: filler('PARSER', 600) }]);
    await first.call('ses_restart', chat.messages);
    expect(first.violations).toEqual([]);
    await first.close();

    const d = await start({ restartOf: first });
    const unread = chat.tools([{ name: 'read', output: filler('LEXER', 600) }]);
    const event = await d.call('ses_restart', chat.messages);
    expect(d.lastStep('ses_restart')).toBe(1);
    expect(ids(event.messages)).toContain(unread);

    chat.reply('Done.');
    chat.user('Next file.');
    await d.call('ses_restart', chat.messages);
    expect(d.lastStep('ses_restart')).toBe(0);
  });
});

describe('host history', () => {
  it('still observes units that an OpenCode compaction took out of the hook view', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Map the build.');
    await d.call('ses_compacted', chat.messages);
    // Under one buffer interval, so no background call observes it while it is still in view.
    chat.tools([{ name: 'read', output: filler('HIDDEN', 700) }]);
    await d.call('ses_compacted', chat.messages);

    // OpenCode's next request starts at its checkpoint; the rows before it are only text now.
    const after = new Conversation();
    after.id();
    after.id();
    after.id();
    after.user(checkpointText('Earlier work.', '[User]: Map the build.'), {
      keepID: 'msg_0001',
      recent: '[User]: Map the build.',
    });
    after.user('Continue mapping.');
    await d.call('ses_compacted', after.messages);
    after.tools([{ name: 'read', output: filler('VISIBLE', 9_000) }]);
    await d.call('ses_compacted', after.messages);

    const observer = d.calls.filter((call) => call.role === 'observer');
    expect(observer).toHaveLength(1);
    // The Observer prompt cuts long tool output in the middle, so rows are found by their opening words.
    expect(observer[0]!.prompt).toContain('Map the build.');
    expect(observer[0]!.prompt).toContain('HIDDEN hidden0');
    expect(observer[0]!.prompt).toContain('VISIBLE visible0');
  });

  it.each(['after-compaction', 'overflow-retry'])('sends the recorded %s request whole to a new session', async (name) => {
    const d = await start();
    const recorded = JSON.parse(
      readFileSync(new URL(`../../test/fixtures/context/${name}.json`, import.meta.url), 'utf8'),
    ) as Array<{ messages: HookMessage[] }>;
    const view = recorded.at(-1)!.messages;

    const event = await d.call(`ses_${name}`, view);

    // Nothing is observed yet, so nothing leaves; the checkpoint stays as a user unit.
    expect(event.messages).toEqual(view);
    expect(textOf(event.messages[0])).toContain('<conversation-checkpoint>');
    expect((await d.rows(`ses_${name}`)).map((row) => row.id)).toEqual(ids(view).filter((id) => id !== '-'));
  });

  it("drops a checkpoint the plugin wrote once what it stands in for is observed, and keeps OpenCode's own", async () => {
    const d = await start();
    const chat = new Conversation();
    const session = blockingSession(chat);
    await d.call('ses_checkpoint', chat.messages);
    session.step();
    // No reply row follows, so the reply to this request did not complete: OpenCode compacted
    // instead, and the checkpoints arrive with the next prompt.
    await d.call('ses_checkpoint', chat.messages, { unanswered: true });
    const covered = chat.user('Summary of earlier work.', { 'mastra-om': { cursor: 1 } });
    // OpenCode's own summary may be the only trace of history the plugin never saw.
    const current = chat.user(checkpointText('Earlier work.', '[User]: Now fix the date test.'), {
      keepID: session.user,
      recent: '[User]: Now fix the date test.',
    });
    const next = chat.user('Next task.');

    // New to this call, so live: it stays while the model has not read it.
    const first = await d.call('ses_checkpoint', chat.messages);
    expect(ids(first.messages)).toContain(covered);
    chat.tools([{ name: 'read', output: 'task list' }]);
    const event = await d.call('ses_checkpoint', chat.messages);

    expect(ids(event.messages)).not.toContain(covered);
    expect(ids(event.messages)).toContain(current);
    expect(ids(event.messages)).toContain(next);
  });

  it('places the same temporal reminder before a user message that came after a pause, on every step', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-11T09:00:00Z') });
    const d = await start({ messageTokens: 50_000 });
    const chat = new Conversation();
    chat.user('Start the migration.');
    await d.call('ses_gap', chat.messages);
    chat.tools([{ name: 'shell', output: 'migration started' }]);
    // The step that sees the reply mirrors it at the time of the turn, as the idle hook does.
    await d.call('ses_gap', chat.messages);
    chat.reply('Started.');
    await d.call('ses_gap', chat.messages);
    vi.setSystemTime(new Date('2026-12-11T11:30:00Z'));
    const later = chat.user('Is it done?');

    const first = await d.call('ses_gap', chat.messages);
    chat.tools([{ name: 'read', output: 'migration log' }]);
    const second = await d.call('ses_gap', chat.messages);

    const reminderOf = (messages: HookMessage[]) => textOf(messages[ids(messages).indexOf(later) - 1]);
    // The mirror spaces rows by 2 ms, so the gap is a hair under two and a half hours.
    expect(reminderOf(first.messages)).toContain('2 hours 29 minutes later');
    expect(reminderOf(first.messages)).toContain('12/11/2026');
    expect(reminderOf(second.messages)).toBe(reminderOf(first.messages));
    expect(ids(first.messages)[0]).not.toBe('-');
  });
});

describe('revert note', () => {
  it('warns about observations of undone work until memory is cleared', async () => {
    const d = await start();
    const chat = new Conversation();
    const session = blockingSession(chat);
    await d.call('ses_revert', chat.messages);
    session.step();
    await d.call('ses_revert', chat.messages);

    await noteRevert(d.runtime, 'ses_revert', d.ctx.storage, Date.now());
    chat.reply('Reverted.');
    chat.user('Continue from there.');
    const event = await d.call('ses_revert', chat.messages);

    expect(textOf(continuation(event.messages))).toContain(REVERT_NOTE);
    expect(d.storage.get('session/ses_revert')).toMatchObject({ revertedAt: expect.any(Number) });

    await d.runtime.clearSession('ses_revert');
    chat.user('Start over.');
    const cleared = await d.call('ses_revert', chat.messages);
    expect(textOf(continuation(cleared.messages))).not.toContain(REVERT_NOTE);
    expect(d.storage.get('session/ses_revert')).not.toHaveProperty('revertedAt');
  });

  it('drops the note once a reflection newer than the revert rewrote the observations', async () => {
    const d = await start({
      observationTokens: 1_000,
      observer: (call) => observations(filler(`FACT${call}`, 60), 12),
      reflector: () => observations('REFLECTED after the revert.', 2),
    });
    const chat = new Conversation();
    chat.user('Task 0.');
    await d.call('ses_reflectrevert', chat.messages);
    chat.tools([{ name: 'read', output: filler('TURN0', 8_000) }]);
    await d.call('ses_reflectrevert', chat.messages);
    await noteRevert(d.runtime, 'ses_reflectrevert', d.ctx.storage, Date.now());
    for (let turn = 1; turn < 3; turn += 1) {
      chat.reply(`Done with task ${turn - 1}.`);
      chat.user(`Task ${turn}.`);
      await d.call('ses_reflectrevert', chat.messages);
      chat.tools([{ name: 'read', output: filler(`TURN${turn}`, 8_000) }]);
      await d.call('ses_reflectrevert', chat.messages);
    }
    await d.runtime.engine('ses_reflectrevert').settled({ threadId: 'ses_reflectrevert' });
    chat.reply('Done.');
    chat.user('Next.');

    const event = await d.call('ses_reflectrevert', chat.messages);

    expect((await record(d, 'ses_reflectrevert'))?.originType).toBe('reflection');
    expect(textOf(continuation(event.messages))).not.toContain(REVERT_NOTE);
    expect(d.storage.get('session/ses_reflectrevert')).not.toHaveProperty('revertedAt');
  });
});

describe('session end', () => {
  it('starts over after /memory clear: the next call decides again and mirrors the history anew', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Fix it.');
    await d.call('ses_cleared', chat.messages);

    await d.runtime.clearSession('ses_cleared');
    chat.reply('Fixed.');
    await d.call('ses_cleared', chat.messages);

    expect(d.runtime.session('ses_cleared').managed.value).toBe(true);
    expect(d.runtime.status.get('ses_cleared').managed).toBe(true);
    expect((await d.rows('ses_cleared')).map((row) => row.id)).toEqual(ids(chat.messages));
  });

  it('after /memory clear, a session with a long history is left to /memory attach', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Map the repository.');
    await d.call('ses_long', chat.messages);
    for (let i = 0; i < 6; i += 1) {
      chat.tools([{ name: 'read', output: filler(`LONG${i}`, 1_500) }]);
      await d.call('ses_long', chat.messages);
    }

    await d.runtime.clearSession('ses_long');
    chat.user('Continue.');
    const event = await d.call('ses_long', chat.messages);

    expect(event.messages).toEqual(chat.messages);
    expect(d.runtime.status.get('ses_long')).toMatchObject({ managed: false, reason: 'backlog' });
    expect(d.storage.get('session/ses_long')).toMatchObject({ managed: false, reason: 'backlog' });
    expect(await d.rows('ses_long')).toEqual([]);
  });

  it('removes the observations, rows and flags of a deleted session', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Fix it.');
    await d.call('ses_deleted', chat.messages);

    await d.emit('session.deleted', 'ses_deleted');

    expect(await d.rows('ses_deleted')).toEqual([]);
    expect(d.storage.get('session/ses_deleted')).toBeUndefined();
    expect(await record(d, 'ses_deleted')).toBeNull();
  });

  it('waits for buffering in flight before it closes the database', async () => {
    const release = deferred<string>();
    const d = await start({ observer: () => release.promise });
    const chat = new Conversation();
    chat.user('Refactor the date module.');
    await d.call('ses_dispose', chat.messages);
    chat.tools([{ name: 'read', output: filler('CHUNK', 1_500) }]);
    await d.call('ses_dispose', chat.messages);
    await vi.waitFor(() => expect(d.calls.filter((call) => call.role === 'observer')).toHaveLength(1), {
      timeout: 10_000,
    });

    // Released as soon as dispose starts: a dispose that did not wait would close the database
    // before the buffered chunk is written.
    const disposing = d.runtime.dispose();
    release.resolve(observations('Written before the database closed.'));
    await disposing;
    driver = undefined;
    const reopened = await start({ restartOf: d });
    expect((await record(reopened, 'ses_dispose'))?.bufferedObservationChunks?.length ?? 0).toBeGreaterThan(0);
  });
});

/** A session of 1,500 questions and answers plus one more question: 3,001 units. */
function longSession(): Conversation {
  const chat = new Conversation();
  for (let i = 0; i < 1_500; i += 1) {
    chat.user(`Question ${i} about module ${i % 37}.`);
    chat.reply(`Answer ${i}: module ${i % 37} exports ${i % 11} functions.`);
  }
  chat.user('One more question.');
  return chat;
}

/** The time of three tool steps on top of `chat`, in ms each. */
async function timeSteps(d: Driver, sessionID: string, chat: Conversation): Promise<number[]> {
  const times: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    chat.tools([{ name: 'read', output: `file ${i}` }]);
    const started = performance.now();
    await d.call(sessionID, chat.messages, { unchecked: true });
    times.push(performance.now() - started);
  }
  return times;
}

describe('hot path', () => {
  it('handles a session of 3,000 units with nothing observed', async () => {
    // A window and thresholds large enough that the whole session stays unobserved and managed.
    const d = await start({ messageTokens: 1_000_000, observationTokens: 1_000_000, contextWindow: 10_000_000 });
    const chat = longSession();
    await d.call('ses_large', chat.messages, { unchecked: true });
    expect(d.runtime.status.get('ses_large').managed).toBe(true);
    expect(await d.rows('ses_large')).toHaveLength(3_001);

    const times = await timeSteps(d, 'ses_large', chat);
    reportTiming(`[hot path] 3,000 units, none observed: ${times.map((ms) => `${ms.toFixed(0)} ms`).join(', ')} per call`);
    expect(Math.max(...times)).toBeLessThan(5_000);
  });

  it('handles a session of 3,000 units that is mostly observed', async () => {
    const d = await start();
    // Managed from the start: a stored decision wins over the backlog rule, so the first call
    // observes the whole history at once.
    d.storage.set('session/ses_observed', { managed: true, timeZone: 'UTC' });
    const chat = longSession();
    await d.call('ses_observed', chat.messages, { unchecked: true });
    expect((await record(d, 'ses_observed'))?.activeObservations).toBeTruthy();

    const times = await timeSteps(d, 'ses_observed', chat);
    reportTiming(`[hot path] 3,000 units, mostly observed: ${times.map((ms) => `${ms.toFixed(0)} ms`).join(', ')} per call`);
    expect(Math.max(...times)).toBeLessThan(5_000);
  });
});
