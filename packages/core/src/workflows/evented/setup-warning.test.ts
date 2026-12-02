/**
 * Evented agents spread over several processes keep each run's stream log and
 * ownership record in the server cache. With the default `InMemoryServerCache`
 * behind a pubsub that reaches other processes, a step that runs on another
 * worker publishes its frames unnumbered, so `observe(runId, { offset })`
 * replays nearly the whole run (COR-1630). Mastra warns when the evented agent
 * is registered, in every process, including dedicated workers that never
 * start a run.
 */
import { createTextStreamModel } from '@internal/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../../agent';
import { createEventedAgent } from '../../agent/durable/create-evented-agent';
import { MastraServerCache } from '../../cache/base';
import { InMemoryServerCache } from '../../cache/inmemory';
import { CachingPubSub } from '../../events/caching-pubsub';
import { EventEmitterPubSub } from '../../events/event-emitter';
import type { PubSub } from '../../events/pubsub';
import { noopLogger } from '../../logger/noop-logger';
import { Mastra } from '../../mastra';
import { sharedBroker } from '../../mastra/test-utils/shared-broker';
import { InMemoryStore } from '../../storage/mock';

const CACHE_WARNING = "Evented agents aren't supported on several processes with this setup";

/** Stands in for a cache every process reaches, such as `RedisServerCache`. */
class SharedServerCache extends MastraServerCache {
  readonly #store = new InMemoryServerCache();
  constructor() {
    super({ name: 'SharedServerCache' });
  }
  get(key: string) {
    return this.#store.get(key);
  }
  listLength(key: string) {
    return this.#store.listLength(key);
  }
  set(key: string, value: unknown, ttlMs?: number) {
    return this.#store.set(key, value, ttlMs);
  }
  listPush(key: string, value: unknown) {
    return this.#store.listPush(key, value);
  }
  listFromTo(key: string, from: number, to?: number) {
    return this.#store.listFromTo(key, from, to);
  }
  delete(key: string) {
    return this.#store.delete(key);
  }
  clear() {
    return this.#store.clear();
  }
  increment(key: string) {
    return this.#store.increment(key);
  }
}

function eventedAgent(id: string) {
  return createEventedAgent({
    agent: new Agent({ id, name: id, instructions: 'Answer.', model: createTextStreamModel('hello') }),
  });
}

function startProcess({
  pubsub,
  cache,
  agentIds = ['agent'],
}: {
  pubsub: PubSub;
  cache?: MastraServerCache;
  agentIds?: string[];
}) {
  const warn = vi.fn();
  const agents = Object.fromEntries(agentIds.map(id => [id, eventedAgent(id)]));
  const mastra = new Mastra({ storage: new InMemoryStore(), pubsub, cache, agents, logger: { ...noopLogger, warn } });
  const cacheWarnings = () => warn.mock.calls.filter(([message]) => String(message).includes(CACHE_WARNING));
  return { mastra, cacheWarnings };
}

describe('evented agents on a pubsub shared by several processes', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('warns at startup, once per Mastra instance, when the server cache is the in-memory default', () => {
    const { cacheWarnings } = startProcess({ pubsub: sharedBroker().connect(), agentIds: ['first', 'second'] });

    expect(cacheWarnings()).toEqual([
      [
        "Evented agents aren't supported on several processes with this setup: the server cache is an InMemoryServerCache, which only this process reads. Set `cache` on Mastra to a server cache every process shares, such as RedisServerCache. See https://mastra.ai/docs/server/pubsub#evented-workflows-and-agents",
      ],
    ]);
  });

  it('warns in a dedicated worker process, which runs steps of runs it never started', () => {
    const broker = sharedBroker();
    const api = startProcess({ pubsub: broker.connect() });
    const worker = startProcess({ pubsub: broker.connect() });

    expect(api.cacheWarnings()).toHaveLength(1);
    expect(worker.cacheWarnings()).toHaveLength(1);
  });

  // Steps reuse the configured CachingPubSub and its cache, so `cache` on Mastra doesn't help here.
  it('points at the configured CachingPubSub when it keeps its run logs in an in-memory cache', () => {
    const pubsub = new CachingPubSub(sharedBroker().connect(), new InMemoryServerCache());
    const { cacheWarnings } = startProcess({ pubsub, cache: new SharedServerCache() });

    expect(cacheWarnings()).toEqual([
      [
        "Evented agents aren't supported on several processes with this setup: the configured CachingPubSub keeps run logs in an InMemoryServerCache, which only this process reads. Give that CachingPubSub a server cache every process shares, such as RedisServerCache. See https://mastra.ai/docs/server/pubsub#evented-workflows-and-agents",
      ],
    ]);
  });

  it('stays quiet when the configured CachingPubSub has a shared cache', () => {
    const pubsub = new CachingPubSub(sharedBroker().connect(), new SharedServerCache());
    const { cacheWarnings } = startProcess({ pubsub });

    expect(cacheWarnings()).toEqual([]);
  });

  it('stays quiet with a server cache every process shares', () => {
    const { cacheWarnings } = startProcess({ pubsub: sharedBroker().connect(), cache: new SharedServerCache() });

    expect(cacheWarnings()).toEqual([]);
  });

  it('stays quiet with a pubsub inside the process', () => {
    const { cacheWarnings } = startProcess({ pubsub: new EventEmitterPubSub() });

    expect(cacheWarnings()).toEqual([]);
  });

  it('stays quiet with MASTRA_DISABLE_EVENTED_SETUP_WARNING=true', () => {
    vi.stubEnv('MASTRA_DISABLE_EVENTED_SETUP_WARNING', 'true');
    const { cacheWarnings } = startProcess({ pubsub: sharedBroker().connect() });

    expect(cacheWarnings()).toEqual([]);
  });

  it('warns for a native evented agent once its workers start', async () => {
    const warn = vi.fn();
    const agent = new Agent({
      id: 'native',
      name: 'native',
      instructions: 'Answer.',
      model: createTextStreamModel('hello'),
      durable: { executionEngine: 'evented' },
    });
    const mastra = new Mastra({
      storage: new InMemoryStore(),
      pubsub: sharedBroker().connect(),
      agents: { native: agent },
      logger: { ...noopLogger, warn },
    });
    try {
      await mastra.startWorkers();

      expect(warn.mock.calls.filter(([message]) => String(message).includes(CACHE_WARNING))).toHaveLength(1);
    } finally {
      await mastra.shutdown();
    }
  });
});
