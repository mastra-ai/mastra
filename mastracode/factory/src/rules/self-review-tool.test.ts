import { RequestContext } from '@mastra/core/request-context';
import { describe, expect, it, vi } from 'vitest';

import { boardRegistryOf, defineBoard } from '../boards/index.js';
import { autoApprovedExitTool } from '../boards/phase-automation.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { readExitResult } from './exit-result.js';
import type { OpenChangeRequest } from './self-review-tool.js';
import { ingestToolResult } from './test-utils.js';
import { createFactoryOutcomeTools } from './tools.js';

const PROJECT_ID = '11111111-2222-4333-8444-555555555555';
const HEAD = 'a'.repeat(40);

type SuspendingTool = {
  execute: (input: unknown, context: unknown) => Promise<unknown>;
  inputSchema: { safeParse: (input: unknown) => { success: boolean } };
};

/** Todo → Make → QA, whose agent ends it with factory_self_review, naming the outcome: ship, fix or park. */
function deliveryBoard(exitTool: Record<string, unknown> = {}) {
  return defineBoard({
    id: 'delivery',
    title: 'Delivery',
    initialPhase: 'todo',
    phases: {
      todo: { title: 'Todo', kind: 'resting', nextPhases: ['make'] },
      make: { title: 'Make', kind: 'working', runner: { skill: 'factory-build', context: 'work' }, next: 'qa' },
      qa: {
        title: 'QA',
        kind: 'working',
        runner: { skill: 'factory-self-review', context: 'review' },
        nextPhases: ['make', 'done', 'todo'],
        outcomes: [
          { key: 'fix', label: 'Fix', to: 'make' },
          { key: 'ship', label: 'Ship', to: 'done' },
          { key: 'park', label: 'Park', to: 'todo' },
        ],
        tools: ['source_control_create_change_request'],
        exitTool: { id: 'factory_self_review', autoApprove: true, ...exitTool },
      },
      done: { title: 'Done', kind: 'terminal' },
    },
  });
}

function requestContext() {
  const context = new RequestContext();
  context.set('user', { workosId: 'user-1', organizationId: 'org-1' });
  context.set('controller', {
    resourceId: 'resource-1',
    threadId: 'thread-1',
    sessionId: 'resource-1',
    state: { factoryProjectId: PROJECT_ID },
    getState: () => ({ factoryProjectId: PROJECT_ID }),
    session: { id: 'session-1', ownerId: 'code', modeId: 'build', modelId: 'openai/gpt-5.6-sol' },
  });
  return context;
}

async function setup(
  options: { stage?: string; openChangeRequest?: OpenChangeRequest; board?: ReturnType<typeof deliveryBoard> } = {},
) {
  const storage: WorkItemsStorage = (await createFactoryStorageForTests()).workItems;
  const boards = boardRegistryOf([options.board ?? deliveryBoard()]);
  const prepared = await storage.prepareRunStart({
    orgId: 'org-1',
    userId: 'user-1',
    factoryProjectId: PROJECT_ID,
    workItem: {
      input: {
        board: 'delivery',
        externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:1' },
        title: 'Factory item',
        stages: [options.stage ?? 'qa'],
        sessions: {},
        metadata: { authorTrusted: true },
      },
    },
    role: 'review',
    session: { sessionId: 'resource-1', branch: 'factory/item', threadId: 'thread-1' },
    resourceId: 'resource-1',
    kickoffKey: 'kickoff-1',
    kickoffMessage: null,
  });
  const context = requestContext();
  const tools = await createFactoryOutcomeTools({
    requestContext: context,
    storage,
    boards,
    ...(options.openChangeRequest ? { openChangeRequest: options.openChangeRequest } : {}),
  });
  const tool = tools.factory_self_review as unknown as SuspendingTool;
  const call = (input: unknown, agent: Record<string, unknown> = {}) =>
    tool.execute(input, { requestContext: context, agent: { toolCallId: 'tool-call-1', ...agent } });
  /** Feeds the call's result to the session's processor, the way a finished tool call reaches it. */
  const ingest = async (result: unknown) => {
    await ingestToolResult({
      storage,
      boards,
      requestContext: context,
      toolCallId: 'tool-call-1',
      toolName: 'factory_self_review',
      result,
    });
    return (await storage.get({ orgId: 'org-1', id: prepared.item.id }))!;
  };
  return { tool, call, ingest, boards, storage, item: prepared.item };
}

const ship = {
  outcome: 'ship',
  headSha: HEAD.toUpperCase(),
  reason: 'Every check passes.',
  details: '| Check | Result |\n| --- | --- |\n| tests | pass |',
  changeRequest: { title: 'Ship the thing', body: 'Closes #1' },
};

describe('factory_self_review', () => {
  it('asks for approval before it opens the change request', async () => {
    const openChangeRequest = vi.fn<OpenChangeRequest>();
    const { call } = await setup({ openChangeRequest });
    const suspend = vi.fn(async () => undefined);

    await expect(call(ship, { suspend })).resolves.toBeUndefined();
    expect(suspend.mock.calls[0]?.[0]).toEqual({
      toolId: 'factory_self_review',
      outcome: 'ship',
      headSha: HEAD,
      reason: 'Every check passes.',
    });
    expect(openChangeRequest).not.toHaveBeenCalled();
  });

  it("is auto-approved when the board's exit tool approves on its own", async () => {
    const { boards, item } = await setup();
    expect(autoApprovedExitTool(boards, item)).toBe('factory_self_review');
  });

  it('opens the change request once approved, then reports the outcome it names at the reviewed head', async () => {
    const openChangeRequest = vi.fn<OpenChangeRequest>(async () => ({ id: 7, url: 'https://example.test/pull/7' }));
    const { call, ingest } = await setup({ openChangeRequest });

    const result = await call(ship, { resumeData: { action: 'approved' } });
    expect(openChangeRequest).toHaveBeenCalledWith(
      { title: 'Ship the thing', body: 'Closes #1', headSha: HEAD },
      expect.anything(),
    );
    expect(result).toMatchObject({
      factoryExit: 'outcome',
      outcome: 'ship',
      headSha: HEAD,
      changeRequest: { id: 7, url: 'https://example.test/pull/7' },
    });

    const card = await ingest(result);
    expect(card.metadata).toMatchObject({
      phaseOutcome: { phase: 'qa', outcome: 'ship', to: 'done', exitTool: 'factory_self_review' },
      outcomeRecords: { qa: { outcome: 'ship', headSha: HEAD, details: ship.details } },
      outcomeCounts: { qa: { ship: 1 } },
    });
  });

  it('reports the outcome it names, with its findings, without opening a change request when given none', async () => {
    const openChangeRequest = vi.fn<OpenChangeRequest>();
    const { call, ingest } = await setup({ openChangeRequest });

    const result = await call({
      outcome: 'fix',
      headSha: HEAD,
      reason: 'Two checks fail.',
      details: '## Required changes\n- fix the parser',
    });
    expect(openChangeRequest).not.toHaveBeenCalled();
    const card = await ingest(result);
    expect(card.metadata).toMatchObject({
      phaseOutcome: { phase: 'qa', outcome: 'fix', to: 'make', reason: 'Two checks fail.' },
      outcomeRecords: { qa: { outcome: 'fix', sentBack: true, details: '## Required changes\n- fix the parser' } },
    });
  });

  it("reports any outcome the phase declares, such as parking the card, and refuses one it doesn't", async () => {
    const { call, ingest } = await setup();
    const result = await call({ outcome: 'park', headSha: HEAD, reason: 'Third round.' });
    expect((await ingest(result)).metadata).toMatchObject({ phaseOutcome: { outcome: 'park', to: 'todo' } });
    await expect(call({ outcome: 'shelve', headSha: HEAD, reason: 'Third round.' })).rejects.toThrow(
      'QA has no outcome "shelve"; name one of: fix, ship, park.',
    );
  });

  it("fails, reporting nothing, when a person declines opening the change request, and passes on the person's words", async () => {
    const openChangeRequest = vi.fn<OpenChangeRequest>();
    const { call, ingest } = await setup({ openChangeRequest });

    await expect(
      call(ship, { resumeData: { action: 'rejected', feedback: 'Split it in two first.' } }),
    ).rejects.toThrow('Opening the change request was declined: Split it in two first.');
    expect(openChangeRequest).not.toHaveBeenCalled();
    expect((await ingest({ isError: true, content: 'declined' })).metadata).not.toHaveProperty('phaseOutcome');
  });

  it('reports nothing when opening the change request fails, so the agent may call it again', async () => {
    const { call, ingest } = await setup({
      openChangeRequest: async () => {
        throw new Error('The branch has no commits ahead of main.');
      },
    });
    await expect(call(ship, { resumeData: { action: 'approved' } })).rejects.toThrow(
      'The branch has no commits ahead of main.',
    );
    expect(readExitResult('factory_self_review', 'error', 'The branch has no commits ahead of main.')).toBeUndefined();
    expect((await ingest({ isError: true, content: 'failed' })).metadata).not.toHaveProperty('phaseOutcome');
  });

  it('runs only in a phase that ends with it, and takes an outcome and the full reviewed commit', async () => {
    const { call, tool } = await setup({ stage: 'make' });
    await expect(call({ outcome: 'fix', headSha: HEAD, reason: 'No.' })).rejects.toThrow(
      /does not work the card in its current phase|Make does not end with factory_self_review/,
    );
    expect(tool.inputSchema.safeParse({ ...ship, outcome: undefined }).success).toBe(false);
    expect(tool.inputSchema.safeParse({ ...ship, headSha: 'abc123' }).success).toBe(false);
    expect(tool.inputSchema.safeParse({ ...ship, changeRequest: undefined }).success).toBe(true);
    expect(
      tool.inputSchema.safeParse({ ...ship, changeRequest: { ...ship.changeRequest, repository: 'acme/api' } }).success,
    ).toBe(true);
  });
});
