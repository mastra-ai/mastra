/**
 * The board restarts a failed phase run by reopening the run's own record, once per failed attempt:
 * a report told twice, or an attempt told late, must not start a second run.
 */

import { LibSQLFactoryStorage } from '@mastra/libsql';
import { describe, expect, it } from 'vitest';

import { WorkItemsStorage } from './base.js';
import type { FactoryClaimableWorkScope } from './base.js';

const SCOPE = { orgId: 'org1', factoryProjectId: 'p1' };
const NOW = new Date('2030-01-01T00:00:00.000Z');
const LEASE = { ownerId: 'worker-1', now: NOW, leaseExpiresAt: new Date(NOW.getTime() + 30_000), limit: 1 };
const LATER = new Date(NOW.getTime() + 4_000);

async function makeStorage() {
  const backend = new LibSQLFactoryStorage({ id: `restart-phase-run-${Math.random()}`, url: ':memory:' });
  const storage = backend.registerDomain(new WorkItemsStorage());
  await backend.init();
  const woken: FactoryClaimableWorkScope[] = [];
  storage.onClaimableWork(scope => woken.push(scope));
  return { storage, woken };
}

async function failedDecision(storage: WorkItemsStorage, terminal: boolean) {
  const created = await storage.upsert({
    ...SCOPE,
    userId: 'u',
    input: { title: 'Fix login', stages: ['intake'], sessions: {}, metadata: {} },
  });
  await storage.commitRuleEvaluation({
    ...SCOPE,
    workItemId: created.item.id,
    ingress: { identity: 'start' },
    expectedRevision: created.item.revision,
    actor: { type: 'system', id: 'rules' },
    outcome: { status: 'accepted' },
    decisions: [{ type: 'invokeSkill', role: 'triage', skillName: 'factory-triage', idempotencyKey: 'start' }],
    causalChain: [],
    now: NOW,
  });
  const [claimed] = await storage.claimDeferredDecisions(LEASE);
  if (!claimed) throw new Error('Expected a claimed decision');
  const failed = await storage.failDeferredDecision({
    id: claimed.id,
    orgId: claimed.orgId,
    factoryProjectId: claimed.factoryProjectId,
    ownerId: 'worker-1',
    now: NOW,
    availableAt: NOW,
    lastError: 'run failed',
    failureCode: 'run_failed',
    terminal,
  });
  if (!failed) throw new Error('Expected a failed decision');
  return failed;
}

function restart(decisionId: string, attempt: number) {
  return { ...SCOPE, decisionId, attempt, availableAt: LATER, now: NOW };
}

describe('restartPhaseRun', () => {
  it('reopens a failed decision for its next attempt once, not before its backoff', async () => {
    const { storage, woken } = await makeStorage();
    const failed = await failedDecision(storage, true);
    expect(failed).toMatchObject({ status: 'failed', attempts: 1 });
    woken.length = 0;

    expect(await storage.restartPhaseRun(restart(failed.id, 2))).toBe('decision');
    expect(await storage.restartPhaseRun(restart(failed.id, 2))).toBeNull();
    expect(woken).toEqual([SCOPE]);

    expect(await storage.getDeferredDecision(SCOPE.orgId, SCOPE.factoryProjectId, failed.id)).toMatchObject({
      status: 'retry',
      attempts: 1,
      deliveryGeneration: failed.deliveryGeneration + 1,
      availableAt: LATER,
    });
    // Not claimable until its backoff passes, then as attempt 2.
    expect(await storage.claimDeferredDecisions(LEASE)).toEqual([]);
    const [again] = await storage.claimDeferredDecisions({ ...LEASE, now: LATER });
    expect(again).toMatchObject({ id: failed.id, attempts: 2 });
  });

  it('leaves a decision the dispatcher already queued again, and an attempt other than the next', async () => {
    const { storage } = await makeStorage();
    const queued = await failedDecision(storage, false);
    expect(queued).toMatchObject({ status: 'retry', attempts: 1 });
    expect(await storage.restartPhaseRun(restart(queued.id, 2))).toBeNull();

    const { storage: other } = await makeStorage();
    const failed = await failedDecision(other, true);
    expect(await other.restartPhaseRun(restart(failed.id, 3))).toBeNull();
    expect(await other.restartPhaseRun(restart(failed.id, 1))).toBeNull();
    expect(await other.getDeferredDecision(SCOPE.orgId, SCOPE.factoryProjectId, failed.id)).toMatchObject({
      status: 'failed',
    });
  });

  it('reopens the kickoff a host runs the phase from, once', async () => {
    const { storage, woken } = await makeStorage();
    const created = await storage.upsert({
      ...SCOPE,
      userId: 'u',
      input: { title: 'Fix login', stages: ['execute'], sessions: {}, metadata: {} },
    });
    const prepared = await storage.prepareRunStart({
      ...SCOPE,
      userId: 'u',
      workItem: { id: created.item.id, input: { title: 'Fix login', stages: ['execute'], sessions: {}, metadata: {} } },
      role: 'work',
      session: { sessionId: 'session-1', branch: 'factory/issue-1', threadId: 'thread-1' },
      resourceId: SCOPE.factoryProjectId,
      kickoffKey: 'decision-1',
      kickoffMessage: 'Start.',
    });
    await storage.claimPendingStarts(LEASE);
    await storage.markPendingStart(prepared.binding.id, 'sent');
    woken.length = 0;

    expect(await storage.restartPhaseRun(restart('decision-1', 2))).toBe('pending-start');
    expect(await storage.restartPhaseRun(restart('decision-1', 2))).toBeNull();
    expect(woken).toEqual([SCOPE]);

    const [start] = await storage.listPendingStarts(SCOPE.orgId, SCOPE.factoryProjectId, { statuses: ['retry'] });
    expect(start).toMatchObject({ kickoffKey: 'decision-1', status: 'retry', attempts: 1, availableAt: LATER });
  });

  it("reopens a failed decision, not the session kickoff that carries the decision's key", async () => {
    const { storage } = await makeStorage();
    const failed = await failedDecision(storage, true);
    // Factory's own session start for the run keys its kickoff by the decision too.
    const prepared = await storage.prepareRunStart({
      ...SCOPE,
      userId: 'u',
      workItem: {
        id: failed.workItemId!,
        input: { title: 'Fix login', stages: ['intake'], sessions: {}, metadata: {} },
      },
      role: 'triage',
      session: { sessionId: 'session-1', branch: 'factory/issue-1', threadId: 'thread-1' },
      resourceId: SCOPE.factoryProjectId,
      kickoffKey: failed.id,
      kickoffMessage: 'Start.',
    });
    await storage.claimPendingStarts(LEASE);
    await storage.markPendingStart(prepared.binding.id, 'sent');

    expect(await storage.restartPhaseRun(restart(failed.id, 2))).toBe('decision');
    expect(await storage.restartPhaseRun(restart(failed.id, 2))).toBeNull();
    expect(await storage.listPendingStarts(SCOPE.orgId, SCOPE.factoryProjectId)).toMatchObject([
      { kickoffKey: failed.id, status: 'sent' },
    ]);
  });
});
