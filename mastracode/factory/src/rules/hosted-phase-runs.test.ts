/**
 * A host that runs phase agents on its own runtime (Platform does) hands each phase run's kickoff to
 * `executePhaseKickoff` and reports a failed run to the workflow board engine, naming its binding.
 * Once the board gives up, a person's Retry starts a new run that continues the session's work.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { WorkflowBoardEngine } from '../board-engine/workflow-engine.js';
import { createLifecycleTestRegistry, selfReviewWorkBoard } from '../boards/test-utils.js';
import type { FactoryPendingStartRecord } from '../storage/domains/work-items/base.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { FactoryDecisionDispatcher } from './dispatcher.js';
import { FactoryTransitionService } from './transition-service.js';

const ORG = 'org-1';
const PROJECT_ID = '11111111-2222-4333-8444-555555555555';
const HOSTED_AGENT = 'support-agent';

type Executed = { record: FactoryPendingStartRecord; resume: boolean };

/**
 * A card in the Work board's Execute phase, whose phase agent a host runs: the board run's card,
 * a host that takes each kickoff, and a dispatcher that hands each kickoff to it.
 */
async function hostedCard() {
  const seed = await createFactoryStorageForTests();
  const storage = seed.workItems;
  const now = new Date();
  await seed.storage.ops.insertOne('factory_projects', {
    id: PROJECT_ID,
    org_id: ORG,
    created_by: 'user-1',
    name: 'Hosted project',
    description: null,
    default_model_id: null,
    model_scope: 'hybrid',
    created_at: now,
    updated_at: now,
  });
  const boards = createLifecycleTestRegistry({
    execute: { runner: { ...selfReviewWorkBoard.phases.execute!.runner!, agentId: HOSTED_AGENT } },
  });
  const transitionService = new FactoryTransitionService({ storage, configVersion: 'rules-v1', boards });
  const engine = new WorkflowBoardEngine({
    transitionService,
    workItems: storage,
    boards,
    runs: { inFlight: async () => false, stop: async () => false },
  });
  const dir = mkdtempSync(join(tmpdir(), 'factory-hosted-retry-'));
  const mastra = new Mastra({
    storage: new LibSQLStore({ id: 'hosted-board-retry', url: `file:${join(dir, 'runs.db')}` }),
    workflows: engine.workflows,
    logger: false,
  });
  onTestFinished(async () => {
    await mastra.shutdown().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  const executed: Executed[] = [];
  const dispatcher = new FactoryDecisionDispatcher({
    controller: { getSession: vi.fn(), listActiveThreadRuns: () => [] },
    transitionService,
    boards,
    storage,
    boardEngine: engine,
    // What Platform's host does: a binding on its own agent, and a kickoff carrying the brief.
    preparePhaseKickoff: async ({ record, decision }) => {
      const card = await storage.get({ orgId: record.orgId, id: record.workItemId! });
      await storage.prepareRunStart({
        orgId: record.orgId,
        factoryProjectId: record.factoryProjectId,
        userId: 'user-1',
        workItem: { id: card!.id, input: { title: card!.title, board: card!.board ?? undefined } },
        role: decision.role,
        session: { sessionId: decision.agentId!, threadId: 'hosted-thread', branch: `factory/${card!.id}` },
        resourceId: PROJECT_ID,
        kickoffKey: record.idempotencyKey,
        kickoffMessage: decision.prompt ?? decision.arguments ?? 'Run the phase.',
      });
    },
    executePhaseKickoff: async ({ record, resume }) => {
      executed.push({ record, resume });
      return { runId: `hosted-run-${record.attempts}` };
    },
  });

  const created = await storage.upsert({
    orgId: ORG,
    userId: 'user-1',
    factoryProjectId: PROJECT_ID,
    input: {
      externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:1' },
      title: 'Fix issue',
      stages: ['intake'],
      sessions: {},
      metadata: { authorTrusted: true },
    },
  });
  const item = created.item;
  await engine.requestMove({
    orgId: ORG,
    factoryProjectId: PROJECT_ID,
    workItemId: item.id,
    board: 'work',
    stage: 'execute',
    expectedRevision: item.revision,
    actor: { type: 'human', id: 'user-1' },
    ingress: { type: 'human', identity: 'start-execute' },
    cause: 'Dragged on the board.',
  });
  const card = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: 'work' };

  /** What the host tells the board when the run of `record`'s attempt failed. */
  const runFailed = (record: FactoryPendingStartRecord, attempt = record.attempts, code = 'run_failed') =>
    engine.runFailed(card, {
      code,
      attempt,
      // The host's guess; the board decides.
      terminal: false,
      decisionId: record.kickoffKey,
      runKey: record.kickoffKey,
      startAgain: { bindingId: record.bindingId },
    });
  const kickoff = async () => (await storage.listPendingStarts(ORG, PROJECT_ID))[0]!;
  /** The kickoff of the newest phase run queued on the card. */
  const latestKickoff = async () => (await storage.listPendingStarts(ORG, PROJECT_ID)).at(-1)!;
  /** A person pressing Retry on the card: a move into the phase it holds, asking to run it again. */
  const retry = async (identity: string, expectedRevision?: number) =>
    engine.requestMove({
      orgId: ORG,
      factoryProjectId: PROJECT_ID,
      workItemId: item.id,
      board: 'work',
      stage: 'execute',
      expectedRevision: expectedRevision ?? (await storage.get({ orgId: ORG, id: item.id }))!.revision,
      actor: { type: 'human', id: 'user-1' },
      ingress: { type: 'human', identity },
      cause: 'card_action',
      reenter: true,
    });
  return { storage, engine, dispatcher, executed, item, card, runFailed, kickoff, latestKickoff, retry };
}

/** Each dispatch pass a minute later, well past any backoff the board set. */
let minute = 0;
const later = () => new Date(Date.UTC(2030, 0, 1, 0, ++minute));

describe('a phase run the board gave up on, retried by a person', () => {
  /** Runs the card's phase until the board gives up after its fifth failed attempt. */
  async function givenUp() {
    const hosted = await hostedCard();
    const { dispatcher, runFailed, kickoff } = hosted;
    await dispatcher.runOnce(later());
    for (let attempt = 1; attempt <= 5; attempt++) {
      await dispatcher.runOnce(later());
      await runFailed(await kickoff());
    }
    await expect(hosted.engine.describe({ workItemId: hosted.item.id })).resolves.toMatchObject({
      state: 'needs_attention',
      failure: 'run_failed',
      attempts: 5,
    });
    return hosted;
  }

  it('starts a fresh run at attempt 1 that resumes the work, and the board retries it again', async () => {
    const { dispatcher, executed, engine, item, storage, runFailed, kickoff, latestKickoff, retry } = await givenUp();
    const gaveUp = await kickoff();

    await expect(retry('retry-1')).resolves.toMatchObject({ status: 'accepted' });
    const reset = await engine.describe({ workItemId: item.id });
    expect(reset).toMatchObject({ state: 'running', phase: 'execute' });
    expect(reset).not.toHaveProperty('attempts');
    expect(reset).not.toHaveProperty('failure');
    expect(reset).not.toHaveProperty('reason');

    await dispatcher.runOnce(later());
    await dispatcher.runOnce(later());
    expect(executed).toHaveLength(6);
    const fresh = await latestKickoff();
    expect(fresh.kickoffKey).not.toBe(gaveUp.kickoffKey);
    // The decision behind the new kickoff is the re-entry, which resumes the session's work.
    const [queued] = (await storage.listDeferredDecisions(ORG, PROJECT_ID, { workItemId: item.id })).filter(
      decision => decision.idempotencyKey === fresh.kickoffKey,
    );
    expect(queued?.decision).toMatchObject({ type: 'invokeSkill', resume: true });
    expect(executed[5]).toMatchObject({ record: { kickoffKey: fresh.kickoffKey, attempts: 1 }, resume: true });

    // The run the board gave up on, told failed late, is not the new run's.
    await runFailed(gaveUp, 5);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'running' });

    // The new run fails: the board's retries apply again, from the start.
    await runFailed(fresh);
    expect(await latestKickoff()).toMatchObject({ status: 'retry', attempts: 1 });
    await dispatcher.runOnce(later());
    expect(executed[6]).toMatchObject({ record: { kickoffKey: fresh.kickoffKey, attempts: 2 }, resume: true });
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'running', attempts: 1 });
  });

  it('lets a person retry a run that failed in a way the board never retries', async () => {
    const { dispatcher, executed, engine, item, runFailed, kickoff, latestKickoff, retry } = await hostedCard();
    await dispatcher.runOnce(later());
    await dispatcher.runOnce(later());
    await runFailed(await kickoff(), 1, 'repository_git_missing');
    await dispatcher.runOnce(later());
    expect(executed).toHaveLength(1);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
      state: 'needs_attention',
      failure: 'repository_git_missing',
      attempts: 1,
    });

    await expect(retry('retry-after-fix')).resolves.toMatchObject({ status: 'accepted' });
    await dispatcher.runOnce(later());
    await dispatcher.runOnce(later());
    expect(executed).toHaveLength(2);
    expect(executed[1]).toMatchObject({ record: { attempts: 1 }, resume: true });

    // Failing in an ordinary way now, the run gets the board's retries.
    await runFailed(await latestKickoff());
    expect(await latestKickoff()).toMatchObject({ status: 'retry', attempts: 1 });
  });

  it('starts one run when a person presses Retry twice', async () => {
    const { dispatcher, executed, engine, item, storage, retry } = await givenUp();
    const { revision } = (await storage.get({ orgId: ORG, id: item.id }))!;
    const runsBefore = (await storage.listDeferredDecisions(ORG, PROJECT_ID, { workItemId: item.id })).length;

    await expect(retry('retry-click-1', revision)).resolves.toMatchObject({ status: 'accepted' });
    await expect(retry('retry-click-2', revision)).resolves.not.toMatchObject({ status: 'accepted' });
    await dispatcher.runOnce(later());
    await dispatcher.runOnce(later());

    const runsAfter = await storage.listDeferredDecisions(ORG, PROJECT_ID, { workItemId: item.id });
    expect(runsAfter.filter(decision => decision.decision.type === 'invokeSkill')).toHaveLength(runsBefore + 1);
    expect(executed).toHaveLength(6);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'running' });
  });
});
