import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { BackgroundTaskManager } from '../../../../background-tasks/manager';
import { TOOL_ABORT_NOTICE } from '../../../../loop/shared/tool-abort-grace';
import { MastraTimeoutError } from '../../../../loop/timeout';
import { BACKGROUND_WORK_CONTEXT } from '../../../../processors/background-work-signals';
import { RequestContext } from '../../../../request-context';
import { PUBSUB_SYMBOL } from '../../../../workflows/constants';
import { CAPTURE_DURABLE_TOOL_REQUEST_CONTEXT, getRunAgentScopes, setRunAgentScopes } from '../../../scopes';
import { globalRunRegistry } from '../../run-registry';
import { createDurableToolCallStep } from './tool-call';

vi.mock('../../../../background-tasks/create', () => ({
  createBackgroundTask: vi.fn(),
}));

vi.mock('../../../../background-tasks/resolve-config', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../../background-tasks/resolve-config')>()),
  resolveBackgroundConfig: vi.fn(),
}));

vi.mock('../../utils/resolve-runtime', async () => ({
  restoreRequestContext: (
    await vi.importActual<typeof import('../../utils/resolve-runtime')>('../../utils/resolve-runtime')
  ).restoreRequestContext,
  resolveTool: vi.fn(),
  toolRequiresApproval: vi.fn().mockResolvedValue(false),
  rebuildRunToolsFromMastra: vi.fn().mockResolvedValue(undefined),
  restoreWorkerApprovalPolicy: (
    await vi.importActual<typeof import('../../utils/resolve-runtime')>('../../utils/resolve-runtime')
  ).restoreWorkerApprovalPolicy,
}));

vi.mock('../../memory-fga', async importOriginal => ({
  ...(await importOriginal<typeof import('../../memory-fga')>()),
  authorizeDurableMemory: vi.fn(async () => {}),
}));

vi.mock('../../stream-adapter', () => ({
  emitChunkEvent: vi.fn().mockResolvedValue(undefined),
  emitSuspendedEvent: vi.fn().mockResolvedValue(undefined),
}));

const { createBackgroundTask } = await import('../../../../background-tasks/create');
const { resolveBackgroundConfig } = await import('../../../../background-tasks/resolve-config');
const { emitChunkEvent } = await import('../../stream-adapter');
const { authorizeDurableMemory } = await import('../../memory-fga');
const { resolveTool: _resolveTool } = await import('../../utils/resolve-runtime');

const RUN_ID = 'run-bg-1';
const AGENT_ID = 'agent-1';
const TOOL_NAME = 'research';
const TOOL_CALL_ID = 'call-1';

function mockPubsub() {
  return { publish: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn(), flush: vi.fn() };
}

function baseInput() {
  return {
    toolCallId: TOOL_CALL_ID,
    toolName: TOOL_NAME,
    args: { topic: 'quantum' },
  };
}

function makeInitData(overrides: Record<string, any> = {}) {
  return {
    runId: RUN_ID,
    agentId: AGENT_ID,
    options: { requireToolApproval: false },
    state: {
      threadId: 'thread-1',
      resourceId: 'user-1',
      memoryConfig: undefined,
      threadExists: false,
    },
    ...overrides,
  };
}

function makeMessageList() {
  return {
    updateToolInvocation: vi.fn().mockReturnValue(true),
    updateMessageMetadataByToolCallId: vi.fn().mockReturnValue(true),
    add: vi.fn(),
    get: {
      all: { db: vi.fn().mockReturnValue([]) },
      input: { aiV5: { model: vi.fn().mockReturnValue([]) } },
    },
  };
}

function makeSaveQueueManager() {
  return { flushMessages: vi.fn().mockResolvedValue(undefined) };
}

function setupRegistry(overrides: Record<string, any> = {}) {
  const messageList = makeMessageList();
  const saveQueueManager = makeSaveQueueManager();
  const bgManager = { config: {}, listTasks: vi.fn() };

  const entry = {
    tools: {
      [TOOL_NAME]: {
        execute: vi.fn().mockResolvedValue({ summary: 'done' }),
        backgroundConfig: { enabled: true },
      },
    },
    model: {} as any,
    backgroundTaskManager: bgManager,
    backgroundTasksConfig: { tools: { [TOOL_NAME]: true } },
    messageList,
    saveQueueManager,
    ...overrides,
  };

  globalRunRegistry.set(RUN_ID, entry as any);
  return { messageList, saveQueueManager, bgManager, entry };
}

function executeStep(
  pubsub: any,
  initData: any,
  input?: any,
  resumeData?: any,
  actor?: unknown,
  mastra: any = { getLogger: () => undefined },
) {
  const step = createDurableToolCallStep();
  return (step as any).execute({
    actor,
    inputData: input ?? baseInput(),
    mastra,
    suspend: vi.fn(),
    resumeData,
    requestContext: new Map(),
    getInitData: () => initData,
    getState: async () => ({}),
    [PUBSUB_SYMBOL]: pubsub,
  });
}

afterEach(() => {
  if (globalRunRegistry.has(RUN_ID)) {
    globalRunRegistry.delete(RUN_ID);
  }
  vi.clearAllMocks();
});

describe('durable tool-call background task dispatch', () => {
  it('dispatches a background task and returns a placeholder result', async () => {
    const pubsub = mockPubsub();
    setupRegistry();
    const initData = makeInitData();

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      disposition: 'deferred',
      timeoutMs: 30_000,
      maxRetries: 2,
    } as any);

    const mockTask = { id: 'task-abc' };
    const waitForCompletion = vi.fn();
    vi.mocked(createBackgroundTask).mockReturnValue({
      dispatch: vi.fn().mockResolvedValue({ task: mockTask, fallbackToSync: false }),
      checkIfRunning: vi.fn().mockResolvedValue(false),
      restart: vi.fn(),
      task: mockTask,
      cancel: vi.fn(),
      waitForCompletion,
    } as any);

    const result = await executeStep(pubsub, initData);

    expect(result.result).toContain('Background task started');
    expect(result.result).toContain('task-abc');
    expect(result.result).toContain(TOOL_NAME);
    expect(result.providerMetadata).toMatchObject({
      mastra: { backgroundTask: { taskId: 'task-abc', status: 'running' } },
    });
    expect(waitForCompletion).not.toHaveBeenCalled();
    expect(result.providerMetadata.mastra.backgroundTask).not.toHaveProperty('callTranscript');
  });

  it('marks the placeholder when the call passed its own transcript transform', async () => {
    setupRegistry();
    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      disposition: 'deferred',
      timeoutMs: 30_000,
      maxRetries: 2,
    } as any);
    const mockTask = { id: 'task-abc' };
    vi.mocked(createBackgroundTask).mockReturnValue({
      dispatch: vi.fn().mockResolvedValue({ task: mockTask, fallbackToSync: false }),
      checkIfRunning: vi.fn().mockResolvedValue(false),
      restart: vi.fn(),
      task: mockTask,
      cancel: vi.fn(),
      waitForCompletion: vi.fn(),
    } as any);

    const result = await executeStep(
      mockPubsub(),
      makeInitData({
        options: { requireToolApproval: false, transform: { targets: ['transcript'], callTranscript: true } },
      }),
    );

    expect(result.providerMetadata).toMatchObject({
      mastra: { backgroundTask: { taskId: 'task-abc', status: 'running', callTranscript: true } },
    });
  });

  it('waits for an awaited task and returns its authoritative result', async () => {
    const pubsub = mockPubsub();
    const { messageList } = setupRegistry();
    const initData = makeInitData();
    const authoritativeResult = { summary: 'authoritative result' };

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      disposition: 'awaited',
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    let capturedOnResult: any;
    const waitForCompletion = vi.fn(async () => {
      await capturedOnResult({
        runId: RUN_ID,
        taskId: 'task-awaited',
        toolCallId: TOOL_CALL_ID,
        toolName: TOOL_NAME,
        agentId: AGENT_ID,
        result: authoritativeResult,
        status: 'completed',
        startedAt: new Date(),
        completedAt: new Date(),
      });
      return { id: 'task-awaited', status: 'completed', result: authoritativeResult };
    });
    vi.mocked(createBackgroundTask).mockImplementation((_mgr: any, opts: any) => {
      capturedOnResult = opts.context.onResult;
      return {
        dispatch: vi.fn().mockResolvedValue({ task: { id: 'task-awaited' }, fallbackToSync: false }),
        checkIfExisting: vi.fn().mockResolvedValue(undefined),
        checkIfRunning: vi.fn().mockResolvedValue(false),
        restart: vi.fn(),
        task: { id: 'task-awaited' },
        cancel: vi.fn(),
        waitForCompletion,
      } as any;
    });

    const result = await executeStep(pubsub, initData);

    expect(waitForCompletion).toHaveBeenCalledWith({ abortSignal: expect.any(AbortSignal), settleOnSuspend: true });
    expect(result.result).toEqual(authoritativeResult);
    expect(result.providerMetadata).toMatchObject({
      mastra: { backgroundTask: { taskId: 'task-awaited', status: 'completed' } },
    });
    expect(messageList.updateToolInvocation).toHaveBeenCalledTimes(1);
  });

  it.each(['abort', 'deadline'] as const)('preserves the run %s outcome while awaiting background work', async stop => {
    const pubsub = mockPubsub();
    const abortController = new AbortController();
    setupRegistry({ abortSignal: abortController.signal });
    const initData = makeInitData();

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      disposition: 'awaited',
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    const waitForCompletion = vi.fn(
      ({ abortSignal }: { abortSignal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          abortSignal?.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
        }),
    );
    vi.mocked(createBackgroundTask).mockReturnValue({
      dispatch: vi.fn().mockResolvedValue({ task: { id: 'task-aborted' }, fallbackToSync: false }),
      checkIfExisting: vi.fn().mockResolvedValue(undefined),
      checkIfRunning: vi.fn().mockResolvedValue(false),
      restart: vi.fn(),
      task: { id: 'task-aborted' },
      cancel: vi.fn(),
      waitForCompletion,
    } as any);

    const execution = executeStep(pubsub, initData);
    await vi.waitFor(() =>
      expect(waitForCompletion).toHaveBeenCalledWith({ abortSignal: abortController.signal, settleOnSuspend: true }),
    );
    abortController.abort(
      stop === 'deadline'
        ? new MastraTimeoutError({ timeoutType: 'total', timeoutMs: 100 })
        : new Error('durable run aborted'),
    );

    await expect(execution).resolves.toMatchObject({
      ...baseInput(),
      result: TOOL_ABORT_NOTICE,
      aborted: true,
      ...(stop === 'deadline' ? { deadlineTimeout: { timeoutType: 'total', timeoutMs: 100 } } : { runAborted: true }),
    });
  });

  it.each([false, true])('propagates unrelated background wait errors when the run is aborted: %s', async aborted => {
    const pubsub = mockPubsub();
    const abortController = new AbortController();
    setupRegistry({ abortSignal: abortController.signal });
    const waitError = new Error('background wait failed');

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      disposition: 'awaited',
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    const waitForCompletion = vi.fn(async () => {
      if (aborted) abortController.abort(new Error('durable run aborted'));
      throw waitError;
    });
    vi.mocked(createBackgroundTask).mockReturnValue({
      dispatch: vi.fn().mockResolvedValue({ task: { id: 'task-wait-error' }, fallbackToSync: false }),
      checkIfExisting: vi.fn().mockResolvedValue(undefined),
      checkIfRunning: vi.fn().mockResolvedValue(false),
      restart: vi.fn(),
      task: { id: 'task-wait-error' },
      cancel: vi.fn(),
      waitForCompletion,
    } as any);

    await expect(executeStep(pubsub, makeInitData())).rejects.toBe(waitError);
  });

  it('reconciles an awaited task that completed before workflow replay without dispatching a duplicate', async () => {
    const pubsub = mockPubsub();
    const { messageList } = setupRegistry();
    const initData = makeInitData();
    const authoritativeResult = { summary: 'persisted result' };
    const terminalTask = {
      id: 'task-terminal',
      status: 'completed',
      toolName: TOOL_NAME,
      toolCallId: TOOL_CALL_ID,
      args: { topic: 'quantum' },
      agentId: AGENT_ID,
      runId: RUN_ID,
      result: authoritativeResult,
      createdAt: new Date('2026-09-21T12:00:00.000Z'),
      startedAt: new Date('2026-09-21T12:00:01.000Z'),
      completedAt: new Date('2026-09-21T12:00:02.000Z'),
      retryCount: 0,
      maxRetries: 0,
      timeoutMs: 30_000,
    } as any;

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      disposition: 'awaited',
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    const dispatch = vi.fn();
    const checkIfRunning = vi.fn();
    const waitForCompletion = vi.fn().mockResolvedValue(terminalTask);
    vi.mocked(createBackgroundTask).mockImplementation(
      () =>
        ({
          dispatch,
          checkIfExisting: vi.fn().mockResolvedValue(terminalTask),
          checkIfRunning,
          restart: vi.fn(),
          task: terminalTask,
          cancel: vi.fn(),
          waitForCompletion,
        }) as any,
    );

    const result = await executeStep(pubsub, initData);

    expect(dispatch).not.toHaveBeenCalled();
    expect(checkIfRunning).not.toHaveBeenCalled();
    expect(waitForCompletion).toHaveBeenCalledWith({ abortSignal: expect.any(AbortSignal), settleOnSuspend: true });
    expect(result.result).toEqual(authoritativeResult);
    expect(result.providerMetadata).toMatchObject({
      mastra: { backgroundTask: { taskId: terminalTask.id, status: 'completed' } },
    });
    expect(messageList.updateToolInvocation).toHaveBeenCalledTimes(1);
  });

  describe('replaying an awaited task that was already suspended', () => {
    // The step replays after the task was stored as suspended but before the run's pause was saved.
    // It never runs the tool, so it re-raises the suspension from what the original pause stored.
    async function replaySuspendedTask(storedMetadata?: Record<string, any>) {
      const pubsub = mockPubsub();
      const { messageList } = setupRegistry();
      const initData = makeInitData();
      const assistantMessage: any = {
        role: 'assistant',
        content: {
          parts: [{ type: 'tool-invocation', toolInvocation: { toolCallId: TOOL_CALL_ID, toolName: TOOL_NAME } }],
          ...(storedMetadata ? { metadata: storedMetadata } : {}),
        },
      };
      (messageList.get as any).response = { db: vi.fn().mockReturnValue([assistantMessage]) };
      messageList.get.all.db.mockReturnValue([assistantMessage]);
      const suspendedTask = {
        id: 'task-suspended',
        status: 'suspended',
        toolName: TOOL_NAME,
        toolCallId: TOOL_CALL_ID,
        args: { topic: 'quantum' },
        agentId: AGENT_ID,
        runId: RUN_ID,
        suspendPayload: { awaiting: 'analyst-approval' },
        createdAt: new Date('2026-09-21T12:00:00.000Z'),
        suspendedAt: new Date('2026-09-21T12:00:01.000Z'),
        retryCount: 0,
        maxRetries: 0,
        timeoutMs: 30_000,
      } as any;

      vi.mocked(resolveBackgroundConfig).mockReturnValue({
        runInBackground: true,
        disposition: 'awaited',
        timeoutMs: 30_000,
        maxRetries: 0,
      } as any);

      const dispatch = vi.fn();
      const resume = vi.fn();
      vi.mocked(createBackgroundTask).mockImplementation(
        () =>
          ({
            dispatch,
            resume,
            checkIfExisting: vi.fn().mockResolvedValue(suspendedTask),
            checkIfRunning: vi.fn(),
            restart: vi.fn(),
            task: suspendedTask,
            cancel: vi.fn(),
            waitForCompletion: vi.fn().mockResolvedValue(suspendedTask),
          }) as any,
      );

      const suspend = vi.fn();
      const step = createDurableToolCallStep();
      await (step as any).execute({
        inputData: baseInput(),
        mastra: { getLogger: () => undefined },
        suspend,
        requestContext: new Map(),
        getInitData: () => initData,
        getState: async () => ({}),
        [PUBSUB_SYMBOL]: pubsub,
      });

      expect(dispatch).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
      return { pubsub, suspend, assistantMessage, suspendedTask };
    }

    const customSchema = { type: 'object', properties: { approved: { type: 'boolean' } }, required: ['approved'] };

    it('pauses the run again with the stored payload', async () => {
      const { pubsub, suspend, assistantMessage, suspendedTask } = await replaySuspendedTask();

      expect(suspend).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'suspension',
          toolCallId: TOOL_CALL_ID,
          toolCallSuspended: suspendedTask.suspendPayload,
        }),
        expect.anything(),
      );
      expect(assistantMessage.content.metadata.suspendedTools[TOOL_CALL_ID]).toMatchObject({
        toolCallId: TOOL_CALL_ID,
        suspendPayload: suspendedTask.suspendPayload,
      });
      expect(emitChunkEvent).toHaveBeenCalledWith(
        pubsub,
        RUN_ID,
        expect.objectContaining({
          type: 'tool-call-suspended',
          payload: expect.objectContaining({
            toolCallId: TOOL_CALL_ID,
            suspendPayload: suspendedTask.suspendPayload,
          }),
        }),
        expect.anything(),
      );
    });

    it('keeps the resumeSchema the tool passed to suspend()', async () => {
      const { suspend } = await replaySuspendedTask({
        suspendedTools: {
          [TOOL_CALL_ID]: {
            toolCallId: TOOL_CALL_ID,
            toolName: TOOL_NAME,
            type: 'suspension',
            suspendPayload: { awaiting: 'analyst-approval' },
            resumeSchema: JSON.stringify(customSchema),
          },
        },
      });

      expect(suspend).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'suspension', __resumeSchema: customSchema }),
        expect.anything(),
      );
    });

    it("doesn't promote the tool's own resumeSchema to a suspension schema", async () => {
      const { suspend, assistantMessage } = await replaySuspendedTask({
        suspendedTools: {
          [TOOL_CALL_ID]: {
            toolCallId: TOOL_CALL_ID,
            toolName: TOOL_NAME,
            type: 'suspension',
            suspendPayload: { awaiting: 'analyst-approval' },
            resumeSchema: JSON.stringify(customSchema),
            __toolResumeSchema: true,
          },
        },
      });

      expect(suspend).toHaveBeenCalledWith(expect.objectContaining({ type: 'suspension' }), expect.anything());
      expect(suspend.mock.calls[0]![0]).not.toHaveProperty('__resumeSchema');
      expect(assistantMessage.content.metadata.suspendedTools[TOOL_CALL_ID]).toMatchObject({
        __toolResumeSchema: true,
      });
    });

    it('re-raises a stored approval request as an approval', async () => {
      const { suspend } = await replaySuspendedTask({
        pendingToolApprovals: {
          [TOOL_CALL_ID]: {
            toolCallId: TOOL_CALL_ID,
            toolName: 'deleteFile',
            args: { path: '/tmp/x' },
            parentToolName: TOOL_NAME,
            type: 'approval',
            delegatedRunId: 'sub-agent-run',
          },
        },
      });

      expect(suspend).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'approval',
          requireToolApproval: { toolCallId: TOOL_CALL_ID, toolName: 'deleteFile', args: { path: '/tmp/x' } },
          suspendedToolRunId: 'sub-agent-run',
        }),
        { resumeLabel: TOOL_CALL_ID },
      );
    });
  });

  it('adopts an awaited task that was still pending when the workflow replayed', async () => {
    const pubsub = mockPubsub();
    setupRegistry();
    const initData = makeInitData();
    const authoritativeResult = { summary: 'persisted pending result' };

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      disposition: 'awaited',
      timeoutMs: 30_000,
      maxRetries: 1,
    } as any);

    const pendingTask = {
      id: 'task-pending',
      status: 'pending',
      toolName: TOOL_NAME,
      toolCallId: TOOL_CALL_ID,
      args: { topic: 'quantum' },
      agentId: AGENT_ID,
      runId: RUN_ID,
      createdAt: new Date('2026-09-21T12:00:00.000Z'),
      retryCount: 0,
      maxRetries: 1,
      timeoutMs: 30_000,
    } as any;
    const dispatch = vi.fn().mockResolvedValue({ task: { id: 'task-duplicate' }, fallbackToSync: false });
    const restart = vi.fn().mockResolvedValue(pendingTask);
    vi.mocked(createBackgroundTask).mockImplementation(
      (_manager: any, options: any) =>
        ({
          dispatch,
          checkIfExisting: vi.fn().mockResolvedValue(pendingTask),
          checkIfRunning: vi.fn().mockResolvedValue(false),
          restart,
          task: pendingTask,
          cancel: vi.fn(),
          waitForCompletion: vi.fn(async () => {
            await options.context.onResult({
              runId: RUN_ID,
              taskId: 'task-pending',
              toolCallId: TOOL_CALL_ID,
              toolName: TOOL_NAME,
              agentId: AGENT_ID,
              result: authoritativeResult,
              status: 'completed',
              startedAt: new Date(),
              completedAt: new Date(),
            });
            return {
              id: 'task-pending',
              status: 'completed',
              result: authoritativeResult,
            };
          }),
        }) as any,
    );

    const result = await executeStep(pubsub, initData);

    expect(dispatch).not.toHaveBeenCalled();
    expect(restart).toHaveBeenCalledTimes(1);
    expect(result.result).toEqual(authoritativeResult);
    expect(result.providerMetadata).toMatchObject({
      mastra: { backgroundTask: { taskId: 'task-pending', status: 'completed' } },
    });
  });

  it('fails closed when an adopted awaited task cannot be restarted', async () => {
    const pubsub = mockPubsub();
    setupRegistry();
    const initData = makeInitData();
    const runningTask = {
      id: 'task-running',
      status: 'running',
      toolName: TOOL_NAME,
      toolCallId: TOOL_CALL_ID,
      args: { topic: 'quantum' },
      agentId: AGENT_ID,
      runId: RUN_ID,
      createdAt: new Date('2026-09-21T12:00:00.000Z'),
      startedAt: new Date('2026-09-21T12:00:01.000Z'),
      retryCount: 0,
      maxRetries: 1,
      timeoutMs: 30_000,
    } as any;

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      disposition: 'awaited',
      timeoutMs: 30_000,
      maxRetries: 1,
    } as any);

    const dispatch = vi.fn();
    vi.mocked(createBackgroundTask).mockReturnValue({
      dispatch,
      checkIfExisting: vi.fn().mockResolvedValue(runningTask),
      restart: vi.fn().mockRejectedValue(new Error('restart failed')),
      task: runningTask,
      cancel: vi.fn(),
      waitForCompletion: vi.fn(),
    } as any);

    await expect(executeStep(pubsub, initData)).rejects.toThrow('restart failed');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('reconciles an adopted task that becomes terminal before restart', async () => {
    const pubsub = mockPubsub();
    setupRegistry();
    const initData = makeInitData();
    const authoritativeResult = { summary: 'raced terminal result' };
    const runningTask = {
      id: 'task-raced',
      status: 'running',
      toolName: TOOL_NAME,
      toolCallId: TOOL_CALL_ID,
      args: { topic: 'quantum' },
      agentId: AGENT_ID,
      runId: RUN_ID,
      createdAt: new Date('2026-09-21T12:00:00.000Z'),
      startedAt: new Date('2026-09-21T12:00:01.000Z'),
      retryCount: 0,
      maxRetries: 1,
      timeoutMs: 30_000,
    } as any;
    const completedTask = {
      ...runningTask,
      status: 'completed',
      result: authoritativeResult,
      completedAt: new Date('2026-09-21T12:00:02.000Z'),
    } as any;

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      disposition: 'awaited',
      timeoutMs: 30_000,
      maxRetries: 1,
    } as any);

    const dispatch = vi.fn();
    vi.mocked(createBackgroundTask).mockReturnValue({
      dispatch,
      checkIfExisting: vi.fn().mockResolvedValueOnce(runningTask).mockResolvedValueOnce(completedTask),
      restart: vi.fn().mockRejectedValue(new Error("Cannot restart task in status 'completed'")),
      task: completedTask,
      cancel: vi.fn(),
      waitForCompletion: vi.fn().mockResolvedValue(completedTask),
    } as any);

    const result = await executeStep(pubsub, initData);

    expect(dispatch).not.toHaveBeenCalled();
    expect(result.result).toEqual(authoritativeResult);
    expect(result.providerMetadata).toMatchObject({
      mastra: { backgroundTask: { taskId: 'task-raced', status: 'completed' } },
    });
  });

  it.each([
    { status: 'failed', error: { message: 'persisted failure' }, expectedError: 'persisted failure' },
    { status: 'cancelled', error: undefined, expectedError: 'Background task cancelled: task-cancelled' },
    { status: 'timed_out', error: undefined, expectedError: 'Background task timed out: task-timed_out' },
  ])('propagates a persisted awaited $status task without dispatching a duplicate', async testCase => {
    const pubsub = mockPubsub();
    const { messageList } = setupRegistry();
    const initData = makeInitData();
    const terminalTask = {
      id: `task-${testCase.status}`,
      status: testCase.status,
      toolName: TOOL_NAME,
      toolCallId: TOOL_CALL_ID,
      args: { topic: 'quantum' },
      agentId: AGENT_ID,
      runId: RUN_ID,
      error: testCase.error,
      createdAt: new Date('2026-09-21T12:00:00.000Z'),
      startedAt: new Date('2026-09-21T12:00:01.000Z'),
      completedAt: new Date('2026-09-21T12:00:02.000Z'),
      retryCount: 0,
      maxRetries: 0,
      timeoutMs: 30_000,
    } as any;

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      disposition: 'awaited',
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    const dispatch = vi.fn();
    vi.mocked(createBackgroundTask).mockReturnValue({
      dispatch,
      checkIfExisting: vi.fn().mockResolvedValue(terminalTask),
      checkIfRunning: vi.fn(),
      restart: vi.fn(),
      task: terminalTask,
      cancel: vi.fn(),
      waitForCompletion: vi.fn().mockResolvedValue(terminalTask),
    } as any);

    await expect(executeStep(pubsub, initData)).rejects.toThrow(testCase.expectedError);
    expect(dispatch).not.toHaveBeenCalled();
    expect(messageList.updateToolInvocation).toHaveBeenCalledTimes(1);
    expect(messageList.updateToolInvocation).toHaveBeenCalledWith(
      expect.objectContaining({
        toolInvocation: expect.objectContaining({
          state: 'output-error',
          errorText: `Background task failed: ${testCase.expectedError}`,
        }),
      }),
      expect.anything(),
    );
  });

  it('does not reconcile an awaited terminal task twice after the transcript was already persisted', async () => {
    const pubsub = mockPubsub();
    const { messageList, saveQueueManager } = setupRegistry();
    const initData = makeInitData();
    const authoritativeResult = { summary: 'persisted result' };
    const terminalTask = {
      id: 'task-terminal',
      status: 'completed',
      toolName: TOOL_NAME,
      toolCallId: TOOL_CALL_ID,
      args: { topic: 'quantum' },
      agentId: AGENT_ID,
      runId: RUN_ID,
      result: authoritativeResult,
      createdAt: new Date('2026-09-21T12:00:00.000Z'),
      startedAt: new Date('2026-09-21T12:00:01.000Z'),
      completedAt: new Date('2026-09-21T12:00:02.000Z'),
      retryCount: 0,
      maxRetries: 0,
      timeoutMs: 30_000,
    } as any;
    messageList.get.all.db.mockReturnValue([
      {
        role: 'assistant',
        content: {
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                state: 'result',
                toolCallId: TOOL_CALL_ID,
                toolName: TOOL_NAME,
                args: { topic: 'quantum' },
                result: authoritativeResult,
              },
              providerMetadata: {
                mastra: { backgroundTask: { taskId: terminalTask.id, status: 'completed' } },
              },
            },
          ],
        },
      },
    ]);

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      disposition: 'awaited',
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    const dispatch = vi.fn();
    vi.mocked(createBackgroundTask).mockReturnValue({
      dispatch,
      checkIfExisting: vi.fn().mockResolvedValue(terminalTask),
      checkIfRunning: vi.fn(),
      restart: vi.fn(),
      task: terminalTask,
      cancel: vi.fn(),
      waitForCompletion: vi.fn().mockResolvedValue(terminalTask),
    } as any);

    const result = await executeStep(pubsub, initData);

    expect(result.result).toEqual(authoritativeResult);
    expect(dispatch).not.toHaveBeenCalled();
    expect(messageList.updateToolInvocation).not.toHaveBeenCalled();
    expect(messageList.add).not.toHaveBeenCalled();
    expect(saveQueueManager.flushMessages).not.toHaveBeenCalled();
  });

  it('skips a transcript part from a different background task and applies the reconciled result', async () => {
    // Providers reuse tool-call ids ("call_0", "call_1", ...) on every turn,
    // so a memory-backed transcript legitimately contains parts with the same
    // toolCallId but a different taskId — earlier dispatches, not conflicts.
    // The identity scan must key on (toolCallId, taskId) and skip foreign
    // parts instead of failing closed.
    const pubsub = mockPubsub();
    const { messageList } = setupRegistry();
    const initData = makeInitData();
    const authoritativeResult = { summary: 'persisted result' };
    const terminalTask = {
      id: 'task-terminal',
      status: 'completed',
      toolName: TOOL_NAME,
      toolCallId: TOOL_CALL_ID,
      args: { topic: 'quantum' },
      agentId: AGENT_ID,
      runId: RUN_ID,
      result: authoritativeResult,
      createdAt: new Date('2026-09-21T12:00:00.000Z'),
      startedAt: new Date('2026-09-21T12:00:01.000Z'),
      completedAt: new Date('2026-09-21T12:00:02.000Z'),
      retryCount: 0,
      maxRetries: 0,
      timeoutMs: 30_000,
    } as any;
    messageList.get.all.db.mockReturnValue([
      {
        role: 'assistant',
        content: {
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                state: 'result',
                toolCallId: TOOL_CALL_ID,
                toolName: TOOL_NAME,
                args: { topic: 'quantum' },
                result: { summary: 'different result' },
              },
              providerMetadata: {
                mastra: { backgroundTask: { taskId: 'task-other', status: 'completed' } },
              },
            },
          ],
        },
      },
    ]);

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      disposition: 'awaited',
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    const dispatch = vi.fn();
    vi.mocked(createBackgroundTask).mockReturnValue({
      dispatch,
      checkIfExisting: vi.fn().mockResolvedValue(terminalTask),
      checkIfRunning: vi.fn(),
      restart: vi.fn(),
      task: terminalTask,
      cancel: vi.fn(),
      waitForCompletion: vi.fn().mockResolvedValue(terminalTask),
    } as any);

    const result = await executeStep(pubsub, initData);

    // The reconciled result is returned and written as this dispatch's own
    // record; the foreign part is left untouched and nothing re-dispatches.
    expect(result.result).toEqual(authoritativeResult);
    expect(dispatch).not.toHaveBeenCalled();
    expect(messageList.updateToolInvocation).toHaveBeenCalledTimes(1);
    expect(messageList.updateToolInvocation).toHaveBeenCalledWith(
      expect.objectContaining({
        toolInvocation: expect.objectContaining({ toolCallId: TOOL_CALL_ID, result: authoritativeResult }),
      }),
      expect.objectContaining({
        backgroundTasks: { [TOOL_CALL_ID]: expect.objectContaining({ taskId: 'task-terminal' }) },
      }),
    );
  });

  it('fails closed when the persisted transcript contains a conflicting terminal status', async () => {
    const pubsub = mockPubsub();
    const { messageList } = setupRegistry();
    const initData = makeInitData();
    const terminalTask = {
      id: 'task-terminal',
      status: 'completed',
      toolName: TOOL_NAME,
      toolCallId: TOOL_CALL_ID,
      args: { topic: 'quantum' },
      agentId: AGENT_ID,
      runId: RUN_ID,
      result: { summary: 'persisted result' },
      createdAt: new Date('2026-09-21T12:00:00.000Z'),
      startedAt: new Date('2026-09-21T12:00:01.000Z'),
      completedAt: new Date('2026-09-21T12:00:02.000Z'),
      retryCount: 0,
      maxRetries: 0,
      timeoutMs: 30_000,
    } as any;
    messageList.get.all.db.mockReturnValue([
      {
        role: 'assistant',
        content: {
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                state: 'result',
                toolCallId: TOOL_CALL_ID,
                toolName: TOOL_NAME,
                args: { topic: 'quantum' },
                result: { summary: 'different result' },
              },
              providerMetadata: {
                mastra: { backgroundTask: { taskId: 'task-terminal', status: 'failed' } },
              },
            },
          ],
        },
      },
    ]);

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      disposition: 'awaited',
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    const dispatch = vi.fn();
    vi.mocked(createBackgroundTask).mockReturnValue({
      dispatch,
      checkIfExisting: vi.fn().mockResolvedValue(terminalTask),
      checkIfRunning: vi.fn(),
      restart: vi.fn(),
      task: terminalTask,
      cancel: vi.fn(),
      waitForCompletion: vi.fn().mockResolvedValue(terminalTask),
    } as any);

    await expect(executeStep(pubsub, initData)).rejects.toThrow(
      'Background task status conflict for task "task-terminal": expected "completed", found "failed"',
    );
    expect(dispatch).not.toHaveBeenCalled();
    expect(messageList.updateToolInvocation).not.toHaveBeenCalled();
  });

  it.each([
    { outcome: 'resumed', resumeData: false, checkIfSuspended: true, checkIfRunning: false },
    { outcome: 'restarted', resumeData: undefined, checkIfSuspended: false, checkIfRunning: true },
  ])('waits for an awaited $outcome task and returns its authoritative result', async testCase => {
    const pubsub = mockPubsub();
    const { messageList } = setupRegistry();
    const initData = makeInitData();
    const taskId = `task-${testCase.outcome}`;
    const authoritativeResult = { summary: `${testCase.outcome} result` };

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      disposition: 'awaited',
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    let capturedOnResult: any;
    const resume = vi.fn().mockResolvedValue({ id: taskId });
    const restart = vi.fn().mockResolvedValue({ id: taskId });
    const dispatch = vi.fn();
    const waitForCompletion = vi.fn(async () => {
      await capturedOnResult({
        runId: RUN_ID,
        taskId,
        toolCallId: TOOL_CALL_ID,
        toolName: TOOL_NAME,
        agentId: AGENT_ID,
        result: authoritativeResult,
        status: 'completed',
        startedAt: new Date(),
        completedAt: new Date(),
      });
      return { id: taskId, status: 'completed', result: authoritativeResult };
    });
    vi.mocked(createBackgroundTask).mockImplementation((_mgr: any, opts: any) => {
      capturedOnResult = opts.context.onResult;
      return {
        dispatch,
        resume,
        checkIfExisting: vi.fn().mockResolvedValue(undefined),
        checkIfSuspended: vi.fn().mockResolvedValue(testCase.checkIfSuspended),
        checkIfRunning: vi.fn().mockResolvedValue(testCase.checkIfRunning),
        restart,
        task: { id: taskId },
        cancel: vi.fn(),
        waitForCompletion,
      } as any;
    });

    const result = await executeStep(pubsub, initData, undefined, testCase.resumeData);

    expect(waitForCompletion).toHaveBeenCalledWith({ abortSignal: expect.any(AbortSignal), settleOnSuspend: true });
    expect(result.result).toEqual(authoritativeResult);
    expect(result.providerMetadata).toMatchObject({
      mastra: { backgroundTask: { taskId, status: 'completed' } },
    });
    expect(messageList.updateToolInvocation).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
    if (testCase.outcome === 'resumed') {
      expect(resume).toHaveBeenCalledWith(testCase.resumeData);
      expect(restart).not.toHaveBeenCalled();
    } else {
      expect(restart).toHaveBeenCalledTimes(1);
      expect(resume).not.toHaveBeenCalled();
    }
  });

  it('passes background work identity and disposition to the durable task executor', async () => {
    const pubsub = mockPubsub();
    const { entry } = setupRegistry();
    const initData = makeInitData();

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      disposition: 'awaited',
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    let capturedContext: any;
    vi.mocked(createBackgroundTask).mockImplementation((_mgr: any, opts: any) => {
      capturedContext = opts.context;
      return {
        dispatch: vi.fn().mockResolvedValue({ task: { id: 'task-context' }, fallbackToSync: false }),
        checkIfExisting: vi.fn().mockResolvedValue(undefined),
        checkIfRunning: vi.fn().mockResolvedValue(false),
        restart: vi.fn(),
        task: { id: 'task-context' },
        cancel: vi.fn(),
        waitForCompletion: vi.fn(() => new Promise(() => {})),
      } as any;
    });

    const execution = executeStep(pubsub, initData);
    await vi.waitFor(() => expect(capturedContext).toBeDefined());
    await capturedContext.executor.execute({ topic: 'quantum' }, {});

    expect(entry.tools[TOOL_NAME].execute).toHaveBeenCalledWith(
      { topic: 'quantum' },
      expect.objectContaining({
        isBackgroundTask: true,
        [BACKGROUND_WORK_CONTEXT]: {
          originRunId: RUN_ID,
          originToolCallId: TOOL_CALL_ID,
          taskId: 'task-context',
          invocationKind: 'tool',
          disposition: 'awaited',
        },
      }),
    );

    // The awaited step is intentionally still blocked because this test only
    // exercises the executor context, not terminal task reconciliation.
    void execution;
  });

  it('returns an awaited cancellation without waiting for result reconciliation', async () => {
    const pubsub = mockPubsub();
    const execute = vi.fn().mockResolvedValue({ summary: 'sync fallback' });
    setupRegistry({
      tools: {
        [TOOL_NAME]: {
          execute,
          backgroundConfig: { enabled: true },
        },
      },
    });
    const initData = makeInitData();

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      disposition: 'awaited',
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    const waitForCompletion = vi.fn().mockResolvedValue({ id: 'task-cancelled', status: 'cancelled' });
    vi.mocked(createBackgroundTask).mockReturnValue({
      dispatch: vi.fn().mockResolvedValue({ task: { id: 'task-cancelled' }, fallbackToSync: false }),
      checkIfExisting: vi.fn().mockResolvedValue(null),
      checkIfRunning: vi.fn().mockResolvedValue(false),
      restart: vi.fn(),
      task: { id: 'task-cancelled' },
      cancel: vi.fn(),
      waitForCompletion,
    } as any);

    await expect(executeStep(pubsub, initData)).rejects.toThrow('Background task cancelled: task-cancelled');
    expect(execute).not.toHaveBeenCalled();
  });

  it('exposes the adoption bridge to durable background tools and waits for completion', async () => {
    const pubsub = mockPubsub();
    let resolveCompletion!: (result: { summary: string }) => void;
    const completion = new Promise<{ summary: string }>(resolve => {
      resolveCompletion = resolve;
    });
    let toolOptions: any;
    const execute = vi.fn(async (_args: unknown, options: any) => {
      toolOptions = options;
      options.background.adopt({ completion });
      return { summary: 'acknowledged' };
    });
    setupRegistry({
      tools: {
        [TOOL_NAME]: {
          execute,
          backgroundConfig: { enabled: true },
        },
      },
    });
    const initData = makeInitData();

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      disposition: 'deferred',
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    let capturedExecutor: any;
    const mockTask = { id: 'task-adopted' };
    vi.mocked(createBackgroundTask).mockImplementation((_manager: any, options: any) => {
      capturedExecutor = options.context.executor;
      return {
        dispatch: vi.fn().mockResolvedValue({ task: mockTask, fallbackToSync: false }),
        checkIfRunning: vi.fn().mockResolvedValue(false),
        restart: vi.fn(),
        task: mockTask,
        cancel: vi.fn(),
        waitForCompletion: vi.fn(),
      } as any;
    });

    await executeStep(pubsub, initData);
    let settled = false;
    const executorResult = capturedExecutor.execute(baseInput().args).finally(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());

    expect(settled).toBe(false);
    expect(toolOptions.isBackgroundTask).toBe(true);
    expect(toolOptions.background).toMatchObject({
      taskId: 'task-adopted',
      disposition: 'deferred',
    });

    resolveCompletion({ summary: 'finished' });
    await expect(executorResult).resolves.toEqual({ summary: 'finished' });
  });

  it('validates adopted durable background results against the tool output schema', async () => {
    const pubsub = mockPubsub();
    setupRegistry({
      tools: {
        [TOOL_NAME]: {
          backgroundConfig: { enabled: true },
          outputSchema: z.object({ summary: z.number() }),
          execute: vi.fn(async (_args: unknown, options: any) => {
            options.background.adopt({ completion: Promise.resolve({ summary: 'invalid' }) });
            return { summary: 42 };
          }),
        },
      },
    });
    const initData = makeInitData();

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      disposition: 'deferred',
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    let capturedExecutor: any;
    const mockTask = { id: 'task-invalid-adopted' };
    vi.mocked(createBackgroundTask).mockImplementation((_manager: any, options: any) => {
      capturedExecutor = options.context.executor;
      return {
        dispatch: vi.fn().mockResolvedValue({ task: mockTask, fallbackToSync: false }),
        checkIfRunning: vi.fn().mockResolvedValue(false),
        restart: vi.fn(),
        task: mockTask,
        cancel: vi.fn(),
        waitForCompletion: vi.fn(),
      } as any;
    });

    await executeStep(pubsub, initData);
    await expect(capturedExecutor.execute(baseInput().args)).resolves.toMatchObject({
      error: true,
      message: expect.stringContaining(`Tool output validation failed for ${TOOL_NAME}`),
    });
  });

  it('falls back to sync execution when fallbackToSync is true', async () => {
    const pubsub = mockPubsub();
    const { entry: _entry } = setupRegistry();
    const initData = makeInitData();

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    vi.mocked(createBackgroundTask).mockReturnValue({
      dispatch: vi.fn().mockResolvedValue({ task: { id: 't1' }, fallbackToSync: true }),
      checkIfRunning: vi.fn().mockResolvedValue(false),
      restart: vi.fn(),
      task: { id: 't1' },
      cancel: vi.fn(),
      waitForCompletion: vi.fn(),
    } as any);

    const result = await executeStep(pubsub, initData);

    // Should have fallen through to synchronous execution
    expect(result.result).toEqual({ summary: 'done' });
  });

  it('falls back to sync execution when dispatch throws', async () => {
    const pubsub = mockPubsub();
    setupRegistry();
    const initData = makeInitData();

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    vi.mocked(createBackgroundTask).mockReturnValue({
      dispatch: vi.fn().mockRejectedValue(new Error('dispatch boom')),
      checkIfRunning: vi.fn().mockResolvedValue(false),
      restart: vi.fn(),
      task: { id: 't1' } as any,
      cancel: vi.fn(),
      waitForCompletion: vi.fn(),
    } as any);

    const result = await executeStep(pubsub, initData);

    // Fell through to sync, tool executed normally
    expect(result.result).toEqual({ summary: 'done' });
  });

  it('emits background-task-started chunk via PubSub after successful dispatch', async () => {
    const pubsub = mockPubsub();
    setupRegistry();
    const initData = makeInitData();

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    vi.mocked(createBackgroundTask).mockReturnValue({
      dispatch: vi.fn().mockResolvedValue({ task: { id: 'task-x' }, fallbackToSync: false }),
      checkIfRunning: vi.fn().mockResolvedValue(false),
      restart: vi.fn(),
      task: { id: 'task-x' },
      cancel: vi.fn(),
      waitForCompletion: vi.fn(),
    } as any);

    await executeStep(pubsub, initData);

    expect(vi.mocked(emitChunkEvent)).toHaveBeenCalledWith(
      pubsub,
      RUN_ID,
      expect.objectContaining({
        type: 'background-task-started',
        payload: expect.objectContaining({
          taskId: 'task-x',
          toolName: TOOL_NAME,
          toolCallId: TOOL_CALL_ID,
        }),
      }),
      // Final as produced: plain enqueues it past the output processors.
      true,
    );
  });

  it('keeps the task dispatched when status chunk emission fails', async () => {
    const pubsub = mockPubsub();
    const execute = vi.fn().mockResolvedValue({ summary: 'sync fallback' });
    setupRegistry({
      tools: {
        [TOOL_NAME]: {
          execute,
          backgroundConfig: { enabled: true },
        },
      },
    });
    const initData = makeInitData();

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);
    vi.mocked(emitChunkEvent).mockRejectedValueOnce(new Error('status chunk failed'));
    vi.mocked(createBackgroundTask).mockReturnValue({
      dispatch: vi.fn().mockResolvedValue({ task: { id: 'task-x' }, fallbackToSync: false }),
      checkIfRunning: vi.fn().mockResolvedValue(false),
      restart: vi.fn(),
      task: { id: 'task-x' },
      cancel: vi.fn(),
      waitForCompletion: vi.fn(),
    } as any);

    await expect(executeStep(pubsub, initData)).resolves.toEqual(
      expect.objectContaining({
        result: expect.stringContaining('Background task started'),
      }),
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'completed', existingInvocation: true },
    { status: 'failed', existingInvocation: true },
    { status: 'completed', existingInvocation: false },
    { status: 'failed', existingInvocation: false },
  ])(
    'onResult persists $status metadata (existing invocation: $existingInvocation)',
    async ({ status, existingInvocation }) => {
      const pubsub = mockPubsub();
      const { messageList, saveQueueManager } = setupRegistry();
      const initData = makeInitData();
      messageList.updateToolInvocation.mockReturnValue(existingInvocation);
      const providerMetadata = { vendor: { trace: 'keep' }, mastra: { custom: 'keep' } };

      let capturedOnResult: any;
      vi.mocked(resolveBackgroundConfig).mockReturnValue({
        runInBackground: true,
        timeoutMs: 30_000,
        maxRetries: 0,
      } as any);

      vi.mocked(createBackgroundTask).mockImplementation((_mgr: any, opts: any) => {
        capturedOnResult = opts.context.onResult;
        return {
          dispatch: vi.fn().mockResolvedValue({ task: { id: 't-r' }, fallbackToSync: false }),
          checkIfRunning: vi.fn().mockResolvedValue(false),
          restart: vi.fn(),
          task: { id: 't-r' },
          cancel: vi.fn(),
          waitForCompletion: vi.fn(),
        } as any;
      });

      await executeStep(pubsub, initData, { ...baseInput(), providerMetadata });

      // Simulate bg task completion
      await capturedOnResult({
        runId: RUN_ID,
        taskId: 't-r',
        toolCallId: TOOL_CALL_ID,
        toolName: TOOL_NAME,
        agentId: AGENT_ID,
        result: { summary: 'real result' },
        status,
        error: status === 'failed' ? { message: 'boom' } : undefined,
        startedAt: new Date(),
        completedAt: new Date(),
      });

      expect(messageList.updateToolInvocation).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'tool-invocation',
          providerMetadata: {
            vendor: { trace: 'keep' },
            mastra: { custom: 'keep', modelOutput: null, backgroundTask: { taskId: 't-r', status } },
          },
          toolInvocation: expect.objectContaining({
            toolCallId: TOOL_CALL_ID,
            ...(status === 'failed'
              ? { state: 'output-error', errorText: 'Background task failed: boom' }
              : { state: 'result', result: { summary: 'real result' } }),
          }),
        }),
        expect.objectContaining({
          backgroundTasks: expect.objectContaining({
            [TOOL_CALL_ID]: expect.objectContaining({ taskId: 't-r' }),
          }),
        }),
      );

      if (!existingInvocation) {
        expect(messageList.add).toHaveBeenCalledWith(
          [
            expect.objectContaining({
              role: 'tool',
              content: [
                expect.objectContaining({
                  type: 'tool-result',
                  providerOptions: {
                    vendor: { trace: 'keep' },
                    mastra: { custom: 'keep', modelOutput: null, backgroundTask: { taskId: 't-r', status } },
                  },
                }),
              ],
            }),
          ],
          'response',
        );
      }
      expect(saveQueueManager.flushMessages).toHaveBeenCalledWith(messageList, 'thread-1', undefined, {
        beforePersist: expect.any(Function),
        throwOnError: true,
      });
    },
  );

  describe('result applied to the run that is still live in this process', () => {
    async function completeLive(registryOverrides: Record<string, any> = {}, initOverrides: Record<string, any> = {}) {
      const pubsub = mockPubsub();
      const { messageList, saveQueueManager } = setupRegistry(registryOverrides);
      messageList.updateToolInvocation.mockReturnValue(true);
      const baseInit = makeInitData();
      const initData = { ...baseInit, state: { ...baseInit.state, ...initOverrides } };
      const notify = vi.fn().mockResolvedValue(undefined);
      const mastra = {
        getLogger: () => undefined,
        listAgents: () => ({ agent: { id: AGENT_ID, __notifyBackgroundTaskFinished: notify } }),
      };
      let onResult: any;
      vi.mocked(resolveBackgroundConfig).mockReturnValue({
        runInBackground: true,
        disposition: 'deferred',
        timeoutMs: 30_000,
        maxRetries: 0,
      } as any);
      vi.mocked(createBackgroundTask).mockImplementation((_mgr: any, opts: any) => {
        onResult = opts.context.onResult;
        return {
          dispatch: vi.fn().mockResolvedValue({ task: { id: 't-live' }, fallbackToSync: false }),
          checkIfRunning: vi.fn().mockResolvedValue(false),
          restart: vi.fn(),
          task: { id: 't-live' },
          cancel: vi.fn(),
          waitForCompletion: vi.fn(),
        } as any;
      });
      await executeStep(pubsub, initData, baseInput(), undefined, undefined, mastra);
      await onResult({
        runId: RUN_ID,
        taskId: 't-live',
        toolCallId: TOOL_CALL_ID,
        toolName: TOOL_NAME,
        agentId: AGENT_ID,
        result: { summary: 'real result' },
        status: 'completed',
        startedAt: new Date(),
        completedAt: new Date(),
      });
      return { messageList, saveQueueManager, notify };
    }

    it('tells the thread the result was saved once the save succeeds', async () => {
      const { notify } = await completeLive();
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ taskId: 't-live', resultSaved: true }));
    });

    it('does not say the result was saved when the save fails, and keeps it in the run', async () => {
      const saveQueueManager = { flushMessages: vi.fn().mockRejectedValue(new Error('storage down')) };
      const { messageList, notify } = await completeLive({ saveQueueManager });
      expect(messageList.updateToolInvocation).toHaveBeenCalled();
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ taskId: 't-live', resultSaved: false }));
    });

    it('does not say the result was saved when memory is read-only', async () => {
      const { saveQueueManager, notify } = await completeLive({}, { memoryConfig: { readOnly: true } });
      expect(saveQueueManager.flushMessages).not.toHaveBeenCalled();
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ taskId: 't-live', resultSaved: false }));
    });
  });

  it('onExecution hook updates message metadata with startedAt/taskId', async () => {
    const pubsub = mockPubsub();
    const { messageList } = setupRegistry();
    const initData = makeInitData();

    let capturedOnExecution: any;
    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    vi.mocked(createBackgroundTask).mockImplementation((_mgr: any, opts: any) => {
      capturedOnExecution = opts.context.onExecution;
      return {
        dispatch: vi.fn().mockResolvedValue({ task: { id: 't-e' }, fallbackToSync: false }),
        checkIfRunning: vi.fn().mockResolvedValue(false),
        restart: vi.fn(),
        task: { id: 't-e' },
        cancel: vi.fn(),
        waitForCompletion: vi.fn(),
      } as any;
    });

    await executeStep(pubsub, initData);

    const startedAt = new Date();
    await capturedOnExecution({
      runId: RUN_ID,
      taskId: 't-e',
      toolCallId: TOOL_CALL_ID,
      toolName: TOOL_NAME,
      agentId: AGENT_ID,
      startedAt,
    });

    expect(messageList.updateMessageMetadataByToolCallId).toHaveBeenCalledWith(
      TOOL_CALL_ID,
      expect.objectContaining({
        backgroundTasks: expect.objectContaining({
          [TOOL_CALL_ID]: expect.objectContaining({
            startedAt,
            taskId: 't-e',
          }),
        }),
      }),
    );
    expect(messageList.updateToolInvocation).not.toHaveBeenCalled();
  });

  it('onChunk emits tool-call + tool-result chunks via PubSub on completion', async () => {
    const pubsub = mockPubsub();
    setupRegistry();
    const initData = makeInitData();

    let capturedOnChunk: any;
    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    vi.mocked(createBackgroundTask).mockImplementation((_mgr: any, opts: any) => {
      capturedOnChunk = opts.context.onChunk;
      return {
        dispatch: vi.fn().mockResolvedValue({ task: { id: 't-c' }, fallbackToSync: false }),
        checkIfRunning: vi.fn().mockResolvedValue(false),
        restart: vi.fn(),
        task: { id: 't-c' },
        cancel: vi.fn(),
        waitForCompletion: vi.fn(),
      } as any;
    });

    await executeStep(pubsub, initData);
    vi.mocked(emitChunkEvent).mockClear();

    // Simulate bg-task-completed chunk from a different runId (continuation scenario)
    capturedOnChunk({
      type: 'background-task-completed',
      payload: {
        runId: 'run-bg-2',
        taskId: 't-c',
        toolCallId: TOOL_CALL_ID,
        toolName: TOOL_NAME,
        result: { summary: 'done' },
      },
    });

    // Published once the step has decided where the chunks are processed, so after onChunk returns.
    await vi.waitFor(() => expect(vi.mocked(emitChunkEvent).mock.calls).toHaveLength(2));
    const calls = vi.mocked(emitChunkEvent).mock.calls;
    const types = calls.map(c => c[2].type);
    expect(types).toContain('tool-call');
    expect(types).toContain('tool-result');
    expect(calls.find(c => c[2].type === 'tool-result')?.[2]).toMatchObject({
      payload: { providerMetadata: { mastra: { backgroundTask: { taskId: 't-c', status: 'completed' } } } },
    });
  });

  it('onChunk emits tool-call + tool-error chunks via PubSub on failure', async () => {
    const pubsub = mockPubsub();
    setupRegistry();
    const initData = makeInitData();

    let capturedOnChunk: any;
    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    vi.mocked(createBackgroundTask).mockImplementation((_mgr: any, opts: any) => {
      capturedOnChunk = opts.context.onChunk;
      return {
        dispatch: vi.fn().mockResolvedValue({ task: { id: 't-f' }, fallbackToSync: false }),
        checkIfRunning: vi.fn().mockResolvedValue(false),
        restart: vi.fn(),
        task: { id: 't-f' },
        cancel: vi.fn(),
        waitForCompletion: vi.fn(),
      } as any;
    });

    await executeStep(pubsub, initData);
    vi.mocked(emitChunkEvent).mockClear();

    capturedOnChunk({
      type: 'background-task-failed',
      payload: {
        runId: 'run-bg-3',
        taskId: 't-f',
        toolCallId: TOOL_CALL_ID,
        toolName: TOOL_NAME,
        error: { message: 'boom' },
      },
    });

    // Published once the step has decided where the chunks are processed, so after onChunk returns.
    await vi.waitFor(() => expect(vi.mocked(emitChunkEvent).mock.calls).toHaveLength(2));
    const calls = vi.mocked(emitChunkEvent).mock.calls;
    const types = calls.map(c => c[2].type);
    expect(types).toContain('tool-call');
    expect(types).toContain('tool-error');
    expect(calls.find(c => c[2].type === 'tool-error')?.[2]).toMatchObject({
      payload: { providerMetadata: { mastra: { backgroundTask: { taskId: 't-f', status: 'failed' } } } },
    });
  });

  it('passes threadId and resourceId in the task payload', async () => {
    const pubsub = mockPubsub();
    setupRegistry();
    const initData = makeInitData();

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    vi.mocked(createBackgroundTask).mockReturnValue({
      dispatch: vi.fn().mockResolvedValue({ task: { id: 't-p' }, fallbackToSync: false }),
      checkIfRunning: vi.fn().mockResolvedValue(false),
      restart: vi.fn(),
      task: { id: 't-p' },
      cancel: vi.fn(),
      waitForCompletion: vi.fn(),
    } as any);

    await executeStep(pubsub, initData);

    const callArgs = vi.mocked(createBackgroundTask).mock.calls[0]![1]!;
    expect(callArgs.threadId).toBe('thread-1');
    expect(callArgs.resourceId).toBe('user-1');
  });
});

describe('durable tool-call activeTools enforcement', () => {
  it('rejects Mastra-resolved tools outside activeTools when the run registry is unavailable', async () => {
    const pubsub = mockPubsub();
    const hiddenExecute = vi.fn().mockResolvedValue('hidden');
    vi.mocked(_resolveTool).mockReturnValue({
      execute: hiddenExecute,
    } as any);

    const result = await executeStep(
      pubsub,
      makeInitData({
        options: {
          requireToolApproval: false,
          activeTools: ['allowedTool'],
        },
      }),
      {
        ...baseInput(),
        toolName: 'hiddenTool',
      },
    );

    expect(result.error).toEqual(
      expect.objectContaining({
        name: 'ToolNotFoundError',
        message: expect.stringContaining('Available tools: allowedTool'),
      }),
    );
    expect(hiddenExecute).not.toHaveBeenCalled();
  });
});

describe('durable tool-call background resume with falsy payload (#22363 parity)', () => {
  const setupSuspendedTask = () => {
    const pubsub = mockPubsub();
    setupRegistry();
    const initData = makeInitData();

    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    const resume = vi.fn().mockResolvedValue({ id: 'resumed-task' });
    const dispatch = vi.fn().mockResolvedValue({ task: { id: 'brand-new-task' }, fallbackToSync: false });
    vi.mocked(createBackgroundTask).mockReturnValue({
      dispatch,
      resume,
      checkIfSuspended: vi.fn().mockResolvedValue(true),
      checkIfRunning: vi.fn().mockResolvedValue(false),
      restart: vi.fn(),
      task: { id: 'suspended-task' },
      cancel: vi.fn(),
      waitForCompletion: vi.fn(),
    } as any);

    return { pubsub, initData, resume, dispatch };
  };

  // A tool with a primitive resumeSchema can be resumed with `false` / `0` / `''`.
  // Treating those as "no resume data" would dispatch a second task and strand
  // the suspended one (same bug as #22363 in the regular loop).
  it.each([false, 0, ''])('resumes the suspended task instead of dispatching when resumeData is %j', async payload => {
    const { pubsub, initData, resume, dispatch } = setupSuspendedTask();

    const result = await executeStep(pubsub, initData, undefined, payload);

    expect(resume).toHaveBeenCalledWith(payload);
    expect(dispatch).not.toHaveBeenCalled();
    expect(result.result).toContain('Background task resumed');
    expect(result.providerMetadata).toMatchObject({
      mastra: { backgroundTask: { taskId: 'resumed-task', status: 'running' } },
    });
  });

  it('dispatches a fresh task when resumeData is absent', async () => {
    const { pubsub, initData, resume, dispatch } = setupSuspendedTask();

    const result = await executeStep(pubsub, initData);

    expect(resume).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalled();
    expect(result.result).toContain('Background task started');
  });
});

describe('durable tool-call model override policy (#31614, #31612)', () => {
  const captureOverrides = () => {
    const seen: unknown[] = [];
    vi.mocked(resolveBackgroundConfig).mockImplementation((opts: any) => {
      seen.push(opts.llmBgOverrides);
      return { runInBackground: false, disposition: 'foreground', timeoutMs: 30_000, maxRetries: 0 } as any;
    });
    return seen;
  };

  // An agent-wide `modelOverrides: false` (tools: 'all') must drop a stray
  // `_background` before the dispatch ladder, so a policy that also applies to
  // the regular loop applies identically in the durable path. The override is
  // stripped, so the resolved config sees no per-call override and the tool
  // receives args without the internal key.
  it('strips a disallowed `_background` override before the dispatch ladder', async () => {
    const pubsub = mockPubsub();
    const { entry } = setupRegistry({
      backgroundTasksConfig: { tools: 'all', modelOverrides: false },
    });
    const initData = makeInitData();
    const seen = captureOverrides();

    await executeStep(pubsub, initData, {
      toolCallId: TOOL_CALL_ID,
      toolName: TOOL_NAME,
      args: { topic: 'quantum', _background: { enabled: true } },
    });

    expect(seen).toEqual([undefined]);
    expect(entry.tools[TOOL_NAME].execute).toHaveBeenCalledWith({ topic: 'quantum' }, expect.anything());
  });

  // Control: without an agent-wide override opt-out the same `_background`
  // reaches the dispatch ladder, proving the previous test exercises the new
  // policy rather than the pre-existing `_background` stripping.
  it('honors an allowed `_background` override', async () => {
    const pubsub = mockPubsub();
    setupRegistry();
    const initData = makeInitData();
    const seen = captureOverrides();

    await executeStep(pubsub, initData, {
      toolCallId: TOOL_CALL_ID,
      toolName: TOOL_NAME,
      args: { topic: 'quantum', _background: { enabled: true } },
    });

    expect(seen).toEqual([{ enabled: true }]);
  });
});

describe('background results applied on a worker that did not start the run', () => {
  const placeholder = (toolCallId: string, taskId: string) => ({
    type: 'tool-invocation' as const,
    toolInvocation: {
      state: 'result' as const,
      toolCallId,
      toolName: TOOL_NAME,
      args: {},
      result: 'Background task started',
    },
    providerMetadata: { mastra: { backgroundTask: { taskId, status: 'running' } } },
  });
  const completedPart = (toolCallId: string, taskId: string) => ({
    ...placeholder(toolCallId, taskId),
    toolInvocation: { ...placeholder(toolCallId, taskId).toolInvocation, result: { from: taskId } },
    providerMetadata: { mastra: { backgroundTask: { taskId, status: 'completed' } } },
  });

  /**
   * A stored thread whose assistant message holds placeholders for `t-a` and `t-b`, on a worker whose
   * registry has no live conversation. Saves replace whole messages, as storage adapters do.
   */
  async function setup(
    hooks: {
      duringRecall?: () => void;
      flushDelay?: (taskIds: string[]) => Promise<void>;
      actor?: unknown;
      scopeGrant?: unknown;
      toolExecute?: (args: unknown, options: any) => unknown;
    } = {},
    initOverrides: Record<string, any> = {},
  ) {
    const store = new Map<string, any>([
      [
        'user-1',
        {
          id: 'user-1',
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text: 'go' }] },
          createdAt: new Date(1),
        },
      ],
      [
        'asst-1',
        {
          id: 'asst-1',
          role: 'assistant',
          content: { format: 2, parts: [placeholder('call-a', 't-a'), placeholder('call-b', 't-b')] },
          createdAt: new Date(2),
        },
      ],
    ]);
    const memory = {
      recall: vi.fn(async () => {
        const messages = structuredClone([...store.values()]);
        hooks.duringRecall?.();
        return { messages };
      }),
    };
    const flushStarted: string[] = [];
    const saveQueueManager = {
      flushMessages: vi.fn(async (list: any, _threadId: string, _config: unknown, options?: any) => {
        await options?.beforePersist?.();
        const messages = structuredClone(list.get.all.db());
        const applied = messages
          .flatMap((m: any) => m.content.parts)
          .filter((p: any) => p.providerMetadata?.mastra?.backgroundTask?.status === 'completed')
          .map((p: any) => p.providerMetadata.mastra.backgroundTask.taskId);
        flushStarted.push(applied.join(','));
        await hooks.flushDelay?.(applied);
        for (const message of messages) store.set(message.id, message);
      }),
    };
    const tasks: Record<string, any> = {};
    // A real manager supplies the per-thread save queue; task reads come from the fake store.
    const bgManager = Object.assign(new BackgroundTaskManager(), {
      config: {},
      listTasks: vi.fn(),
      getTask: vi.fn(async (id: string) => tasks[id] ?? null),
    });
    vi.mocked(resolveBackgroundConfig).mockReturnValue({
      runInBackground: true,
      disposition: 'deferred',
      timeoutMs: 30_000,
      maxRetries: 0,
    } as any);

    const notify = vi.fn(async () => {});
    const mastra = {
      getLogger: () => undefined,
      listAgents: () => ({ agent: { id: AGENT_ID, __notifyBackgroundTaskFinished: notify } }),
    };
    const onResults: Record<string, any> = {};
    const runTask: Record<string, () => Promise<unknown>> = {};
    for (const [toolCallId, taskId] of [
      ['call-a', 't-a'],
      ['call-b', 't-b'],
    ] as const) {
      vi.mocked(createBackgroundTask).mockImplementationOnce((_mgr: any, opts: any) => {
        onResults[taskId] = opts.context.onResult;
        runTask[taskId] = () => opts.context.executor.execute(opts.args, {});
        return {
          dispatch: vi.fn().mockResolvedValue({ task: { id: taskId }, fallbackToSync: false }),
          checkIfRunning: vi.fn().mockResolvedValue(false),
          restart: vi.fn(),
          task: { id: taskId },
          cancel: vi.fn(),
          waitForCompletion: vi.fn(),
        } as any;
      });
      setupRegistry({
        messageList: undefined,
        memory,
        saveQueueManager,
        backgroundTaskManager: bgManager,
        ...(hooks.toolExecute
          ? { tools: { [TOOL_NAME]: { execute: vi.fn(hooks.toolExecute), backgroundConfig: { enabled: true } } } }
          : {}),
      });
      await executeStep(
        mockPubsub(),
        makeInitData(initOverrides),
        { ...baseInput(), toolCallId, ...(hooks.scopeGrant ? { scopeGrant: hooks.scopeGrant } : {}) },
        undefined,
        hooks.actor,
        mastra,
      );
    }

    // The manager records a task's terminal status before it calls `onResult`.
    const complete = (taskId: string) => {
      tasks[taskId] = {
        id: taskId,
        runId: RUN_ID,
        toolCallId: taskId === 't-a' ? 'call-a' : 'call-b',
        toolName: TOOL_NAME,
        status: 'completed',
        result: { from: taskId },
      };
    };
    const finish = (taskId: string) => {
      complete(taskId);
      const task = tasks[taskId];
      return onResults[taskId]({
        ...task,
        taskId,
        agentId: AGENT_ID,
        startedAt: new Date(),
        completedAt: new Date(),
      });
    };
    const storedResults = () =>
      store
        .get('asst-1')
        .content.parts.filter((p: any) => p.type === 'tool-invocation')
        .map((p: any) => p.toolInvocation.result);
    return { store, complete, finish, flushStarted, storedResults, memory, saveQueueManager, runTask, notify };
  }

  it("does not save to the stored thread when the call's own transcript transform is not available here", async () => {
    const { finish, storedResults, memory, saveQueueManager } = await setup(
      {},
      { options: { requireToolApproval: false, transform: { targets: ['transcript'], callTranscript: true } } },
    );

    await finish('t-a');

    expect(memory.recall).not.toHaveBeenCalled();
    expect(saveQueueManager.flushMessages).not.toHaveBeenCalled();
    expect(storedResults()).toEqual(['Background task started', 'Background task started']);
  });

  it('does not say the result was saved when the stored thread cannot be written', async () => {
    const { finish, storedResults, saveQueueManager, notify } = await setup();
    saveQueueManager.flushMessages.mockImplementationOnce(
      async (_list: any, _t: string, _c: unknown, options?: any) => {
        // The real queue only rejects on a storage error when the caller asks it to.
        if (options?.throwOnError) throw new Error('storage unavailable');
      },
    );

    await finish('t-a');

    expect(saveQueueManager.flushMessages).toHaveBeenCalledTimes(1);
    expect(storedResults()).toEqual(['Background task started', 'Background task started']);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ taskId: 't-a', resultSaved: false }));
  });

  it('does not read or save the stored thread when memory access is denied', async () => {
    const { finish, storedResults, memory, saveQueueManager, notify } = await setup();
    vi.mocked(authorizeDurableMemory).mockRejectedValueOnce(new Error('denied'));

    await finish('t-a');

    expect(memory.recall).not.toHaveBeenCalled();
    expect(saveQueueManager.flushMessages).not.toHaveBeenCalled();
    expect(storedResults()).toEqual(['Background task started', 'Background task started']);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ taskId: 't-a', resultSaved: false }));
  });

  it("checks memory access as this segment's caller, not the actor the run started with", async () => {
    const caller = { type: 'user', id: 'user-2' };
    const { finish } = await setup(
      { actor: caller },
      { options: { requireToolApproval: false, actor: { type: 'system', id: 'scheduler' } } },
    );

    await finish('t-a');

    const actors = vi.mocked(authorizeDurableMemory).mock.calls.map(([, args]) => (args as any).actor);
    expect(actors.length).toBeGreaterThan(0);
    expect(actors.every(actor => actor === caller)).toBe(true);
  });

  it('checks memory access with the scopes the tool narrowed its request context to', async () => {
    const { finish, runTask } = await setup(
      {
        scopeGrant: { version: 1, scopes: ['notes:read', 'notes:write'] },
        // The tool drops one of the run's scopes from its request context while it runs.
        toolExecute: async (_args, options) => {
          const toolContext = new RequestContext();
          options[CAPTURE_DURABLE_TOOL_REQUEST_CONTEXT](toolContext);
          setRunAgentScopes(toolContext, ['notes:read']);
          return { from: 't-a' };
        },
      },
      { requestContextEntries: {} },
    );

    await runTask['t-a']!();
    await finish('t-a');

    const scopes = vi
      .mocked(authorizeDurableMemory)
      .mock.calls.map(([, args]) => getRunAgentScopes((args as any).requestContext));
    expect(scopes.length).toBeGreaterThan(0);
    expect(scopes.every(s => s.length === 1 && s[0] === 'notes:read')).toBe(true);
  });

  it('saves results one at a time so a slow save does not put back a newer result', async () => {
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>(resolve => (releaseFirst = resolve));
    const { finish, flushStarted, storedResults } = await setup({
      // Hold the first save until the second task has finished and saved.
      flushDelay: applied => (applied.length === 1 && applied[0] === 't-a' ? firstHeld : Promise.resolve()),
    });

    const first = finish('t-a');
    await vi.waitFor(() => expect(flushStarted).toEqual(['t-a']));
    const second = finish('t-b');
    await new Promise(resolve => setTimeout(resolve, 20));
    releaseFirst();
    await Promise.all([first, second]);

    expect(storedResults()).toEqual([{ from: 't-a' }, { from: 't-b' }]);
  });

  it("keeps a result another process saved while this worker's copy was being read", async () => {
    let state: Awaited<ReturnType<typeof setup>>;
    state = await setup({
      // Another worker finishes t-b and saves it after this worker has read the thread.
      duringRecall: () => {
        state.complete('t-b');
        const message = state.store.get('asst-1');
        state.store.set('asst-1', {
          ...message,
          content: { ...message.content, parts: [placeholder('call-a', 't-a'), completedPart('call-b', 't-b')] },
        });
      },
    });

    await state.finish('t-a');

    expect(state.storedResults()).toEqual([{ from: 't-a' }, { from: 't-b' }]);
  });

  it("keeps the run's reply text saved to the message after this worker read it", async () => {
    let state: Awaited<ReturnType<typeof setup>>;
    let replied = false;
    state = await setup({
      // The run that made the call saves its reply into the same message after this worker read it.
      duringRecall: () => {
        if (replied) return;
        replied = true;
        const message = state.store.get('asst-1');
        state.store.set('asst-1', {
          ...message,
          content: { ...message.content, parts: [...message.content.parts, { type: 'text', text: 'dispatched' }] },
        });
      },
    });

    await state.finish('t-a');

    const parts = state.store.get('asst-1').content.parts;
    expect(parts.filter((p: any) => p.type === 'text').map((p: any) => p.text)).toEqual(['dispatched']);
    expect(state.storedResults()).toEqual([{ from: 't-a' }, 'Background task started']);
  });

  it('saves the result once the stored message stops changing, then tells the thread', async () => {
    let state: Awaited<ReturnType<typeof setup>>;
    let changes = 0;
    state = await setup({
      duringRecall: () => {
        // Each try reads twice (recall, then the check before saving), so seven changes outlast three tries.
        if (changes >= 7) return;
        const message = state.store.get('asst-1');
        state.store.set('asst-1', {
          ...message,
          content: {
            ...message.content,
            parts: [...message.content.parts, { type: 'text', text: `reply ${++changes}` }],
          },
        });
      },
    });

    await state.finish('t-a');

    expect(state.storedResults()).toEqual([{ from: 't-a' }, 'Background task started']);
    expect(state.store.get('asst-1').content.parts.filter((p: any) => p.type === 'text')).toHaveLength(7);
    expect(state.notify).toHaveBeenCalledTimes(1);
    expect(state.notify).toHaveBeenCalledWith(expect.objectContaining({ taskId: 't-a', resultSaved: true }));
  });

  it('tells the thread the task finished, not that its result was saved, when the stored message keeps changing', async () => {
    let state: Awaited<ReturnType<typeof setup>>;
    let saves = 0;
    state = await setup({
      duringRecall: () => {
        const message = state.store.get('asst-1');
        state.store.set('asst-1', {
          ...message,
          content: {
            ...message.content,
            parts: [...message.content.parts, { type: 'text', text: `reply ${++saves}` }],
          },
        });
      },
    });

    await state.finish('t-a');

    const parts = state.store.get('asst-1').content.parts;
    expect(parts.filter((p: any) => p.type === 'text')).toHaveLength(saves);
    expect(state.storedResults()).toEqual(['Background task started', 'Background task started']);
    expect(state.notify).toHaveBeenCalledTimes(1);
    expect(state.notify).toHaveBeenCalledWith(expect.objectContaining({ taskId: 't-a', resultSaved: false }));
  });

  it('does not restore a message deleted after this worker read it', async () => {
    let state: Awaited<ReturnType<typeof setup>>;
    let deleted = false;
    state = await setup({
      duringRecall: () => {
        if (deleted) return;
        deleted = true;
        state.store.delete('asst-1');
      },
    });

    await state.finish('t-a');

    expect(state.store.has('asst-1')).toBe(false);
  });
});
