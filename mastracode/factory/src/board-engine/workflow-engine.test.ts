import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AgentControllerEvent } from '@mastra/core/agent-controller';
import { Mastra } from '@mastra/core/mastra';
import { RUN_FENCE_CONFLICT_ERROR_ID } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';

import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createBoardRegistry, defineBoard } from '../boards/index.js';
import type { BoardRegistry } from '../boards/index.js';
import { PHASE_EXIT_METADATA_KEY } from '../boards/phase-automation.js';
import { PHASE_OUTCOME_METADATA_KEY } from '../boards/phase-outcomes.js';
import { reportedReviewWorkBoard } from '../boards/test-utils.js';
import { FactoryRuleRejectedError } from '../rules/dispatch-errors.js';
import { FactoryDecisionDispatcher } from '../rules/dispatcher.js';
import { observeSessionPhaseOutcome } from '../rules/phase-outcome-move.js';
import { FactoryTransitionService } from '../rules/transition-service.js';
import type { FactoryTransitionRequest } from '../rules/transition-service.js';
import type { RecordAuditEventInput } from '../storage/domains/audit/base.js';
import type { AuditRecorder } from '../storage/domains/audit/domain.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { FIRST_RECORDS_ERA } from '../storage/domains/work-items/board-engine-era.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { retryFactoryDecision } from '../work-items/decision-actions.js';
import { boardRunId } from './board-workflow.js';
import { DispatcherBoardEngine } from './engine.js';
import type { FactoryBoardEngine, FactoryCardRuns, FactoryRunFailure } from './engine.js';
import { createWorkflowBoardEngine, WorkflowBoardEngine } from './workflow-engine.js';
import type { WorkflowBoardEngineOptions } from './workflow-engine.js';

const ORG = 'org-1';
const PROJECT_ID = '11111111-2222-4333-8444-555555555555';

/** One process: an engine on the card storage, its workflow run by a Mastra on the shared run storage. */
function replica(
  storage: WorkItemsStorage,
  runsUrl: string,
  before?: () => Promise<void>,
  runs?: FactoryCardRuns,
  interruptWaitMs?: number,
  deadlines?: WorkflowBoardEngineOptions['deadlines'],
  audit?: AuditRecorder,
  era?: () => string | undefined,
  boards: BoardRegistry = createBoardRegistry(),
  startsQueued?: () => void,
) {
  const transitionService = new FactoryTransitionService({
    storage,
    configVersion: 'rules-v1',
    boards,
    ...(runs ? { runInFlight: runs.inFlight } : {}),
  });
  const transition = async (request: FactoryTransitionRequest) => {
    await before?.();
    return transitionService.transition(request);
  };
  const context = {
    transitionService: { transition },
    workItems: storage,
    boards,
    workflowStorageVersion,
    ...(runs ? { runs } : {}),
    ...(audit ? { audit } : {}),
    ...(era ? { era } : {}),
    ...(startsQueued ? { startsQueued } : {}),
  };
  const engine = deadlines
    ? createWorkflowBoardEngine({ deadlines })(context)
    : new WorkflowBoardEngine(context, { interruptWaitMs });
  const mastra = new Mastra({
    storage: new LibSQLStore({ id: `board-runs-${randomUUID()}`, url: runsUrl }),
    workflows: engine.workflows,
    logger: false,
  });
  onTestFinished(() => mastra.shutdown().catch(() => undefined));
  return { engine, mastra };
}

/** A Work card in Planning with a bound planning session, and an engine whose workflow Mastra runs. */
async function setup({
  deadlines,
  runs,
  era,
  boards,
  startsQueued,
}: {
  deadlines?: WorkflowBoardEngineOptions['deadlines'];
  runs?: FactoryCardRuns;
  era?: () => string | undefined;
  boards?: BoardRegistry;
  startsQueued?: () => void;
} = {}) {
  const storage = (await createFactoryStorageForTests()).workItems;
  const dir = mkdtempSync(join(tmpdir(), 'factory-board-runs-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const runsUrl = `file:${join(dir, 'runs.db')}`;
  const audited: RecordAuditEventInput[] = [];
  const audit: AuditRecorder = {
    record: async input => {
      audited.push(input);
      return null;
    },
  };
  const { engine, mastra } = replica(
    storage,
    runsUrl,
    undefined,
    runs,
    undefined,
    deadlines,
    audit,
    era,
    boards,
    startsQueued,
  );
  const prepared = await storage.prepareRunStart({
    orgId: ORG,
    userId: 'user-1',
    factoryProjectId: PROJECT_ID,
    workItem: {
      input: {
        externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:1' },
        title: 'Factory item',
        stages: ['intake'],
        sessions: {},
        metadata: { authorTrusted: true },
      },
    },
    role: 'work',
    session: { sessionId: 'session-1', branch: 'factory/item', threadId: 'thread-1' },
    resourceId: 'resource-1',
    kickoffKey: 'kickoff-1',
    kickoffMessage: null,
  });
  await storage.update({ orgId: ORG, id: prepared.item.id, userId: 'user-1', patch: { stages: ['planning'] } });
  // Told as the dispatcher tells it: a run that ended without an outcome is run once more.
  return {
    storage,
    engine,
    mastra,
    runsUrl,
    audited,
    ...prepared,
    binding: { ...prepared.binding, runsAgain: true },
  };
}

function personMove(storage: WorkItemsStorage, id: string, stage: string, identity: string) {
  return async (): Promise<FactoryTransitionRequest> => {
    const item = (await storage.get({ orgId: ORG, id }))!;
    return {
      orgId: ORG,
      factoryProjectId: PROJECT_ID,
      workItemId: id,
      board: 'work',
      stage,
      expectedRevision: item.revision,
      actor: { type: 'human', id: 'user-1' },
      ingress: { type: 'human', identity },
      cause: 'Dragged on the board.',
    };
  };
}

/** The storage version the suite's engines store card runs in; each pass of the suite sets it. */
let workflowStorageVersion: 1 | 2 = 1;

describe.each([1, 2] as const)('the workflow board engine (workflow storage v%s)', version => {
  beforeAll(() => {
    workflowStorageVersion = version;
  });

  /** A card whose planning run is going until it is stopped, or forever when `ends` is false. */
  function goingRun(ends: boolean, reached = true) {
    const calls: string[] = [];
    const stoppedFor: string[] = [];
    let inFlight = true;
    const runs: FactoryCardRuns = {
      inFlight: async () => inFlight,
      stop: async (_card, by) => {
        calls.push('stop');
        stoppedFor.push(by.userId);
        if (ends) setTimeout(() => (inFlight = false), 20);
        return reached;
      },
    };
    return { calls, runs, stoppedFor, again: () => (inFlight = true) };
  }

  it('stops the run on a card a person moves into another phase that runs, and commits the move once it ended', async () => {
    const { storage, runsUrl, item } = await setup();
    const { calls, runs } = goingRun(true);
    const { engine, mastra } = replica(storage, runsUrl, undefined, runs);

    const result = await engine.requestMove(await personMove(storage, item.id, 'execute', 'drag-1')());

    expect(result).toMatchObject({ status: 'accepted', stage: 'execute' });
    expect(calls).toEqual(['stop']);
    // That the run was stopped for the move is told to the transition only: nothing keeps it.
    const kept = JSON.stringify([
      await mastra.getWorkflow('factory-board').getWorkflowRunById(boardRunId(item.id)),
      await storage.get({ orgId: ORG, id: item.id }),
      await storage.listDeferredDecisions(ORG, PROJECT_ID),
      await storage.getTransitionResultByIngress(ORG, PROJECT_ID, 'drag-1'),
    ]);
    expect(kept).toContain('execute');
    expect(kept).not.toContain('interruptedRun');
  });

  it('stops no run for a move it already answered, asked again as another move', async () => {
    const { storage, runsUrl, item } = await setup();
    const { calls, runs, stoppedFor, again } = goingRun(true);
    const { engine } = replica(storage, runsUrl, undefined, runs);
    const first = await engine.requestMove(await personMove(storage, item.id, 'execute', 'drag-1')());
    expect(stoppedFor).toEqual(['user-1']);

    // Building's run is going when the same request id comes back, asking for a move the board allows.
    again();
    const repeated = await engine.requestMove(await personMove(storage, item.id, 'planning', 'drag-1')());

    expect(repeated).toEqual(first);
    expect(calls).toEqual(['stop']);
    expect((await storage.get({ orgId: ORG, id: item.id }))!.stages).toEqual(['execute']);
  });

  it.each(['workflow', 'dispatcher'] as const)(
    "refuses a busy card's move that only claims its run was stopped (%s engine)",
    async kind => {
      const { storage, runsUrl, item } = await setup();
      // Neither engine can stop runs here, and the transition service sees one going.
      const boards = createBoardRegistry();
      const transitionService = new FactoryTransitionService({
        storage,
        configVersion: 'rules-v1',
        boards,
        runInFlight: async () => true,
      });
      const context = { transitionService, workItems: storage, boards, workflowStorageVersion };
      const workflow = new WorkflowBoardEngine(context);
      const mastra = new Mastra({
        storage: new LibSQLStore({ id: `board-runs-${randomUUID()}`, url: runsUrl }),
        workflows: workflow.workflows,
        logger: false,
      });
      onTestFinished(() => mastra.shutdown().catch(() => undefined));
      const engine = kind === 'workflow' ? workflow : new DispatcherBoardEngine(context);

      // Whatever a caller writes on the request, the card's run was not stopped for it.
      const result = await engine.requestMove({
        ...(await personMove(storage, item.id, 'execute', 'drag-1')()),
        interruptedRun: true,
      } as FactoryTransitionRequest);

      expect(result).toMatchObject({ status: 'rejected', code: 'card_busy' });
    },
  );

  it("stores a card's run in the workflow storage version it was given, and reads the card back from it", async () => {
    const { storage, engine, mastra, item } = await setup();
    await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-1')());

    const runs = (await mastra.getStorage()!.getStore('workflows'))!;
    const other = workflowStorageVersion === 2 ? 1 : 2;
    const lookup = { runId: boardRunId(item.id), workflowName: 'factory-board' };
    expect(await runs.getWorkflowRunById({ ...lookup, storageVersion: workflowStorageVersion })).toMatchObject({
      snapshot: { status: 'suspended' },
    });
    expect(await runs.getWorkflowRunById({ ...lookup, storageVersion: other })).toBeNull();
    expect(await engine.describe({ workItemId: item.id })).toMatchObject({ phase: 'intake' });
  });

  it("ends a deleted card's run, after the inputs asked before the delete", async () => {
    const { storage, engine, mastra, item } = await setup();
    const workflow = mastra.getWorkflow('factory-board');
    await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-1')());
    expect(await workflow.getWorkflowRunById(boardRunId(item.id))).toMatchObject({ status: 'suspended' });

    const move = engine.requestMove(await personMove(storage, item.id, 'done', 'drag-2')());
    // The move is in the card's queue once its checks, which wait on nothing here, are through.
    await new Promise(resolve => setImmediate(resolve));
    const deleted = engine.cardDeleted({ workItemId: item.id });

    expect(await move).toMatchObject({ status: 'accepted' });
    await deleted;
    expect(await workflow.getWorkflowRunById(boardRunId(item.id))).toBeNull();
    expect(await engine.describe({ workItemId: item.id })).toBeUndefined();
    // A card with no run is nothing to end.
    await expect(engine.cardDeleted({ workItemId: randomUUID() })).resolves.toBeUndefined();
  });

  it("starts no run for a card that is gone, when its session's run ends or pauses or it is moved after the delete", async () => {
    const { storage, engine, mastra, item, binding } = await setup();
    const workflow = mastra.getWorkflow('factory-board');
    await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-1')());
    const late = await personMove(storage, item.id, 'done', 'drag-2')();
    await storage.delete({ orgId: ORG, id: item.id });
    await engine.cardDeleted({ workItemId: item.id });

    // Deleting a card doesn't stop its session, whose run can end long after.
    await expect(engine.runEnded(binding, engine)).resolves.toBe(false);
    await expect(engine.runPaused(binding)).resolves.toBeUndefined();
    await expect(engine.requestMove(late)).resolves.toMatchObject({ status: 'rejected' });

    expect(await workflow.getWorkflowRunById(boardRunId(item.id))).toBeNull();
  });

  it("refuses a person's move as busy, leaving the run be, when the stopped run doesn't end in time", async () => {
    const { storage, runsUrl, item } = await setup();
    const { calls, runs } = goingRun(false);
    const { engine } = replica(storage, runsUrl, undefined, runs, 120);

    const result = await engine.requestMove(await personMove(storage, item.id, 'execute', 'drag-1')());

    expect(result).toMatchObject({ status: 'rejected', code: 'card_busy' });
    expect(calls).toEqual(['stop']);
    expect((await storage.get({ orgId: ORG, id: item.id }))!.stages).toEqual(['planning']);
  });

  it("refuses a person's move as busy at once when the run isn't this process's to stop", async () => {
    const { storage, runsUrl, item } = await setup();
    const { calls, runs } = goingRun(false, false);
    // A wait no test would sit through: the refusal must not take it.
    const { engine } = replica(storage, runsUrl, undefined, runs, 600_000);

    const result = await engine.requestMove(await personMove(storage, item.id, 'execute', 'drag-1')());

    expect(result).toMatchObject({ status: 'rejected', code: 'card_busy' });
    expect(calls).toEqual(['stop']);
    expect((await storage.get({ orgId: ORG, id: item.id }))!.stages).toEqual(['planning']);
  });

  it('takes on a move that looks good and answers it later, and answers one its first checks refuse on the spot', async () => {
    const { storage, runsUrl, item } = await setup();
    // Holds the commits back, so a move can be asked while the one before it hasn't landed.
    const held = Promise.withResolvers<void>();
    let hold = false;
    const { engine } = replica(storage, runsUrl, () => (hold ? held.promise : undefined));

    // No such edge, and a revision the card has moved past: answered like any move.
    const noEdge = await engine.submitMove(await personMove(storage, item.id, 'pr-review', 'drag-1')());
    expect(noEdge).toMatchObject({ answered: { status: 'rejected', code: 'invalid_transition' } });
    const stale = await engine.submitMove({
      ...(await personMove(storage, item.id, 'done', 'drag-2')()),
      expectedRevision: item.revision + 5,
    });
    expect(stale).toMatchObject({ answered: { status: 'rejected', code: 'stale' } });
    hold = true;
    // Two moves from the revision a person saw both look good; only the commit tells the second it lost.
    const seen = await personMove(storage, item.id, 'execute', 'drag-3')();
    const first = await engine.submitMove(seen);
    const second = await engine.submitMove({
      ...seen,
      stage: 'done',
      ingress: { type: 'human', identity: 'drag-4' },
    });
    held.resolve();
    if (!('inputId' in first) || !('inputId' in second)) throw new Error('A move was answered on the spot.');
    expect(second.inputId).not.toBe(first.inputId);
    expect(await first.settled).toMatchObject({ status: 'accepted', stage: 'execute' });
    expect(await second.settled).toMatchObject({ status: 'rejected', code: 'stale' });

    // A move no person made isn't one the board waits on.
    const ruled = await engine.submitMove({
      ...(await personMove(storage, item.id, 'intake', 'rule-1')()),
      actor: { type: 'system', id: 'factory' },
      ingress: { type: 'rule', identity: 'rule-1' },
    } as FactoryTransitionRequest);
    expect(ruled).toHaveProperty('answered');
  });

  it('stops nothing for a move the board would refuse, a move no person made, or a move to a phase that runs nothing', async () => {
    const { storage, runsUrl, item } = await setup();
    const { calls, runs } = goingRun(true);
    const { engine } = replica(storage, runsUrl, undefined, runs);
    const move = (stage: string) => personMove(storage, item.id, stage, `drag-${stage}`)();

    // No such edge, and a revision the card has moved past.
    expect(await engine.requestMove(await move('pr-review'))).toMatchObject({
      status: 'rejected',
      code: 'invalid_transition',
    });
    expect(await engine.requestMove({ ...(await move('execute')), expectedRevision: 1 })).toMatchObject({
      status: 'rejected',
      code: 'stale',
    });
    await engine.requestMove({
      ...(await move('execute')),
      actor: { type: 'rule', id: 'rule-1' },
      ingress: { type: 'rule', identity: 'rule-1:execute' },
      expectedRevision: 1,
    });
    expect(calls).toEqual([]);
    // Intake runs nothing: the run keeps going while the card rests there.
    expect(await engine.requestMove(await move('intake'))).toMatchObject({ status: 'accepted' });
    expect(calls).toEqual([]);
  });

  it("moves a card through the card's one board run, answering each request with the transition's result", async () => {
    const { storage, engine, mastra, item } = await setup();

    const result = await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-1')());

    expect(result).toMatchObject({ status: 'accepted' });
    expect((await storage.get({ orgId: ORG, id: item.id }))!.stages).toEqual(['intake']);
    const run = await mastra.getWorkflow('factory-board').getWorkflowRunById(boardRunId(item.id));
    expect(run?.status).toBe('suspended');
  });

  it('answers with the refusal the transition service gave, and keeps waiting for the next input', async () => {
    const { storage, engine, item } = await setup();

    const refusal = await engine.requestMove(await personMove(storage, item.id, 'no-such-phase', 'drag-1')());

    expect(refusal).toMatchObject({ status: 'rejected', code: 'invalid_transition', itemId: item.id });
    await expect(engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-2')())).resolves.toMatchObject({
      status: 'accepted',
    });
  });

  it('records what the card is doing after each move, by the phase it lands in', async () => {
    const { storage, engine, item } = await setup();
    await expect(engine.describe({ workItemId: item.id })).resolves.toBeUndefined();

    await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-1')());
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'resting',
      phase: 'intake',
      probes: 0,
    });

    // A refused move leaves what the card was doing as it was.
    await expect(
      engine.requestMove(await personMove(storage, item.id, 'no-such-phase', 'drag-2')()),
    ).resolves.toMatchObject({ status: 'rejected' });
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'resting',
      phase: 'intake',
      probes: 0,
    });

    await engine.requestMove(await personMove(storage, item.id, 'done', 'drag-3')());
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'terminal',
      phase: 'done',
      probes: 0,
    });
  });

  it('records a working phase as running once its run has a go-ahead, and as awaiting its start until then', async () => {
    const { storage, engine, item, binding } = await setup();
    await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-1')());
    const into = async (stage: string, identity: string) => ({
      ...(await personMove(storage, item.id, stage, identity)()),
      ingress: { type: 'rule' as const, identity },
    });

    // A rule's move carries nobody's go-ahead, and Planning doesn't start on its own.
    await expect(
      engine.requestMove({ ...(await into('planning', 'rule-1')), actor: { type: 'system', id: 'rule' } }),
    ).resolves.toMatchObject({ status: 'accepted', stage: 'planning' });
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'awaiting_start',
      phase: 'planning',
      probes: 0,
    });

    // The card's own session ending the phase is the go-ahead for the next phase's run.
    await storage.update({
      orgId: ORG,
      id: item.id,
      userId: 'agent:binding',
      patch: {
        metadata: {
          [PHASE_EXIT_METADATA_KEY]: { phase: 'planning', tool: 'submit_plan', at: new Date().toISOString() },
        },
      },
    });
    await expect(engine.runEnded(binding, engine)).resolves.toBe(true);
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'running',
      deadlineAt: expect.any(Number),
      phase: 'execute',
      probes: 0,
      lastOutcome: 'advance',
    });
  });

  it('waits, never probes, once an approved exit tool reports an outcome that keeps the card in its phase', async () => {
    // Opening the change request is the approval: the card waits for the pull request to move it.
    const board = defineBoard({
      id: 'work',
      title: 'Self-reviewing work',
      initialPhase: 'intake',
      phases: {
        intake: { title: 'Intake', kind: 'resting', nextPhases: ['planning'] },
        planning: {
          title: 'Self-review',
          kind: 'working',
          runner: { skill: 'factory-self-review', context: 'work' },
          nextPhases: ['intake'],
          outcomes: [
            { key: 'approve', label: 'Approve', to: 'planning' },
            { key: 'fix', label: 'Fix', to: 'intake' },
          ],
          exitTool: { id: 'task_check', approved: 'approve', refused: 'fix' },
        },
      },
    });
    const { storage, engine, item, binding } = await setup({ boards: new Map([['work', board]]) });
    await storage.update({
      orgId: ORG,
      id: item.id,
      userId: 'agent:binding',
      patch: {
        metadata: {
          [PHASE_EXIT_METADATA_KEY]: { phase: 'planning', tool: 'task_check', at: new Date().toISOString() },
        },
      },
    });

    await engine.runEnded({ ...binding, runEnd: 'run-1' }, engine);
    await engine.runEnded({ ...binding, runEnd: 'run-2' }, engine);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
      state: 'awaiting_start',
      phase: 'planning',
      probes: 0,
      lastOutcome: 'approve',
    });
    expect((await storage.get({ orgId: ORG, id: item.id }))!.stages).toEqual(['planning']);
  });

  it('waits, never probes, once an exit tool names an outcome that keeps the card in its phase, unlike one reported in words', async () => {
    const board = defineBoard({
      id: 'work',
      title: 'Self-reviewing work',
      initialPhase: 'intake',
      phases: {
        intake: { title: 'Intake', kind: 'resting', nextPhases: ['planning'] },
        planning: {
          title: 'Self-review',
          kind: 'working',
          runner: { skill: 'factory-self-review', context: 'work' },
          nextPhases: ['intake'],
          outcomes: [
            { key: 'approve', label: 'Approve', to: 'planning' },
            { key: 'fix', label: 'Fix', to: 'intake' },
          ],
          exitTool: { id: 'factory_self_review' },
        },
      },
    });
    const reported = (exitTool?: string) => ({
      [PHASE_OUTCOME_METADATA_KEY]: {
        phase: 'planning',
        outcome: 'approve',
        to: 'planning',
        reason: 'Every check passes.',
        source: 'reported',
        at: new Date().toISOString(),
        bindingId: 'binding',
        ...(exitTool ? { exitTool, toolCallId: 'call-1' } : {}),
      },
    });
    for (const [exitTool, state] of [
      ['factory_self_review', 'awaiting_start'],
      [undefined, 'probing'],
    ] as const) {
      const { storage, engine, item, binding } = await setup({ boards: new Map([['work', board]]) });
      await storage.update({
        orgId: ORG,
        id: item.id,
        userId: 'agent:binding',
        patch: { metadata: reported(exitTool) },
      });

      await engine.runEnded({ ...binding, runEnd: 'run-1' }, engine);
      await expect(engine.describe({ workItemId: item.id }), exitTool ?? 'in words').resolves.toMatchObject({ state });
    }
  });

  it("counts no probe for a run end nobody follows with another run, like a person's chat turn", async () => {
    const { engine, item, binding } = await setup();
    const chat = { ...binding, runsAgain: undefined };
    await engine.runEnded({ ...binding, runEnd: 'run-1' }, engine);
    const probing = { state: 'probing', deadlineAt: expect.any(Number), phase: 'planning', probes: 1 };
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(probing);

    await expect(engine.runEnded({ ...chat, runEnd: 'run-2' }, engine)).resolves.toBe(false);
    await expect(engine.runEnded({ ...chat, runEnd: 'run-3' }, engine)).resolves.toBe(false);
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(probing);

    // The dispatcher's telling still counts for a run the session's own telling came first for.
    await expect(engine.runEnded({ ...binding, runEnd: 'run-3' }, engine)).resolves.toBe(false);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
      state: 'needs_attention',
      probes: 2,
    });
  });

  it("starts the record over when the card moves to another board's phase of the same name", async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const dir = mkdtempSync(join(tmpdir(), 'factory-board-runs-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    // A board whose Planning is where cards rest; Work's Planning runs the planning agent.
    const parked = defineBoard({
      id: 'parked',
      name: 'Parked',
      initialPhase: 'planning',
      phases: {
        planning: { name: 'Planning', kind: 'resting', nextPhases: ['done'] },
        done: { name: 'Done', kind: 'terminal' },
      },
    });
    const boards = createBoardRegistry({ boards: [parked] });
    const engine = new WorkflowBoardEngine({
      transitionService: new FactoryTransitionService({ storage, configVersion: 'rules-v1', boards }),
      workItems: storage,
      boards,
      workflowStorageVersion,
    });
    const mastra = new Mastra({
      storage: new LibSQLStore({ id: `board-runs-${randomUUID()}`, url: `file:${join(dir, 'runs.db')}` }),
      workflows: engine.workflows,
      logger: false,
    });
    onTestFinished(() => mastra.shutdown().catch(() => undefined));
    const { item, binding } = await storage.prepareRunStart({
      orgId: ORG,
      userId: 'user-1',
      factoryProjectId: PROJECT_ID,
      workItem: {
        input: {
          externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:1' },
          title: 'Factory item',
          stages: ['intake'],
          sessions: {},
          metadata: { authorTrusted: true },
        },
      },
      role: 'work',
      session: { sessionId: 'session-1', branch: 'factory/item', threadId: 'thread-1' },
      resourceId: 'resource-1',
      kickoffKey: 'kickoff-1',
      kickoffMessage: null,
    });
    await storage.update({ orgId: ORG, id: item.id, userId: 'user-1', patch: { stages: ['planning'] } });
    await engine.runEnded({ ...binding, runEnd: 'run-1', runsAgain: true }, engine);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
      state: 'probing',
      deadlineAt: expect.any(Number),
      probes: 1,
    });

    const move = await personMove(storage, item.id, 'planning', 'drag-1')();
    await expect(engine.requestMove({ ...move, board: 'parked' })).resolves.toMatchObject({ status: 'accepted' });

    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'resting',
      phase: 'planning',
      probes: 0,
    });
  });

  it('keeps what the card is doing when a move it already applied is asked again', async () => {
    const { storage, engine, item, binding } = await setup();
    await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-1')());
    const byAgent: FactoryTransitionRequest = {
      ...(await personMove(storage, item.id, 'planning', 'agent-1')()),
      actor: { type: 'agent', id: 'agent:binding' },
      ingress: { type: 'agent', identity: 'agent-1' },
    };
    const first = await engine.requestMove(byAgent);
    expect(first).toMatchObject({ status: 'accepted' });
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
      state: 'running',
      deadlineAt: expect.any(Number),
      probes: 0,
    });
    await engine.runEnded({ ...binding, runEnd: 'run-1' }, engine);
    await engine.runEnded({ ...binding, runEnd: 'run-2' }, engine);
    const flagged = await engine.describe({ workItemId: item.id });
    expect(flagged).toMatchObject({ state: 'needs_attention', phase: 'planning', probes: 2 });

    // The transition service answers the repeat with the first move's result, the run it queued included.
    await expect(engine.requestMove(byAgent)).resolves.toEqual(first);

    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(flagged);
  });

  it('counts nothing for a run end told again after a later run ended', async () => {
    const { engine, item, binding } = await setup();

    await engine.runEnded({ ...binding, runEnd: 'run-1' }, engine);
    await engine.runEnded({ ...binding, runEnd: 'run-2' }, engine);
    await engine.runEnded({ ...binding, runEnd: 'run-1' }, engine);
    await engine.runEnded({ ...binding, runEnd: 'run-2' }, engine);

    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
      state: 'needs_attention',
      probes: 2,
    });
  });

  it('probes a run that ended without an outcome, and flags the card when the next one ends the same way', async () => {
    const { storage, engine, item, binding } = await setup();

    await expect(engine.runEnded({ ...binding, runEnd: 'run-1' }, engine)).resolves.toBe(false);
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'probing',
      deadlineAt: expect.any(Number),
      phase: 'planning',
      probes: 1,
    });

    await expect(engine.runEnded({ ...binding, runEnd: 'run-2' }, engine)).resolves.toBe(false);
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'needs_attention',
      phase: 'planning',
      probes: 2,
      reason: "The agent's run ended twice before submit_plan ended the phase.",
    });
    expect((await storage.get({ orgId: ORG, id: item.id }))!.stages).toEqual(['planning']);
  });

  it('says a phase without an exit tool ended without an outcome reported', async () => {
    const { storage, engine, item, binding } = await setup();
    await storage.update({ orgId: ORG, id: item.id, userId: 'user-1', patch: { stages: ['execute'] } });

    await engine.runEnded({ ...binding, runEnd: 'run-1' }, engine);
    await engine.runEnded({ ...binding, runEnd: 'run-2' }, engine);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
      state: 'needs_attention',
      phase: 'execute',
      reason: "The agent's run ended twice without reporting how the phase ended.",
    });
  });

  it('flags the card at once when the run that ended without an outcome will not be run again', async () => {
    const { engine, item, binding } = await setup();

    // The dispatcher's attempts were spent on an earlier failure: this end is the phase's last.
    await expect(engine.runEnded({ ...binding, runEnd: 'run-1', runsAgain: false }, engine)).resolves.toBe(false);

    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'needs_attention',
      phase: 'planning',
      probes: 1,
      reason: "The agent's run ended before submit_plan ended the phase, and it will not be run again.",
    });
  });

  it('counts failed attempts at the phase, and flags the card with the last failure’s label', async () => {
    const { storage, engine, mastra, item, binding } = await setup();
    const card = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role };

    await engine.runFailed(card, {
      code: 'run_failed',
      attempt: 1,
      terminal: false,
      decisionId: 'decision-1',
      runKey: 'decision-1-key',
    });
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'running',
      deadlineAt: expect.any(Number),
      phase: 'planning',
      probes: 0,
      attempts: 1,
    });

    // The run that ran again ended without an outcome: probing keeps the attempts counted.
    await engine.runEnded({ ...binding, runEnd: 'run-2' }, engine);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
      state: 'probing',
      deadlineAt: expect.any(Number),
      attempts: 1,
    });

    await engine.runFailed(card, {
      code: 'run_failed',
      attempt: 2,
      terminal: true,
      decisionId: 'decision-1',
      runKey: 'decision-1-key',
    });
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'needs_attention',
      phase: 'planning',
      probes: 1,
      attempts: 2,
      failure: 'run_failed',
      reason: 'Agent run ended in error',
    });
    expect((await storage.get({ orgId: ORG, id: item.id }))!.stages).toEqual(['planning']);
    // The failure's code and label are all the run keeps of it.
    const stored = JSON.stringify(await mastra.getWorkflow('factory-board').getWorkflowRunById(boardRunId(item.id)));
    expect(stored).not.toContain('user-1');
    expect(stored).not.toContain(ORG);
  });

  it("flags the card on a board rule's refusal with the refusal's wording", async () => {
    const { engine, item, binding } = await setup();
    const card = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role };

    await engine.runFailed(card, {
      code: 'forbidden',
      attempt: 1,
      terminal: true,
      decisionId: 'decision-1',
      runKey: 'decision-1-key',
    });

    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
      state: 'needs_attention',
      attempts: 1,
      failure: 'forbidden',
      reason: "A board rule refused the run's move: the board refused the move",
    });
  });

  it('gives a running or probing card a deadline, keeps it while the card stays so, and drops it otherwise', async () => {
    const { storage, engine, item, binding } = await setup({ deadlines: { runningMs: 60_000, probingMs: 5_000 } });
    const card = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role };
    const deadline = async () => (await engine.describe({ workItemId: item.id }))?.deadlineAt;
    const within = async (ms: number, ask: () => Promise<unknown>) => {
      const from = Date.now();
      await ask();
      const at = await deadline();
      expect(at).toBeGreaterThanOrEqual(from + ms);
      expect(at).toBeLessThanOrEqual(Date.now() + ms);
      return at;
    };

    const running = await within(60_000, () =>
      engine.runFailed(card, {
        code: 'run_failed',
        attempt: 1,
        terminal: false,
        decisionId: 'decision-1',
        runKey: 'decision-1-key',
      }),
    );
    // A retry of the same phase run is the same stretch of running.
    await engine.runFailed(card, {
      code: 'run_failed',
      attempt: 2,
      terminal: false,
      decisionId: 'decision-1',
      runKey: 'decision-1-key',
    });
    await expect(deadline()).resolves.toBe(running);

    await within(5_000, () => engine.runEnded({ ...binding, runEnd: 'run-1' }, engine));
    await engine.runPaused(binding);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'awaiting_approval' });
    await expect(deadline()).resolves.toBeUndefined();

    await engine.runEnded({ ...binding, runEnd: 'run-2' }, engine);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'needs_attention' });
    await expect(deadline()).resolves.toBeUndefined();

    // Start runs the phase again: a new stretch of running with a deadline of its own.
    const started = await within(60_000, async () =>
      engine.requestMove({ ...(await personMove(storage, item.id, 'planning', 'start-1')()), reenter: true }),
    );
    // Its run done, started once more: the new run gets its own deadline, not the one before's.
    const now = new Date();
    for (const claimed of await storage.claimDeferredDecisions({
      ownerId: 'worker',
      now,
      leaseExpiresAt: new Date(now.getTime() + 30_000),
      limit: 10,
    })) {
      await storage.completeDeferredDecision({ ...claimed, ownerId: 'worker' }, now);
    }
    await new Promise(resolve => setTimeout(resolve, 5));
    const restarted = await within(60_000, async () =>
      engine.requestMove({ ...(await personMove(storage, item.id, 'planning', 'start-2')()), reenter: true }),
    );
    expect(restarted).toBeGreaterThan(started!);
    await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-1')());
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'resting' });
    await expect(deadline()).resolves.toBeUndefined();
  });

  it('gives a running card six hours and a probing card half an hour by default', async () => {
    const { engine, item, binding } = await setup();
    const from = Date.now();
    await engine.runEnded({ ...binding, runEnd: 'run-1' }, engine);
    expect((await engine.describe({ workItemId: item.id }))?.deadlineAt).toBeGreaterThanOrEqual(from + 30 * 60_000);
    expect((await engine.describe({ workItemId: item.id }))?.deadlineAt).toBeLessThanOrEqual(Date.now() + 30 * 60_000);

    await engine.runFailed(
      { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role },
      { code: 'run_failed', attempt: 1, terminal: false, decisionId: 'decision-1', runKey: 'decision-1-key' },
    );
    expect((await engine.describe({ workItemId: item.id }))?.deadlineAt).toBeGreaterThanOrEqual(from + 6 * 3_600_000);
  });

  /** Runs on the card's sessions as a sweep finds them: ended, or still going and stoppable or not. */
  function sweptRuns(state: { inFlight: boolean; stops?: boolean }) {
    const stopped: ({ userId: string } | undefined)[] = [];
    const runs: FactoryCardRuns = {
      inFlight: async () => state.inFlight,
      stop: async (_card, by) => {
        stopped.push(by);
        return state.stops ?? false;
      },
    };
    return { runs, stopped };
  }
  const HOUR = 3_600_000;

  it('flags a running card whose run ended unseen once its deadline passed, since nothing runs its phase again', async () => {
    const { runs } = sweptRuns({ inFlight: false });
    const { storage, engine, item, binding } = await setup({ runs });
    const card = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role };
    await engine.runFailed(card, {
      code: 'run_failed',
      attempt: 1,
      terminal: false,
      decisionId: 'decision-1',
      runKey: 'decision-1-key',
    });

    // Not due yet: nothing changes.
    await engine.sweep(Date.now() + HOUR, engine);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'running', probes: 0 });

    // No run is going and none is queued: probing would wait on a run nobody starts.
    await engine.sweep(Date.now() + 7 * HOUR, engine);
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'needs_attention',
      phase: 'planning',
      probes: 1,
      attempts: 1,
      reason: "The agent's run ended before submit_plan ended the phase, and it will not be run again.",
    });
    expect((await storage.get({ orgId: ORG, id: item.id }))!.stages).toEqual(['planning']);
  });

  describe("a host reporting its phase run's failure", () => {
    /**
     * A card whose phase run a host starts: its kickoff is the card's run, and a dispatcher hands
     * each attempt to the host, which only records what it was asked to start.
     */
    async function hosted() {
      const woken: number[] = [];
      const { storage, engine, runsUrl } = await setup({ startsQueued: () => woken.push(Date.now()) });
      const { item, binding } = await storage.prepareRunStart({
        orgId: ORG,
        userId: 'user-1',
        factoryProjectId: PROJECT_ID,
        workItem: {
          input: {
            externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:hosted' },
            title: 'Hosted item',
            stages: ['planning'],
            sessions: {},
            metadata: { authorTrusted: true },
          },
        },
        role: 'work',
        session: { sessionId: 'session-hosted', branch: 'factory/hosted', threadId: 'thread-hosted' },
        resourceId: 'resource-hosted',
        kickoffKey: 'kickoff-hosted',
        kickoffMessage: 'Plan this.',
      });
      await engine.adopt({ orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id });
      const started: { attempt: number; resume: boolean }[] = [];
      const pings: (string | undefined)[] = [];
      const dispatcher = new FactoryDecisionDispatcher({
        controller: { getSession: async () => undefined } as never,
        transitionService: new FactoryTransitionService({ storage, configVersion: 'rules-v1' }),
        boardEngine: engine,
        storage,
        executePhaseKickoff: async ({ record, resume, ping }) => {
          if (record.kickoffKey === 'kickoff-hosted') {
            started.push({ attempt: record.attempts, resume });
            pings.push(ping);
          }
          return { runId: `host-run-${record.attempts}` };
        },
      });
      const seat = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role };
      const kickoff = async () =>
        (await storage.listPendingStarts(ORG, PROJECT_ID)).find(start => start.bindingId === binding.id)!;
      // As a host tells it: under the key it gave the attempt, naming the binding the kickoff is on.
      const failed = (attempt: number) =>
        engine.runFailed(seat, {
          code: 'run_failed',
          attempt,
          terminal: false,
          decisionId: `kickoff-hosted:resume:${attempt}`,
          runKey: `kickoff-hosted:resume:${attempt}`,
          startAgain: { bindingId: binding.id },
        });
      // As a host tells of a run that ended without the phase's outcome: the kickoff's attempt it ran.
      const endedWithoutOutcome = (attempt: number) =>
        // Named as a host following the README would: no `runEnd` of its own.
        engine.runEnded({ ...seat, id: binding.id, startAgain: { attempt } }, engine);
      return {
        storage,
        engine,
        runsUrl,
        item,
        binding,
        seat,
        dispatcher,
        started,
        pings,
        woken,
        kickoff,
        failed,
        endedWithoutOutcome,
      };
    }

    it("starts a host's failed run again after the card's backoff, resumed, until its attempts run out", async () => {
      const { engine, item, dispatcher, started, woken, kickoff, failed } = await hosted();
      await dispatcher.runOnce(new Date());
      expect(await kickoff()).toMatchObject({ status: 'sent', attempts: 1 });

      for (const attempt of [1, 2, 3, 4]) {
        const verdict = await failed(attempt);
        if (!verdict || !('retryAt' in verdict)) throw new Error(`attempt ${attempt} was not run again`);
        const reopened = await kickoff();
        expect(reopened).toMatchObject({ status: 'retry', attempts: attempt });
        expect(reopened.availableAt.getTime()).toBe(verdict.retryAt.getTime());
        expect(woken).toHaveLength(attempt);

        // Not before the card's backoff is over.
        await dispatcher.runOnce(new Date(verdict.retryAt.getTime() - 1));
        expect(started).toHaveLength(attempt);
        await dispatcher.runOnce(verdict.retryAt);
        expect(await kickoff()).toMatchObject({ status: 'sent', attempts: attempt + 1 });
      }
      await expect(failed(5)).resolves.toEqual({ retry: false });

      expect(started).toEqual([
        { attempt: 1, resume: false },
        { attempt: 2, resume: true },
        { attempt: 3, resume: true },
        { attempt: 4, resume: true },
        { attempt: 5, resume: true },
      ]);
      expect(await kickoff()).toMatchObject({ status: 'sent', attempts: 5 });
      expect(woken).toHaveLength(4);
      await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
        state: 'needs_attention',
        attempts: 5,
        failure: 'run_failed',
      });
    });

    it("runs a host's phase once more, pinging the agent for its outcome, when a run ends without one, and gives up on the second", async () => {
      const { engine, item, dispatcher, started, pings, woken, kickoff, endedWithoutOutcome } = await hosted();
      await dispatcher.runOnce(new Date());

      await expect(endedWithoutOutcome(1)).resolves.toBe(false);
      await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'probing', probes: 1 });
      expect(await kickoff()).toMatchObject({ status: 'retry', attempts: 1 });
      expect(woken).toHaveLength(1);
      // Told again, the end is counted once and opens nothing more.
      await endedWithoutOutcome(1);
      expect(woken).toHaveLength(1);
      await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'probing', probes: 1 });

      await dispatcher.runOnce(new Date(Date.now() + 1));
      expect(started).toEqual([
        { attempt: 1, resume: false },
        { attempt: 2, resume: true },
      ]);
      expect(pings[0]).toBeUndefined();
      expect(pings[1]).toContain('ended without reporting how this phase ended');
      expect(pings[1]).toContain('`submit_plan`');

      await endedWithoutOutcome(2);
      await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
        state: 'needs_attention',
        probes: 2,
        reason: "The agent's run ended twice before submit_plan ended the phase.",
      });
      expect(await kickoff()).toMatchObject({ status: 'sent', attempts: 2 });
      expect(woken).toHaveLength(1);
    });

    it("ignores a host's late report that a run ended without an outcome once a later attempt took over", async () => {
      const { engine, item, dispatcher, started, woken, kickoff, failed, endedWithoutOutcome } = await hosted();
      await dispatcher.runOnce(new Date());
      const verdict = await failed(1);
      if (!verdict || !('retryAt' in verdict)) throw new Error('attempt 1 was not run again');
      await dispatcher.runOnce(verdict.retryAt);
      expect(started.map(start => start.attempt)).toEqual([1, 2]);
      const before = await engine.describe({ workItemId: item.id });

      await expect(endedWithoutOutcome(1)).resolves.toBe(false);
      await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(before);
      expect(await kickoff()).toMatchObject({ status: 'sent', attempts: 2 });
      expect(woken).toHaveLength(1);
    });

    it("settles a host's failed run by the outcome it had already reported, instead of running the phase again", async () => {
      const { storage, engine, item, binding, dispatcher, started, woken, kickoff, failed } = await hosted();
      await dispatcher.runOnce(new Date());
      await storage.update({
        orgId: ORG,
        id: item.id,
        userId: 'agent:binding',
        patch: {
          metadata: {
            authorTrusted: true,
            [PHASE_OUTCOME_METADATA_KEY]: {
              phase: 'planning',
              outcome: 'advance',
              to: 'execute',
              reason: 'Plan approved.',
              source: 'reported',
              at: new Date().toISOString(),
              bindingId: binding.id,
              exitTool: 'submit_plan',
              toolCallId: 'call-1',
            },
          },
        },
      });

      await expect(failed(1)).resolves.toEqual({ retry: false });

      expect((await storage.get({ orgId: ORG, id: item.id }))?.stages).toEqual(['execute']);
      expect(started).toEqual([{ attempt: 1, resume: false }]);
      expect(await kickoff()).toMatchObject({ status: 'sent', attempts: 1 });
      expect(woken).toEqual([]);
      await expect(engine.describe({ workItemId: item.id })).resolves.not.toMatchObject({ state: 'needs_attention' });
    });

    it("runs a host's failed phase again when the outcome on the card is another session's", async () => {
      const { storage, item, dispatcher, woken, failed } = await hosted();
      await dispatcher.runOnce(new Date());
      await storage.update({
        orgId: ORG,
        id: item.id,
        userId: 'agent:binding',
        patch: {
          metadata: {
            authorTrusted: true,
            [PHASE_OUTCOME_METADATA_KEY]: {
              phase: 'planning',
              outcome: 'advance',
              to: 'execute',
              reason: 'Plan approved.',
              source: 'reported',
              at: new Date().toISOString(),
              bindingId: 'another-binding',
              exitTool: 'submit_plan',
              toolCallId: 'call-1',
            },
          },
        },
      });

      await expect(failed(1)).resolves.toHaveProperty('retryAt');
      expect((await storage.get({ orgId: ORG, id: item.id }))?.stages).toEqual(['planning']);
      expect(woken).toHaveLength(1);
    });

    it("starts a host's failed run once however often its failure is told", async () => {
      const { dispatcher, woken, kickoff, failed } = await hosted();
      await dispatcher.runOnce(new Date());

      const first = await failed(1);
      await expect(failed(1)).resolves.toEqual(first);
      expect(first).toHaveProperty('retryAt');
      expect(woken).toHaveLength(1);
      expect(await kickoff()).toMatchObject({ status: 'retry', attempts: 1 });
    });

    it("ignores a host's late report of an attempt a later one took over from", async () => {
      const { storage, engine, item, binding, dispatcher, started, woken, kickoff, failed } = await hosted();
      await dispatcher.runOnce(new Date());
      // Attempt 1's report was lost; its kickoff was opened again and attempt 2 started.
      await storage.reopenPendingStart({
        orgId: ORG,
        factoryProjectId: PROJECT_ID,
        bindingId: binding.id,
        attempt: 1,
        availableAt: new Date(),
        now: new Date(),
      });
      await dispatcher.runOnce(new Date(Date.now() + 1));
      expect(started.map(start => start.attempt)).toEqual([1, 2]);
      const before = await engine.describe({ workItemId: item.id });

      await expect(failed(1)).resolves.toBeUndefined();

      await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(before);
      expect(await kickoff()).toMatchObject({ status: 'sent', attempts: 2 });
      expect(woken).toEqual([]);
      // Attempt 2's own failure is the card's.
      await expect(failed(2)).resolves.toHaveProperty('retryAt');
    });

    it("ignores a host's report of an attempt another one took over from while the report waited", async () => {
      const { storage, runsUrl, engine, item, binding, dispatcher, started, kickoff } = await hosted();
      await dispatcher.runOnce(new Date());
      await storage.reopenPendingStart({
        orgId: ORG,
        factoryProjectId: PROJECT_ID,
        bindingId: binding.id,
        attempt: 1,
        availableAt: new Date(),
        now: new Date(),
      });
      const before = await engine.describe({ workItemId: item.id });
      // Attempt 1's report is checked against its kickoff, then waits for the card: meanwhile a
      // dispatcher claims the kickoff, and attempt 2 starts.
      let raced = false;
      const racing = new Proxy(storage, {
        get: (target, key) => {
          const value: unknown = Reflect.get(target, key);
          if (key === 'get' && typeof value === 'function') {
            return async (...args: unknown[]) => {
              if (!raced) {
                raced = true;
                await dispatcher.runOnce(new Date(Date.now() + 1));
              }
              return value.apply(target, args);
            };
          }
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const racer = replica(racing, runsUrl).engine;

      await expect(
        racer.runFailed(
          { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role },
          {
            code: 'run_failed',
            attempt: 1,
            terminal: true,
            decisionId: 'host-run',
            runKey: 'host-run',
            startAgain: { bindingId: binding.id },
          },
        ),
      ).resolves.toBeUndefined();

      expect(raced).toBe(true);
      expect(started.map(start => start.attempt)).toEqual([1, 2]);
      expect(await kickoff()).toMatchObject({ status: 'sent', attempts: 2 });
      await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(before);
    });

    it("ignores a host's report of a run whose seat was given up", async () => {
      const { storage, engine, item, binding, dispatcher, woken, failed } = await hosted();
      await dispatcher.runOnce(new Date());
      const before = await engine.describe({ workItemId: item.id });
      await storage.revokeRunBinding({
        orgId: ORG,
        factoryProjectId: PROJECT_ID,
        bindingId: binding.id,
        revokedAt: new Date(),
      });

      await expect(failed(1)).resolves.toBeUndefined();

      await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(before);
      expect(woken).toEqual([]);
    });

    it("ignores a host's reports of a run whose seat was given up while they waited for the card", async () => {
      const { storage, runsUrl, engine, item, binding, seat, dispatcher } = await hosted();
      await dispatcher.runOnce(new Date());
      const before = await engine.describe({ workItemId: item.id });
      // Each report is checked against its kickoff, then waits for the card: meanwhile the seat is given up.
      let revoke = true;
      const racing = new Proxy(storage, {
        get: (target, key) => {
          const value: unknown = Reflect.get(target, key);
          if (key === 'get' && typeof value === 'function') {
            return async (...args: unknown[]) => {
              if (revoke) {
                revoke = false;
                await target.revokeRunBinding({
                  orgId: ORG,
                  factoryProjectId: PROJECT_ID,
                  bindingId: binding.id,
                  revokedAt: new Date(),
                });
              }
              return value.apply(target, args);
            };
          }
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const racer = replica(racing, runsUrl).engine;

      await expect(
        racer.runFailed(seat, {
          code: 'run_failed',
          attempt: 1,
          terminal: true,
          decisionId: 'host-run',
          runKey: 'host-run',
          startAgain: { bindingId: binding.id },
        }),
      ).resolves.toBeUndefined();
      await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(before);
    });

    it("ignores a host's run end whose seat was given up while the report waited for the card", async () => {
      const { storage, runsUrl, engine, item, binding, seat, dispatcher } = await hosted();
      await dispatcher.runOnce(new Date());
      const before = await engine.describe({ workItemId: item.id });
      // The report is checked against its kickoff and seat, then waits for the card: meanwhile the seat is given up.
      let revoke = true;
      const racing = new Proxy(storage, {
        get: (target, key) => {
          const value: unknown = Reflect.get(target, key);
          if (key === 'listRunBindings' && typeof value === 'function') {
            return async (...args: unknown[]) => {
              const seats: unknown = await value.apply(target, args);
              if (revoke) {
                revoke = false;
                await target.revokeRunBinding({
                  orgId: ORG,
                  factoryProjectId: PROJECT_ID,
                  bindingId: binding.id,
                  revokedAt: new Date(),
                });
              }
              return seats;
            };
          }
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const racer = replica(racing, runsUrl).engine;

      // Ended without an outcome: told in time, the card would probe.
      await racer.runEnded({ ...seat, id: binding.id, startAgain: { attempt: 1 } }, racer);
      await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(before);
    });

    it("doesn't start a host's run again once a person stopped its card", async () => {
      const { engine, item, seat, dispatcher, woken, kickoff, failed } = await hosted();
      await dispatcher.runOnce(new Date());
      await engine.runStopped({ ...seat, runKey: 'kickoff-hosted' });

      await expect(failed(1)).resolves.toEqual({ retry: false });
      expect(woken).toEqual([]);
      expect(await kickoff()).toMatchObject({ status: 'sent', attempts: 1 });
      await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
        state: 'needs_attention',
        reason: 'Stopped by a person.',
      });
    });

    it('leaves a failure the card has no kickoff for to its caller', async () => {
      const { engine, seat, dispatcher, woken } = await hosted();
      await dispatcher.runOnce(new Date());

      await expect(
        engine.runFailed(seat, {
          code: 'run_failed',
          attempt: 1,
          terminal: false,
          decisionId: 'elsewhere',
          runKey: 'elsewhere',
          startAgain: { bindingId: 'another-binding' },
        }),
      ).resolves.toBeUndefined();
      expect(woken).toEqual([]);
    });

    it("opens a failed run's kickoff from the sweep when it was still leased at the failed attempt", async () => {
      const { runs } = sweptRuns({ inFlight: false });
      const { storage, runsUrl, item, kickoff } = await hosted();
      // A host's dispatcher holds the kickoff, at attempt 1, when the run's failure is told.
      const now = new Date();
      await storage.claimPendingStarts({
        ownerId: 'host-worker',
        now,
        leaseExpiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
        limit: 10,
      });
      expect(await kickoff()).toMatchObject({ status: 'leased', attempts: 1 });
      const lost = new Proxy(storage, {
        get: (target, key) => {
          if (key === 'reopenPendingStart') return async () => null;
          const value: unknown = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const verdict = await replica(lost, runsUrl, undefined, runs).engine.runFailed(
        { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: 'work' },
        {
          code: 'run_failed',
          attempt: 1,
          terminal: false,
          decisionId: 'host-run',
          runKey: 'host-run',
          startAgain: { bindingId: (await kickoff()).bindingId },
        },
      );
      if (!verdict || !('retryAt' in verdict)) throw new Error('the failed run was not run again');

      const sweeper = replica(storage, runsUrl, undefined, runs).engine;
      await sweeper.sweep(verdict.retryAt.getTime() + 2 * 60_000, sweeper);
      expect(await kickoff()).toMatchObject({ status: 'retry', attempts: 1 });
    });

    it("opens a failed run's kickoff from the sweep when opening it was lost", async () => {
      const going = { inFlight: false };
      const { runs } = sweptRuns(going);
      const { storage, runsUrl, item, dispatcher, kickoff } = await hosted();
      await dispatcher.runOnce(new Date());
      // The process told of the failure stops before it opens the kickoff again.
      const lost = new Proxy(storage, {
        get: (target, key) => {
          if (key === 'reopenPendingStart') return async () => null;
          const value: unknown = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const crashed = replica(lost, runsUrl, undefined, runs).engine;
      const verdict = await crashed.runFailed(
        { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: 'work' },
        {
          code: 'run_failed',
          attempt: 1,
          terminal: false,
          decisionId: 'host-run',
          runKey: 'host-run',
          startAgain: { bindingId: (await kickoff()).bindingId },
        },
      );
      if (!verdict || !('retryAt' in verdict)) throw new Error('the failed run was not run again');
      expect(await kickoff()).toMatchObject({ status: 'sent', attempts: 1 });

      const sweeper = replica(storage, runsUrl, undefined, runs).engine;
      // Before the next attempt had time to start, the sweep leaves the card be.
      await sweeper.sweep(verdict.retryAt.getTime(), sweeper);
      expect(await kickoff()).toMatchObject({ status: 'sent', attempts: 1 });

      // Another session's run on the card is no sign the failed run started again.
      going.inFlight = true;
      await sweeper.sweep(verdict.retryAt.getTime() + 2 * 60_000, sweeper);
      going.inFlight = false;
      expect(await kickoff()).toMatchObject({ status: 'retry', attempts: 1 });
      await expect(sweeper.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'running' });

      // Once the attempt started, the run gets a run's time again.
      await dispatcher.runOnce(new Date(Date.now() + 60 * 60_000));
      expect(await kickoff()).toMatchObject({ status: 'sent', attempts: 2 });
      const due = (await sweeper.describe({ workItemId: item.id }))!.deadlineAt!;
      await sweeper.sweep(due + 1, sweeper);
      const repaired = await sweeper.describe({ workItemId: item.id });
      expect(repaired).toMatchObject({ state: 'running' });
      expect(repaired!.deadlineAt).toBeGreaterThan(due + 5 * 60 * 60_000);
    });

    it("keeps a lost reopen due when the sweep can't open the kickoff either", async () => {
      const { runs } = sweptRuns({ inFlight: false });
      const { storage, runsUrl, item, binding, seat, dispatcher, kickoff } = await hosted();
      await dispatcher.runOnce(new Date());
      const lost = new Proxy(storage, {
        get: (target, key) => {
          if (key === 'reopenPendingStart') return async () => null;
          const value: unknown = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const crashed = replica(lost, runsUrl, undefined, runs).engine;
      await crashed.runEnded({ ...seat, id: binding.id, startAgain: { attempt: 1 } }, crashed);
      const probing = await crashed.describe({ workItemId: item.id });
      expect(probing).toMatchObject({ state: 'probing', probes: 1 });

      // The sweep's own reopen is lost too: the card keeps waiting on its probe, no end is counted.
      await crashed.sweep(probing!.deadlineAt! + 1, crashed);
      const waiting = await crashed.describe({ workItemId: item.id });
      expect(waiting).toMatchObject({ state: 'probing', probes: 1 });
      expect(await kickoff()).toMatchObject({ status: 'sent', attempts: 1 });

      const sweeper = replica(storage, runsUrl, undefined, runs).engine;
      await sweeper.sweep(waiting!.deadlineAt! + 1, sweeper);
      expect(await kickoff()).toMatchObject({ status: 'retry', attempts: 1 });
      await expect(sweeper.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'probing', probes: 1 });
    });

    it("opens a probe's kickoff from the sweep when opening it was lost, while another session's run is in flight", async () => {
      const going = { inFlight: false };
      const { runs } = sweptRuns(going);
      const { storage, runsUrl, item, binding, seat, dispatcher, kickoff } = await hosted();
      await dispatcher.runOnce(new Date());
      // The process told of the end stops before it opens the kickoff again for the probe.
      const lost = new Proxy(storage, {
        get: (target, key) => {
          if (key === 'reopenPendingStart') return async () => null;
          const value: unknown = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const crashed = replica(lost, runsUrl, undefined, runs).engine;
      await crashed.runEnded({ ...seat, id: binding.id, startAgain: { attempt: 1 } }, crashed);
      const probing = await crashed.describe({ workItemId: item.id });
      expect(probing).toMatchObject({ state: 'probing', probes: 1 });
      expect(await kickoff()).toMatchObject({ status: 'sent', attempts: 1 });

      // Another session's run on the card neither extends the probe nor hides the lost reopen.
      going.inFlight = true;
      const sweeper = replica(storage, runsUrl, undefined, runs).engine;
      await sweeper.sweep(probing!.deadlineAt! + 1, sweeper);
      expect(await kickoff()).toMatchObject({ status: 'retry', attempts: 1 });
    });
  });

  it('flags a probing card once its probe ended unseen', async () => {
    const { runs } = sweptRuns({ inFlight: false });
    const { engine, item, binding } = await setup({ runs });
    await engine.runFailed(
      { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role },
      { code: 'run_failed', attempt: 1, terminal: false, decisionId: 'decision-1', runKey: 'decision-1-key' },
    );
    await engine.runEnded({ ...binding, runEnd: 'end-1' }, engine);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'probing', probes: 1 });

    await engine.sweep(Date.now() + HOUR, engine);
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'needs_attention',
      phase: 'planning',
      probes: 2,
      attempts: 1,
      reason: "The agent's run ended twice before submit_plan ended the phase.",
    });
  });

  it('looks again later at a card past its deadline that a sweep cannot settle, instead of on every sweep', async () => {
    const { runs } = sweptRuns({ inFlight: false });
    const { storage, engine, item, binding } = await setup({ runs });
    await engine.runFailed(
      { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role },
      { code: 'run_failed', attempt: 1, terminal: false, decisionId: 'decision-1', runKey: 'decision-1-key' },
    );
    const before = (await engine.describe({ workItemId: item.id }))!.deadlineAt!;
    // The card left its phase without its run hearing of it: a run end says nothing there.
    await storage.update({ orgId: ORG, id: item.id, userId: 'user-1', patch: { stages: ['intake'] } });

    await engine.sweep(Date.now() + 7 * HOUR, engine);
    const after = await engine.describe({ workItemId: item.id });
    expect(after).toMatchObject({ state: 'running', phase: 'planning', probes: 0 });
    expect(after!.deadlineAt).toBeGreaterThan(Date.now() + 29 * 60_000);
    expect(after!.deadlineAt).not.toBe(before);
  });

  it('moves a running card past its deadline by the outcome its agent reported, through the engine Factory holds', async () => {
    const { runs } = sweptRuns({ inFlight: false });
    const { storage, engine, item, binding } = await setup({ runs });
    await engine.runFailed(
      { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role },
      { code: 'run_failed', attempt: 1, terminal: false, decisionId: 'decision-1', runKey: 'decision-1-key' },
    );
    // The agent reported the phase's end, but nobody heard its run end.
    await storage.update({
      orgId: ORG,
      id: item.id,
      userId: 'agent:binding',
      patch: {
        metadata: {
          [PHASE_EXIT_METADATA_KEY]: { phase: 'planning', tool: 'submit_plan', at: new Date().toISOString() },
        },
      },
    });
    const seen: string[] = [];
    const held: Pick<FactoryBoardEngine, 'requestMove'> = {
      requestMove: request => {
        seen.push(request.stage);
        return engine.requestMove(request);
      },
    };

    await engine.sweep(Date.now() + 7 * HOUR, held);

    expect(seen).toEqual(['execute']);
    expect((await storage.get({ orgId: ORG, id: item.id }))!.stages).toEqual(['execute']);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
      state: 'running',
      phase: 'execute',
      lastOutcome: 'advance',
    });
  });

  it("moves a card past its deadline by its agent's outcome on a later sweep once edits racing the move stop", async () => {
    const { runs } = sweptRuns({ inFlight: false });
    const { storage, engine, item, binding } = await setup({ runs });
    await engine.runFailed(
      { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role },
      { code: 'run_failed', attempt: 1, terminal: false, decisionId: 'decision-1', runKey: 'decision-1-key' },
    );
    await storage.update({
      orgId: ORG,
      id: item.id,
      userId: 'agent:binding',
      patch: {
        metadata: {
          [PHASE_EXIT_METADATA_KEY]: { phase: 'planning', tool: 'submit_plan', at: new Date().toISOString() },
        },
      },
    });
    // While edits race it, every try of the move finds the card changed.
    let racing = true;
    const asked: string[] = [];
    const contended: Pick<FactoryBoardEngine, 'requestMove'> = {
      requestMove: async request => {
        asked.push(request.stage);
        if (racing)
          return { status: 'rejected', transitionId: 'stale', itemId: item.id, code: 'stale', reason: 'Moved.' };
        return engine.requestMove(request);
      },
    };

    await engine.sweep(Date.now() + 7 * HOUR, contended);

    expect(asked).toEqual(['execute', 'execute', 'execute']);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
      state: 'running',
      phase: 'planning',
    });

    racing = false;
    await engine.sweep(Date.now() + 8 * HOUR, contended);

    expect((await storage.get({ orgId: ORG, id: item.id }))!.stages).toEqual(['execute']);
  });

  it.each([1, 2])(
    "flags a running card past its deadline when a board rule refuses its agent's outcome, and asks the move no more (after %i failed attempts)",
    async failedAttempts => {
      const { runs } = sweptRuns({ inFlight: false });
      const { storage, engine, item, binding } = await setup({ runs });
      for (let attempt = 1; attempt <= failedAttempts; attempt++) {
        await engine.runFailed(
          { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role },
          { code: 'run_failed', attempt, terminal: false, decisionId: 'decision-1', runKey: 'decision-1-key' },
        );
      }
      await storage.update({
        orgId: ORG,
        id: item.id,
        userId: 'agent:binding',
        patch: {
          metadata: {
            [PHASE_EXIT_METADATA_KEY]: { phase: 'planning', tool: 'submit_plan', at: new Date().toISOString() },
          },
        },
      });
      const asked: string[] = [];
      const refusing: Pick<FactoryBoardEngine, 'requestMove'> = {
        requestMove: async request => {
          asked.push(request.stage);
          return {
            status: 'rejected',
            transitionId: 'refused',
            itemId: item.id,
            code: 'forbidden',
            reason: 'Plans wait.',
          };
        },
      };

      await engine.sweep(Date.now() + 7 * HOUR, refusing);

      expect(asked).toEqual(['execute']);
      expect((await storage.get({ orgId: ORG, id: item.id }))!.stages).toEqual(['planning']);
      const flagged = await engine.describe({ workItemId: item.id });
      expect(flagged).toEqual({
        state: 'needs_attention',
        phase: 'planning',
        probes: 0,
        attempts: failedAttempts,
        lastOutcome: 'advance',
        failure: 'forbidden',
        reason: "A board rule refused the run's move: the board refused the move",
      });

      await engine.sweep(Date.now() + 14 * HOUR, refusing);

      expect(asked).toEqual(['execute']);
      await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(flagged);
    },
  );

  it('stops a run still going past its deadline and flags the card as overdue, or looks again when the run is out of reach', async () => {
    const going = { inFlight: true, stops: false };
    const { runs, stopped } = sweptRuns(going);
    const { engine, mastra, item, binding } = await setup({ runs });
    await engine.runFailed(
      { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role },
      { code: 'run_failed', attempt: 1, terminal: false, decisionId: 'decision-1', runKey: 'decision-1-key' },
    );
    const first = (await engine.describe({ workItemId: item.id }))!.deadlineAt!;

    // Another process holds the run: its own watch gives it up, so the card is looked at later.
    await engine.sweep(Date.now() + 7 * HOUR, engine);
    const later = await engine.describe({ workItemId: item.id });
    expect(later).toMatchObject({ state: 'running', probes: 0 });
    expect(later!.deadlineAt).toBeGreaterThan(Date.now() + 29 * 60_000);
    expect(later!.deadlineAt).toBeLessThan(first);

    going.stops = true;
    await engine.sweep(Date.now() + 7 * HOUR, engine);
    // Stopped by Factory itself, for no person.
    expect(stopped).toEqual([undefined, undefined]);
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'needs_attention',
      phase: 'planning',
      probes: 0,
      attempts: 1,
      failure: 'run_overdue',
      reason: 'Agent run is overdue',
    });
    const run = await mastra.getWorkflow('factory-board').getWorkflowRunById(boardRunId(item.id));
    expect(JSON.stringify(run)).not.toContain('user-1');
    expect(JSON.stringify(run)).not.toContain(ORG);
  });

  it('gives a probe as long as a phase run, and leaves a run the dispatcher still has to start or take over to it', async () => {
    const going = { inFlight: true, stops: true };
    const { runs, stopped } = sweptRuns(going);
    const { storage, engine, item, binding } = await setup({ runs });
    await engine.runEnded({ ...binding, runEnd: 'run-1' }, engine);

    // The probe is the phase run once more: still going past half an hour, it is left to run.
    await engine.sweep(Date.now() + HOUR, engine);
    const probing = await engine.describe({ workItemId: item.id });
    expect(probing).toMatchObject({ state: 'probing', probes: 1 });
    expect(probing!.deadlineAt).toBeGreaterThan(Date.now() + 5 * HOUR);
    expect(stopped).toEqual([]);

    // Its run waits for its turn (or for another worker to take over the one whose watch died).
    going.inFlight = false;
    const card = (await storage.get({ orgId: ORG, id: item.id }))!;
    await storage.commitRuleEvaluation({
      orgId: ORG,
      factoryProjectId: PROJECT_ID,
      workItemId: item.id,
      ingress: { identity: 'rule-1' },
      expectedRevision: card.revision,
      actor: { type: 'system', id: 'rules' },
      outcome: { status: 'accepted' },
      decisions: [{ type: 'invokeSkill', role: 'work', skillName: 'factory-plan', idempotencyKey: 'rule-1' }],
      causalChain: [],
      now: new Date(),
    });
    await engine.sweep(Date.now() + 7 * HOUR, engine);
    const waiting = await engine.describe({ workItemId: item.id });
    expect(waiting).toMatchObject({ state: 'probing', probes: 1 });
    expect(waiting!.deadlineAt).toBeLessThan(probing!.deadlineAt!);
  });

  it('gives a live probe one running window, and stops it as overdue past that one too', async () => {
    const { runs, stopped } = sweptRuns({ inFlight: true, stops: true });
    const { engine, item, binding } = await setup({ runs });
    await engine.runEnded({ ...binding, runEnd: 'run-1' }, engine);

    await engine.sweep(Date.now() + HOUR, engine);
    const extended = await engine.describe({ workItemId: item.id });
    expect(extended).toMatchObject({ state: 'probing', probes: 1 });
    expect(stopped).toEqual([]);

    await engine.sweep(extended!.deadlineAt! + HOUR, engine);
    expect(stopped).toHaveLength(1);
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'needs_attention',
      phase: 'planning',
      probes: 1,
      failure: 'run_overdue',
      reason: 'Agent run is overdue',
    });
  });

  it('leaves a live run alone when its card was placed elsewhere since its record was written', async () => {
    const { runs, stopped } = sweptRuns({ inFlight: true, stops: true });
    const { storage, engine, item, binding } = await setup({ runs });
    await engine.runFailed(
      { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role },
      { code: 'run_failed', attempt: 1, terminal: false, decisionId: 'decision-1', runKey: 'decision-1-key' },
    );
    // Placed elsewhere without its run hearing of it.
    await storage.update({ orgId: ORG, id: item.id, userId: 'user-1', patch: { stages: ['intake'] } });

    await engine.sweep(Date.now() + 7 * HOUR, engine);

    expect(stopped).toEqual([]);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'running', probes: 0 });
  });

  it("keeps a probing card past its deadline due while its outcome's move races edits", async () => {
    const { runs } = sweptRuns({ inFlight: false });
    const { storage, engine, item, binding } = await setup({ runs });
    await engine.runFailed(
      { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role },
      { code: 'run_failed', attempt: 1, terminal: false, decisionId: 'decision-1', runKey: 'decision-1-key' },
    );
    await engine.runEnded({ ...binding, runEnd: 'end-1' }, engine);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'probing' });
    await storage.update({
      orgId: ORG,
      id: item.id,
      userId: 'agent:binding',
      patch: {
        metadata: {
          [PHASE_EXIT_METADATA_KEY]: { phase: 'planning', tool: 'submit_plan', at: new Date().toISOString() },
        },
      },
    });
    let racing = true;
    const contended: Pick<FactoryBoardEngine, 'requestMove'> = {
      requestMove: async request => {
        if (racing)
          return { status: 'rejected', transitionId: 'stale', itemId: item.id, code: 'stale', reason: 'Moved.' };
        return engine.requestMove(request);
      },
    };

    await engine.sweep(Date.now() + HOUR, contended);
    expect((await engine.describe({ workItemId: item.id }))!.deadlineAt!).toBeLessThan(Date.now() + HOUR);

    // The next sweep, a minute on, tries the move again.
    racing = false;
    await engine.sweep(Date.now() + HOUR + 60_000, contended);
    expect((await storage.get({ orgId: ORG, id: item.id }))!.stages).toEqual(['execute']);
  });

  it("leaves a run going past its deadline to the dispatcher while it still holds the run's decision", async () => {
    const { runs, stopped } = sweptRuns({ inFlight: true, stops: true });
    const { storage, engine, item, binding } = await setup({ runs });
    await engine.runFailed(
      { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role },
      { code: 'run_failed', attempt: 1, terminal: false, decisionId: 'decision-1', runKey: 'decision-1-key' },
    );
    const first = (await engine.describe({ workItemId: item.id }))!.deadlineAt!;
    // The retry started late, and the dispatcher's own watch of it has time to run.
    const card = (await storage.get({ orgId: ORG, id: item.id }))!;
    await storage.commitRuleEvaluation({
      orgId: ORG,
      factoryProjectId: PROJECT_ID,
      workItemId: item.id,
      ingress: { identity: 'rule-1' },
      expectedRevision: card.revision,
      actor: { type: 'system', id: 'rules' },
      outcome: { status: 'accepted' },
      decisions: [{ type: 'invokeSkill', role: 'work', skillName: 'factory-plan', idempotencyKey: 'rule-1' }],
      causalChain: [],
      now: new Date(),
    });

    await engine.sweep(Date.now() + 7 * HOUR, engine);
    expect(stopped).toEqual([]);
    const later = await engine.describe({ workItemId: item.id });
    expect(later).toMatchObject({ state: 'running', probes: 0, attempts: 1 });
    expect(later!.deadlineAt).toBeLessThan(first);
  });

  it('acts on nothing for a deadline the card has since moved past', async () => {
    const { runs } = sweptRuns({ inFlight: false });
    const { engine, item, binding } = await setup({ runs });
    const card = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role };
    await engine.runEnded({ ...binding, runEnd: 'run-1' }, engine);
    // What a sweep read while the card was probing, before the next attempt ran.
    const read = await engine.workflow.listWorkflowRuns({ status: 'suspended' });
    await engine.runFailed(card, {
      code: 'run_failed',
      attempt: 1,
      terminal: false,
      decisionId: 'decision-1',
      runKey: 'decision-1-key',
    });
    const running = await engine.describe({ workItemId: item.id });
    expect(running).toMatchObject({ state: 'running', probes: 1 });

    const list = vi.spyOn(engine.workflow, 'listWorkflowRuns').mockResolvedValueOnce(read);
    await engine.sweep(Date.now() + 7 * HOUR, engine);

    expect(list).toHaveBeenCalled();
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(running);
  });

  it('counts one expiry once when every process sweeps it', async () => {
    const { runs } = sweptRuns({ inFlight: false });
    const { storage, engine, runsUrl, item, binding } = await setup({ runs });
    const other = replica(storage, runsUrl, undefined, runs).engine;
    await engine.runFailed(
      { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role },
      { code: 'run_failed', attempt: 1, terminal: false, decisionId: 'decision-1', runKey: 'decision-1-key' },
    );

    const now = Date.now() + 7 * HOUR;
    await Promise.all([engine.sweep(now, engine), other.sweep(now, other), engine.sweep(now, engine)]);

    // Counted twice, the run would read as having ended twice.
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
      state: 'needs_attention',
      probes: 1,
    });
  });

  it('counts a failed attempt once, however many times it is told', async () => {
    const { engine, item, binding } = await setup();
    const card = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role };
    await engine.runFailed(card, {
      code: 'run_failed',
      attempt: 1,
      terminal: false,
      decisionId: 'decision-1',
      runKey: 'decision-1-key',
    });
    await engine.runEnded({ ...binding, runEnd: 'run-2' }, engine);
    const probing = await engine.describe({ workItemId: item.id });

    await engine.runFailed(card, {
      code: 'run_failed',
      attempt: 1,
      terminal: false,
      decisionId: 'decision-1',
      runKey: 'decision-1-key',
    });

    expect(probing).toMatchObject({ state: 'probing', deadlineAt: expect.any(Number), attempts: 1 });
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(probing);
  });

  describe('deciding whether a failed phase run runs again', () => {
    /** A card a person started, whose run names the run decision its move queued. */
    async function started() {
      const context = await setup();
      const { storage, engine, item, binding } = context;
      await engine.requestMove({ ...(await personMove(storage, item.id, 'planning', 'start-1')()), reenter: true });
      const [decision] = await storage.listDeferredDecisions(ORG, PROJECT_ID, { workItemId: item.id });
      const card = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role };
      const failure = (attempt: number, code: FactoryRunFailure['code'] = 'run_failed', terminal = false) => ({
        code,
        attempt,
        terminal,
        decisionId: decision!.id,
        runKey: String(decision!.decision.idempotencyKey),
      });
      return { ...context, card, failure };
    }

    it('runs a failed phase again after a doubling backoff, and flags the card after the fifth attempt', async () => {
      const { engine, item, card, failure } = await started();

      for (const [attempt, backoffMs] of [
        [1, 1_000],
        [2, 2_000],
        [3, 4_000],
        [4, 8_000],
      ] as const) {
        const before = Date.now();
        const verdict = await engine.runFailed(card, failure(attempt));
        const after = Date.now();
        expect(verdict).toEqual({ retryAt: expect.any(Date) });
        const { retryAt } = verdict as { retryAt: Date };
        expect(retryAt.getTime()).toBeGreaterThanOrEqual(before + backoffMs);
        expect(retryAt.getTime()).toBeLessThanOrEqual(after + backoffMs);
        // The card is running: its next attempt is due. When is the dispatcher's to keep, not the card's.
        await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
          state: 'running',
          phase: 'planning',
          probes: 0,
          attempts: attempt,
          deadlineAt: expect.any(Number),
        });
      }

      await expect(engine.runFailed(card, failure(5))).resolves.toEqual({ retry: false });
      await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
        state: 'needs_attention',
        attempts: 5,
        failure: 'run_failed',
        reason: 'Agent run ended in error',
      });
    });

    it("runs no failure again that no attempt can fix, or that its caller can't run again", async () => {
      const unfixable = await started();
      await expect(
        unfixable.engine.runFailed(unfixable.card, unfixable.failure(1, 'run_configuration_invalid')),
      ).resolves.toEqual({ retry: false });
      await expect(unfixable.engine.describe({ workItemId: unfixable.item.id })).resolves.toMatchObject({
        state: 'needs_attention',
        attempts: 1,
        failure: 'run_configuration_invalid',
      });

      // Refused by a board rule: the refusal's code is no dispatch failure, and the caller says it's the last.
      const refused = await started();
      await expect(refused.engine.runFailed(refused.card, refused.failure(1, 'forbidden', true))).resolves.toEqual({
        retry: false,
      });
      await expect(refused.engine.describe({ workItemId: refused.item.id })).resolves.toMatchObject({
        state: 'needs_attention',
        failure: 'forbidden',
      });

      // A run the caller can't start again (its decision was overtaken, say) isn't run again either.
      const ended = await started();
      await expect(ended.engine.runFailed(ended.card, ended.failure(1, 'run_failed', true))).resolves.toEqual({
        retry: false,
      });
    });

    it('answers a failure told again as it did the first time, counting it once', async () => {
      const { engine, item, binding, card, failure } = await started();
      const first = await engine.runFailed(card, failure(2));
      const recorded = await engine.describe({ workItemId: item.id });

      await expect(engine.runFailed(card, failure(2))).resolves.toEqual(first);
      await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(recorded);

      // Told once more after the retry ran and ended without an outcome, it isn't run again a second time.
      await engine.runEnded({ ...binding, runEnd: 'run-retried' }, engine);
      expect(await engine.describe({ workItemId: item.id })).toMatchObject({ state: 'probing' });
      await expect(engine.runFailed(card, failure(2))).resolves.toEqual({ retry: false });
    });

    it('ignores a failed attempt whose queue row another worker claimed again while the report waited', async () => {
      const { storage, engine, item, card, failure } = await started();
      const now = Date.now();
      const claim = (ownerId: string, at: number) =>
        storage.claimDeferredDecisions({
          ownerId,
          now: new Date(at),
          leaseExpiresAt: new Date(at + 30_000),
          limit: 10,
        });
      await claim('worker-a', now);
      // Worker A's lease ran out while its report of attempt 1 was on the way; worker B holds attempt 2.
      await claim('worker-b', now + 60_000);
      const recorded = await engine.describe({ workItemId: item.id });

      await expect(engine.runFailed(card, failure(1))).resolves.toBeUndefined();
      await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(recorded);
      // Worker B's own failure is the run's.
      await expect(engine.runFailed(card, failure(2))).resolves.toEqual({ retryAt: expect.any(Date) });
    });

    it("leaves a failure of a run that isn't the card's to its caller, and runs a stopped card's run no more", async () => {
      const { engine, item, card, failure } = await started();
      await engine.runFailed(card, failure(3));
      const recorded = await engine.describe({ workItemId: item.id });

      // Another run's failure, and an earlier attempt told after a later one: the card's run has no say.
      await expect(engine.runFailed(card, { ...failure(4), runKey: 'another-run' })).resolves.toBeUndefined();
      await expect(engine.runFailed(card, failure(2))).resolves.toBeUndefined();
      await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(recorded);

      // A card a person stopped isn't set going by its run's failure.
      await engine.runStopped({ ...card, runKey: failure(4).runKey });
      const stopped = await engine.describe({ workItemId: item.id });
      await expect(engine.runFailed(card, failure(4))).resolves.toEqual({ retry: false });
      await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(stopped);
    });
  });

  describe("a dispatcher retrying a failed phase run on the card's verdict", () => {
    /** A dispatcher with no session to run in: every attempt it claims fails before a kickoff. */
    function sessionless(storage: WorkItemsStorage, engine: FactoryBoardEngine) {
      return new FactoryDecisionDispatcher({
        controller: { getSession: async () => undefined } as never,
        transitionService: new FactoryTransitionService({ storage, configVersion: 'rules-v1' }),
        boardEngine: engine,
        storage,
      });
    }
    // The dispatcher's clock runs a day ahead: a retry it timed itself would wait a day out,
    // while one the card timed waits seconds from now.
    const DAY_MS = 24 * 60 * 60 * 1000;
    const ahead = (attempt: number) => new Date(Date.now() + DAY_MS * attempt);

    it("retries a failed run decision when the card says, and stops when the card's attempts run out", async () => {
      const { storage, engine, item } = await setup();
      await engine.requestMove({ ...(await personMove(storage, item.id, 'planning', 'start-1')()), reenter: true });
      const dispatcher = sessionless(storage, engine);

      for (const attempt of [1, 2, 3, 4]) {
        await dispatcher.runOnce(ahead(attempt));
        const [row] = await storage.listDeferredDecisions(ORG, PROJECT_ID, { workItemId: item.id });
        expect(row).toMatchObject({ status: 'retry', attempts: attempt });
        expect(row!.availableAt.getTime()).toBeLessThan(Date.now() + 60_000);
        await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
          state: 'running',
          attempts: attempt,
        });
      }
      await dispatcher.runOnce(ahead(5));

      const [row] = await storage.listDeferredDecisions(ORG, PROJECT_ID, { workItemId: item.id });
      expect(row).toMatchObject({ status: 'failed', attempts: 5, failureCode: 'session_unavailable' });
      await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
        state: 'needs_attention',
        attempts: 5,
        failure: 'session_unavailable',
      });
    });

    it("gives a run a person retried after the card's attempts ran out the attempts a first run gets", async () => {
      const { storage, engine, item } = await setup();
      await engine.requestMove({ ...(await personMove(storage, item.id, 'planning', 'start-1')()), reenter: true });
      const dispatcher = sessionless(storage, engine);
      for (const attempt of [1, 2, 3, 4, 5]) await dispatcher.runOnce(ahead(attempt));
      const [failed] = await storage.listDeferredDecisions(ORG, PROJECT_ID, { workItemId: item.id });
      expect(failed).toMatchObject({ status: 'failed', attempts: 5 });

      const retried = await retryFactoryDecision({
        workItems: storage,
        boards: createBoardRegistry(),
        boardEngine: engine,
        orgId: ORG,
        factoryProjectId: PROJECT_ID,
        decisionId: failed!.id,
      });
      expect(retried).toMatchObject({ ok: true });
      await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'running', probes: 0 });

      // Its first attempt fails too: the card runs it again, as it would a first run.
      await dispatcher.runOnce(ahead(6));
      const [row] = await storage.listDeferredDecisions(ORG, PROJECT_ID, { workItemId: item.id });
      expect(row).toMatchObject({ status: 'retry', attempts: 1 });
      expect(row!.availableAt.getTime()).toBeLessThan(Date.now() + 60_000);
      await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'running', attempts: 1 });
    });

    it('lets no dispatcher fail a retried run before the card counts it as a first run', async () => {
      const { storage, engine, item } = await setup();
      await engine.requestMove({ ...(await personMove(storage, item.id, 'planning', 'start-1')()), reenter: true });
      const dispatcher = sessionless(storage, engine);
      for (const attempt of [1, 2, 3, 4, 5]) await dispatcher.runOnce(ahead(attempt));
      const [failed] = await storage.listDeferredDecisions(ORG, PROJECT_ID, { workItemId: item.id });

      // Another dispatcher polls while the card is still hearing of the retry.
      const racing: FactoryBoardEngine = {
        ...engine,
        runRetried: async retry => {
          await dispatcher.runOnce(ahead(6));
          await engine.runRetried(retry);
        },
      };
      await retryFactoryDecision({
        workItems: storage,
        boards: createBoardRegistry(),
        boardEngine: racing,
        orgId: ORG,
        factoryProjectId: PROJECT_ID,
        decisionId: failed!.id,
      });
      await dispatcher.runOnce(ahead(7));

      const [row] = await storage.listDeferredDecisions(ORG, PROJECT_ID, { workItemId: item.id });
      expect(row).toMatchObject({ status: 'retry', attempts: 1 });
      await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'running', attempts: 1 });
    });

    it('runs a failed run decision no more once a person stopped its card', async () => {
      const { storage, engine, item, binding } = await setup();
      await engine.requestMove({ ...(await personMove(storage, item.id, 'planning', 'start-1')()), reenter: true });
      const dispatcher = sessionless(storage, engine);
      await dispatcher.runOnce(ahead(1));
      const [queued] = await storage.listDeferredDecisions(ORG, PROJECT_ID, { workItemId: item.id });
      expect(queued).toMatchObject({ status: 'retry', attempts: 1 });

      await engine.runStopped({
        orgId: ORG,
        factoryProjectId: PROJECT_ID,
        workItemId: item.id,
        role: binding.role,
        runKey: String(queued!.decision.idempotencyKey),
      });
      await dispatcher.runOnce(ahead(2));

      const [row] = await storage.listDeferredDecisions(ORG, PROJECT_ID, { workItemId: item.id });
      expect(row).toMatchObject({ status: 'failed', attempts: 2 });
      await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
        state: 'needs_attention',
        reason: 'Stopped by a person.',
      });
    });

    it("doesn't charge the card with an attempt whose lease another worker took over", async () => {
      const { storage, engine, item } = await setup();
      await engine.requestMove({ ...(await personMove(storage, item.id, 'planning', 'start-1')()), reenter: true });
      const dispatcher = new FactoryDecisionDispatcher({
        controller: {
          // This worker stalls past its lease while finding the session: another worker claims the row.
          getSession: async () => {
            const later = new Date(ahead(1).getTime() + 60_000);
            await storage.claimDeferredDecisions({
              ownerId: 'worker-b',
              now: later,
              leaseExpiresAt: new Date(later.getTime() + 30_000),
              limit: 10,
            });
            return undefined;
          },
        } as never,
        transitionService: new FactoryTransitionService({ storage, configVersion: 'rules-v1' }),
        boardEngine: engine,
        storage,
      });

      await dispatcher.runOnce(ahead(1));

      const [row] = await storage.listDeferredDecisions(ORG, PROJECT_ID, { workItemId: item.id });
      expect(row).toMatchObject({ status: 'leased', attempts: 2, leaseOwner: 'worker-b' });
      const record = await engine.describe({ workItemId: item.id });
      expect(record).toMatchObject({ state: 'running' });
      expect(record).not.toHaveProperty('attempts', 1);
    });

    it('retries a run whose attempt lost a race on the card, as a refusal a retry may get past', async () => {
      const { storage, engine, item } = await setup();
      await engine.requestMove({ ...(await personMove(storage, item.id, 'planning', 'start-1')()), reenter: true });
      const dispatcher = new FactoryDecisionDispatcher({
        controller: {
          getSession: async () => {
            throw new FactoryRuleRejectedError('stale', 'The card changed.', false);
          },
        } as never,
        transitionService: new FactoryTransitionService({ storage, configVersion: 'rules-v1' }),
        boardEngine: engine,
        storage,
      });

      await dispatcher.runOnce(ahead(1));

      const [row] = await storage.listDeferredDecisions(ORG, PROJECT_ID, { workItemId: item.id });
      expect(row).toMatchObject({ status: 'retry', attempts: 1 });
      expect(row!.availableAt.getTime()).toBeLessThan(Date.now() + 60_000);
      await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'running', attempts: 1 });
    });

    it("retries a failed phase kickoff when the card says, naming the kickoff's run", async () => {
      const { storage, engine } = await setup();
      const { item, binding } = await storage.prepareRunStart({
        orgId: ORG,
        userId: 'user-1',
        factoryProjectId: PROJECT_ID,
        workItem: {
          input: {
            externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:kicked' },
            title: 'Kicked item',
            stages: ['planning'],
            sessions: {},
            metadata: { authorTrusted: true },
          },
        },
        role: 'work',
        session: { sessionId: 'session-kicked', branch: 'factory/kicked', threadId: 'thread-kicked' },
        resourceId: 'resource-kicked',
        kickoffKey: 'kickoff-kicked',
        kickoffMessage: 'Plan this.',
      });
      await engine.adopt({ orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id });
      const dispatcher = sessionless(storage, engine);
      const kickoff = async () =>
        (await storage.listPendingStarts(ORG, PROJECT_ID)).find(start => start.bindingId === binding.id);

      await dispatcher.runOnce(ahead(1));

      const retrying = await kickoff();
      expect(retrying).toMatchObject({ status: 'retry', attempts: 1 });
      expect(retrying!.availableAt.getTime()).toBeLessThan(Date.now() + 60_000);
      await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'running', attempts: 1 });
    });

    it('counts a failed kickoff attempt of a run a move started, under the run the move named', async () => {
      const { storage, engine, item } = await setup();
      await engine.requestMove({ ...(await personMove(storage, item.id, 'planning', 'start-1')()), reenter: true });
      // As a host's preparePhaseKickoff does: the move's run decision becomes a kickoff keyed by it.
      const [decision] = await storage.claimDeferredDecisions({
        ownerId: 'host',
        now: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30_000),
        limit: 10,
      });
      const { binding } = await storage.prepareRunStart({
        orgId: ORG,
        userId: 'user-1',
        factoryProjectId: PROJECT_ID,
        workItem: { id: item.id, input: { title: item.title, stages: ['planning'], sessions: {} } },
        role: 'work',
        session: { sessionId: 'session-moved', branch: 'factory/moved', threadId: 'thread-moved' },
        resourceId: 'resource-moved',
        kickoffKey: decision!.idempotencyKey,
        kickoffMessage: 'Plan this.',
      });
      await storage.completeDeferredDecision(
        { id: decision!.id, orgId: ORG, factoryProjectId: PROJECT_ID, ownerId: 'host' },
        new Date(),
      );
      const dispatcher = sessionless(storage, engine);

      await dispatcher.runOnce(ahead(1));

      const start = (await storage.listPendingStarts(ORG, PROJECT_ID)).find(row => row.bindingId === binding.id);
      expect(start).toMatchObject({ status: 'retry', attempts: 1 });
      // The card's verdict timed it, not the dispatcher's own clock a day ahead.
      expect(start!.availableAt.getTime()).toBeLessThan(Date.now() + 60_000);
      await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'running', attempts: 1 });
    });

    it('ignores a failed kickoff attempt another worker claimed again while the report waited', async () => {
      const { storage, engine, item } = await setup();
      await engine.requestMove({ ...(await personMove(storage, item.id, 'planning', 'start-1')()), reenter: true });
      const [decision] = await storage.claimDeferredDecisions({
        ownerId: 'host',
        now: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30_000),
        limit: 10,
      });
      const runKey = String(decision!.idempotencyKey);
      await storage.prepareRunStart({
        orgId: ORG,
        userId: 'user-1',
        factoryProjectId: PROJECT_ID,
        workItem: { id: item.id, input: { title: item.title, stages: ['planning'], sessions: {} } },
        role: 'work',
        session: { sessionId: 'session-moved', branch: 'factory/moved', threadId: 'thread-moved' },
        resourceId: 'resource-moved',
        kickoffKey: runKey,
        kickoffMessage: 'Plan this.',
      });
      await storage.completeDeferredDecision(
        { id: decision!.id, orgId: ORG, factoryProjectId: PROJECT_ID, ownerId: 'host' },
        new Date(),
      );
      const now = Date.now();
      const claim = (ownerId: string, at: number) =>
        storage.claimPendingStarts({ ownerId, now: new Date(at), leaseExpiresAt: new Date(at + 30_000), limit: 10 });
      await claim('worker-a', now);
      // Worker A's lease ran out while its report of attempt 1 was on the way; worker B holds attempt 2
      // and has already handed its message off.
      const taken = (await claim('worker-b', now + 60_000)).find(start => start.kickoffKey === runKey);
      await expect(
        storage.completePendingStart(
          { id: taken!.id, orgId: ORG, factoryProjectId: PROJECT_ID, ownerId: 'worker-b' },
          new Date(now + 60_000),
        ),
      ).resolves.toMatchObject({ status: 'sent', attempts: 2 });
      const card = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: 'work' };
      const failure = (attempt: number) => ({
        code: 'run_failed' as const,
        attempt,
        terminal: false,
        decisionId: runKey,
        runKey,
      });
      const recorded = await engine.describe({ workItemId: item.id });

      await expect(engine.runFailed(card, failure(1))).resolves.toBeUndefined();
      await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(recorded);
      await expect(engine.runFailed(card, failure(2))).resolves.toEqual({ retryAt: expect.any(Date) });
    });

    it("doesn't charge the card with a kickoff attempt another worker took over", async () => {
      const { storage, engine } = await setup();
      const { item, binding } = await storage.prepareRunStart({
        orgId: ORG,
        userId: 'user-1',
        factoryProjectId: PROJECT_ID,
        workItem: {
          input: {
            externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:taken' },
            title: 'Taken item',
            stages: ['planning'],
            sessions: {},
            metadata: { authorTrusted: true },
          },
        },
        role: 'work',
        session: { sessionId: 'session-taken', branch: 'factory/taken', threadId: 'thread-taken' },
        resourceId: 'resource-taken',
        kickoffKey: 'kickoff-taken',
        kickoffMessage: 'Plan this.',
      });
      await engine.adopt({ orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id });
      const dispatcher = new FactoryDecisionDispatcher({
        controller: {
          // This worker stalls past its lease while finding the session: another worker claims the kickoff.
          getSession: async () => {
            const later = new Date(ahead(1).getTime() + 60_000);
            await storage.claimPendingStarts({
              ownerId: 'worker-b',
              now: later,
              leaseExpiresAt: new Date(later.getTime() + 30_000),
              limit: 10,
            });
            return undefined;
          },
        } as never,
        transitionService: new FactoryTransitionService({ storage, configVersion: 'rules-v1' }),
        boardEngine: engine,
        storage,
      });

      await dispatcher.runOnce(ahead(1));

      const start = (await storage.listPendingStarts(ORG, PROJECT_ID)).find(row => row.bindingId === binding.id);
      expect(start).toMatchObject({ status: 'leased', attempts: 2, leaseOwner: 'worker-b' });
      const record = await engine.describe({ workItemId: item.id });
      expect(record).toMatchObject({ state: 'running' });
      expect(record).not.toHaveProperty('attempts', 1);
    });
  });

  it('keeps the last attempt where it stands when an earlier attempt of the run is told after it', async () => {
    const { storage, engine, item, binding } = await setup();
    const card = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role };
    // Started by a person, the card's run names the run its move queued.
    await engine.requestMove({ ...(await personMove(storage, item.id, 'planning', 'start-1')()), reenter: true });
    const [started] = await storage.listDeferredDecisions(ORG, PROJECT_ID, { workItemId: item.id });
    const failure = {
      code: 'run_failed' as const,
      decisionId: started!.id,
      runKey: String(started!.decision.idempotencyKey),
    };
    await engine.runFailed(card, { ...failure, attempt: 2, terminal: true });
    const flagged = await engine.describe({ workItemId: item.id });
    expect(flagged).toMatchObject({ state: 'needs_attention', attempts: 2 });

    await engine.runFailed(card, { ...failure, attempt: 1, terminal: false });
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(flagged);
  });

  it("keeps a person's Stop when a retryable failure of the run it stopped is told after it", async () => {
    const { storage, engine, item, binding } = await setup();
    const card = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role };
    await engine.requestMove({ ...(await personMove(storage, item.id, 'planning', 'start-1')()), reenter: true });
    const [started] = await storage.listDeferredDecisions(ORG, PROJECT_ID, { workItemId: item.id });
    const runKey = String(started!.decision.idempotencyKey);
    await engine.runStopped({ ...card, runKey });
    const stopped = await engine.describe({ workItemId: item.id });
    expect(stopped).toMatchObject({ state: 'needs_attention', reason: 'Stopped by a person.' });

    // Attempt 1's report waited in the card's queue while its retry ran and was stopped.
    await engine.runFailed(card, { code: 'run_failed', attempt: 1, terminal: false, decisionId: started!.id, runKey });
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(stopped);
  });

  it('leaves a card whose move queued no run alone when a failure of the run before it is told late', async () => {
    const { storage, runsUrl, item, binding } = await setup();
    const boards = createBoardRegistry();
    const service = new FactoryTransitionService({ storage, configVersion: 'rules-v1', boards });
    let queuesRuns = true;
    const engine = new WorkflowBoardEngine({
      transitionService: {
        // A move that queued no run, as when the phase's run can't be queued yet.
        transition: async request => {
          const result = await service.transition(request);
          return result.status === 'accepted' && !queuesRuns
            ? { ...result, decisions: result.decisions.filter(decision => decision.type !== 'invokeSkill') }
            : result;
        },
      },
      workItems: storage,
      boards,
    });
    const mastra = new Mastra({
      storage: new LibSQLStore({ id: `board-runs-${randomUUID()}`, url: runsUrl }),
      workflows: engine.workflows,
      logger: false,
    });
    onTestFinished(() => mastra.shutdown().catch(() => undefined));
    const card = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role };
    await engine.requestMove({ ...(await personMove(storage, item.id, 'planning', 'start-1')()), reenter: true });
    const [started] = await storage.listDeferredDecisions(ORG, PROJECT_ID, { workItemId: item.id });
    const before = { decisionId: started!.id, runKey: String(started!.decision.idempotencyKey) };

    // Planning's run failed for good, and before its report reaches the card's run, a person moves
    // the card on to Execute, the same role's.
    const now = new Date();
    for (const claimed of await storage.claimDeferredDecisions({
      ownerId: 'worker',
      now,
      leaseExpiresAt: new Date(now.getTime() + 30_000),
      limit: 10,
    })) {
      await storage.completeDeferredDecision({ ...claimed, ownerId: 'worker' }, now);
    }
    queuesRuns = false;
    await engine.requestMove(await personMove(storage, item.id, 'execute', 'drag-1')());
    const moved = await engine.describe({ workItemId: item.id });
    expect(moved).toMatchObject({ state: 'awaiting_start', phase: 'execute' });

    await engine.runFailed(card, { code: 'run_failed', attempt: 3, terminal: true, ...before });
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual(moved);
  });

  it("starts the attempt count over in the card's next phase, and counts nothing for a session that doesn't work it", async () => {
    const { storage, engine, item, binding } = await setup();
    const card = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role };
    await engine.runFailed(card, {
      code: 'run_failed',
      attempt: 2,
      terminal: false,
      decisionId: 'decision-1',
      runKey: 'decision-1-key',
    });

    await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-1')());
    const byRule = await personMove(storage, item.id, 'planning', 'rule-1')();
    await engine.requestMove({
      ...byRule,
      actor: { type: 'system', id: 'rule' },
      ingress: { type: 'rule', identity: 'rule-1' },
    });
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'awaiting_start',
      phase: 'planning',
      probes: 0,
    });

    // A failure of the run before, told after a move that queued no run: there is no run to fail.
    await engine.runFailed(card, {
      code: 'run_failed',
      attempt: 3,
      terminal: true,
      decisionId: 'decision-1',
      runKey: 'decision-1-key',
    });
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'awaiting_start',
      phase: 'planning',
      probes: 0,
    });

    const other = { ...card, role: 'review' };
    await engine.runFailed(other, {
      code: 'run_failed',
      attempt: 1,
      terminal: true,
      decisionId: 'decision-2',
      runKey: 'decision-2-key',
    });
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'awaiting_start',
      phase: 'planning',
      probes: 0,
    });
  });

  it('leaves a stopped card in its phase needing attention, and a card no run works as it was', async () => {
    const { storage, engine, mastra, item, binding } = await setup();
    const seat = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role };
    const stop = { ...seat, runKey: 'decision-1-key' };
    // Nothing recorded working the phase yet: a Stop of the session flags nothing.
    await engine.runStopped(stop);
    await expect(engine.describe({ workItemId: item.id })).resolves.toBeUndefined();

    await engine.runFailed(seat, {
      code: 'run_failed',
      attempt: 1,
      terminal: false,
      decisionId: 'decision-1',
      runKey: 'decision-1-key',
    });
    // A session working another role's phase doesn't stop this one.
    await engine.runStopped({ ...stop, role: 'review' });
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
      state: 'running',
      deadlineAt: expect.any(Number),
    });

    await engine.runStopped(stop);
    await engine.runStopped(stop);
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'needs_attention',
      phase: 'planning',
      probes: 0,
      attempts: 1,
      reason: 'Stopped by a person.',
    });
    expect((await storage.get({ orgId: ORG, id: item.id }))!.stages).toEqual(['planning']);
    const stored = JSON.stringify(await mastra.getWorkflow('factory-board').getWorkflowRunById(boardRunId(item.id)));
    expect(stored).not.toContain('user-1');
    expect(stored).not.toContain(ORG);

    // Start enters the phase again, with a go-ahead: its run is queued, and the card is running.
    await engine.requestMove({ ...(await personMove(storage, item.id, 'planning', 'start-1')()), reenter: true });
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'running',
      deadlineAt: expect.any(Number),
      phase: 'planning',
      probes: 0,
    });
  });

  it('leaves the run a person started again alone when the Stop of the one before it is told late', async () => {
    const { storage, engine, item, binding } = await setup();
    const seat = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role };
    // A person stopped the card's run, then started the card again before the Stop's notice came:
    // the notice names the run before, whatever either process's clock reads.
    await engine.requestMove({ ...(await personMove(storage, item.id, 'planning', 'start-1')()), reenter: true });
    const [started] = await storage.listDeferredDecisions(ORG, PROJECT_ID, { workItemId: item.id });
    const runKey = String(started!.decision.idempotencyKey);
    await engine.runStopped({ ...seat, runKey: 'ingress-before:planning:plan' });
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'running',
      phase: 'planning',
      probes: 0,
      deadlineAt: expect.any(Number),
    });

    // Nor is a failure of the run before, told late.
    await engine.runFailed(seat, {
      code: 'run_failed',
      attempt: 5,
      terminal: true,
      decisionId: 'decision-before',
      runKey: 'ingress-before:planning:plan',
    });
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'running',
      deadlineAt: expect.any(Number),
      phase: 'planning',
      probes: 0,
    });
    // The new run ends without an outcome and is probed: it is still the run the card names.
    await engine.runEnded({ ...binding, runEnd: 'run-1' }, engine);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'probing', probes: 1 });
    await engine.runStopped({ ...seat, runKey: 'ingress-before:planning:plan' });
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'probing' });

    // A Stop of the run going now still flags the card.
    await engine.runStopped({ ...seat, runKey });
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
      state: 'needs_attention',
      reason: 'Stopped by a person.',
    });
  });

  it("records on the card's audit trail when it comes to need attention, once for each time it does", async () => {
    const { storage, engine, mastra, item, binding, audited } = await setup();
    const seat = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role };
    await engine.runFailed(seat, {
      code: 'run_failed',
      attempt: 1,
      terminal: false,
      decisionId: 'decision-1',
      runKey: 'decision-1-key',
    });
    expect(audited).toEqual([]);

    await engine.runFailed(seat, {
      code: 'run_failed',
      attempt: 2,
      terminal: true,
      decisionId: 'decision-1',
      runKey: 'decision-1-key',
    });
    expect(audited).toEqual([
      {
        orgId: ORG,
        factoryProjectId: PROJECT_ID,
        actorId: 'factory',
        actorType: 'system',
        action: 'factory.work_item.needs_attention',
        idempotencyKey: expect.stringMatching(new RegExp(`^factory-needs-attention:${item.id}:`)),
        targets: [{ type: 'work_item', id: item.id, name: 'Factory item' }],
        metadata: {
          phase: 'planning',
          reason: 'Agent run ended in error',
          failure: 'run_failed',
          probes: 0,
          attempts: 2,
        },
      },
    ]);

    // Told again, or told of another failure or a Stop while it already needs attention: nothing more.
    await engine.runFailed(seat, {
      code: 'run_failed',
      attempt: 2,
      terminal: true,
      decisionId: 'decision-1',
      runKey: 'decision-1-key',
    });
    await engine.runFailed(seat, {
      code: 'run_overdue',
      attempt: 1,
      terminal: true,
      decisionId: 'decision-2',
      runKey: 'decision-2-key',
    });
    await engine.runStopped({ ...seat, runKey: 'decision-2-key' }, { userId: 'user-1' });
    expect(audited).toHaveLength(1);

    // Started again and stopped by a person: a second entry, under that person.
    await engine.requestMove({ ...(await personMove(storage, item.id, 'planning', 'start-1')()), reenter: true });
    const [started] = await storage.listDeferredDecisions(ORG, PROJECT_ID, { workItemId: item.id });
    await engine.runStopped(
      { ...seat, runKey: String(started!.decision.idempotencyKey) },
      {
        userId: 'user-1',
        actorProfile: { name: 'Ada Lovelace' },
        context: { userAgent: 'test-browser' },
      },
    );
    expect(audited).toHaveLength(2);
    expect(audited[1]).toMatchObject({
      actorId: 'user-1',
      actorType: 'human',
      actorProfile: { name: 'Ada Lovelace' },
      context: { userAgent: 'test-browser' },
      metadata: { phase: 'planning', reason: 'Stopped by a person.', probes: 0 },
    });
    expect(audited[1]!.idempotencyKey).not.toBe(audited[0]!.idempotencyKey);
    // Who stopped it is the trail's to keep, not the run's.
    const stored = JSON.stringify(await mastra.getWorkflow('factory-board').getWorkflowRunById(boardRunId(item.id)));
    expect(stored).not.toContain('user-1');
    expect(stored).not.toContain(ORG);
    expect(stored).not.toContain('Ada Lovelace');
    expect(stored).not.toContain('test-browser');
  });

  it('counts a run end once, however many times it is told', async () => {
    const { engine, item, binding } = await setup();

    // The dispatcher watching the run and the session itself both tell of the one end.
    const told = await Promise.all([
      engine.runEnded({ ...binding, runEnd: 'run-1' }, engine),
      engine.runEnded({ ...binding, runEnd: 'run-1' }, engine),
    ]);
    await engine.runEnded({ ...binding, runEnd: 'run-1' }, engine);

    expect(told).toEqual([false, false]);
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'probing',
      deadlineAt: expect.any(Number),
      phase: 'planning',
      probes: 1,
    });
  });

  it('counts one run end once when two workers tell of it, each from its own session object', async () => {
    const { engine, item, binding } = await setup();
    const openRuns = (await createFactoryStorageForTests()).openRuns;
    const run = {
      kickoffId: 'decision-1',
      bindingId: binding.id,
      role: binding.role,
      startedBy: 'user-1',
      orgId: ORG,
      factoryProjectId: PROJECT_ID,
      workItemId: item.id,
      sessionId: 'session-1',
      threadId: 'thread-1',
      branch: 'factory/item',
    };
    await openRuns.open(run);
    // Each worker holds its own object for the card's session; both read the one ledger.
    const worker = () => {
      const listeners = new Set<(event: AgentControllerEvent) => void>();
      const session = {
        subscribe: (listener: (event: AgentControllerEvent) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
      const told: Promise<boolean>[] = [];
      observeSessionPhaseOutcome(session, {
        binding: async () => binding,
        boardEngine: () => ({
          requestMove: request => engine.requestMove(request),
          runEnded: (ended, held) => {
            const answer = engine.runEnded(ended, held);
            told.push(answer);
            return answer;
          },
        }),
        openRun: async () => (await openRuns.listRunning('thread-1')).at(-1)?.kickoffId,
      });
      const end = () => listeners.forEach(listener => listener({ type: 'agent_end', reason: 'complete' }));
      return { end, told };
    };
    const ranIt = worker();
    worker();

    // The run ends on one worker. The other worker's dispatcher reads that end from the ledger and
    // tells of it by the run's kickoff id; its own session object never saw a run end.
    ranIt.end();
    await vi.waitFor(() => expect(ranIt.told).toHaveLength(1));
    await openRuns.end(run.kickoffId, { reason: 'complete', endedAt: Date.now() });
    await openRuns.close(run, Date.now());
    await expect(Promise.all(ranIt.told)).resolves.toEqual([false]);
    await expect(engine.runEnded({ ...binding, runEnd: run.kickoffId }, engine)).resolves.toBe(false);

    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'probing',
      deadlineAt: expect.any(Number),
      phase: 'planning',
      probes: 1,
    });
  });

  it("asks for no second run of a phase that doesn't name how it ends, since the dispatcher runs none", async () => {
    // A Work board stored before its review ended with the review tool: the review phase runs a
    // skill, with neither a goal nor an exit tool.
    const { storage, engine, item, binding } = await setup({ boards: new Map([['work', reportedReviewWorkBoard]]) });
    await storage.update({ orgId: ORG, id: item.id, userId: 'user-1', patch: { stages: ['pr-review'] } });
    const review = { ...binding, role: 'review' };

    for (const runEnd of ['run-1', 'run-2', 'run-3']) {
      await expect(engine.runEnded({ ...review, runEnd }, engine)).resolves.toBe(false);
      await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
        state: 'awaiting_start',
        phase: 'pr-review',
        probes: 0,
      });
    }
  });

  it('keeps the outcome that ended the last phase while it probes the next one', async () => {
    const { storage, engine, item, binding } = await setup();
    await storage.update({
      orgId: ORG,
      id: item.id,
      userId: 'agent:binding',
      patch: {
        metadata: {
          [PHASE_EXIT_METADATA_KEY]: { phase: 'planning', tool: 'submit_plan', at: new Date().toISOString() },
        },
      },
    });
    await expect(engine.runEnded({ ...binding, runEnd: 'run-1' }, engine)).resolves.toBe(true);

    await expect(engine.runEnded({ ...binding, runEnd: 'run-2' }, engine)).resolves.toBe(false);
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'probing',
      deadlineAt: expect.any(Number),
      phase: 'execute',
      probes: 1,
      lastOutcome: 'advance',
    });
    await expect(engine.runEnded({ ...binding, runEnd: 'run-3' }, engine)).resolves.toBe(false);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
      state: 'needs_attention',
      probes: 2,
      lastOutcome: 'advance',
    });
  });

  it('records no approval wait on the next phase when the card moved on before its run heard of the wait', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const dir = mkdtempSync(join(tmpdir(), 'factory-board-runs-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const held = Promise.withResolvers<void>();
    const { engine } = replica(storage, `file:${join(dir, 'runs.db')}`, () => held.promise);
    const { item, binding } = await storage.prepareRunStart({
      orgId: ORG,
      userId: 'user-1',
      factoryProjectId: PROJECT_ID,
      workItem: {
        input: {
          externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:1' },
          title: 'Factory item',
          stages: ['intake'],
          sessions: {},
          metadata: { authorTrusted: true },
        },
      },
      role: 'work',
      session: { sessionId: 'session-1', branch: 'factory/item', threadId: 'thread-1' },
      resourceId: 'resource-1',
      kickoffKey: 'kickoff-1',
      kickoffMessage: null,
    });
    await storage.update({ orgId: ORG, id: item.id, userId: 'user-1', patch: { stages: ['planning'] } });
    await storage.update({
      orgId: ORG,
      id: item.id,
      userId: 'agent:binding',
      patch: {
        metadata: {
          [PHASE_EXIT_METADATA_KEY]: { phase: 'planning', tool: 'submit_plan', at: new Date().toISOString() },
        },
      },
    });

    // Planning's approved plan is moving the card to Building, which the same role works, when
    // the wait Planning's session asked for reaches the card's run.
    const moved = engine.runEnded({ ...binding, runEnd: 'run-1' }, engine);
    await new Promise(resolve => setImmediate(resolve));
    const paused = engine.runPaused(binding);
    await new Promise(resolve => setTimeout(resolve, 50));
    held.resolve();
    await expect(moved).resolves.toBe(true);
    await paused;

    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'running',
      deadlineAt: expect.any(Number),
      phase: 'execute',
      probes: 0,
      lastOutcome: 'advance',
    });
  });

  it("records no approval wait on another board's phase of the same name when the card moved there first", async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const dir = mkdtempSync(join(tmpdir(), 'factory-board-runs-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    // A second board whose Planning the same role works, as Work's does.
    const second = defineBoard({
      id: 'second',
      name: 'Second',
      initialPhase: 'intake',
      phases: {
        intake: { name: 'Intake', kind: 'resting', nextPhases: ['planning'] },
        planning: {
          name: 'Planning',
          kind: 'working',
          runner: { skill: 'factory-plan', context: 'work' },
          nextPhases: ['done'],
        },
        done: { name: 'Done', kind: 'terminal' },
      },
    });
    const boards = createBoardRegistry({ boards: [second] });
    const transitionService = new FactoryTransitionService({ storage, configVersion: 'rules-v1', boards });
    let hold: (() => void) | undefined;
    const held = new Promise<void>(resolve => {
      hold = resolve;
    });
    const engine = new WorkflowBoardEngine({
      transitionService: {
        transition: async request => {
          await held;
          return transitionService.transition(request);
        },
      },
      workItems: storage,
      boards,
      workflowStorageVersion,
    });
    const mastra = new Mastra({
      storage: new LibSQLStore({ id: `board-runs-${randomUUID()}`, url: `file:${join(dir, 'runs.db')}` }),
      workflows: engine.workflows,
      logger: false,
    });
    onTestFinished(() => mastra.shutdown().catch(() => undefined));
    const { item, binding } = await storage.prepareRunStart({
      orgId: ORG,
      userId: 'user-1',
      factoryProjectId: PROJECT_ID,
      workItem: {
        input: {
          externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:1' },
          title: 'Factory item',
          stages: ['intake'],
          sessions: {},
          metadata: { authorTrusted: true },
        },
      },
      role: 'work',
      session: { sessionId: 'session-1', branch: 'factory/item', threadId: 'thread-1' },
      resourceId: 'resource-1',
      kickoffKey: 'kickoff-1',
      kickoffMessage: null,
    });
    await storage.update({ orgId: ORG, id: item.id, userId: 'user-1', patch: { stages: ['planning'] } });

    // A person is moving the card to the second board when the wait Work's Planning session
    // asked for reaches the card's run.
    const move = await personMove(storage, item.id, 'planning', 'drag-1')();
    const moved = engine.requestMove({ ...move, board: 'second' });
    await new Promise(resolve => setImmediate(resolve));
    const paused = engine.runPaused(binding);
    await new Promise(resolve => setTimeout(resolve, 50));
    hold?.();
    await expect(moved).resolves.toMatchObject({ status: 'accepted' });
    await paused;

    const described = await engine.describe({ workItemId: item.id });
    expect(described).toMatchObject({ phase: 'planning', probes: 0 });
    expect(described?.state).not.toBe('awaiting_approval');
  });

  it("starts the count over in the card's next phase, and counts nothing for a session that doesn't work it", async () => {
    const { storage, engine, item, binding } = await setup();
    await engine.runEnded({ ...binding, runEnd: 'run-1' }, engine);

    await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-1')());
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'resting',
      phase: 'intake',
      probes: 0,
    });
    // A chat with the card's session while it rests ends runs too.
    await expect(engine.runEnded({ ...binding, runEnd: 'run-2' }, engine)).resolves.toBe(false);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'resting', probes: 0 });

    const byRule = await personMove(storage, item.id, 'planning', 'rule-1')();
    await engine.requestMove({
      ...byRule,
      actor: { type: 'system', id: 'rule' },
      ingress: { type: 'rule', identity: 'rule-1' },
    });
    await expect(engine.runEnded({ ...binding, role: 'review', runEnd: 'run-3' }, engine)).resolves.toBe(false);
    await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
      state: 'awaiting_start',
      probes: 0,
    });
    await engine.runEnded({ ...binding, runEnd: 'run-4' }, engine);
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'probing',
      deadlineAt: expect.any(Number),
      phase: 'planning',
      probes: 1,
    });
  });

  it("leaves the card awaiting approval while its phase's session waits on a person, keeping its probe count", async () => {
    const { storage, engine, item, binding } = await setup();
    await engine.runEnded({ ...binding, runEnd: 'run-1' }, engine);

    await engine.runPaused(binding);
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'awaiting_approval',
      phase: 'planning',
      probes: 1,
    });

    // The approved plan ends the phase, and the resumed run's end moves the card.
    await storage.update({
      orgId: ORG,
      id: item.id,
      userId: 'agent:binding',
      patch: {
        metadata: {
          [PHASE_EXIT_METADATA_KEY]: { phase: 'planning', tool: 'submit_plan', at: new Date().toISOString() },
        },
      },
    });
    await expect(engine.runEnded({ ...binding, runEnd: 'run-2' }, engine)).resolves.toBe(true);
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'running',
      deadlineAt: expect.any(Number),
      phase: 'execute',
      probes: 0,
      lastOutcome: 'advance',
    });
  });

  it("records no approval wait for a session that doesn't work the card's phase", async () => {
    const { storage, engine, item, binding } = await setup();

    await engine.runPaused({ ...binding, role: 'review' });
    await expect(engine.describe({ workItemId: item.id })).resolves.toBeUndefined();

    await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-1')());
    await engine.runPaused(binding);
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'resting',
      phase: 'intake',
      probes: 0,
    });
  });

  it('counts nothing against the next phase when the run end that moved the card there is told again', async () => {
    const { storage, engine, item, binding } = await setup();
    await storage.update({
      orgId: ORG,
      id: item.id,
      userId: 'agent:binding',
      patch: {
        metadata: {
          [PHASE_EXIT_METADATA_KEY]: { phase: 'planning', tool: 'submit_plan', at: new Date().toISOString() },
        },
      },
    });

    await expect(engine.runEnded({ ...binding, runEnd: 'run-1' }, engine)).resolves.toBe(true);
    await expect(engine.runEnded({ ...binding, runEnd: 'run-1' }, engine)).resolves.toBe(false);

    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'running',
      deadlineAt: expect.any(Number),
      phase: 'execute',
      probes: 0,
      lastOutcome: 'advance',
    });
  });

  it("moves nothing on a resume the engine didn't ask for, and keeps the move out of the run's snapshot", async () => {
    const { storage, engine, mastra, item } = await setup();
    await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-1')());
    const workflow = mastra.getWorkflow('factory-board');

    // What a caller of Mastra's workflow resume API could send: a full move of its own, or a made-up input id.
    const forged = await personMove(storage, item.id, 'done', 'forged')();
    const run = await workflow.createRun({ runId: boardRunId(item.id) });
    await run
      .resume({ step: 'phase', resumeData: { input: { type: 'move', inputId: 'x', request: forged } } })
      .catch(() => undefined);
    const again = await workflow.createRun({ runId: boardRunId(item.id) });
    await again.resume({ step: 'phase', resumeData: { inputId: randomUUID() } });

    expect((await storage.get({ orgId: ORG, id: item.id }))!.stages).toEqual(['intake']);
    const stored = await workflow.getWorkflowRunById(boardRunId(item.id));
    expect(JSON.stringify(stored)).not.toContain('user-1');
    expect(JSON.stringify(stored)).not.toContain(ORG);
    // What the run recorded the card doing is all it holds, and the forged resumes left it alone.
    await expect(engine.describe({ workItemId: item.id })).resolves.toEqual({
      state: 'resting',
      phase: 'intake',
      probes: 0,
    });
    await expect(engine.requestMove(await personMove(storage, item.id, 'done', 'drag-2')())).resolves.toMatchObject({
      status: 'accepted',
      stage: 'done',
    });
  });

  it("still moves the card when its run was started through Mastra's workflow API with input of its own", async () => {
    const { storage, engine, mastra, item } = await setup();
    const workflow = mastra.getWorkflow('factory-board');
    const seeded = await workflow.createRun({ runId: boardRunId(item.id) });
    await seeded.start({ inputData: { orgId: 'org-2', factoryProjectId: 'other', workItemId: 'other-card' } as never });

    await expect(engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-1')())).resolves.toMatchObject({
      status: 'accepted',
      stage: 'intake',
    });
  });

  it('applies requests made at once one after another, each against the revision it was made for', async () => {
    const { storage, engine, item } = await setup();
    const toIntake = await personMove(storage, item.id, 'intake', 'drag-1')();
    const toDone = await personMove(storage, item.id, 'done', 'drag-2')();

    const [first, second] = await Promise.all([engine.requestMove(toIntake), engine.requestMove(toDone)]);

    expect(first).toMatchObject({ status: 'accepted', stage: 'intake' });
    // Both were made against the same revision, so the second is refused as stale, not lost or applied twice.
    expect(second).toMatchObject({ status: 'rejected', code: 'stale' });
    expect((await storage.get({ orgId: ORG, id: item.id }))!.stages).toEqual(['intake']);
  });

  it('moves the card by the outcome of the phase once, however many times the run end is told', async () => {
    const { storage, engine, item, binding } = await setup();
    await storage.update({
      orgId: ORG,
      id: item.id,
      userId: 'agent:binding',
      patch: {
        metadata: {
          [PHASE_EXIT_METADATA_KEY]: { phase: 'planning', tool: 'submit_plan', at: new Date().toISOString() },
        },
      },
    });

    const told = await Promise.all([engine.runEnded(binding, engine), engine.runEnded(binding, engine)]);

    // Both ask for the same move under one identity; the second gets the first's verdict, and the card moves once.
    expect(told).toEqual([true, true]);
    const moved = (await storage.get({ orgId: ORG, id: item.id }))!;
    expect(moved.stages).toEqual(['execute']);
    expect(moved.stageHistory?.filter(entry => entry.stage === 'execute')).toHaveLength(1);
  });

  it("moves the card by a run's outcome through the engine Factory holds, so a wrapping engine sees it", async () => {
    const { storage, engine, mastra, item, binding } = await setup();
    await storage.update({
      orgId: ORG,
      id: item.id,
      userId: 'agent:binding',
      patch: {
        metadata: {
          [PHASE_EXIT_METADATA_KEY]: { phase: 'planning', tool: 'submit_plan', at: new Date().toISOString() },
        },
      },
    });
    const seen: string[] = [];
    const wrapper: FactoryBoardEngine = {
      requestMove: request => {
        seen.push(request.stage);
        return engine.requestMove(request);
      },
      requestPlacement: placement => engine.requestPlacement(placement),
      runEnded: (ended, held) => engine.runEnded(ended, held),
    };

    await expect(wrapper.runEnded(binding, wrapper)).resolves.toBe(true);

    expect(seen).toEqual(['execute']);
    expect((await storage.get({ orgId: ORG, id: item.id }))!.stages).toEqual(['execute']);
    // The move still went through the card's run, which waits for the next input.
    const run = await mastra.getWorkflow('factory-board').getWorkflowRunById(boardRunId(item.id));
    expect(run?.status).toBe('suspended');
  });

  it("throws the board's refusal of a reported outcome as the rule rejection the dispatcher settles", async () => {
    const { storage, engine, item, binding } = await setup();
    await storage.update({ orgId: ORG, id: item.id, userId: 'user-1', patch: { stages: ['execute'] } });
    await storage.update({
      orgId: ORG,
      id: item.id,
      userId: 'agent:binding',
      patch: {
        metadata: {
          phaseOutcome: {
            phase: 'execute',
            outcome: 'review',
            to: 'pr-review',
            reason: 'Opened a change request.',
            source: 'reported',
            at: new Date().toISOString(),
            bindingId: binding.id,
          },
        },
      },
    });

    const refusal = await engine.runEnded(binding, engine).catch((error: unknown) => error);

    // Work's Review holds only cards with a pull request, and this card has none.
    expect(refusal).toBeInstanceOf(FactoryRuleRejectedError);
    expect(refusal).toMatchObject({ code: 'invalid_transition', settled: true });
    expect((refusal as Error).message).toContain('pull request');
    expect((await storage.get({ orgId: ORG, id: item.id }))!.stages).toEqual(['execute']);
  });

  it('answers false for a run end with no outcome reported, leaving the card where it is', async () => {
    const { storage, engine, item, binding } = await setup();

    await expect(engine.runEnded(binding, engine)).resolves.toBe(false);
    expect((await storage.get({ orgId: ORG, id: item.id }))!.stages).toEqual(['planning']);
  });

  it('waits its turn when another process resumed the same card first', async () => {
    const { storage, engine, runsUrl, item } = await setup();
    await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-0')());
    let entered!: () => void;
    const inStep = new Promise<void>(resolve => (entered = resolve));
    let release!: () => void;
    const released = new Promise<void>(resolve => (release = resolve));
    let gated = true;
    const slow = replica(storage, runsUrl, async () => {
      if (!gated) return;
      gated = false;
      entered();
      await released;
    }).engine;
    const other = replica(storage, runsUrl).engine;
    // The other process read the run while it was still suspended, so it resumes it too.
    const suspended = await other.workflow.getWorkflowRunById(boardRunId(item.id));
    vi.spyOn(other.workflow, 'getWorkflowRunById').mockResolvedValueOnce(suspended);
    const toDone = await personMove(storage, item.id, 'done', 'drag-1')();
    const toCanceled = await personMove(storage, item.id, 'canceled', 'drag-2')();

    const first = slow.requestMove(toDone);
    await inStep;
    const second = other.requestMove(toCanceled);
    await new Promise(resolve => setTimeout(resolve, 200));
    release();

    await expect(first).resolves.toMatchObject({ status: 'accepted', stage: 'done' });
    // Applied once the first input's step suspended, as stale since both were made against one revision.
    await expect(second).resolves.toMatchObject({ status: 'rejected', code: 'stale' });
  });

  it("records that a card needs attention by its id when its title can't be read", async () => {
    const { storage, engine, item, binding, audited } = await setup();
    const seat = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role };
    // Only the read that names the card on its trail fails; the card's run reads it as before.
    const get = storage.get.bind(storage);
    vi.spyOn(storage, 'get').mockImplementation(async input =>
      new Error().stack?.includes('auditNeedsAttention')
        ? Promise.reject(new Error('The database is away.'))
        : get(input),
    );
    await engine.runFailed(seat, {
      code: 'run_failed',
      attempt: 1,
      terminal: true,
      decisionId: 'decision-1',
      runKey: 'decision-1-key',
    });
    expect(audited).toHaveLength(1);
    expect(audited[0]).toMatchObject({
      action: 'factory.work_item.needs_attention',
      targets: [{ type: 'work_item', id: item.id }],
      metadata: { reason: 'Agent run ended in error' },
    });
    expect(audited[0]!.targets[0]).not.toHaveProperty('name');
  });

  // The run is replaced by rewriting its snapshot, which only a v1 run is stored as.
  it.skipIf(version === 2)(
    "records the needs-attention entry once, for the flag the card's run kept, when another process replaced it",
    async () => {
      const { engine, mastra, item, binding, audited } = await setup();
      const seat = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role };
      await engine.runFailed(seat, {
        code: 'run_failed',
        attempt: 1,
        terminal: false,
        decisionId: 'decision-1',
        runKey: 'decision-1-key',
      });
      const workflows = (await mastra.getStorage()!.getStore('workflows'))!;
      const before = await workflows.loadWorkflowSnapshot({
        workflowName: 'factory-board',
        runId: boardRunId(item.id),
      });
      // The step flags the card, then another process replaces the run before this one is saved.
      const createRun = engine.workflow.createRun.bind(engine.workflow);
      vi.spyOn(engine.workflow, 'createRun').mockImplementationOnce(async options => {
        const run = await createRun(options);
        const resume = run.resume.bind(run);
        vi.spyOn(run, 'resume').mockImplementationOnce(async (...args) => {
          await resume(...args);
          await workflows.persistWorkflowSnapshot({
            workflowName: 'factory-board',
            runId: boardRunId(item.id),
            snapshot: before!,
          });
          throw Object.assign(new Error('The run was replaced.'), { id: RUN_FENCE_CONFLICT_ERROR_ID });
        });
        return run;
      });
      await engine.runFailed(seat, {
        code: 'run_failed',
        attempt: 2,
        terminal: true,
        decisionId: 'decision-1',
        runKey: 'decision-1-key',
      });
      // The flag the replaced run lost is no entry; the failure, applied again to the run as it is
      // now, flags the card in a run that keeps it, and that is the one entry.
      await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({
        state: 'needs_attention',
        attempts: 2,
      });
      expect(audited).toHaveLength(1);
      expect(audited[0]).toMatchObject({ metadata: { attempts: 2 } });

      // Told again, the failure is counted once, and flags nothing more.
      await engine.runFailed(seat, {
        code: 'run_failed',
        attempt: 2,
        terminal: true,
        decisionId: 'decision-1',
        runKey: 'decision-1-key',
      });
      expect(audited).toHaveLength(1);
    },
  );

  // The run's save is undone by rewriting its snapshot, which only a v1 run is stored as.
  it.skipIf(version === 2)(
    "answers a failure's verdict only once the card's run saved it, when the run was canceled after applying it",
    async () => {
      const { engine, mastra, item, binding } = await setup();
      const seat = { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: item.id, role: binding.role };
      const failure = (attempt: number) => ({
        code: 'run_failed' as const,
        attempt,
        terminal: false,
        decisionId: 'decision-1',
        runKey: 'decision-1-key',
      });
      await engine.runFailed(seat, failure(1));
      const workflows = (await mastra.getStorage()!.getStore('workflows'))!;
      const before = await workflows.loadWorkflowSnapshot({
        workflowName: 'factory-board',
        runId: boardRunId(item.id),
      });
      // The step applies the failure, then the run is canceled before its record is kept.
      const createRun = engine.workflow.createRun.bind(engine.workflow);
      vi.spyOn(engine.workflow, 'createRun').mockImplementationOnce(async options => {
        const run = await createRun(options);
        const resume = run.resume.bind(run);
        vi.spyOn(run, 'resume').mockImplementationOnce(async (...args) => {
          const result = await resume(...args);
          await workflows.persistWorkflowSnapshot({
            workflowName: 'factory-board',
            runId: boardRunId(item.id),
            snapshot: before!,
          });
          return { ...result, status: 'canceled' };
        });
        return run;
      });

      await expect(engine.runFailed(seat, failure(2))).resolves.toEqual({ retryAt: expect.any(Date) });
      // The verdict answered is the one the run keeps.
      await expect(engine.describe({ workItemId: item.id })).resolves.toMatchObject({ state: 'running', attempts: 2 });
    },
  );

  it('tries again when another caller claimed the suspended run between its read and its resume', async () => {
    const { storage, engine, item } = await setup();
    await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-0')());
    // Core's answer to the resume that lost the compare-and-set on a suspended run.
    const createRun = engine.workflow.createRun.bind(engine.workflow);
    vi.spyOn(engine.workflow, 'createRun').mockImplementationOnce(async options => {
      const run = await createRun(options);
      vi.spyOn(run, 'resume').mockRejectedValueOnce(
        Object.assign(new Error('This suspended workflow run was already resumed by another caller.'), {
          id: 'WORKFLOW_RESUME_ALREADY_CLAIMED',
        }),
      );
      return run;
    });

    await expect(engine.requestMove(await personMove(storage, item.id, 'done', 'drag-1')())).resolves.toMatchObject({
      status: 'accepted',
      stage: 'done',
    });
  });

  it("starts the card's run over when its last run ended", async () => {
    const { storage, engine, mastra, item } = await setup();
    await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-1')());
    const workflow = mastra.getWorkflow('factory-board');
    await (await workflow.createRun({ runId: boardRunId(item.id) })).cancel();
    expect((await workflow.getWorkflowRunById(boardRunId(item.id)))?.status).toBe('canceled');

    await expect(engine.requestMove(await personMove(storage, item.id, 'done', 'drag-2')())).resolves.toMatchObject({
      status: 'accepted',
      stage: 'done',
    });
    expect((await workflow.getWorkflowRunById(boardRunId(item.id)))?.status).toBe('suspended');
  });

  it('answers a committed move even when another process replaced the run while it was applied', async () => {
    const { storage, engine, mastra, runsUrl, item } = await setup();
    await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-0')());
    const workflow = mastra.getWorkflow('factory-board');
    await (await workflow.createRun({ runId: boardRunId(item.id) })).cancel();
    let entered!: () => void;
    const inStep = new Promise<void>(resolve => (entered = resolve));
    let release!: () => void;
    const released = new Promise<void>(resolve => (release = resolve));
    const slow = replica(storage, runsUrl, async () => {
      entered();
      await released;
    }).engine;
    const other = replica(storage, runsUrl).engine;
    // Both processes read the ended run; the other replaces it after the slow one already did.
    const ended = await other.workflow.getWorkflowRunById(boardRunId(item.id));
    vi.spyOn(other.workflow, 'getWorkflowRunById').mockResolvedValueOnce(ended);

    const first = slow.requestMove(await personMove(storage, item.id, 'done', 'drag-1')());
    await inStep;
    await other.requestMove(await personMove(storage, item.id, 'no-such-phase', 'drag-2')());
    release();

    await expect(first).resolves.toMatchObject({ status: 'accepted', stage: 'done' });
    expect((await storage.get({ orgId: ORG, id: item.id }))!.stages).toEqual(['done']);
  });

  it('moves the card on the run another process replaced, after this process saw its own end', async () => {
    const { storage, engine, mastra, runsUrl, item } = await setup();
    await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-0')());
    const workflow = mastra.getWorkflow('factory-board');
    await (await workflow.createRun({ runId: boardRunId(item.id) })).cancel();
    const other = replica(storage, runsUrl).engine;
    await other.requestMove(await personMove(storage, item.id, 'no-such-phase', 'drag-1')());

    await expect(engine.requestMove(await personMove(storage, item.id, 'done', 'drag-2')())).resolves.toMatchObject({
      status: 'accepted',
      stage: 'done',
    });
  });

  it("claims the card's run afresh when asked from work that carries an older claim on it", async () => {
    const { storage, engine, item } = await setup();
    await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-1')());
    await engine.requestMove(await personMove(storage, item.id, 'planning', 'drag-2')());
    // What a session a step of this run started still carries: the claim that step held, since replaced.
    const context = (globalThis as Record<symbol, { run<T>(scope: unknown, fn: () => T): T } | undefined>)[
      Symbol.for('mastra.storage.runFenceContext')
    ]!;
    const staleClaim = {
      fenceFor: (_store: object, runId?: string) =>
        runId ? { runId, generation: 1, ownerId: 'finished-step' } : undefined,
    };

    const move = await personMove(storage, item.id, 'intake', 'drag-3')();

    await expect(context.run(staleClaim, () => engine.requestMove(move))).resolves.toMatchObject({
      status: 'accepted',
      stage: 'intake',
    });
  });

  it('refuses inputs while its workflow is not registered with Mastra', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const boards = createBoardRegistry();
    const transitionService = new FactoryTransitionService({ storage, configVersion: 'rules-v1', boards });
    const engine = new WorkflowBoardEngine({ transitionService, workItems: storage, boards });

    await expect(
      engine.requestMove({
        orgId: ORG,
        factoryProjectId: PROJECT_ID,
        workItemId: 'card',
        board: 'work',
        stage: 'intake',
        expectedRevision: 1,
        actor: { type: 'human', id: 'user-1' },
        ingress: { type: 'human', identity: 'drag-1' },
        cause: 'Dragged on the board.',
      }),
    ).rejects.toThrow('not registered with Mastra');
  });

  describe('adopting a card filed under the dispatcher engine', () => {
    /** The card's move made as the dispatcher engine makes it: committed at once, with no board run. */
    async function movedByDispatcher(storage: WorkItemsStorage, id: string, stage: string, identity: string) {
      const boards = createBoardRegistry();
      const transitionService = new FactoryTransitionService({ storage, configVersion: 'rules-v1', boards });
      const dispatcher = new DispatcherBoardEngine({ transitionService, workItems: storage, boards });
      const request = await personMove(storage, id, stage, identity)();
      const { stages } = (await storage.get({ orgId: ORG, id }))!;
      const result = await dispatcher.requestMove({ ...request, reenter: stages.includes(stage) });
      expect(result).toMatchObject({ status: 'accepted' });
    }

    const card = (id: string) => ({ orgId: ORG, factoryProjectId: PROJECT_ID, workItemId: id });

    it('takes on a card whose phase run the dispatcher queued as running, naming that run', async () => {
      const { storage, engine, item } = await setup();
      await movedByDispatcher(storage, item.id, 'planning', 'drag-1');
      const [queued] = await storage.listDeferredDecisions(ORG, PROJECT_ID, {
        workItemId: item.id,
        statuses: ['pending'],
      });
      expect(queued?.decision.type).toBe('invokeSkill');

      await expect(engine.adopt(card(item.id))).resolves.toBe(true);

      expect(await engine.describe({ workItemId: item.id })).toEqual({
        state: 'running',
        phase: 'planning',
        probes: 0,
        deadlineAt: expect.any(Number),
      });
      // The run it names is the queued one: a Stop of it reaches the card.
      await engine.runStopped({ ...card(item.id), role: 'work', runKey: String(queued!.decision.idempotencyKey) });
      expect(await engine.describe({ workItemId: item.id })).toMatchObject({
        state: 'needs_attention',
        reason: 'Stopped by a person.',
      });
    });

    it("doesn't name a kickoff an earlier phase left waiting on the role's seat as the card's run", async () => {
      const { storage, engine } = await setup();
      // Planning's kickoff failed and waits to start again; the card moved on to Execute, which the
      // same role's seat works.
      const { item, binding } = await storage.prepareRunStart({
        orgId: ORG,
        userId: 'user-1',
        factoryProjectId: PROJECT_ID,
        workItem: {
          input: {
            externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:moved-on' },
            title: 'Moved-on item',
            stages: ['planning'],
            sessions: {},
            metadata: { authorTrusted: true },
          },
        },
        role: 'work',
        session: { sessionId: 'session-moved-on', branch: 'factory/moved-on', threadId: 'thread-moved-on' },
        resourceId: 'resource-moved-on',
        kickoffKey: 'kickoff-planning',
        kickoffMessage: 'Plan this.',
      });
      const now = new Date();
      const claimed = (
        await storage.claimPendingStarts({
          ownerId: 'worker',
          now,
          leaseExpiresAt: new Date(now.getTime() + 30_000),
          limit: 10,
        })
      ).find(start => start.bindingId === binding.id)!;
      await storage.failPendingStart({
        ...claimed,
        ownerId: 'worker',
        now,
        availableAt: new Date(now.getTime() + 60_000),
        lastError: 'The model broke.',
        failureCode: 'run_failed',
        terminal: false,
      });
      await new Promise(resolve => setTimeout(resolve, 5));
      await storage.update({ orgId: ORG, userId: 'user-1', id: item.id, patch: { stages: ['execute'] } });

      await expect(engine.adopt(card(item.id))).resolves.toBe(true);

      expect(await engine.describe({ workItemId: item.id })).toMatchObject({
        phase: 'execute',
        state: 'awaiting_start',
      });
    });

    it('takes on a card whose phase kickoff the dispatcher will start again as running, naming that kickoff', async () => {
      const { storage, engine } = await setup();
      // A person's Start, kicked off once: its run failed, and the kickoff waits to start again.
      const { item, binding } = await storage.prepareRunStart({
        orgId: ORG,
        userId: 'user-1',
        factoryProjectId: PROJECT_ID,
        workItem: {
          input: {
            externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:started' },
            title: 'Started item',
            stages: ['planning'],
            sessions: {},
            metadata: { authorTrusted: true },
          },
        },
        role: 'work',
        session: { sessionId: 'session-started', branch: 'factory/started', threadId: 'thread-started' },
        resourceId: 'resource-started',
        kickoffKey: 'kickoff-started',
        kickoffMessage: 'Plan this.',
      });
      const now = new Date();
      const claimed = (
        await storage.claimPendingStarts({
          ownerId: 'worker',
          now,
          leaseExpiresAt: new Date(now.getTime() + 30_000),
          limit: 10,
        })
      ).find(start => start.bindingId === binding.id);
      expect(claimed).toBeDefined();
      await storage.failPendingStart({
        ...claimed!,
        ownerId: 'worker',
        now,
        availableAt: new Date(now.getTime() + 1_000),
        lastError: 'The model broke.',
        failureCode: 'run_failed',
        terminal: false,
      });
      expect((await storage.listPendingStarts(ORG, PROJECT_ID, { statuses: ['retry'] })).map(s => s.bindingId)).toEqual(
        [binding.id],
      );

      await expect(engine.adopt(card(item.id))).resolves.toBe(true);

      expect(await engine.describe({ workItemId: item.id })).toEqual({
        state: 'running',
        phase: 'planning',
        probes: 0,
        deadlineAt: expect.any(Number),
      });
      // The run it names is the kickoff's: a failure of that run is the card's, one of another isn't.
      await engine.runFailed(
        { ...card(item.id), role: 'work' },
        { code: 'run_failed', attempt: 2, terminal: true, decisionId: 'another-run', runKey: 'another-run' },
      );
      expect(await engine.describe({ workItemId: item.id })).toMatchObject({ state: 'running' });
      await engine.runFailed(
        { ...card(item.id), role: 'work' },
        { code: 'run_failed', attempt: 2, terminal: true, decisionId: 'kickoff-started', runKey: 'kickoff-started' },
      );
      expect(await engine.describe({ workItemId: item.id })).toMatchObject({
        state: 'needs_attention',
        failure: 'run_failed',
      });
    });

    it("takes on a card whose phase kickoff a host took, and whose run it hasn't reported ended, as running", async () => {
      const { storage, engine } = await setup();
      const { item, binding } = await storage.prepareRunStart({
        orgId: ORG,
        userId: 'user-1',
        factoryProjectId: PROJECT_ID,
        workItem: {
          input: {
            externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:hosted' },
            title: 'Hosted item',
            stages: ['planning'],
            sessions: {},
            metadata: { authorTrusted: true },
          },
        },
        role: 'work',
        session: { sessionId: 'session-hosted', branch: 'factory/hosted', threadId: 'thread-hosted' },
        resourceId: 'resource-hosted',
        kickoffKey: 'kickoff-hosted',
        kickoffMessage: 'Plan this.',
      });
      const now = new Date();
      const claimed = (
        await storage.claimPendingStarts({
          ownerId: 'worker',
          now,
          leaseExpiresAt: new Date(now.getTime() + 30_000),
          limit: 10,
        })
      ).find(start => start.bindingId === binding.id);
      // A host's kickoff from before hosts reported their runs to the board: handed off as `running`.
      await storage.completePendingStart({ ...claimed!, ownerId: 'worker' }, now);
      await storage.ops.updateMany('factory_pending_starts', { id: claimed!.id }, { status: 'running' });
      expect(
        (await storage.listPendingStarts(ORG, PROJECT_ID, { statuses: ['running'] })).map(s => s.bindingId),
      ).toEqual([binding.id]);

      await expect(engine.adopt(card(item.id))).resolves.toBe(true);

      expect(await engine.describe({ workItemId: item.id })).toEqual({
        state: 'running',
        phase: 'planning',
        probes: 0,
        deadlineAt: expect.any(Number),
      });
    });

    it('takes on a card with a run in flight but no run decision as running, naming no run', async () => {
      // A run the dispatcher queued no decision for (a person's turn with the phase's session):
      // the card's record names no run, so a Stop or failure told of a run in its phase is its.
      const runs: FactoryCardRuns = { inFlight: async () => true, stop: async () => false };
      const { engine, item } = await setup({ runs });

      await expect(engine.adopt(card(item.id))).resolves.toBe(true);
      expect(await engine.describe({ workItemId: item.id })).toEqual({
        state: 'running',
        phase: 'planning',
        probes: 0,
        deadlineAt: expect.any(Number),
      });
      await engine.runStopped({ ...card(item.id), role: 'work', runKey: 'a-run-started-since' });
      expect(await engine.describe({ workItemId: item.id })).toMatchObject({
        state: 'needs_attention',
        reason: 'Stopped by a person.',
      });
    });

    it('takes on a card whose phase run waits for a go-ahead as awaiting its Start', async () => {
      const { storage, engine, item } = await setup();
      await movedByDispatcher(storage, item.id, 'planning', 'drag-1');
      const now = new Date();
      const [claimed] = await storage.claimDeferredDecisions({
        ownerId: 'worker',
        now,
        leaseExpiresAt: new Date(now.getTime() + 30_000),
        limit: 10,
      });
      await storage.proposeDeferredDecision(
        { id: claimed!.id, orgId: ORG, factoryProjectId: PROJECT_ID, ownerId: 'worker' },
        now,
      );

      await engine.adopt(card(item.id));

      expect(await engine.describe({ workItemId: item.id })).toEqual({
        state: 'awaiting_start',
        phase: 'planning',
        probes: 0,
      });
    });

    it("takes on a card whose session is parked on a person's answer as awaiting approval", async () => {
      const parkedFor: string[] = [];
      const runs: FactoryCardRuns = {
        inFlight: async () => false,
        stop: async () => false,
        parked: async asked => {
          parkedFor.push(asked.role);
          return true;
        },
      };
      const { storage, engine, item } = await setup({ runs });
      await movedByDispatcher(storage, item.id, 'planning', 'drag-1');

      await engine.adopt(card(item.id));

      expect(parkedFor).toEqual(['work']);
      expect(await engine.describe({ workItemId: item.id })).toEqual({
        state: 'awaiting_approval',
        phase: 'planning',
        probes: 0,
      });
    });

    it('takes on a card whose phase has nothing going as awaiting its Start, and others by their phase', async () => {
      const { engine, item } = await setup();

      await engine.adopt(card(item.id));
      expect(await engine.describe({ workItemId: item.id })).toEqual({
        state: 'awaiting_start',
        phase: 'planning',
        probes: 0,
      });

      for (const [stage, state] of [
        ['intake', 'resting'],
        ['done', 'terminal'],
      ] as const) {
        const { storage: other, engine: fresh, item: filed } = await setup();
        await other.update({ orgId: ORG, id: filed.id, userId: 'user-1', patch: { stages: [stage] } });
        await fresh.adopt(card(filed.id));
        expect(await fresh.describe({ workItemId: filed.id })).toEqual({ state, phase: stage, probes: 0 });
      }
    });

    it('leaves a card its run already holds as it is, and takes a card on once however often asked', async () => {
      const { storage, engine, mastra, runsUrl, item } = await setup();
      await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-1')());
      const held = await engine.describe({ workItemId: item.id });

      await expect(engine.adopt(card(item.id))).resolves.toBe(false);
      expect(await engine.describe({ workItemId: item.id })).toEqual(held);

      // Two processes taking on the same card at once: one of them does.
      const { item: other } = await storage.prepareRunStart({
        orgId: ORG,
        userId: 'user-1',
        factoryProjectId: PROJECT_ID,
        workItem: {
          input: {
            externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:2' },
            title: 'Another item',
            stages: ['planning'],
            sessions: {},
            metadata: { authorTrusted: true },
          },
        },
        role: 'work',
        session: { sessionId: 'session-2', branch: 'factory/other', threadId: 'thread-2' },
        resourceId: 'resource-2',
        kickoffKey: 'kickoff-2',
        kickoffMessage: null,
      });
      const { engine: second } = replica(storage, runsUrl);
      const adopted = await Promise.all([engine.adopt(card(other.id)), second.adopt(card(other.id))]);
      expect(adopted.filter(Boolean)).toHaveLength(1);
      const recorded = await engine.describe({ workItemId: other.id });
      expect(recorded).toEqual({ state: 'awaiting_start', phase: 'planning', probes: 0 });
      // A process that read the card before the other one took it on still leaves it as it is.
      vi.spyOn(second.workflow, 'getWorkflowRunById').mockResolvedValueOnce(null);
      await expect(second.adopt(card(other.id))).resolves.toBe(false);
      expect(await engine.describe({ workItemId: other.id })).toEqual(recorded);
      await expect(engine.adopt(card(other.id))).resolves.toBe(false);
      await expect(second.adopt(card(other.id))).resolves.toBe(false);
      expect(await engine.describe({ workItemId: other.id })).toEqual(recorded);

      // The run keeps ids, keys and states: nothing of the card itself.
      const stored = await mastra.getWorkflow('factory-board').getWorkflowRunById(boardRunId(other.id));
      const snapshot = JSON.stringify(stored);
      expect(snapshot).not.toContain('Another item');
      expect(snapshot).not.toContain(ORG);
      expect(snapshot).not.toContain('user-1');
    });

    it('takes a card on afresh when its run records a phase it left under the other engine', async () => {
      const { storage, engine, item } = await setup();
      // On the workflow engine, the card rests in Intake; switched back, the dispatcher moves it on.
      await engine.requestMove(await personMove(storage, item.id, 'intake', 'drag-1')());
      expect(await engine.describe({ workItemId: item.id })).toMatchObject({ state: 'resting', phase: 'intake' });
      // The run the card had in Planning before is over.
      const now = new Date();
      for (const claimed of await storage.claimDeferredDecisions({
        ownerId: 'worker',
        now,
        leaseExpiresAt: new Date(now.getTime() + 30_000),
        limit: 10,
      })) {
        await storage.completeDeferredDecision(
          { id: claimed.id, orgId: ORG, factoryProjectId: PROJECT_ID, ownerId: 'worker' },
          now,
        );
      }
      await movedByDispatcher(storage, item.id, 'planning', 'drag-2');

      await expect(engine.adopt(card(item.id))).resolves.toBe(true);
      expect(await engine.describe({ workItemId: item.id })).toMatchObject({ state: 'running', phase: 'planning' });
      await expect(engine.adopt(card(item.id))).resolves.toBe(false);
    });

    it("takes a card on afresh when its run records another board's phase of the same name", async () => {
      const storage = (await createFactoryStorageForTests()).workItems;
      const dir = mkdtempSync(join(tmpdir(), 'factory-board-runs-'));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      // Parked's Planning is where cards rest; Work's Planning runs the planning agent.
      const parked = defineBoard({
        id: 'parked',
        name: 'Parked',
        initialPhase: 'planning',
        phases: {
          planning: { name: 'Planning', kind: 'resting', nextPhases: ['done'] },
          done: { name: 'Done', kind: 'terminal' },
        },
      });
      const boards = createBoardRegistry({ boards: [parked] });
      const engine = new WorkflowBoardEngine({
        transitionService: new FactoryTransitionService({ storage, configVersion: 'rules-v1', boards }),
        workItems: storage,
        boards,
      });
      const mastra = new Mastra({
        storage: new LibSQLStore({ id: `board-runs-${randomUUID()}`, url: `file:${join(dir, 'runs.db')}` }),
        workflows: engine.workflows,
        logger: false,
      });
      onTestFinished(() => mastra.shutdown().catch(() => undefined));
      const { item } = await storage.prepareRunStart({
        orgId: ORG,
        userId: 'user-1',
        factoryProjectId: PROJECT_ID,
        workItem: {
          input: {
            externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:1' },
            title: 'Factory item',
            stages: ['intake'],
            sessions: {},
            metadata: { authorTrusted: true },
          },
        },
        role: 'work',
        session: { sessionId: 'session-1', branch: 'factory/item', threadId: 'thread-1' },
        resourceId: 'resource-1',
        kickoffKey: 'kickoff-1',
        kickoffMessage: null,
      });
      const move = await personMove(storage, item.id, 'planning', 'drag-1')();
      await expect(engine.requestMove({ ...move, board: 'parked' })).resolves.toMatchObject({ status: 'accepted' });
      expect(await engine.describe({ workItemId: item.id })).toEqual({
        state: 'resting',
        phase: 'planning',
        probes: 0,
      });
      // Switched back, the other engine moved it to Work's Planning, a phase of the same name.
      await storage.update({
        orgId: ORG,
        id: item.id,
        userId: 'user-1',
        patch: { board: 'work', stages: ['planning'] },
      });

      await expect(engine.adopt(card(item.id))).resolves.toBe(true);
      expect(await engine.describe({ workItemId: item.id })).toEqual({
        state: 'awaiting_start',
        phase: 'planning',
        probes: 0,
      });
      await expect(engine.adopt(card(item.id))).resolves.toBe(false);
    });

    it("takes on a card by its own phase's run, not one a sibling phase in the same role still has queued", async () => {
      const { storage, engine, item } = await setup();
      // Planning's run is queued; the card then moves on to Execute, also run in the work role,
      // with nothing queued there yet.
      await movedByDispatcher(storage, item.id, 'planning', 'drag-1');
      await storage.update({ orgId: ORG, id: item.id, userId: 'user-1', patch: { stages: ['execute'] } });

      await expect(engine.adopt(card(item.id))).resolves.toBe(true);

      expect(await engine.describe({ workItemId: item.id })).toEqual({
        state: 'awaiting_start',
        phase: 'execute',
        probes: 0,
      });
    });

    it('still knows a move it applied before the switch when that move is asked again after adoption', async () => {
      const { storage, engine, item } = await setup();
      const finishQueuedRuns = async () => {
        const now = new Date();
        for (const claimed of await storage.claimDeferredDecisions({
          ownerId: 'worker',
          now,
          leaseExpiresAt: new Date(now.getTime() + 30_000),
          limit: 10,
        })) {
          await storage.completeDeferredDecision(
            { id: claimed.id, orgId: ORG, factoryProjectId: PROJECT_ID, ownerId: 'worker' },
            now,
          );
        }
      };
      // On the workflow engine, a person starts Planning's run.
      const startPlanning = { ...(await personMove(storage, item.id, 'planning', 'drag-1')()), reenter: true };
      await expect(engine.requestMove(startPlanning)).resolves.toMatchObject({ status: 'accepted' });
      await finishQueuedRuns();
      // Switched back, the dispatcher moves the card on to Execute, whose run it queues.
      await movedByDispatcher(storage, item.id, 'execute', 'drag-2');
      const [building] = await storage.listDeferredDecisions(ORG, PROJECT_ID, {
        workItemId: item.id,
        statuses: ['pending'],
      });
      expect(building?.decision).toMatchObject({ type: 'invokeSkill', skillName: 'factory-build' });
      await expect(engine.adopt(card(item.id))).resolves.toBe(true);

      // The first move, asked again, is answered as applied and leaves the card on Execute's run.
      await engine.requestMove(startPlanning);
      await engine.runStopped({ ...card(item.id), role: 'work', runKey: String(building!.decision.idempotencyKey) });
      expect(await engine.describe({ workItemId: item.id })).toMatchObject({
        state: 'needs_attention',
        phase: 'execute',
      });
    });

    it('keeps a card awaiting approval as its run holds it while the era lasts, even once no session waits', async () => {
      // A person's answer resumes the run, which may be working the plan on another replica: only
      // the run's end tells this engine how the phase went.
      let waiting = true;
      const runs: FactoryCardRuns = {
        inFlight: async () => false,
        stop: async () => false,
        parked: async () => waiting,
      };
      const { storage, engine, item } = await setup({ runs, era: () => 'era-1' });
      await movedByDispatcher(storage, item.id, 'planning', 'drag-1');
      await expect(engine.adopt(card(item.id))).resolves.toBe(true);
      waiting = false;
      await expect(engine.adopt(card(item.id))).resolves.toBe(false);
      expect(await engine.describe({ workItemId: item.id })).toMatchObject({ state: 'awaiting_approval' });
    });

    it('takes a card on afresh once an engine that keeps no records ran it, in a new era', async () => {
      let waiting = true;
      let era = 'era-1';
      const runs: FactoryCardRuns = {
        inFlight: async () => false,
        stop: async () => false,
        parked: async () => waiting,
      };
      const { storage, engine, item } = await setup({ runs, era: () => era });
      await movedByDispatcher(storage, item.id, 'planning', 'drag-1');
      await engine.adopt(card(item.id));
      expect(await engine.describe({ workItemId: item.id })).toMatchObject({ state: 'awaiting_approval' });

      // Switched back to the dispatcher, the person approved the plan and the run went on, in the
      // same phase; switched to this engine again, the boot is in a new era.
      waiting = false;
      era = 'era-3';
      await expect(engine.adopt(card(item.id))).resolves.toBe(true);

      expect(await engine.describe({ workItemId: item.id })).toEqual({
        state: 'running',
        phase: 'planning',
        probes: 0,
        deadlineAt: expect.any(Number),
      });
      await expect(engine.adopt(card(item.id))).resolves.toBe(false);
    });

    it('gives a running card a new deadline once taken on again in a new era, run unchanged', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
      onTestFinished(() => vi.useRealTimers());
      let era = 'era-1';
      const runs: FactoryCardRuns = { inFlight: async () => true, stop: async () => false };
      const { storage, engine, item } = await setup({ runs, era: () => era });
      await movedByDispatcher(storage, item.id, 'planning', 'drag-1');
      await engine.adopt(card(item.id));
      const first = (await engine.describe({ workItemId: item.id }))!.deadlineAt!;

      // The dispatcher ran the card for five hours; switched back, the same run is still going.
      vi.setSystemTime(Date.now() + 5 * HOUR);
      era = 'era-3';
      await expect(engine.adopt(card(item.id))).resolves.toBe(true);

      const again = await engine.describe({ workItemId: item.id });
      expect(again).toMatchObject({ state: 'running', phase: 'planning' });
      expect(again!.deadlineAt).toBe(first + 5 * HOUR);
    });

    it('keeps a record written before eras, flag and all, in the first era', async () => {
      let era: string | undefined;
      const { storage, engine, item, binding } = await setup({ era: () => era });
      await engine.runEnded({ ...binding, runEnd: 'run-1', runsAgain: false }, engine);
      const flagged = await engine.describe({ workItemId: item.id });
      expect(flagged).toMatchObject({ state: 'needs_attention', phase: 'planning' });

      // The deployment upgrades while on this engine: its first boot that keeps records is the first era.
      era = FIRST_RECORDS_ERA;
      await expect(engine.adopt(card(item.id))).resolves.toBe(false);
      expect(await engine.describe({ workItemId: item.id })).toEqual(flagged);
      expect((await engine.holdsWhereTheyAre())((await storage.get({ orgId: ORG, id: item.id }))!)).toBe(true);

      // Back from the dispatcher engine, a later era doesn't count it.
      era = 'era-2';
      await expect(engine.adopt(card(item.id))).resolves.toBe(true);
    });

    it("leaves an earlier era's record in its era when an input changes nothing about it", async () => {
      let era = 'era-1';
      const { storage, engine, item } = await setup({ era: () => era });
      await movedByDispatcher(storage, item.id, 'planning', 'drag-1');
      await engine.adopt(card(item.id));

      era = 'era-2';
      // A move asked on a revision the card has left is refused, and the record stays as it was.
      const stale = { ...(await personMove(storage, item.id, 'execute', 'drag-2')()), expectedRevision: 0 };
      expect((await engine.requestMove(stale)).status).not.toBe('accepted');
      expect((await engine.holdsWhereTheyAre())((await storage.get({ orgId: ORG, id: item.id }))!)).toBe(false);
      await expect(engine.adopt(card(item.id))).resolves.toBe(true);
    });

    it('reads every card its runs hold where they are in one go', async () => {
      let era = 'era-1';
      const { storage, engine, item } = await setup({ era: () => era });
      await movedByDispatcher(storage, item.id, 'planning', 'drag-1');
      const read = vi.spyOn(engine.workflow, 'getWorkflowRunById');
      await expect(engine.holdsWhereTheyAre()).resolves.toBeTypeOf('function');
      const before = await engine.holdsWhereTheyAre();
      expect(before({ id: item.id, board: item.board, stages: ['planning'] })).toBe(false);

      await engine.adopt(card(item.id));
      read.mockClear();
      const listed = vi.spyOn(engine.workflow, 'listWorkflowRuns');
      const held = await engine.holdsWhereTheyAre();
      expect(read).not.toHaveBeenCalled();
      // One unpaged read: each page would cost a query and a count of every run.
      expect(listed.mock.calls).toEqual([[{ status: 'suspended' }]]);
      expect(held({ id: item.id, board: item.board, stages: ['planning'] })).toBe(true);
      // Moved on without this engine, or on another board's phase of the same name: not where its run holds it.
      expect(held({ id: item.id, board: item.board, stages: ['execute'] })).toBe(false);
      expect(held({ id: item.id, board: 'parked', stages: ['planning'] })).toBe(false);
      expect(held({ id: 'another-card', board: item.board, stages: ['planning'] })).toBe(false);

      era = 'era-2';
      const later = await engine.holdsWhereTheyAre();
      expect(later({ id: item.id, board: item.board, stages: ['planning'] })).toBe(false);
    });
  });
});
