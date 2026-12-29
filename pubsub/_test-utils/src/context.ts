import { randomUUID } from 'node:crypto';
import type { Event, EventCallback, LeaseProvider, PubSub } from '@mastra/core/events';
import { afterEach, beforeEach, it } from 'vitest';
import { StreamsProxy } from './proxy';

/** The options both packages take, under the same names, plus the two each client spells its own way. */
export interface StreamsConfig {
  url?: string;
  keyPrefix?: string;
  blockMs?: number;
  maxStreamLength?: number;
  deleteAcknowledgedTopics?: readonly string[];
  streamIdleTtlMs?: number;
  reclaimIntervalMs?: number;
  reclaimIdleMs?: number;
  maxDeliveryAttempts?: number;
  redeliveryDelayMs?: number;
  inFlightTimeoutMs?: number;
  publishRetryBudgetMs?: number;
  logger?: { debug?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void };
  /** How long the client may take to connect. */
  connectTimeoutMs?: number;
  /** How long the client waits for a reply. */
  requestTimeoutMs?: number;
}

export type StreamsPubSub = PubSub & LeaseProvider & { close(): Promise<void> };

/** Cases one package fails today because it behaves differently, not because its client does. */
export type KnownDifference =
  /** `trimTopic` also deletes entries published while it runs. */
  | 'trim-deletes-later-entries'
  /** `close()` waits for the server to come back while a fan-out subscription is open. */
  | 'close-waits-out-outage'
  /** `close()` does not wait for an unreachable server, so a fan-out group stays on the stream. */
  | 'close-leaves-group-after-outage';

export interface StreamsFixture {
  name: string;
  url: string;
  /** For the throwaway servers of the eviction tests. */
  server: { image: string; binary: string };
  create(config: StreamsConfig): StreamsPubSub;
  /** Run a command on the server at `url`, outside any pubsub. */
  command(args: string[]): Promise<unknown>;
  /** These run as expected failures, so fixing one fails the suite until its entry is removed. */
  knownDifferences?: readonly KnownDifference[];
}

export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await sleep(20)) {
    if (await predicate()) return;
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export const makeEvent = (overrides: Partial<Omit<Event, 'id' | 'createdAt'>> = {}) => ({
  type: 'test',
  data: {},
  runId: 'run-1',
  ...overrides,
});

/** A callback that records every event and acknowledges it. */
export function collector() {
  const events: Event[] = [];
  const cb: EventCallback = async (event, ack) => {
    events.push(event);
    await ack?.();
  };
  return { cb, events, types: () => events.map(event => event.type), runIds: () => events.map(event => event.runId) };
}

export type StreamsContext = ReturnType<typeof createContext>;

/** Per-test instances, a fresh key prefix, and a view of what the server holds. Call inside a `describe`. */
export function createContext(fixture: StreamsFixture) {
  const cleanups: Array<() => Promise<unknown>> = [];
  let keyPrefix = '';

  // Scripts answer the same nested arrays on every client, where direct replies are decoded differently.
  const command = async (...args: Array<string | number>): Promise<any> => {
    const script = 'return cjson.encode({ redis.call(unpack(ARGV)) })';
    return JSON.parse(String(await fixture.command(['EVAL', script, '0', ...args.map(String)])))[0];
  };
  // cjson encodes an empty array as `{}`.
  const list = (reply: any): any[] => (Array.isArray(reply) ? reply : []);
  const key = (topic: string) => `${keyPrefix}:${topic}`;

  beforeEach(() => {
    keyPrefix = `streams-${randomUUID()}`;
  });
  afterEach(async () => {
    // Bounded, so a case that failed with a command still held does not hang the ones after it.
    while (cleanups.length) await Promise.race([cleanups.pop()!().catch(() => {}), sleep(5_000)]);
    for (const leftover of list(await command('KEYS', `${keyPrefix}:*`))) await command('DEL', leftover);
  });

  return {
    fixture,
    command,
    key,
    /** A pubsub that closes after the test. Instances of one test share a key prefix, like processes. */
    create(config: StreamsConfig = {}): StreamsPubSub {
      const pubsub = fixture.create({ url: fixture.url, keyPrefix, blockMs: 50, ...config });
      cleanups.push(() => pubsub.close());
      return pubsub;
    },
    async proxy(): Promise<StreamsProxy> {
      const proxy = await StreamsProxy.start(fixture.url);
      cleanups.push(() => proxy.close());
      return proxy;
    },
    defer: (cleanup: () => Promise<unknown>) => void cleanups.push(cleanup),
    /** `it`, or an expected failure when this package is known to differ. */
    itUnless: (difference: KnownDifference) => (fixture.knownDifferences?.includes(difference) ? it.fails : it),
    length: async (topic: string): Promise<number> => command('XLEN', key(topic)),
    entries: async (topic: string): Promise<Array<{ id: string; event: Event }>> =>
      list(await command('XRANGE', key(topic), '-', '+')).map(([id, fields]) => ({
        id,
        event: JSON.parse(fields[1]) as Event,
      })),
    /** Names of the consumer groups on a topic's stream, none if the stream does not exist. */
    groups: async (topic: string): Promise<string[]> => {
      if (!(await command('EXISTS', key(topic)))) return [];
      return list(await command('XINFO', 'GROUPS', key(topic))).map(group => group[group.indexOf('name') + 1]);
    },
    pending: async (topic: string, group: string) =>
      list(await command('XPENDING', key(topic), group, '-', '+', 1000)).map(([id, consumer, idleMs, deliveries]) => ({
        id: id as string,
        consumer: consumer as string,
        idleMs: idleMs as number,
        deliveries: deliveries as number,
      })),
    ttl: async (topic: string): Promise<number> => command('PTTL', key(topic)),
    /** Add an entry without a pubsub, so nothing trims the stream. */
    append: (topic: string, payload: unknown, id = '*'): Promise<string> =>
      command('XADD', key(topic), id, 'event', typeof payload === 'string' ? payload : JSON.stringify(payload)),
  };
}

/** A complete event, as `publish` would store it. */
export const storedEvent = (overrides: Partial<Event> = {}) => ({
  ...makeEvent(),
  id: randomUUID(),
  createdAt: new Date(),
  ...overrides,
});
