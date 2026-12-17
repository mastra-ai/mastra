/**
 * A host that runs phase agents on its own runtime (Platform does) hands each phase run's kickoff to
 * `executePhaseKickoff` and reports the run's end to the workflow board engine. The board decides
 * whether a failed run goes again, and starts it by reopening the kickoff the dispatcher hands over.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { Hono } from 'hono';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { FactoryCardRuns } from '../board-engine/engine.js';
import { createDispatcherBoardEngine } from '../board-engine/engine.js';
import { WorkflowBoardEngine } from '../board-engine/workflow-engine.js';
import { toBoardSource } from '../boards/project-boards.js';
import { createLifecycleTestRegistry, selfReviewWorkBoard } from '../boards/test-utils.js';
import { BoardLiveStateRoutes } from '../routes/board-live-state.js';
import type { BoardLiveStateRoutesDeps } from '../routes/board-live-state.js';
import type { RunQueueResponse } from '../routes/contracts.js';
import { fakeRouteAuth, mountApiRoutes } from '../routes/test-utils.js';
import type { FactoryPendingStartRecord } from '../storage/domains/work-items/base.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { FactoryDecisionDispatcher } from './dispatcher.js';
import { FactoryTransitionService } from './transition-service.js';

const ORG = 'org-1';
const PROJECT_ID = '11111111-2222-4333-8444-555555555555';
const HOSTED_AGENT = 'support-agent';

type Executed = { record: FactoryPendingStartRecord; resume: boolean };

/**
 * A card a person moved into Execute, a phase whose agent the host runs, on a board engine whose
 * restarts reopen the kickoff, and a dispatcher that hands each kickoff to `execute`.
 */
async function hostedCard({
  execute,
  hostedRunStates,
}: {
  execute?: (input: Executed) => Promise<void>;
  hostedRunStates?: BoardLiveStateRoutesDeps['hostedRunStates'];
} = {}) {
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
  // What Factory's runs do: reopen the run's own record, which wakes the dispatchers.
  const runs: FactoryCardRuns = {
    inFlight: async () => false,
    stop: async () => false,
    restart: async (card, run) => {
      await storage.restartPhaseRun({
        orgId: card.orgId,
        factoryProjectId: card.factoryProjectId,
        decisionId: run.decisionId,
        attempt: run.attempt,
        availableAt: run.notBefore,
        now: new Date(),
      });
    },
  };
  const engine = new WorkflowBoardEngine({ transitionService, workItems: storage, boards, runs });
  const dir = mkdtempSync(join(tmpdir(), 'factory-hosted-runs-'));
  const mastra = new Mastra({
    storage: new LibSQLStore({ id: 'hosted-board-runs', url: `file:${join(dir, 'runs.db')}` }),
    workflows: engine.workflows,
    logger: false,
  });
  onTestFinished(async () => {
    await mastra.shutdown().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  const executed: Executed[] = [];
  const executePhaseKickoff = vi.fn(async (input: Executed) => {
    executed.push({ record: input.record, resume: input.resume });
    await execute?.(input);
    return { runId: `hosted-run-${input.record.attempts}` };
  });
  const queuesAtHandoff: RunQueueResponse[] = [];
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
      queuesAtHandoff.push(await readQueue());
    },
    executePhaseKickoff,
  });

  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: ORG } as never);
    await next();
  });
  mountApiRoutes(
    app as never,
    new BoardLiveStateRoutes({
      auth: fakeRouteAuth(),
      audit: { emit: async () => {}, emitAs: async () => {} } as never,
      projects: seed.projects,
      workItems: storage,
      boards: toBoardSource(boards),
      boardRunState: card => engine.describe(card),
      hostedRunStates,
    }).routes(),
  );
  async function readQueue() {
    const response = await app.request(`/web/factory/projects/${PROJECT_ID}/run-queue`);
    expect(response.status).toBe(200);
    return (await response.json()) as RunQueueResponse;
  }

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
  return {
    storage,
    engine,
    dispatcher,
    executePhaseKickoff,
    executed,
    item,
    card,
    runFailed,
    kickoff,
    latestKickoff,
    retry,
    readQueue,
    queuesAtHandoff,
  };
}

/** Each dispatch pass a minute later, well past any backoff the board set. */
let minute = 0;
const later = () => new Date(Date.UTC(2030, 0, 1, 0, ++minute));

describe('a phase run a host runs, retried by the board', () => {
  it('starts a failed run again, resumed, until its attempts run out, then flags the card', async () => {
    const { dispatcher, executed, engine, item, runFailed, kickoff } = await hostedCard();
    await dispatcher.runOnce(later());

    for (let attempt = 1; attempt <= 5; attempt++) {
      await dispatcher.runOnce(later());
      expect(executed).toHaveLength(attempt);
      expect(executed[attempt - 1]).toMatchObject({ record: { attempts: attempt }, resume: attempt > 1 });
      const started = await kickoff();
      expect(started).toMatchObject({ status: 'sent', attempts: attempt });

      // An earlier attempt's late report is not this attempt's end.
      if (attempt > 1) await runFailed(started, attempt - 1);
      await runFailed(started);
      // The dispatcher's report and the host's both tell of the one failure.
      await runFailed(started);
      expect(await kickoff()).toMatchObject({ status: attempt < 5 ? 'retry' : 'sent', attempts: attempt });
    }

    await dispatcher.runOnce(later());
    expect(executed).toHaveLength(5);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
      state: 'needs_attention',
      failure: 'run_failed',
      attempts: 5,
    });
  });

  it('starts again a run whose failure is told before the host hands back its receipt', async () => {
    let runFailedBeforeReceipt: ((record: FactoryPendingStartRecord) => Promise<void>) | undefined;
    const { dispatcher, executed, runFailed, kickoff } = await hostedCard({
      execute: async ({ record }) => {
        if (record.attempts === 1) await runFailedBeforeReceipt!(record);
      },
    });
    runFailedBeforeReceipt = runFailed;
    await dispatcher.runOnce(later());

    await dispatcher.runOnce(later());
    expect(await kickoff()).toMatchObject({ status: 'retry', attempts: 1 });
    await dispatcher.runOnce(later());

    expect(executed.map(({ record, resume }) => [record.attempts, resume])).toEqual([
      [1, false],
      [2, true],
    ]);
  });

  it('starts nothing again for a run a person stopped', async () => {
    const { dispatcher, executed, engine, item, card, runFailed, kickoff } = await hostedCard();
    await dispatcher.runOnce(later());
    await dispatcher.runOnce(later());
    const started = await kickoff();

    await engine.runStopped({ ...card, runKey: started.kickoffKey }, { userId: 'user-1' });
    // The stop ends the run in error on the host, which reports it failed.
    await runFailed(started);
    await dispatcher.runOnce(later());

    expect(executed).toHaveLength(1);
    expect(await kickoff()).toMatchObject({ status: 'sent' });
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'needs_attention' });
  });

  it.each([1, 5])('starts nothing again for a card moved on before attempt %s was told failed', async attempts => {
    const { storage, dispatcher, executed, item, runFailed, kickoff } = await hostedCard();
    await dispatcher.runOnce(later());
    for (let attempt = 1; attempt <= attempts; attempt++) {
      await dispatcher.runOnce(later());
      if (attempt < attempts) await runFailed(await kickoff());
    }
    const started = await kickoff();
    const moved = (await storage.get({ orgId: ORG, id: item.id }))!;
    await storage.commitTransition({
      orgId: ORG,
      factoryProjectId: PROJECT_ID,
      workItemId: item.id,
      expectedRevision: moved.revision,
      destinationStage: 'intake',
      actorId: 'user-1',
      ingress: { identity: 'moved-back', transitionId: 'moved-back' },
      causalChain: [],
      evaluation: { outcome: 'accepted', decisions: [] },
    });
    await storage.revokeRunBinding({
      orgId: ORG,
      factoryProjectId: PROJECT_ID,
      bindingId: started.bindingId,
      revokedAt: new Date(),
    });

    await runFailed(started);
    await dispatcher.runOnce(later());

    expect(executed).toHaveLength(attempts);
    expect(await kickoff()).toMatchObject({ status: 'sent', attempts });
  });

  it('refuses a host executor on a board engine that leaves retries to the dispatcher', async () => {
    const { storage } = await createFactoryStorageForTests().then(seed => ({ storage: seed.workItems }));
    const transitionService = new FactoryTransitionService({ storage, configVersion: 'rules-v1' });
    expect(
      () =>
        new FactoryDecisionDispatcher({
          controller: { getSession: vi.fn(), listActiveThreadRuns: () => [] },
          transitionService,
          storage,
          boardEngine: createDispatcherBoardEngine({ transitionService, workItems: storage }),
          executePhaseKickoff: vi.fn(),
        }),
    ).toThrow(/executePhaseKickoff requires a board engine that retries failed runs/);
  });
});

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

describe("the board's run queue on a host that runs phase agents itself", () => {
  // The dispatcher holds a run slot only while it hands the kickoff over, and Platform mounts the
  // board without `runSlots`, so the queue's counts are all a person sees of those runs.

  // The kickoff is written while the dispatcher still leases the decision that hands it over.
  it('counts the phase run once while its decision hands it to the kickoff', async () => {
    const { dispatcher, queuesAtHandoff } = await hostedCard();

    await dispatcher.runOnce(later());

    expect(queuesAtHandoff).toEqual([expect.objectContaining({ running: 0, claimed: [], queuedCount: 1 })]);
    expect(queuesAtHandoff[0]!.queued).toEqual([expect.objectContaining({ decisionId: null, state: 'waiting' })]);
  });

  it('shows the phase run waiting, then running while its card runs, then neither while the board backs off its retry', async () => {
    const { item, dispatcher, readQueue, runFailed, kickoff } = await hostedCard();
    const card = { id: item.id, key: item.workItem.key, title: 'Fix issue', board: item.board, phase: 'execute' };

    // The decision became a kickoff that no server has started yet.
    await dispatcher.runOnce(later());
    const waiting = await readQueue();
    expect(waiting).toMatchObject({ slots: null, running: 0, claimed: [], queuedCount: 1 });
    expect(waiting.queued).toEqual([
      expect.objectContaining({ decisionId: null, state: 'waiting', lane: 'automated', position: 1, workItem: card }),
    ]);

    // The host took the kickoff: the dispatcher's slot is free again, the run is not over.
    await dispatcher.runOnce(later());
    expect(dispatcher.runSlots().inUse).toBe(0);
    const running = await readQueue();
    expect(running).toMatchObject({ slots: null, running: 1, queuedCount: 0, queued: [] });
    expect(running.claimed).toEqual([expect.objectContaining({ state: 'claimed', role: 'work', workItem: card })]);
    expect(running.claimed[0]!.id).toBe(waiting.queued[0]!.id);

    // It failed: backing off before the board's retry, it is neither going nor waiting on a slot.
    await runFailed(await kickoff());
    expect(await readQueue()).toMatchObject({ running: 0, claimed: [] });
  });

  it("stops counting a run once its card's run needs a person", async () => {
    const { dispatcher, readQueue, runFailed, kickoff } = await hostedCard();
    await dispatcher.runOnce(later());
    for (let attempt = 1; attempt <= 5; attempt++) {
      await dispatcher.runOnce(later());
      expect((await readQueue()).running).toBe(1);
      await runFailed(await kickoff());
    }

    expect(await readQueue()).toMatchObject({ running: 0, claimed: [], queuedCount: 0, queued: [] });
  });

  it('shows a hosted phase waiting and running as the host says, and hides it while paused', async () => {
    const states = new Map<string, 'waiting' | 'running'>();
    const hostedRunStates = vi.fn(async () => states);
    const { dispatcher, readQueue, kickoff } = await hostedCard({ hostedRunStates });

    await dispatcher.runOnce(later());
    expect(await readQueue()).toMatchObject({ running: 0, queuedCount: 1 });
    expect(hostedRunStates).not.toHaveBeenCalled();

    await dispatcher.runOnce(later());
    const { bindingId, id } = await kickoff();
    states.set(bindingId, 'waiting');
    expect(await readQueue()).toMatchObject({
      running: 0,
      claimed: [],
      queuedCount: 1,
      queued: [{ id, state: 'waiting', position: 1 }],
    });
    expect(hostedRunStates).toHaveBeenCalledWith({ orgId: ORG, factoryProjectId: PROJECT_ID, bindingIds: [bindingId] });

    states.set(bindingId, 'running');
    expect(await readQueue()).toMatchObject({ running: 1, claimed: [{ id }], queuedCount: 0 });
    states.delete(bindingId);
    expect(await readQueue()).toMatchObject({ running: 0, claimed: [], queuedCount: 0, queued: [] });
  });

  it("stops counting a run once its card's binding is revoked, as the board stops showing it busy", async () => {
    const { storage, dispatcher, readQueue, kickoff } = await hostedCard();
    await dispatcher.runOnce(later());
    await dispatcher.runOnce(later());
    expect((await readQueue()).running).toBe(1);

    await storage.revokeRunBinding({
      orgId: ORG,
      factoryProjectId: PROJECT_ID,
      bindingId: (await kickoff()).bindingId,
      revokedAt: new Date(),
    });

    expect(await readQueue()).toMatchObject({ running: 0, claimed: [], queuedCount: 0, queued: [] });
  });
});
