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

// How stop drives node-redis itself. What a subscriber sees when it stops is
// covered against a real server in the shared suite.
describe('unsubscribe and the node-redis reader', () => {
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
    // The fake writer models bare XGROUP CREATE / XADD, not the idle-TTL MULTI.
    ps = new RedisStreamsPubSub({ reclaimIntervalMs: 10, streamIdleTtlMs: 0 });
  });
  afterEach(async () => {
    read.resolve(null);
    claim.resolve([]);
    await ps.close();
    vi.useRealTimers();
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

  it("cancels the reader's blocking read before closing it", async () => {
    const cb = vi.fn();
    await ps.subscribe('topic', cb);
    expect(reader.sendCommand).toHaveBeenCalledWith(['CLIENT', 'ID'], expect.anything());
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
