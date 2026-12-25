import type { SessionRequestMessage } from '@opencode/plugin/promise/session';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkpointText,
  Conversation,
  cleanupDrivers,
  filler,
  ids,
  observations,
  startDriver,
  textOf,
} from '../../__tests__/test-utils/turn.js';
import type { Driver, DriverOptions } from '../../__tests__/test-utils/turn.js';

// The context invariant across the sequences where it can break.

let driver: Driver | undefined;

afterEach(async () => {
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

/** Runs the hook on `view` and asserts the invariant held for every call so far. */
async function send(
  d: Driver,
  sessionID: string,
  view: SessionRequestMessage[],
  options: { unanswered?: boolean; cut?: string[] } = {},
) {
  const event = await d.call(sessionID, view, options);
  expect(d.violations).toEqual([]);
  return event;
}

describe('coverage at step 0', () => {
  it('does not resend units an activation covered, after a blocking observation marked an earlier unit', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Refactor the parser.');
    await send(d, 'ses_cov1', chat.messages);
    chat.tools([{ name: 'read', output: filler('BLOCK', 12_000) }]);
    await send(d, 'ses_cov1', chat.messages);
    expect(d.calls.some(call => call.prompt.includes('BLOCK'))).toBe(true);

    for (let i = 0; i < 8; i += 1) {
      chat.tools([{ name: 'read', output: filler(`SMALL${i}`, 900) }]);
      await send(d, 'ses_cov1', chat.messages);
      await d.runtime.engine('ses_cov1').settled({ threadId: 'ses_cov1' });
    }
    expect(d.runtime.status.recent('ses_cov1').some(entry => entry.kind === 'activation')).toBe(true);

    chat.reply('Parser refactored.');
    chat.user('Now the lexer.');
    await send(d, 'ses_cov1', chat.messages);
    expect(d.lastStep('ses_cov1')).toBe(0);
  });

  it('neither sends nor observes the last unit of an activation again after a restart', async () => {
    const before = await startDriver();
    const chat = new Conversation();
    chat.user('Refactor the parser.');
    await before.call('ses_cov2', chat.messages);
    chat.tools([{ name: 'read', output: filler('BLOCK', 12_000) }]);
    await before.call('ses_cov2', chat.messages);
    const activated = () => before.runtime.status.recent('ses_cov2').some(entry => entry.kind === 'activation');
    let units = 0;
    while (!activated() && units < 8) {
      chat.tools([{ name: 'read', output: filler(`SMALL${units++}`, 900) }]);
      await before.call('ses_cov2', chat.messages);
      await before.runtime.engine('ses_cov2').settled({ threadId: 'ses_cov2' });
    }
    expect(activated()).toBe(true);
    expect(before.violations).toEqual([]);
    chat.reply('Parser refactored.');
    await before.close();

    const d = await start({ restartOf: before });
    chat.user('Now the lexer.');
    await send(d, 'ses_cov2', chat.messages);
    chat.tools([{ name: 'read', output: filler('LEXER', 12_000) }]);
    await send(d, 'ses_cov2', chat.messages);
    await d.runtime.engine('ses_cov2').settled({ threadId: 'ses_cov2' });

    const prompts = [...before.calls, ...d.calls].filter(call => call.role === 'observer').map(call => call.prompt);
    for (let unit = 0; unit < units; unit += 1) {
      const times = prompts.filter(prompt => prompt.includes(`SMALL${unit}`)).length;
      expect(times, `SMALL${unit} observed`).toBeLessThanOrEqual(1);
    }
  });
});

describe('unread output', () => {
  // Two unread steps: the retention floor alone keeps only the newer one.
  it('keeps tool output the model has not read when a queued user message arrives with it', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Run the migration.');
    await send(d, 'ses_queued', chat.messages);
    const first = chat.tools([{ name: 'shell', output: filler('MIGRATION', 3_000) }]);
    const second = chat.tools([{ name: 'shell', output: filler('VERIFY', 12_000) }]);
    const queued = chat.user('Also back up the database first.');

    const event = await send(d, 'ses_queued', chat.messages);

    expect(d.lastStep('ses_queued')).toBe(0);
    expect(ids(event.messages)).toEqual(expect.arrayContaining([first, second, queued]));
  });

  it('keeps unread tool output on a retry of the step a queued message started', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Run the migration.');
    await send(d, 'ses_queuedretry', chat.messages);
    const first = chat.tools([{ name: 'shell', output: filler('MIGRATION', 3_000) }]);
    const second = chat.tools([{ name: 'shell', output: filler('VERIFY', 12_000) }]);
    const queued = chat.user('Also back up the database first.');
    await send(d, 'ses_queuedretry', chat.messages);

    const retry = await send(d, 'ses_queuedretry', chat.messages);

    expect(d.lastStep('ses_queuedretry')).toBe(0);
    expect(ids(retry.messages)).toEqual(expect.arrayContaining([first, second, queued]));
  });

  // The step observes, then the execution is interrupted before the model reads the result.
  it('keeps the tool output of an interrupted step when a restart lands on step 0', async () => {
    const before = await startDriver();
    const chat = new Conversation();
    chat.user('Map the repository.');
    await before.call('ses_restart0', chat.messages);
    const unread = chat.tools([{ name: 'read', output: filler('INTERRUPTED', 12_000) }]);
    await before.call('ses_restart0', chat.messages);
    expect(before.violations).toEqual([]);
    await before.close();

    const d = await start({ restartOf: before });
    const next = chat.user('Continue where you stopped.');
    const event = await send(d, 'ses_restart0', chat.messages);

    expect(d.lastStep('ses_restart0')).toBe(0);
    expect(ids(event.messages)).toEqual(expect.arrayContaining([unread, next]));
  });
});

describe('a reply that does not complete', () => {
  /** A tool loop whose last step's output is observed at that step, and whose reply does not complete. */
  async function observedStep(d: Driver, sessionID: string, chat: Conversation): Promise<string> {
    chat.user('Audit the repository.');
    await send(d, sessionID, chat.messages);
    chat.tools([{ name: 'read', output: filler('FIRST', 3_000) }]);
    await send(d, sessionID, chat.messages);
    const observed = chat.tools([{ name: 'read', output: filler('SECOND', 12_000) }]);
    await send(d, sessionID, chat.messages, { unanswered: true });
    expect(d.calls.some(call => call.role === 'observer' && call.prompt.includes('SECOND'))).toBe(true);
    return observed;
  }

  // OpenCode replays the failed row without its text, so the retry sends the same list.
  it('keeps the tool output a failed reply was reacting to when the stream is retried', async () => {
    const d = await start();
    const chat = new Conversation();
    const observed = await observedStep(d, 'ses_partialreply', chat);

    const retry = await send(d, 'ses_partialreply', chat.messages);

    expect(ids(retry.messages)).toContain(observed);
  });

  // A failed row is replayed only up to its last tool call; an interrupted one keeps its text.
  it.each(['failed', 'interrupted'])(
    'keeps the tool output a %s reply never answered when the user sends a new prompt',
    async end => {
      const d = await start();
      const chat = new Conversation();
      const sessionID = `ses_${end}new`;
      const observed = await observedStep(d, sessionID, chat);

      if (end === 'interrupted') {
        await d.emit('session.execution.interrupted', sessionID);
        chat.reply('The second file shows');
      }
      chat.user('Never mind, check the README.');
      const event = await send(d, sessionID, chat.messages);

      expect(d.lastStep(sessionID)).toBe(0);
      expect(ids(event.messages)).toContain(observed);
    },
  );

  it('keeps tool output when the user interrupts a blocking observation and sends a new prompt', async () => {
    let release: ((text: string) => void) | undefined;
    const d = await start({
      observer: call =>
        call === 0
          ? new Promise<string>(resolve => {
              release = resolve;
            })
          : observations(`Observation ${call}.`),
    });
    const chat = new Conversation();
    chat.user('Audit the repository.');
    await send(d, 'ses_abortblock', chat.messages);
    const unread = chat.tools([{ name: 'read', output: filler('BLOCKED', 12_000) }]);
    const pending = d.call('ses_abortblock', chat.messages, { unchecked: true, unanswered: true });
    await vi.waitFor(() => expect(d.calls.some(call => call.role === 'observer')).toBe(true), { timeout: 10_000 });
    await d.emit('session.execution.interrupted', 'ses_abortblock');
    const aborted = await pending;
    release?.(observations('Too late.'));
    expect(aborted.messages).toEqual(chat.messages);
    expect(aborted.system).toHaveLength(1);
    expect(d.runtime.status.get('ses_abortblock').lastError).toBeUndefined();

    chat.user('Forget that, check the README.');
    const event = await send(d, 'ses_abortblock', chat.messages);

    expect(d.lastStep('ses_abortblock')).toBe(0);
    expect(ids(event.messages)).toContain(unread);
  });

  // A long queued prompt fills the retention floor, so the floor alone does not keep the cut reply.
  it('keeps a reply cut at the output limit raw when OpenCode asks the model to continue it', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Write the migration guide.');
    await send(d, 'ses_cut', chat.messages);
    const cut = chat.reply(filler('GUIDE', 12_000));
    chat.user('Continue exactly where you left off.');
    chat.user(filler('QUEUED', 2_500));

    const event = await send(d, 'ses_cut', chat.messages, { cut: [cut] });

    expect(d.calls.some(call => call.role === 'observer' && call.prompt.includes('GUIDE'))).toBe(true);
    expect(ids(event.messages)).toContain(cut);
  });
});

describe('plugin checkpoint', () => {
  // An overflow retry: the checkpoint alone, with the request folded into its text.
  it('opens the turn live at steps 0 and 1 only, then leaves once the rows it stands in for are observed', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Map the build.');
    await send(d, 'ses_opener', chat.messages);
    const kept = chat.tools([{ name: 'read', output: filler('KEPTROW', 600) }]);
    await send(d, 'ses_opener', chat.messages);

    const retry = new Conversation();
    for (let i = 0; i < 10; i += 1) retry.id();
    const checkpoint = retry.user(
      checkpointText('Earlier work.', '[User]: Map the build.\n\n[Assistant]: KEPTROW rendered as text.'),
      { 'mastra-om': { cursor: 1 }, keepID: kept, recent: '[User]: Map the build.' },
    );
    await send(d, 'ses_opener', retry.messages);
    retry.tools([{ name: 'read', output: filler('BIGSTEP', 12_000) }]);
    const step1 = await send(d, 'ses_opener', retry.messages);
    expect(ids(step1.messages)).toContain(checkpoint);
    retry.tools([{ name: 'read', output: 'small result' }]);

    const step2 = await send(d, 'ses_opener', retry.messages);

    expect(d.lastStep('ses_opener')).toBe(2);
    expect(ids(step2.messages)).not.toContain(checkpoint);
  });

  // The rows from keepID on stay unobserved units in the mirror.
  it('is never observed, while the rows it stands in for are observed once and then it leaves', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Map the build.');
    await send(d, 'ses_standin', chat.messages);
    const kept = chat.tools([{ name: 'read', output: filler('KEPTROW', 600) }]);
    await send(d, 'ses_standin', chat.messages);

    const after = new Conversation();
    for (let i = 0; i < 10; i += 1) after.id();
    const checkpoint = after.user(
      checkpointText('STANDIN summary: see the observations.', '[Assistant]: KEPTROW rendered as text.'),
      { 'mastra-om': { cursor: 1 }, keepID: kept, recent: '[Assistant]: KEPTROW rendered as text.' },
    );
    after.user('Continue mapping.');
    const first = await send(d, 'ses_standin', after.messages);
    expect(ids(first.messages)).toContain(checkpoint);
    after.tools([{ name: 'read', output: filler('BIGSTEP', 12_000) }]);
    const observing = await send(d, 'ses_standin', after.messages);

    const prompts = d.calls.filter(call => call.role === 'observer').map(call => call.prompt);
    expect(prompts.some(prompt => prompt.includes('STANDIN'))).toBe(false);
    expect(prompts.filter(prompt => prompt.includes('KEPTROW keptrow0'))).toHaveLength(1);
    expect(ids(observing.messages)).not.toContain(checkpoint);
  });
});

describe('failures after the request was rewritten', () => {
  it('sends one continuation and one set of system parts when reporting progress fails', async () => {
    const d = await start({ observer: () => observations('The build uses tsdown.') });
    const chat = new Conversation();
    chat.user('Explain the build.');
    await send(d, 'ses_double', chat.messages);
    chat.tools([{ name: 'read', output: filler('BUILD', 12_000) }]);
    await send(d, 'ses_double', chat.messages);
    chat.reply('Explained.');
    chat.user('Thanks.');
    vi.spyOn(d.runtime.engine('ses_double'), 'emitProgress').mockRejectedValue(new Error('writer gone'));

    const event = await send(d, 'ses_double', chat.messages);

    const continuations = event.messages.filter(message => textOf(message).includes('<system-reminder>'));
    expect(continuations).toHaveLength(1);
    const chunks = event.system.filter(part => part.text.startsWith('<observations>'));
    expect(new Set(chunks.map(part => part.text)).size).toBe(chunks.length);
    // The fixture repeats the sentence on each line; its first line appears once if nothing doubled.
    const text = chunks.map(part => part.text).join('\n');
    expect(text.split('The build uses tsdown. Detail 0.')).toHaveLength(2);
  });
});
