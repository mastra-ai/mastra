import { basename } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { AssistantRenderRegistry, getAssistantSegmentKey } from '../../assistant-render-registry.js';
import { AssistantMessageComponent } from '../../components/assistant-message.js';
import { ToolExecutionComponentEnhanced } from '../../components/tool-execution-enhanced.js';
import { createPendingThread } from '../../pending-thread.js';
import { handleNewCommand } from '../new.js';
import type { SlashCommandContext } from '../types.js';

function createMockState() {
  const assistantRenderRegistry = new AssistantRenderRegistry();
  const assistantSegment = assistantRenderRegistry.start(
    'assistant-1',
    getAssistantSegmentKey('assistant-1'),
    () => new AssistantMessageComponent(),
  ).segment;
  vi.spyOn(assistantSegment.component, 'disposeRenderState');

  return {
    assistantRenderRegistry,
    assistantSegment,
    pendingNewThread: false,
    currentThreadTitle: 'Current thread',
    options: { appName: 'Mastra Code' },
    chatContainer: { clear: vi.fn() },
    pendingTools: new Map(),
    pendingTaskToolIds: { clear: vi.fn() },
    pendingSubagents: new Map([['subagent', {}]]),
    pendingSignalMessageComponentsById: new Map([['signal', {}]]),
    followUpComponents: [{}],
    allToolComponents: [{}],
    allSlashCommandComponents: [{}],
    allSystemReminderComponents: [{}],
    messageComponentsById: new Map([['a', {}]]),
    allShellComponents: [{}],
    globalBackgroundNotice: { setActivities: vi.fn() },
    taskProgress: { updateTasks: vi.fn() },
    taskToolInsertIndex: 5,
    gradientAnimator: { stop: vi.fn() },
    githubPrGradientAnimator: { stop: vi.fn() },
    githubPrPollingActive: true,
    agentRunStartedAt: 1_700_000_000_000,
    agentRunLastStreamPartAt: 1_700_000_000_500,
    session: {
      state: { set: vi.fn(async () => {}) },
      thread: { detachFromCurrent: vi.fn(), create: vi.fn(async () => ({})) },
      displayState: { get: vi.fn(() => ({ modifiedFiles: new Map([['f', true]]) })) },
    },
    controller: {
      abort: vi.fn(),
      session: {
        thread: { detachFromCurrent: vi.fn() },
        displayState: { get: vi.fn(() => ({ modifiedFiles: new Map([['f', true]]) })) },
      },
      setState: vi.fn(async () => {}),
    },
    ui: { requestRender: vi.fn(), terminal: { setTitle: vi.fn() } },
  } as any;
}

function createCtx(state: ReturnType<typeof createMockState>): SlashCommandContext {
  return {
    state,
    updateStatusLine: vi.fn(),
    showInfo: vi.fn(),
    showError: vi.fn(),
  } as unknown as SlashCommandContext;
}

describe('handleNewCommand', () => {
  it('detaches from current thread before setting pendingNewThread', async () => {
    const state = createMockState();
    const ctx = createCtx(state);
    const callOrder: string[] = [];

    state.session.thread.detachFromCurrent.mockImplementation(() => {
      callOrder.push('detach');
    });
    const origPendingNewThread = Object.getOwnPropertyDescriptor(state, 'pendingNewThread');
    Object.defineProperty(state, 'pendingNewThread', {
      set(v: boolean) {
        if (v) callOrder.push('pendingNewThread');
        Object.defineProperty(state, 'pendingNewThread', { value: v, writable: true, configurable: true });
      },
      get() {
        return origPendingNewThread?.value ?? false;
      },
      configurable: true,
    });

    await handleNewCommand(ctx);

    expect(state.session.thread.detachFromCurrent).toHaveBeenCalledOnce();
    expect(callOrder).toEqual(['detach', 'pendingNewThread']);
  });

  it('creates the pending thread with isolatedMemory for /new --isolated', async () => {
    const state = createMockState();
    state.local = { session: state.session };
    const ctx = createCtx(state);

    await handleNewCommand(ctx, ['--isolated']);
    expect(state.pendingNewThread).toBe(true);
    expect(state.pendingThreadRequest?.isolatedMemory).toBe(true);

    await createPendingThread(state);
    expect(state.session.thread.create).toHaveBeenLastCalledWith({ isolatedMemory: true });
    expect(state.pendingThreadRequest).toBeUndefined();

    await handleNewCommand(ctx);
    await createPendingThread(state);
    expect(state.session.thread.create).toHaveBeenLastCalledWith({});
  });

  it('keeps a /new --isolated issued while an earlier creation is still running', async () => {
    const state = createMockState();
    state.local = { session: state.session };
    const ctx = createCtx(state);
    let finishFirst!: () => void;
    state.session.thread.create.mockReturnValueOnce(new Promise<void>(resolve => (finishFirst = resolve)));

    await handleNewCommand(ctx);
    const first = createPendingThread(state);
    await handleNewCommand(ctx, ['--isolated']);
    finishFirst();
    await first;

    expect(state.pendingThreadRequest?.isolatedMemory).toBe(true);
    await createPendingThread(state);
    expect(state.session.thread.create).toHaveBeenLastCalledWith({ isolatedMemory: true });
  });

  it('puts the isolated flag back when creating the isolated thread fails', async () => {
    const state = createMockState();
    state.local = { session: state.session };
    const ctx = createCtx(state);
    state.session.thread.create.mockRejectedValueOnce(new Error('storage down'));

    await handleNewCommand(ctx, ['--isolated']);
    await expect(createPendingThread(state)).rejects.toThrow('storage down');

    expect(state.pendingThreadRequest?.isolatedMemory).toBe(true);
  });

  it('does not put the isolated flag back over a newer plain /new when the isolated creation fails', async () => {
    const state = createMockState();
    state.local = { session: state.session };
    const ctx = createCtx(state);
    let failIsolated!: (error: Error) => void;
    state.session.thread.create.mockReturnValueOnce(new Promise<void>((_, reject) => (failIsolated = reject)));

    await handleNewCommand(ctx, ['--isolated']);
    const isolated = createPendingThread(state);
    await handleNewCommand(ctx);
    failIsolated(new Error('storage down'));
    await expect(isolated).rejects.toThrow('storage down');

    expect(state.pendingThreadRequest?.isolatedMemory).toBe(false);
    await createPendingThread(state);
    expect(state.session.thread.create).toHaveBeenLastCalledWith({});
  });

  it('does not carry --isolated into a later plain /new', async () => {
    const state = createMockState();
    state.local = { session: state.session };
    const ctx = createCtx(state);

    await handleNewCommand(ctx, ['--isolated']);
    await handleNewCommand(ctx);

    expect(state.pendingThreadRequest?.isolatedMemory).toBe(false);
  });

  it('rejects /new --isolated in a Factory session and unknown arguments', async () => {
    const state = createMockState();
    const ctx = createCtx(state);

    await handleNewCommand(ctx, ['--isolated']);
    expect(ctx.showError).toHaveBeenCalledWith('/new --isolated is only available in a local session.');

    state.local = { session: state.session };
    await handleNewCommand(ctx, ['--isloated']);
    expect(ctx.showError).toHaveBeenCalledWith('Usage: /new [--isolated]');

    expect(state.session.thread.detachFromCurrent).not.toHaveBeenCalled();
    expect(state.pendingNewThread).toBe(false);
  });

  it('clears UI state and ephemeral thread state', async () => {
    const state = createMockState();
    const ctx = createCtx(state);

    await handleNewCommand(ctx);

    expect(state.chatContainer.clear).toHaveBeenCalled();
    expect(state.pendingTools.size).toBe(0);
    expect(state.pendingTaskToolIds.clear).toHaveBeenCalled();
    expect(state.pendingSubagents.size).toBe(0);
    expect(state.pendingSignalMessageComponentsById.size).toBe(0);
    expect(state.followUpComponents).toEqual([]);
    expect(state.allToolComponents).toEqual([]);
    expect(state.allSlashCommandComponents).toEqual([]);
    expect(state.allSystemReminderComponents).toEqual([]);
    expect(state.messageComponentsById.size).toBe(0);
    expect(state.assistantRenderRegistry.size).toBe(0);
    expect(state.assistantSegment.component.disposeRenderState).toHaveBeenCalledOnce();
    expect(state.allShellComponents).toEqual([]);
    expect(state.globalBackgroundNotice.setActivities).toHaveBeenCalledWith([]);
    expect(state.session.state.set).toHaveBeenCalledWith({
      tasks: [],
      activePlan: null,
      sandboxAllowedPaths: [],
    });
    expect(state.taskProgress.updateTasks).toHaveBeenCalledWith([]);
    expect(state.taskToolInsertIndex).toBe(-1);
    expect(state.currentThreadTitle).toBeUndefined();
    expect(state.ui.terminal.setTitle).toHaveBeenCalledWith(`Mastra Code - ${basename(process.cwd())}`);
    expect(ctx.updateStatusLine).toHaveBeenCalled();
    expect(state.ui.requestRender).toHaveBeenCalled();
  });

  it('stops status bar animations from the thread being left', async () => {
    const state = createMockState();
    const ctx = createCtx(state);

    await handleNewCommand(ctx);

    // A thread owned by another instance never delivers a local agent_end on
    // detach, so /new has to stop the run animation itself.
    expect(state.gradientAnimator.stop).toHaveBeenCalled();
    expect(state.githubPrGradientAnimator.stop).toHaveBeenCalled();
    expect(state.githubPrPollingActive).toBe(false);
    expect(state.agentRunStartedAt).toBeUndefined();
    expect(state.agentRunLastStreamPartAt).toBeUndefined();
  });

  it('stops the running time ticker of a shell call left running in the old thread', async () => {
    vi.useFakeTimers();
    try {
      const state = createMockState();
      const ctx = createCtx(state);
      const requestRender = vi.fn();
      // A compact shell row redraws its elapsed time every 100ms while the command runs.
      const shell = new ToolExecutionComponentEnhanced(
        'execute_command',
        { command: 'sleep 15', description: 'Waiting' },
        { collapsedByDefault: true, previewLineLimit: 0 },
        { requestRender } as any,
      );
      shell.render(80);
      state.pendingTools.set('call-1', shell);
      vi.advanceTimersByTime(500);
      expect(requestRender).toHaveBeenCalled();

      await handleNewCommand(ctx);
      requestRender.mockClear();
      vi.advanceTimersByTime(5_000);

      // The row is gone from the new conversation, so nothing should keep redrawing the TUI.
      expect(requestRender).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
