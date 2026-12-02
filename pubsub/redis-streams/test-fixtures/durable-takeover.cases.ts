import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { LibSQLStore } from '@mastra/libsql';
import { PostgresStore } from '@mastra/pg';
import { createClient } from 'redis';
import { expect, it } from 'vitest';
import { killProcess, spawnFixture, waitForLine } from './harness';
import type { ManagedProcess } from './harness';

/** One takeover case: the workflow store, the signal the victim dies from, and whether the
 *  survivor was already running when it died. */
export type TakeoverCase = readonly [store: 'pg' | 'libsql', signal: 'SIGTERM' | 'SIGKILL', warmSurvivor: boolean];

/**
 * Registers the COR-1469 takeover cases inside the caller's `describe`.
 *
 * Each case waits out the broker's production 60s reclaim idle threshold (the takeover fixture
 * deliberately leaves it intact), so a case costs over a minute and cases within one file run one
 * after another. The cases are split across test FILES - not merged into one - so Vitest's
 * `--file-parallelism` runs them concurrently instead of serially; see the `Run durability tests`
 * step in `.github/workflows/test-durable-streams.yml`. Keep any new case in the file whose store
 * it belongs to, or give it its own file, rather than lengthening a single one.
 */
export function registerTakeoverCases(cases: readonly TakeoverCase[]): void {
  it.each(cases)(
    'on %s, finishes the original caller after %s, already-running survivor: %s',
    async (store, signal, warmSurvivor) => {
      const suffix = randomUUID().replaceAll('-', '');
      const schemaName = `takeover_${suffix}`;
      const prefix = `takeover-${suffix}`;
      const url = process.env.REDIS_URL ?? 'redis://localhost:6381';
      const connectionString =
        process.env.POSTGRES_CONNECTION_STRING ?? 'postgres://postgres:postgres@localhost:5436/postgres';
      // Every role process shares one libSQL file per case.
      const libsqlDir = store === 'libsql' ? await mkdtemp(join(tmpdir(), 'mastra-takeover-')) : undefined;
      const libsqlUrl = libsqlDir ? `file:${join(libsqlDir, 'mastra.db')}` : undefined;
      const storage = libsqlUrl
        ? new LibSQLStore({ id: suffix, url: libsqlUrl })
        : new PostgresStore({ id: suffix, connectionString, schemaName });
      const redis = createClient({ url });
      const processes: ManagedProcess[] = [];
      const launch = (role: string) => {
        const child = spawnFixture({
          entry: resolve(__dirname, './durable-takeover.entry.mjs'),
          label: role,
          binary: process.execPath,
          env: {
            NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import tsx`,
            TAKEOVER_ROLE: role,
            TAKEOVER_STORE: store,
            TAKEOVER_SCHEMA: schemaName,
            TAKEOVER_PREFIX: prefix,
            ...(libsqlUrl ? { TAKEOVER_LIBSQL_URL: libsqlUrl } : {}),
            POSTGRES_CONNECTION_STRING: connectionString,
            REDIS_URL: url,
            MASTRA_WORKERS: role === 'api' ? 'false' : 'orchestration',
          },
        });
        processes.push(child);
        return child;
      };
      await storage.init();
      await redis.connect();
      try {
        const victim = launch('victim');
        await waitForLine(victim, 'takeover-ready');
        const api = launch('api');
        await waitForLine(victim, 'model-entered');
        // Worker-generated nested step deliveries must actually be reclaimable.
        const groups = await redis.xInfoGroups(`${prefix}:workflows`);
        expect(groups.some(group => group.pending > 0)).toBe(true);
        let survivor: ManagedProcess | undefined;
        if (warmSurvivor) {
          survivor = launch('survivor');
          await waitForLine(survivor, 'takeover-ready');
        }
        const killedAt = Date.now();
        await killProcess(victim, signal);
        if (!survivor) survivor = launch('survivor');
        await waitForLine(api, 'caller-completed:Recovered successfully', 120_000);
        expect(Date.now() - killedAt).toBeLessThan(120_000);
        expect(api.proc.exitCode).toBeNull();
        expect(survivor.stdout).toContain('model-entered');
      } catch (error) {
        throw new Error(processes.map(child => `[${child.label}]\n${child.stdout}\n${child.stderr}`).join('\n'), {
          cause: error,
        });
      } finally {
        await Promise.all(processes.map(child => killProcess(child, 'SIGKILL')));
        if (storage instanceof PostgresStore) {
          await storage.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
        }
        await storage.close();
        // Windows can return EBUSY right after SIGKILL.
        if (libsqlDir) await rm(libsqlDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        const keys = await redis.keys(`${prefix}:*`);
        if (keys.length) await redis.del(keys);
        await redis.quit();
      }
    },
    155_000,
  );
}
