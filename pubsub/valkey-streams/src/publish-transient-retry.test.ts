import { ConnectionError, RequestError, TimeoutError } from '@valkey/valkey-glide';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PublishRetryBudgetExhaustedError, ValkeyStreamsPubSub } from './index';

const clients = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('./client.js', () => ({ createClient: clients.create }));

function makeWriter(xAdd: (...args: unknown[]) => Promise<unknown>) {
  const writer = {
    isOpen: false,
    on: vi.fn(),
    connect: vi.fn(async () => {
      writer.isOpen = true;
    }),
    quit: vi.fn(async () => {}),
    configGet: vi.fn(async () => ({ 'maxmemory-policy': 'noeviction' })),
    xAdd: vi.fn(xAdd),
  };
  clients.create.mockReturnValue(writer);
  return writer;
}

// A dropped connection or a server still loading fails the XADD in flight.
// Without a retry the event is lost (#29638, same as #29504 for redis-streams).
describe('publish retries transient Valkey failures', () => {
  afterEach(() => {
    clients.create.mockReset();
  });

  it.each([
    ['ConnectionError', new ConnectionError('connection dropped')],
    ['TimeoutError', new TimeoutError('request timed out')],
    ['LOADING reply', new RequestError('LOADING Valkey is loading the dataset in memory')],
  ])('retries after a %s and delivers the event', async (_, error) => {
    let calls = 0;
    const writer = makeWriter(async () => {
      calls++;
      if (calls === 1) throw error;
      return '1-0';
    });
    const pubsub = new ValkeyStreamsPubSub({ streamIdleTtlMs: 0 });

    await pubsub.publish('workflows', { type: 'workflow.step.end', data: {}, runId: 'r1' });

    expect(writer.xAdd).toHaveBeenCalledTimes(2);
  });

  it('does not retry a non-transient server error', async () => {
    const writer = makeWriter(async () => {
      throw new RequestError('WRONGTYPE Operation against a key holding the wrong kind of value');
    });
    const pubsub = new ValkeyStreamsPubSub({ streamIdleTtlMs: 0 });

    await expect(pubsub.publish('workflows', { type: 'x', data: {}, runId: 'r1' })).rejects.toThrow(/WRONGTYPE/);
    expect(writer.xAdd).toHaveBeenCalledTimes(1);
  });

  it('gives up with PublishRetryBudgetExhaustedError when an attempt never settles', async () => {
    makeWriter(() => new Promise(() => {}));
    const pubsub = new ValkeyStreamsPubSub({ streamIdleTtlMs: 0, publishRetryBudgetMs: 50 });

    await expect(pubsub.publish('workflows', { type: 'x', data: {}, runId: 'r1' })).rejects.toBeInstanceOf(
      PublishRetryBudgetExhaustedError,
    );
  });
});
