import { afterEach, describe, expect, it } from 'vitest';
import { startHost } from '../../test/support/history.js';
import type { Host, HostOptions } from '../../test/support/history.js';
import { filler, invalidRequest, observations } from '../../test/support/turn.js';
import { resourceIdOf } from './mirror.js';
import { HostModelError } from './model.js';

// Backlog attach against the plugin's real runtime and engine (LibSQL in a temp directory), with
// the turn driver registered on a fake OpenCode: a long session the driver leaves unmanaged is
// observed in batches through `runtime.attach`, then managed.

let host: Host | undefined;

afterEach(async () => {
  await host?.close();
  host = undefined;
});

/** Starts a host for the test; closed afterwards. */
async function start(options: HostOptions = {}): Promise<Host> {
  host = await startHost(options);
  return host;
}

/**
 * A session with about 24,000 tokens of history that OpenCode wrote before the plugin saw it, so
 * the driver's first call marks it as a backlog.
 */
async function backlog(h: Host, sessionID: string): Promise<void> {
  h.session(sessionID);
  for (let turn = 0; turn < 20; turn++) {
    h.user(sessionID, `Step ${turn}: ${filler(`STEP${turn}Q`, 600)}`);
    h.reply(sessionID, `Step ${turn} done: ${filler(`STEP${turn}A`, 600)}`);
  }
  h.user(sessionID, 'Where were we?');
  await h.context(sessionID);
  expect(h.runtime.status.get(sessionID)).toMatchObject({ managed: false, reason: 'backlog' });
}

/** Runs `runtime.attach`, collecting progress. */
async function attach(h: Host, sessionID: string) {
  const progress: Array<[number, number]> = [];
  const outcome = await h.runtime.attach(sessionID, (done, total) => progress.push([done, total])).then(
    () => undefined,
    (error: unknown) => error as Error,
  );
  return { progress, outcome };
}

describe('backlog attach', () => {
  it('observes the history in batches with progress, then manages the session', async () => {
    const h = await start();
    await backlog(h, 'ses_b');

    const { progress, outcome } = await attach(h, 'ses_b');

    expect(outcome).toBeUndefined();
    const total = progress[0]![1];
    expect(progress[0]).toEqual([0, total]);
    expect(total).toBeGreaterThanOrEqual(4);
    expect(progress.at(-1)).toEqual([total, total]);
    expect(h.calls.filter((call) => call.role === 'observer' && call.sessionID === 'ses_b')).toHaveLength(total);
    expect(h.storage.get('session/ses_b')).toMatchObject({ managed: true });
    expect(h.runtime.status.get('ses_b')).toMatchObject({ managed: true });

    // The stored units carry OpenCode's times, so the first batch's observer saw the oldest step.
    expect(h.calls[0]!.prompt).toContain('STEP0Q');
    const next = await h.context('ses_b');
    expect(next.system.map((part) => part.text).join('\n')).toContain('Observer note');
    expect(next.messages.length).toBeLessThan(10);
    expect(invalidRequest(next.messages)).toEqual([]);
  });

  it('stops at an abort, keeps what it observed, and a second attach continues', async () => {
    let h!: Host;
    h = await start({
      onObserve: (call) => {
        if (call !== 1) return;
        const state = h.runtime.session('ses_a');
        state.abort.abort();
        state.abort = new AbortController();
      },
    });
    await backlog(h, 'ses_a');

    const first = await attach(h, 'ses_a');
    expect(first.outcome).toBeUndefined();
    const total = first.progress[0]![1];
    expect(first.progress.at(-1)![0]).toBeLessThan(total);
    expect(h.runtime.status.get('ses_a').managed).toBe(false);
    const cursor = (await h.runtime.engine('ses_a').getRecord('ses_a', resourceIdOf('ses_a')))?.lastObservedAt;
    expect(cursor).toBeDefined();

    const second = await attach(h, 'ses_a');
    expect(second.outcome).toBeUndefined();
    expect(second.progress[0]![1]).toBeLessThan(total);
    expect(h.runtime.status.get('ses_a').managed).toBe(true);
  });

  it('keeps earlier batches when the Observer fails part-way', async () => {
    const h = await start({
      observer: (call) =>
        call === 1 ? new HostModelError('observer', 'Invalid API key', { status: 401 }) : observations(`Batch ${call}.`),
    });
    await backlog(h, 'ses_e');

    const first = await attach(h, 'ses_e');
    expect(first.outcome?.message).toContain('Invalid API key');
    expect(first.progress.at(-1)).toEqual([1, first.progress[0]![1]]);
    expect(h.runtime.status.get('ses_e').managed).toBe(false);

    const second = await attach(h, 'ses_e');
    expect(second.outcome).toBeUndefined();
    expect(second.progress[0]![1]).toBe(first.progress[0]![1] - 1);
  });

  it('refuses a subagent session, a managed or unseen session and a disabled plugin', async () => {
    const h = await start();
    h.session('ses_top');
    h.session('ses_sub', 'ses_top');
    h.session('ses_unseen');
    h.user('ses_top', 'Hello.');
    await h.context('ses_top');

    expect((await attach(h, 'ses_unseen')).outcome?.message).toBe(
      'unavailable: memory has not seen this session yet; send a message first',
    );
    expect((await attach(h, 'ses_sub')).outcome?.message).toBe('unavailable: subagent sessions get no memory');
    expect((await attach(h, 'ses_top')).outcome?.message).toBe('unavailable: memory already manages this session');
    await h.close();

    const off = await start({ enabled: false });
    expect((await attach(off, 'ses_top')).outcome?.message).toBe(
      'unavailable: memory is turned off in the plugin options',
    );
  });
});
