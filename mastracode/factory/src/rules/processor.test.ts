import { MessageList } from '@mastra/core/agent/message-list';
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { RequestContext } from '@mastra/core/request-context';
import { createSignal } from '@mastra/core/signals';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

vi.mock('../integrations/github/provenance.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../integrations/github/provenance.js')>()),
  recordFactoryPullRequestProvenance: vi.fn(async () => undefined),
}));

import { DispatcherBoardEngine } from '../board-engine/engine.js';
import type { FactoryBoardEngine } from '../board-engine/engine.js';
import { boardRegistryOf, createBoardRegistry, defineBoard } from '../boards/index.js';
import { reviewBoard } from '../boards/review.js';
import { createToolRuleTestRegistry, selfReviewWorkBoard, createTriageWorkRegistry } from '../boards/test-utils.js';
import type { GithubIntegration } from '../integrations/github/integration.js';
import { recordFactoryPullRequestProvenance } from '../integrations/github/provenance.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { createFactoryStorageForTests, finishQueuedRunsForTests } from '../storage/test-utils.js';
import { setFactoryToolsRole } from './binding-context.js';
import { FactoryDecisionDispatcher } from './dispatcher.js';
import { exitApproved, exitOutcome, exitRefused } from './exit-result.js';
import { applyPhaseOutcome } from './phase-outcome-move.js';
import { createFactoryPhaseStateProcessor } from './phase-processor.js';
import { FactoryPhaseStateProcessor } from './processor.js';
import { FactoryTransitionService } from './transition-service.js';

const PROJECT_ID = '11111111-2222-4333-8444-555555555555';

function requestContext(
  overrides: Partial<{
    threadId: string;
    sessionId: string;
    authenticated: boolean;
    modelId: string;
    thinkingLevel: 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  }> = {},
) {
  const context = new RequestContext();
  if (overrides.authenticated !== false) {
    context.set('user', { workosId: 'user-1', organizationId: 'org-1' });
  }
  context.set('controller', {
    resourceId: 'resource-1',
    threadId: overrides.threadId ?? 'thread-1',
    sessionId: overrides.sessionId ?? 'resource-1',
    state: { factoryProjectId: PROJECT_ID, thinkingLevel: overrides.thinkingLevel ?? 'high' },
    getState: () => ({ factoryProjectId: PROJECT_ID, thinkingLevel: overrides.thinkingLevel ?? 'high' }),
    session: { modelId: overrides.modelId ?? 'openai/gpt-5.6-sol', modeId: 'review' },
  });
  return context;
}

async function prepare(
  storage: WorkItemsStorage,
  role = 'work',
  sourceType: 'issue' | 'pull-request' = 'issue',
  board?: { id: string; stage: string },
) {
  return storage.prepareRunStart({
    orgId: 'org-1',
    userId: 'user-1',
    factoryProjectId: PROJECT_ID,
    workItem: {
      input: {
        ...(board ? { board: board.id } : {}),
        externalSource: {
          integrationId: 'github',
          type: sourceType,
          externalId: sourceType === 'issue' ? 'github-issue:1' : 'github-pr:1',
          url: sourceType === 'issue' ? 'https://example.test/issues/1' : 'https://example.test/pull/1',
        },
        title: 'Improve the settings UI',
        stages: [board?.stage ?? 'planning'],
        sessions: {},
        metadata: {},
      },
    },
    role,
    session: { sessionId: 'resource-1', branch: 'factory/issue-1', threadId: 'thread-1' },
    resourceId: 'resource-1',
    kickoffKey: 'kickoff-1',
    kickoffMessage: null,
  });
}

function toolMessage(
  options: {
    id?: string;
    toolCallId?: string;
    toolName?: string;
    state?: 'call' | 'result' | 'error';
    result?: unknown;
    args?: unknown;
    createdAt?: Date;
  } = {},
) {
  return {
    id: options.id ?? 'assistant-1',
    role: 'assistant' as const,
    createdAt: options.createdAt ?? new Date('2026-07-18T10:00:00Z'),
    threadId: 'thread-1',
    resourceId: 'resource-1',
    content: {
      format: 2 as const,
      parts: [
        {
          type: 'tool-invocation' as const,
          toolInvocation: {
            toolCallId: options.toolCallId ?? 'tool-call-1',
            toolName: options.toolName ?? 'submit_plan',
            args: options.args ?? {},
            state: options.state ?? 'result',
            result: options.result ?? { approved: true },
          },
        },
      ],
    },
  };
}

function inputArgs(context: RequestContext, messages: unknown[]) {
  return {
    requestContext: context,
    messages,
    messageList: {},
    steps: [{ content: [], toolResults: [{ toolCallId: 'tool-call-1' }] }],
    stepNumber: 1,
    state: {},
    retryCount: 0,
    abort: () => {
      throw new Error('abort');
    },
  } as never;
}

function stateArgs(context: RequestContext, overrides: Record<string, unknown> = {}) {
  return {
    ...(inputArgs(context, []) as unknown as Record<string, unknown>),
    threadId: 'thread-1',
    resourceId: 'resource-1',
    activeStateSignals: [],
    contextWindow: { hasSnapshot: false },
    deltasSinceSnapshot: [],
    ...overrides,
  } as never;
}

describe('FactoryPhaseStateProcessor', () => {
  it('reconciles caller memory settings once per request, before the step hooks', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage);
    const loadMemorySettings = vi.fn(async () => undefined);
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createTriageWorkRegistry(),
      storage,
      loadMemorySettings,
    });
    const context = requestContext();

    await processor.processInput(inputArgs(context, []));
    await processor.processInputStep(inputArgs(context, []));
    await processor.processInputStep(inputArgs(context, []));

    // Memory's processors run before configured ones, so the row must land in the
    // input phase: loading during processInputStep would run after an observation
    // for the step may already have resolved its model.
    expect(loadMemorySettings).toHaveBeenCalledTimes(1);
    expect(loadMemorySettings).toHaveBeenCalledWith({
      requestContext: context,
      binding: expect.objectContaining({ orgId: 'org-1', role: 'work', resourceId: 'resource-1' }),
    });
  });

  it('loads caller memory settings when the session has no active run binding', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const loadMemorySettings = vi.fn(async () => undefined);
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createTriageWorkRegistry(),
      storage,
      loadMemorySettings,
    });

    // Project-scoped session with no binding row: an interactive Factory session
    // still reads the shared project row rather than silently keeping whatever
    // was seeded at session start.
    await processor.processInputStep(inputArgs(requestContext(), []));
    expect(loadMemorySettings).toHaveBeenCalledWith({ requestContext: expect.anything(), binding: null });
  });

  it('loads caller memory settings for a session with no factory project at all', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const loadMemorySettings = vi.fn(async () => undefined);
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createTriageWorkRegistry(),
      storage,
      loadMemorySettings,
    });
    const context = new RequestContext();
    context.set('user', { workosId: 'user-1', organizationId: 'org-1' });
    context.set('controller', {
      resourceId: 'resource-2',
      threadId: 'thread-2',
      sessionId: 'resource-2',
      state: { thinkingLevel: 'high' },
      getState: () => ({ thinkingLevel: 'high' }),
      session: { modelId: 'openai/gpt-5.6-sol', modeId: 'build' },
    });

    await processor.processInputStep(inputArgs(context, []));
    expect(loadMemorySettings).toHaveBeenCalledWith({ requestContext: context, binding: null });
  });

  it('recovers the run binding by thread when a resumed session lost its factory project', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage);
    const loadMemorySettings = vi.fn(async () => undefined);
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createTriageWorkRegistry(),
      storage,
      loadMemorySettings,
    });
    // A resumed session ("Continue") is recreated with empty controller state, so
    // the binding table is the only remaining link to the project row. Without
    // this lookup the run reads the caller's personal row instead.
    const context = new RequestContext();
    context.set('user', { workosId: 'user-1', organizationId: 'org-1' });
    context.set('controller', {
      resourceId: 'resource-1',
      threadId: 'thread-1',
      sessionId: 'resource-1',
      state: {},
      getState: () => ({}),
      session: { modelId: 'openai/gpt-5.6-sol', modeId: 'build' },
    });

    await processor.prepareMemorySettings(context);

    expect(loadMemorySettings).toHaveBeenCalledWith({
      requestContext: context,
      binding: expect.objectContaining({ orgId: 'org-1', factoryProjectId: PROJECT_ID, resourceId: 'resource-1' }),
    });
  });

  it('reloads authoritative memory settings when a request context is reused for another invocation', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage);
    const loadMemorySettings = vi.fn(async ({ requestContext }) => {
      requestContext?.set('mastra__factoryMemorySettings', {
        observerModelId: `openai/observer-${loadMemorySettings.mock.calls.length}`,
      });
    });
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createTriageWorkRegistry(),
      storage,
      loadMemorySettings,
    });
    const context = requestContext();

    await processor.prepareMemorySettings(context);
    await processor.prepareMemorySettings(context);

    expect(loadMemorySettings).toHaveBeenCalledTimes(2);
    expect(context.get('mastra__factoryMemorySettings')).toEqual({ observerModelId: 'openai/observer-2' });
  });

  it('recovers the run binding from the step hook too, where resumed runs land', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage);
    const loadMemorySettings = vi.fn(async () => undefined);
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createTriageWorkRegistry(),
      storage,
      loadMemorySettings,
    });
    // Resumed runs skip the input-processor phase, so the step hook must reach
    // the same recovery path rather than passing a null binding through.
    const context = new RequestContext();
    context.set('user', { workosId: 'user-1', organizationId: 'org-1' });
    context.set('controller', {
      resourceId: 'resource-1',
      threadId: 'thread-1',
      sessionId: 'resource-1',
      state: {},
      getState: () => ({}),
      session: { modelId: 'openai/gpt-5.6-sol', modeId: 'build' },
    });

    await processor.processInputStep(inputArgs(context, []));

    expect(loadMemorySettings).toHaveBeenCalledWith({
      requestContext: context,
      binding: expect.objectContaining({ orgId: 'org-1', factoryProjectId: PROJECT_ID, resourceId: 'resource-1' }),
    });
  });

  it('keeps model processing fail-soft when memory settings reconciliation fails', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createTriageWorkRegistry(),
      storage,
      loadMemorySettings: vi.fn(async () => {
        throw new Error('storage unavailable');
      }),
    });

    const context = requestContext();
    const emitEvent = vi.fn();
    context.set('controller', { ...(context.get('controller') as object), emitEvent });
    await expect(processor.prepareMemorySettings(context)).resolves.toBeUndefined();
    await processor.processInputStep(inputArgs(context, []));
    expect(context.get('mastra__factoryMemorySettings')).toEqual({
      status: 'unavailable',
      reason: 'storage unavailable',
    });
    expect(warn).toHaveBeenCalledWith('[Factory Memory Settings] Failed to load settings for run', {
      error: 'storage unavailable',
    });
    // The thread hears about the fallback once per run, not once per retry.
    expect(emitEvent).toHaveBeenCalledTimes(1);
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        errorType: 'factory_memory_settings_unavailable',
        error: expect.objectContaining({ message: expect.stringContaining('using Auto models') }),
      }),
    );
    warn.mockRestore();
  });

  it('retries an unavailable memory-settings load on the next processor hook', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const loadMemorySettings = vi
      .fn()
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockImplementationOnce(async ({ requestContext }) => {
        requestContext?.set('mastra__factoryMemorySettings', null);
      });
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createTriageWorkRegistry(),
      storage,
      loadMemorySettings,
    });
    const context = requestContext();

    await processor.prepareMemorySettings(context);
    expect(context.get('mastra__factoryMemorySettings')).toMatchObject({ status: 'unavailable' });

    await processor.processInputStep(inputArgs(context, []));
    expect(loadMemorySettings).toHaveBeenCalledTimes(2);
    expect(context.get('mastra__factoryMemorySettings')).toBeNull();
    warn.mockRestore();
  });

  it('retries after a reused context changes from loaded to unavailable', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const loadMemorySettings = vi
      .fn()
      .mockImplementationOnce(async ({ requestContext }) => {
        requestContext?.set('mastra__factoryMemorySettings', { observerModelId: 'openai/observer-1' });
      })
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockImplementationOnce(async ({ requestContext }) => {
        requestContext?.set('mastra__factoryMemorySettings', { observerModelId: 'openai/observer-2' });
      });
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createTriageWorkRegistry(),
      storage,
      loadMemorySettings,
    });
    const context = requestContext();

    await processor.prepareMemorySettings(context);
    await processor.prepareMemorySettings(context);
    expect(context.get('mastra__factoryMemorySettings')).toMatchObject({ status: 'unavailable' });

    await processor.processInputStep(inputArgs(context, []));
    expect(loadMemorySettings).toHaveBeenCalledTimes(3);
    expect(context.get('mastra__factoryMemorySettings')).toEqual({ observerModelId: 'openai/observer-2' });
    warn.mockRestore();
  });

  it('keeps memory settings fail-closed when binding recovery fails on a retry step', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage);
    vi.spyOn(storage, 'findRunBindingBySession').mockRejectedValue(new Error('binding storage unavailable'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const loadMemorySettings = vi.fn();
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createTriageWorkRegistry(),
      storage,
      loadMemorySettings,
    });
    const context = requestContext();
    context.set('mastra__factoryMemorySettings', {
      status: 'unavailable',
      reason: 'memory settings unavailable',
    });

    await expect(processor.processInputStep(inputArgs(context, []))).resolves.toBeUndefined();
    expect(context.get('mastra__factoryMemorySettings')).toEqual({
      status: 'unavailable',
      reason: 'binding storage unavailable',
    });
    expect(loadMemorySettings).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('ingests completed tool results once using binding, message, and tool-call identity', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage);
    const onResult = vi.fn(() => undefined);
    const boards = createToolRuleTestRegistry({ submit_plan: { onResult } });
    const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });
    const args = inputArgs(requestContext(), [toolMessage()]);

    await processor.processInputStep(args);
    await processor.processInputStep(args);

    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith(
      expect.objectContaining({
        configVersion: 'rules-v1',
        toolName: 'submit_plan',
        assistantMessageId: 'assistant-1',
        toolCallId: 'tool-call-1',
        result: { status: 'success', value: { approved: true } },
      }),
    );
  });

  it('runs the durable terminal tool observer before rule reconciliation', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage);
    const recordPullRequestProvenance = vi.fn(async () => undefined);
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createTriageWorkRegistry(),
      storage,
      recordPullRequestProvenance,
    });

    await processor.processInputStep(
      inputArgs(requestContext(), [
        toolMessage({
          toolName: 'execute_command',
          args: { command: 'gh pr create --title test' },
          result: { stdout: 'https://github.com/acme/repo/pull/17' },
        }),
      ]),
    );

    expect(recordPullRequestProvenance).toHaveBeenCalledWith(
      expect.objectContaining({
        assistantMessageId: 'assistant-1',
        toolCallId: 'tool-call-1',
        toolName: 'execute_command',
        toolInput: { command: 'gh pr create --title test' },
        status: 'success',
      }),
    );
  });

  it('records pull request provenance from a gh pr create step when built for a host with GitHub', async () => {
    const seeded = await createFactoryStorageForTests();
    await prepare(seeded.workItems);
    const github = {} as GithubIntegration;
    const processor = createFactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createTriageWorkRegistry(),
      storage: seeded.workItems,
      github: { integration: github, sourceControl: seeded.sourceControl, integrations: seeded.integrations },
    });

    await processor.processInputStep(
      inputArgs(requestContext(), [
        toolMessage({
          toolName: 'execute_command',
          args: { command: 'gh pr create --title test' },
          result: { stdout: 'https://github.com/acme/repo/pull/17' },
        }),
      ]),
    );

    expect(recordFactoryPullRequestProvenance).toHaveBeenCalledWith(
      github,
      expect.anything(),
      expect.anything(),
      seeded.workItems,
      expect.objectContaining({ toolName: 'execute_command', toolCallId: 'tool-call-1' }),
    );
  });

  it('continues authoritative tool-result ingress when provenance recording fails', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage);
    const onResult = vi.fn(() => undefined);
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createToolRuleTestRegistry({ execute_command: { onResult } }),
      storage,
      recordPullRequestProvenance: vi.fn(async () => {
        throw new Error('GitHub unavailable');
      }),
    });

    await expect(
      processor.processInputStep(
        inputArgs(requestContext(), [
          toolMessage({
            toolName: 'execute_command',
            args: { command: 'gh pr create --title test' },
            result: { stdout: 'https://github.com/acme/repo/pull/17' },
          }),
        ]),
      ),
    ).resolves.toBeUndefined();

    expect(onResult).toHaveBeenCalledTimes(1);
  });

  describe("an exit tool's result", () => {
    const deliveryBoard = (exitTool: { id: string; approved?: string; refused?: string }) =>
      defineBoard({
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
            exitTool,
          },
          done: { title: 'Done', kind: 'terminal' },
        },
      });
    const delivery = deliveryBoard({ id: 'task_check', approved: 'ship', refused: 'fix' });
    const ingest = async (message: unknown, boards = boardRegistryOf([delivery])) => {
      const storage = (await createFactoryStorageForTests()).workItems;
      const prepared = await prepare(storage, 'review', 'issue', { id: 'delivery', stage: 'qa' });
      const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });
      await processor.processInputStep(inputArgs(requestContext(), [message]));
      return (await storage.get({ orgId: 'org-1', id: prepared.item.id }))!;
    };

    it('reports the outcome an approved call maps to, recorded like factory_report_outcome records one', async () => {
      const card = await ingest(toolMessage({ toolName: 'task_check', result: { content: 'All tasks done.' } }));
      expect(card.metadata).toMatchObject({
        phaseOutcome: { phase: 'qa', outcome: 'ship', to: 'done', source: 'reported', exitTool: 'task_check' },
        phaseExit: { phase: 'qa', tool: 'task_check', toolCallId: 'tool-call-1' },
        outcomeCounts: { qa: { ship: 1 } },
        outcomeRecords: { qa: { outcome: 'ship', reason: 'task_check succeeded.' } },
      });
      expect(card.stages).toEqual(['qa']);
    });

    it('reports the refused outcome, with the findings the tool refused with', async () => {
      const head = 'c'.repeat(40);
      const card = await ingest(
        toolMessage({
          toolName: 'task_check',
          result: exitRefused({ reason: 'Two checks fail.', details: '| Check | Result |', headSha: head }),
        }),
      );
      expect(card.metadata).toMatchObject({
        phaseOutcome: { phase: 'qa', outcome: 'fix', to: 'make', reason: 'Two checks fail.' },
        outcomeRecords: { qa: { outcome: 'fix', details: '| Check | Result |', headSha: head, sentBack: true } },
      });
      expect(card.metadata).not.toHaveProperty('phaseExit');
    });

    it('reports the outcome a result names, ahead of the mapping', async () => {
      const head = 'c'.repeat(40);
      const card = await ingest(
        toolMessage({
          toolName: 'task_check',
          result: exitOutcome({ outcome: 'park', reason: 'Third round.', headSha: head, details: 'Rounds: 3' }),
        }),
      );
      expect(card.metadata).toMatchObject({
        phaseOutcome: { outcome: 'park', to: 'todo', exitTool: 'task_check', headSha: head },
        outcomeRecords: { qa: { outcome: 'park', details: 'Rounds: 3' } },
      });
      // Naming an outcome is no approval: the call doesn't lift what waits on one.
      expect(card.metadata).not.toHaveProperty('phaseExit');
    });

    it("records nothing for a result naming an outcome the phase doesn't declare", async () => {
      const card = await ingest(
        toolMessage({ toolName: 'task_check', result: exitOutcome({ outcome: 'shelve', reason: 'No.' }) }),
      );
      expect(card.metadata).not.toHaveProperty('phaseOutcome');
      expect(card.stages).toEqual(['qa']);
    });

    it('reports nothing for a call that failed, so the agent may call it again', async () => {
      const card = await ingest(toolMessage({ toolName: 'task_check', state: 'error', result: 'boom' }));
      expect(card.metadata).not.toHaveProperty('phaseOutcome');
      expect(card.metadata).not.toHaveProperty('phaseExit');
    });

    it('keeps the card in its phase when the board maps a refusal to no outcome', async () => {
      const lenient = deliveryBoard({ id: 'task_check', approved: 'ship' });
      const card = await ingest(
        toolMessage({ toolName: 'task_check', result: exitRefused({ reason: 'Not yet.' }) }),
        boardRegistryOf([lenient]),
      );
      expect(card.metadata).not.toHaveProperty('phaseOutcome');
      expect(card.stages).toEqual(['qa']);
    });

    it("never ends a later visit with a result the session's thread holds from an earlier one", async () => {
      const storage = (await createFactoryStorageForTests()).workItems;
      const prepared = await prepare(storage, 'review', 'issue', { id: 'delivery', stage: 'qa' });
      const entered = Date.parse(prepared.item.stageHistory.at(-1)!.enteredAt);
      // The previous round's refusal, still on the thread a new run of the same session reads.
      const earlier = toolMessage({
        id: 'assistant-round-1',
        toolCallId: 'round-1',
        toolName: 'task_check',
        createdAt: new Date(entered - 60_000),
        result: exitRefused({ reason: 'Round one needs work.' }),
      });
      const reader = { listMessages: vi.fn(async () => ({ messages: [earlier], hasMore: false })) };
      const boards = boardRegistryOf([delivery]);
      const processor = new FactoryPhaseStateProcessor({
        configVersion: 'rules-v1',
        boards,
        storage,
        messageReader: reader as never,
      });
      await processor.reconcileBinding(prepared.binding);
      // A new run's step sees the same history before it calls anything.
      await processor.processInputStep(inputArgs(requestContext(), [earlier]));
      const card = (await storage.get({ orgId: 'org-1', id: prepared.item.id }))!;
      expect(card.metadata).not.toHaveProperty('phaseOutcome');
      expect(card.metadata).not.toHaveProperty('outcomeCounts');

      // This visit's own call still ends it.
      await processor.processInputStep(
        inputArgs(requestContext(), [
          earlier,
          toolMessage({
            id: 'assistant-round-2',
            toolCallId: 'round-2',
            toolName: 'task_check',
            createdAt: new Date(entered + 1_000),
            result: exitRefused({ reason: 'Round two needs work.' }),
          }),
        ]),
      );
      expect((await storage.get({ orgId: 'org-1', id: prepared.item.id }))!.metadata).toMatchObject({
        phaseOutcome: { outcome: 'fix', reason: 'Round two needs work.' },
        outcomeCounts: { qa: { fix: 1 } },
      });
    });

    it("tells the session again when a board edit changes what its exit tool's results report", async () => {
      const storage = (await createFactoryStorageForTests()).workItems;
      await prepare(storage, 'review', 'issue', { id: 'delivery', stage: 'qa' });
      const boards = new Map([['delivery', delivery]]);
      const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });
      const context = requestContext();
      const first = await processor.computeStateSignal(stateArgs(context));
      expect(first?.contents).toContain('a refused one reports fix (Fix) → Make');

      boards.set('delivery', deliveryBoard({ id: 'task_check', approved: 'ship', refused: 'park' }));
      const next = await processor.computeStateSignal(
        stateArgs(context, {
          contextWindow: { hasSnapshot: true },
          lastSnapshot: { metadata: { value: first?.metadata?.value } },
          tracking: { currentCacheKey: first?.cacheKey },
        }),
      );
      expect(next?.contents).toContain('a refused one reports park (Park) → Todo');
    });

    it('never lets an earlier call of the same visit, read again from the thread, replace the outcome a later one reported', async () => {
      const storage = (await createFactoryStorageForTests()).workItems;
      const prepared = await prepare(storage, 'review', 'issue', { id: 'delivery', stage: 'qa' });
      const entered = Date.parse(prepared.item.stageHistory.at(-1)!.enteredAt);
      const refused = toolMessage({
        id: 'assistant-refused',
        toolCallId: 'call-refused',
        toolName: 'task_check',
        createdAt: new Date(entered + 1_000),
        result: exitRefused({ reason: 'Not yet.' }),
      });
      const approvedCall = toolMessage({
        id: 'assistant-approved',
        toolCallId: 'call-approved',
        toolName: 'task_check',
        createdAt: new Date(entered + 2_000),
        result: exitApproved({ reason: 'Ship it.' }),
      });
      const reader = { listMessages: vi.fn(async () => ({ messages: [refused, approvedCall], hasMore: false })) };
      const processor = new FactoryPhaseStateProcessor({
        configVersion: 'rules-v1',
        boards: boardRegistryOf([delivery]),
        storage,
        messageReader: reader as never,
      });
      // The step records the approval; the refusal before it was never read.
      await processor.processInputStep(inputArgs(requestContext(), [approvedCall]));
      // The run's end walks the whole thread.
      await processor.reconcileBinding(prepared.binding);
      expect((await storage.get({ orgId: 'org-1', id: prepared.item.id }))!.metadata).toMatchObject({
        phaseOutcome: { outcome: 'ship', reason: 'Ship it.', toolCallId: 'call-approved' },
        outcomeCounts: { qa: { ship: 1 } },
      });
    });
  });

  describe('board-owned tool-result rules', () => {
    const approved = () => toolMessage({ result: { content: 'Plan approved. Proceed with implementation.' } });
    const stageOf = async (storage: WorkItemsStorage, id: string) =>
      (await storage.get({ orgId: 'org-1', id }))?.stages;

    it('holds a Work planning card until its planner’s plan is approved, then lets the planner move it', async () => {
      const cases = [
        { role: 'plan', message: approved(), released: true },
        { role: 'work', message: approved(), released: true },
        { role: 'triage', message: approved(), released: false },
        { role: 'plan', message: toolMessage({ result: { submittedPlan: { action: 'rejected' } } }), released: false },
        { role: 'plan', message: toolMessage({ state: 'error', result: 'boom' }), released: false },
      ] as const;
      for (const c of cases) {
        const storage = (await createFactoryStorageForTests()).workItems;
        const prepared = await prepare(storage, c.role);
        const boards = createTriageWorkRegistry();
        const transitionService = new FactoryTransitionService({ configVersion: 'rules-v1', boards, storage });
        const processor = new FactoryPhaseStateProcessor({
          configVersion: 'rules-v1',
          boards,
          storage,
          boardEngine: new DispatcherBoardEngine({ transitionService, workItems: storage, boards }),
        });
        await processor.processInputStep(inputArgs(requestContext(), [c.message]));
        // The tool's result never moves the card by itself.
        const card = await storage.get({ orgId: 'org-1', id: prepared.item.id });
        expect(card?.stages).toEqual(['planning']);
        const moved = await transitionService.transition({
          orgId: 'org-1',
          factoryProjectId: PROJECT_ID,
          workItemId: prepared.item.id,
          board: 'work',
          stage: 'execute',
          expectedRevision: card!.revision,
          actor: { type: 'agent', bindingId: prepared.binding.id, role: c.role },
          ingress: { type: 'agent', identity: `planner-moves-${c.role}` },
          cause: 'test',
        });
        if (c.released) {
          expect(moved).toMatchObject({ status: 'accepted' });
          expect(card?.metadata).toMatchObject({ planApprovedAt: expect.any(String) });
        } else {
          expect(moved).toMatchObject({ status: 'rejected' });
          expect(await stageOf(storage, prepared.item.id)).toEqual(['planning']);
        }
      }
    });

    it('moves an approved plan to Building when its own hosted run ends, even without optional plan fields', async () => {
      const storage = (await createFactoryStorageForTests()).workItems;
      const prepared = await prepare(storage, 'work');
      const boards = createTriageWorkRegistry();
      const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });
      await processor.processInputStep(
        inputArgs(requestContext(), [
          toolMessage({
            result: {
              content: 'Plan approved. Proceed with implementation.',
              submittedPlan: { title: undefined, path: undefined, action: 'approved' },
            },
          }),
        ]),
      );
      const card = await storage.get({ orgId: 'org-1', id: prepared.item.id });
      expect(card?.metadata).toMatchObject({ phaseExit: { phase: 'planning', tool: 'submit_plan' } });

      const transitionService = new FactoryTransitionService({ configVersion: 'rules-v1', boards, storage });
      const boardEngine = new DispatcherBoardEngine({ transitionService, workItems: storage, boards });
      const deps = { storage, boards, boardEngine };
      const expected = { phase: 'planning' };
      await applyPhaseOutcome(deps, { ...prepared.binding, id: 'another-binding' }, expected);
      expect(await stageOf(storage, prepared.item.id)).toEqual(['planning']);
      await applyPhaseOutcome(deps, prepared.binding, expected);
      expect(await stageOf(storage, prepared.item.id)).toEqual(['execute']);
    });

    it('reads an approved plan from the latest message when a continued run’s steps carry no tool results', async () => {
      const storage = (await createFactoryStorageForTests()).workItems;
      const prepared = await prepare(storage, 'work');
      const boards = createTriageWorkRegistry();
      const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });
      // A run continued after submit_plan's approval: its steps hold the tool call without its result.
      const signal = { id: 'signal-1', role: 'signal', createdAt: new Date(), content: { format: 2, parts: [] } };
      await processor.processInputStep({
        ...(inputArgs(requestContext(), [
          toolMessage({ createdAt: new Date(), result: { content: 'Plan approved. Proceed with implementation.' } }),
          signal,
        ]) as object),
        steps: [{ content: [{ type: 'tool-call', toolCallId: 'tool-call-1' }] }],
      } as never);
      const card = await storage.get({ orgId: 'org-1', id: prepared.item.id });
      expect(card?.metadata).toMatchObject({
        phaseExit: { phase: 'planning', tool: 'submit_plan', toolCallId: 'tool-call-1' },
      });
    });

    it('does not release a card that came back to Planning on the plan approved in its earlier visit', async () => {
      const storage = (await createFactoryStorageForTests()).workItems;
      const prepared = await prepare(storage, 'work');
      const boards = createTriageWorkRegistry();
      const transitionService = new FactoryTransitionService({ configVersion: 'rules-v1', boards, storage });
      const processor = new FactoryPhaseStateProcessor({
        configVersion: 'rules-v1',
        boards,
        storage,
        boardEngine: new DispatcherBoardEngine({ transitionService, workItems: storage, boards }),
      });
      await processor.processInputStep(inputArgs(requestContext(), [approved()]));
      // A person sends the card to Building and back; the old result is read again from the thread.
      for (const stage of ['execute', 'planning']) {
        await finishQueuedRunsForTests(storage);
        const current = (await storage.get({ orgId: 'org-1', id: prepared.item.id }))!;
        await expect(
          transitionService.transition({
            orgId: 'org-1',
            factoryProjectId: PROJECT_ID,
            workItemId: prepared.item.id,
            board: 'work',
            stage,
            expectedRevision: current.revision,
            actor: { type: 'human', userId: 'user-1' },
            ingress: { type: 'human', identity: `person-${stage}` },
            cause: 'test',
          }),
        ).resolves.toMatchObject({ status: 'accepted' });
      }
      await processor.processInputStep(inputArgs(requestContext(), [approved()]));
      const returned = (await storage.get({ orgId: 'org-1', id: prepared.item.id }))!;
      await expect(
        transitionService.transition({
          orgId: 'org-1',
          factoryProjectId: PROJECT_ID,
          workItemId: prepared.item.id,
          board: 'work',
          stage: 'execute',
          expectedRevision: returned.revision,
          actor: { type: 'agent', bindingId: prepared.binding.id, role: 'work' },
          ingress: { type: 'agent', identity: 'planner-moves-again' },
          cause: 'test',
        }),
      ).resolves.toMatchObject({ status: 'rejected', code: 'approval_required' });
    });

    it('records no approved plan for a card that is not in its exit tool’s phase', async () => {
      const storage = (await createFactoryStorageForTests()).workItems;
      const prepared = await prepare(storage, 'plan', 'issue', { id: 'work', stage: 'triage' });
      const boards = createTriageWorkRegistry();
      const transitionService = new FactoryTransitionService({ configVersion: 'rules-v1', boards, storage });
      const processor = new FactoryPhaseStateProcessor({
        configVersion: 'rules-v1',
        boards,
        storage,
        boardEngine: new DispatcherBoardEngine({ transitionService, workItems: storage, boards }),
      });
      await processor.processInputStep(inputArgs(requestContext(), [approved()]));
      const card = await storage.get({ orgId: 'org-1', id: prepared.item.id });
      expect(card?.stages).toEqual(['triage']);
      expect(card?.metadata).not.toHaveProperty('planApprovedAt');
      expect(card?.metadata).not.toHaveProperty('phaseExit');
    });

    it('gives PR review and custom boards none of Work’s submit_plan behaviour', async () => {
      const release = defineBoard({
        id: 'release',
        title: 'Release',
        initialPhase: 'intake',
        phases: {
          intake: { title: 'Intake', kind: 'resting', next: 'planning' },
          planning: { title: 'Planning', kind: 'working', role: 'plan', next: 'execute' },
          execute: { title: 'Execute', kind: 'terminal' },
        },
      });
      for (const board of [
        { id: 'work', stage: 'pr-review', source: 'pull-request' as const },
        { id: 'release', stage: 'planning', source: 'issue' as const },
      ]) {
        const storage = (await createFactoryStorageForTests()).workItems;
        const prepared = await prepare(storage, 'plan', board.source, board);
        const boards = createBoardRegistry({ boards: [release] });
        const transitionService = new FactoryTransitionService({ configVersion: 'rules-v1', boards, storage });
        const processor = new FactoryPhaseStateProcessor({
          configVersion: 'rules-v1',
          boards,
          storage,
          boardEngine: new DispatcherBoardEngine({ transitionService, workItems: storage, boards }),
        });
        await processor.processInputStep(inputArgs(requestContext(), [approved()]));
        expect(await stageOf(storage, prepared.item.id)).toEqual([board.stage]);
        expect(await storage.listDeferredDecisions('org-1', PROJECT_ID)).toEqual([]);
      }
    });

    it('lets the agent leave an exit tool’s phase only after that tool’s approved result, and never moves the card itself', async () => {
      const release = defineBoard({
        id: 'release',
        name: 'Release',
        initialPhase: 'intake',
        phases: {
          intake: { name: 'Intake', kind: 'resting', nextPhases: ['planning'] },
          planning: {
            name: 'Planning',
            kind: 'working',
            runner: { context: 'work' },
            exitTool: { id: 'submit_plan' },
            nextPhases: ['building', 'intake'],
          },
          building: { name: 'Building', kind: 'working', runner: { context: 'work' }, nextPhases: ['shipped'] },
          shipped: { name: 'Shipped', kind: 'terminal' },
        },
      });
      const cases = [
        { message: approved(), released: true },
        { message: toolMessage({ result: { content: 'Plan rejected.' } }), released: false },
        { message: toolMessage({ state: 'error', result: 'boom' }), released: false },
        { message: toolMessage({ toolName: 'ship_it', result: { content: 'Plan approved.' } }), released: false },
      ];
      for (const c of cases) {
        const storage = (await createFactoryStorageForTests()).workItems;
        const prepared = await prepare(storage, 'work', 'issue', { id: 'release', stage: 'planning' });
        const boards = createBoardRegistry({ boards: [release] });
        const transitionService = new FactoryTransitionService({ configVersion: 'rules-v1', boards, storage });
        const processor = new FactoryPhaseStateProcessor({
          configVersion: 'rules-v1',
          boards,
          storage,
          boardEngine: new DispatcherBoardEngine({ transitionService, workItems: storage, boards }),
        });
        await processor.processInputStep(inputArgs(requestContext(), [c.message]));
        const card = await storage.get({ orgId: 'org-1', id: prepared.item.id });
        expect(card?.stages).toEqual(['planning']);
        const moved = await transitionService.transition({
          orgId: 'org-1',
          factoryProjectId: PROJECT_ID,
          workItemId: prepared.item.id,
          board: 'release',
          stage: 'building',
          expectedRevision: card!.revision,
          actor: { type: 'agent', bindingId: prepared.binding.id, role: 'work' },
          ingress: { type: 'agent', identity: 'agent-leaves-planning' },
          cause: 'test',
        });
        expect(moved).toMatchObject(
          c.released ? { status: 'accepted' } : { status: 'rejected', code: 'approval_required' },
        );
      }
    });

    it('runs a custom board’s own tool rule with its board id', async () => {
      const onResult = vi.fn(() => undefined);
      const release = defineBoard({
        id: 'release',
        title: 'Release',
        initialPhase: 'intake',
        phases: {
          intake: { title: 'Intake', kind: 'resting', next: 'queued' },
          queued: { title: 'Queued', kind: 'working', role: 'work', next: 'shipped' },
          shipped: { title: 'Shipped', kind: 'terminal' },
        },
        tools: { ship_it: { onResult } },
      });
      const storage = (await createFactoryStorageForTests()).workItems;
      await prepare(storage, 'work', 'issue', { id: 'release', stage: 'queued' });
      const boards = createBoardRegistry({ boards: [release] });
      const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });
      await processor.processInputStep(inputArgs(requestContext(), [toolMessage({ toolName: 'ship_it' })]));
      expect(onResult).toHaveBeenCalledOnce();
      expect(onResult).toHaveBeenCalledWith(
        expect.objectContaining({ board: 'release', toolName: 'ship_it', configVersion: 'rules-v1' }),
      );
    });

    it('lets a custom exit tool’s own success move the card on, but not an agent or a failed call', async () => {
      const release = defineBoard({
        id: 'release',
        name: 'Release',
        initialPhase: 'intake',
        phases: {
          intake: { name: 'Intake', kind: 'resting', nextPhases: ['drafting'] },
          drafting: {
            name: 'Drafting',
            kind: 'working',
            runner: { context: 'work' },
            exitTool: 'publish_draft',
            nextPhases: ['shipping'],
          },
          shipping: { name: 'Shipping', kind: 'working', runner: { context: 'work' }, nextPhases: ['shipped'] },
          shipped: { name: 'Shipped', kind: 'terminal' },
        },
        tools: {
          publish_draft: {
            // Moves on whatever the call returned, so a failed call reaches the exit-tool gate.
            onResult: context =>
              context.item.stages[0] === 'drafting'
                ? {
                    type: 'transition',
                    idempotencyKey: `${context.ingress.id}:published:${context.result.status}`,
                    board: 'release',
                    stage: 'shipping',
                  }
                : undefined,
          },
        },
      });
      const setup = async () => {
        const storage = (await createFactoryStorageForTests()).workItems;
        const prepared = await prepare(storage, 'work', 'issue', { id: 'release', stage: 'drafting' });
        const boards = createBoardRegistry({ boards: [release] });
        const transitionService = new FactoryTransitionService({ configVersion: 'rules-v1', boards, storage });
        const processor = new FactoryPhaseStateProcessor({
          configVersion: 'rules-v1',
          boards,
          storage,
          boardEngine: new DispatcherBoardEngine({ transitionService, workItems: storage, boards }),
        });
        return { storage, prepared, transitionService, processor };
      };

      const failed = await setup();
      await failed.processor.processInputStep(
        inputArgs(requestContext(), [toolMessage({ toolName: 'publish_draft', state: 'error', result: 'boom' })]),
      );
      expect(await stageOf(failed.storage, failed.prepared.item.id)).toEqual(['drafting']);
      const byAgent = await failed.transitionService.transition({
        orgId: 'org-1',
        factoryProjectId: PROJECT_ID,
        workItemId: failed.prepared.item.id,
        board: 'release',
        stage: 'shipping',
        expectedRevision: failed.prepared.item.revision,
        actor: { type: 'agent', bindingId: failed.prepared.binding.id, role: 'work' },
        ingress: { type: 'agent', identity: 'agent-skips-the-exit-tool' },
        cause: 'test',
      });
      expect(byAgent).toMatchObject({ status: 'rejected', code: 'approval_required' });
      expect(byAgent.status === 'rejected' && byAgent.reason).toContain('Drafting ends when publish_draft succeeds');

      const succeeded = await setup();
      await succeeded.processor.processInputStep(
        inputArgs(requestContext(), [toolMessage({ toolName: 'publish_draft', result: { content: 'Published.' } })]),
      );
      expect(await stageOf(succeeded.storage, succeeded.prepared.item.id)).toEqual(['shipping']);
    });

    it('fails closed when the item’s board is not installed', async () => {
      const storage = (await createFactoryStorageForTests()).workItems;
      const prepared = await prepare(storage, 'plan');
      const boards = boardRegistryOf([]);
      const transitionService = new FactoryTransitionService({ configVersion: 'rules-v1', boards, storage });
      const processor = new FactoryPhaseStateProcessor({
        configVersion: 'rules-v1',
        boards,
        storage,
        boardEngine: new DispatcherBoardEngine({ transitionService, workItems: storage, boards }),
      });
      await processor.processInputStep(inputArgs(requestContext(), [approved()]));
      expect(await stageOf(storage, prepared.item.id)).toEqual(['planning']);
      expect(await storage.listDeferredDecisions('org-1', PROJECT_ID)).toEqual([]);
    });
  });

  it('records an approved plan on the card and keeps it in Planning for the next phase signal', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepare(storage, 'plan');
    const boards = createTriageWorkRegistry();
    const transitionService = new FactoryTransitionService({ configVersion: 'rules-v1', boards, storage });
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards,
      storage,
      boardEngine: new DispatcherBoardEngine({ transitionService, workItems: storage, boards }),
    });

    await processor.processInputStep(
      inputArgs(requestContext(), [
        toolMessage({ result: { content: 'Plan approved. Proceed with implementation.' } }),
      ]),
    );

    // The approval stamp bumps the revision; it is the phase's outcome, which Factory applies once the run ends.
    await expect(storage.get({ orgId: 'org-1', id: prepared.item.id })).resolves.toMatchObject({
      revision: 2,
      stages: ['planning'],
      metadata: { planApprovedAt: expect.any(String), phaseExit: { phase: 'planning', tool: 'submit_plan' } },
    });
    const signal = await processor.computeStateSignal(stateArgs(requestContext()));
    expect(signal).toMatchObject({
      attributes: { board: 'work', stage: 'planning', role: 'plan', revision: 2 },
    });
    expect(signal?.contents).toContain('Factory work phase: Planning (planning)');
    expect(signal?.contents).toContain('Reported outcome: advance (Plan approved) → Building.');
  });

  it('still records an approved plan when an unrelated write to the card lands first', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepare(storage, 'plan');
    const boards = createTriageWorkRegistry();
    const transitionService = new FactoryTransitionService({ configVersion: 'rules-v1', boards, storage });
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards,
      storage,
      boardEngine: new DispatcherBoardEngine({ transitionService, workItems: storage, boards }),
    });
    const update = storage.update.bind(storage);
    let raced = false;
    vi.spyOn(storage, 'update').mockImplementation(async args => {
      if (!raced && args.patch.metadata && 'phaseExit' in args.patch.metadata) {
        raced = true;
        // A webhook updates the card between the processor's read and its stamp.
        await update({
          orgId: 'org-1',
          id: prepared.item.id,
          userId: 'webhook',
          patch: { metadata: { lastWebhookAt: '2026-11-09T10:00:00.000Z' } },
        });
      }
      return update(args);
    });

    await processor.processInputStep(
      inputArgs(requestContext(), [
        toolMessage({ result: { content: 'Plan approved. Proceed with implementation.' } }),
      ]),
    );

    expect(raced).toBe(true);
    const card = await storage.get({ orgId: 'org-1', id: prepared.item.id });
    expect(card).toMatchObject({
      stages: ['planning'],
      metadata: { lastWebhookAt: '2026-11-09T10:00:00.000Z', phaseExit: { phase: 'planning', tool: 'submit_plan' } },
    });
    await expect(
      transitionService.transition({
        orgId: 'org-1',
        factoryProjectId: PROJECT_ID,
        workItemId: prepared.item.id,
        board: 'work',
        stage: 'execute',
        expectedRevision: card!.revision,
        actor: { type: 'agent', bindingId: prepared.binding.id, role: 'plan' },
        ingress: { type: 'agent', identity: 'plan-move-after-race' },
        cause: 'test',
      }),
    ).resolves.toMatchObject({ status: 'accepted', stage: 'execute' });
  });

  it('emits the persisted custom board and phase in the state signal', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const releaseBoard = defineBoard({
      id: 'release',
      title: 'Release',
      initialPhase: 'queued',
      phases: {
        queued: { title: 'Release Queue', kind: 'resting', next: 'shipped' },
        shipped: { title: 'Shipped', kind: 'terminal' },
      },
    });
    const prepared = await prepare(storage, 'work', 'issue', { id: 'release', stage: 'queued' });
    expect(prepared.item).toMatchObject({ board: 'release', stages: ['queued'] });
    expect(prepared.binding).toMatchObject({ status: 'active' });
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      storage,
      boards: boardRegistryOf([releaseBoard]),
    });

    const signal = await processor.computeStateSignal(stateArgs(requestContext()));

    expect(signal).toMatchObject({ attributes: { board: 'release', stage: 'queued' } });
    expect(signal?.contents).toContain('Factory release phase: Release Queue (queued)');
  });

  it("starts the phase's runner once when a tool rule re-enters the current stage", async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const board = defineBoard({
      id: 'custom',
      title: 'Custom',
      initialPhase: 'backlog',
      phases: {
        backlog: { title: 'Backlog', kind: 'resting', next: 'building' },
        building: {
          title: 'Building',
          kind: 'working',
          runner: { skill: 'build-it', context: 'builder' },
          next: 'done',
        },
        done: { title: 'Done', kind: 'terminal' },
      },
      tools: {
        request_restart: {
          onResult: () => ({
            type: 'transition' as const,
            idempotencyKey: 'restart',
            board: 'custom',
            stage: 'building',
            reenter: true,
          }),
        },
      },
    });
    const boards = boardRegistryOf([board]);
    const prepared = await prepare(storage, 'builder', 'issue', { id: 'custom', stage: 'building' });
    const reader = {
      listMessages: vi.fn(async () => ({ messages: [toolMessage({ toolName: 'request_restart' })], hasMore: false })),
    };
    const transitionService = new FactoryTransitionService({ configVersion: 'rules-v1', boards, storage });
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      storage,
      boards,
      boardEngine: new DispatcherBoardEngine({ transitionService, workItems: storage, boards }),
      messageReader: reader as never,
    });

    await processor.reconcileBinding(prepared.binding);
    await processor.reconcileBinding(prepared.binding);
    // The deferred dispatcher later replays the stored decision with the same ingress identity.
    const item = await storage.get({ orgId: 'org-1', id: prepared.item.id });
    await transitionService.transition({
      orgId: 'org-1',
      factoryProjectId: PROJECT_ID,
      workItemId: prepared.item.id,
      board: 'custom',
      stage: 'building',
      reenter: true,
      expectedRevision: item!.revision,
      actor: { type: 'system', id: 'factory-rule-dispatcher' },
      ingress: { type: 'rule', identity: 'decision:restart' },
      cause: 'tool_result_rule',
      causalChain: [],
    });

    const queued = (await storage.listDeferredDecisions('org-1', PROJECT_ID)).filter(
      entry => entry.decision.type === 'invokeSkill',
    );
    // Re-entering supersedes the run in flight and resumes the skill.
    expect(queued).toEqual([
      expect.objectContaining({
        decision: expect.objectContaining({
          role: 'builder',
          skillName: 'build-it',
          cancelInFlight: true,
          resume: true,
          idempotencyKey: expect.stringMatching(/:building:build-it$/),
        }),
      }),
    ]);
  });

  it("keeps a tool-result move the host's board engine refused undone when the dispatcher replays it", async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const board = defineBoard({
      id: 'custom',
      title: 'Custom',
      initialPhase: 'backlog',
      phases: {
        backlog: { title: 'Backlog', kind: 'resting', next: 'building' },
        building: { title: 'Building', kind: 'working', runner: { context: 'builder' }, next: 'done' },
        done: { title: 'Done', kind: 'terminal' },
      },
      tools: {
        finish: {
          onResult: () => ({ type: 'transition' as const, idempotencyKey: 'finish', board: 'custom', stage: 'done' }),
        },
      },
    });
    const boards = boardRegistryOf([board]);
    const prepared = await prepare(storage, 'builder', 'issue', { id: 'custom', stage: 'building' });
    const reader = {
      listMessages: vi.fn(async () => ({ messages: [toolMessage({ toolName: 'finish' })], hasMore: false })),
    };
    const transitionService = new FactoryTransitionService({ configVersion: 'rules-v1', boards, storage });
    const defaultEngine = new DispatcherBoardEngine({ transitionService, workItems: storage, boards });
    const asked: string[] = [];
    // A host engine that refuses a move an agent's tool result asks for, but would take the same move from a rule.
    const boardEngine: FactoryBoardEngine = {
      requestMove: async request => {
        asked.push(request.cause ?? 'none');
        if (request.cause !== 'tool_result_rule') return defaultEngine.requestMove(request);
        return {
          status: 'rejected',
          transitionId: 'host-refusal',
          itemId: request.workItemId,
          code: 'forbidden',
          reason: 'Agents cannot close cards on this host.',
        };
      },
      requestPlacement: placement => defaultEngine.requestPlacement(placement),
      runEnded: (binding, engine) => defaultEngine.runEnded(binding, engine),
    };
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      storage,
      boards,
      boardEngine,
      messageReader: reader as never,
    });

    await processor.reconcileBinding(prepared.binding);
    const dispatcher = new FactoryDecisionDispatcher({
      controller: { listActiveThreadRuns: () => [] } as never,
      storage,
      boards,
      transitionService,
      boardEngine,
      ownerId: 'replay-worker',
    });
    await dispatcher.runOnce(new Date(Date.now() + 60_000));

    expect(asked).toEqual(['tool_result_rule']);
    expect((await storage.get({ orgId: 'org-1', id: prepared.item.id }))?.stages).toEqual(['building']);
    expect(
      (await storage.listDeferredDecisions('org-1', PROJECT_ID)).find(entry => entry.idempotencyKey === 'finish'),
    ).toMatchObject({
      status: 'failed',
      lastError: expect.stringContaining('Agents cannot close cards on this host.'),
    });
  });

  it('ingests custom-phase persisted results once and retains their cursor and provenance', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const onResult = vi.fn(() => ({
      type: 'transition' as const,
      board: 'release',
      stage: 'shipped',
      idempotencyKey: 'release-shipped',
    }));
    const release = defineBoard({
      id: 'release',
      title: 'Release',
      initialPhase: 'queued',
      phases: {
        queued: { title: 'Queue', kind: 'resting', next: 'shipping' },
        shipping: { title: 'Publishing release', kind: 'working', role: 'publisher', next: 'shipped' },
        shipped: { title: 'Shipped', kind: 'terminal' },
      },
      tools: { ship_it: { onResult } },
    });
    const prepared = await prepare(storage, 'publisher', 'issue', { id: 'release', stage: 'shipping' });
    const message = toolMessage({ toolName: 'ship_it' });
    const reader = { listMessages: vi.fn(async () => ({ messages: [message], hasMore: false })) };
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'release-v1',
      storage,
      boards: boardRegistryOf([release]),
      messageReader: reader as never,
    });
    await processor.reconcileBinding(prepared.binding);
    await processor.reconcileBinding(prepared.binding);
    expect(onResult).toHaveBeenCalledOnce();
    expect(onResult).toHaveBeenCalledWith(
      expect.objectContaining({
        board: 'release',
        item: expect.objectContaining({ stages: ['shipping'] }),
        configVersion: 'release-v1',
      }),
    );
    expect(await storage.listDeferredDecisions('org-1', PROJECT_ID)).toEqual([
      expect.objectContaining({ decision: expect.objectContaining({ board: 'release', stage: 'shipped' }) }),
    ]);
    expect(await storage.getToolResultCursor('org-1', PROJECT_ID, prepared.binding.id)).toMatchObject({
      lastMessageCreatedAt: message.createdAt,
    });
    expect((await processor.computeStateSignal(stateArgs(requestContext())))?.contents).toContain(
      'Publishing release (shipping)',
    );
  });

  it("acts on a shared thread's tool result only from the binding of the role whose phase works the card", async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const onResult = vi.fn(() => ({
      type: 'transition' as const,
      board: 'release',
      stage: 'shipped',
      idempotencyKey: 'release-shipped',
    }));
    const release = defineBoard({
      id: 'release',
      title: 'Release',
      initialPhase: 'queued',
      phases: {
        queued: { title: 'Queue', kind: 'resting', next: 'preparing' },
        preparing: { title: 'Preparing', kind: 'working', runner: { context: 'preparer' }, next: 'shipping' },
        shipping: { title: 'Shipping', kind: 'working', runner: { context: 'publisher' }, next: 'shipped' },
        shipped: { title: 'Shipped', kind: 'terminal' },
      },
      tools: { ship_it: { onResult } },
    });
    // Both roles' runs write to the card's one session thread, and both bindings are still active.
    const preparer = await prepare(storage, 'preparer', 'issue', { id: 'release', stage: 'preparing' });
    const publisher = await storage.prepareRunStart({
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: PROJECT_ID,
      workItem: { id: preparer.item.id, input: { title: preparer.item.title, stages: ['preparing'], sessions: {} } },
      role: 'publisher',
      session: { sessionId: 'resource-1', branch: 'factory/issue-1', threadId: 'thread-1' },
      resourceId: 'resource-1',
      kickoffKey: 'kickoff-2',
      kickoffMessage: null,
    });
    await storage.update({ orgId: 'org-1', userId: 'user-1', id: preparer.item.id, patch: { stages: ['shipping'] } });
    const reader = {
      listMessages: vi.fn(async () => ({ messages: [toolMessage({ toolName: 'ship_it' })], hasMore: false })),
    };
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'release-v1',
      storage,
      boards: boardRegistryOf([release]),
      messageReader: reader as never,
    });

    await processor.reconcileBinding(preparer.binding);
    expect(onResult).not.toHaveBeenCalled();
    await processor.reconcileBinding(publisher.binding);
    expect(onResult).toHaveBeenCalledOnce();
    expect(
      (await storage.listDeferredDecisions('org-1', PROJECT_ID)).map(record => [record.decision.type, record.actor]),
    ).toEqual([['transition', expect.objectContaining({ bindingId: publisher.binding.id, role: 'publisher' })]]);
  });

  it("doesn't act again on a shared thread's tool result another role's binding acted on, once the card is done", async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const onResult = vi.fn(() => ({
      type: 'transition' as const,
      board: 'release',
      stage: 'shipped',
      idempotencyKey: 'release-shipped',
    }));
    const release = defineBoard({
      id: 'release',
      title: 'Release',
      initialPhase: 'queued',
      phases: {
        queued: { title: 'Queue', kind: 'resting', next: 'preparing' },
        preparing: { title: 'Preparing', kind: 'working', runner: { context: 'preparer' }, next: 'shipping' },
        shipping: { title: 'Shipping', kind: 'working', runner: { context: 'publisher' }, next: 'shipped' },
        shipped: { title: 'Shipped', kind: 'terminal' },
      },
      tools: { ship_it: { onResult } },
    });
    // Both roles' runs write to the card's one session thread, and both bindings are still active.
    const preparer = await prepare(storage, 'preparer', 'issue', { id: 'release', stage: 'preparing' });
    const publisher = await storage.prepareRunStart({
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: PROJECT_ID,
      workItem: { id: preparer.item.id, input: { title: preparer.item.title, stages: ['preparing'], sessions: {} } },
      role: 'publisher',
      session: { sessionId: 'resource-1', branch: 'factory/issue-1', threadId: 'thread-1' },
      resourceId: 'resource-1',
      kickoffKey: 'kickoff-2',
      kickoffMessage: null,
    });
    await storage.update({ orgId: 'org-1', userId: 'user-1', id: preparer.item.id, patch: { stages: ['shipping'] } });
    const reader = {
      listMessages: vi.fn(async () => ({ messages: [toolMessage({ toolName: 'ship_it' })], hasMore: false })),
    };
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'release-v1',
      storage,
      boards: boardRegistryOf([release]),
      messageReader: reader as never,
    });

    await processor.reconcileBinding(publisher.binding);
    expect(onResult).toHaveBeenCalledOnce();
    // The card is done, and the final reconcile of every binding still on it reads the thread,
    // the preparer's for the first time since the publisher's call.
    await storage.update({ orgId: 'org-1', userId: 'user-1', id: preparer.item.id, patch: { stages: ['shipped'] } });
    await processor.reconcileBinding(preparer.binding);
    expect(onResult).toHaveBeenCalledOnce();
    expect(
      (await storage.listDeferredDecisions('org-1', PROJECT_ID)).map(record => [record.decision.type, record.actor]),
    ).toEqual([['transition', expect.objectContaining({ bindingId: publisher.binding.id, role: 'publisher' })]]);
  });

  it("acts on a shared thread's tool result only from the role that made it, once the card is done", async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const onResult = vi.fn(() => ({
      type: 'transition' as const,
      board: 'release',
      stage: 'shipped',
      idempotencyKey: 'release-shipped',
    }));
    const board = defineBoard({
      id: 'release',
      title: 'Release',
      initialPhase: 'queued',
      phases: {
        queued: { title: 'Queue', kind: 'resting', next: 'preparing' },
        preparing: { title: 'Preparing', kind: 'working', runner: { context: 'preparer' }, next: 'shipping' },
        shipping: { title: 'Shipping', kind: 'working', runner: { context: 'publisher' }, next: 'shipped' },
        shipped: { title: 'Shipped', kind: 'terminal' },
      },
      tools: { ship_it: { onResult } },
    });
    const preparer = await prepare(storage, 'preparer', 'issue', { id: 'release', stage: 'preparing' });
    const publisher = await storage.prepareRunStart({
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: PROJECT_ID,
      workItem: { id: preparer.item.id, input: { title: preparer.item.title, stages: ['preparing'], sessions: {} } },
      role: 'publisher',
      session: { sessionId: 'resource-1', branch: 'factory/issue-1', threadId: 'thread-1' },
      resourceId: 'resource-1',
      kickoffKey: 'kickoff-2',
      kickoffMessage: null,
    });
    await storage.update({ orgId: 'org-1', userId: 'user-1', id: preparer.item.id, patch: { stages: ['shipping'] } });
    // The publisher's run makes the call while the card ships; the card is done before anyone reads it.
    await new Promise(resolve => setTimeout(resolve, 5));
    const madeAt = new Date();
    await new Promise(resolve => setTimeout(resolve, 5));
    await storage.update({ orgId: 'org-1', userId: 'user-1', id: preparer.item.id, patch: { stages: ['shipped'] } });
    const reader = {
      listMessages: vi.fn(async () => ({
        messages: [toolMessage({ toolName: 'ship_it', createdAt: madeAt })],
        hasMore: false,
      })),
    };
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'release-v1',
      storage,
      boards: boardRegistryOf([board]),
      messageReader: reader as never,
    });

    await processor.reconcileBinding(preparer.binding);
    await processor.reconcileBinding(publisher.binding);

    expect(
      (await storage.listDeferredDecisions('org-1', PROJECT_ID)).map(record => [record.decision.type, record.actor]),
    ).toEqual([['transition', expect.objectContaining({ bindingId: publisher.binding.id, role: 'publisher' })]]);
  });

  it("leaves a shared thread's tool result to the binding whose rule acts on it, whichever reads it first", async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    // The rule ships the card only for the publisher's own call.
    const onResult = vi.fn((context: { actor: { role?: string } }) =>
      context.actor.role === 'publisher'
        ? { type: 'transition' as const, board: 'release', stage: 'shipped', idempotencyKey: 'release-shipped' }
        : undefined,
    );
    const board = defineBoard({
      id: 'release',
      title: 'Release',
      initialPhase: 'queued',
      phases: {
        queued: { title: 'Queue', kind: 'resting', next: 'preparing' },
        preparing: { title: 'Preparing', kind: 'working', runner: { context: 'preparer' }, next: 'shipping' },
        shipping: { title: 'Shipping', kind: 'working', runner: { context: 'publisher' }, next: 'shipped' },
        shipped: { title: 'Shipped', kind: 'terminal' },
      },
      tools: { ship_it: { onResult } },
    });
    const preparer = await prepare(storage, 'preparer', 'issue', { id: 'release', stage: 'preparing' });
    const publisher = await storage.prepareRunStart({
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: PROJECT_ID,
      workItem: { id: preparer.item.id, input: { title: preparer.item.title, stages: ['preparing'], sessions: {} } },
      role: 'publisher',
      session: { sessionId: 'resource-1', branch: 'factory/issue-1', threadId: 'thread-1' },
      resourceId: 'resource-1',
      kickoffKey: 'kickoff-2',
      kickoffMessage: null,
    });
    await storage.update({ orgId: 'org-1', userId: 'user-1', id: preparer.item.id, patch: { stages: ['shipped'] } });
    const reader = {
      listMessages: vi.fn(async () => ({ messages: [toolMessage({ toolName: 'ship_it' })], hasMore: false })),
    };
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'release-v1',
      storage,
      boards: boardRegistryOf([board]),
      messageReader: reader as never,
    });

    await processor.reconcileBinding(preparer.binding);
    await processor.reconcileBinding(publisher.binding);

    expect(
      (await storage.listDeferredDecisions('org-1', PROJECT_ID)).map(record => [record.decision.type, record.actor]),
    ).toEqual([['transition', expect.objectContaining({ bindingId: publisher.binding.id, role: 'publisher' })]]);
  });

  it("acts once on a shared thread's tool result two bindings read at the same time", async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    // Both reads get past every check before either commits, and each keys its move by its own ingress.
    let entered = 0;
    let release!: () => void;
    const together = new Promise<void>(resolve => (release = resolve));
    const onResult = vi.fn(async (context: { ingress: { id: string } }) => {
      if (++entered === 2) release();
      await together;
      return {
        type: 'transition' as const,
        board: 'release',
        stage: 'shipped',
        idempotencyKey: `${context.ingress.id}:published`,
      };
    });
    const board = defineBoard({
      id: 'release',
      title: 'Release',
      initialPhase: 'queued',
      phases: {
        queued: { title: 'Queue', kind: 'resting', next: 'preparing' },
        preparing: { title: 'Preparing', kind: 'working', runner: { context: 'preparer' }, next: 'shipping' },
        shipping: { title: 'Shipping', kind: 'working', runner: { context: 'publisher' }, next: 'shipped' },
        shipped: { title: 'Shipped', kind: 'terminal' },
      },
      tools: { ship_it: { onResult } },
    });
    const preparer = await prepare(storage, 'preparer', 'issue', { id: 'release', stage: 'preparing' });
    const publisher = await storage.prepareRunStart({
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: PROJECT_ID,
      workItem: { id: preparer.item.id, input: { title: preparer.item.title, stages: ['preparing'], sessions: {} } },
      role: 'publisher',
      session: { sessionId: 'resource-1', branch: 'factory/issue-1', threadId: 'thread-1' },
      resourceId: 'resource-1',
      kickoffKey: 'kickoff-2',
      kickoffMessage: null,
    });
    await storage.update({ orgId: 'org-1', userId: 'user-1', id: preparer.item.id, patch: { stages: ['shipped'] } });
    const reader = {
      listMessages: vi.fn(async () => ({ messages: [toolMessage({ toolName: 'ship_it' })], hasMore: false })),
    };
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'release-v1',
      storage,
      boards: boardRegistryOf([board]),
      messageReader: reader as never,
    });

    await Promise.all([processor.reconcileBinding(preparer.binding), processor.reconcileBinding(publisher.binding)]);

    expect(onResult).toHaveBeenCalledTimes(2);
    expect(await storage.listDeferredDecisions('org-1', PROJECT_ID)).toHaveLength(1);
  });

  it.each([['unknown'], ['planning'], ['shipping', 'queued']])(
    'fails closed for invalid installed-board phases %j',
    async (...stages) => {
      const storage = (await createFactoryStorageForTests()).workItems;
      const onResult = vi.fn(() => undefined);
      const release = defineBoard({
        id: 'release',
        title: 'Release',
        initialPhase: 'queued',
        phases: {
          queued: { title: 'Queue', kind: 'resting', next: 'shipping' },
          shipping: { title: 'Shipping', kind: 'working', role: 'publisher', next: 'shipped' },
          shipped: { title: 'Shipped', kind: 'terminal' },
        },
        tools: { ship_it: { onResult } },
      });
      const prepared = await prepare(storage, 'publisher', 'issue', { id: 'release', stage: 'shipping' });
      await storage.update({ orgId: 'org-1', userId: 'user-1', id: prepared.item.id, patch: { stages } });
      const reader = {
        listMessages: vi.fn(async () => ({ messages: [toolMessage({ toolName: 'ship_it' })], hasMore: false })),
      };
      const processor = new FactoryPhaseStateProcessor({
        configVersion: 'rules-v1',
        storage,
        boards: createBoardRegistry({ boards: [release] }),
        messageReader: reader as never,
      });
      await processor.reconcileBinding(prepared.binding);
      await processor.processInputStep(inputArgs(requestContext(), [toolMessage({ toolName: 'ship_it' })]));
      expect(onResult).not.toHaveBeenCalled();
      expect(reader.listMessages).not.toHaveBeenCalled();
      expect(await processor.computeStateSignal(stateArgs(requestContext()))).toBeUndefined();
    },
  );

  it.each([
    { board: 'missing', stage: 'shipped' },
    { board: 'release', stage: 'unknown' },
    { board: 'release', stage: 'planning' },
    { board: 'work', stage: 'planning' },
  ])('rejects invalid tool-result target $board/$stage before persistence', async target => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const release = defineBoard({
      id: 'release',
      title: 'Release',
      initialPhase: 'queued',
      phases: {
        queued: { title: 'Queue', kind: 'resting', next: 'shipping' },
        shipping: { title: 'Shipping', kind: 'working', role: 'triage', next: 'shipped' },
        shipped: { title: 'Shipped', kind: 'terminal' },
      },
      tools: { ship_it: { onResult: () => ({ type: 'transition', ...target, idempotencyKey: 'invalid-target' }) } },
    });
    const prepared = await prepare(storage, 'triage', 'issue', { id: 'release', stage: 'shipping' });
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'release-v1',
      storage,
      boards: createBoardRegistry({ boards: [release] }),
    });
    await processor.processInputStep(inputArgs(requestContext(), [toolMessage({ toolName: 'ship_it' })]));
    const identity = JSON.stringify([prepared.binding.id, 'thread-1', 'assistant-1', 'tool-call-1']);
    expect(await storage.getTransitionResultByIngress('org-1', PROJECT_ID, identity)).toMatchObject({
      status: 'rejected',
      code: 'rule_error',
    });
    expect(await storage.listDeferredDecisions('org-1', PROJECT_ID)).toEqual([]);
    const signal = await processor.computeStateSignal(stateArgs(requestContext()));
    expect(signal?.contents).toContain('Shipping (shipping)');
    expect(signal?.contents).not.toContain('triageType');
    expect(signal?.contents).not.toContain('Planning autonomously');
  });

  it('uses completed step results to avoid reconciling unrelated historical messages', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage);
    const onResult = vi.fn(() => undefined);
    const boards = createToolRuleTestRegistry({ submit_plan: { onResult } });
    const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });
    const args = inputArgs(requestContext(), [
      toolMessage({ id: 'historical', toolCallId: 'historical-call' }),
      toolMessage({ id: 'current', toolCallId: 'tool-call-1' }),
    ]);

    await processor.processInputStep(args);

    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ assistantMessageId: 'current' }));
  });

  it('binds continuation ingress to the newest assistant message when tool-call IDs repeat', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage);
    const onResult = vi.fn(() => undefined);
    const boards = createToolRuleTestRegistry({ submit_plan: { onResult } });
    const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });

    await processor.processInputStep(
      inputArgs(requestContext(), [
        toolMessage({ id: 'older-assistant', toolCallId: 'tool-call-1' }),
        toolMessage({ id: 'current-assistant', toolCallId: 'tool-call-1' }),
      ]),
    );

    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ assistantMessageId: 'current-assistant' }));
  });

  it('normalizes errors and persists rule decisions before returning', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage);
    const onResult = vi.fn(context => {
      expect(context.result).toEqual({ status: 'error', value: { message: 'approval failed' } });
      return {
        type: 'notify' as const,
        title: 'Plan failed',
        body: 'Inspect the plan result.',
        level: 'warning' as const,
        idempotencyKey: 'notify-plan-failure',
      };
    });
    const boards = createToolRuleTestRegistry({ submit_plan: { onResult } });
    const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });

    await processor.processInputStep(
      inputArgs(requestContext(), [toolMessage({ state: 'error', result: new Error('approval failed') })]),
    );

    expect(onResult).toHaveBeenCalledTimes(1);
    await expect(storage.listDeferredDecisions('org-1', PROJECT_ID)).resolves.toEqual([
      expect.objectContaining({ idempotencyKey: 'notify-plan-failure', status: 'pending' }),
    ]);
  });

  it('pre-approves a skill run queued by the bound agent’s own tool result', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepare(storage);
    const boards = createToolRuleTestRegistry({
      submit_plan: {
        onResult: () => ({
          type: 'invokeSkill' as const,
          idempotencyKey: 'open-change-request',
          role: 'work',
          prompt: 'Open the pull request.',
        }),
      },
    });
    const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });

    await processor.processInputStep(inputArgs(requestContext(), [toolMessage()]));

    await expect(storage.listDeferredDecisions('org-1', PROJECT_ID)).resolves.toEqual([
      expect.objectContaining({
        idempotencyKey: 'open-change-request',
        approvedBy: `agent:${prepared.binding.id}`,
        approvedAt: expect.any(Date),
      }),
    ]);
  });

  it('records invalid rule output as a typed rule error without enqueuing an effect', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepare(storage);
    const boards = createToolRuleTestRegistry({
      submit_plan: {
        onResult: () =>
          ({
            type: 'notify',
            idempotencyKey: 'invalid-effect',
            title: 'Invalid',
            arbitraryUrl: 'https://secret.test',
          }) as never,
      },
    });
    const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });

    await processor.processInputStep(inputArgs(requestContext(), [toolMessage()]));

    const identity = JSON.stringify([prepared.binding.id, 'thread-1', 'assistant-1', 'tool-call-1']);
    await expect(storage.getTransitionResultByIngress('org-1', PROJECT_ID, identity)).resolves.toMatchObject({
      status: 'rejected',
      code: 'rule_error',
    });
    await expect(storage.listDeferredDecisions('org-1', PROJECT_ID)).resolves.toEqual([]);
  });

  it('commits a tool-result transition before the immediately following phase signal', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage);
    const boards = createToolRuleTestRegistry({
      submit_plan: {
        onResult: () => ({
          type: 'transition',
          board: 'work',
          stage: 'execute',
          idempotencyKey: 'approved-plan-transition',
        }),
      },
    });
    const transitionService = new FactoryTransitionService({ configVersion: 'rules-v1', boards, storage });
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards,
      storage,
      boardEngine: new DispatcherBoardEngine({ transitionService, workItems: storage, boards }),
    });
    const context = requestContext();

    await processor.processInputStep(
      inputArgs(context, [toolMessage({ result: { content: 'Plan approved. Proceed with implementation.' } })]),
    );
    const signal = await processor.computeStateSignal(stateArgs(context));

    // Approval stamps planApprovedAt (revision 2) before the move (revision 3).
    expect(signal).toMatchObject({ attributes: { stage: 'execute', revision: 3 } });
    expect(signal?.contents).toContain('Factory work phase: Building (execute)');
  });

  it('tells a parked card`s agent to transition back before resuming, and only then', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepare(storage);
    const boards = createTriageWorkRegistry();
    const service = new FactoryTransitionService({ configVersion: 'rules-v1', boards, storage });
    const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });

    const working = await processor.computeStateSignal(stateArgs(requestContext()));
    expect(working?.contents).not.toContain('rests in Intake');

    const parked = await service.transition({
      orgId: 'org-1',
      factoryProjectId: PROJECT_ID,
      workItemId: prepared.item.id,
      board: 'work',
      stage: 'intake',
      expectedRevision: prepared.item.revision,
      actor: { type: 'human', id: 'user-1' },
      ingress: { type: 'human', identity: 'park-1' },
      cause: 'board_drag',
    });
    expect(parked.status).toBe('accepted');

    const resting = await processor.computeStateSignal(stateArgs(requestContext()));
    expect(resting?.contents).toContain('Factory work phase: Intake (intake)');
    expect(resting?.contents).toContain('rests in Intake');
    expect(resting?.contents).toContain('a person moves it on from the Factory board when the work should resume');
    expect(resting?.contents).not.toContain('Outcomes:');
  });

  it("names where each outcome goes and which phase opens change requests, from the card's own board, so skills never assume Work's keys", async () => {
    // `makeGrants` lets Make open change requests too.
    const shipBoard = (makeGrants = false, checkName = 'Check') =>
      defineBoard({
        id: 'ship',
        name: 'Ship',
        initialPhase: 'inbox',
        phases: {
          inbox: { name: 'Inbox', kind: 'resting', nextPhases: ['think', 'pr', 'dropped'] },
          think: { name: 'Think', kind: 'working', runner: { context: 'triage' }, nextPhases: ['inbox', 'make'] },
          make: {
            name: 'Make',
            kind: 'working',
            runner: { context: 'work' },
            nextPhases: ['check', 'pr'],
            ...(makeGrants ? { tools: ['source_control_create_change_request'] as const } : {}),
          },
          check: {
            tools: ['source_control_create_change_request', 'source_control_review_change_request', 'deploy_preview'],
            exitTool: { id: 'source_control_create_change_request', approved: 'pass' },
            name: checkName,
            kind: 'working',
            runner: { context: 'review' },
            outcomes: [
              { key: 'pass', label: 'Passed', to: 'pr' },
              { key: 'fix', label: 'Needs fixes', to: 'make' },
            ],
            nextPhases: ['make', 'pr', 'inbox'],
          },
          pr: {
            name: 'PR',
            kind: 'working',
            runner: { context: 'review' },
            tools: ['source_control_review_change_request'],
            outcomes: [
              { key: 'approve', label: 'Approved', to: 'pr' },
              { key: 'drop', label: 'Dropped', to: 'dropped' },
            ],
            nextPhases: ['shipped', 'dropped'],
          },
          shipped: { name: 'Shipped', kind: 'terminal' },
          dropped: { name: 'Dropped', kind: 'terminal' },
        },
      });
    const ship = shipBoard();
    const signalAt = async (role: string, stage: string, board: InstalledBoard = ship) => {
      const storage = (await createFactoryStorageForTests()).workItems;
      await prepare(storage, role, 'issue', { id: 'ship', stage });
      const processor = new FactoryPhaseStateProcessor({
        configVersion: 'rules-v1',
        boards: createBoardRegistry({ boards: [board] }),
        storage,
      });
      return processor.computeStateSignal(stateArgs(requestContext()));
    };

    const signal = await signalAt('work', 'make');
    expect(signal?.contents).toContain(
      'Outcomes: check: Check → Check (check, working, review context); pr: PR → PR (pr, working, review context, pull request review)\n',
    );
    expect(signal?.contents).toContain(
      'Opening change requests: only Check (check, working, review context) opens them; Factory refuses source_control_create_change_request from this phase unless the card already has a change request or it targets another repository.\n',
    );
    expect(signal?.contents).not.toContain('phases by part');
    // Every other tool a phase grants: the session learns where it may call it.
    expect(signal?.contents).toContain(
      'Tools Factory refuses in this phase: source_control_review_change_request (only Check (check, working, review context); PR (pr, working, review context, pull request review)), deploy_preview (only Check (check, working, review context)).\n',
    );

    const check = await signalAt('review', 'check');
    expect(check?.contents).toContain(
      'Outcomes: pass: Passed → PR (pr, working, review context, pull request review) [source_control_create_change_request approved]; fix: Needs fixes → Make (make, working, work context)\n',
    );
    expect(check?.contents).toContain('End this phase with source_control_create_change_request.');
    expect(check?.contents).not.toContain("Report one with factory_report_outcome when this phase's work ends.");
    expect(check?.contents).toContain(
      'Opening change requests: this phase opens them with source_control_create_change_request.\n',
    );
    expect(check?.contents).toContain(
      "Phase tools: this phase grants source_control_review_change_request, deploy_preview; Factory refuses them to sessions working phases that don't.\n",
    );
    expect(check?.contents).not.toContain('Tools Factory refuses in this phase');
    expect(check?.contents).toContain(
      'This phase ends with source_control_create_change_request. An approved call reports pass (Passed) → PR;',
    );

    const pr = await signalAt('review', 'pr');
    expect(pr?.contents).toContain(
      'Outcomes: approve: Approved → PR (pr, working, review context, pull request review); drop: Dropped → Dropped (dropped, canceled)\n',
    );
    expect(pr?.contents).toContain("Report one with factory_report_outcome when this phase's work ends.");
    expect(pr?.contents).toContain('Opening change requests: only Check (check, working, review context) opens them;');
    expect(pr?.contents).toContain('Phase tools: this phase grants source_control_review_change_request;');
    expect(pr?.contents).toContain(
      'Tools Factory refuses in this phase: deploy_preview (only Check (check, working, review context)).\n',
    );

    // A phase that grants it still learns which other phases do, so a skill never takes it for the only one.
    const make = await signalAt('work', 'make', shipBoard(true));
    expect(make?.contents).toContain(
      'Opening change requests: this phase opens them with source_control_create_change_request, and so does Check (check, working, review context).\n',
    );

    // Renaming a granting phase rewrites the signal of a phase that names it only for its grants.
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage, 'review', 'issue', { id: 'ship', stage: 'pr' });
    const boards = new Map([['ship', ship]]);
    const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });
    const context = requestContext();
    const first = await processor.computeStateSignal(stateArgs(context));
    boards.set('ship', shipBoard(false, 'Verify'));
    const renamed = await processor.computeStateSignal(
      stateArgs(context, {
        contextWindow: { hasSnapshot: true },
        lastSnapshot: { metadata: { value: first?.metadata?.value } },
        tracking: { currentCacheKey: first?.cacheKey },
      }),
    );
    expect(renamed?.contents).toContain('deploy_preview (only Verify (check, working, review context))');
  });

  it('does nothing for sessions that were never Factory-bound', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const boards = createTriageWorkRegistry();
    const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });

    await expect(processor.processInputStep(inputArgs(requestContext(), [toolMessage()]))).resolves.toBeUndefined();
    await expect(processor.computeStateSignal(stateArgs(requestContext()))).resolves.toBeUndefined();
  });

  it('emits phase state for a server-started bound turn without an authenticated user context', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage);
    const boards = createTriageWorkRegistry();
    const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });

    const signal = await processor.computeStateSignal(stateArgs(requestContext({ authenticated: false })));

    expect(signal).toMatchObject({
      attributes: {
        status: 'active',
        board: 'work',
        stage: 'planning',
        role: 'work',
      },
    });
    expect(signal?.attributes).not.toHaveProperty('modelId');
    expect(signal?.attributes).not.toHaveProperty('thinkingLevel');
    expect(signal?.contents).toContain('Revision: 1');
    expect(signal?.contents).not.toContain('Runtime:');
  });

  it('re-emits phase state when either review runtime field changes', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage, 'review', 'pull-request', { id: 'review', stage: 'review' });
    // The card keeps its project on the retired Review board.
    const boards = createBoardRegistry({ boards: [reviewBoard] });
    const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });
    const first = await processor.computeStateSignal(stateArgs(requestContext()));
    const priorState = {
      contextWindow: { hasSnapshot: true },
      lastSnapshot: { metadata: { value: first?.metadata?.value } },
      tracking: { currentCacheKey: first?.cacheKey },
    };
    const modelChanged = await processor.computeStateSignal(
      stateArgs(requestContext({ modelId: 'openai/gpt-5.5' }), priorState),
    );
    const reasoningChanged = await processor.computeStateSignal(
      stateArgs(requestContext({ thinkingLevel: 'xhigh' }), priorState),
    );

    expect(modelChanged?.cacheKey).not.toBe(first?.cacheKey);
    expect(modelChanged).toMatchObject({
      value: {
        phase: { modelId: 'openai/gpt-5.5', thinkingLevel: 'high' },
      },
      attributes: { modelId: 'openai/gpt-5.5', thinkingLevel: 'high' },
    });
    expect(modelChanged?.contents).toContain('Runtime: model=openai/gpt-5.5, reasoning-setting=high');
    expect(reasoningChanged?.cacheKey).not.toBe(first?.cacheKey);
    expect(reasoningChanged).toMatchObject({
      value: {
        phase: { modelId: 'openai/gpt-5.6-sol', thinkingLevel: 'xhigh' },
      },
      attributes: { modelId: 'openai/gpt-5.6-sol', thinkingLevel: 'xhigh' },
    });
    expect(reasoningChanged?.contents).toContain('Runtime: model=openai/gpt-5.6-sol, reasoning-setting=xhigh');
  });

  it("gives a pull request card reviewed on the Work board the review runtime, but not an issue card in an older Work's self-review", async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage, 'review', 'pull-request', { id: 'work', stage: 'pr-review' });
    const boards = createTriageWorkRegistry();
    const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });

    const signal = await processor.computeStateSignal(stateArgs(requestContext({ modelId: 'openai/gpt-5.5' })));

    expect(signal).toMatchObject({
      attributes: { status: 'active', board: 'work', stage: 'pr-review', role: 'review', modelId: 'openai/gpt-5.5' },
    });
    expect(signal?.contents).toContain('Runtime: model=openai/gpt-5.5');

    const issueStorage = (await createFactoryStorageForTests()).workItems;
    await prepare(issueStorage, 'review', 'issue', { id: 'work', stage: 'review' });
    const issueSignal = await new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: new Map([['work', selfReviewWorkBoard]]),
      storage: issueStorage,
    }).computeStateSignal(stateArgs(requestContext({ modelId: 'openai/gpt-5.5' })));
    expect(issueSignal?.attributes).not.toHaveProperty('modelId');
  });

  it('names the change request a card is linked to, its author and repository, and links the session when the UI has a public origin', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepare(storage, 'review', 'pull-request', { id: 'work', stage: 'pr-review' });
    await storage.update({
      orgId: 'org-1',
      userId: 'user-1',
      id: prepared.item.id,
      patch: { metadata: { author: 'octocat', githubRepositoryId: 12345 } },
    });
    const boards = createTriageWorkRegistry();
    const signal = (uiOrigin?: string | null) =>
      new FactoryPhaseStateProcessor({
        configVersion: 'rules-v1',
        boards,
        storage,
        ...(uiOrigin === undefined ? {} : { uiOrigin }),
      }).computeStateSignal(stateArgs(requestContext()));

    const linked = (await signal('https://factory.example'))?.contents;

    expect(linked).toContain(
      'Change request: github pull-request github-pr:1, https://example.test/pull/1\n' +
        'Change request author: octocat\n' +
        'Change request repository: GitHub repository id 12345\n' +
        `Factory session link: https://factory.example/factories/${PROJECT_ID}/workspaces/resource-1/threads/thread-1\n`,
    );
    for (const unset of [null, undefined]) {
      const contents = (await signal(unset))?.contents;
      expect(contents).toContain('Change request author: octocat\n');
      expect(contents).not.toContain('Factory session link');
    }

    const issueStorage = (await createFactoryStorageForTests()).workItems;
    await prepare(issueStorage, 'work', 'issue', { id: 'work', stage: 'execute' });
    const issue = await new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards,
      storage: issueStorage,
      uiOrigin: 'https://factory.example',
    }).computeStateSignal(stateArgs(requestContext()));
    expect(issue?.contents).not.toMatch(/^Change request/m);
  });

  it('re-renders when source sync fills the change request author without changing the revision', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepare(storage, 'review', 'pull-request', { id: 'work', stage: 'pr-review' });
    let author: string | undefined;
    // Source sync writes the pull request's facts without bumping the card's revision.
    const synced = new Proxy(storage, {
      get(target, key, receiver) {
        if (key !== 'get') {
          const value = Reflect.get(target, key, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return async (args: Parameters<typeof storage.get>[0]) => {
          const item = await target.get(args);
          return item && author ? { ...item, workItem: { ...item.workItem, author } } : item;
        };
      },
    });
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createTriageWorkRegistry(),
      storage: synced,
    });
    const context = requestContext();
    const first = await processor.computeStateSignal(stateArgs(context));
    expect(first?.contents).toContain('Change request author: not recorded');

    author = 'octocat';
    const lastSnapshot = { metadata: { value: first?.metadata?.value } };
    const next = await processor.computeStateSignal(
      stateArgs(context, {
        contextWindow: { hasSnapshot: true },
        lastSnapshot,
        tracking: { currentCacheKey: first?.cacheKey },
      }),
    );
    expect(next?.contents).toContain('Change request author: octocat');
    expect(prepared.item.revision).toBe((await storage.get({ orgId: 'org-1', id: prepared.item.id }))?.revision);
  });

  it('rejects review phase state without a selected model', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage, 'review', 'pull-request', { id: 'review', stage: 'review' });
    // The card keeps its project on the retired Review board.
    const boards = createBoardRegistry({ boards: [reviewBoard] });
    const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });

    await expect(processor.computeStateSignal(stateArgs(requestContext({ modelId: '' })))).rejects.toThrow(
      'Factory review phase requires a selected session model.',
    );
  });

  it('tells the planner Planning holds the card until the plan is approved, and that approval is its outcome', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage, 'plan', 'issue', { id: 'work', stage: 'planning' });
    const boards = createTriageWorkRegistry();
    const signal = await new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards,
      storage,
    }).computeStateSignal(stateArgs(requestContext()));
    expect(signal?.contents).toContain(
      'This phase ends with submit_plan. An approved call reports advance (Plan approved) → Building; a refused one keeps the card here: address the refusal and call it again.',
    );
    expect(signal?.contents).toContain(
      'Outcomes: advance: Plan approved → Building (execute, working, work context) [submit_plan approved]; rest: Needs a person before planning can go on → Intake (intake, resting); done: Already done; nothing to build → Done (done, completed); cancel: Not worth doing → Canceled (canceled, canceled)',
    );
    expect(signal?.contents).not.toContain('factory_transition_work_item');
    expect(signal?.contents).not.toContain('Its result moves the card on.');
  });

  it("tells a self-reviewer its exit tool names the outcome, and forbids no outcome when the tool's results map to none", async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage, 'review', 'issue', { id: 'work', stage: 'review' });
    const signal = await new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: new Map([['work', selfReviewWorkBoard]]),
      storage,
    }).computeStateSignal(stateArgs(requestContext()));
    expect(signal?.contents).toContain(
      'This phase ends with factory_self_review. Its call reports the outcome it names; an approved call that names none lets you report one with factory_report_outcome; a refused one keeps the card here: address the refusal and call it again. A call that fails reports nothing.',
    );
    expect(signal?.contents).not.toContain('Never report those outcomes');
  });

  it('emits, suppresses, re-emits after compaction, and retracts a revoked phase snapshot', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepare(storage);
    const boards = createTriageWorkRegistry();
    const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });
    const context = requestContext();
    const first = await processor.computeStateSignal(stateArgs(context));
    expect(first).toMatchObject({ id: 'factory-phase', mode: 'snapshot', attributes: { status: 'active' } });
    expect(first?.contents).toContain('Revision: 1');

    const lastSnapshot = { metadata: { value: first?.metadata?.value } };
    await expect(
      processor.computeStateSignal(
        stateArgs(context, {
          contextWindow: { hasSnapshot: true },
          lastSnapshot,
          tracking: { currentCacheKey: first?.cacheKey },
        }),
      ),
    ).resolves.toBeUndefined();
    await expect(
      processor.computeStateSignal(
        stateArgs(context, {
          contextWindow: { hasSnapshot: false },
          lastSnapshot,
          tracking: { currentCacheKey: first?.cacheKey },
        }),
      ),
    ).resolves.toMatchObject({ cacheKey: first?.cacheKey, mode: 'snapshot' });

    await storage.revokeRunBinding({
      orgId: 'org-1',
      factoryProjectId: PROJECT_ID,
      bindingId: prepared.binding.id,
      revokedAt: new Date(),
    });
    await expect(
      processor.computeStateSignal(
        stateArgs(context, {
          contextWindow: { hasSnapshot: false },
          lastSnapshot,
          tracking: { currentCacheKey: first?.cacheKey },
        }),
      ),
    ).resolves.toBeUndefined();
    const retraction = await processor.computeStateSignal(
      stateArgs(context, {
        contextWindow: { hasSnapshot: true },
        lastSnapshot,
        tracking: { currentCacheKey: first?.cacheKey },
      }),
    );
    // The retraction says where the card is now, still without repeating the card's details.
    expect(retraction).toMatchObject({
      cacheKey: `factory:none:${prepared.binding.id}:planning`,
      mode: 'snapshot',
      contents: expect.stringContaining('the card is now in Planning. Your part is done'),
      attributes: { status: 'none' },
      metadata: { value: { phase: { status: 'none' } } },
    });
    expect(JSON.stringify(retraction)).not.toContain('Improve the settings UI');
  });

  it('tells a session whose card moved to a phase another context works that its part is done', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepare(storage, 'work');
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createTriageWorkRegistry(),
      storage,
    });
    const context = requestContext();
    const building = await processor.computeStateSignal(stateArgs(context));
    expect(building?.contents).not.toContain('Your part is done');

    await storage.update({ orgId: 'org-1', id: prepared.item.id, userId: 'user-1', patch: { stages: ['pr-review'] } });
    const moved = await processor.computeStateSignal(stateArgs(context));
    expect(moved?.contents).toContain(
      'This card is now in Review, which runs in the review context in another session. Your part is done',
    );
  });

  it('tells a request whose binding rotated mid-run that its part is done, keeping the role its tools have', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const building = await prepare(storage, 'work', 'issue', { id: 'work', stage: 'execute' });
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: new Map([['work', selfReviewWorkBoard]]),
      storage,
    });
    // The builder's request built its tools under the work binding.
    const builderRequest = requestContext();
    setFactoryToolsRole(builderRequest, 'work');

    // The builder moves the card to Self-review: the thread's binding rotates to review mid-request.
    await storage.update({ orgId: 'org-1', id: building.item.id, userId: 'user-1', patch: { stages: ['review'] } });
    const reviewing = await storage.prepareRunStart({
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: PROJECT_ID,
      workItem: { id: building.item.id },
      role: 'review',
      session: { sessionId: 'resource-1', branch: 'factory/issue-1', threadId: 'thread-1' },
      resourceId: 'resource-1',
      kickoffKey: 'kickoff-review',
      kickoffMessage: null,
    });
    expect(reviewing.binding.id).not.toBe(building.binding.id);
    expect(reviewing.binding.threadId).toBe(building.binding.threadId);

    const stillBuilding = await processor.computeStateSignal(stateArgs(builderRequest));
    expect(stillBuilding?.contents).toContain('Role: work');
    expect(stillBuilding?.contents).toContain('runs in the review context in another session. Your part is done');

    // The self-review kickoff starts a fresh request with review tools.
    const reviewRequest = requestContext();
    setFactoryToolsRole(reviewRequest, 'review');
    const selfReview = await processor.computeStateSignal(stateArgs(reviewRequest));
    expect(selfReview?.contents).toContain('Role: review');
    expect(selfReview?.contents).not.toContain('Your part is done');
  });

  it('keeps a plan session that still works a Planning card planned before Planning ran in work', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage, 'plan');
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createTriageWorkRegistry(),
      storage,
    });
    const planning = await processor.computeStateSignal(stateArgs(requestContext()));
    expect(planning?.contents).toContain('Factory work phase: Planning (planning)');
    expect(planning?.contents).toContain('This phase ends with submit_plan.');
    expect(planning?.contents).not.toContain('Your part is done');
  });

  it('preserves the cacheable phase history and appends an empty snapshot on revocation', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepare(storage);
    const boards = createTriageWorkRegistry();
    const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });
    const context = requestContext();
    const active = await processor.computeStateSignal(stateArgs(context));
    const activeSignal = createSignal({
      id: 'active-factory-phase',
      type: 'state',
      tagName: 'factory-phase',
      contents: String(active?.contents),
      metadata: {
        ...active?.metadata,
        state: {
          id: 'factory-phase',
          threadId: 'thread-1',
          cacheKey: active?.cacheKey,
          mode: 'snapshot',
          version: 1,
        },
      },
    });
    const messageList = new MessageList();
    messageList.add(activeSignal.toDBMessage(), 'memory');
    await storage.revokeRunBinding({
      orgId: 'org-1',
      factoryProjectId: PROJECT_ID,
      bindingId: prepared.binding.id,
      revokedAt: new Date(),
    });

    await expect(
      processor.processInputStep({
        ...(inputArgs(context, []) as unknown as Record<string, unknown>),
        messages: messageList.get.all.db(),
        messageList,
        steps: [],
      } as never),
    ).resolves.toBeUndefined();
    expect(messageList.get.all.db().map(message => message.id)).toContain('active-factory-phase');

    const retraction = await processor.computeStateSignal(
      stateArgs(context, {
        activeStateSignals: [activeSignal],
        contextWindow: { hasSnapshot: true },
        lastSnapshot: activeSignal,
        tracking: { currentCacheKey: active?.cacheKey },
      }),
    );
    expect(retraction).toMatchObject({ mode: 'snapshot', attributes: { status: 'none' } });
    messageList.addSignal(
      createSignal({
        id: 'empty-factory-phase',
        type: 'state',
        tagName: 'factory-phase',
        contents: String(retraction?.contents),
        metadata: {
          ...retraction?.metadata,
          state: {
            id: 'factory-phase',
            threadId: 'thread-1',
            cacheKey: retraction?.cacheKey,
            mode: 'snapshot',
            version: 2,
          },
        },
      }),
    );

    const prompt = JSON.stringify(messageList.get.all.aiV5.prompt());
    expect(prompt).toContain('Improve the settings UI');
    expect(prompt).toContain('Factory work phase');
    expect(messageList.get.all.db().map(message => message.id)).toEqual([
      'active-factory-phase',
      'empty-factory-phase',
    ]);
  });

  it('emits a full snapshot when an active binding follows an in-window empty snapshot', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage);
    const boards = createTriageWorkRegistry();
    const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });
    const emptySnapshot = { metadata: { value: { phase: { status: 'none' } } } };

    const signal = await processor.computeStateSignal(
      stateArgs(requestContext(), {
        activeStateSignals: [emptySnapshot],
        contextWindow: { hasSnapshot: true },
        lastSnapshot: emptySnapshot,
        tracking: { currentCacheKey: 'factory:none:revoked' },
      }),
    );

    expect(signal).toMatchObject({ mode: 'snapshot', attributes: { status: 'active' } });
  });

  it('re-emits when the exact bound role changes', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepare(storage);
    const boards = createTriageWorkRegistry();
    const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });
    const context = requestContext();
    const first = await processor.computeStateSignal(stateArgs(context));
    await storage.revokeRunBinding({
      orgId: 'org-1',
      factoryProjectId: PROJECT_ID,
      bindingId: prepared.binding.id,
      revokedAt: new Date(),
    });
    await storage.prepareRunStart({
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: PROJECT_ID,
      workItem: {
        id: prepared.item.id,
        input: {
          externalSource: prepared.item.externalSource,
          title: prepared.item.title,
          stages: prepared.item.stages,
          sessions: prepared.item.sessions,
          metadata: prepared.item.metadata,
        },
      },
      role: 'plan',
      session: { sessionId: 'resource-1', branch: 'factory/issue-1', threadId: 'thread-1' },
      resourceId: 'resource-1',
      kickoffKey: 'kickoff-role-change',
      kickoffMessage: null,
    });

    const changed = await processor.computeStateSignal(
      stateArgs(context, {
        contextWindow: { hasSnapshot: true },
        lastSnapshot: { metadata: { value: first?.metadata?.value } },
        tracking: { currentCacheKey: first?.cacheKey },
      }),
    );
    expect(changed).toMatchObject({
      mode: 'delta',
      attributes: { role: 'plan' },
      delta: { phase: { role: 'plan' } },
    });
    expect(changed?.cacheKey).not.toBe(first?.cacheKey);
  });

  it('bounds linked summaries and changes the cache key with revision and rule version', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepare(storage);
    for (let index = 0; index < 7; index += 1) {
      await storage.upsert({
        orgId: 'org-1',
        userId: 'user-1',
        factoryProjectId: PROJECT_ID,
        input: {
          externalSource: {
            integrationId: 'github',
            type: 'pull-request',
            externalId: `github-pr:${index}`,
          },
          parentWorkItemId: prepared.item.id,
          title: `Review ${index}`,
          stages: ['intake'],
          sessions: {},
          metadata: {},
        },
      });
    }
    const boards = createTriageWorkRegistry();
    const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });
    const first = await processor.computeStateSignal(stateArgs(requestContext()));
    expect(String(first?.contents).match(/github-pr Review/g)).toHaveLength(5);
    const versionChanged = await processor.computeStateSignal(
      stateArgs(requestContext(), {
        contextWindow: { hasSnapshot: true },
        lastSnapshot: { metadata: { value: first?.metadata?.value } },
        tracking: { currentCacheKey: first?.cacheKey },
      }),
    );
    expect(versionChanged?.cacheKey).not.toBe(first?.cacheKey);
  });

  // Each model step used to read every card on the board to find these, and any card change on a
  // busy board refetched them all for every bound session.
  it("names the card's parent and children, newest first, without reading the rest of the board", async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const card = (title: string, externalId: string, parentWorkItemId?: string) =>
      storage.upsert({
        orgId: 'org-1',
        userId: 'user-1',
        factoryProjectId: PROJECT_ID,
        input: {
          externalSource: { integrationId: 'github', type: 'issue', externalId },
          ...(parentWorkItemId ? { parentWorkItemId } : {}),
          title,
          stages: ['intake'],
          sessions: {},
          metadata: {},
        },
      });
    const epic = await card('Settings epic', 'github-issue:10');
    const prepared = await prepare(storage);
    await storage.update({
      orgId: 'org-1',
      id: prepared.item.id,
      userId: 'user-1',
      patch: { parentWorkItemId: epic.item.id },
    });
    await card('Unrelated work', 'github-issue:11');
    // Children created in the same millisecond tie on creation time; space them so "newest first" is decided.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    onTestFinished(() => void vi.useRealTimers());
    await card('Older child', 'github-issue:12', prepared.item.id);
    vi.setSystemTime(Date.now() + 1_000);
    await card('Newer child', 'github-issue:13', prepared.item.id);
    const listShared = vi.spyOn(storage, 'listShared');

    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createTriageWorkRegistry(),
      storage,
    });
    const signal = await processor.computeStateSignal(stateArgs(requestContext()));

    expect(String(signal?.contents)).toContain(
      'Linked items: github-issue Newer child; github-issue Older child; github-issue Settings epic',
    );
    expect(listShared).not.toHaveBeenCalled();
  });

  it('revisits the inclusive cursor when a suspended invocation later resumes with a result', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await prepare(storage);
    const onResult = vi.fn(() => undefined);
    const boards = createToolRuleTestRegistry({ submit_plan: { onResult } });
    const createdAt = new Date('2026-07-18T10:00:00Z');
    let resumed = false;
    const reader = {
      listMessages: vi.fn(async () => ({
        messages: [
          toolMessage({
            id: 'assistant-suspended',
            toolCallId: 'suspended-call',
            state: resumed ? 'result' : 'call',
            createdAt,
          }),
        ],
        hasMore: false,
      })),
    };
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards,
      storage,
      messageReader: reader as never,
    });

    await processor.reconcileAllBoundThreads();
    expect(onResult).not.toHaveBeenCalled();
    resumed = true;
    await processor.reconcileAllBoundThreads();

    expect(onResult).toHaveBeenCalledTimes(1);
    expect(reader.listMessages).toHaveBeenLastCalledWith(
      expect.objectContaining({ filter: { dateRange: { start: createdAt } } }),
    );
  });

  it('waits for a background pass before reading a binding’s trailing results and cursor', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepare(storage);
    const onResult = vi.fn(() => undefined);
    const first = toolMessage({ id: 'assistant-first', toolCallId: 'first-call' });
    const trailing = toolMessage({
      id: 'assistant-trailing',
      toolCallId: 'trailing-call',
      createdAt: new Date('2026-07-18T10:01:00Z'),
    });
    let unblockFirst!: () => void;
    const blocked = new Promise<void>(resolve => {
      unblockFirst = resolve;
    });
    let firstReadStarted!: () => void;
    const started = new Promise<void>(resolve => {
      firstReadStarted = resolve;
    });
    let readsInFlight = 0;
    let maxReadsInFlight = 0;
    const reader = {
      listMessages: vi.fn(async () => {
        readsInFlight += 1;
        maxReadsInFlight = Math.max(readsInFlight, maxReadsInFlight);
        const read = reader.listMessages.mock.calls.length;
        if (read === 1) {
          firstReadStarted();
          await blocked;
        }
        readsInFlight -= 1;
        return { messages: read === 1 ? [first] : [first, trailing], hasMore: false };
      }),
    };
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createToolRuleTestRegistry({ submit_plan: { onResult } }),
      storage,
      messageReader: reader as never,
    });

    const background = processor.reconcileAllBoundThreads();
    await started;
    const final = processor.reconcileBinding(prepared.binding);
    await Promise.resolve();
    expect(reader.listMessages).toHaveBeenCalledTimes(1);
    unblockFirst();
    await Promise.all([background, final]);

    expect(maxReadsInFlight).toBe(1);
    expect(reader.listMessages).toHaveBeenCalledTimes(2);
    expect(reader.listMessages).toHaveBeenLastCalledWith(
      expect.objectContaining({ filter: { dateRange: { start: first.createdAt } } }),
    );
    expect(onResult).toHaveBeenCalledTimes(2);
    await expect(storage.getToolResultCursor('org-1', PROJECT_ID, prepared.binding.id)).resolves.toMatchObject({
      lastMessageCreatedAt: trailing.createdAt,
    });
  });

  it('reconciles paginated terminal results from a durable cursor across restart retries', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepare(storage);
    const onResult = vi.fn(() => undefined);
    const pages = [
      { messages: [toolMessage({ id: 'assistant-terminal', toolCallId: 'terminal-call' })], hasMore: true },
      {
        messages: [
          toolMessage({
            id: 'assistant-aborted',
            toolCallId: 'aborted-call',
            state: 'error',
            result: 'aborted',
            createdAt: new Date('2026-07-18T10:01:00Z'),
          }),
        ],
        hasMore: false,
      },
    ];
    const reader = { listMessages: vi.fn(async ({ page }: { page: number }) => pages[page]!) };
    const boards = createToolRuleTestRegistry({ submit_plan: { onResult } });
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards,
      storage,
      messageReader: reader as never,
    });

    await processor.reconcileAllBoundThreads();
    const restarted = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards,
      storage,
      messageReader: reader as never,
    });
    await restarted.reconcileAllBoundThreads();

    expect(onResult).toHaveBeenCalledTimes(2);
    expect(reader.listMessages).toHaveBeenCalledWith(
      expect.objectContaining({ page: 0, perPage: 50, orderBy: { field: 'createdAt', direction: 'ASC' } }),
    );
    expect(reader.listMessages).toHaveBeenLastCalledWith(
      expect.objectContaining({ filter: { dateRange: { start: new Date('2026-07-18T10:01:00Z') } } }),
    );
    await expect(storage.getToolResultCursor('org-1', PROJECT_ID, prepared.binding.id)).resolves.toMatchObject({
      lastMessageCreatedAt: new Date('2026-07-18T10:01:00Z'),
    });
  });

  it('short-circuits reconcile before message reads when the bound item cannot ingest', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const prepared = await prepare(storage);
    const reader = { listMessages: vi.fn(async () => ({ messages: [], hasMore: false })) };
    const boards = createTriageWorkRegistry();
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards,
      storage,
      messageReader: reader as never,
    });

    await processor.reconcileAllBoundThreads();
    expect(reader.listMessages).toHaveBeenCalledTimes(1);

    // Malformed stage set: no ingest is possible, so no cursor/message reads.
    await storage.update({ orgId: 'org-1', id: prepared.item.id, userId: 'user-1', patch: { stages: [] } });
    await processor.reconcileAllBoundThreads();
    expect(reader.listMessages).toHaveBeenCalledTimes(1);

    // Missing item: same short-circuit.
    await storage.delete({ orgId: 'org-1', id: prepared.item.id });
    await processor.reconcileAllBoundThreads();
    expect(reader.listMessages).toHaveBeenCalledTimes(1);
  });
});

describe('FactoryPhaseStateProcessor bound-thread reconcile', () => {
  function prepareBound(storage: WorkItemsStorage, index: number) {
    return storage.prepareRunStart({
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: PROJECT_ID,
      workItem: {
        input: {
          externalSource: {
            integrationId: 'github',
            type: 'issue',
            externalId: `github-issue:${100 + index}`,
            url: `https://example.test/issues/${100 + index}`,
          },
          title: `Card ${index}`,
          stages: ['planning'],
          sessions: {},
          metadata: {},
        },
      },
      role: 'work',
      session: { sessionId: `session-${index}`, branch: `factory/issue-${index}`, threadId: `thread-${index}` },
      resourceId: 'resource-1',
      kickoffKey: `kickoff-${index}`,
      kickoffMessage: null,
    });
  }

  /** Threads in the in-memory Mastra store, read through the same `listMessages` Factory uses. */
  async function threadStore() {
    const memory = (await new InMemoryStore().getStore('memory'))!;
    const reads = { inFlight: 0, maxInFlight: 0 };
    const listMessages = vi.fn(async (input: Parameters<typeof memory.listMessages>[0]) => {
      reads.maxInFlight = Math.max(reads.maxInFlight, ++reads.inFlight);
      try {
        // A database read takes time; this is what lets overlapping reads show.
        await new Promise(resolve => setTimeout(resolve, 1));
        return await memory.listMessages(input);
      } finally {
        reads.inFlight -= 1;
      }
    });
    return {
      reads,
      reader: { listMessages },
      save: (threadId: string, ...messages: Array<ReturnType<typeof toolMessage>>) =>
        memory.saveMessages({ messages: messages.map(message => ({ ...message, threadId }) as MastraDBMessage) }),
      readThreads: () => listMessages.mock.calls.map(([input]) => (input as { threadId: string }).threadId).sort(),
    };
  }

  function step(processor: FactoryPhaseStateProcessor, index: number) {
    return processor.processInputStep(
      inputArgs(requestContext({ threadId: `thread-${index}`, sessionId: `session-${index}` }), []),
    );
  }

  // Production walked all 232 active bindings every 30s while busy, most of them idle for hours.
  it('reads only the threads a run stepped on, plus a slow full walk', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const threads = await threadStore();
    for (let index = 0; index < 12; index++) {
      await prepareBound(storage, index);
      await threads.save(
        `thread-${index}`,
        toolMessage({ id: `assistant-${index}`, toolCallId: `call-${index}`, toolName: 'old_tool' }),
      );
    }
    const onResult = vi.fn(() => undefined);
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createToolRuleTestRegistry({ submit_plan: { onResult } }),
      storage,
      messageReader: threads.reader as never,
      isThreadRunning: () => false,
    });
    const start = Date.now();

    // The first pass catches up on everything written while no process watched.
    await processor.reconcileBoundThreads(start);
    expect(threads.readThreads()).toHaveLength(12);
    // A few at a time, so a walk never floods the event loop or the database.
    expect(threads.reads.maxInFlight).toBeGreaterThan(1);
    expect(threads.reads.maxInFlight).toBeLessThanOrEqual(4);

    threads.reader.listMessages.mockClear();
    await threads.save(
      'thread-3',
      toolMessage({ id: 'assistant-3b', toolCallId: 'plan-3', createdAt: new Date('2026-07-18T11:00:00Z') }),
    );
    await threads.save(
      'thread-7',
      toolMessage({ id: 'assistant-7b', toolCallId: 'plan-7', createdAt: new Date('2026-07-18T11:00:00Z') }),
    );
    await step(processor, 3);
    await step(processor, 7);
    await processor.reconcileBoundThreads(start + 30_000);

    expect(threads.readThreads()).toEqual(['thread-3', 'thread-7']);
    expect(onResult).toHaveBeenCalledTimes(2);

    // One trailing read for results persisted after the run ended, then they drop out.
    threads.reader.listMessages.mockClear();
    await processor.reconcileBoundThreads(start + 60_000);
    expect(threads.readThreads()).toEqual(['thread-3', 'thread-7']);
    threads.reader.listMessages.mockClear();
    await processor.reconcileBoundThreads(start + 90_000);
    expect(threads.readThreads()).toEqual([]);

    // The safety net still walks every active binding, just far less often.
    await processor.reconcileBoundThreads(start + 10 * 60_000);
    expect(threads.readThreads()).toHaveLength(12);
    expect(onResult).toHaveBeenCalledTimes(2);
  });

  it('keeps reading a running thread and catches the result its run leaves after its last step', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const threads = await threadStore();
    await prepareBound(storage, 1);
    await prepareBound(storage, 2);
    const onResult = vi.fn(() => undefined);
    let running = true;
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createToolRuleTestRegistry({ submit_plan: { onResult } }),
      storage,
      messageReader: threads.reader as never,
      isThreadRunning: threadId => running && threadId === 'thread-1',
    });
    const start = Date.now();
    await processor.reconcileBoundThreads(start);
    await step(processor, 1);
    for (let pass = 1; pass <= 3; pass++) await processor.reconcileBoundThreads(start + pass * 30_000);

    // The run is aborted mid-tool-call: its error result lands with no step after it.
    await threads.save(
      'thread-1',
      toolMessage({ id: 'assistant-aborted', toolCallId: 'aborted-call', state: 'error', result: 'aborted' }),
    );
    running = false;
    threads.reader.listMessages.mockClear();
    await processor.reconcileBoundThreads(start + 4 * 30_000);

    expect(threads.readThreads()).toEqual(['thread-1']);
    expect(onResult).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: 'aborted-call', result: expect.objectContaining({ status: 'error' }) }),
    );
  });

  it('does not ingest the message at its cursor again until it changes', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const threads = await threadStore();
    const prepared = await prepareBound(storage, 1);
    await threads.save('thread-1', toolMessage({ id: 'assistant-1', toolCallId: 'pending-call', state: 'call' }));
    await threads.save(
      'thread-1',
      toolMessage({ id: 'assistant-2', toolCallId: 'done-call', createdAt: new Date('2026-07-18T10:00:00Z') }),
    );
    const recordPullRequestProvenance = vi.fn(async () => undefined);
    const onResult = vi.fn(() => undefined);
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createToolRuleTestRegistry({ submit_plan: { onResult } }),
      storage,
      messageReader: threads.reader as never,
      recordPullRequestProvenance,
    });
    const advance = vi.spyOn(storage, 'advanceToolResultCursor');

    await processor.reconcileAllBoundThreads();
    expect(recordPullRequestProvenance).toHaveBeenCalledTimes(1);
    expect(advance).toHaveBeenCalledTimes(1);

    await processor.reconcileAllBoundThreads();
    expect(recordPullRequestProvenance).toHaveBeenCalledTimes(1);
    expect(advance).toHaveBeenCalledTimes(1);

    // The suspended call at the cursor time resumes in place with its result.
    await threads.save('thread-1', toolMessage({ id: 'assistant-1', toolCallId: 'pending-call', state: 'result' }));
    await processor.reconcileAllBoundThreads();

    expect(recordPullRequestProvenance).toHaveBeenCalledTimes(2);
    expect(recordPullRequestProvenance).toHaveBeenLastCalledWith(
      expect.objectContaining({ toolCallId: 'pending-call' }),
    );
    expect(onResult).toHaveBeenCalledTimes(2);
    await expect(storage.getToolResultCursor('org-1', PROJECT_ID, prepared.binding.id)).resolves.toMatchObject({
      lastMessageCreatedAt: new Date('2026-07-18T10:00:00Z'),
    });
  });

  it('skips a binding revoked after its last step', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const threads = await threadStore();
    const prepared = await prepareBound(storage, 1);
    const processor = new FactoryPhaseStateProcessor({
      configVersion: 'rules-v1',
      boards: createToolRuleTestRegistry({}),
      storage,
      messageReader: threads.reader as never,
    });
    const start = Date.now();
    await processor.reconcileBoundThreads(start);
    await step(processor, 1);
    await storage.revokeRunBinding({
      orgId: 'org-1',
      factoryProjectId: PROJECT_ID,
      bindingId: prepared.binding.id,
      revokedAt: new Date(),
    });
    threads.reader.listMessages.mockClear();
    await processor.reconcileBoundThreads(start + 30_000);
    expect(threads.readThreads()).toEqual([]);
  });
});
