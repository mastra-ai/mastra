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
} from '../../test/support/turn.js';
import type { Driver, DriverOptions } from '../../test/support/turn.js';
import type { HookMessage } from './contracts.js';

// The context invariant across the sequences where it can break: every stored unit reaches the
// model once, raw or as observations, and no tool call loses its result.

let driver: Driver | undefined;

afterEach(async () => {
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

/** Runs the hook on `view` and asserts the invariant held for every call so far. */
async function send(
  d: Driver,
  sessionID: string,
  view: HookMessage[],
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
    chat.tools([{ name: 'read', output: filler('BLOCK', 9_000) }]);
    await send(d, 'ses_cov1', chat.messages);
    expect(d.calls.some((call) => call.prompt.includes('BLOCK'))).toBe(true);

    // Small steps buffer in the background until an activation covers them mid-loop.
    for (let i = 0; i < 8; i += 1) {
      chat.tools([{ name: 'read', output: filler(`SMALL${i}`, 900) }]);
      await send(d, 'ses_cov1', chat.messages);
      await d.runtime.engine('ses_cov1').settled({ threadId: 'ses_cov1' });
    }
    expect(d.runtime.status.recent('ses_cov1').some((entry) => entry.kind === 'activation')).toBe(true);

    chat.reply('Parser refactored.');
    chat.user('Now the lexer.');
    await send(d, 'ses_cov1', chat.messages);
    expect(d.lastStep('ses_cov1')).toBe(0);
  });
});

describe('unread output', () => {
  it('keeps tool output the model has not read when a queued user message arrives with it', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Run the migration.');
    await send(d, 'ses_queued', chat.messages);
    // Two steps the model has not read yet; the retention floor alone keeps only the newer one.
    const first = chat.tools([{ name: 'shell', output: filler('MIGRATION', 3_000) }]);
    const second = chat.tools([{ name: 'shell', output: filler('VERIFY', 9_000) }]);
    const queued = chat.user('Also back up the database first.');

    const event = await send(d, 'ses_queued', chat.messages);

    expect(d.lastStep('ses_queued')).toBe(0);
    expect(ids(event.messages)).toEqual(expect.arrayContaining([first, second, queued]));
  });
});

describe('unread output on a retry or a restart at step 0', () => {
  it('keeps unread tool output on a retry of the step a queued message started', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Run the migration.');
    await send(d, 'ses_queuedretry', chat.messages);
    const first = chat.tools([{ name: 'shell', output: filler('MIGRATION', 3_000) }]);
    const second = chat.tools([{ name: 'shell', output: filler('VERIFY', 9_000) }]);
    const queued = chat.user('Also back up the database first.');
    await send(d, 'ses_queuedretry', chat.messages);

    const retry = await send(d, 'ses_queuedretry', chat.messages);

    expect(d.lastStep('ses_queuedretry')).toBe(0);
    expect(ids(retry.messages)).toEqual(expect.arrayContaining([first, second, queued]));
  });

  it('keeps the tool output of an interrupted step when a restart lands on step 0', async () => {
    const before = await startDriver();
    const chat = new Conversation();
    chat.user('Map the repository.');
    await before.call('ses_restart0', chat.messages);
    const unread = chat.tools([{ name: 'read', output: filler('INTERRUPTED', 9_000) }]);
    // The step observes and then the execution is interrupted before the model reads the result.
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
  it('keeps the tool output a failed reply was reacting to when the stream is retried', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Audit the repository.');
    await send(d, 'ses_partialreply', chat.messages);
    chat.tools([{ name: 'read', output: filler('FIRST', 3_000) }]);
    await send(d, 'ses_partialreply', chat.messages);
    const observed = chat.tools([{ name: 'read', output: filler('SECOND', 9_000) }]);
    // The model's reply to this request fails partway.
    await send(d, 'ses_partialreply', chat.messages, { unanswered: true });
    expect(d.calls.some((call) => call.role === 'observer' && call.prompt.includes('SECOND'))).toBe(true);

    // OpenCode replays the failed row without its text, so the retry sends the same list.
    const retry = await send(d, 'ses_partialreply', chat.messages);

    expect(ids(retry.messages)).toContain(observed);
  });

  it('keeps tool output when the user interrupts a blocking observation and sends a new prompt', async () => {
    let release: ((text: string) => void) | undefined;
    const d = await start({
      observer: (call) =>
        call === 0
          ? new Promise<string>((resolve) => {
              release = resolve;
            })
          : observations(`Observation ${call}.`),
    });
    const chat = new Conversation();
    chat.user('Audit the repository.');
    await send(d, 'ses_abortblock', chat.messages);
    const unread = chat.tools([{ name: 'read', output: filler('BLOCKED', 9_000) }]);
    const pending = d.call('ses_abortblock', chat.messages, { unchecked: true, unanswered: true });
    await vi.waitFor(() => expect(d.calls.some((call) => call.role === 'observer')).toBe(true), { timeout: 10_000 });
    await d.emit('session.execution.interrupted', 'ses_abortblock');
    await pending;
    release?.(observations('Too late.'));

    chat.user('Forget that, check the README.');
    const event = await send(d, 'ses_abortblock', chat.messages);

    expect(d.lastStep('ses_abortblock')).toBe(0);
    expect(ids(event.messages)).toContain(unread);
  });

  it('keeps a reply cut at the output limit raw when OpenCode asks the model to continue it', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Write the migration guide.');
    await send(d, 'ses_cut', chat.messages);
    const cut = chat.reply(filler('GUIDE', 9_000));
    // OpenCode adds a synthetic user row asking the model to continue the cut reply. A long
    // prompt the user queued meanwhile fills the retention floor, so the floor alone does not
    // keep the cut reply after the observation.
    chat.user('Continue exactly where you left off.');
    chat.user(filler('QUEUED', 2_500));

    const event = await send(d, 'ses_cut', chat.messages, { cut: [cut] });

    expect(d.calls.some((call) => call.role === 'observer' && call.prompt.includes('GUIDE'))).toBe(true);
    expect(ids(event.messages)).toContain(cut);
  });

  /** A tool loop whose last step's output is observed at that step; returns that output's unit. */
  async function observedStep(d: Driver, sessionID: string, chat: Conversation): Promise<string> {
    chat.user('Audit the repository.');
    await send(d, sessionID, chat.messages);
    chat.tools([{ name: 'read', output: filler('FIRST', 3_000) }]);
    await send(d, sessionID, chat.messages);
    const observed = chat.tools([{ name: 'read', output: filler('SECOND', 9_000) }]);
    // The model's reply to this request does not complete.
    await send(d, sessionID, chat.messages, { unanswered: true });
    expect(d.calls.some((call) => call.role === 'observer' && call.prompt.includes('SECOND'))).toBe(true);
    return observed;
  }

  it('keeps the tool output a failed reply never answered when the user sends a new prompt', async () => {
    const d = await start();
    const chat = new Conversation();
    const observed = await observedStep(d, 'ses_failednew', chat);

    // OpenCode replays a failed row only up to its last local tool call, so a text-only partial
    // row is not in the list; the user's next prompt starts a new turn.
    chat.user('Never mind, check the README.');
    const event = await send(d, 'ses_failednew', chat.messages);

    expect(d.lastStep('ses_failednew')).toBe(0);
    expect(ids(event.messages)).toContain(observed);
  });

  it('keeps the tool output an interrupted reply never answered when the user sends a new prompt', async () => {
    const d = await start();
    const chat = new Conversation();
    const observed = await observedStep(d, 'ses_interruptednew', chat);

    // The user interrupts while the reply streams; the aborted row keeps its text.
    await d.emit('session.execution.interrupted', 'ses_interruptednew');
    chat.reply('The second file shows');
    chat.user('Stop, check the README instead.');
    const event = await send(d, 'ses_interruptednew', chat.messages);

    expect(d.lastStep('ses_interruptednew')).toBe(0);
    expect(ids(event.messages)).toContain(observed);
  });
});

describe('a plugin checkpoint that opens the turn', () => {
  it('is live at steps 0 and 1 only, then leaves once the rows it stands in for are observed', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Map the build.');
    await send(d, 'ses_opener', chat.messages);
    const kept = chat.tools([{ name: 'read', output: filler('KEPTROW', 600) }]);
    await send(d, 'ses_opener', chat.messages);

    // An overflow retry: the checkpoint alone, with the request folded into its text.
    const retry = new Conversation();
    for (let i = 0; i < 10; i += 1) retry.id();
    const checkpoint = retry.user(
      checkpointText('Earlier work.', '[User]: Map the build.\n\n[Assistant]: KEPTROW rendered as text.'),
      { 'mastra-om': { cursor: 1 }, keepID: kept, recent: '[User]: Map the build.' },
    );
    await send(d, 'ses_opener', retry.messages);
    retry.tools([{ name: 'read', output: filler('BIGSTEP', 9_000) }]);
    const step1 = await send(d, 'ses_opener', retry.messages);
    expect(ids(step1.messages)).toContain(checkpoint);
    retry.tools([{ name: 'read', output: 'small result' }]);

    const step2 = await send(d, 'ses_opener', retry.messages);

    expect(d.lastStep('ses_opener')).toBe(2);
    expect(ids(step2.messages)).not.toContain(checkpoint);
  });
});

describe('checkpoints', () => {
  it('keeps a plugin checkpoint that is the only message of an overflow retry', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Explain the build.');
    await send(d, 'ses_retryck', chat.messages);
    chat.tools([{ name: 'read', output: filler('BUILD', 9_000) }]);
    await send(d, 'ses_retryck', chat.messages);

    const retry = new Conversation();
    for (let i = 0; i < 10; i += 1) retry.id();
    const checkpoint = retry.user(
      '<conversation-checkpoint>\n<summary>\nSee observations.\n</summary>\n<recent-context>\n[User]: Explain the build.\n</recent-context>\n</conversation-checkpoint>',
      { 'mastra-om': { cursor: 1 }, keepID: 'msg_0001', recent: '[User]: Explain the build.' },
    );
    const event = await send(d, 'ses_retryck', retry.messages);

    expect(ids(event.messages)).toContain(checkpoint);
  });

  it('keeps a plugin checkpoint while units older than it are still unobserved', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Explain the build.');
    await send(d, 'ses_partial', chat.messages);
    chat.tools([{ name: 'read', output: filler('BUILD', 9_000) }]);
    await send(d, 'ses_partial', chat.messages);
    chat.reply('Explained.');
    chat.user('And the tests?');
    await send(d, 'ses_partial', chat.messages);
    chat.tools([{ name: 'read', output: filler('TESTS', 600) }]);
    await send(d, 'ses_partial', chat.messages);

    const after = new Conversation();
    for (let i = 0; i < 10; i += 1) after.id();
    const checkpoint = after.user('<conversation-checkpoint>\n<summary>\nEarlier.\n</summary>\n</conversation-checkpoint>', {
      'mastra-om': { cursor: 1 },
      keepID: 'msg_0004',
      recent: '[User]: And the tests?',
    });
    after.user('Continue.');
    const event = await send(d, 'ses_partial', after.messages);

    expect(ids(event.messages)).toContain(checkpoint);
  });
});

describe('plugin checkpoint', () => {
  it('is never observed, while the rows it stands in for are observed once and then it leaves', async () => {
    const d = await start();
    const chat = new Conversation();
    chat.user('Map the build.');
    await send(d, 'ses_standin', chat.messages);
    const kept = chat.tools([{ name: 'read', output: filler('KEPTROW', 600) }]);
    await send(d, 'ses_standin', chat.messages);

    // The plugin's compaction result: a one-line summary plus OpenCode's rendering of the rows
    // from keepID on, which stay unobserved units in the mirror.
    const after = new Conversation();
    for (let i = 0; i < 10; i += 1) after.id();
    const checkpoint = after.user(
      checkpointText('STANDIN summary: see the observations.', '[Assistant]: KEPTROW rendered as text.'),
      { 'mastra-om': { cursor: 1 }, keepID: kept, recent: '[Assistant]: KEPTROW rendered as text.' },
    );
    after.user('Continue mapping.');
    const first = await send(d, 'ses_standin', after.messages);
    expect(ids(first.messages)).toContain(checkpoint);
    after.tools([{ name: 'read', output: filler('BIGSTEP', 9_000) }]);
    const observing = await send(d, 'ses_standin', after.messages);

    const prompts = d.calls.filter((call) => call.role === 'observer').map((call) => call.prompt);
    expect(prompts.some((prompt) => prompt.includes('STANDIN'))).toBe(false);
    expect(prompts.filter((prompt) => prompt.includes('KEPTROW keptrow0'))).toHaveLength(1);
    expect(ids(observing.messages)).not.toContain(checkpoint);
  });
});

describe('failures after the request was rewritten', () => {
  it('sends one continuation and one set of system parts when reporting progress fails', async () => {
    const d = await start({ observer: () => observations('The build uses tsdown.') });
    const chat = new Conversation();
    chat.user('Explain the build.');
    await send(d, 'ses_double', chat.messages);
    chat.tools([{ name: 'read', output: filler('BUILD', 9_000) }]);
    await send(d, 'ses_double', chat.messages);
    chat.reply('Explained.');
    chat.user('Thanks.');
    vi.spyOn(d.runtime.engine('ses_double'), 'emitProgress').mockRejectedValue(new Error('writer gone'));

    const event = await send(d, 'ses_double', chat.messages);

    const continuations = event.messages.filter((message) => textOf(message).includes('<system-reminder>'));
    expect(continuations).toHaveLength(1);
    const chunks = event.system.filter((part) => part.text.startsWith('<observations>'));
    expect(new Set(chunks.map((part) => part.text)).size).toBe(chunks.length);
  });
});
