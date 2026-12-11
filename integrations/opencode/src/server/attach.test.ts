import { afterEach, describe, expect, it } from 'vitest';
import { startHost } from '../../test/support/history.js';
import type { Host, HostOptions } from '../../test/support/history.js';
import { filler, observations, textOf } from '../../test/support/turn.js';
import type { ContextEvent } from '../host/session-hooks.js';
import { REFUSALS } from './attach.js';
import { HostModelError } from './model.js';

// Backlog attach against the plugin's real runtime and engine (LibSQL in a temp directory), with
// the turn driver registered on a fake OpenCode: a long session the driver leaves unmanaged is
// observed in batches through `runtime.attach`, then managed. Every `context` call is checked
// against the driver's coverage invariant once the session is managed.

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

/** Appends `turns` finished exchanges of about 1,200 tokens each without a `context` call. */
function history(h: Host, sessionID: string, label: string, turns: number): void {
  for (let turn = 0; turn < turns; turn++) {
    h.user(sessionID, `${label} ${turn}: ${filler(`${label}${turn}Q`, 600)}`);
    h.reply(sessionID, `${label} ${turn} done: ${filler(`${label}${turn}A`, 600)}`);
  }
}

/**
 * A session with about 24,000 tokens of history that OpenCode wrote before the plugin saw it, so
 * the driver's first call marks it as a backlog.
 */
async function backlog(h: Host, sessionID: string): Promise<void> {
  h.session(sessionID);
  history(h, sessionID, 'STEP', 20);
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

/** Every text the model reads in a request's messages, joined. */
function sentText(event: ContextEvent): string {
  return event.messages.map((message) => textOf(message)).join('\n');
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
    h.reply('ses_b', 'We were on step 19.');
    h.user('ses_b', 'Go on with step 20.');
    const next = await h.context('ses_b');
    expect(next.system.map((part) => part.text).join('\n')).toContain('Observer note');
    expect(next.messages.length).toBeLessThan(10);
    expect(h.violations).toEqual([]);
  });

  it('leaves the request alone between batches while the session is not managed yet', async () => {
    let h!: Host;
    let between: Promise<ContextEvent> | undefined;
    h = await start({
      onObserve: (call) => {
        // Queued behind the batch that holds the mutex; runs before the next batch.
        if (call === 0) between = h.context('ses_mid');
      },
    });
    await backlog(h, 'ses_mid');

    expect((await attach(h, 'ses_mid')).outcome).toBeUndefined();

    const event = await between!;
    expect(event.system).toHaveLength(1);
    expect(sentText(event)).toContain('STEP0Q');
    expect(h.runtime.status.get('ses_mid').managed).toBe(true);
  });

  it('stops at an interrupt, keeps what it observed, and a second attach continues', async () => {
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
    expect((await h.record('ses_a'))?.lastObservedAt).toBeDefined();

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

  it('stops chasing a session that keeps growing after three passes', async () => {
    let h!: Host;
    h = await start({
      // Every batch, the session grows by almost one batch.
      onObserve: (call) => history(h, 'ses_g', `MORE${call}X`, 3),
    });
    await backlog(h, 'ses_g');

    const { progress, outcome } = await attach(h, 'ses_g');

    expect(outcome).toBeUndefined();
    const totals = new Set(progress.map(([, total]) => total));
    expect(totals.size).toBe(3);
    expect(h.runtime.status.get('ses_g').managed).toBe(true);
  }, 30_000);

  it('observes the checkpoint of an earlier OpenCode compaction as an ordinary message', async () => {
    const h = await start();
    h.session('ses_oc');
    history(h, 'ses_oc', 'GONE', 4);
    h.user('ses_oc', 'Before the summary.');
    h.opencodeCompaction('ses_oc', 'OPENCODE-SUMMARY: the user set up the build.');
    history(h, 'ses_oc', 'STEP', 12);
    h.user('ses_oc', 'Where were we?');
    await h.context('ses_oc');
    expect(h.runtime.status.get('ses_oc').reason).toBe('backlog');

    expect((await attach(h, 'ses_oc')).outcome).toBeUndefined();

    expect(h.calls.some((call) => call.prompt.includes('OPENCODE-SUMMARY'))).toBe(true);
    expect(h.calls.some((call) => call.prompt.includes('GONE0Q'))).toBe(false);
    h.reply('ses_oc', 'We were on step 11.');
    h.user('ses_oc', 'Go on.');
    const next = await h.context('ses_oc');
    expect(sentText(next)).not.toContain('OPENCODE-SUMMARY');
    expect(h.violations).toEqual([]);
  });

  it('refuses every case where attaching makes no sense', async () => {
    const h = await start();
    h.session('ses_top');
    h.session('ses_sub', 'ses_top');
    h.session('ses_unseen');
    h.user('ses_top', 'Hello.');
    await h.context('ses_top');
    await backlog(h, 'ses_run');

    expect((await attach(h, 'ses_unseen')).outcome?.message).toBe(REFUSALS.unseen);
    expect((await attach(h, 'ses_sub')).outcome?.message).toBe(REFUSALS.subagent);
    expect((await attach(h, 'ses_top')).outcome?.message).toBe(REFUSALS.managed);
    const running = attach(h, 'ses_run');
    expect((await attach(h, 'ses_run')).outcome?.message).toBe(REFUSALS.running);
    expect((await running).outcome).toBeUndefined();
    await h.close();

    const off = await start({ enabled: false });
    expect((await attach(off, 'ses_top')).outcome?.message).toBe(REFUSALS.disabled);
  });
});
