import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import type { EventContext } from '../host/events.js';
import { createEventHub, HANDLER_TIMEOUT_MS } from './events.js';

type FakeEvent = { id: string; type: string; data: Record<string, unknown> & { sessionID: string } };

// A hub attached to one location whose stream the test feeds with `push`.
function attachedHub() {
  const pending: FakeEvent[] = [];
  let wake: (() => void) | undefined;
  const ctx = {
    event: {
      subscribe: ({ signal }: { signal?: AbortSignal } = {}) => ({
        async *[Symbol.asyncIterator]() {
          signal?.addEventListener('abort', () => wake?.());
          while (!signal?.aborted) {
            const next = pending.shift();
            if (next) yield next;
            else await new Promise<void>(resolve => (wake = resolve));
          }
        },
      }),
    },
  } as unknown as EventContext;
  const hub = createEventHub();
  hub.attach(ctx);
  const push = (...events: FakeEvent[]) => {
    pending.push(...events);
    wake?.();
  };
  return { hub, push };
}

const staged = (id: string, sessionID: string): FakeEvent => ({
  id,
  type: 'session.revert.staged',
  data: { sessionID, revert: { messageID: 'msg_3' } },
});
const committed = (id: string, sessionID: string): FakeEvent => ({
  id,
  type: 'session.revert.committed',
  data: { sessionID, to: 'msg_3' },
});

const flush = () => sleep(10);

describe('process-wide event subscriber', () => {
  it('commits a revert only after its slow staged handler finished, without holding up other sessions', async () => {
    const { hub, push } = attachedHub();
    const log: string[] = [];
    let release!: () => void;
    const slowRead = new Promise<void>(resolve => (release = resolve));
    hub.on('session.revert.staged', 'lifecycle', async event => {
      log.push(`staged:start:${event.data.sessionID}`);
      if (event.data.sessionID === 'ses_a') await slowRead;
      log.push(`staged:end:${event.data.sessionID}`);
    });
    hub.on('session.revert.committed', 'lifecycle', event => {
      log.push(`committed:${event.data.sessionID}`);
    });
    await flush();

    push(staged('evt_1', 'ses_a'), committed('evt_2', 'ses_a'), staged('evt_3', 'ses_b'), committed('evt_4', 'ses_b'));
    await flush();
    expect(log).toEqual(['staged:start:ses_a', 'staged:start:ses_b', 'staged:end:ses_b', 'committed:ses_b']);

    release();
    await flush();
    expect(log.slice(4)).toEqual(['staged:end:ses_a', 'committed:ses_a']);
    hub.close();
  });

  it('keeps handling a session after one of its handlers failed', async () => {
    const { hub, push } = attachedHub();
    const handled: string[] = [];
    hub.on('session.revert.staged', 'lifecycle', () => {
      throw new Error('broken read');
    });
    hub.on('session.revert.committed', 'lifecycle', event => {
      handled.push(event.data.to);
    });
    await flush();
    push(staged('evt_1', 'ses_a'), committed('evt_2', 'ses_a'));
    await flush();
    expect(handled).toEqual(['msg_3']);
    hub.close();
  });

  it('moves a session on when a handler never settles, and says which one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { hub, push } = attachedHub();
      const handled: string[] = [];
      hub.on('session.revert.staged', 'lifecycle', () => new Promise<void>(() => {}));
      hub.on('session.revert.committed', 'lifecycle', event => {
        handled.push(event.data.to);
      });
      await vi.advanceTimersByTimeAsync(10);
      push(staged('evt_1', 'ses_a'), committed('evt_2', 'ses_a'));

      await vi.advanceTimersByTimeAsync(HANDLER_TIMEOUT_MS - 100);
      expect(handled).toEqual([]);
      await vi.advanceTimersByTimeAsync(200);
      expect(handled).toEqual(['msg_3']);
      expect(warnings).toHaveBeenCalledWith(expect.stringMatching(/lifecycle handler of session\.revert\.staged/));
      hub.close();
    } finally {
      warnings.mockRestore();
      vi.useRealTimers();
    }
  });
});
