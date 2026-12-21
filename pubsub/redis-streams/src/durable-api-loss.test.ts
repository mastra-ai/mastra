import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { PostgresStore } from '@mastra/pg';
import { createClient } from 'redis';
import { describe, expect, it } from 'vitest';
import { AGENT_LEASE_TTL_MS } from '../../../packages/core/src/agent/run-ownership';
import { agentThreadStreamRuntime } from '../../../packages/core/src/agent/thread-stream-runtime';
import { killProcess, spawnFixture, waitFor, waitForLine } from '../test-fixtures/harness';
import type { ManagedProcess } from '../test-fixtures/harness';
import { RedisStreamsPubSub } from './index';

// Split out of durable-worker-takeover.test.ts so this matrix and the COR-1469 takeover matrix run
// as parallel Vitest files rather than one serial file; it drives the durable-api-loss fixture.
describe('healthy durable workers survive API loss (COR-1490)', () => {
  it.each([
    { signal: 'SIGTERM', local: false, thread: false, scenario: 'remote workers complete after API SIGTERM' },
    { signal: 'SIGKILL', local: false, thread: false, scenario: 'remote workers complete after API SIGKILL' },
    // Fixed memory on Postgres: the store admits the run to its thread (COR-1713).
    { signal: 'SIGTERM', local: false, thread: true, scenario: 'thread accepts the next message after API SIGTERM' },
    { signal: 'SIGKILL', local: false, thread: true, scenario: 'thread accepts the next message after API SIGKILL' },
    // Memory given as a function can't be admitted, so the run holds the PubSub thread lease.
    {
      signal: 'SIGTERM',
      local: false,
      thread: true,
      dynamicMemory: true,
      scenario: 'thread held by lease accepts the next message after API SIGTERM',
    },
    {
      signal: 'SIGKILL',
      local: false,
      thread: true,
      dynamicMemory: true,
      scenario: 'thread held by lease accepts the next message after API SIGKILL',
    },
    { signal: 'SIGKILL', local: false, thread: false, scenario: 'remote abort reaches workers after API loss' },
    {
      signal: 'SIGTERM',
      local: false,
      thread: false,
      scenario: 'worker shutdown leaves interrupted deliveries retryable',
    },
    {
      signal: 'SIGTERM',
      local: true,
      thread: false,
      scenario: 'single-process Redis shutdown lets ownership expire without transfer',
    },
  ] as const)(
    '$signal, thread=$thread, local=$local: $scenario',
    async ({ signal, local, thread, scenario, ...row }) => {
      const dynamicMemory = 'dynamicMemory' in row && row.dynamicMemory;
      const abort = scenario === 'remote abort reaches workers after API loss';
      const workerShutdown = scenario === 'worker shutdown leaves interrupted deliveries retryable';
      const suffix = randomUUID().replaceAll('-', '');
      const schemaName = `api_loss_${suffix}`;
      const prefix = `api-loss-${suffix}`;
      const runId = randomUUID();
      const url = process.env.REDIS_URL ?? 'redis://localhost:6381';
      const connectionString =
        process.env.POSTGRES_CONNECTION_STRING ?? 'postgres://postgres:postgres@localhost:5436/postgres';
      const storage = new PostgresStore({ id: suffix, connectionString, schemaName });
      const redis = createClient({ url });
      const observer = new RedisStreamsPubSub({ url, keyPrefix: prefix, blockMs: 100 });
      const processes: ManagedProcess[] = [];
      const launch = (role: 'api' | 'worker' | 'local' | 'followup' | 'aborter') => {
        const child = spawnFixture({
          entry: resolve(__dirname, '../test-fixtures/durable-api-loss.entry.mjs'),
          label: role,
          binary: process.execPath,
          env: {
            NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import tsx`,
            TAKEOVER_ROLE: role,
            TAKEOVER_SCHEMA: schemaName,
            TAKEOVER_PREFIX: prefix,
            TAKEOVER_RUN_ID: runId,
            MASTRA_AGENT_THREAD_LEASE_TTL_MS: String(AGENT_LEASE_TTL_MS),
            ...(thread ? { TAKEOVER_THREAD: `thread-${suffix}` } : {}),
            ...(dynamicMemory ? { TAKEOVER_DYNAMIC_MEMORY: '1' } : {}),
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
        await storage.db.none(`CREATE TABLE "${schemaName}".tool_executions (
          id SERIAL PRIMARY KEY, run_id TEXT NOT NULL, tool_call_id TEXT NOT NULL, completed BOOLEAN NOT NULL DEFAULT false
        )`);
        const workflows = await storage.getStore('workflows');
        let terminal: { type: string; data: unknown } | undefined;
        await observer.subscribe(
          'workflows-finish',
          async (event, ack) => {
            if (
              event.runId === runId &&
              (event.type === 'workflow.end' || event.type === 'workflow.fail' || event.type === 'workflow.cancel')
            ) {
              terminal = { type: event.type, data: event.data };
            }
            await ack?.();
          },
          { startFrom: 'latest' },
        );
        const worker = launch(local ? 'local' : 'worker');
        await waitForLine(worker, 'api-loss-ready');
        const api = local ? worker : launch('api');
        // Wait for the newline too, so a stdout chunk split inside the timestamp can't be read half-written.
        const toolEnteredLine = /tool-entered:operation-3 at=(\d+)\r?\n/;
        await waitForLine(worker, toolEnteredLine);
        // Use the fixture's own timestamp: the test can see the line late, but the tool timer started then.
        const toolEnteredAt = Number(toolEnteredLine.exec(worker.stdout)![1]);
        const initial = await workflows!.getRunOwnership({ runId });
        expect(initial?.live).toBe(true);
        expect(initial?.leaseExpiresAt).not.toBeNull();
        if (workerShutdown) {
          const survivor = launch('worker');
          // SIGTERM has to land while operation-3 runs (the fixture's leaseTtl * 2 + 5s from toolEnteredAt),
          // so leave it a 2s margin and say so instead of timing out on 'tool-aborted' when start-up is too slow.
          const toolWindowMs = AGENT_LEASE_TTL_MS * 2 + 5000;
          const readyBudgetMs = toolWindowMs - 2000 - (Date.now() - toolEnteredAt);
          await waitForLine(survivor, 'api-loss-ready', Math.max(readyBudgetMs, 0)).catch(error => {
            throw new Error(`survivor was not ready before operation-3 could finish (${toolWindowMs}ms window)`, {
              cause: error,
            });
          });
          worker.proc.kill('SIGTERM');
          await waitForLine(worker, 'tool-aborted:operation-3');
          await waitForLine(worker, 'shutdown-completed');
          // Reclaimed tool deliveries can run one after another.
          await waitFor(async () => terminal !== undefined, AGENT_LEASE_TTL_MS * 12);
          expect(terminal?.type).toBe('workflow.end');
          await waitForLine(api, 'caller-completed:All four operations completed.');
          const completed = await storage.db.manyOrNone(
            `SELECT tool_call_id FROM "${schemaName}".tool_executions WHERE run_id = $1 AND completed`,
            [runId],
          );
          expect(completed).toHaveLength(4);
          expect(new Set(completed.map(row => row.tool_call_id)).size).toBe(4);
          return;
        }
        if (signal === 'SIGTERM') {
          api.proc.kill(signal);
          await waitForLine(api, 'shutdown-completed');
        } else {
          await killProcess(api, signal);
        }
        if (local) {
          const detached = await workflows!.getRunOwnership({ runId });
          expect(detached?.ownerId).toBe(initial?.ownerId);
          expect(detached?.generation).toBe(initial?.generation);
          await waitFor(async () => !(await workflows!.getRunOwnership({ runId }))?.live, AGENT_LEASE_TTL_MS * 2);
          return;
        }
        const memory = thread ? await storage.getStore('memory') : undefined;
        const threadId = `thread-${suffix}`;
        const holdsThreadLease = () =>
          agentThreadStreamRuntime.isRunHoldingThreadLease(observer, runId, threadId, 'api-loss-resource');
        // An admitted run is the thread's stored signal run from the moment the API is gone.
        if (thread && !dynamicMemory) expect(await memory!.getSignalRun({ threadId })).toBe(runId);
        // Sample after the coordinator's old lease has expired, while the worker still runs tools.
        await new Promise(resolve => setTimeout(resolve, AGENT_LEASE_TTL_MS + 1000));
        const during = await workflows!.getRunOwnership({ runId });
        expect(during?.ownerId).toBe(initial?.ownerId);
        expect(during?.generation).toBe(initial?.generation);
        expect(during?.live).toBe(true);
        expect(during!.leaseExpiresAt!.getTime()).toBeGreaterThan(initial!.leaseExpiresAt!.getTime());
        if (thread && dynamicMemory) expect(await holdsThreadLease()).toBe(true);
        if (thread && !dynamicMemory) {
          // Still held by the live worker's run past the API's TTL, through storage rather than the PubSub lease.
          expect(await memory!.getSignalRun({ threadId })).toBe(runId);
          expect(await holdsThreadLease()).toBe(false);
        }
        if (abort) {
          const aborter = launch('aborter');
          await waitForLine(aborter, 'abort-requested');
          await waitForLine(worker, 'tool-aborted:operation-3');
          await waitFor(async () => terminal !== undefined, AGENT_LEASE_TTL_MS * 3);
          expect(terminal?.type).toBe('workflow.end');
          await waitFor(async () => (await workflows!.getRunOwnership({ runId }))?.leaseExpiresAt === null);
          return;
        }
        await waitFor(async () => terminal !== undefined, AGENT_LEASE_TTL_MS * 3);
        expect(terminal?.type).toBe('workflow.end');
        expect(JSON.stringify(terminal?.data)).toContain('All four operations completed.');
        const rows = await storage.db.manyOrNone(
          `SELECT tool_call_id, completed FROM "${schemaName}".tool_executions WHERE run_id = $1`,
          [runId],
        );
        expect(rows).toHaveLength(4);
        expect(new Set(rows.map(row => row.tool_call_id)).size).toBe(4);
        expect(rows.every(row => row.completed)).toBe(true);
        await waitFor(async () => (await workflows!.getRunOwnership({ runId }))?.leaseExpiresAt === null);
        expect(worker.stderr).not.toMatch(/DurableExecutionFenceError|stopped without writing/);
        if (thread) {
          // The finished run lets go of the thread, so a successor is admitted to it.
          if (!dynamicMemory) await waitFor(async () => (await memory!.getSignalRun({ threadId })) === null);
          const followup = launch('followup');
          await waitForLine(followup, 'followup-accepted:wake:');
          expect(followup.stdout).not.toContain(`followup-accepted:wake:${runId}`);
          await waitForLine(followup, 'followup-completed:All four operations completed.');
        }
      } catch (error) {
        throw new Error(processes.map(child => `[${child.label}]\n${child.stdout}\n${child.stderr}`).join('\n'), {
          cause: error,
        });
      } finally {
        await Promise.all(processes.map(child => killProcess(child, 'SIGKILL')));
        await observer.close();
        await storage.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
        await storage.close();
        const keys = await redis.keys(`${prefix}:*`);
        if (keys.length) await redis.del(keys);
        await redis.quit();
      }
    },
    240_000,
  );
});
