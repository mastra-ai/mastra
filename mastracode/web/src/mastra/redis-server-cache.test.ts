import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * With `REDIS_URL` set, every web server process must share one server cache,
 * or replay from an offset, reconnects, and the observe and abort routes only
 * work on the process that started a run. This boots the real web entry
 * (`src/mastra/index.ts`) and checks which cache its `Mastra` uses.
 *
 * Real: the entry file and its `REDIS_URL` handling, `MastraFactory`, `Mastra`,
 * `RedisServerCache` from `@mastra/redis`, and the cache's Redis commands
 * (including its Lua script).
 *
 * Not real: no CI job that runs this package's tests has a Redis, and the
 * entry cannot boot against an unreachable one (the Redis Streams pubsub
 * fails boot on its connect timeout). So `ioredis` is replaced by
 * `ioredis-mock`, an in-memory Redis whose clients share data when they use
 * the same host and port, the way two processes share one Redis server. The
 * Redis Streams pubsub is replaced by the in-process `EventEmitterPubSub`,
 * so the pubsub side of `REDIS_URL` is not covered here.
 */
vi.mock('ioredis', async () => {
  const { default: RedisMock } = await import('ioredis-mock');
  return { Redis: RedisMock, default: RedisMock };
});

vi.mock('@mastra/redis-streams', async () => {
  const { EventEmitterPubSub } = await import('@mastra/core/events');
  class RedisStreamsPubSub extends EventEmitterPubSub {
    constructor(_config: unknown) {
      super();
    }
  }
  return { RedisStreamsPubSub };
});

const REDIS_URL = 'redis://redis-server-cache-test:6379';

describe('web entry server cache', () => {
  beforeEach(() => {
    // Same isolation as index.test.ts: credentials exported on the runner must
    // not switch the entry into another auth or integration branch.
    for (const name of [
      'MASTRACODE_AUTH_DISABLED',
      'WORKOS_API_KEY',
      'WORKOS_CLIENT_ID',
      'WORKOS_COOKIE_PASSWORD',
      'MASTRA_SHARED_API_URL',
      'MASTRA_PLATFORM_SECRET_KEY',
      'MASTRA_PLATFORM_ACCESS_TOKEN',
      'MASTRA_CLOUD_ACCESS_TOKEN',
      'MASTRA_ENVIRONMENT_ID',
      'DATABASE_URL',
      'APP_DATABASE_URL',
      'REDIS_URL',
      'GITHUB_APP_ID',
      'GITHUB_APP_PRIVATE_KEY',
      'GITHUB_APP_CLIENT_ID',
      'GITHUB_APP_CLIENT_SECRET',
      'GITHUB_APP_SLUG',
      'GITHUB_APP_WEBHOOK_SECRET',
      'GITLAB_ACCESS_TOKEN',
      'LINEAR_CLIENT_ID',
      'LINEAR_CLIENT_SECRET',
      'JIRA_BASE_URL',
      'JIRA_EMAIL',
      'JIRA_API_TOKEN',
      'INCIDENT_IO_API_KEY',
      'SLACK_APP_SIGNING_SECRET',
      'SLACK_APP_TOKEN',
      'FACTORY_BOARD_ENGINE',
    ]) {
      vi.stubEnv(name, '');
    }
    vi.stubEnv('MASTRA_PROJECT_ID', 'test-project');
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it(
    'shares what one web server caches with another server on the same Redis when REDIS_URL is set',
    // The first boot in a file pays for the cold import of the whole entry graph.
    { timeout: 120_000 },
    async () => {
      vi.stubEnv('REDIS_URL', REDIS_URL);
      const { mastra, factory } = await import('./index.js');
      const { RedisServerCache } = await import('@mastra/redis');
      const { Redis } = await import('ioredis');

      // Another server's connection to the same Redis.
      const otherServer = new Redis(REDIS_URL);
      try {
        const cache = mastra.getServerCache();
        expect(cache).toBeInstanceOf(RedisServerCache);

        const key = `web-entry-cache-check-${Date.now()}`;
        await cache.set(key, { owner: 'server-a' });
        expect(await new RedisServerCache({ client: otherServer }).get(key)).toEqual({ owner: 'server-a' });
      } finally {
        await otherServer.flushall();
        await otherServer.quit();
        await factory.shutdown();
      }
    },
  );

  it('keeps the in-memory server cache when REDIS_URL is unset', { timeout: 60_000 }, async () => {
    const { mastra, factory } = await import('./index.js');
    const { InMemoryServerCache } = await import('@mastra/core/cache');
    try {
      expect(mastra.getServerCache()).toBeInstanceOf(InMemoryServerCache);
    } finally {
      await factory.shutdown();
    }
  });
});
