import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { getFreePort, killProcess, makeStorageDir, PACKAGE_DIR, waitFor, waitForLine } from '../test-fixtures/harness';
import type { ManagedProcess } from '../test-fixtures/harness';

const ENTRY = resolve(PACKAGE_DIR, 'test-fixtures/thread-admission.entry.ts');

/** A server process running the fixture through Node's tsx loader, which also works where `.bin/tsx` is a shim. */
function spawnServer(label: string, env: NodeJS.ProcessEnv): ManagedProcess {
  const proc = spawn(process.execPath, ['--import', 'tsx', ENTRY], {
    cwd: PACKAGE_DIR,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const managed: ManagedProcess = { proc, stdout: '', stderr: '', label };
  proc.stdout?.on('data', (chunk: Buffer) => (managed.stdout += chunk.toString()));
  proc.stderr?.on('data', (chunk: Buffer) => (managed.stderr += chunk.toString()));
  return managed;
}

/** Containers of their own, removed after the suite, so no other suite's database or Redis is touched. */
async function startContainers() {
  const suffix = randomUUID().slice(0, 8);
  const pgPort = await getFreePort();
  const redisPort = await getFreePort();
  const pg = `mastra-thread-admission-pg-${suffix}`;
  const redis = `mastra-thread-admission-redis-${suffix}`;
  const docker = (...args: string[]) => execFileSync('docker', args, { stdio: 'pipe' }).toString();
  docker(
    'run',
    '-d',
    '--rm',
    '--name',
    pg,
    '-p',
    `127.0.0.1:${pgPort}:5432`,
    '-e',
    'POSTGRES_PASSWORD=postgres',
    'postgres:17-alpine',
  );
  docker('run', '-d', '--rm', '--name', redis, '-p', `127.0.0.1:${redisPort}:6379`, 'redis:8-alpine');
  await waitFor(async () => {
    try {
      docker('exec', pg, 'pg_isready', '-U', 'postgres', '-h', '127.0.0.1');
      docker('exec', redis, 'redis-cli', 'ping');
      return true;
    } catch {
      return false;
    }
  }, 60_000);
  return {
    postgresUrl: `postgres://postgres:postgres@127.0.0.1:${pgPort}/postgres`,
    redisUrl: `redis://127.0.0.1:${redisPort}`,
    stop: () => {
      for (const name of [pg, redis]) {
        try {
          docker('rm', '-f', name);
        } catch {
          // Already gone.
        }
      }
    },
  };
}

function reported<T = any>(managed: ManagedProcess, label: string): T {
  const match = managed.stdout.match(new RegExp(`^${label}:(.*)$`, 'm'));
  if (!match)
    throw new Error(`[${managed.label}] reported no ${label}.\nstdout:\n${managed.stdout}\nstderr:\n${managed.stderr}`);
  return JSON.parse(match[1]!);
}

// Servers of one deployment with `threadCoordination: 'storage'` on separate processes, sharing Postgres and Redis.
// Their thread lease is unavailable, so every turn, message, stop, approval and recovery here goes through storage
// alone. (COR-1713, #30069) The servers run `@mastra/core`, `@mastra/memory` and `@mastra/pg` from their builds; each
// server exits with `STALE_BUILD` when core predates this change. Postgres and Redis are throwaway containers of this
// suite, like `eviction-policy.test.ts`'s, so Docker is required, and the suite is gated like the other Redis suites.
describe.skipIf(!process.env.REDIS_URL && !process.env.CI && process.env.SKIP_REDIS_TESTS === '1')(
  'servers taking turns on a conversation through storage, without a thread lease',
  () => {
    let containers: Awaited<ReturnType<typeof startContainers>>;
    let dir: Awaited<ReturnType<typeof makeStorageDir>>;
    let processes: ManagedProcess[] = [];

    beforeAll(async () => {
      containers = await startContainers();
      dir = await makeStorageDir('mastra-thread-admission-');
    }, 120_000);

    afterEach(async () => {
      await Promise.all(processes.map(managed => killProcess(managed)));
      processes = [];
    });

    afterAll(async () => {
      containers?.stop();
      await dir?.cleanup();
    });

    describe.each(['durable', 'evented'])('%s agents', engine => {
      function conversation(extraEnv: Record<string, string> = {}) {
        const id = randomUUID().replace(/-/g, '').slice(0, 12);
        const release = join(dir.dir, `release-${id}`);
        const env = {
          ENGINE: engine,
          POSTGRES_URL: containers.postgresUrl,
          REDIS_URL: containers.redisUrl,
          KEY_PREFIX: `admission-${id}`,
          SCHEMA: `admission_${id}`,
          THREAD: `thread-${id}`,
          RESOURCE: `customer-${id}`,
          RELEASE: release,
          MASTRA_AGENT_THREAD_LEASE_TTL_MS: '3000',
          ...extraEnv,
        };
        const server = (role: string, extra: Record<string, string> = {}) => {
          const managed = spawnServer(`${engine}:${role}`, { ...env, ROLE: role, ...extra });
          processes.push(managed);
          return managed;
        };
        return { server, release: () => writeFileSync(release, '') };
      }

      it('a message on a second server waits for the reply on the first and sees it', async () => {
        const { server, release } = conversation();
        const first = server('first');
        await waitForLine(first, 'held', 60_000);
        const second = server('second');
        await new Promise(resolveFn => setTimeout(resolveFn, 4_000));
        expect(second.stdout).not.toContain('second-started');

        release();
        await waitForLine(first, 'thread-lease-calls:', 60_000);
        await waitForLine(second, 'thread-lease-calls:', 60_000);
        expect(reported(first, 'first-done').reply).toBe('first done');
        expect(reported(second, 'second-done').reply).toBe('saw-first:true');
        expect(reported(first, 'thread-lease-calls')).toEqual([]);
        expect(reported(second, 'thread-lease-calls')).toEqual([]);
      }, 120_000);

      it('a message sent through a server that never saw the reply reaches it', async () => {
        const { server, release } = conversation();
        const first = server('first');
        await waitForLine(first, 'held', 60_000);
        const runId = reported(first, 'first-run');
        const message = server('message');
        await waitForLine(message, 'thread-lease-calls:', 60_000);
        expect(reported(message, 'message-accepted')).toEqual({ action: 'deliver', runId });

        release();
        await waitForLine(first, 'thread-lease-calls:', 60_000);
        expect(reported(first, 'first-done').reply).toBe('first done with also');
        expect(reported(first, 'thread-lease-calls')).toEqual([]);
        expect(reported(message, 'thread-lease-calls')).toEqual([]);
      }, 120_000);

      it('a turn waiting on a server leaves a message and a stop sent through that server to the reply', async () => {
        const { server, release } = conversation();
        const first = server('first');
        await waitForLine(first, 'held', 60_000);
        const runId = reported(first, 'first-run');
        const contender = server('contend');
        await waitForLine(contender, 'abort-requested:', 60_000);
        expect(reported(contender, 'message-accepted')).toEqual({ action: 'deliver', runId });
        expect(reported(contender, 'abort-requested')).toBe(true);
        release();
        await waitForLine(first, 'thread-lease-calls:', 60_000);
        expect(reported(first, 'first-done').types).toContain('abort');
        await waitForLine(contender, 'thread-lease-calls:', 60_000);
        expect(contender.stdout).not.toContain('error:');
        // The waiting turn ran once the stopped reply gave the conversation up; how much of the reply was saved before
        // the stop landed depends on where the reply was.
        expect(reported(contender, 'second-done').reply).toMatch(/^saw-first:/);
        expect(reported(first, 'thread-lease-calls')).toEqual([]);
        expect(reported(contender, 'thread-lease-calls')).toEqual([]);
      }, 120_000);

      it('a stop sent through another server ends the reply and frees the conversation', async () => {
        const { server } = conversation();
        const first = server('first');
        await waitForLine(first, 'held', 60_000);
        const stop = server('abort');
        await waitForLine(stop, 'thread-lease-calls:', 60_000);
        expect(reported(stop, 'abort-requested')).toBe(true);
        await waitForLine(first, 'thread-lease-calls:', 60_000);
        expect(reported(first, 'first-done').reply).toBe('');

        const next = server('second');
        await waitForLine(next, 'thread-lease-calls:', 60_000);
        expect(reported(next, 'second-done').reply).toBe('saw-first:false');
        for (const managed of [first, stop, next]) expect(reported(managed, 'thread-lease-calls')).toEqual([]);
      }, 120_000);

      it('an approval a reply parked on one server is answered on another', async () => {
        const { server } = conversation();
        const parker = server('park', { STAY: '1' });
        await waitForLine(parker, 'thread-lease-calls:', 60_000);
        const parked = reported(parker, 'parked');
        expect(parked.types).toContain('tool-call-approval');

        const approver = server('approve', { RUN_ID: parked.runId });
        await waitForLine(approver, 'thread-lease-calls:', 60_000);
        expect(reported(approver, 'approved').reply).toBe('paid');
        expect(reported(parker, 'thread-lease-calls')).toEqual([]);
        expect(reported(approver, 'thread-lease-calls')).toEqual([]);
      }, 120_000);

      it.runIf(engine === 'durable')(
        'a reply whose server died without saving anything to recover gives the conversation to the next message',
        async () => {
          const { server } = conversation();
          const first = server('first');
          await waitForLine(first, 'held', 60_000);
          await killProcess(first, 'SIGKILL');

          // Once the dead server's claim lapses, its reply provably can't continue and is retired.
          const next = server('second');
          await waitForLine(next, 'thread-lease-calls:', 60_000);
          expect(next.stdout).not.toContain('error:');
          expect(reported(next, 'second-done').reply).toBe('saw-first:false');
          expect(reported(next, 'thread-lease-calls')).toEqual([]);
        },
        120_000,
      );

      it.runIf(engine === 'durable')(
        'a reply whose server died is left to recovery, and the conversation moves on once it is recovered',
        async () => {
          const { server, release } = conversation({ RECOVERY: 'auto' });
          const first = server('first');
          await waitForLine(first, 'held', 60_000);
          await killProcess(first, 'SIGKILL');

          // The dead server's reply can still be recovered, so another message never takes its place.
          const refused = server('second');
          await waitForLine(refused, 'thread-lease-calls:', 60_000);
          expect(reported(refused, 'error').id).toBe('AGENT_THREAD_ADMISSION_RECOVERY_REQUIRED');

          release();
          const recovering = server('recover');
          await waitForLine(recovering, 'thread-lease-calls:', 90_000);
          expect(reported(recovering, 'second-done').reply).toBe('saw-first:true');
          expect(reported(refused, 'thread-lease-calls')).toEqual([]);
          expect(reported(recovering, 'thread-lease-calls')).toEqual([]);
        },
        180_000,
      );
    });
  },
);
