import type { EventCallback } from '@mastra/core/events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedisStreamsPubSub } from './index';

const clients = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('redis', () => ({ createClient: clients.create }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const entries = Array.from({ length: 10 }, (_, i) => ({
  id: `${i + 1}-0`,
  message: { event: JSON.stringify({ id: String(i), type: 'test', data: {}, runId: 'run' }) },
}));
type ReadReply = { name: string; messages: typeof entries }[] | null;
// Reply of the reclaim loop's claim script: id, flat fields, delivery count.
type ClaimReply = [string, string[], number][];

describe('unsubscribe acquired batches', () => {
  let ps: RedisStreamsPubSub;
  let read: ReturnType<typeof deferred<ReadReply>>;
  let claim: ReturnType<typeof deferred<ClaimReply>>;
  let writer: {
    isOpen: boolean;
    on: ReturnType<typeof vi.fn>;
    connect: ReturnType<typeof vi.fn>;
    quit: ReturnType<typeof vi.fn>;
    xGroupCreate: ReturnType<typeof vi.fn>;
    xGroupDestroy: ReturnType<typeof vi.fn>;
    xPendingRange: ReturnType<typeof vi.fn>;
    eval: ReturnType<typeof vi.fn>;
    duplicate: ReturnType<typeof vi.fn>;
    sendCommand: ReturnType<typeof vi.fn>;
  };
  let reader: {
    on: ReturnType<typeof vi.fn>;
    connect: ReturnType<typeof vi.fn>;
    quit: ReturnType<typeof vi.fn>;
    xReadGroup: ReturnType<typeof vi.fn>;
    sendCommand: ReturnType<typeof vi.fn>;
  };
  beforeEach(() => {
    vi.useFakeTimers();
    read = deferred<ReadReply>();
    claim = deferred<ClaimReply>();
    writer = {
      isOpen: true,
      on: vi.fn(),
      connect: vi.fn(),
      quit: vi.fn(),
      xGroupCreate: vi.fn(),
      xGroupDestroy: vi.fn(async () => {}),
      xPendingRange: vi.fn(async () =>
        entries.map(e => ({ id: e.id, consumer: 'c', millisecondsSinceLastDelivery: 1, deliveriesCounter: 1 })),
      ),
      // The reclaim loop claims through a Lua script.
      eval: vi.fn(() => claim.promise),
      // Readers are created from the writer with duplicate().
      duplicate: vi.fn(() => reader),
      // CLIENT UNBLOCK reply: 1 when a client was actually unblocked.
      sendCommand: vi.fn(async () => 1),
    };
    reader = {
      on: vi.fn(),
      connect: vi.fn(),
      quit: vi.fn(),
      xReadGroup: vi.fn(() => read.promise),
      // CLIENT ID reply: the reader connection's id.
      sendCommand: vi.fn(async () => 42),
    };
    clients.create.mockReset().mockReturnValueOnce(writer);
    // The fake writer models bare XGROUP CREATE / XADD (no MULTI); the idle-TTL
    // MULTI path is covered against real Redis in connection-and-cleanup.test.ts.
    ps = new RedisStreamsPubSub({ reclaimIntervalMs: 10, streamIdleTtlMs: 0 });
  });
  afterEach(async () => {
    read.resolve(null);
    claim.resolve([]);
    await ps.close();
    vi.useRealTimers();
  });

  it.each([true, false])('drains the read batch with grouped=%s without awaiting callbacks', async grouped => {
    const delivered: string[] = [];
    const stopped = deferred<void>();
    const callbackGate = deferred<void>();
    const cb: EventCallback = async event => {
      delivered.push(event.id);
      if (delivered.length === 1) {
        await ps.unsubscribe('topic', cb);
        stopped.resolve();
      } else await callbackGate.promise;
    };
    try {
      await ps.subscribe('topic', cb, grouped ? { group: 'workers' } : undefined);
      read.resolve([{ name: 'topic', messages: entries }]);
      await stopped.promise;
      expect(delivered).toEqual(entries.map((_, i) => String(i)));
      expect(reader.xReadGroup).toHaveBeenCalledTimes(1);
      expect(writer.xGroupDestroy).toHaveBeenCalledTimes(grouped ? 0 : 1);
    } finally {
      callbackGate.resolve();
    }
  });

  it('joins a read reply returned after stop, including overlapping close and unsubscribe', async () => {
    const cb = vi.fn();
    await ps.subscribe('topic', cb);
    const stop = ps.unsubscribe('topic', cb);
    let secondStopFinished = false;
    const secondStop = ps.unsubscribe('topic', cb).then(() => {
      secondStopFinished = true;
    });
    const close = ps.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(secondStopFinished).toBe(false);
    expect(writer.quit).not.toHaveBeenCalled();
    read.resolve([{ name: 'topic', messages: entries }]);
    await Promise.all([stop, secondStop, close]);
    expect(cb).toHaveBeenCalledTimes(10);
    expect(writer.xGroupDestroy.mock.invocationCallOrder[0]).toBeGreaterThan(cb.mock.invocationCallOrder[9]!);
    expect(writer.quit.mock.invocationCallOrder[0]).toBeGreaterThan(writer.xGroupDestroy.mock.invocationCallOrder[0]!);
  });

  it.each(['unsubscribe', 'close', 'before-reply'] as const)('drains an active claim on %s', async mode => {
    const delivered: string[] = [];
    let stop: Promise<void> | undefined;
    const cb: EventCallback = event => {
      delivered.push(event.id);
      if (delivered.length === 1 && mode !== 'before-reply') {
        stop = mode === 'close' ? ps.close() : ps.unsubscribe('topic', cb);
        read.resolve(null);
      }
    };
    await ps.subscribe('topic', cb, { group: 'workers' });
    await vi.advanceTimersByTimeAsync(10);
    expect(writer.eval).toHaveBeenCalledTimes(1);
    if (mode === 'before-reply') {
      stop = Promise.all([ps.unsubscribe('topic', cb), ps.close()]).then(() => {});
      read.resolve(null);
      let finished = false;
      void stop.then(() => {
        finished = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(finished).toBe(false);
      expect(writer.quit).not.toHaveBeenCalled();
    }
    claim.resolve(entries.map(e => [e.id, ['event', e.message.event], 2]));
    await vi.advanceTimersByTimeAsync(0);
    await stop;
    expect(delivered).toHaveLength(10);
    await vi.advanceTimersByTimeAsync(100);
    expect(writer.eval).toHaveBeenCalledTimes(1);
    expect(writer.xGroupDestroy).not.toHaveBeenCalled();
  });

  it('joins a failed in-flight claim without rescheduling', async () => {
    const cb = vi.fn();
    await ps.subscribe('topic', cb, { group: 'workers' });
    await vi.advanceTimersByTimeAsync(10);
    const stop = ps.unsubscribe('topic', cb);
    read.resolve(null);
    claim.reject(new Error('connection lost'));
    await stop;
    await vi.advanceTimersByTimeAsync(100);
    expect(writer.eval).toHaveBeenCalledTimes(1);
    expect(cb).not.toHaveBeenCalled();
  });

  it('tears down a subscription whose subscribe round trip was still in flight when unsubscribe ran', async () => {
    const connectGate = deferred<void>();
    reader.connect = vi.fn(() => connectGate.promise);
    const cb = vi.fn();
    const sub = ps.subscribe('topic', cb);
    const stop = ps.unsubscribe('topic', cb); // subscribe has not registered yet
    await vi.advanceTimersByTimeAsync(0);
    expect(reader.quit).not.toHaveBeenCalled();
    connectGate.resolve();
    read.resolve(null);
    await Promise.all([sub, stop]);
    // Without awaiting the pending subscribe, unsubscribe would no-op and leak
    // the reader connection plus its blocked read loop.
    expect(reader.quit).toHaveBeenCalledTimes(1);
    expect(writer.xGroupDestroy).toHaveBeenCalledTimes(1);
  });

  it('close() tears down a subscription registered by an in-flight subscribe', async () => {
    const connectGate = deferred<void>();
    reader.connect = vi.fn(() => connectGate.promise);
    const cb = vi.fn();
    const sub = ps.subscribe('topic', cb);
    const close = ps.close();
    connectGate.resolve();
    read.resolve(null);
    await Promise.all([sub, close]);
    expect(reader.quit).toHaveBeenCalledTimes(1);
    expect(writer.quit).toHaveBeenCalledTimes(1);
  });

  it('resolves unsubscribe and close when the awaited in-flight subscribe rejects', async () => {
    const connectGate = deferred<void>();
    reader.connect = vi.fn(() => connectGate.promise);
    const cb = vi.fn();
    const sub = ps.subscribe('topic', cb);
    const stop = ps.unsubscribe('topic', cb); // waits on the pending subscribe
    const close = ps.close(); // so does close
    connectGate.reject(new Error('connect refused'));
    await expect(sub).rejects.toThrow('connect refused');
    // A rejected subscribe never registered, so both teardowns must settle
    // cleanly with nothing left behind — not hang on the failed promise.
    await expect(stop).resolves.toBeUndefined();
    await expect(close).resolves.toBeUndefined();
    expect(reader.quit).not.toHaveBeenCalled();
    expect(writer.quit).toHaveBeenCalledTimes(1);
    await expect(ps.subscribe('topic', cb)).rejects.toThrow('closed');
  });

  it('deduplicates concurrent subscribes for the same topic and callback', async () => {
    const connectGate = deferred<void>();
    reader.connect = vi.fn(() => connectGate.promise);
    const cb = vi.fn();
    const first = ps.subscribe('topic', cb);
    const second = ps.subscribe('topic', cb);
    connectGate.resolve();
    await Promise.all([first, second]);
    expect(writer.xGroupCreate).toHaveBeenCalledTimes(1);
    expect(writer.duplicate).toHaveBeenCalledTimes(1);
  });

  it('captures the reader id at subscribe time', async () => {
    const cb = vi.fn();
    await ps.subscribe('topic', cb);
    expect(reader.sendCommand).toHaveBeenCalledWith(['CLIENT', 'ID']);
  });

  it("cancels the reader's blocking read before closing it", async () => {
    const cb = vi.fn();
    await ps.subscribe('topic', cb);
    const stop = ps.unsubscribe('topic', cb);
    read.resolve(null);
    await stop;
    // The unblock must be issued before the close, otherwise quit() would wait
    // out the rest of the blocking read.
    expect(writer.sendCommand).toHaveBeenCalledWith(['CLIENT', 'UNBLOCK', '42', 'TIMEOUT']);
    expect(writer.sendCommand.mock.invocationCallOrder[0]).toBeLessThan(reader.quit.mock.invocationCallOrder[0]!);
  });

  it('resolves unsubscribe while the read is still idle', async () => {
    // Model real Redis: CLIENT UNBLOCK makes the parked read return nil, so the
    // loop can exit. Without the cancel this read never settles and the loop
    // join in #stopSubscription would hang.
    writer.sendCommand = vi.fn(async (args: string[]) => {
      if (args[0] === 'CLIENT' && args[1] === 'UNBLOCK') read.resolve(null);
      return 1;
    });
    const cb = vi.fn();
    await ps.subscribe('topic', cb);
    await ps.unsubscribe('topic', cb);
    expect(reader.quit).toHaveBeenCalledTimes(1);
  });

  it('still drains a reply that arrives after stop was requested', async () => {
    const cb = vi.fn();
    await ps.subscribe('topic', cb);
    const stop = ps.unsubscribe('topic', cb);
    await vi.advanceTimersByTimeAsync(0);
    // The unblock was a no-op (a reply was already on its way); that batch must
    // still reach the callbacks as before, not be discarded by the close.
    read.resolve([{ name: 'topic', messages: entries }]);
    await stop;
    expect(cb).toHaveBeenCalledTimes(10);
    expect(reader.quit).toHaveBeenCalledTimes(1);
  });

  it('falls back to a plain quit when CLIENT UNBLOCK fails', async () => {
    writer.sendCommand = vi.fn(async (args: string[]) => {
      if (args[0] === 'CLIENT' && args[1] === 'UNBLOCK') throw new Error('NOPERM');
      return 1;
    });
    const cb = vi.fn();
    await ps.subscribe('topic', cb);
    const stop = ps.unsubscribe('topic', cb);
    read.resolve([{ name: 'topic', messages: entries }]);
    await stop;
    expect(reader.quit).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledTimes(10);
  });
});
