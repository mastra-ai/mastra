import { RequestContext } from '@mastra/core/request-context';
import { describe, expect, it, vi } from 'vitest';

import type { BoardRegistry, BoardTransitionPolicy } from '../boards/index.js';
import { boardRegistryOf, defineBoard, workBoard } from '../boards/index.js';
import { PHASE_EXIT_METADATA_KEY } from '../boards/phase-automation.js';
import { compileStoredBoard } from '../boards/stored-board.js';
import {
  createPolicyTestRegistry,
  selfReviewWorkBoard,
  createTriageWorkRegistry,
  reportedReviewWorkBoard,
} from '../boards/test-utils.js';
import { FactoryWorkItemStateProcessor } from '../session/work-item-state-processor.js';
import { FactoryRunBindingRevokedError } from '../storage/domains/work-items/base.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { FactoryPhaseStateProcessor } from './processor.js';
import { ingestToolResult } from './test-utils.js';
import { createFactoryOutcomeTools } from './tools.js';

/** Work whose Review ends with factory_report_outcome, as boards without the review exit tool do. */
const reportedReview = new Map([['work', reportedReviewWorkBoard]]);
const PROJECT_ID = '11111111-2222-4333-8444-555555555555';

type ExecutableTool = {
  execute: (input: unknown, context: unknown) => Promise<unknown>;
  inputSchema: { safeParse: (input: unknown) => { success: boolean } };
  requireApproval: boolean;
};

function requestContext(
  overrides: Partial<{ orgId: string; projectId: string; threadId: string; resourceId: string }> = {},
) {
  const context = new RequestContext();
  context.set('user', { workosId: 'user-1', organizationId: overrides.orgId ?? 'org-1' });
  context.set('controller', {
    resourceId: overrides.resourceId ?? 'resource-1',
    threadId: overrides.threadId ?? 'thread-1',
    sessionId: overrides.resourceId ?? 'resource-1',
    session: { id: 'session-1', ownerId: 'code', modeId: 'build', modelId: 'openai/gpt-5.6-sol' },
    getState: () => ({ factoryProjectId: overrides.projectId ?? PROJECT_ID, thinkingLevel: 'high' }),
  });
  return context;
}

/** A session recreated after a server crash: coordinates intact, state empty. */
function crashResumedContext(
  setState: (updates: Record<string, unknown>) => Promise<void>,
  overrides: Partial<{ threadId: string; resourceId: string }> = {},
) {
  const context = new RequestContext();
  context.set('user', { workosId: 'user-1', organizationId: 'org-1' });
  context.set('controller', {
    resourceId: overrides.resourceId ?? 'resource-1',
    threadId: overrides.threadId ?? 'thread-1',
    sessionId: overrides.resourceId ?? 'resource-1',
    session: { id: 'session-1', ownerId: 'code', modeId: 'build' },
    getState: () => ({}),
    setState,
  });
  return context;
}

async function prepareBoundItem(
  storage: WorkItemsStorage,
  source: 'github-issue' | 'github-pr' | 'gitlab-pr' = 'github-issue',
  role: 'triage' | 'work' | 'plan' | 'review' = source.endsWith('-pr') ? 'review' : 'work',
) {
  return storage.prepareRunStart({
    orgId: 'org-1',
    userId: 'user-1',
    factoryProjectId: PROJECT_ID,
    workItem: {
      input: {
        externalSource: {
          integrationId: source.startsWith('gitlab-') ? 'gitlab' : 'github',
          type: source.endsWith('-pr') ? 'pull-request' : 'issue',
          externalId: `${source}:1`,
        },
        title: 'Factory item',
        stages: ['intake'],
        sessions: {},
        metadata: { authorTrusted: true },
      },
    },
    role,
    session: { sessionId: 'resource-1', branch: 'factory/item', threadId: 'thread-1' },
    resourceId: 'resource-1',
    kickoffKey: 'kickoff-1',
    kickoffMessage: null,
  });
}

async function execute(
  tool: ExecutableTool,
  context: RequestContext,
  input: unknown,
  toolCallId = 'tool-call-1',
  runId?: string,
) {
  return tool.execute(input, { requestContext: context, agent: { toolCallId, ...(runId ? { runId } : {}) } });
}

const HEAD_SHA = 'abc1234def000000000000000000000000000000';

/** Ends a self-review with factory_self_review, its result reaching the session's processor. */
async function selfReview(storage: WorkItemsStorage, boards: BoardRegistry, input: Record<string, unknown>) {
  const context = requestContext();
  const tools = await createFactoryOutcomeTools({ requestContext: context, storage, boards });
  const toolCallId = `self-review-${Math.random()}`;
  const result = await execute(tools.factory_self_review as ExecutableTool, context, input, toolCallId);
  await ingestToolResult({
    storage,
    boards,
    requestContext: context,
    toolCallId,
    toolName: 'factory_self_review',
    result,
  });
}

/** Puts the card in `stage`, the way a move the engine accepted leaves it. */
async function inPhase(storage: WorkItemsStorage, id: string, stage: string, board?: string) {
  await storage.update({
    orgId: 'org-1',
    id,
    userId: 'user-1',
    patch: { stages: [stage], ...(board ? { board } : {}) },
  });
}

describe('factory_report_outcome', () => {
  it('accepts repeated hosted reports after unrelated edits but rejects a foreign binding', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const { item, binding } = await prepareBoundItem(storage);
    await inPhase(storage, item.id, 'planning');
    const context = requestContext();
    const resolveBoundRun = vi.fn().mockResolvedValue({ binding, phase: 'planning' });
    const tool = (await createFactoryOutcomeTools({ requestContext: context, storage, resolveBoundRun }))
      .factory_report_outcome as ExecutableTool;
    await storage.update({ orgId: binding.orgId, id: item.id, userId: 'user-1', patch: { title: 'Edited' } });
    await execute(tool, context, { outcome: 'done', reason: 'Ready.' });
    await execute(tool, context, { outcome: 'rest', reason: 'Wait.' });
    expect((await storage.get({ orgId: binding.orgId, id: item.id }))?.metadata?.phaseOutcome).toMatchObject({
      outcome: 'rest',
      bindingId: binding.id,
    });
    resolveBoundRun.mockResolvedValue({ binding: { ...binding, id: 'foreign' }, phase: 'planning' });
    await expect(execute(tool, context, { outcome: 'done', reason: 'Ready.' })).rejects.toThrow('bound run and phase');
  });

  it('rejects a report when a replacement binding is installed immediately before the write', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const { item, binding } = await prepareBoundItem(storage);
    await inPhase(storage, item.id, 'planning');
    const context = requestContext();
    const tool = (
      await createFactoryOutcomeTools({
        requestContext: context,
        storage,
        resolveBoundRun: async () => ({ binding, phase: 'planning' }),
      })
    ).factory_report_outcome as ExecutableTool;
    const update = storage.update.bind(storage);
    vi.spyOn(storage, 'update').mockImplementationOnce(async input => {
      await storage.revokeRunBinding({
        orgId: binding.orgId,
        factoryProjectId: PROJECT_ID,
        bindingId: binding.id,
        revokedAt: new Date(),
      });
      const replacement = await storage.prepareRunStart({
        orgId: binding.orgId,
        userId: 'user-1',
        factoryProjectId: PROJECT_ID,
        workItem: { id: item.id, input: { title: item.title, stages: ['planning'], sessions: {}, metadata: {} } },
        role: 'work',
        session: { sessionId: 'resource-2', branch: 'factory/item', threadId: 'thread-2' },
        resourceId: 'resource-2',
        kickoffKey: 'kickoff-2',
        kickoffMessage: null,
      });
      expect(replacement.binding).toMatchObject({ status: 'active', workItemId: item.id });
      expect(replacement.binding.id).not.toBe(binding.id);
      // Model the card read seeing the replacement's revision after binding resolution.
      return update({ ...input, expectedRevision: replacement.item.revision });
    });

    await expect(execute(tool, context, { outcome: 'done', reason: 'Ready.' })).rejects.toThrow(
      FactoryRunBindingRevokedError,
    );
    expect((await storage.get({ orgId: binding.orgId, id: item.id }))?.metadata?.phaseOutcome).toBeUndefined();
  });

  it('records one of the outcomes of the phase the card is in, and moves nothing', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepareBoundItem(storage);
    await inPhase(storage, prepared.item.id, 'planning');
    const context = requestContext();
    const tool = (await createFactoryOutcomeTools({ requestContext: context, storage }))
      .factory_report_outcome as ExecutableTool & { description: string };
    expect(tool.description).toContain('factory-phase signal');
    expect(tool.description).toContain('you never move the card yourself');

    await expect(execute(tool, context, { outcome: 'done', reason: 'Nothing to build.' }, 'report-1')).resolves.toEqual(
      {
        status: 'reported',
        outcome: 'done',
        label: 'Already done; nothing to build',
        to: 'Done',
        note: 'Factory moves the card once this run ends. Finish your reply, then stop.',
      },
    );
    const reported = (await storage.get({ orgId: 'org-1', id: prepared.item.id }))!;
    expect(reported.stages).toEqual(['planning']);
    expect(reported.metadata?.phaseOutcome).toEqual({
      phase: 'planning',
      outcome: 'done',
      to: 'done',
      reason: 'Nothing to build.',
      source: 'reported',
      at: expect.any(String),
      bindingId: prepared.binding.id,
    });

    // Reporting again before the run ends changes the outcome.
    await execute(tool, context, { outcome: 'rest', reason: 'Needs a maintainer.' }, 'report-2');
    expect((await storage.get({ orgId: 'org-1', id: prepared.item.id }))!.metadata?.phaseOutcome).toMatchObject({
      outcome: 'rest',
      to: 'intake',
    });

    await expect(execute(tool, context, { outcome: 'ship', reason: 'Ship it.' }, 'report-3')).rejects.toThrow(
      'Planning has no outcome "ship"; report one of: advance, rest, done, cancel.',
    );

    // The outcome an approved plan reports comes only from submit_plan, Planning's exit tool.
    await expect(
      execute(tool, context, { outcome: 'advance', reason: 'The plan is approved.' }, 'report-4'),
    ).rejects.toThrow('Planning reports advance only through submit_plan; call it to finish this phase.');
    expect((await storage.get({ orgId: 'org-1', id: prepared.item.id }))!.metadata?.phaseOutcome).toMatchObject({
      outcome: 'rest',
    });
  });

  it("waits for an exit tool's approval before taking an outcome its approval maps to none", async () => {
    // A stored board can name an exit tool and leave the approval's outcome open, as before exit
    // tools mapped one: the session reports it, but only once the tool approved.
    const planning = compileStoredBoard({
      key: 'work',
      name: 'Work',
      phases: [
        { key: 'intake', name: 'Intake', kind: 'resting', nextPhases: ['planning'] },
        {
          key: 'planning',
          name: 'Planning',
          kind: 'working',
          runner: { context: 'work' },
          exitTool: { id: 'submit_plan' },
          nextPhases: ['execute', 'research', 'intake'],
        },
        { key: 'execute', name: 'Execute', kind: 'working', runner: { context: 'work' } },
        { key: 'research', name: 'Research', kind: 'working', runner: { context: 'work' } },
        { key: 'done', name: 'Done', kind: 'terminal' },
      ],
    });
    const storage = (await createFactoryStorageForTests()).workItems;
    const { item } = await prepareBoundItem(storage);
    await inPhase(storage, item.id, 'planning');
    const context = requestContext();
    const tool = (
      await createFactoryOutcomeTools({ requestContext: context, storage, boards: new Map([['work', planning]]) })
    ).factory_report_outcome as ExecutableTool;

    await expect(execute(tool, context, { outcome: 'execute', reason: 'Planned.' }, 'report-1')).rejects.toThrow(
      'Planning ends with submit_plan: its call reports the outcome, or approves so you report one here.',
    );

    await storage.update({
      orgId: 'org-1',
      id: item.id,
      userId: 'user-1',
      patch: {
        metadata: {
          [PHASE_EXIT_METADATA_KEY]: {
            phase: 'planning',
            tool: 'submit_plan',
            toolCallId: 'plan-1',
            at: new Date().toISOString(),
          },
        },
      },
    });
    await execute(tool, context, { outcome: 'research', reason: 'Needs research first.' }, 'report-2');
    expect((await storage.get({ orgId: 'org-1', id: item.id }))!.metadata?.phaseOutcome).toMatchObject({
      outcome: 'research',
      to: 'research',
    });
  });

  describe('records the commit and counts the outcome', () => {
    const SESSION_HEAD = 'ABCDEF0123456789ABCDEF0123456789ABCDEF01';
    const PULL_REQUEST_HEAD = '1234567890abcdef1234567890abcdef12345678';

    async function tool(storage: WorkItemsStorage, boards?: Parameters<typeof createFactoryOutcomeTools>[0]['boards']) {
      const context = requestContext();
      const outcomes = await createFactoryOutcomeTools({ requestContext: context, storage, boards });
      return {
        report: (input: Record<string, unknown>, call: string) =>
          execute(outcomes.factory_report_outcome as ExecutableTool, context, input, call),
      };
    }

    const card = async (storage: WorkItemsStorage, id: string) => (await storage.get({ orgId: 'org-1', id }))!;

    it('takes the commit the session names on a card without a change request, and counts each visit once', async () => {
      const storage = (await createFactoryStorageForTests()).workItems;
      const { item } = await prepareBoundItem(storage);
      await inPhase(storage, item.id, 'planning');
      const { report } = await tool(storage);

      await report({ outcome: 'done', reason: 'Planned.', headSha: SESSION_HEAD }, 'report-1');
      expect((await card(storage, item.id)).metadata).toMatchObject({
        phaseOutcome: { outcome: 'done', headSha: SESSION_HEAD.toLowerCase() },
        outcomeCounts: { planning: { done: 1 } },
      });
      expect((await card(storage, item.id)).metadata?.phaseOutcome).not.toHaveProperty('changeRequestNumber');

      // Reporting again in the same visit replaces the report; it still counts once.
      await report({ outcome: 'rest', reason: 'Needs a maintainer.' }, 'report-2');
      const replaced = await card(storage, item.id);
      expect(replaced.metadata?.outcomeCounts).toEqual({ planning: { rest: 1 } });
      expect(replaced.metadata?.phaseOutcome).not.toHaveProperty('headSha');

      // A later visit to the phase counts again, next to what earlier visits counted.
      await inPhase(storage, item.id, 'intake');
      await inPhase(storage, item.id, 'planning');
      await report({ outcome: 'done', reason: 'Planned again.' }, 'report-3');
      expect((await card(storage, item.id)).metadata?.outcomeCounts).toEqual({ planning: { rest: 1, done: 1 } });
    });

    it('records the commit a pull request review covered, and makes the review name it', async () => {
      const storage = (await createFactoryStorageForTests()).workItems;
      const { item } = await prepareBoundItem(storage, 'github-pr');
      await storage.update({
        orgId: 'org-1',
        id: item.id,
        userId: 'user-1',
        patch: {
          stages: ['pr-review'],
          metadata: { githubPullRequestNumber: 34, pullRequestHeadSha: PULL_REQUEST_HEAD.toUpperCase() },
        },
      });
      const { report } = await tool(storage, reportedReview);

      // A push landed while the review ran: the record names the commit the reviewer checked.
      await report({ outcome: 'approve', reason: 'Reviewed.', headSha: SESSION_HEAD }, 'report-1');
      expect((await card(storage, item.id)).metadata).toMatchObject({
        phaseOutcome: {
          phase: 'pr-review',
          outcome: 'approve',
          headSha: SESSION_HEAD.toLowerCase(),
          changeRequestNumber: 34,
        },
        outcomeCounts: { 'pr-review': { approve: 1 } },
      });

      // Without the head it checked, a review could pass a push it never saw for reviewed.
      await expect(report({ outcome: 'approve', reason: 'Reviewed.' }, 'report-2')).rejects.toThrow(
        /Report headSha, the full SHA of the change request head you reviewed/,
      );
      expect((await card(storage, item.id)).metadata).toMatchObject({
        phaseOutcome: { headSha: SESSION_HEAD.toLowerCase() },
      });
    });

    it("records any other phase on a card with a change request at the request's synced head", async () => {
      const storage = (await createFactoryStorageForTests()).workItems;
      const { item } = await prepareBoundItem(storage, 'github-pr', 'work');
      await storage.update({
        orgId: 'org-1',
        id: item.id,
        userId: 'user-1',
        patch: {
          stages: ['execute'],
          metadata: { githubPullRequestNumber: 34, pullRequestHeadSha: PULL_REQUEST_HEAD.toUpperCase() },
        },
      });
      const { report } = await tool(storage);

      await report({ outcome: 'review', reason: 'Built.' }, 'report-1');
      expect((await card(storage, item.id)).metadata).toMatchObject({
        phaseOutcome: { phase: 'execute', outcome: 'review', headSha: PULL_REQUEST_HEAD, changeRequestNumber: 34 },
      });
    });

    it('carries the self-review rounds of the current set into the counts of a card that has none', async () => {
      const boards = boardRegistryOf([selfReviewWorkBoard]);
      for (const [rounds, counts] of [
        [2, { review: { 'request-changes': 2, park: 1 } }],
        // The third round parked the card and began a new set.
        [3, { review: { park: 1 } }],
        [4, { review: { 'request-changes': 1, park: 1 } }],
      ] as const) {
        const storage = (await createFactoryStorageForTests()).workItems;
        const { item } = await prepareBoundItem(storage, 'github-issue', 'review');
        await storage.update({
          orgId: 'org-1',
          id: item.id,
          userId: 'user-1',
          patch: { stages: ['review'], metadata: { selfReviewRounds: rounds } },
        });
        await selfReview(storage, boards, { outcome: 'park', headSha: HEAD_SHA, reason: 'A person decides.' });

        expect((await card(storage, item.id)).metadata?.outcomeCounts, `${rounds} rounds`).toEqual(counts);
      }
    });

    it('turns down a commit that is not a full SHA', async () => {
      const storage = (await createFactoryStorageForTests()).workItems;
      const { item } = await prepareBoundItem(storage);
      await inPhase(storage, item.id, 'planning');
      const { report } = await tool(storage);

      await expect(
        report({ outcome: 'done', reason: 'Planned.', headSha: 'abc1234' }, 'report-1'),
      ).resolves.toMatchObject({
        error: true,
      });
      expect((await card(storage, item.id)).metadata).not.toHaveProperty('phaseOutcome');
    });
  });

  it('offers one outcome per next phase on a board that declares none, and follows live role rotations', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const board = defineBoard({
      id: 'release',
      name: 'Release',
      initialPhase: 'queued',
      phases: {
        queued: { name: 'Queued', kind: 'resting', nextPhases: ['preparing'] },
        preparing: {
          name: 'Preparing',
          kind: 'working',
          runner: { context: 'triage' },
          nextPhases: ['shipping', 'queued'],
        },
        shipping: {
          name: 'Shipping',
          kind: 'working',
          runner: { context: 'release-publisher' },
          nextPhases: ['shipped'],
        },
        shipped: { name: 'Shipped', kind: 'terminal' },
      },
    });
    const boards = boardRegistryOf([board]);
    const prepared = await storage.prepareRunStart({
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: PROJECT_ID,
      workItem: {
        input: {
          board: 'release',
          title: 'Release',
          stages: ['preparing'],
          externalSource: { integrationId: 'github', type: 'issue', externalId: 'release:1' },
          metadata: { authorTrusted: true },
        },
      },
      role: 'triage',
      session: { sessionId: 'resource-1', branch: 'release', threadId: 'thread-1' },
      resourceId: 'resource-1',
      kickoffKey: 'release-1',
      kickoffMessage: null,
    });
    const context = requestContext();
    const tool = (await createFactoryOutcomeTools({ requestContext: context, storage, boards }))
      .factory_report_outcome as ExecutableTool;

    await expect(execute(tool, context, { outcome: 'shipped', reason: 'Skip.' }, 'skip')).rejects.toThrow(
      'Preparing has no outcome "shipped"; report one of: shipping, queued.',
    );
    await expect(execute(tool, context, { outcome: 'shipping', reason: 'Ready.' }, 'ready')).resolves.toMatchObject({
      outcome: 'shipping',
      label: 'Shipping',
      to: 'Shipping',
    });

    // The card moved on and the publisher took its turn in the same session: the same tool reports for it.
    await inPhase(storage, prepared.item.id, 'shipping');
    const rotated = await storage.prepareRunStart({
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: PROJECT_ID,
      workItem: { id: prepared.item.id, input: { title: 'Release', board: 'release', stages: ['shipping'] } },
      role: 'release-publisher',
      session: { sessionId: 'resource-1', branch: 'release', threadId: 'thread-1' },
      resourceId: 'resource-1',
      kickoffKey: 'release-2',
      kickoffMessage: null,
    });
    expect(rotated.binding.id).not.toBe(prepared.binding.id);
    await execute(tool, context, { outcome: 'shipped', reason: 'Published.' }, 'published');
    expect((await storage.get({ orgId: 'org-1', id: prepared.item.id }))!.metadata?.phaseOutcome).toMatchObject({
      phase: 'shipping',
      outcome: 'shipped',
      bindingId: rotated.binding.id,
    });
  });

  it('refuses a report from a session that does not work the card in its current phase', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepareBoundItem(storage);
    const context = requestContext();
    const tool = (await createFactoryOutcomeTools({ requestContext: context, storage }))
      .factory_report_outcome as ExecutableTool;

    // Intake rests: a person moves the card on from there.
    await expect(execute(tool, context, { outcome: 'planning', reason: 'Ready.' })).rejects.toThrow(
      'This session does not work the card in its current phase (intake), so it has no outcome to report.',
    );
    // Review is worked by the review context, not by this builder.
    await inPhase(storage, prepared.item.id, 'pr-review');
    await expect(execute(tool, context, { outcome: 'done', reason: 'Merged.' })).rejects.toThrow(
      'does not work the card in its current phase (pr-review)',
    );
    expect((await storage.get({ orgId: 'org-1', id: prepared.item.id }))!.metadata).not.toHaveProperty('phaseOutcome');
  });

  it('records the outcome on the card as it is now when another write lands first', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepareBoundItem(storage);
    await inPhase(storage, prepared.item.id, 'execute');
    const context = requestContext();
    const tool = (await createFactoryOutcomeTools({ requestContext: context, storage }))
      .factory_report_outcome as ExecutableTool;
    const update = storage.update.bind(storage);
    let raced = false;
    vi.spyOn(storage, 'update').mockImplementation(async args => {
      if (!raced && args.patch.metadata && 'phaseOutcome' in args.patch.metadata) {
        raced = true;
        await update({
          orgId: 'org-1',
          id: prepared.item.id,
          userId: 'webhook',
          patch: { metadata: { lastWebhookAt: '2026-11-24T10:00:00.000Z' } },
        });
      }
      return update(args);
    });

    await execute(tool, context, { outcome: 'review', reason: 'Change request opened.' });

    expect(raced).toBe(true);
    expect((await storage.get({ orgId: 'org-1', id: prepared.item.id }))!.metadata).toMatchObject({
      lastWebhookAt: '2026-11-24T10:00:00.000Z',
      phaseOutcome: { phase: 'execute', outcome: 'review', to: 'pr-review' },
    });
  });

  it('is exposed only for the exact active tenant/thread/resource/session binding', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepareBoundItem(storage);
    await storage.upsert({
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: PROJECT_ID,
      input: {
        externalSource: { integrationId: 'github', type: 'pull-request', externalId: 'github-pr:99' },
        parentWorkItemId: prepared.item.id,
        title: 'Linked review',
        stages: ['intake'],
        sessions: {},
        metadata: {},
      },
    });

    await expect(createFactoryOutcomeTools({ requestContext: requestContext(), storage })).resolves.toHaveProperty(
      'factory_report_outcome',
    );
    for (const other of [{ threadId: 'other-thread' }, { resourceId: 'other-resource' }, { orgId: 'other-org' }]) {
      await expect(createFactoryOutcomeTools({ requestContext: requestContext(other), storage })).resolves.toEqual({});
    }
  });

  it('reports without asking: a report moves nothing until the board engine accepts it', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepareBoundItem(storage);
    const tools = await createFactoryOutcomeTools({ requestContext: requestContext(), storage });
    expect((tools.factory_report_outcome as ExecutableTool).requireApproval).toBe(false);
  });

  it('rechecks authority at execution and rejects revoked or replaced bindings', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepareBoundItem(storage);
    await inPhase(storage, prepared.item.id, 'planning');
    const context = requestContext();
    const tool = (await createFactoryOutcomeTools({ requestContext: context, storage }))
      .factory_report_outcome as ExecutableTool;
    await expect(
      execute(tool, requestContext({ threadId: 'other-thread' }), { outcome: 'done', reason: 'Continue.' }),
    ).rejects.toThrow(/binding is unavailable, revoked, or no longer matches/);

    await storage.revokeRunBinding({
      orgId: 'org-1',
      factoryProjectId: PROJECT_ID,
      bindingId: prepared.binding.id,
      revokedAt: new Date(),
    });

    await expect(execute(tool, context, { outcome: 'done', reason: 'Continue.' })).rejects.toThrow(
      /binding is unavailable, revoked, or no longer matches/,
    );
  });

  it('offers a retired-session tool that fails loudly when the bound item reached a terminal stage', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepareBoundItem(storage);
    // The item settles at a terminal stage, then terminal cleanup revokes the seat.
    await storage.commitTransition({
      orgId: 'org-1',
      factoryProjectId: PROJECT_ID,
      workItemId: prepared.item.id,
      expectedRevision: prepared.item.revision,
      destinationStage: 'done',
      actorId: 'user-1',
      ingress: { identity: 'external-close', transitionId: 'external-close' },
      causalChain: [],
      evaluation: { outcome: 'accepted', decisions: [] },
    });
    await storage.revokeRunBinding({
      orgId: 'org-1',
      factoryProjectId: PROJECT_ID,
      bindingId: prepared.binding.id,
      revokedAt: new Date(),
    });

    const tools = await createFactoryOutcomeTools({
      requestContext: requestContext(),
      storage,
      boards: createTriageWorkRegistry(),
    });
    const tool = tools.factory_report_outcome as ExecutableTool;
    expect(tool).toBeDefined();
    expect(tool.requireApproval).toBe(false);
    await expect(execute(tool, requestContext(), { outcome: 'done', reason: 'Continue.' })).rejects.toThrow(/retired/i);
  });

  it('offers no tool when a revoked binding belongs to an item still in flight', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepareBoundItem(storage);
    // Binding revoked while the item stays in a working/resting lane (e.g. a peer
    // role took over on another session): not a retirement, so no tool.
    await storage.revokeRunBinding({
      orgId: 'org-1',
      factoryProjectId: PROJECT_ID,
      bindingId: prepared.binding.id,
      revokedAt: new Date(),
    });

    await expect(
      createFactoryOutcomeTools({ requestContext: requestContext(), storage, boards: createTriageWorkRegistry() }),
    ).resolves.toEqual({});
  });

  it('rejects a session that has been re-pointed at a different work item', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepareBoundItem(storage);
    await inPhase(storage, prepared.item.id, 'planning');
    const context = requestContext();
    const tool = (await createFactoryOutcomeTools({ requestContext: context, storage }))
      .factory_report_outcome as ExecutableTool;

    const other = await storage.prepareRunStart({
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: PROJECT_ID,
      workItem: {
        input: {
          externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:2' },
          title: 'A different item',
          stages: ['planning'],
          sessions: {},
          metadata: {},
        },
      },
      role: 'work',
      session: { sessionId: 'resource-1', branch: 'factory/other', threadId: 'thread-1' },
      resourceId: 'resource-1',
      kickoffKey: 'kickoff-3',
      kickoffMessage: null,
    });

    await expect(execute(tool, context, { outcome: 'done', reason: 'Continue.' })).rejects.toThrow(
      /binding is unavailable, revoked, or no longer matches/,
    );
    expect((await storage.get({ orgId: 'org-1', id: other.item.id }))!.metadata).not.toHaveProperty('phaseOutcome');
  });

  describe('review outcomes', () => {
    // Work's seed has no self-review phase; a project stored before still holds one.
    const olderWork = new Map([['work', selfReviewWorkBoard]]);
    const HEAD = 'abc1234def000000000000000000000000000000';

    async function selfReviewingItem(storage: WorkItemsStorage, metadata: Record<string, unknown> = {}) {
      const prepared = await prepareBoundItem(storage, 'github-issue', 'review');
      await storage.update({
        orgId: 'org-1',
        id: prepared.item.id,
        userId: 'user-1',
        patch: { stages: ['review'], metadata: { authorTrusted: true, ...metadata } },
      });
      return prepared.item.id;
    }

    async function reviewingItem(storage: WorkItemsStorage, metadata: Record<string, unknown> = {}) {
      const prepared = await prepareBoundItem(storage, 'github-pr');
      await storage.update({
        orgId: 'org-1',
        id: prepared.item.id,
        userId: 'user-1',
        patch: {
          stages: ['pr-review'],
          metadata: { authorTrusted: true, factoryAuthored: true, githubPullRequestNumber: 34, ...metadata },
        },
      });
      return prepared.item.id;
    }

    it.each(['approve', 'request-changes', 'park'] as const)(
      "refuses a self-review %s in words: the self-review's exit tool names its outcome",
      async outcome => {
        const storage = (await createFactoryStorageForTests()).workItems;
        const id = await selfReviewingItem(storage);
        const context = requestContext();
        const tools = await createFactoryOutcomeTools({ requestContext: context, storage, boards: olderWork });

        await expect(
          execute(tools.factory_report_outcome as ExecutableTool, context, {
            outcome,
            reason: 'Result: done',
            headSha: HEAD,
          }),
        ).rejects.toThrow(
          'Review ends with factory_self_review: its call reports the outcome, or approves so you report one here.',
        );
        expect((await storage.get({ orgId: 'org-1', id }))!.metadata?.phaseOutcome).toBeUndefined();
      },
    );

    it('records a self-review park with the commit it covers, and leaves the move to the end of the run', async () => {
      const storage = (await createFactoryStorageForTests()).workItems;
      const id = await selfReviewingItem(storage);

      await selfReview(storage, boardRegistryOf([selfReviewWorkBoard]), {
        outcome: 'park',
        reason: 'Result: done',
        details: '| Check | Result |\n| --- | --- |',
        headSha: HEAD.toUpperCase(),
      });

      const item = (await storage.get({ orgId: 'org-1', id }))!;
      expect(item.stages).toEqual(['review']);
      expect(item.metadata?.phaseOutcome).toMatchObject({
        phase: 'review',
        outcome: 'park',
        to: 'intake',
        headSha: HEAD,
      });
      expect(item.metadata?.outcomeRecords).toMatchObject({
        review: {
          outcome: 'park',
          to: 'intake',
          context: 'review',
          sentBack: false,
          headSha: HEAD,
          details: '| Check | Result |\n| --- | --- |',
        },
      });
      expect(item.metadata?.outcomeCounts).toEqual({ review: { park: 1 } });
    });

    it('counts each round of requested changes, which the self-review skill reads to park the card', async () => {
      const storage = (await createFactoryStorageForTests()).workItems;
      const id = await selfReviewingItem(storage, { outcomeCounts: { review: { 'request-changes': 2 } } });

      await selfReview(storage, boardRegistryOf([selfReviewWorkBoard]), {
        outcome: 'park',
        reason: 'Self-review requested changes three times.',
        headSha: HEAD,
      });

      const item = (await storage.get({ orgId: 'org-1', id }))!;
      expect(item.metadata?.outcomeCounts).toEqual({ review: { 'request-changes': 2, park: 1 } });
      expect(item.metadata?.phaseOutcome).toMatchObject({ outcome: 'park', to: 'intake' });
    });

    describe("follows the card's phase, not the session's role", () => {
      it('lets the session reviewing the card in PR review report, not its builder', async () => {
        const reviewer = (await createFactoryStorageForTests()).workItems;
        await reviewingItem(reviewer);
        const reviewing = requestContext();
        const reviewerTool = (
          await createFactoryOutcomeTools({ requestContext: reviewing, storage: reviewer, boards: reportedReview })
        ).factory_report_outcome as ExecutableTool;
        await expect(
          execute(reviewerTool, reviewing, { outcome: 'approve', reason: 'Looks good.', headSha: HEAD }),
        ).resolves.toMatchObject({ status: 'reported', outcome: 'approve' });

        const builder = (await createFactoryStorageForTests()).workItems;
        const prepared = await prepareBoundItem(builder, 'github-pr', 'work');
        await inPhase(builder, prepared.item.id, 'pr-review');
        const building = requestContext();
        const builderTool = (
          await createFactoryOutcomeTools({ requestContext: building, storage: builder, boards: reportedReview })
        ).factory_report_outcome as ExecutableTool;
        await expect(execute(builderTool, building, { outcome: 'approve', reason: 'Mine.' })).rejects.toThrow(
          'does not work the card in its current phase (pr-review)',
        );
      });

      it('refuses a review outcome when the card moved between building the tools and the call', async () => {
        const storage = (await createFactoryStorageForTests()).workItems;
        const id = await reviewingItem(storage);
        const context = requestContext();
        const tools = await createFactoryOutcomeTools({ requestContext: context, storage });
        await inPhase(storage, id, 'intake');

        await expect(
          execute(tools.factory_report_outcome as ExecutableTool, context, { outcome: 'approve', reason: 'Late.' }),
        ).rejects.toThrow('does not work the card in its current phase (intake)');
        expect((await storage.get({ orgId: 'org-1', id }))?.metadata).not.toHaveProperty('outcomeRecords');
      });

      it("offers a custom review phase's own outcomes, whatever its keys", async () => {
        const board = defineBoard({
          id: 'release',
          name: 'Release',
          initialPhase: 'queued',
          phases: {
            queued: { name: 'Queued', kind: 'resting', nextPhases: ['checking'] },
            checking: {
              name: 'Checking',
              kind: 'working',
              runner: { context: 'review' },
              nextPhases: ['queued', 'shipped'],
              outcomes: [
                { key: 'fix', label: 'Needs fixes', to: 'queued' },
                { key: 'ship', label: 'Ship it', to: 'shipped' },
              ],
            },
            shipped: { name: 'Shipped', kind: 'terminal' },
          },
        });
        const boards = boardRegistryOf([board]);
        const storage = (await createFactoryStorageForTests()).workItems;
        const prepared = await storage.prepareRunStart({
          orgId: 'org-1',
          userId: 'user-1',
          factoryProjectId: PROJECT_ID,
          workItem: {
            input: {
              board: 'release',
              title: 'Release',
              stages: ['checking'],
              externalSource: { integrationId: 'github', type: 'issue', externalId: 'release:1' },
              metadata: { authorTrusted: true },
            },
          },
          role: 'review',
          session: { sessionId: 'resource-1', branch: 'release', threadId: 'thread-1' },
          resourceId: 'resource-1',
          kickoffKey: 'release-1',
          kickoffMessage: null,
        });
        const context = requestContext();
        const tool = (await createFactoryOutcomeTools({ requestContext: context, storage, boards }))
          .factory_report_outcome as ExecutableTool;

        await expect(execute(tool, context, { outcome: 'approve', reason: 'Fine.' })).rejects.toThrow(
          'Checking has no outcome "approve"; report one of: fix, ship.',
        );
        await execute(tool, context, { outcome: 'ship', reason: 'Fine.', headSha: HEAD });
        expect((await storage.get({ orgId: 'org-1', id: prepared.item.id }))!.metadata?.outcomeRecords).toMatchObject({
          checking: { outcome: 'ship', label: 'Ship it', to: 'shipped', headSha: HEAD },
        });
      });
    });

    it('records requested changes on a card in PR review, which stays there', async () => {
      const storage = (await createFactoryStorageForTests()).workItems;
      const id = await reviewingItem(storage, { pullRequestHeadSha: HEAD.toUpperCase() });
      const context = requestContext();
      const tools = await createFactoryOutcomeTools({ requestContext: context, storage, boards: reportedReview });

      await expect(
        execute(tools.factory_report_outcome as ExecutableTool, context, {
          outcome: 'request-changes',
          reason: 'Needs work.',
          headSha: HEAD,
        }),
      ).resolves.toMatchObject({ status: 'reported', note: expect.stringContaining('stays in this phase') });

      const item = await storage.get({ orgId: 'org-1', id });
      expect(item?.stages).toEqual(['pr-review']);
      expect(item?.metadata?.outcomeRecords).toMatchObject({
        'pr-review': {
          outcome: 'request-changes',
          label: 'Changes requested',
          sentBack: true,
          headSha: HEAD,
          changeRequestNumber: 34,
        },
      });
    });

    it.each([
      ['request-changes', true],
      ['approve', false],
    ] as const)(
      'copies a %s review onto the Work item that authored the pull request, naming the pull request',
      async (outcome, sentBack) => {
        const storage = (await createFactoryStorageForTests()).workItems;
        const id = await reviewingItem(storage, { pullRequestHeadSha: HEAD });
        const parent = await storage.upsert({
          orgId: 'org-1',
          userId: 'user-1',
          factoryProjectId: PROJECT_ID,
          input: { board: 'work', title: 'Authoring work', stages: ['review'], metadata: { note: 'kept' } },
        });
        await storage.update({ orgId: 'org-1', id, userId: 'user-1', patch: { parentWorkItemId: parent.item.id } });
        const context = requestContext();
        const tools = await createFactoryOutcomeTools({ requestContext: context, storage, boards: reportedReview });

        await execute(tools.factory_report_outcome as ExecutableTool, context, {
          outcome,
          reason: 'Reviewed.',
          headSha: HEAD,
        });

        const work = await storage.get({ orgId: 'org-1', id: parent.item.id });
        expect(work?.stages).toEqual(['review']);
        expect(work?.metadata).toMatchObject({
          note: 'kept',
          outcomeRecords: { 'pr-review': { outcome, sentBack, headSha: HEAD, changeRequestNumber: 34 } },
        });
        // A pull request review is not a self-review: it counts nothing on the authoring card.
        expect(work?.metadata).not.toHaveProperty('outcomeCounts');
      },
    );

    it('takes a commit only as a full SHA, and cuts details at their limit', async () => {
      const storage = (await createFactoryStorageForTests()).workItems;
      await selfReviewingItem(storage);
      const schema = (
        (await createFactoryOutcomeTools({ requestContext: requestContext(), storage, boards: olderWork }))
          .factory_report_outcome as ExecutableTool
      ).inputSchema;

      expect(schema.safeParse({ outcome: 'approve', reason: 'Fine.', headSha: HEAD }).success).toBe(true);
      expect(schema.safeParse({ outcome: 'approve', reason: 'Fine.', headSha: 'HEAD; rm' }).success).toBe(false);
      expect(schema.safeParse({ outcome: 'approve', reason: 'Fine.', headSha: 'abc1234' }).success).toBe(false);
      // Overlong details are cut rather than refused, so a model never loops on a rejected report.
      const parsed = schema.safeParse({ outcome: 'approve', reason: 'Fine.', details: 'x'.repeat(20_001) });
      expect(parsed.success && (parsed.data as { details: string }).details).toHaveLength(20_000);
    });
  });

  it('keeps untrustedCheckout on recovered review bindings when enrichment lookups fail', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepareBoundItem(storage, 'github-pr');
    const setState = vi.fn(async () => {});
    vi.spyOn(storage, 'get').mockRejectedValue(new Error('transient storage outage'));

    const tools = await createFactoryOutcomeTools({
      requestContext: crashResumedContext(setState),
      storage,
      sessions: { getBySessionId: vi.fn(async () => Promise.reject(new Error('sessions down'))) },
    });

    expect(tools).toHaveProperty('factory_report_outcome');
    expect(setState).toHaveBeenCalledWith({
      factoryProjectId: PROJECT_ID,
      factoryOrgId: 'org-1',
      untrustedCheckout: true,
    });
  });

  it('keeps untrustedCheckout when only the session lookup fails during enrichment', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepareBoundItem(storage, 'github-pr');
    const setState = vi.fn(async () => {});
    const getBySessionId = vi.fn(async () => Promise.reject(new Error('sessions down')));

    const tools = await createFactoryOutcomeTools({
      requestContext: crashResumedContext(setState),
      storage,
      sessions: { getBySessionId },
    });

    expect(tools).toHaveProperty('factory_report_outcome');
    expect(getBySessionId).toHaveBeenCalled();
    expect(setState).toHaveBeenCalledWith({
      factoryProjectId: PROJECT_ID,
      factoryOrgId: 'org-1',
      untrustedCheckout: true,
    });
  });

  it('recovers a work binding without marking the checkout untrusted', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepareBoundItem(storage);
    const setState = vi.fn(async () => {});

    const tools = await createFactoryOutcomeTools({
      requestContext: crashResumedContext(setState),
      storage,
    });

    expect(tools).toHaveProperty('factory_report_outcome');
    expect(setState).toHaveBeenCalledWith({
      factoryProjectId: PROJECT_ID,
      factoryOrgId: 'org-1',
      untrustedCheckout: false,
    });
  });

  it('exposes nothing on crash-resume when no active binding matches the thread', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepareBoundItem(storage);
    const setState = vi.fn(async () => {});

    await expect(
      createFactoryOutcomeTools({
        requestContext: crashResumedContext(setState, { threadId: 'other-thread' }),
        storage,
      }),
    ).resolves.toEqual({});
    expect(setState).not.toHaveBeenCalled();
  });

  it('never authorizes on crash-resume when bindings are ambiguous across factory projects', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepareBoundItem(storage);
    await storage.prepareRunStart({
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: '99999999-8888-4777-8666-555555555555',
      workItem: {
        input: {
          externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:2' },
          title: 'Second project item',
          stages: ['intake'],
          sessions: {},
          metadata: {},
        },
      },
      role: 'work',
      session: { sessionId: 'resource-1', branch: 'factory/item', threadId: 'thread-1' },
      resourceId: 'resource-1',
      kickoffKey: 'kickoff-2',
      kickoffMessage: null,
    });

    await expect(
      createFactoryOutcomeTools({
        requestContext: crashResumedContext(vi.fn(async () => {})),
        storage,
      }),
    ).resolves.toEqual({});
  });

  it('bounds outcome and reason at the schema boundary', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepareBoundItem(storage);
    const tools = await createFactoryOutcomeTools({ requestContext: requestContext(), storage });
    const schema = (tools.factory_report_outcome as ExecutableTool).inputSchema;

    expect(schema.safeParse({ outcome: 'advance', reason: 'Ready.' }).success).toBe(true);
    for (const outcome of ['', ' advance', 'advance ', 'bad/outcome', 'x'.repeat(129)]) {
      expect(schema.safeParse({ outcome, reason: 'Ready.' }).success).toBe(false);
    }
    // A session names an outcome, never a card or a phase.
    expect(schema.safeParse({ outcome: 'advance', reason: 'Ready.', workItemId: 'forged' }).success).toBe(false);
    expect(schema.safeParse({ outcome: 'advance', reason: 'Ready.', stage: 'done' }).success).toBe(false);
    expect(schema.safeParse({ outcome: 'advance', reason: '   ' }).success).toBe(false);
  });

  it('accepts and clamps an overlong reason instead of rejecting it', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepareBoundItem(storage);
    const tools = await createFactoryOutcomeTools({ requestContext: requestContext(), storage });
    const schema = (tools.factory_report_outcome as ExecutableTool).inputSchema;

    const overlong = schema.safeParse({ outcome: 'advance', reason: 'x'.repeat(1_792) }) as {
      success: boolean;
      data?: { reason: string };
    };
    expect(overlong.success).toBe(true);
    expect(overlong.data?.reason).toHaveLength(1_000);
    expect(overlong.data?.reason.endsWith('…')).toBe(true);

    const exact = schema.safeParse({ outcome: 'advance', reason: 'y'.repeat(1_000) }) as {
      success: boolean;
      data?: { reason: string };
    };
    expect(exact.success).toBe(true);
    expect(exact.data?.reason).toBe('y'.repeat(1_000));
  });
});

describe('an outcome reported again by the run that reported it', () => {
  const HANDOFF = 'Run the migration before the tests.';

  /** A bound card in `stage`, its report tool, and the signals the session's next step would be sent. */
  async function session(stage: string, role: 'work' | 'review', source?: 'github-pr') {
    const storage = (await createFactoryStorageForTests()).workItems;
    const { item } = await prepareBoundItem(storage, source, role);
    await inPhase(storage, item.id, stage, 'work');
    const context = requestContext();
    const boards = source ? reportedReview : new Map([['work', workBoard]]);
    const tool = (await createFactoryOutcomeTools({ requestContext: context, storage, boards }))
      .factory_report_outcome as ExecutableTool;
    const processors = {
      phase: new FactoryPhaseStateProcessor({ configVersion: 'v1', boards, storage }),
      workItem: new FactoryWorkItemStateProcessor({ boards, storage }),
    };
    const seen: Record<string, string | undefined> = {};
    let steps: unknown[] = [];
    let calls = 0;
    return {
      storage,
      card: async () => (await storage.get({ orgId: 'org-1', id: item.id }))!,
      report: async (input: Record<string, unknown>, runId: string | undefined = 'run-1') => {
        const toolCallId = `report-${++calls}`;
        await execute(tool, context, input, toolCallId, runId);
        steps.push({ content: [{ type: 'tool-call', toolCallId, toolName: 'factory_report_outcome' }] });
      },
      newRun: () => {
        steps = [];
      },
      /** What each signal says now; undefined when it has nothing new to say. */
      signals: async () => {
        const sent: Record<string, string | undefined> = {};
        for (const [name, processor] of Object.entries(processors)) {
          const signal = await processor.computeStateSignal({
            requestContext: context,
            steps,
            threadId: 'thread-1',
            resourceId: 'resource-1',
            activeStateSignals: [],
            deltasSinceSnapshot: [],
            contextWindow: { hasSnapshot: seen[name] !== undefined },
            ...(seen[name] !== undefined ? { lastSnapshot: { metadata: { state: { cacheKey: seen[name] } } } } : {}),
          } as never);
          if (signal) seen[name] = signal.cacheKey;
          sent[name] = signal?.contents as string | undefined;
        }
        return sent;
      },
    };
  }

  it('sends the run nothing new, and tells it once that the phase is complete', async () => {
    const run = await session('execute', 'work');
    expect((await run.signals()).phase).toContain('Report one with factory_report_outcome');

    await run.report({ outcome: 'review', reason: 'Opened.', details: HANDOFF });
    const reported = await run.card();
    const first = await run.signals();
    expect(first.phase).toContain('this phase is complete: finish your reply, then stop');
    expect(first.phase).not.toContain('Report again to change it');
    expect(first.phase).not.toContain('Report one with factory_report_outcome');

    await run.report({ outcome: 'review', reason: 'Opened.', details: HANDOFF });
    await run.report({ outcome: 'review', reason: 'Opened.' });
    expect(await run.card()).toEqual(reported);
    expect(await run.signals()).toEqual({ phase: undefined, workItem: undefined });
  });

  it('keeps the details when a reworded repeat leaves them out, and replaces them when it names new ones', async () => {
    const run = await session('execute', 'work');
    await run.report({ outcome: 'review', reason: 'Opened.', details: HANDOFF });
    await run.report({ outcome: 'review', reason: 'Still open.' });
    expect((await run.card()).metadata?.outcomeRecords).toMatchObject({
      execute: { reason: 'Still open.', details: HANDOFF },
    });
    await run.report({ outcome: 'review', reason: 'Still open.', details: 'Skip the migration.' });
    expect((await run.card()).metadata).toMatchObject({
      outcomeRecords: { execute: { details: 'Skip the migration.' } },
      outcomeCounts: { execute: { review: 1 } },
    });
  });

  it('still records a changed outcome, without the details of the one it replaces', async () => {
    const run = await session('planning', 'work');
    await run.report({ outcome: 'done', reason: 'Built.', details: HANDOFF });
    await run.report({ outcome: 'rest', reason: 'Needs a person.' });
    const { metadata } = await run.card();
    expect(metadata?.phaseOutcome).toMatchObject({ outcome: 'rest' });
    expect((metadata?.outcomeRecords as Record<string, unknown>).planning).not.toHaveProperty('details');
  });

  // The report's time names the move it asks for: reusing it would replay an earlier refusal.
  it.each([
    ['a later run', 'run-2'],
    ['a run Factory cannot name', ''],
  ])('records the same report from %s as a new one', async (_name, runId) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const run = await session('execute', 'work');
      await run.report({ outcome: 'review', reason: 'Opened.' });
      await run.signals();
      const before = await run.card();

      run.newRun();
      expect((await run.signals()).phase).toContain('Report again to change it.');
      vi.advanceTimersByTime(1_000);
      await run.report({ outcome: 'review', reason: 'Opened.' }, runId);
      const after = await run.card();
      expect(after.revision).toBeGreaterThan(before.revision);
      expect((after.metadata?.phaseOutcome as { at: string }).at).not.toBe(
        (before.metadata?.phaseOutcome as { at: string }).at,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks a review for another outcome once its change request moved to a new head', async () => {
    const NEXT_SHA = 'def5678abc000000000000000000000000000000';
    const run = await session('pr-review', 'review', 'github-pr');
    const push = async (sha: string) => {
      const { id } = await run.card();
      await run.storage.update({
        orgId: 'org-1',
        id,
        userId: 'user-1',
        patch: { metadata: { pullRequestHeadSha: sha } },
      });
    };
    await push(HEAD_SHA);
    await run.report({ outcome: 'approve', reason: 'Good.', details: HANDOFF, headSha: HEAD_SHA });
    expect((await run.signals()).phase).toContain('this phase is complete');

    await push(NEXT_SHA);
    expect((await run.signals()).phase).not.toContain('this phase is complete');
    await run.report({ outcome: 'approve', reason: 'Good.', headSha: NEXT_SHA });
    const record = ((await run.card()).metadata?.outcomeRecords as Record<string, unknown>)['pr-review'];
    expect(record).toMatchObject({ headSha: NEXT_SHA });
    expect(record).not.toHaveProperty('details');
    expect((await run.signals()).phase).toContain('this phase is complete');
  });
});
