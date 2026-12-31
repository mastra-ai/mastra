import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * With `REDIS_URL` set, every web server process must share one server cache,
 * or replay from an offset, reconnects, and the observe and abort routes only
 * work on the process that started a run. This boots the real web entry
 * (`src/mastra/index.ts`) and checks which cache its `Mastra` uses.
 *
 * Real: the entry file and its `REDIS_URL` handling, `MastraFactory`, `Mastra`,
 * its local libSQL storage, `RedisServerCache` from `@mastra/redis`, and the
 * cache's Redis commands.
 *
 * Not real: no CI job that runs this package's tests has a Redis, and the
 * entry cannot boot against an unreachable one (the Redis Streams pubsub
 * fails boot on its connect timeout). So `ioredis` is replaced by
 * `ioredis-mock`, an in-memory Redis whose clients share data when they use
 * the same host and port, the way two processes share one Redis server. The
 * Redis Streams pubsub is replaced by the in-process `EventEmitterPubSub`,
 * so the pubsub side of `REDIS_URL` is not covered here.
 *
 * Without a database URL the entry keeps its state on local disk, by default
 * in the Mastra Code database and app data the CLI uses. Every location is
 * redirected into a temporary directory that is removed after each test.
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

type Entry = typeof import('./index.js');

/**
 * libsql-js keeps the database file open after `close()` until its prepared
 * statements are garbage collected (tursodatabase/libsql-js#228), and Windows
 * cannot delete an open file. Same workaround as `releaseClosedConnections` in
 * `@mastra/code-sdk/utils/storage-maintenance`.
 */
async function releaseClosedLibsqlStatements(): Promise<void> {
  await new Promise(resolve => setImmediate(resolve));
  const gc =
    (globalThis as { gc?: () => void }).gc ??
    (() => {
      setFlagsFromString('--expose-gc');
      return runInNewContext('gc') as () => void;
    })();
  // Native finalizers run after the collection; a second pass collects what they freed.
  gc();
  await new Promise(resolve => setTimeout(resolve, 50));
  gc();
}

describe('web entry server cache', () => {
  let stateDir: string;
  let entry: Entry | undefined;
  let closeOtherServer: (() => Promise<unknown>) | undefined;

  /** Boots the real entry; afterEach shuts it down even when an assertion fails. */
  async function bootEntry(): Promise<Entry> {
    entry = await import('./index.js');
    return entry;
  }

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

    stateDir = mkdtempSync(join(tmpdir(), 'mastracode-web-cache-test-'));
    const home = join(stateDir, 'home');
    mkdirSync(home);
    // The entry's libSQL database (Mastra storage and the Factory tables).
    vi.stubEnv('MASTRA_DB_PATH', join(stateDir, 'mastra.db'));
    // Mastra Code app data: settings, auth, locks, plans, MCP state, the default
    // vector database. Unset, it is the CLI's own directory.
    vi.stubEnv('MASTRA_APP_DATA_DIR', join(stateDir, 'app-data'));
    // The local sandbox root, otherwise under ~/.mastracode/web/sandboxes.
    vi.stubEnv('MASTRACODE_LOCAL_SANDBOX_ROOT', join(stateDir, 'sandboxes'));
    // os.homedir(): ~/.mastracode (database.json, mcp.json), ~/.mastra, and
    // other per-user config the Code SDK reads.
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.resetModules();
  });

  afterEach(async () => {
    try {
      await closeOtherServer?.();
      await entry?.factory.shutdown();
    } finally {
      try {
        // The libSQL client the entry and the Factory share.
        await entry?.mastra.getStorage()?.close();
      } finally {
        entry = undefined;
        closeOtherServer = undefined;
        vi.unstubAllEnvs();
        vi.resetModules();
        await releaseClosedLibsqlStatements();
        rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  });

  it(
    'shares what one web server caches with another server on the same Redis when REDIS_URL is set',
    // The first boot in a file pays for the cold import of the whole entry graph.
    { timeout: 120_000 },
    async () => {
      vi.stubEnv('REDIS_URL', REDIS_URL);
      const { mastra } = await bootEntry();
      const { RedisServerCache } = await import('@mastra/redis');
      const { Redis } = await import('ioredis');

      // Another server's connection to the same Redis.
      const otherServer = new Redis(REDIS_URL);
      closeOtherServer = async () => {
        await otherServer.flushall();
        await otherServer.quit();
      };

      const cache = mastra.getServerCache();
      expect(cache).toBeInstanceOf(RedisServerCache);

      const key = `web-entry-cache-check-${Date.now()}`;
      await cache.set(key, { owner: 'server-a' });
      expect(await new RedisServerCache({ client: otherServer }).get(key)).toEqual({ owner: 'server-a' });
    },
  );

  it('keeps the in-memory server cache when REDIS_URL is unset', { timeout: 60_000 }, async () => {
    const { mastra } = await bootEntry();
    const { InMemoryServerCache } = await import('@mastra/core/cache');
    expect(mastra.getServerCache()).toBeInstanceOf(InMemoryServerCache);
  });
});
