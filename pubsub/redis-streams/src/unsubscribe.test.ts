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
    isReady?: boolean;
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
    isOpen?: boolean;
    isReady?: boolean;
    on: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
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
      destroy: vi.fn(),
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

  it('tears down a subscription whose reader was already opening when unsubscribe ran', async () => {
    const connectGate = deferred<void>();
    reader.connect = vi.fn(() => connectGate.promise);
    const cb = vi.fn();
    const sub = ps.subscribe('topic', cb);
    await vi.advanceTimersByTimeAsync(0); // setup is now connecting the reader
    expect(reader.connect).toHaveBeenCalledTimes(1);
    await ps.unsubscribe('topic', cb); // returns without waiting on the connect
    expect(reader.quit).not.toHaveBeenCalled();
    connectGate.resolve();
    read.resolve(null);
    await sub;
    // The setup tears down what it built once it sees the cancellation.
    expect(reader.quit).toHaveBeenCalledTimes(1);
    expect(writer.xGroupDestroy).toHaveBeenCalledTimes(1);
  });

  it('unsubscribe returns at once and cancels a subscribe still waiting on Redis (#33468)', async () => {
    const writerGate = deferred<void>();
    writer.isOpen = false;
    writer.connect = vi.fn(async () => {
      await writerGate.promise;
      writer.isOpen = true;
    });
    const cb = vi.fn();
    const sub = ps.subscribe('topic', cb);
    let stopped = false;
    void ps.unsubscribe('topic', cb).then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(true);
    writerGate.resolve();
    await sub;
    expect(writer.duplicate).not.toHaveBeenCalled();
    expect(reader.xReadGroup).not.toHaveBeenCalled();
  });

  it('never starts a read for a subscribe cancelled while its reader was opening (#33468)', async () => {
    const connectGate = deferred<void>();
    reader.connect = vi.fn(() => connectGate.promise);
    const cb = vi.fn();
    const sub = ps.subscribe('topic', cb);
    await vi.advanceTimersByTimeAsync(0);
    await ps.unsubscribe('topic', cb);
    connectGate.resolve();
    await sub;
    await vi.advanceTimersByTimeAsync(0);
    expect(reader.xReadGroup).not.toHaveBeenCalled();
    expect(reader.quit).toHaveBeenCalledTimes(1);
  });

  it('lets a fresh subscribe set up after an earlier one was cancelled (#33468)', async () => {
    const writerGate = deferred<void>();
    writer.isOpen = false;
    writer.connect = vi.fn(async () => {
      await writerGate.promise;
      writer.isOpen = true;
    });
    const cb = vi.fn();
    const first = ps.subscribe('topic', cb);
    await ps.unsubscribe('topic', cb);
    const second = ps.subscribe('topic', cb);
    expect(second).not.toBe(first);
    writerGate.resolve();
    await first;
    await vi.advanceTimersByTimeAsync(0);
    expect(reader.xReadGroup).toHaveBeenCalled();
    read.resolve(null);
    await ps.unsubscribe('topic', cb);
    await second;
  });

  it('opens no reader and destroys the private group when cancelled during group creation (#33468)', async () => {
    const created = deferred<void>();
    writer.xGroupCreate.mockImplementationOnce(() => created.promise);
    const cb = vi.fn();
    const sub = ps.subscribe('topic', cb);
    await vi.advanceTimersByTimeAsync(0);
    await ps.unsubscribe('topic', cb);
    created.resolve();
    await expect(sub).resolves.toBeUndefined();
    expect(writer.duplicate).not.toHaveBeenCalled();
    expect(writer.xGroupDestroy).toHaveBeenCalledTimes(1);
  });

  it('close() waits for a cancelled setup to destroy its group before quitting the writer (#33468)', async () => {
    const created = deferred<void>();
    const destroyed = deferred<void>();
    writer.xGroupCreate.mockImplementationOnce(() => created.promise);
    writer.xGroupDestroy.mockImplementationOnce(() => destroyed.promise);
    const cb = vi.fn();
    void ps.subscribe('topic', cb);
    await vi.advanceTimersByTimeAsync(0);
    await ps.unsubscribe('topic', cb);
    const closing = ps.close();
    created.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(writer.xGroupDestroy).toHaveBeenCalledTimes(1);
    expect(writer.quit).not.toHaveBeenCalled();
    destroyed.resolve();
    await closing;
    expect(writer.quit).toHaveBeenCalledTimes(1);
  });

  it('hands fan-out setup to a waiting subscriber when the opener is cancelled (#33468)', async () => {
    const created = deferred<void>();
    writer.xGroupCreate.mockImplementationOnce(() => created.promise);
    const first = vi.fn();
    const second = vi.fn();
    void ps.subscribe('topic', first);
    await vi.advanceTimersByTimeAsync(0);
    const waiting = ps.subscribe('topic', second);
    await ps.unsubscribe('topic', first);
    created.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await waiting;
    await vi.advanceTimersByTimeAsync(0);
    expect(reader.xReadGroup).toHaveBeenCalledTimes(1);
  });

  it("leaves a replacement subscription alone when a cancelled attempt's setup finishes late (#33468)", async () => {
    const connected = deferred<void>();
    const late = { ...reader, connect: vi.fn(() => connected.promise), quit: vi.fn() };
    const replacement = { ...reader, connect: vi.fn(), quit: vi.fn(), xReadGroup: vi.fn(() => read.promise) };
    writer.duplicate.mockReturnValueOnce(late).mockReturnValueOnce(replacement);
    const cb = vi.fn();
    void ps.subscribe('topic', cb, { group: 'workers' });
    await vi.advanceTimersByTimeAsync(0);
    expect(late.connect).toHaveBeenCalled();
    await ps.unsubscribe('topic', cb);
    await ps.subscribe('topic', cb, { group: 'workers' });
    connected.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(late.quit).toHaveBeenCalledTimes(1);
    expect(replacement.quit).not.toHaveBeenCalled();
  });

  it('delivers no replayed entry to a fan-out member that unsubscribes mid-join (#33468)', async () => {
    const page = deferred<typeof entries>();
    const opener = vi.fn();
    await ps.subscribe('topic', opener);
    // The shared fan-out group has delivered all ten entries, so the joiner replays them.
    const group = writer.xGroupCreate.mock.calls[0]![1] as string;
    Object.assign(writer, {
      xInfoGroups: vi.fn(async () => [{ name: group, 'last-delivered-id': '10-0' }]),
      xRange: vi.fn(() => page.promise),
    });
    const joiner = vi.fn();
    const joining = ps.subscribe('topic', joiner);
    await vi.advanceTimersByTimeAsync(0);
    await ps.unsubscribe('topic', joiner);
    page.resolve(entries);
    await joining;
    await vi.advanceTimersByTimeAsync(0);
    expect(joiner).not.toHaveBeenCalled();
  });

  it('stops the fan-out reader when its last member leaves through a cancelled join (#33468)', async () => {
    const info = deferred<unknown[]>();
    const opener = vi.fn();
    await ps.subscribe('topic', opener);
    Object.assign(writer, { xInfoGroups: vi.fn(() => info.promise) });
    const joiner = vi.fn();
    const joining = ps.subscribe('topic', joiner);
    await vi.advanceTimersByTimeAsync(0);
    await ps.unsubscribe('topic', opener);
    await ps.unsubscribe('topic', joiner);
    // Stopping the reader unblocks its pending read.
    writer.sendCommand.mockImplementation(async (args: string[]) => {
      if (args[0] === 'CLIENT' && args[1] === 'UNBLOCK') read.resolve(null);
      return 1;
    });
    info.resolve([]);
    await vi.advanceTimersByTimeAsync(0);
    await joining;
    await ps.close();
    expect(reader.quit).toHaveBeenCalledTimes(1);
    expect(writer.xGroupDestroy).toHaveBeenCalled();
  });

  it('stops handing buffered entries to a joiner that unsubscribes from one (#33468)', async () => {
    const info = deferred<unknown[]>();
    const opener = vi.fn();
    await ps.subscribe('topic', opener);
    Object.assign(writer, { xInfoGroups: vi.fn(() => info.promise) });
    const joiner = vi.fn(async () => {
      await ps.unsubscribe('topic', joiner);
    });
    const joining = ps.subscribe('topic', joiner);
    await vi.advanceTimersByTimeAsync(0);
    // The shared reader delivers while the joiner is still joining, so it buffers them.
    const first = read;
    read = deferred<ReadReply>();
    first.resolve([{ name: 'topic', messages: entries }]);
    await vi.advanceTimersByTimeAsync(0);
    info.resolve([]);
    await joining;
    await vi.advanceTimersByTimeAsync(0);
    expect(joiner).toHaveBeenCalledTimes(1);
    // ...and its unsubscribe really removed it: the next read reaches only the opener.
    opener.mockClear();
    const next = read;
    read = deferred<ReadReply>();
    next.resolve([{ name: 'topic', messages: [{ ...entries[0]!, id: '11-0' }] }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(opener).toHaveBeenCalled();
    expect(joiner).toHaveBeenCalledTimes(1);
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
    await vi.advanceTimersByTimeAsync(0); // setup is now connecting the reader
    const stop = ps.unsubscribe('topic', cb); // cancels the pending subscribe
    const close = ps.close(); // waits on it
    connectGate.reject(new Error('connect refused'));
    // The caller already left, so the late setup error is not theirs (#33468).
    await expect(sub).resolves.toBeUndefined();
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
    expect(reader.sendCommand).toHaveBeenCalledWith(['CLIENT', 'ID'], expect.anything());
  });

  it("cancels the reader's blocking read before closing it", async () => {
    const cb = vi.fn();
    await ps.subscribe('topic', cb);
    const stop = ps.unsubscribe('topic', cb);
    read.resolve(null);
    await stop;
    // The unblock must be issued before the close, otherwise quit() would wait
    // out the rest of the blocking read.
    expect(writer.sendCommand).toHaveBeenCalledWith(['CLIENT', 'UNBLOCK', '42', 'TIMEOUT'], {
      abortSignal: expect.any(AbortSignal),
    });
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

  const unblockCalls = () =>
    writer.sendCommand.mock.calls.filter(
      ([args]) => (args as string[])[0] === 'CLIENT' && (args as string[])[1] === 'UNBLOCK',
    );

  it('skips CLIENT UNBLOCK while the writer is reconnecting, so nothing is queued behind the outage', async () => {
    const cb = vi.fn();
    await ps.subscribe('topic', cb, { group: 'workers' });
    writer.isReady = false;
    const stop = ps.unsubscribe('topic', cb);
    read.resolve(null);
    await stop;
    expect(unblockCalls()).toHaveLength(0);
    expect(reader.quit).toHaveBeenCalledTimes(1);
  });

  it('skips CLIENT UNBLOCK and destroys a reconnecting reader', async () => {
    const cb = vi.fn();
    await ps.subscribe('topic', cb, { group: 'workers' });
    reader.isOpen = true;
    reader.isReady = false;
    const stop = ps.unsubscribe('topic', cb);
    read.resolve(null);
    await stop;
    expect(unblockCalls()).toHaveLength(0);
    expect(reader.destroy).toHaveBeenCalledTimes(1);
    expect(reader.quit).not.toHaveBeenCalled();
  });

  it('bounds a CLIENT UNBLOCK that never answers and aborts it', async () => {
    let signal: AbortSignal | undefined;
    writer.sendCommand = vi.fn((args: string[], options?: { abortSignal?: AbortSignal }) => {
      if (args[1] !== 'UNBLOCK') return Promise.resolve(1);
      signal = options?.abortSignal;
      return new Promise(() => {});
    });
    const cb = vi.fn();
    await ps.subscribe('topic', cb, { group: 'workers' });
    let finished = false;
    const stop = ps.unsubscribe('topic', cb).then(() => {
      finished = true;
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(finished).toBe(false);
    expect(reader.quit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60);
    // The bound passed: the queued command is aborted and the reader is closed.
    expect(signal?.aborted).toBe(true);
    expect(reader.quit).toHaveBeenCalledTimes(1);
    read.resolve(null);
    await stop;
    expect(finished).toBe(true);
  });

  it.each(['reconnecting', 'node-reconnecting'])(
    'forgets the reader id on %s and re-captures it before the next read',
    async event => {
      const cb = vi.fn();
      await ps.subscribe('topic', cb, { group: 'workers' });
      expect(reader.sendCommand).toHaveBeenCalledTimes(1);
      const handler = reader.on.mock.calls.find(([name]) => name === event)?.[1] as () => void;
      handler();
      // A stale id must never be unblocked; the next read re-captures first.
      const nextRead = deferred<ReadReply>();
      reader.xReadGroup.mockImplementation(() => nextRead.promise);
      read.resolve(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(reader.sendCommand).toHaveBeenCalledTimes(2);
      expect(reader.sendCommand.mock.invocationCallOrder[1]).toBeLessThan(
        reader.xReadGroup.mock.invocationCallOrder[1]!,
      );
      const stop = ps.unsubscribe('topic', cb);
      nextRead.resolve(null);
      await stop;
      expect(unblockCalls()).toHaveLength(1);
    },
  );

  it('sends no CLIENT UNBLOCK between a reconnect and the re-capture', async () => {
    const cb = vi.fn();
    await ps.subscribe('topic', cb, { group: 'workers' });
    const handler = reader.on.mock.calls.find(([name]) => name === 'reconnecting')?.[1] as () => void;
    handler();
    const stop = ps.unsubscribe('topic', cb);
    read.resolve(null);
    await stop;
    expect(unblockCalls()).toHaveLength(0);
  });
});
