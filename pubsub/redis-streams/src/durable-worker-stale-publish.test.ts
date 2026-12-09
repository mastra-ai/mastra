import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { PostgresStore } from '@mastra/pg';
import { createClient } from 'redis';
import { describe, expect, it } from 'vitest';
import { killProcess, spawnFixture, waitForLine } from '../test-fixtures/harness';
import type { ManagedProcess } from '../test-fixtures/harness';

const STALE_TEXT = 'STALE output from the superseded worker';

// COR-1697: a worker frozen mid model call loses its step to a surviving worker. Once it resumes,
// after the successor finished the run, it must publish nothing more to the run's stream topic.
describe('durable agent worker takeover: stale worker publications (COR-1697)', () => {
  it('a superseded worker that resumes after the successor finished publishes nothing to the run stream', async () => {
    const suffix = randomUUID().replaceAll('-', '');
    const schemaName = `stale_${suffix}`;
    const prefix = `stale-${suffix}`;
    const url = process.env.REDIS_URL ?? 'redis://localhost:6381';
    const connectionString =
      process.env.POSTGRES_CONNECTION_STRING ?? 'postgres://postgres:postgres@localhost:5436/postgres';
    const storage = new PostgresStore({ id: suffix, connectionString, schemaName });
    const redis = createClient({ url });
    const processes: ManagedProcess[] = [];
    const launch = (role: string) => {
      const child = spawnFixture({
        entry: resolve(__dirname, '../test-fixtures/durable-stale-publish.entry.mjs'),
        label: role,
        binary: process.execPath,
        env: {
          NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import tsx`,
          STALE_ROLE: role,
          STALE_SCHEMA: schemaName,
          STALE_PREFIX: prefix,
          POSTGRES_CONNECTION_STRING: connectionString,
          REDIS_URL: url,
          MASTRA_WORKERS: role === 'api' ? 'false' : 'orchestration',
        },
      });
      processes.push(child);
      return child;
    };
    try {
      await storage.init();
      await redis.connect();
      const victim = launch('victim');
      await waitForLine(victim, 'stale-ready');
      const api = launch('api');
      await waitForLine(victim, 'model-entered');
      victim.proc.kill('SIGSTOP');
      const survivor = launch('survivor');
      await waitForLine(api, 'caller-completed:Recovered successfully', 120_000);
      const runId = /run-id:(\S+)/.exec(api.stdout)![1]!;
      const topicKey = `${prefix}:agent.stream.${runId}`;
      const entriesBefore = await redis.xRange(topicKey, '-', '+');
      expect(entriesBefore.length).toBeGreaterThan(0);

      victim.proc.kill('SIGCONT');
      // Wait until the resumed victim consumed its whole model stream, then give queued publishes time to land.
      await waitForLine(victim, 'model-drained', 30_000);
      await new Promise(r => setTimeout(r, 3_000));
      expect(victim.proc.exitCode).toBeNull();

      const entries = await redis.xRange(topicKey, '-', '+');
      const late = entries.slice(entriesBefore.length).map(entry => JSON.stringify(entry.message));
      expect(survivor.stdout).toContain('model-entered');
      expect(entries.map(entry => JSON.stringify(entry.message)).join('\n')).not.toContain(STALE_TEXT);
      expect(late).toEqual([]);
    } catch (error) {
      throw new Error(processes.map(child => `[${child.label}]\n${child.stdout}\n${child.stderr}`).join('\n'), {
        cause: error,
      });
    } finally {
      for (const child of processes) child.proc.kill('SIGCONT');
      await Promise.allSettled(processes.map(child => killProcess(child, 'SIGKILL')));
      await Promise.allSettled([
        storage.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).finally(() => storage.close()),
        (async () => {
          if (!redis.isOpen) return;
          const keys = await redis.keys(`${prefix}:*`);
          if (keys.length) await redis.del(keys);
        })().finally(() => (redis.isOpen ? redis.quit() : undefined)),
      ]);
    }
  }, 160_000);
});
