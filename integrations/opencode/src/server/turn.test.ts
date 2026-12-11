import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Conversation,
  filler,
  ids,
  invalidRequest,
  observations,
  startDriver,
  textOf,
} from '../../test/support/turn.js';
import type { Driver, DriverOptions } from '../../test/support/turn.js';
import type { HookMessage } from './contracts.js';
import { resourceIdOf } from './mirror.js';
import { HostModelError } from './model.js';
import { settingsOf } from './settings.js';

// The turn driver against the plugin's real runtime: LibSQL in a temp directory, the real mirror,
// status store, settings and engine, driven through the registered `context` hook with
// hook-shaped messages over many calls. Only OpenCode and the Observer and Reflector models are
// scripted.

let driver: Driver | undefined;

afterEach(async () => {
  vi.useRealTimers();
  await driver?.close();
  driver = undefined;
});

/** Starts a driver for the test; closed afterwards. */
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

/** The session's OM record. */
async function record(d: Driver, sessionID: string) {
  return d.runtime.engine(sessionID).getRecord(sessionID, resourceIdOf(sessionID));
}

/**
 * A finished first turn of about `tokens` tokens, then the user's next message, then one tool step
 * whose result alone is `blocking` tokens: the next call is past the blocking threshold.
 */
function blockingSession(chat: Conversation, blocking = 9_000) {
  const old = chat.user('Explain the build.');
  const oldReply = chat.tools([{ name: 'read', output: filler('OLDREAD', 2_500) }], 'Reading the build file.');
  const oldAnswer = chat.reply(filler('OLDANSWER', 300));
  const user = chat.user('Now fix the date test.');
  return { old, oldReply, oldAnswer, user, step: () => chat.tools([{ name: 'read', output: filler('BIGREAD', blocking) }]) };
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
});

describe('tool loop', () => {
  it('numbers the steps of a turn, starts again at 0 for the next user message, and stores every row once', async () => {
    const d = await start({ messageTokens: 50_000 });
    const chat = new Conversation();
    chat.user('Fix the date test.');
    const steps: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      await d.call('ses_loop', chat.messages);
      steps.push(d.lastStep('ses_loop')!);
      chat.tools([{ name: 'read', output: filler(`READ${i}`, 300) }]);
    }
    chat.user('Thanks. Also check CI.');
    await d.call('ses_loop', chat.messages);
    steps.push(d.lastStep('ses_loop')!);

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
    const system = added(event);
    expect(system.length).toBeGreaterThanOrEqual(2);
    expect(system.slice(1).every((part) => part.startsWith('<observations>'))).toBe(true);
    expect(event.messages.length).toBeLessThan(chat.messages.length);
    expect(ids(event.messages)).toContain(next);
    const firstUnit = ids(event.messages).find((id) => id !== '-')!;
    expect(continuationBefore(event.messages, firstUnit)).toBe(true);
    expect(textOf(event.messages[0])).toContain('<current-task>');
    expect(invalidRequest(event.messages)).toEqual([]);
    expect(d.calls.every((call) => call.sessionID === 'ses_buffer')).toBe(true);

    // A call that observes nothing new sends the same system parts, so the provider cache holds.
    chat.reply('Updating the changelog.');
    const again = await d.call('ses_buffer', chat.messages);
    expect(added(again)).toEqual(system);

    // The driver stores the pending count and reports it, as the processor does.
    const stored = await record(d, 'ses_buffer');
    expect(stored?.pendingMessageTokens).toBe(d.runtime.status.get('ses_buffer').pendingTokens);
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
    expect(invalidRequest(event.messages)).toEqual([]);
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
    expect(d.calls.filter((call) => call.prompt.includes('BIGREAD'))).toHaveLength(1);
    expect(d.calls).toHaveLength(callsAfterFirst);
    expect(ids(second.messages)).toEqual(ids(first.messages));
    expect(added(second)).toEqual(added(first));
    expect((await d.rows('ses_retry')).map((row) => row.id)).toEqual(rowsAfterFirst);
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
    });
    const chat = new Conversation();
    for (let turn = 0; turn < 3; turn += 1) {
      chat.user(`Task ${turn}.`);
      await d.call('ses_reflect', chat.messages);
      chat.tools([{ name: 'read', output: filler(`TURN${turn}`, 8_000) }]);
      await d.call('ses_reflect', chat.messages);
      chat.reply(`Done with task ${turn}.`);
    }
    chat.user('Next task.');
    const event = await d.call('ses_reflect', chat.messages);
    await d.runtime.engine('ses_reflect').settled({ threadId: 'ses_reflect' });

    expect(d.calls.some((call) => call.role === 'reflector')).toBe(true);
    expect((await record(d, 'ses_reflect'))?.generationCount).toBeGreaterThan(0);
    expect(invalidRequest(event.messages)).toEqual([]);
    expect(d.calls.every((call) => call.sessionID === 'ses_reflect')).toBe(true);
  });
});

describe('failures', () => {
  it('filters by the stored observations when the Observer throws a plain error, and reports it', async () => {
    const d = await start({
      observer: (call) => (call === 0 ? observations('First observation of the build.') : new Error('boom')),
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

    expect(d.runtime.status.get('ses_fail').lastError?.message).toContain('boom');
    expect(ids(event.messages)).not.toContain(session.old);
    expect(ids(event.messages)).toContain(user);
    expect(added(event).join('\n')).toContain('First observation of the build.');
    expect(invalidRequest(event.messages)).toEqual([]);
  });

  it('goes on without observing when the Observer fails like a provider', async () => {
    const d = await start({ observer: () => new HostModelError('observer', 'Invalid API key', { status: 401 }) });
    const chat = new Conversation();
    const session = blockingSession(chat);
    await d.call('ses_provider', chat.messages);
    session.step();

    const event = await d.call('ses_provider', chat.messages);

    expect((await record(d, 'ses_provider'))?.activeObservations ?? '').toBe('');
    expect(event.messages).toEqual(chat.messages);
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
    // Blocking calls carry the big result; background buffering of the first turn does not.
    const observerCalls = () => d.calls.filter((call) => call.prompt.includes('BIGREAD')).length;

    await d.call('ses_pause', chat.messages);
    expect(observerCalls()).toBe(1);
    expect(d.runtime.status.get('ses_pause').lastError?.message).toBe(
      'Memory is paused until 9:05 AM UTC because the Observer model failed: Invalid API key: HTTP 401',
    );

    // Past the blocking threshold again, but inside the pause: no model call, a valid request. The
    // engine marks the failed messages as a boundary, so only a new large result can block here.
    vi.setSystemTime(new Date('2026-12-11T09:03:00Z'));
    chat.tools([{ name: 'read', output: filler('PAUSED', 9_000) }]);
    const before = d.calls.length;
    const paused = await d.call('ses_pause', chat.messages);
    expect(d.calls).toHaveLength(before);
    expect(ids(paused.messages)).toEqual(ids(chat.messages));
    expect(invalidRequest(paused.messages)).toEqual([]);
    expect(d.runtime.status.get('ses_pause').lastError?.message).toContain('paused until 9:05 AM UTC');

    down = false;
    vi.setSystemTime(new Date('2026-12-11T09:06:00Z'));
    chat.tools([{ name: 'read', output: filler('AFTER', 300) }]);
    const after = await d.call('ses_pause', chat.messages);
    expect(d.calls.slice(before).some((call) => call.role === 'observer' && call.prompt.includes('PAUSED'))).toBe(true);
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
    vi.spyOn(storage, 'saveMessages').mockImplementation(async (input) => {
      const stored = new Set((await d.rows('ses_storage')).map((row) => row.id));
      if (input.messages.every((message) => stored.has(message.id))) throw new Error('disk full');
      return save(input);
    });

    const event = await d.call('ses_storage', chat.messages);

    expect(d.runtime.status.get('ses_storage').lastError?.message).toContain('disk full');
    expect(event.messages).toEqual(chat.messages);
  });

  it('returns the request untouched when the session is interrupted during a blocking observation', async () => {
    let release: (() => void) | undefined;
    const d = await start({
      observer: () =>
        new Promise((resolve) => {
          release = () => resolve(observations('Too late.'));
        }),
    });
    const chat = new Conversation();
    const session = blockingSession(chat);
    await d.call('ses_abort', chat.messages);
    session.step();

    const pending = d.call('ses_abort', chat.messages);
    await vi.waitFor(() => expect(d.calls.some((call) => call.role === 'observer')).toBe(true), { timeout: 10_000 });
    await d.emit('session.execution.interrupted', 'ses_abort');
    const event = await pending;
    release?.();

    expect(event.messages).toEqual(chat.messages);
    expect(added(event)).toEqual([]);
    expect(d.runtime.status.get('ses_abort').lastError).toBeUndefined();
    expect(d.runtime.session('ses_abort').abort.signal.aborted).toBe(false);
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

  it('scales the observation threshold down when it would block past the compaction ceiling', async () => {
    // A 100k window compacts at 84k (16k kept for the reply); 84k - 30k - 1.1 x 40k leaves room
    // for 1.5 x 6,666.
    const d = await start({ messageTokens: 60_000, contextWindow: 100_000 });
    const chat = new Conversation();
    chat.user('Fix the date test.');
    await d.call('ses_guard', chat.messages);

    expect(d.runtime.session('ses_guard').thresholds).toEqual({ messageTokens: 6_666, observationTokens: 40_000 });
    expect(d.runtime.status.get('ses_guard').messageThreshold).toBe(6_666);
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

  it('leaves every session alone when the options turn memory off', async () => {
    const d = await start({ enabled: false });
    const chat = new Conversation();
    chat.user('Fix it.');
    const event = await d.call('ses_off', chat.messages);
    expect(event.messages).toEqual(chat.messages);
    expect(d.runtime.status.get('ses_off')).toMatchObject({ managed: false, reason: 'disabled' });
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
    after.user(
      '<conversation-checkpoint>\n<summary>\nEarlier work.\n</summary>\n</conversation-checkpoint>',
      { keepID: 'msg_0001', recent: '[User]: Map the build.' },
    );
    after.user('Continue mapping.');
    await d.call('ses_compacted', after.messages);
    after.tools([{ name: 'read', output: filler('VISIBLE', 9_000) }]);
    await d.call('ses_compacted', after.messages);

    const observer = d.calls.filter((call) => call.role === 'observer');
    expect(observer).toHaveLength(1);
    // The Observer prompt cuts long tool output in the middle, so the rows are found by their
    // opening words.
    expect(observer[0]!.prompt).toContain('Map the build.');
    expect(observer[0]!.prompt).toContain('HIDDEN hidden0');
    expect(observer[0]!.prompt).toContain('VISIBLE visible0');
  });

  it('drops a checkpoint the plugin wrote once newer observations cover it, and keeps a newer one', async () => {
    const d = await start();
    const chat = new Conversation();
    const session = blockingSession(chat);
    await d.call('ses_checkpoint', chat.messages);
    session.step();
    await d.call('ses_checkpoint', chat.messages);
    chat.reply('Fixed.');
    const covered = chat.user('Summary of earlier work.', { 'mastra-om': { cursor: 1 } });
    const current = chat.user('Summary of later work.', { 'mastra-om': { cursor: Date.now() + 86_400_000 } });
    const next = chat.user('Next task.');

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
});
