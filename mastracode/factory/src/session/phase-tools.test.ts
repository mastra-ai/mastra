import { RequestContext } from '@mastra/core/request-context';
import { describe, expect, it } from 'vitest';

import { BoardDefinitionError, compileBoardDefinition } from '../boards/define-board.js';
import type { BoardRegistry } from '../boards/index.js';
import { exitResultOutcome } from '../boards/phase-outcomes.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { phaseToolRefusal, recordChangeRequestAuthor } from './self-review-gate.js';

/*
 * A board of a project's own decides which phase opens change requests: the phase that grants
 * source_control_create_change_request. Its QA phase opens one by ending with that tool.
 */

const PROJECT_ID = '11111111-2222-4333-8444-555555555555';
const OPEN = 'source_control_create_change_request';

/** The delivery board; QA grants opening change requests unless `qa` overrides it. */
function deliveryBoard(
  qa: Record<string, unknown> = { tools: [OPEN], exitTool: { id: OPEN, approved: 'ship', refused: 'fix' } },
  make: Record<string, unknown> = {},
) {
  return compileBoardDefinition({
    id: 'delivery',
    name: 'Delivery',
    initialPhase: 'todo',
    phases: {
      todo: { name: 'To do', kind: 'resting', nextPhases: ['make'] },
      make: { name: 'Make', kind: 'working', runner: { context: 'work' }, nextPhases: ['qa', 'done'], ...make },
      qa: {
        name: 'QA',
        kind: 'working',
        runner: { context: 'review' },
        nextPhases: ['make', 'qa', 'done'],
        outcomes: [
          { key: 'fix', label: 'Needs fixes', to: 'make' },
          { key: 'ship', label: 'Ship it', to: 'qa' },
        ],
        ...qa,
      },
      done: { name: 'Done', kind: 'terminal' },
    },
  } as Parameters<typeof compileBoardDefinition>[0]);
}

describe('phase tools on a board definition', () => {
  it('grants a restricted tool, and ends the phase with the outcomes its exit tool maps', () => {
    const board = deliveryBoard();
    expect(board.phases.qa).toMatchObject({ tools: [OPEN], exitTool: { id: OPEN, approved: 'ship', refused: 'fix' } });
    expect(board.phases.make).not.toHaveProperty('tools');
    expect(exitResultOutcome(board, 'qa', 'approved')?.key).toBe('ship');
    expect(exitResultOutcome(board, 'qa', 'refused')?.key).toBe('fix');
  });

  it('keeps the card in the phase on a refusal the board maps to no outcome', () => {
    const board = deliveryBoard({ exitTool: { id: OPEN, approved: 'ship' } });
    expect(exitResultOutcome(board, 'qa', 'refused')).toBeUndefined();
  });

  it('leaves the outcome to the session when no approved outcome follows from the phase', () => {
    const board = deliveryBoard({ exitTool: { id: OPEN } });
    expect(board.phases.qa).toMatchObject({ exitTool: { id: OPEN } });
    expect(board.phases.qa?.kind === 'working' && board.phases.qa.exitTool).not.toHaveProperty('approved');
    expect(exitResultOutcome(board, 'qa', 'approved')).toBeUndefined();
  });

  it.each([
    ['a tool phases never grant', { tools: ['factory_record_review_verdict'] }, 'is not a tool a phase grants'],
    ['the tool that moves cards', { tools: ['factory_transition_work_item'] }, 'moves cards, so every phase keeps it'],
    ['an exit tool', { tools: ['factory_self_review'] }, 'moves cards, so every phase keeps it'],
    [
      'an approved outcome the phase does not report',
      { exitTool: { id: OPEN, approved: 'approve' } },
      'exitTool.approved "approve" is not one of its outcomes (fix, ship)',
    ],
    [
      'a refused outcome the phase does not report',
      { exitTool: { id: OPEN, approved: 'ship', refused: 'reject' } },
      'exitTool.refused "reject" is not one of its outcomes (fix, ship)',
    ],
    [
      'a refusal reporting the approval outcome',
      { exitTool: { id: OPEN, approved: 'ship', refused: 'ship' } },
      'exitTool reports "ship" both when approved and when refused',
    ],
    ['an empty tool id', { tools: [''] }, 'A tool id uses letters, digits, `_` and `-`.'],
    ['a malformed tool id', { tools: ['deploy preview'] }, 'A tool id uses letters, digits, `_` and `-`.'],
    ['a tool id too long for a model', { tools: ['t'.repeat(65)] }, 'A tool id is at most 64 characters.'],
    ['a tool granted twice', { tools: [OPEN, OPEN] }, 'A phase grants each tool once.'],
    ['tools that are not a list', { tools: OPEN }, 'Pass a list of tool ids.'],
    ['the retired exit outcome field', { exitTool: { id: OPEN, outcome: 'ship' } }, 'exitTool must be a tool name'],
  ])('rejects %s', (_case, qa, message) => {
    expect(() => deliveryBoard(qa)).toThrow(BoardDefinitionError);
    expect(() => deliveryBoard(qa)).toThrow(message);
  });

  it('grants any session tool by id, including custom and Connect tools', () => {
    const board = deliveryBoard({
      tools: [OPEN, 'source_control_review_change_request', 'deploy_preview', 'linear_create_issue'],
      exitTool: { id: OPEN, approved: 'ship', refused: 'fix' },
    });
    expect(board.phases.qa).toMatchObject({
      tools: [OPEN, 'source_control_review_change_request', 'deploy_preview', 'linear_create_issue'],
    });
  });

  it('grants nothing for an empty list', () => {
    const board = deliveryBoard({ tools: [], exitTool: { id: OPEN, approved: 'ship', refused: 'fix' } });
    expect(board.phases.qa).not.toHaveProperty('tools');
  });

  it('rejects tools on a phase that is not working', () => {
    expect(() =>
      compileBoardDefinition({
        id: 'delivery',
        name: 'Delivery',
        initialPhase: 'todo',
        phases: {
          todo: { name: 'To do', kind: 'resting', nextPhases: ['done'], tools: [OPEN] },
          done: { name: 'Done', kind: 'terminal' },
        },
      } as Parameters<typeof compileBoardDefinition>[0]),
    ).toThrow('Phase "todo" is resting and cannot declare tools.');
  });
});

function requestContext() {
  const context = new RequestContext();
  context.set('user', { workosId: 'user-1', organizationId: 'org-1' });
  context.set('controller', {
    resourceId: 'resource-1',
    threadId: 'thread-1',
    sessionId: 'resource-1',
    session: { id: 'session-1', ownerId: 'code', modeId: 'build' },
    getState: () => ({ factoryProjectId: PROJECT_ID }),
  });
  return context;
}

describe('opening a change request from a card', () => {
  const boards: BoardRegistry = new Map([['delivery', deliveryBoard()]]);

  /** An issue card on the delivery board in `stage`, bound to this session. */
  async function boundCard(
    storage: WorkItemsStorage,
    stage: string,
    metadata: Record<string, unknown> = {},
    role = stage === 'qa' ? 'review' : 'work',
  ) {
    const prepared = await storage.prepareRunStart({
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: PROJECT_ID,
      workItem: {
        input: {
          board: 'delivery',
          externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:1' },
          title: 'Ship the thing',
          stages: [stage],
          sessions: {},
          metadata: { authorTrusted: true, ...metadata },
        },
      },
      role,
      session: { sessionId: 'resource-1', branch: 'factory/item', threadId: 'thread-1' },
      resourceId: 'resource-1',
      kickoffKey: 'kickoff-1',
      kickoffMessage: null,
    });
    return prepared.item.id;
  }

  const refusal = (
    storage: WorkItemsStorage,
    target = { slug: 'acme/app', ownRepository: true },
    registry: BoardRegistry = boards,
    tool = OPEN,
  ) => phaseToolRefusal({ requestContext: requestContext(), workItems: storage, boards: registry, tool, target });

  it('records the context of the run that pushed or opened the change request, never a review run', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const made = await boundCard(storage, 'make', {}, 'dev');
    await recordChangeRequestAuthor({
      requestContext: requestContext(),
      workItems: storage,
      target: { slug: 'acme/app', ownRepository: true },
    });
    expect((await storage.get({ orgId: 'org-1', id: made }))?.metadata).toMatchObject({
      changeRequestAuthorContext: 'dev',
    });

    const reviewing = (await createFactoryStorageForTests()).workItems;
    const reviewed = await boundCard(reviewing, 'qa');
    await recordChangeRequestAuthor({
      requestContext: requestContext(),
      workItems: reviewing,
      target: { slug: 'acme/app', ownRepository: true },
    });
    expect((await reviewing.get({ orgId: 'org-1', id: reviewed }))?.metadata).not.toHaveProperty(
      'changeRequestAuthorContext',
    );
  });

  it("keeps the card's change request author when a run pushes another repository", async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const made = await boundCard(
      storage,
      'make',
      { repository: 'acme/app', changeRequestAuthorContext: 'build' },
      'dev',
    );
    const record = (target: { slug: string; ownRepository: boolean }) =>
      recordChangeRequestAuthor({ requestContext: requestContext(), workItems: storage, target });
    const author = async () => (await storage.get({ orgId: 'org-1', id: made }))?.metadata?.changeRequestAuthorContext;

    await record({ slug: 'acme/docs', ownRepository: false });
    expect(await author()).toBe('build');
    await record({ slug: 'acme/app', ownRepository: true });
    expect(await author()).toBe('dev');
  });

  it('is refused outside the phase that grants it, naming that phase', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await boundCard(storage, 'make');
    expect(await refusal(storage)).toBe(
      `Make does not grant ${OPEN}; only QA may call it. Report this phase's outcome instead.`,
    );
  });

  it('is allowed in the phase that grants it', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await boundCard(storage, 'qa');
    expect(await refusal(storage)).toBeUndefined();
  });

  it('is allowed in a phase ending with it, even while only another phase grants it', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await boundCard(storage, 'qa');
    const exits = deliveryBoard({ exitTool: { id: OPEN, approved: 'ship', refused: 'fix' } }, { tools: [OPEN] });
    expect(await refusal(storage, undefined, new Map([['delivery', exits]]))).toBeUndefined();
  });

  it('is refused to a session from an earlier phase once the card reaches the phase that grants it', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const id = await boundCard(storage, 'make');
    await storage.update({ orgId: 'org-1', id, userId: 'user-1', patch: { stages: ['qa'] } });

    expect(await refusal(storage)).toBe(
      `QA grants ${OPEN} only to the session working it; this session works the card in another phase.`,
    );
  });

  it('is left to every phase on a board that grants it in none', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await boundCard(storage, 'make');
    const none: BoardRegistry = new Map([['delivery', deliveryBoard({})]]);
    expect(await refusal(storage, undefined, none)).toBeUndefined();
  });

  it('is refused outside factory_self_review in a phase ending with it, even on a board that grants it in none', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await boundCard(storage, 'qa');
    const selfReviewing: BoardRegistry = new Map([
      ['delivery', deliveryBoard({ exitTool: { id: 'factory_self_review', autoApprove: true } })],
    ]);
    expect(await refusal(storage, undefined, selfReviewing)).toBe(
      'QA opens its change request through factory_self_review: call it with the change request.',
    );
  });

  it('checks the hand-off against its own grant when it opens, under the same self-review rule', async () => {
    const HAND_OFF = 'source_control_hand_off_change_request';
    const storage = (await createFactoryStorageForTests()).workItems;
    await boundCard(storage, 'make');
    // Make hands off; only QA may call the create tool itself.
    const split: BoardRegistry = new Map([['delivery', deliveryBoard({ tools: [OPEN] }, { tools: [HAND_OFF] })]]);
    expect(await refusal(storage, undefined, split, HAND_OFF)).toBeUndefined();
    expect(await refusal(storage, undefined, split)).toBe(
      `Make does not grant ${OPEN}; only QA may call it. Report this phase's outcome instead.`,
    );

    const reviewing = (await createFactoryStorageForTests()).workItems;
    await boundCard(reviewing, 'qa');
    const selfReviewing: BoardRegistry = new Map([
      ['delivery', deliveryBoard({ tools: [HAND_OFF], exitTool: { id: 'factory_self_review', autoApprove: true } })],
    ]);
    expect(await refusal(reviewing, undefined, selfReviewing, HAND_OFF)).toBe(
      'QA opens its change request through factory_self_review: call it with the change request.',
    );
  });

  it('holds an opening hand-off to the create grant on a board that grants the hand-off nowhere', async () => {
    const HAND_OFF = 'source_control_hand_off_change_request';
    const storage = (await createFactoryStorageForTests()).workItems;
    await boundCard(storage, 'make');
    // The default board: only QA grants the create tool, nothing grants the hand-off.
    expect(await refusal(storage, undefined, boards, HAND_OFF)).toBe(
      `Make does not grant ${OPEN}; only QA may call it. Report this phase's outcome instead.`,
    );
    const qa = (await createFactoryStorageForTests()).workItems;
    await boundCard(qa, 'qa');
    expect(await refusal(qa, undefined, boards, HAND_OFF)).toBeUndefined();
  });

  it('leaves the call alone where the grant does not apply', async () => {
    const open = (await createFactoryStorageForTests()).workItems;
    await boundCard(open, 'make', { openPullRequestNumber: 4 });
    expect(await refusal(open)).toBeUndefined();

    const elsewhere = (await createFactoryStorageForTests()).workItems;
    await boundCard(elsewhere, 'make', { repository: 'acme/app' });
    expect(await refusal(elsewhere, { slug: 'acme/other', ownRepository: false })).toBeUndefined();
    expect(await refusal(elsewhere, { slug: 'acme/app', ownRepository: false })).toContain('Make does not grant');
  });
});
