import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import type { Client, InStatement } from '@libsql/client';
import { SpanType } from '@mastra/core/observability';
import { TABLE_SPANS, TABLE_WORKFLOW_SNAPSHOT } from '@mastra/core/storage';
import type { WorkflowRunState } from '@mastra/core/workflows';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkflowsLibSQL } from '../workflows';
import { ObservabilityLibSQL } from './index';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function within<T>(promise: Promise<T>, ms: number, description: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${description}`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function pause(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isSpanInsert(statement: InStatement): boolean {
  const sql = typeof statement === 'string' ? statement : statement.sql;
  return /^\s*INSERT(?:\s+OR\s+(?:REPLACE|IGNORE))?\s+INTO\s+/i.test(sql) && sql.includes(TABLE_SPANS);
}

function isSnapshotWrite(statement: InStatement): boolean {
  const sql = typeof statement === 'string' ? statement : statement.sql;
  return /^\s*INSERT(?:\s+OR\s+(?:REPLACE|IGNORE))?\s+INTO\s+/i.test(sql) && sql.includes(TABLE_WORKFLOW_SNAPSHOT);
}

function spanRecord(spanId: string) {
  return {
    traceId: 'held-response-trace',
    spanId,
    parentSpanId: null,
    name: 'agent run',
    spanType: SpanType.AGENT_RUN,
    isEvent: false,
    startedAt: new Date('2026-01-01T00:00:00Z'),
    endedAt: new Date('2026-01-01T00:00:05Z'),
    attributes: { model: 'claude-sonnet-4-6' },
    input: { messages: [{ role: 'user', content: 'summarize this thread' }] },
    output: { text: 'done' },
  };
}

function snapshot(runId: string): WorkflowRunState {
  return {
    runId,
    status: 'running',
    value: {},
    context: { input: {} },
    activePaths: [],
    serializedStepGraph: [],
    suspendedPaths: {},
    waitingPaths: {},
    timestamp: Date.now(),
  } as unknown as WorkflowRunState;
}

const temporaryDirectories: string[] = [];
const clients: Client[] = [];

afterEach(() => {
  for (const client of clients.splice(0)) {
    if (!client.closed) client.close();
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

async function exerciseHeldSpanResponse({ remote, responseError }: { remote: boolean; responseError?: Error }) {
  const directory = mkdtempSync(join(tmpdir(), `libsql-span-response-${remote ? 'remote' : 'local'}-`));
  temporaryDirectories.push(directory);
  const raw = createClient({ url: `file:${join(directory, 'test.db')}` });
  clients.push(raw);

  // The real database still executes and commits every statement. Only the protocol and the
  // timing of the simulated remote response differ from a local file-backed client.
  const client = remote
    ? new Proxy(raw, {
        get(target, property) {
          if (property === 'protocol') return 'https';
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      })
    : raw;

  const observability = new ObservabilityLibSQL({ client, maxRetries: 1, initialBackoffMs: 1 });
  const workflows = new WorkflowsLibSQL({ client, maxRetries: 1, initialBackoffMs: 1 });
  await Promise.all([observability.init(), workflows.init()]);

  const spanCommitted = deferred();
  const responseReleased = deferred();
  const snapshotDispatched = deferred();
  const originalBatch = raw.batch.bind(raw);
  const originalExecute = raw.execute.bind(raw);
  let holdSpanResponse = true;
  let spanWrite: Promise<unknown> | undefined;
  let snapshotWrite: Promise<boolean> | undefined;

  raw.batch = async (statements, mode) => {
    const result = await originalBatch(statements, mode);
    if (holdSpanResponse && statements.some(isSpanInsert)) {
      holdSpanResponse = false;
      spanCommitted.resolve();
      await responseReleased.promise;
      if (responseError) throw responseError;
    }
    return result;
  };
  raw.execute = async statement => {
    if (isSnapshotWrite(statement)) snapshotDispatched.resolve();
    return originalExecute(statement);
  };

  try {
    spanWrite = observability.batchCreateSpans({ records: [spanRecord('held-span')] });
    await within(spanCommitted.promise, 2_000, 'the span write to commit');

    const committedSpan = await originalExecute({
      sql: `SELECT spanId FROM ${TABLE_SPANS} WHERE spanId = ?`,
      args: ['held-span'],
    });
    expect(committedSpan.rows).toHaveLength(1);

    snapshotWrite = workflows.persistWorkflowSnapshot({
      workflowName: 'held-response-workflow',
      runId: 'held-response-run',
      snapshot: snapshot('held-response-run'),
    });

    if (remote) {
      // Regression for #33978: before the fix this times out because the snapshot is queued
      // behind the already-committed span write until its client response is released.
      await within(snapshotDispatched.promise, 2_000, 'the workflow snapshot to be dispatched');
    } else {
      // Local SQLite connections must retain the shared write queue.
      const dispatchedWhileHeld = await Promise.race([
        snapshotDispatched.promise.then(() => true),
        pause(200).then(() => false),
      ]);
      expect(dispatchedWhileHeld).toBe(false);
    }

    responseReleased.resolve();
    if (responseError) {
      await expect(spanWrite).rejects.toMatchObject({ cause: responseError });
    } else {
      await expect(spanWrite).resolves.toBeUndefined();
    }

    await within(snapshotDispatched.promise, 2_000, 'the workflow snapshot to be dispatched');
    await expect(snapshotWrite).resolves.toBe(true);

    const storedSnapshot = await originalExecute({
      sql: `SELECT run_id FROM ${TABLE_WORKFLOW_SNAPSHOT} WHERE run_id = ?`,
      args: ['held-response-run'],
    });
    expect(storedSnapshot.rows).toHaveLength(1);

    if (responseError) {
      // A rejected response must not poison the isolated observability queue.
      await expect(
        observability.batchCreateSpans({ records: [spanRecord('span-after-rejection')] }),
      ).resolves.toBeUndefined();
      const followingSpan = await originalExecute({
        sql: `SELECT spanId FROM ${TABLE_SPANS} WHERE spanId = ?`,
        args: ['span-after-rejection'],
      });
      expect(followingSpan.rows).toHaveLength(1);
    }
  } finally {
    responseReleased.resolve();
    raw.batch = originalBatch;
    raw.execute = originalExecute;
    await Promise.allSettled([spanWrite, snapshotWrite]);
  }
}

describe('observability write-lock isolation (#33978)', () => {
  it('lets a workflow snapshot proceed while a committed remote span response is pending', async () => {
    await exerciseHeldSpanResponse({ remote: true });
  }, 10_000);

  it('lets unrelated writes proceed and recovers when a committed remote span response rejects', async () => {
    await exerciseHeldSpanResponse({
      remote: true,
      responseError: new Error('simulated remote response failure after commit'),
    });
  }, 10_000);

  it('keeps local workflow snapshots queued behind a pending span response', async () => {
    await exerciseHeldSpanResponse({ remote: false });
  }, 10_000);
});
