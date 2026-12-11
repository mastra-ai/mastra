import type { RpcEventPayload } from '@opencode/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { status } from '../../test/tui/fixtures/status.js';
import type { MastraOm, RpcSessionActivity, RpcStatus } from '../rpc.js';
import { pluginRpc } from './rpc-client.js';
import type { MastraOmClient, RpcHost } from './rpc-client.js';
import { subscribeEvents } from './tui-rpc.js';

type EventName = 'status.changed' | 'activity';
type Payload<Name extends EventName> = RpcEventPayload<typeof MastraOm, Name>;

/**
 * One event's stream, shared by its subscribers like the client's event stream: `end` finishes
 * every subscription with an error, as a dropped connection does; an aborted signal ends one
 * subscription quietly.
 */
function stream<T>() {
  const subscribers = new Set<{ push(value: T): void; end(): void }>();
  return {
    /** A subscription that yields every value sent after it started. */
    async *iterate(signal?: AbortSignal): AsyncGenerator<T> {
      const queue: T[] = [];
      let ended = false;
      let wake = () => {};
      const subscriber = {
        /** Queues a value and wakes the waiting loop. */
        push(value: T) {
          queue.push(value);
          wake();
        },
        /** Marks the stream ended and wakes the loop. */
        end() {
          ended = true;
          wake();
        },
      };
      subscribers.add(subscriber);
      signal?.addEventListener('abort', () => {
        subscribers.delete(subscriber);
        wake();
      });
      try {
        while (!signal?.aborted) {
          const next = queue.shift();
          if (next !== undefined) {
            yield next;
            continue;
          }
          if (ended) throw new Error('event stream closed');
          await new Promise<void>(resolve => {
            wake = resolve;
          });
        }
      } finally {
        subscribers.delete(subscriber);
      }
    },
    send(value: T) {
      for (const subscriber of [...subscribers]) subscriber.push(value);
    },
    /** Drops the connection: every current subscription ends with an error. */
    end() {
      for (const subscriber of [...subscribers]) subscriber.end();
      subscribers.clear();
    },
    size: () => subscribers.size,
  };
}

type Stream<T> = ReturnType<typeof stream<T>>;

/** An RPC event as the host delivers it. */
function event<Name extends EventName>(name: Name, data: Payload<Name>['data']): Payload<Name> {
  return { id: 'evt_1', created: 0, location: { directory: '/repo' }, type: `rpc.mastra-om.${name}`, data };
}

/**
 * A fake OpenCode client limited to `rpc(definition)` and `plugin.list`. Calls reject the way the
 * promise client does, with a plain `{ type, message, data }` object. A location lists no plugins
 * until `activate` runs, as a cold location does while its plugins load.
 */
function fakeClient() {
  const active = new Set<string>();
  const lists: string[] = [];
  const calls: string[] = [];
  const statusStream = stream<Payload<'status.changed'>>();
  const activityStream = stream<Payload<'activity'>>();
  // A mapped type, so indexing it with the requested name keeps the payload type of that name.
  const streams: { [Name in EventName]: Stream<Payload<Name>> } = {
    'status.changed': statusStream,
    activity: activityStream,
  };
  /** A method this test does not call. */
  const unused = () => Promise.reject(new Error('not used in this test'));
  const rpc: MastraOmClient = {
    'status.get': async (_input, options) => {
      const directory = options?.location?.directory ?? '';
      calls.push(directory);
      // The promise client rejects with a plain object, not an Error.
      if (!active.has(directory)) return Promise.reject({ type: 'rpc.unavailable', message: 'RPC is unavailable' });
      return { status: status(), activity: [] };
    },
    'observations.get': unused,
    'settings.get': unused,
    'settings.set': unused,
    attach: unused,
    clear: unused,
    events: {
      subscribe: (name, options) => streams[name].iterate(options?.signal),
      on: () => () => {},
    },
  };
  const client: RpcHost = {
    rpc: () => rpc,
    plugin: {
      list: async input => {
        const directory = input?.location?.directory ?? '';
        lists.push(directory);
        return { data: active.has(directory) ? [{ id: 'mastra-om' }] : [] };
      },
    },
  };
  return {
    client,
    lists,
    calls,
    statusStream,
    activityStream,
    activate: (directory: string) => active.add(directory),
    deactivate: (directory: string) => active.delete(directory),
  };
}

/** Lets pending promise callbacks and stream loops run. */
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('RPC events', () => {
  it('hands both events to their handlers and stops on request', async () => {
    const fake = fakeClient();
    const rpc = pluginRpc(fake.client);
    const seen: Array<RpcStatus['phase'] | RpcSessionActivity['kind']> = [];
    const stop = subscribeEvents(rpc.events, {
      status: next => seen.push(next.phase),
      activity: entry => seen.push(entry.kind),
    });
    await tick();
    fake.statusStream.send(event('status.changed', { status: status({ phase: 'observing' }) }));
    fake.activityStream.send(event('activity', { sessionID: 'ses_a', at: 1, kind: 'activation', text: '' }));
    await tick();
    expect(seen).toEqual(['observing', 'activation']);
    stop();
    await tick();
    expect(fake.statusStream.size() + fake.activityStream.size()).toBe(0);
  });

  it('logs nothing when the stream drops, since the reconnect recovers', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fake = fakeClient();
    subscribeEvents(pluginRpc(fake.client).events, { status: () => {}, activity: () => {} });
    await tick();
    fake.statusStream.end();
    fake.activityStream.end();
    await tick();
    expect(errors).not.toHaveBeenCalled();
  });
});

