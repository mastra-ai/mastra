import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient } from '@libsql/client';
import type { Client, InStatement, TransactionMode } from '@libsql/client';
import type { WorkflowRunState } from '@mastra/core/workflows';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { withClientWriteLock } from '../../db/write-lock';

import { WorkflowsLibSQL } from './index';

const workflowName = 'wf';
const runId = 'run-1';

function snapshotWith(status: WorkflowRunState['status'], context: Record<string, any> = {}): WorkflowRunState {
  return {
    runId,
    status,
    value: {},
    context: { input: {}, ...context },
    activePaths: [],
    serializedStepGraph: [],
    suspendedPaths: {},
    waitingPaths: {},
    timestamp: Date.now(),
  } as unknown as WorkflowRunState;
}

const isSnapshotRead = (stmt: InStatement) =>
  (typeof stmt === 'string' ? stmt : stmt.sql).trimStart().startsWith('SELECT json(snapshot)');

/**
 * Runs `afterRead` once, right after the store reads the snapshot (on the client or inside a
 * transaction), standing in for the client's next round trip.
 */
function hookSnapshotRead(client: Client, afterRead: () => Promise<void>): Client {
  let fired = false;
  const hook = async (stmt: InStatement) => {
    if (!fired && isSnapshotRead(stmt)) {
      fired = true;
      await afterRead();
    }
  };
  const wrapExecute = (target: { execute: (stmt: InStatement) => Promise<any> }) => async (stmt: InStatement) => {
    const result = await target.execute(stmt);
    await hook(stmt);
    return result;
  };
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === 'execute') return wrapExecute(target);
      if (prop === 'transaction') {
        return async (mode: any) => {
          const tx = await target.transaction(mode);
          return new Proxy(tx, {
            get(t, p) {
              if (p === 'execute') return wrapExecute(t);
              const value = Reflect.get(t, p, t);
              return typeof value === 'function' ? value.bind(t) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('WorkflowsLibSQL — snapshot updates do not hold the write lock across round trips (#33146)', () => {
  let dir: string;
  let url: string;
  let other: Client;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'libsql-lock-'));
    url = `file:${join(dir, 'db.sqlite')}`;
    const setup = new WorkflowsLibSQL({ client: createClient({ url }) });
    await setup.init();
    await setup.persistWorkflowSnapshot({ workflowName, runId, snapshot: snapshotWith('running') });
    other = createClient({ url });
    await other.execute('CREATE TABLE IF NOT EXISTS unrelated (id INTEGER)');
  });

  afterEach(() => {
    other.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const unrelatedWrite = () => other.execute('INSERT INTO unrelated (id) VALUES (1)');

  it('lets another connection write while updateWorkflowResults is between its read and write', async () => {
    let probe: Promise<unknown> | undefined;
    const client = hookSnapshotRead(createClient({ url }), async () => {
      probe = unrelatedWrite();
      await probe.catch(() => {});
    });
    const workflows = new WorkflowsLibSQL({ client });

    await workflows.updateWorkflowResults({
      workflowName,
      runId,
      stepId: 'a',
      result: { status: 'success', output: { n: 1 }, payload: {}, startedAt: 1, endedAt: 2 } as any,
      requestContext: {},
    });

    await expect(probe).resolves.toBeDefined();
  });

  it('lets another connection write while updateWorkflowState is between its read and write', async () => {
    let probe: Promise<unknown> | undefined;
    const client = hookSnapshotRead(createClient({ url }), async () => {
      probe = unrelatedWrite();
      await probe.catch(() => {});
    });
    const workflows = new WorkflowsLibSQL({ client });

    const updated = await workflows.updateWorkflowState({
      workflowName,
      runId,
      opts: { status: 'success' },
      storageVersion: 1,
    });

    expect(updated?.status).toBe('success');
    await expect(probe).resolves.toBeDefined();
  });

  it('keeps a step result written by another connection between the read and the write', async () => {
    const otherStore = new WorkflowsLibSQL({ client: other });
    const client = hookSnapshotRead(createClient({ url }), () =>
      otherStore
        .updateWorkflowResults({
          workflowName,
          runId,
          stepId: 'b',
          result: { status: 'success', output: { n: 2 }, payload: {}, startedAt: 1, endedAt: 2 } as any,
          requestContext: {},
        })
        .then(() => {}),
    );
    const workflows = new WorkflowsLibSQL({ client });

    const context = await workflows.updateWorkflowResults({
      workflowName,
      runId,
      stepId: 'a',
      result: { status: 'success', output: { n: 1 }, payload: {}, startedAt: 1, endedAt: 2 } as any,
      requestContext: {},
    });

    expect(context.a?.status).toBe('success');
    expect(context.b?.status).toBe('success');
    const stored = await workflows.loadWorkflowSnapshot({ workflowName, runId });
    expect(Object.keys(stored!.context).sort()).toEqual(['a', 'b', 'input']);
  });

  it('honours expectedStatus against a status changed between the read and the write', async () => {
    const otherStore = new WorkflowsLibSQL({ client: other });
    const client = hookSnapshotRead(createClient({ url }), () =>
      otherStore
        .updateWorkflowState({ workflowName, runId, opts: { status: 'canceled' }, storageVersion: 1 })
        .then(() => {}),
    );
    const workflows = new WorkflowsLibSQL({ client });

    const updated = await workflows.updateWorkflowState({
      workflowName,
      runId,
      opts: { status: 'success', expectedStatus: 'running' },
      storageVersion: 1,
    });

    expect(updated).toBeUndefined();
    const stored = await workflows.loadWorkflowSnapshot({ workflowName, runId });
    expect(stored?.status).toBe('canceled');
  });
});

describe('WorkflowsLibSQL — unlocked snapshot reads on a raw single-connection client', () => {
  it('waits for an open store transaction instead of failing with TRANSACTION_ACTIVE', async () => {
    const client = createClient({ url: ':memory:' });
    const workflows = new WorkflowsLibSQL({ client });
    await workflows.init();
    await workflows.persistWorkflowSnapshot({ workflowName, runId, snapshot: snapshotWith('running') });

    // Store transactions (claims, fenced writes) hold the client write lock while open.
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    let opened!: () => void;
    const isOpen = new Promise<void>(resolve => (opened = resolve));
    const transaction = withClientWriteLock(client, async () => {
      const tx = await client.transaction('write');
      opened();
      await held;
      await tx.commit();
    });
    await isOpen;

    const update = workflows.updateWorkflowState({
      workflowName,
      runId,
      opts: { status: 'success' },
      storageVersion: 1,
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    release();

    await transaction;
    await expect(update).resolves.toMatchObject({ status: 'success' });
    client.close();
  });
});

describe('WorkflowsLibSQL — updateWorkflowState on a storage v2 run', () => {
  let dir: string;
  let url: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'libsql-v2-'));
    url = `file:${join(dir, 'db.sqlite')}`;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns a run whose header and steps come from the same stored state', async () => {
    const step = (n: number) => ({ status: 'success' as const, output: { n }, payload: {}, startedAt: 1, endedAt: 2 });
    const { context, value, ...header } = snapshotWith('running');
    const otherClient = createClient({ url });
    const other = new WorkflowsLibSQL({ client: otherClient });
    await other.init();
    await other.writeWorkflowRunCheckpoint({
      workflowName,
      runId,
      header,
      steps: { ...context, a: step(1) },
      state: {},
    });

    // Another writer checkpoints the run right after this writer's header update lands.
    let fired = false;
    const raw = createClient({ url });
    const client = new Proxy(raw, {
      get(target, prop) {
        if (prop === 'execute') {
          return async (stmt: InStatement) => {
            const result = await target.execute(stmt);
            const sql = typeof stmt === 'string' ? stmt : stmt.sql;
            if (!fired && sql.startsWith('UPDATE mastra_workflow_runs SET header')) {
              fired = true;
              await other.writeWorkflowRunCheckpoint({
                workflowName,
                runId,
                header: { ...header, status: 'success' },
                steps: { ...context, a: step(1), b: step(2) },
                state: {},
              });
            }
            return result;
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const workflows = new WorkflowsLibSQL({ client });

    const returned = await workflows.updateWorkflowState({
      workflowName,
      runId,
      opts: { status: 'suspended' },
      storageVersion: 2,
    });

    expect(fired).toBe(true);
    const stored = await other.loadWorkflowSnapshot({ workflowName, runId, storageVersion: 2 });
    expect(returned?.status).toBe(stored?.status);
    expect(Object.keys(returned?.context ?? {}).sort()).toEqual(Object.keys(stored?.context ?? {}).sort());
    raw.close();
    otherClient.close();
  });
});

describe('WorkflowsLibSQL — returning a storage v2 run after updateWorkflowState', () => {
  const step = { status: 'success' as const, output: {}, payload: {}, startedAt: 1, endedAt: 2 };
  const { context, value: _value, ...header } = snapshotWith('running');

  it('reads an inherited state base without failing on a raw single-connection client', async () => {
    const raw = createClient({ url: ':memory:' });
    // Right after the header write, a store transaction queues on the write lock. It is not awaited
    // here, since the header write itself runs under that lock.
    const order: string[] = [];
    let competitor: Promise<void> | undefined;
    const client: Client = new Proxy(raw, {
      get(target, prop) {
        if (prop === 'execute') {
          return async (stmt: InStatement) => {
            const result = await target.execute(stmt);
            const sql = typeof stmt === 'string' ? stmt : stmt.sql;
            if (!competitor && /^\s*UPDATE\b/i.test(sql) && sql.includes('header')) {
              competitor = withClientWriteLock(client, async () => {
                const tx = await target.transaction('write');
                order.push('opened');
                await new Promise(resolve => setTimeout(resolve, 20));
                await tx.commit();
                order.push('committed');
              });
            }
            return result;
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const workflows = new WorkflowsLibSQL({ client });
    await workflows.init();
    const { lastSeq } = await workflows.writeWorkflowRunCheckpoint({
      workflowName,
      runId: 'parent',
      header: { ...header, runId: 'parent' },
      steps: {},
      state: { list: ['a'] },
    });
    await workflows.writeWorkflowRunCheckpoint({
      workflowName,
      runId,
      header,
      steps: { ...context, a: step },
      stateBase: { workflowName, runId: 'parent', seq: lastSeq },
      statePatch: [{ op: 'set', path: ['c'], value: 1 }],
    });

    const returned = await workflows.updateWorkflowState({
      workflowName,
      runId,
      opts: { status: 'success' },
      storageVersion: 2,
    });

    order.push('returned');

    expect(competitor).toBeDefined();
    await competitor;
    expect(order).toEqual(['opened', 'committed', 'returned']);
    expect(returned).toMatchObject({ status: 'success', value: { list: ['a'], c: 1 } });
    raw.close();
  });

  it('returns undefined when the run is deleted right after the write', async () => {
    const raw = createClient({ url: ':memory:' });
    let workflows!: WorkflowsLibSQL;
    let deleted = false;
    const client: Client = new Proxy(raw, {
      get(target, prop) {
        if (prop === 'execute') {
          return async (stmt: InStatement) => {
            const result = await target.execute(stmt);
            const sql = typeof stmt === 'string' ? stmt : stmt.sql;
            if (!deleted && sql.startsWith('UPDATE mastra_workflow_runs SET header')) {
              deleted = true;
              await target.execute({
                sql: 'DELETE FROM mastra_workflow_runs WHERE workflow_name = ? AND run_id = ?',
                args: [workflowName, runId],
              });
            }
            return result;
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    workflows = new WorkflowsLibSQL({ client });
    await workflows.init();
    await workflows.writeWorkflowRunCheckpoint({ workflowName, runId, header, steps: { ...context }, state: {} });

    await expect(
      workflows.updateWorkflowState({ workflowName, runId, opts: { status: 'success' }, storageVersion: 2 }),
    ).resolves.toBeUndefined();
    expect(deleted).toBe(true);
    raw.close();
  });

  it('does not re-run a committed write when the return read hits a lock error', async () => {
    const raw = createClient({ url: ':memory:' });
    let failNextRead = false;
    let failed = false;
    const client: Client = new Proxy(raw, {
      get(target, prop) {
        if (prop === 'transaction') {
          return async (mode: TransactionMode) => {
            if (failNextRead && mode === 'read') {
              failNextRead = false;
              failed = true;
              throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
            }
            return target.transaction(mode);
          };
        }
        if (prop === 'execute') {
          return async (stmt: InStatement) => {
            const result = await target.execute(stmt);
            const sql = typeof stmt === 'string' ? stmt : stmt.sql;
            if (!failed && sql.startsWith('UPDATE mastra_workflow_runs SET header')) failNextRead = true;
            return result;
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const workflows = new WorkflowsLibSQL({ client });
    await workflows.init();
    await workflows.writeWorkflowRunCheckpoint({ workflowName, runId, header, steps: { ...context }, state: {} });

    // Retrying the whole update would find the status already changed and report a lost transition.
    await expect(
      workflows.updateWorkflowState({
        workflowName,
        runId,
        opts: { status: 'success' },
        expectedStatus: header.status,
        storageVersion: 2,
      }),
    ).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
    expect(failed).toBe(true);
    await expect(workflows.loadWorkflowSnapshot({ workflowName, runId })).resolves.toMatchObject({ status: 'success' });
    raw.close();
  });
});
