import { Container } from '@earendil-works/pi-tui';
import { SessionStartupCancelledError } from '@mastra/core/agent-controller';
import type { GoalEvaluationPayload } from '@mastra/core/stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  addUserMessage: vi.fn(),
  showInfo: vi.fn(),
  showError: vi.fn(),
}));

vi.mock('../render-messages.js', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    addUserMessage: mocks.addUserMessage,
  };
});

vi.mock('../display.js', () => ({
  showInfo: mocks.showInfo,
  showError: mocks.showError,
  showFormattedError: vi.fn(),
  notify: vi.fn(),
}));

import { JudgeDisplayComponent } from '../components/judge-display.js';
import { GOAL_JUDGE_INPUT_LOCK_MESSAGE } from '../goal-input-lock.js';
import { handleAgentAborted, handleAgentEnd, handleGoalEvaluation } from '../handlers/agent-lifecycle.js';
import type { EventHandlerContext } from '../handlers/types.js';
import { MastraTUI, consumePendingImages, syncInitialThreadState } from '../mastra-tui.js';
import { requestPendingThread } from '../pending-thread.js';
import type { TUIState } from '../state.js';

function createQueueState(overrides: Partial<TUIState> = {}): TUIState {
  // Mirror production wiring: state.session is the same object as
  // controller.session. Tests pass per-session behavior under `session`
  // (run-control, thread lifecycle, stream); only host-level behavior goes on
  // `controller`. We link them here so a single `session` override drives both.
  const { session: sessionOverride, controller: agentControllerOverride, ...rest } = overrides as any;
  const session = {
    getCurrentRunId: vi.fn(() => null),
    stream: { isActive: vi.fn(() => false) },
    sendSignal: vi.fn(() => ({ id: 'signal-1', accepted: Promise.resolve({ accepted: true, runId: 'run-1' }) })),
    sendMessage: vi.fn().mockResolvedValue(undefined),
    displayState: { get: vi.fn(() => ({ isRunning: false, queuedFollowUps: 0 })) },
    thread: { create: vi.fn().mockResolvedValue({ id: 'thread-new' }) },
    mode: { switch: vi.fn().mockResolvedValue(undefined) },
    ...(sessionOverride ?? {}),
  };
  const controller = { session, ...(agentControllerOverride ?? {}) };
  return {
    session,
    controller,
    local: { controller, session },
    goalManager: {},
    gradientAnimator: undefined,
    projectInfo: { rootPath: '.', gitBranch: 'main' } as TUIState['projectInfo'],
    streamingComponent: undefined,
    streamingMessage: undefined,
    followUpComponents: [],
    messageComponentsById: new Map(),
    pendingSignalMessageComponentsById: new Map(),
    pendingSlashCommands: [],
    pendingSlashCommandMessageIds: [],
    pendingTools: new Map(),
    chatContainer: {
      children: [],
      addChild: vi.fn(function (this: any, child: unknown) {
        this.children.push(child);
      }),
      removeChild: vi.fn(function (this: any, child: unknown) {
        this.children = this.children.filter((candidate: unknown) => candidate !== child);
      }),
      invalidate: vi.fn(),
    },
    allToolComponents: [],
    allSlashCommandComponents: [],
    allSystemReminderComponents: [],
    allShellComponents: [],
    ui: { requestRender: vi.fn() } as unknown as TUIState['ui'],
    ...rest,
  } as unknown as TUIState;
}

function createQueueContext(state: TUIState, overrides: Partial<EventHandlerContext> = {}): EventHandlerContext {
  return {
    state,
    showInfo: vi.fn(),
    showError: vi.fn(),
    showFormattedError: vi.fn(),
    updateStatusLine: vi.fn(),
    notify: vi.fn(),
    handleSlashCommand: vi.fn().mockResolvedValue(true),
    addUserMessage: vi.fn(),
    addChildBeforeFollowUps: vi.fn(),
    fireMessage: vi.fn(),
    setGoal: vi.fn(),
    sendGoalReminder: vi.fn(),
    queueFollowUpMessage: vi.fn(),
    renderExistingMessages: vi.fn(),
    renderClearedTasksInline: vi.fn(),
    renderCompletedTasksInline: vi.fn(),
    renderTaskDeltaInline: vi.fn(),
    refreshModelAuthStatus: vi.fn(),
    ...overrides,
  };
}

function createGoalPayload(overrides: Partial<GoalEvaluationPayload> = {}): GoalEvaluationPayload {
  return {
    objective: 'finish the goal',
    iteration: 1,
    maxRuns: 20,
    passed: false,
    status: 'active',
    results: [],
    reason: 'Keep going.',
    duration: 0,
    timedOut: false,
    maxRunsReached: false,
    suppressFeedback: false,
    ...overrides,
  };
}

describe('MastraTUI queueing', () => {
  beforeEach(() => {
    mocks.addUserMessage.mockReset();
    mocks.showInfo.mockReset();
    mocks.showError.mockReset();
  });

  it.each(['fireMessage', 'signalMessage', 'sendOptimisticSignal'] as const)(
    'renders %s startup cancellation as an interruption and removes pending messages',
    async method => {
      const error = new SessionStartupCancelledError();
      const state = createQueueState({
        userInitiatedAbort: false,
        session: {
          stream: { isActive: () => true },
          sendMessage: vi.fn().mockRejectedValue(error),
          sendSignal: vi.fn(() => ({ id: 'cancelled-signal', accepted: Promise.reject(error) })),
        } as any,
        chatContainer: new Container(),
      });
      const tui = Object.create(MastraTUI.prototype);
      tui.state = state;
      if (method === 'sendOptimisticSignal') {
        state.messageComponentsById.set('optimistic', {} as never);
        tui[method]('cancelled prompt', undefined, 'optimistic', false);
      } else {
        tui[method]('cancelled prompt');
      }
      await Promise.resolve();
      expect(mocks.showInfo).toHaveBeenCalledWith(state, 'Interrupted');
      expect(mocks.showError).not.toHaveBeenCalled();
      expect(state.pendingSignalMessageComponentsById.size).toBe(0);
      expect(state.messageComponentsById.size).toBe(0);
      expect(state.userInitiatedAbort).toBe(false);
    },
  );

  it('keeps unrelated transport AbortErrors visible', async () => {
    const error = new DOMException('Transport aborted during startup', 'AbortError');
    const state = createQueueState({ session: { sendMessage: vi.fn().mockRejectedValue(error) } as any });
    const tui = Object.create(MastraTUI.prototype);
    tui.state = state;
    tui.fireMessage('prompt');
    await Promise.resolve();
    expect(mocks.showError).toHaveBeenCalledWith(state, error.message);
    expect(mocks.showInfo).not.toHaveBeenCalled();
  });

  it('sends editor submissions as signals instead of resolving input while the controller is running', async () => {
    const editor = {
      onSubmit: undefined as ((text: string) => void) | undefined,
      addToHistory: vi.fn(),
      setText: vi.fn(),
    };
    const state = {
      editor,
      session: { run: { isRunning: vi.fn(() => true) } },
      pendingSlashCommands: [],
      pendingImages: [],
      ui: { requestRender: vi.fn() },
      chatContainer: {},
      followUpComponents: [],
    };

    const tui = Object.create(MastraTUI.prototype) as {
      state: typeof state;
      getUserInput: () => Promise<string>;
      queueFollowUpMessage: (text: string) => void;
      signalMessage: (text: string) => void;
    };
    tui.state = state;
    tui.queueFollowUpMessage = vi.fn();
    tui.signalMessage = vi.fn();

    // Object.create bypasses field initializers; getUserInput reads the queue.

    (tui as any).queuedUserInput = [];

    const pendingInput = tui.getUserInput();
    editor.onSubmit?.('queued follow-up');

    expect(editor.addToHistory).toHaveBeenCalledWith('queued follow-up');
    expect(editor.setText).toHaveBeenCalledWith('');
    expect(tui.signalMessage).toHaveBeenCalledWith('queued follow-up');
    expect(tui.queueFollowUpMessage).not.toHaveBeenCalled();

    const resolution = await Promise.race([
      pendingInput.then(value => ({ resolved: true as const, value })),
      Promise.resolve({ resolved: false as const, value: undefined }),
    ]);
    expect(resolution).toEqual({ resolved: false, value: undefined });
  });

  it('runs slash commands immediately instead of queuing while the controller is running', async () => {
    const editor = {
      onSubmit: undefined as ((text: string) => void) | undefined,
      addToHistory: vi.fn(),
      setText: vi.fn(),
    };
    const state = {
      editor,
      session: { run: { isRunning: vi.fn(() => true) } },
      pendingSlashCommands: [],
      pendingImages: [],
      ui: { requestRender: vi.fn() },
      chatContainer: {},
      followUpComponents: [],
    };

    const tui = Object.create(MastraTUI.prototype) as {
      state: typeof state;
      getUserInput: () => Promise<string>;
      queueFollowUpMessage: (text: string) => void;
      signalMessage: (text: string) => void;
      handleSlashCommand: (input: string) => Promise<boolean>;
    };
    tui.state = state;
    tui.queueFollowUpMessage = vi.fn();
    tui.signalMessage = vi.fn();
    tui.handleSlashCommand = vi.fn().mockResolvedValue(true);

    // Object.create bypasses field initializers; getUserInput reads the queue.

    (tui as any).queuedUserInput = [];

    tui.getUserInput();
    editor.onSubmit?.('/help');

    expect(editor.addToHistory).toHaveBeenCalledWith('/help');
    expect(editor.setText).toHaveBeenCalledWith('');
    expect(tui.handleSlashCommand).toHaveBeenCalledWith('/help');
    expect(tui.queueFollowUpMessage).not.toHaveBeenCalled();
    expect(tui.signalMessage).not.toHaveBeenCalled();
  });

  it('blocks editor submissions while the goal judge is evaluating', async () => {
    const editor = {
      onSubmit: undefined as ((text: string) => void) | undefined,
      addToHistory: vi.fn(),
      setText: vi.fn(),
    };
    const state = {
      editor,
      activeGoalJudge: { modelId: '__GATEWAY_OPENAI_MODEL__' },
      session: { run: { isRunning: vi.fn(() => false) } },
      pendingSlashCommands: [],
      pendingImages: [],
      ui: { requestRender: vi.fn() },
      chatContainer: {},
      followUpComponents: [],
    };

    const tui = Object.create(MastraTUI.prototype) as {
      state: typeof state;
      getUserInput: () => Promise<string>;
      queueFollowUpMessage: (text: string) => void;
    };
    tui.state = state;
    tui.queueFollowUpMessage = vi.fn();

    // Object.create bypasses field initializers; getUserInput reads the queue.

    (tui as any).queuedUserInput = [];

    const pendingInput = tui.getUserInput();
    editor.onSubmit?.('wait for judge');

    expect(editor.addToHistory).not.toHaveBeenCalled();
    expect(editor.setText).toHaveBeenCalledWith('wait for judge');
    expect(tui.queueFollowUpMessage).not.toHaveBeenCalled();
    expect(mocks.showInfo).toHaveBeenCalledWith(state, GOAL_JUDGE_INPUT_LOCK_MESSAGE);
    expect(state.ui.requestRender).toHaveBeenCalled();

    const resolution = await Promise.race([
      pendingInput.then(value => ({ resolved: true as const, value })),
      Promise.resolve({ resolved: false as const, value: undefined }),
    ]);
    expect(resolution).toEqual({ resolved: false, value: undefined });
  });

  it('keeps signal messages pending after sendSignal accepts until the stream echoes them', async () => {
    const sendSignal = vi
      .fn()
      .mockReturnValue({ id: 'signal-1', accepted: Promise.resolve({ accepted: true, runId: 'run-1' }) });
    const state = createQueueState({
      session: {
        getCurrentRunId: () => null,
        stream: { isActive: () => true },
        displayState: { get: () => ({ isRunning: true }) },
        sendSignal,
      } as any,
      chatContainer: new Container(),
    });
    const tui = Object.create(MastraTUI.prototype) as {
      state: TUIState;
      signalMessage: (text: string) => void;
    };
    tui.state = state;

    tui.signalMessage('stay pending');
    await Promise.resolve();

    expect(sendSignal).toHaveBeenCalledWith({
      content: 'stay pending',
    });
    expect(state.pendingSignalMessageComponentsById.has('signal-1')).toBe(true);
    expect(state.chatContainer.children).toHaveLength(1);
    expect(mocks.addUserMessage).not.toHaveBeenCalled();
  });

  it('creates a pending new thread before sending an optimistic signal', async () => {
    const createThread = vi.fn().mockResolvedValue({ id: 'thread-new' });
    const sendSignal = vi
      .fn()
      .mockReturnValue({ id: 'signal-after-new', accepted: Promise.resolve({ accepted: true, runId: 'run-1' }) });
    const state = createQueueState({
      pendingNewThread: true,
      session: {
        stream: { isActive: () => false },
        displayState: { get: () => ({ isRunning: false }) },
        thread: { create: createThread },
        sendSignal,
      } as any,
      chatContainer: new Container(),
    });
    const tui = Object.create(MastraTUI.prototype) as {
      state: TUIState;
      sendOptimisticSignal: (text: string, images: undefined, optimisticMessageId: string) => void;
    };
    tui.state = state;
    state.messageComponentsById.set('user-optimistic', {} as never);

    tui.sendOptimisticSignal('starts new thread', undefined, 'user-optimistic');

    expect(createThread).toHaveBeenCalledTimes(1);
    expect(sendSignal).not.toHaveBeenCalled();

    await Promise.resolve();
    await Promise.resolve();

    expect(sendSignal).toHaveBeenCalledWith({
      content: 'starts new thread',
    });
    expect(state.pendingNewThread).toBe(false);
  });

  it('remaps pre-hook optimistic messages to signal ids for echo dedupe', async () => {
    const sendSignal = vi
      .fn()
      .mockReturnValue({ id: 'signal-after-hook', accepted: Promise.resolve({ accepted: true, runId: 'run-1' }) });
    const state = createQueueState({
      session: {
        getCurrentRunId: () => null,
        stream: { isActive: () => false },
        displayState: { get: () => ({ isRunning: false }) },
        sendSignal,
      } as any,
      chatContainer: new Container(),
    });
    const tui = Object.create(MastraTUI.prototype) as {
      state: TUIState;
      renderOptimisticUserMessage: (text: string) => string;
      sendOptimisticSignal: (text: string, images: undefined, optimisticMessageId: string) => void;
    };
    tui.state = state;

    const optimisticId = 'user-optimistic';
    const component = {};
    state.messageComponentsById.set(optimisticId, component as never);

    tui.sendOptimisticSignal('shows immediately', undefined, optimisticId);
    await Promise.resolve();

    expect(state.messageComponentsById.has(optimisticId)).toBe(false);
    expect(state.messageComponentsById.has('signal-after-hook')).toBe(true);
  });

  it('creates a pending new thread before sending an idle signal message', async () => {
    const createThread = vi.fn().mockResolvedValue({ id: 'thread-new' });
    const sendSignal = vi
      .fn()
      .mockReturnValue({ id: 'signal-after-new', accepted: Promise.resolve({ accepted: true, runId: 'run-1' }) });
    const state = createQueueState({
      pendingNewThread: true,
      session: {
        stream: { isActive: () => false },
        displayState: { get: () => ({ isRunning: false }) },
        thread: { create: createThread },
        sendSignal,
      } as any,
      chatContainer: new Container(),
    });
    const tui = Object.create(MastraTUI.prototype) as {
      state: TUIState;
      signalMessage: (text: string) => void;
    };
    tui.state = state;

    tui.signalMessage('new thread follow-up');

    expect(createThread).toHaveBeenCalledTimes(1);
    expect(sendSignal).not.toHaveBeenCalled();

    await Promise.resolve();
    await Promise.resolve();

    expect(sendSignal).toHaveBeenCalledWith({
      content: 'new thread follow-up',
    });
    expect(mocks.addUserMessage).toHaveBeenCalledWith(state, {
      id: 'signal-after-new',
      role: 'user',
      content: { format: 2, parts: [{ type: 'text', text: 'new thread follow-up' }] },
      createdAt: expect.any(Date),
    });
    expect(state.pendingNewThread).toBe(false);
  });

  it('renders idle signal messages directly instead of pending them', async () => {
    const sendSignal = vi
      .fn()
      .mockReturnValue({ id: 'signal-idle-1', accepted: Promise.resolve({ accepted: true, runId: 'run-1' }) });
    const state = createQueueState({
      session: {
        getCurrentRunId: () => null,
        stream: { isActive: () => false },
        displayState: { get: () => ({ isRunning: false }) },
        sendSignal,
      } as any,
      chatContainer: new Container(),
    });
    const tui = Object.create(MastraTUI.prototype) as {
      state: TUIState;
      signalMessage: (text: string) => void;
    };
    tui.state = state;

    tui.signalMessage('render directly');
    await Promise.resolve();

    expect(sendSignal).toHaveBeenCalledWith({
      content: 'render directly',
    });
    expect(state.pendingSignalMessageComponentsById.has('signal-idle-1')).toBe(false);
    expect(state.chatContainer.children).toHaveLength(0);
    expect(mocks.addUserMessage).toHaveBeenCalledWith(state, {
      id: 'signal-idle-1',
      role: 'user',
      content: { format: 2, parts: [{ type: 'text', text: 'render directly' }] },
      createdAt: expect.any(Date),
    });
  });

  it('renders idle image signals with the echoed signal id so they dedupe', async () => {
    const sendSignal = vi
      .fn()
      .mockReturnValue({ id: 'signal-image-1', accepted: Promise.resolve({ accepted: true, runId: 'run-1' }) });
    const state = createQueueState({
      session: {
        getCurrentRunId: () => null,
        stream: { isActive: () => false },
        displayState: { get: () => ({ isRunning: false }) },
        sendSignal,
      } as any,
      chatContainer: new Container(),
    });
    const tui = Object.create(MastraTUI.prototype) as {
      state: TUIState;
      signalMessage: (text: string, images?: Array<{ data: string; mimeType: string }>) => void;
    };
    tui.state = state;

    tui.signalMessage("what's in this image?", [{ data: 'data:image/png;base64,abc', mimeType: 'image/png' }]);
    await Promise.resolve();

    expect(sendSignal).toHaveBeenCalledWith({
      content: [
        { type: 'text', text: "what's in this image?" },
        { type: 'file', data: 'data:image/png;base64,abc', mediaType: 'image/png' },
      ],
    });
    expect(mocks.addUserMessage).toHaveBeenCalledWith(state, {
      id: 'signal-image-1',
      role: 'user',
      content: {
        format: 2,
        parts: [
          { type: 'text', text: "what's in this image?" },
          { type: 'file', data: 'data:image/png;base64,abc', mimeType: 'image/png' },
        ],
      },
      createdAt: expect.any(Date),
    });
  });

  it('routes follow-up messages to the core queue and keeps slash commands local', async () => {
    const queueMessage = vi.fn().mockResolvedValue(undefined);
    const tui = Object.create(MastraTUI.prototype) as {
      state: any;
      queueFollowUpMessage: (text: string) => void;
      createPendingNewThread: () => Promise<void> | undefined;
    };
    tui.createPendingNewThread = () => undefined;
    (tui as any).getEventContext = () => ({ state: tui.state });
    tui.state = {
      session: { queueMessage, stream: { isActive: () => true } },
      pendingQueueSubmissions: 0,
      pendingSlashCommands: [],
      pendingSlashCommandMessageIds: [],
      pendingImages: [{ data: 'img-1', mimeType: 'image/png' }],
      pendingSignalMessageComponentsById: new Map(),
      ui: { requestRender: vi.fn() },
      chatContainer: {
        children: [],
        addChild: vi.fn(function (this: any, child: unknown) {
          this.children.push(child);
        }),
        removeChild: vi.fn(),
        invalidate: vi.fn(),
      },
      followUpComponents: [],
    };

    tui.queueFollowUpMessage('review this [image]');
    tui.queueFollowUpMessage('/help');
    tui.queueFollowUpMessage('second message');
    await Promise.resolve();

    expect(queueMessage.mock.calls).toEqual([
      [{ content: 'review this', files: [{ data: 'img-1', mediaType: 'image/png' }] }],
      [{ content: 'second message', files: undefined }],
    ]);
    expect(tui.state.pendingSlashCommands).toEqual(['/help']);
    expect(tui.state.pendingSlashCommandMessageIds).toHaveLength(1);
  });

  it('shares one pending thread creation across queued follow-ups and tracks in-flight submissions', async () => {
    let resolveCreate!: () => void;
    const create = vi.fn(() => new Promise<void>(resolve => (resolveCreate = resolve)));
    const queueMessage = vi.fn().mockResolvedValue(undefined);
    const tui = Object.create(MastraTUI.prototype) as { state: any; queueFollowUpMessage: (text: string) => void };
    tui.state = {
      session: { queueMessage, thread: { create }, stream: { isActive: () => true } },
      pendingNewThread: true,
      pendingQueueSubmissions: 0,
      pendingSlashCommands: [],
      pendingSlashCommandMessageIds: [],
      pendingImages: [],
      ui: { requestRender: vi.fn() },
    };

    (tui as any).getEventContext = () => ({ state: tui.state });
    tui.queueFollowUpMessage('first');
    tui.queueFollowUpMessage('second');

    expect(create).toHaveBeenCalledTimes(1);
    expect(queueMessage).not.toHaveBeenCalled();
    expect(tui.state.pendingQueueSubmissions).toBe(2);

    resolveCreate();
    await vi.waitFor(() => expect(tui.state.pendingQueueSubmissions).toBe(0));
    expect(queueMessage.mock.calls.map(([arg]) => arg.content)).toEqual(['first', 'second']);
    expect(tui.state.pendingNewThreadCreation).toBeUndefined();
  });

  it.each([
    ['finishes', (finish: { resolve: () => void; reject: (error: Error) => void }) => finish.resolve()],
    ['fails', (finish: { resolve: () => void; reject: (error: Error) => void }) => finish.reject(new Error('boom'))],
  ])(
    'gives a /new --isolated issued during an earlier creation its own isolated thread when the earlier one %s',
    async (_label, settleEarlier) => {
      let earlier!: { resolve: () => void; reject: (error: Error) => void };
      const create = vi
        .fn()
        .mockReturnValueOnce(new Promise<void>((resolve, reject) => (earlier = { resolve, reject })))
        .mockResolvedValueOnce(undefined);
      const queueMessage = vi.fn().mockResolvedValue(undefined);
      const tui = Object.create(MastraTUI.prototype) as { state: any; queueFollowUpMessage: (text: string) => void };
      tui.state = {
        session: { queueMessage, thread: { create }, stream: { isActive: () => true } },
        pendingNewThread: true,
        pendingQueueSubmissions: 0,
        pendingSlashCommands: [],
        pendingSlashCommandMessageIds: [],
        pendingImages: [],
        ui: { requestRender: vi.fn() },
      };
      (tui as any).getEventContext = () => ({ state: tui.state });

      tui.queueFollowUpMessage('for the ordinary thread');
      requestPendingThread(tui.state, true);
      tui.queueFollowUpMessage('for the isolated thread');
      expect(create).toHaveBeenCalledTimes(1);

      settleEarlier(earlier);
      await vi.waitFor(() => expect(tui.state.pendingQueueSubmissions).toBe(0));

      expect(create.mock.calls).toEqual([[{}], [{ isolatedMemory: true }]]);
      const isolatedSend = queueMessage.mock.calls.findIndex(([arg]) => arg.content === 'for the isolated thread');
      expect(queueMessage.mock.invocationCallOrder[isolatedSend]).toBeGreaterThan(create.mock.invocationCallOrder[1]!);
      expect(tui.state.pendingNewThread).toBe(false);
      expect(tui.state.pendingNewThreadCreation).toBeUndefined();
    },
  );

  it('keeps a submitted prompt on its isolated thread when a plain /new follows before creation starts', async () => {
    let finishEarlier!: () => void;
    const create = vi
      .fn()
      .mockReturnValueOnce(new Promise<void>(resolve => (finishEarlier = resolve)))
      .mockResolvedValue(undefined);
    const queueMessage = vi.fn().mockResolvedValue(undefined);
    const tui = Object.create(MastraTUI.prototype) as { state: any; queueFollowUpMessage: (text: string) => void };
    tui.state = {
      session: { queueMessage, thread: { create }, stream: { isActive: () => true } },
      pendingNewThread: true,
      pendingQueueSubmissions: 0,
      pendingSlashCommands: [],
      pendingSlashCommandMessageIds: [],
      pendingImages: [],
      ui: { requestRender: vi.fn() },
    };
    (tui as any).getEventContext = () => ({ state: tui.state });

    tui.queueFollowUpMessage('for the ordinary thread');
    requestPendingThread(tui.state, true);
    tui.queueFollowUpMessage('for the isolated thread');
    requestPendingThread(tui.state, false);
    finishEarlier();
    await vi.waitFor(() => expect(tui.state.pendingQueueSubmissions).toBe(0));

    expect(create.mock.calls).toEqual([[{}], [{ isolatedMemory: true }]]);
    expect(tui.state.pendingNewThread).toBe(true);
    expect(tui.state.pendingThreadRequest?.isolatedMemory).toBe(false);
  });

  it('sends a prompt submitted after /new --isolated to an isolated thread when a plain /new runs during its prompt hook', async () => {
    let finishEarlier!: () => void;
    const create = vi.fn().mockResolvedValue({ id: 'thread-isolated' });
    const sendSignal = vi
      .fn()
      .mockReturnValue({ id: 'signal-1', accepted: Promise.resolve({ accepted: true, runId: 'run-1' }) });
    const state = createQueueState({
      pendingNewThreadCreation: new Promise<void>(resolve => (finishEarlier = resolve)),
      session: {
        stream: { isActive: () => false },
        displayState: { get: () => ({ isRunning: false }) },
        model: { hasSelection: () => true },
        thread: { create },
        sendSignal,
      } as any,
      chatContainer: new Container(),
    });
    requestPendingThread(state, true);
    const tui = Object.create(MastraTUI.prototype) as any;
    tui.state = state;
    tui.renderOptimisticUserMessage = () => 'user-optimistic';
    tui.runUserPromptHook = async () => {
      requestPendingThread(state, false);
      return true;
    };

    await tui.submitUserInput('isolated prompt');
    finishEarlier();
    await vi.waitFor(() => expect(sendSignal).toHaveBeenCalled());

    expect(create.mock.calls).toEqual([[{ isolatedMemory: true }]]);
    expect(create.mock.invocationCallOrder[0]).toBeLessThan(sendSignal.mock.invocationCallOrder[0]!);
    expect(state.pendingNewThread).toBe(true);
    expect(state.pendingThreadRequest?.isolatedMemory).toBe(false);
  });

  it('still creates the isolated thread for a submitted prompt when the user switches threads during its prompt hook', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'thread-isolated' });
    const sendSignal = vi
      .fn()
      .mockReturnValue({ id: 'signal-1', accepted: Promise.resolve({ accepted: true, runId: 'run-1' }) });
    const state = createQueueState({
      session: {
        stream: { isActive: () => false },
        displayState: { get: () => ({ isRunning: false }) },
        model: { hasSelection: () => true },
        thread: { create },
        sendSignal,
      } as any,
      chatContainer: new Container(),
    });
    requestPendingThread(state, true);
    const tui = Object.create(MastraTUI.prototype) as any;
    tui.state = state;
    tui.renderOptimisticUserMessage = () => 'user-optimistic';
    tui.runUserPromptHook = async () => {
      state.pendingNewThread = false;
      state.pendingThreadRequest = undefined;
      return true;
    };

    await tui.submitUserInput('isolated prompt');
    await vi.waitFor(() => expect(sendSignal).toHaveBeenCalled());

    expect(create.mock.calls).toEqual([[{ isolatedMemory: true }]]);
    expect(create.mock.invocationCallOrder[0]).toBeLessThan(sendSignal.mock.invocationCallOrder[0]!);
    expect(state.pendingNewThread).toBe(false);
  });

  it('runs held slash commands when the last queued submission fails while idle', async () => {
    const handleSlashCommand = vi.fn().mockResolvedValue(undefined);
    const queueMessage = vi.fn().mockRejectedValue(new Error('queue failed'));
    const tui = Object.create(MastraTUI.prototype) as {
      state: any;
      queueFollowUpMessage: (text: string) => void;
      getEventContext: () => any;
    };
    tui.state = {
      session: {
        queueMessage,
        stream: { isActive: () => false },
        displayState: { get: () => ({ queuedFollowUps: 0 }) },
      },
      pendingNewThread: false,
      pendingQueueSubmissions: 0,
      pendingSlashCommands: ['/help'],
      pendingSlashCommandMessageIds: [],
      pendingSignalMessageComponentsById: new Map(),
      pendingImages: [],
      ui: { requestRender: vi.fn() },
      chatContainer: { children: [], addChild: vi.fn(), removeChild: vi.fn(), invalidate: vi.fn() },
    };
    tui.getEventContext = () => ({
      state: tui.state,
      updateStatusLine: vi.fn(),
      handleSlashCommand,
      showError: vi.fn(),
    });

    tui.queueFollowUpMessage('will fail');

    await vi.waitFor(() => expect(handleSlashCommand).toHaveBeenCalledWith('/help'));
    expect(tui.state.pendingSlashCommands).toEqual([]);
  });

  it('keeps queued slash commands while follow-up submissions are still reaching the core queue', () => {
    const state = createQueueState();
    state.pendingSlashCommands = ['/help'];
    state.pendingSlashCommandMessageIds = ['queued-slash-1'];
    state.pendingQueueSubmissions = 1;
    const ctx = createQueueContext(state);

    handleAgentEnd(ctx);

    expect(ctx.handleSlashCommand).not.toHaveBeenCalled();
    expect(state.pendingSlashCommands).toEqual(['/help']);
  });

  it('does not notify agent_done from the queued handler (#20860 — moved to receipt-time tap)', () => {
    const state = createQueueState();
    const ctx = createQueueContext(state);

    handleAgentEnd(ctx);

    // The agent_done ping fires at event receipt in notifyForInputRequest;
    // a second notify here would double-ping every completion.
    expect(ctx.notify).not.toHaveBeenCalledWith('agent_done');
  });

  it('removes the grey pending slash command when the queued command drains', () => {
    const state = createQueueState();
    const tui = Object.create(MastraTUI.prototype) as {
      state: TUIState;
      queueFollowUpMessage: (text: string) => void;
    };
    tui.state = state;

    tui.queueFollowUpMessage('/help');
    expect(state.pendingSignalMessageComponentsById.size).toBe(1);
    expect(state.chatContainer.children).toHaveLength(1);

    const ctx = createQueueContext(state);
    handleAgentEnd(ctx);

    expect(ctx.handleSlashCommand).toHaveBeenCalledWith('/help');
    expect(state.pendingSignalMessageComponentsById.size).toBe(0);
    expect(state.chatContainer.children).toHaveLength(0);
  });

  it('adds goal activity to the active judge display while pending', () => {
    const state = createQueueState({
      goalManager: {
        applyEvaluation: vi.fn(),
        getGoal: vi.fn(() => ({
          id: 'goal-activity',
          status: 'active',
          judgeModelId: '__GATEWAY_OPENAI_MODEL__',
          turnsUsed: 1,
          maxTurns: 20,
        })),
      } as any,
    });
    const ctx = createQueueContext(state);

    handleGoalEvaluation(ctx, createGoalPayload({ pending: true }));
    handleGoalEvaluation(
      ctx,
      createGoalPayload({
        pending: true,
        activity: [{ type: 'tool-call', name: 'read', message: 'read' }],
      } as any),
    );

    expect((state.activeGoalJudge?.component as any).activity).toEqual(['read']);
    expect(state.goalManager.applyEvaluation).not.toHaveBeenCalled();
    expect(state.ui.requestRender).toHaveBeenCalled();
  });

  it('clears completed judge state and places the next iteration after continuation output', () => {
    const applyEvaluation = vi.fn();
    const state = createQueueState({
      goalManager: {
        applyEvaluation,
        getGoal: vi.fn(() => ({
          id: 'continuing-goal',
          status: 'active',
          judgeModelId: 'openai/gpt-5.4-mini',
          turnsUsed: 1,
          maxTurns: 20,
        })),
      } as any,
    });
    const ctx = createQueueContext(state);

    handleGoalEvaluation(ctx, createGoalPayload({ iteration: 1 }));
    expect(state.activeGoalJudge).toBeUndefined();

    const continuationOutput = { kind: 'assistant-output' };
    state.chatContainer.addChild(continuationOutput as any);
    handleGoalEvaluation(ctx, createGoalPayload({ iteration: 2 }));

    const judgeComponents = state.chatContainer.children.filter(child => child instanceof JudgeDisplayComponent);
    expect(judgeComponents).toHaveLength(2);
    expect(judgeComponents[1]).not.toBe(judgeComponents[0]);
    expect(state.chatContainer.children.indexOf(judgeComponents[1]!)).toBeGreaterThan(
      state.chatContainer.children.indexOf(continuationOutput as any),
    );
    expect(state.activeGoalJudge).toBeUndefined();
    expect(applyEvaluation).toHaveBeenNthCalledWith(1, { runsUsed: 1, status: 'active' });
    expect(applyEvaluation).toHaveBeenNthCalledWith(2, { runsUsed: 2, status: 'active' });
  });

  it('ignores late goal chunks after the user has aborted and paused the goal', () => {
    const applyEvaluation = vi.fn();
    const state = createQueueState({
      userInitiatedAbort: true,
      goalManager: {
        applyEvaluation,
        getGoal: vi.fn(() => ({
          id: 'paused-goal',
          status: 'paused',
          judgeModelId: '__GATEWAY_OPENAI_MODEL__',
          turnsUsed: 5,
          maxTurns: 500,
        })),
      } as any,
    });
    const ctx = createQueueContext(state);

    handleGoalEvaluation(ctx, createGoalPayload({ iteration: 5, status: 'active' }));

    expect(applyEvaluation).not.toHaveBeenCalled();
    expect(state.activeGoalJudge).toBeUndefined();
    expect(state.ui.requestRender).not.toHaveBeenCalled();
  });

  it('does not switch modes when a goal started from plan approval is judged done', () => {
    const switchMode = vi.fn().mockResolvedValue({ accepted: true });
    const applyEvaluation = vi.fn();
    const state = createQueueState({
      session: { mode: { switch: switchMode } } as any,
      goalManager: {
        applyEvaluation,
        getGoal: vi.fn(() => ({
          id: 'plan-goal-456',
          status: 'done',
          judgeModelId: '__GATEWAY_OPENAI_MODEL__',
          turnsUsed: 3,
          maxTurns: 20,
        })),
      } as any,
    });
    const ctx = createQueueContext(state);

    handleGoalEvaluation(ctx, createGoalPayload({ iteration: 3, status: 'done', passed: true }));

    expect(applyEvaluation).toHaveBeenCalledWith({ runsUsed: 3, status: 'done' });
    expect(switchMode).not.toHaveBeenCalled();
    expect(state.activeGoalJudge).toBeUndefined();
  });

  it('does not pause an active goal when a user-initiated abort ends the agent turn', () => {
    const goalManager = {
      isActive: vi.fn(() => true),
      pause: vi.fn(),
      saveToThread: vi.fn(),
    };
    const state = createQueueState({
      userInitiatedAbort: true,
      goalManager: goalManager as any,
    });
    const ctx = createQueueContext(state);

    handleAgentAborted(ctx);

    expect(goalManager.pause).not.toHaveBeenCalled();
    expect(goalManager.saveToThread).not.toHaveBeenCalled();
    expect(state.userInitiatedAbort).toBe(false);
    expect(mocks.showInfo).not.toHaveBeenCalledWith(state, 'Goal paused (interrupted). Use /goal resume to continue.');
  });

  it('waits for controller-level follow-ups to finish before draining the local queue', () => {
    const state = createQueueState({
      session: { displayState: { get: vi.fn(() => ({ isRunning: false, queuedFollowUps: 1 })) } } as any,
      pendingSlashCommands: ['/help'],
    });
    const ctx = createQueueContext(state);

    handleAgentEnd(ctx);

    expect(ctx.handleSlashCommand).not.toHaveBeenCalled();
    expect(state.pendingSlashCommands).toEqual(['/help']);
  });
});

describe('syncInitialThreadState', () => {
  it('falls back to legacy goal metadata only when the durable objective load returns nothing', async () => {
    const persistedGoal = {
      id: 'goal-1',
      objective: 'finish pr triage',
      status: 'active' as const,
      turnsUsed: 1,
      maxTurns: 50,
      judgeModelId: '__GATEWAY_OPENAI_MODEL__',
    };
    const state = {
      session: {
        thread: {
          getId: vi.fn(() => 'thread-1'),
          list: vi.fn().mockResolvedValue([
            { id: 'thread-1', title: 'PR triage', metadata: { goal: persistedGoal } },
            { id: 'thread-2', title: 'Other thread', metadata: {} },
          ]),
        },
        sendMessage: vi.fn(),
      },
      goalManager: {
        // Durable ThreadState load produced no objective, so the legacy
        // metadata fallback should run.
        loadFromThread: vi.fn().mockResolvedValue(undefined),
        getGoal: vi.fn(() => null),
        loadFromThreadMetadata: vi.fn(),
      },
      options: { appName: 'Mastra Code' },
      ui: { terminal: { setTitle: vi.fn() } },
      currentThreadTitle: undefined,
    } as unknown as TUIState;
    state.local = { controller: state.controller, session: state.session };

    await syncInitialThreadState(state);

    expect(state.currentThreadTitle).toBe('PR triage');
    expect(state.ui.terminal.setTitle).toHaveBeenCalledWith('Mastra Code - PR triage');
    expect(state.goalManager.loadFromThread).toHaveBeenCalledWith(state.local);
    expect(state.goalManager.loadFromThreadMetadata).toHaveBeenCalledWith({ goal: persistedGoal });
    expect(state.session.sendMessage).not.toHaveBeenCalled();
  });

  it('restores the fallback status from thread metadata', async () => {
    const fallbackStatus = { usingPack: 'OpenAI', failedPack: 'Anthropic' };
    const state = {
      session: {
        thread: {
          getId: vi.fn(() => 'thread-1'),
          list: vi
            .fn()
            .mockResolvedValue([
              { id: 'thread-1', title: 'Fallback thread', metadata: { mastracodeFallbackStatus: fallbackStatus } },
            ]),
        },
      },
      goalManager: {
        loadFromThread: vi.fn().mockResolvedValue(undefined),
        getGoal: vi.fn(() => null),
        loadFromThreadMetadata: vi.fn(),
      },
      options: { appName: 'Mastra Code' },
      ui: { terminal: { setTitle: vi.fn() } },
    } as unknown as TUIState;

    await syncInitialThreadState(state);

    expect(state.fallbackStatus).toEqual(fallbackStatus);
  });

  it('restores a durable pending pack hop into session state', async () => {
    const pending = {
      fromEntryId: 'anthropic',
      toEntryId: 'openai',
      toModelId: 'openai/gpt-5.6-sol',
      reason: 'pool-exhausted',
      at: '2026-09-14T20:00:00.000Z',
    };
    const exhaustedRouting = {
      anthropic: { 'anthropic/claude-fable-5': ['anthropic:account-a'] },
    };
    const stateSet = vi.fn(async () => {});
    const state = {
      session: {
        state: { set: stateSet },
        thread: {
          getId: vi.fn(() => 'thread-1'),
          list: vi.fn().mockResolvedValue([
            {
              id: 'thread-1',
              title: 'Pending fallback',
              metadata: {
                mastracodePendingModelFallback: pending,
                mastracodeAccountRoutingExhausted: exhaustedRouting,
              },
            },
          ]),
        },
      },
      goalManager: {
        loadFromThread: vi.fn().mockResolvedValue(undefined),
        getGoal: vi.fn(() => null),
        loadFromThreadMetadata: vi.fn(),
      },
      options: { appName: 'Mastra Code' },
      ui: { terminal: { setTitle: vi.fn() } },
    } as unknown as TUIState;

    await syncInitialThreadState(state);

    // A14: the persisted exhausted-route map is no longer restored — a stale
    // mark must not come back as routing state. The durable pending hop is.
    expect(stateSet).toHaveBeenCalledWith({
      mastracodePendingModelFallback: pending,
    });
  });

  it('clears stale pending fallback state when the target thread has no durable marker', async () => {
    const stateSet = vi.fn(async () => {});
    const state = {
      session: {
        state: {
          get: () => ({ mastracodePendingModelFallback: { fromEntryId: 'anthropic', toEntryId: 'openai' } }),
          set: stateSet,
        },
        thread: {
          getId: vi.fn(() => 'thread-2'),
          list: vi.fn().mockResolvedValue([{ id: 'thread-2', title: 'Other thread', metadata: {} }]),
        },
      },
      goalManager: {
        loadFromThread: vi.fn().mockResolvedValue(undefined),
        getGoal: vi.fn(() => null),
        loadFromThreadMetadata: vi.fn(),
      },
      options: { appName: 'Mastra Code' },
      ui: { terminal: { setTitle: vi.fn() } },
    } as unknown as TUIState;

    await syncInitialThreadState(state);

    expect(stateSet).toHaveBeenCalledWith({ mastracodePendingModelFallback: null });
  });

  it('does not apply hydration when the active thread changes during the thread lookup', async () => {
    let currentThreadId = 'thread-1';
    let resolveThreads!: (threads: Array<{ id: string; title: string; metadata: Record<string, unknown> }>) => void;
    const threads = new Promise<Array<{ id: string; title: string; metadata: Record<string, unknown> }>>(resolve => {
      resolveThreads = resolve;
    });
    const stateSet = vi.fn(async () => {});
    const state = {
      session: {
        state: { get: () => ({}), set: stateSet },
        thread: {
          getId: vi.fn(() => currentThreadId),
          list: vi.fn(() => threads),
        },
      },
      goalManager: {
        loadFromThread: vi.fn(),
        getGoal: vi.fn(() => null),
        loadFromThreadMetadata: vi.fn(),
      },
      options: { appName: 'Mastra Code' },
      ui: { terminal: { setTitle: vi.fn() } },
      currentThreadTitle: 'Current thread',
      fallbackStatus: { usingPack: 'OpenAI', failedPack: 'Anthropic' },
    } as unknown as TUIState;

    const hydration = syncInitialThreadState(state);
    currentThreadId = 'thread-2';
    resolveThreads([
      {
        id: 'thread-1',
        title: 'Stale thread',
        metadata: { mastracodeFallbackStatus: { usingPack: 'Anthropic', failedPack: 'Kimi' } },
      },
    ]);
    await hydration;

    expect(state.currentThreadTitle).toBe('Current thread');
    expect(state.fallbackStatus).toEqual({ usingPack: 'OpenAI', failedPack: 'Anthropic' });
    expect(stateSet).not.toHaveBeenCalled();
    expect(state.goalManager.loadFromThread).not.toHaveBeenCalled();
  });

  it('does not re-hydrate from legacy metadata when the durable objective load succeeds', async () => {
    const persistedGoal = {
      id: 'goal-1',
      objective: 'stale legacy goal',
      status: 'active' as const,
      turnsUsed: 1,
      maxTurns: 50,
      judgeModelId: '__GATEWAY_OPENAI_MODEL__',
    };
    const durableGoal = {
      id: 'goal-2',
      objective: 'fresh durable goal',
      status: 'active' as const,
      turnsUsed: 0,
      maxTurns: 50,
    };
    const state = {
      session: {
        thread: {
          getId: vi.fn(() => 'thread-1'),
          list: vi.fn().mockResolvedValue([{ id: 'thread-1', title: 'PR triage', metadata: { goal: persistedGoal } }]),
        },
      },
      goalManager: {
        // Durable ThreadState load produced an objective, so the stale legacy
        // metadata blob must NOT clobber it.
        loadFromThread: vi.fn().mockResolvedValue(undefined),
        getGoal: vi.fn(() => durableGoal),
        loadFromThreadMetadata: vi.fn(),
      },
      options: { appName: 'Mastra Code' },
      ui: { terminal: { setTitle: vi.fn() } },
      currentThreadTitle: undefined,
    } as unknown as TUIState;
    state.local = { controller: state.controller, session: state.session };

    await syncInitialThreadState(state);

    expect(state.goalManager.loadFromThread).toHaveBeenCalledWith(state.local);
    expect(state.goalManager.loadFromThreadMetadata).not.toHaveBeenCalled();
  });
});

describe('background completion queue', () => {
  it.each([undefined, false])('does not refresh background activity when enabled is %s', backgroundToolsEnabled => {
    const setActivities = vi.fn();
    const getActivities = vi.fn();
    const tui = Object.create(MastraTUI.prototype) as any;
    tui.state = {
      options: { backgroundToolsEnabled },
      globalBackgroundNotice: { setActivities },
    };
    tui.getCurrentThreadBackgroundActivities = getActivities;

    tui.refreshBackgroundActivity();

    expect(getActivities).not.toHaveBeenCalled();
    expect(setActivities).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    mocks.showError.mockReset();
  });

  it('continues processing completions after a render failure', async () => {
    const refreshBackgroundActivity = vi.fn().mockImplementationOnce(() => {
      throw new Error('render failed');
    });
    const tui = Object.create(MastraTUI.prototype) as any;
    tui.state = { backgroundActivities: new Map() };
    tui.backgroundNoticeQueue = Promise.resolve();
    tui.refreshBackgroundActivity = refreshBackgroundActivity;

    tui.handleBackgroundCompletion({
      taskId: 'task-1',
      originToolCallId: 'call-1',
      resourceId: 'resource-1',
      threadId: 'thread-1',
      toolName: 'view',
      status: 'completed',
    });
    tui.handleBackgroundCompletion({
      taskId: 'task-2',
      originToolCallId: 'call-2',
      resourceId: 'resource-1',
      threadId: 'thread-1',
      toolName: 'search_content',
      status: 'completed',
    });
    await tui.backgroundNoticeQueue;

    expect(refreshBackgroundActivity).toHaveBeenCalledTimes(2);
    expect(tui.state.backgroundActivities.get('task-2')?.status).toBe('completed');
    expect(mocks.showError).toHaveBeenCalledWith(tui.state, 'render failed');
  });
});

describe('background activity cancellation', () => {
  it('reports cancellation failures and closes the activity overlay', async () => {
    const cancel = vi.fn().mockRejectedValue(new Error('cancel failed'));
    const hideOverlay = vi.fn();
    const tui = Object.create(MastraTUI.prototype) as any;
    tui.state = {
      local: { controller: { getMastra: () => ({ backgroundTaskManager: { cancel } }) } },
      ui: { hideOverlay },
    };

    await tui.abortBackgroundActivity({ taskId: 'task-1' });

    expect(cancel).toHaveBeenCalledWith('task-1');
    expect(mocks.showError).toHaveBeenCalledWith(tui.state, 'cancel failed');
    expect(hideOverlay).toHaveBeenCalledOnce();
  });

  it('closes the activity overlay when no background task manager exists', async () => {
    mocks.showError.mockClear();
    const hideOverlay = vi.fn();
    const tui = Object.create(MastraTUI.prototype) as any;
    tui.state = {
      local: { controller: { getMastra: () => undefined } },
      ui: { hideOverlay },
    };

    await tui.abortBackgroundActivity({ taskId: 'task-1' });

    expect(mocks.showError).not.toHaveBeenCalled();
    expect(hideOverlay).toHaveBeenCalledOnce();
  });
});

describe('consumePendingImages', () => {
  it('supports image-only submissions', () => {
    expect(consumePendingImages('[image] ', [{ data: 'img', mimeType: 'image/png' }])).toEqual({
      content: '',
      images: [{ data: 'img', mimeType: 'image/png' }],
    });
  });
});
