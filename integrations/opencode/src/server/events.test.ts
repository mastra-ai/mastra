import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import type { EventContext } from '../host/events.js';
import { createEventHub, HANDLER_TIMEOUT_MS } from './events.js';

type FakeEvent = { id: string; type: string; data: Record<string, unknown> & { sessionID: string } };

/**
 * A location context whose stream is fed by the test. Every location sees every event of the
 * server, as OpenCode's own streams do, so the same event is pushed to all of them. Like the
 * host's stream, it delivers only the types the subscriber asked for.
 */
function location(bus: Set<(event: FakeEvent) => void>): EventContext & { subscriptions: number } {
  const ctx = {
    subscriptions: 0,
    event: {
      subscribe: ({ signal, types }: { signal?: AbortSignal; types?: readonly string[] } = {}) => {
        ctx.subscriptions++;
        return {
          async *[Symbol.asyncIterator]() {
            const pending: FakeEvent[] = [];
            let wake: (() => void) | undefined;
            /** Queues an event for this stream and wakes the reader. */
            const push = (event: FakeEvent) => {
              if (types && !types.includes(event.type)) return;
              pending.push(event);
              wake?.();
            };
            bus.add(push);
            signal?.addEventListener('abort', () => wake?.());
            try {
              while (!signal?.aborted) {
                const next = pending.shift();
                if (next) yield next;
                else await new Promise<void>(resolve => (wake = resolve));
              }
            } finally {
              bus.delete(push);
            }
          },
        };
      },
    },
  };
  return ctx as unknown as EventContext & { subscriptions: number };
}

/** Lets the hub's streams pick up what was pushed. */
const flush = () => sleep(10);

describe('process-wide event subscriber', () => {
  it('deletes a session once even with two locations open', async () => {
    const bus = new Set<(event: FakeEvent) => void>();
    const hub = createEventHub();
    const handled: string[] = [];
    // Each location registers its modules, so the same module adds its handler twice.
    for (const name of ['first', 'second']) {
      hub.on('session.deleted', 'session-end', event => {
        handled.push(`${name}:${event.data.sessionID}`);
      });
    }
    const first = location(bus);
    const second = location(bus);
    hub.attach(first);
    hub.attach(second);
    await flush();

    for (const push of bus) push({ id: 'evt_1', type: 'session.deleted', data: { sessionID: 'ses_a' } });
    await flush();

    expect(handled).toEqual(['second:ses_a']);
    expect(first.subscriptions + second.subscriptions).toBe(1);
    hub.close();
  });

  it("falls back to the older location's handler when the newer location unloads", async () => {
    const bus = new Set<(event: FakeEvent) => void>();
    const hub = createEventHub();
    const handled: string[] = [];
    hub.on('session.deleted', 'session-end', event => {
      handled.push(`first:${event.data.sessionID}`);
    });
    const removeSecond = hub.on('session.deleted', 'session-end', event => {
      handled.push(`second:${event.data.sessionID}`);
    });
    hub.attach(location(bus));
    await flush();

    removeSecond();
    for (const push of bus) push({ id: 'evt_1', type: 'session.deleted', data: { sessionID: 'ses_a' } });
    await flush();

    expect(handled).toEqual(['first:ses_a']);
    hub.close();
  });

  it('keeps handling events after the owning location unloads, without repeating one', async () => {
    const bus = new Set<(event: FakeEvent) => void>();
    const hub = createEventHub();
    const handled: string[] = [];
    hub.on('session.deleted', 'session-end', event => {
      handled.push(event.data.sessionID);
    });
    const owner = location(bus);
    const other = location(bus);
    const detachOwner = hub.attach(owner);
    hub.attach(other);
    await flush();
    for (const push of bus) push({ id: 'evt_1', type: 'session.deleted', data: { sessionID: 'ses_a' } });
    await flush();

    detachOwner();
    await flush();
    // The new stream may replay an event the old one delivered.
    for (const push of bus) push({ id: 'evt_1', type: 'session.deleted', data: { sessionID: 'ses_a' } });
    for (const push of bus) push({ id: 'evt_2', type: 'session.deleted', data: { sessionID: 'ses_b' } });
    await flush();

    expect(handled).toEqual(['ses_a', 'ses_b']);
    expect(other.subscriptions).toBe(1);
    hub.close();
  });

  it('keeps dispatching when one handler throws', async () => {
    const bus = new Set<(event: FakeEvent) => void>();
    const hub = createEventHub();
    const handled: string[] = [];
    hub.on('session.deleted', 'lifecycle', () => {
      throw new Error('broken handler');
    });
    hub.on('session.deleted', 'session-end', event => {
      handled.push(event.data.sessionID);
    });
    hub.attach(location(bus));
    await flush();
    for (const push of bus) push({ id: 'evt_1', type: 'session.deleted', data: { sessionID: 'ses_a' } });
    for (const push of bus) push({ id: 'evt_2', type: 'session.deleted', data: { sessionID: 'ses_b' } });
    await flush();

    expect(handled).toEqual(['ses_a', 'ses_b']);
    hub.close();
  });

  // The revert boundary must be read when the revert is staged: the committed event arrives after
  // OpenCode deleted the reverted rows.
  it('delivers staged and cleared reverts along with the commit', async () => {
    const bus = new Set<(event: FakeEvent) => void>();
    const hub = createEventHub();
    const handled: string[] = [];
    hub.on('session.revert.staged', 'lifecycle', event => {
      handled.push(`staged:${event.data.sessionID}:${event.data.revert.messageID}`);
    });
    hub.on('session.revert.cleared', 'lifecycle', event => {
      handled.push(`cleared:${event.data.sessionID}`);
    });
    hub.on('session.revert.committed', 'lifecycle', event => {
      handled.push(`committed:${event.data.sessionID}:${event.data.to}`);
    });
    hub.attach(location(bus));
    await flush();

    const events: FakeEvent[] = [
      { id: 'evt_1', type: 'session.revert.staged', data: { sessionID: 'ses_a', revert: { messageID: 'msg_3' } } },
      { id: 'evt_2', type: 'session.revert.cleared', data: { sessionID: 'ses_a' } },
      { id: 'evt_3', type: 'session.revert.staged', data: { sessionID: 'ses_a', revert: { messageID: 'msg_5' } } },
      { id: 'evt_4', type: 'session.text.delta', data: { sessionID: 'ses_a' } },
      { id: 'evt_5', type: 'session.revert.committed', data: { sessionID: 'ses_a', to: 'msg_5' } },
    ];
    for (const event of events) for (const push of bus) push(event);
    await flush();

    expect(handled).toEqual([
      'staged:ses_a:msg_3',
      'cleared:ses_a',
      'staged:ses_a:msg_5',
      'committed:ses_a:msg_5',
    ]);
    hub.close();
  });

  it('commits a revert only after its slow staged handler finished, without holding up other sessions', async () => {
    const bus = new Set<(event: FakeEvent) => void>();
    const hub = createEventHub();
    const log: string[] = [];
    let release!: () => void;
    const slowRead = new Promise<void>(resolve => (release = resolve));
    hub.on('session.revert.staged', 'lifecycle', async event => {
      log.push(`staged:start:${event.data.sessionID}`);
      // Stands in for reading the rows before OpenCode deletes them.
      if (event.data.sessionID === 'ses_a') await slowRead;
      log.push(`staged:end:${event.data.sessionID}`);
    });
    hub.on('session.revert.committed', 'lifecycle', event => {
      log.push(`committed:${event.data.sessionID}`);
    });
    hub.attach(location(bus));
    await flush();

    const events: FakeEvent[] = [
      { id: 'evt_1', type: 'session.revert.staged', data: { sessionID: 'ses_a', revert: { messageID: 'msg_3' } } },
      { id: 'evt_2', type: 'session.revert.committed', data: { sessionID: 'ses_a', to: 'msg_3' } },
      { id: 'evt_3', type: 'session.revert.staged', data: { sessionID: 'ses_b', revert: { messageID: 'msg_9' } } },
      { id: 'evt_4', type: 'session.revert.committed', data: { sessionID: 'ses_b', to: 'msg_9' } },
    ];
    for (const event of events) for (const push of bus) push(event);
    await flush();
    // Session b finished while session a still waits on its read; a has not committed.
    expect(log).toEqual([
      'staged:start:ses_a',
      'staged:start:ses_b',
      'staged:end:ses_b',
      'committed:ses_b',
    ]);

    release();
    await flush();
    expect(log.slice(4)).toEqual(['staged:end:ses_a', 'committed:ses_a']);
    hub.close();
  });

  it('keeps handling a session after one of its handlers failed', async () => {
    const bus = new Set<(event: FakeEvent) => void>();
    const hub = createEventHub();
    const handled: string[] = [];
    hub.on('session.revert.staged', 'lifecycle', () => {
      throw new Error('broken read');
    });
    hub.on('session.revert.committed', 'lifecycle', event => {
      handled.push(event.data.to);
    });
    hub.attach(location(bus));
    await flush();
    const events: FakeEvent[] = [
      { id: 'evt_1', type: 'session.revert.staged', data: { sessionID: 'ses_a', revert: { messageID: 'msg_3' } } },
      { id: 'evt_2', type: 'session.revert.committed', data: { sessionID: 'ses_a', to: 'msg_3' } },
    ];
    for (const event of events) for (const push of bus) push(event);
    await flush();
    expect(handled).toEqual(['msg_3']);
    hub.close();
  });

  // An interrupt must reach the abort controller while the turn it stops still runs, even when
  // an earlier event's handler of the session waits on that turn.
  it('handles an interrupt at once while an earlier event of the session is still being handled', async () => {
    const bus = new Set<(event: FakeEvent) => void>();
    const hub = createEventHub();
    const log: string[] = [];
    let releaseTurn!: () => void;
    const turnHeld = new Promise<void>(resolve => (releaseTurn = resolve));
    hub.on('session.revert.staged', 'lifecycle', async () => {
      log.push('staged:start');
      await turnHeld;
      log.push('staged:end');
    });
    hub.on('session.execution.interrupted', 'session-end', () => {
      log.push('interrupted');
      releaseTurn();
    });
    hub.attach(location(bus));
    await flush();
    const events: FakeEvent[] = [
      { id: 'evt_1', type: 'session.revert.staged', data: { sessionID: 'ses_a', revert: { messageID: 'msg_3' } } },
      { id: 'evt_2', type: 'session.execution.interrupted', data: { sessionID: 'ses_a', reason: 'user' } },
    ];
    for (const event of events) for (const push of bus) push(event);
    await flush();
    expect(log).toEqual(['staged:start', 'interrupted', 'staged:end']);
    hub.close();
  });

  it('moves a session on when a handler never settles, and says which one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const bus = new Set<(event: FakeEvent) => void>();
      const hub = createEventHub();
      const handled: string[] = [];
      hub.on('session.revert.staged', 'lifecycle', () => new Promise<void>(() => {}));
      hub.on('session.revert.committed', 'lifecycle', event => {
        handled.push(event.data.to);
      });
      hub.attach(location(bus));
      await vi.advanceTimersByTimeAsync(10);
      const events: FakeEvent[] = [
        { id: 'evt_1', type: 'session.revert.staged', data: { sessionID: 'ses_a', revert: { messageID: 'msg_3' } } },
        { id: 'evt_2', type: 'session.revert.committed', data: { sessionID: 'ses_a', to: 'msg_3' } },
      ];
      for (const event of events) for (const push of bus) push(event);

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
