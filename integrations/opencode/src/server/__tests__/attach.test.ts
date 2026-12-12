import { afterEach, describe, expect, it } from 'vitest';
import { startHost } from '../../__tests__/test-utils/history.js';
import type { Host, HostOptions } from '../../__tests__/test-utils/history.js';
import { filler, observations } from '../../__tests__/test-utils/turn.js';
import { refusal } from '../attach.js';
import { HostModelError } from '../model.js';

// Backlog attach on the real runtime and engine, with a fake OpenCode (test-utils/history.ts).

let host: Host | undefined;

afterEach(async () => {
  await host?.close();
  host = undefined;
});

async function start(options: HostOptions = {}): Promise<Host> {
  host = await startHost(options);
  return host;
}

// Finished exchanges of about 1,200 tokens each, written without a `context` call.
function history(h: Host, sessionID: string, label: string, turns: number): void {
  for (let turn = 0; turn < turns; turn++) {
    h.user(sessionID, `${label} ${turn}: ${filler(`${label}${turn}Q`, 600)}`);
    h.reply(sessionID, `${label} ${turn} done: ${filler(`${label}${turn}A`, 600)}`);
  }
}

async function backlog(h: Host, sessionID: string): Promise<void> {
  h.session(sessionID);
  history(h, sessionID, 'STEP', 20);
  h.user(sessionID, 'Where were we?');
  await h.context(sessionID);
  expect(h.runtime.status.get(sessionID)).toMatchObject({ managed: false, reason: 'backlog' });
}

function attach(h: Host, sessionID: string) {
  return h.attach(sessionID);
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
    expect(h.calls.filter(call => call.role === 'observer' && call.sessionID === 'ses_b')).toHaveLength(total);
    expect(h.storage.get('session/ses_b')).toMatchObject({ managed: true });
    expect(h.runtime.status.get('ses_b')).toMatchObject({ managed: true });

    // The stored units carry OpenCode's times, so the first batch's observer saw the oldest step.
    expect(h.calls[0]!.prompt).toContain('STEP0Q');
    h.reply('ses_b', 'We were on step 19.');
    h.user('ses_b', 'Go on with step 20.');
    const next = await h.context('ses_b');
    expect(next.system.map(part => part.text).join('\n')).toContain('Observer note');
    expect(next.messages.length).toBeLessThan(10);
    expect(h.violations).toEqual([]);
  });

  it('keeps earlier batches when the Observer fails part-way', async () => {
    const h = await start({
      observer: call =>
        call === 1
          ? new HostModelError('observer', 'Invalid API key', { status: 401 })
          : observations(`Batch ${call}.`),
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

  it('stops for good when memory is cleared between batches', async () => {
    let h!: Host;
    let clearing: Promise<void> | undefined;
    h = await start({
      // Queued behind the batch that holds the mutex, so it runs before the next batch.
      onObserve: call => void (call === 0 && (clearing = h.runtime.clearSession('ses_clear'))),
    });
    await backlog(h, 'ses_clear');

    expect((await attach(h, 'ses_clear')).outcome).toBeUndefined();

    await clearing;
    expect(h.calls.filter(call => call.role === 'observer')).toHaveLength(1);
    expect(await h.record('ses_clear')).toBeNull();
    expect(h.storage.get('session/ses_clear')).toBeUndefined();
    expect(h.runtime.status.get('ses_clear').managed).toBe(false);
  });

  it('refuses every case where attaching makes no sense', async () => {
    const h = await start();
    h.session('ses_top');
    h.session('ses_sub', 'ses_top');
    h.session('ses_unseen');
    h.user('ses_top', 'Hello.');
    await h.context('ses_top');
    await backlog(h, 'ses_run');

    expect((await attach(h, 'ses_unseen')).outcome?.message).toBe(refusal('unseen'));
    expect((await attach(h, 'ses_sub')).outcome?.message).toBe(refusal('subagent'));
    expect((await attach(h, 'ses_top')).outcome?.message).toBe(refusal('managed'));
    const running = attach(h, 'ses_run');
    expect((await attach(h, 'ses_run')).outcome?.message).toBe(refusal('running'));
    expect((await running).outcome).toBeUndefined();
    await h.close();

    const off = await start({ enabled: false });
    expect((await attach(off, 'ses_top')).outcome?.message).toBe(refusal('disabled'));
  });
});
