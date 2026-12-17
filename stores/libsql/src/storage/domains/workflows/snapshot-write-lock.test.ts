import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient } from '@libsql/client';
import type { Client, InStatement } from '@libsql/client';
import type { WorkflowRunState } from '@mastra/core/workflows';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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
