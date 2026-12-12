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
import { REVERT_NOTE } from './turn-engine.js';
import { noteRevert } from './turn-state.js';

// The turn driver over the real runtime and LibSQL; every managed call is checked for the context
// invariant (test/support/coverage.ts) and a violation fails the test in `afterEach`.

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

async function start(options: DriverOptions = {}): Promise<Driver> {
  driver = await startDriver(options);
  return driver;
}

/** The system parts the plugin appended after OpenCode's own. */
function added(event: { system: Array<{ text: string }> }): string[] {
  return event.system.slice(1).map(part => part.text);
}

function continuation(messages: HookMessage[]): HookMessage | undefined {
  return messages.find(
    message => (message as { id?: string }).id === undefined && textOf(message).includes('<system-reminder>'),
  );
}

async function record(d: Driver, sessionID: string) {
  return d.runtime.engine(sessionID).getRecord(sessionID, resourceIdOf(sessionID));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => (resolve = done));
  return { promise, resolve };
}

/**
 * A finished first turn of about 3,000 tokens, then the user's next message, then one tool step
 * whose result alone is `blocking` tokens: the next call is past the blocking threshold.
 */
function blockingSession(chat: Conversation, blocking = 9_000) {
  const old = chat.user('Explain the build.');
  chat.tools([{ name: 'read', output: filler('OLDREAD', 2_500) }], 'Reading the build file.');
  chat.reply(filler('OLDANSWER', 300));
  const user = chat.user('Now fix the date test.');
  return { old, user, step: () => chat.tools([{ name: 'read', output: filler('BIGREAD', blocking) }]) };
}

function observerCalls(d: Driver, marker: string): number {
  return d.calls.filter(call => call.role === 'observer' && call.prompt.includes(marker)).length;
}

describe('blocking observation', () => {
  it('treats an identical list as a retry: same step, one Observer call, the same request, no new rows', async () => {
    const d = await start();
    const chat = new Conversation();
    const session = blockingSession(chat);
    await d.call('ses_retry', chat.messages);
    session.step();

    const first = await d.call('ses_retry', chat.messages);
    const rowsAfterFirst = (await d.rows('ses_retry')).map(row => row.id);
    const callsAfterFirst = d.calls.length;
    const second = await d.call('ses_retry', chat.messages);

    expect(d.lastStep('ses_retry')).toBe(1);
    expect(observerCalls(d, 'BIGREAD')).toBe(1);
    expect(d.calls).toHaveLength(callsAfterFirst);
    expect(ids(second.messages)).toEqual(ids(first.messages));
    expect(added(second)).toEqual(added(first));
    expect((await d.rows('ses_retry')).map(row => row.id)).toEqual(rowsAfterFirst);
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

    expect((await d.rows('ses_unstored')).map(row => row.id)).not.toContain(unstored);
    expect(ids(event.messages)).not.toContain(session.old);
    expect(ids(event.messages)).toContain(unstored);
  });
});

describe('failures', () => {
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
    expect(d.calls.slice(before).some(call => call.role === 'observer' && call.prompt.includes('BIGREAD'))).toBe(true);
    expect(added(after).join('\n')).toContain('The outage is over.');
    expect(d.runtime.status.get('ses_pause').lastError).toBeUndefined();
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
    vi.spyOn(storage, 'saveMessages').mockImplementation(async input => {
      const stored = new Set((await d.rows('ses_storage')).map(row => row.id));
      if (input.messages.every(message => stored.has(message.id))) throw new Error('disk full');
      return save(input);
    });

    const event = await d.call('ses_storage', chat.messages);

    expect(d.runtime.status.get('ses_storage').lastError?.message).toContain('Cause: disk full.');
    expect(event.messages).toEqual(chat.messages);
  });
});

describe('thresholds', () => {
  // Default thresholds 60,000 and 40,000. Budget: compaction ceiling less a 22k step and 30k of
  // system and tools, over 1.15; blocking needs 1.5 x messages plus 1.1 x reflection.
  it.each([
    // Budget 693,913: 134,000 fits.
    [1_000_000, { messageTokens: 60_000, observationTokens: 40_000 }],
    // Budget 102,609: messages fall to (102,609 - 44,000) / 1.5.
    [200_000, { messageTokens: 39_072, observationTokens: 40_000 }],
    // Budget 49,391: even 30,000 does not fit, so both scale by 49,391 / 89,000 from 30,000 and 40,000.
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

describe('sessions', () => {
  it('leaves a child session alone', async () => {
    const d = await start({ parents: { ses_child: 'ses_parent' } });
    const chat = new Conversation();
    chat.user('Search the repository.');

    const event = await d.call('ses_child', chat.messages);

    expect(event.messages).toEqual(chat.messages);
    expect(await d.rows('ses_child')).toEqual([]);
    expect(d.runtime.status.get('ses_child')).toMatchObject({ managed: false, reason: 'child' });
  });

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
    await vi.waitFor(() => expect(d.calls.filter(call => call.role === 'observer')).toHaveLength(1), {
      timeout: 10_000,
    });

    // Released once dispose started: a dispose that did not wait would close the database first.
    const disposing = d.runtime.dispose();
    release.resolve(observations('Written before the database closed.'));
    await disposing;
    driver = undefined;
    const reopened = await start({ restartOf: d });
    expect((await record(reopened, 'ses_dispose'))?.bufferedObservationChunks?.length ?? 0).toBeGreaterThan(0);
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

    const observer = d.calls.filter(call => call.role === 'observer');
    expect(observer).toHaveLength(1);
    // The Observer prompt cuts long tool output in the middle, so rows are found by their opening words.
    expect(observer[0]!.prompt).toContain('Map the build.');
    expect(observer[0]!.prompt).toContain('HIDDEN hidden0');
    expect(observer[0]!.prompt).toContain('VISIBLE visible0');
  });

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
});

describe('hot path', () => {
  it('handles a session of 3,000 units with nothing observed', async () => {
    const d = await start({ messageTokens: 1_000_000, observationTokens: 1_000_000, contextWindow: 10_000_000 });
    const chat = new Conversation();
    for (let i = 0; i < 1_500; i += 1) {
      chat.user(`Question ${i} about module ${i % 37}.`);
      chat.reply(`Answer ${i}: module ${i % 37} exports ${i % 11} functions.`);
    }
    chat.user('One more question.');
    await d.call('ses_large', chat.messages, { unchecked: true });
    expect(d.runtime.status.get('ses_large').managed).toBe(true);
    expect(await d.rows('ses_large')).toHaveLength(3_001);

    const times: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      chat.tools([{ name: 'read', output: `file ${i}` }]);
      const started = performance.now();
      await d.call('ses_large', chat.messages, { unchecked: true });
      times.push(performance.now() - started);
    }
    reportTiming(
      `[hot path] 3,000 units, none observed: ${times.map(ms => `${ms.toFixed(0)} ms`).join(', ')} per call`,
    );
    expect(Math.max(...times)).toBeLessThan(5_000);
  });
});
