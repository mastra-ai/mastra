import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getLocalPlansDir, getPlanFilename, getSuggestedPlanRelativePath } from '@mastra/code-sdk/utils/plans';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  approvePlanFile: vi.fn(async () => undefined),
  switchModeWithPack: vi.fn(async () => undefined),
}));
vi.mock('@mastra/code-sdk/utils/plans', async importOriginal => ({
  ...(await importOriginal<typeof import('@mastra/code-sdk/utils/plans')>()),
  approvePlanFile: mocks.approvePlanFile,
}));
vi.mock('../../model-packs/apply.js', () => ({ switchModeWithPack: mocks.switchModeWithPack }));

import { createMockState } from '../../__tests__/agent-controller-mock.js';
import { PlanApprovalInlineComponent } from '../../components/plan-approval-inline.js';
import type { TUIState } from '../../state.js';
import { handleAskQuestion, handlePlanApproval, handleSandboxAccessRequest } from '../prompts.js';
import type { EventHandlerContext } from '../types.js';

const tmpProjects: string[] = [];
const PLAN_TITLE = 'Test Plan';
const PLAN_PATH = getSuggestedPlanRelativePath(PLAN_TITLE);

function createTmpProjectWithPlan(title: string, plan: string, filename = getPlanFilename(title)): string {
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-plan-test-'));
  tmpProjects.push(projectPath);
  const planPath = path.join(getLocalPlansDir(projectPath), filename);
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  fs.writeFileSync(planPath, `# ${title}\n\n${plan}\n`, 'utf-8');
  return projectPath;
}

beforeEach(() => {
  mocks.approvePlanFile.mockClear();
  mocks.switchModeWithPack.mockClear();
});

afterEach(() => {
  while (tmpProjects.length) {
    const dir = tmpProjects.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createCtx() {
  const answerQuestion = vi.fn().mockResolvedValue('Verified');
  const state = createMockState({
    session: {
      respondToToolSuspension: vi.fn(),
      displayState: { get: vi.fn(() => ({ isRunning: false })) },
    },
    extra: {
      goalManager: {
        getGoal: vi.fn(() => ({ status: 'active', judgeModelId: 'openai/gpt-5.5' })),
        answerQuestion,
      },
      options: { inlineQuestions: true },
      pendingInlineQuestions: [],
      inlinePromptChoices: new Map(),
      gradientAnimator: {
        start: vi.fn(),
        stop: vi.fn(),
      },
      ui: {
        requestRender: vi.fn(),
        showOverlay: vi.fn(() => ({ hide: vi.fn() })),
      },
      editor: { handleInput: vi.fn() },
      chatContainer: {
        addChild: vi.fn(),
        invalidate: vi.fn(),
      },
      hideThinkingBlock: false,
    },
  }) as unknown as TUIState;

  const ctx = {
    state,
    updateStatusLine: vi.fn(),
    notify: vi.fn(),
    addChildBeforeFollowUps: vi.fn(),
  } as unknown as EventHandlerContext;

  return { ctx, state, answerQuestion };
}

describe('handleSandboxAccessRequest', () => {
  it('includes the requested path and reason in PermissionResult tool_input', async () => {
    const { ctx, state } = createCtx();
    const runPermissionResult = vi.fn().mockResolvedValue(undefined);
    (state as any).hookManager = { runPermissionResult };

    const promise = handleSandboxAccessRequest(ctx, 'sandbox-1', '/tmp/project', 'Read workspace files');
    state.activeInlineQuestion!.handleInput('\r');
    await promise;

    expect(runPermissionResult).toHaveBeenCalledWith('sandbox_access', 'sandbox-1', 'request_access', 'approved', {
      path: '/tmp/project',
      reason: 'Read workspace files',
    });
    // #20398: the notification now fires at event receipt in the subscription
    // listener, not inside the queued handler.
    expect(ctx.notify).not.toHaveBeenCalled();
    expect(state.chatContainer.invalidate).not.toHaveBeenCalled();
  });

  it.each([
    { answer: "you can't have that", decision: 'declined', icon: '✗' },
    { answer: 'no', decision: 'declined', icon: '✗' },
    { answer: 'Y', decision: 'approved', icon: '✓' },
    { answer: 'approve', decision: 'approved', icon: '✓' },
  ])('shows and reports the custom response "$answer" as $decision', async ({ answer, decision, icon }) => {
    const { ctx, state } = createCtx();
    const runPermissionResult = vi.fn().mockResolvedValue(undefined);
    (state as any).hookManager = { runPermissionResult };

    const promise = handleSandboxAccessRequest(ctx, 'sandbox-1', '/tmp/project', 'Read workspace files');
    const component = state.activeInlineQuestion!;
    // Move past Yes and No to "Custom response...", then type the answer.
    component.handleInput('\x1b[B');
    component.handleInput('\x1b[B');
    component.handleInput('\r');
    component.submitTypedAnswer(answer);
    await promise;

    expect(runPermissionResult.mock.calls[0]![3]).toBe(decision);
    expect(component.render(80).join('\n')).toContain(icon);
    expect(state.session.respondToToolSuspension).toHaveBeenCalledWith({ toolCallId: 'sandbox-1', resumeData: answer });
  });
});

describe('handleAskQuestion goal mode', () => {
  it('shows ask_user prompts to the user instead of answering with the goal judge', async () => {
    const { ctx, state, answerQuestion } = createCtx();
    const options = [{ label: 'Verified', description: 'This is a whale fact.' }];

    const promise = handleAskQuestion(ctx, 'q1', 'Is this a whale fact?', options);

    expect(answerQuestion).not.toHaveBeenCalled();
    expect(state.activeInlineQuestion).toBeDefined();
    expect(state.session.respondToToolSuspension).not.toHaveBeenCalled();
    expect(ctx.addChildBeforeFollowUps).not.toHaveBeenCalled();
    expect(state.activeGoalJudge).toBeUndefined();

    state.activeInlineQuestion!.handleInput('\r');
    await promise;

    // #20398: the notification now fires at event receipt in the subscription
    // listener, not inside the queued handler.
    expect(ctx.notify).not.toHaveBeenCalled();
  });

  it('resolves a multi_select prompt with an array of every toggled option label', async () => {
    const { ctx, state } = createCtx();
    const options = [{ label: 'React' }, { label: 'Vue' }, { label: 'Svelte' }];

    const promise = handleAskQuestion(ctx, 'q1', 'Which apply?', options, 'multi_select');

    const component = state.activeInlineQuestion!;
    // Toggle React (space), move down twice to Svelte, toggle it, then confirm (enter).
    component.handleInput(' ');
    component.handleInput('\x1b[B');
    component.handleInput('\x1b[B');
    component.handleInput(' ');
    component.handleInput('\r');

    await promise;

    expect(state.session.respondToToolSuspension).toHaveBeenCalledWith({
      toolCallId: 'q1',
      resumeData: ['React', 'Svelte'],
    });
  });
});

describe('handleAskQuestion PermissionResult hook', () => {
  it('reports an answered question', async () => {
    const { ctx, state } = createCtx();
    const runPermissionResult = vi.fn().mockResolvedValue(undefined);
    (state as any).hookManager = { runPermissionResult };
    const options = [{ label: 'Yes' }, { label: 'No' }];

    const promise = handleAskQuestion(ctx, 'q1', 'Continue?', options);
    expect(runPermissionResult).not.toHaveBeenCalled();
    state.activeInlineQuestion!.handleInput('\r');
    await promise;

    expect(runPermissionResult).toHaveBeenCalledTimes(1);
    expect(runPermissionResult).toHaveBeenCalledWith('ask_question', 'q1', 'ask_user', 'answered', {
      question: 'Continue?',
      options,
      selectionMode: undefined,
    });
  });

  it('reports a skipped question as dismissed', async () => {
    const { ctx, state } = createCtx();
    const runPermissionResult = vi.fn().mockResolvedValue(undefined);
    (state as any).hookManager = { runPermissionResult };

    const promise = handleAskQuestion(ctx, 'q1', 'Continue?', [{ label: 'Yes' }, { label: 'No' }]);
    state.activeInlineQuestion!.handleInput('\x1b');
    await promise;

    expect(state.session.respondToToolSuspension).toHaveBeenCalledWith({ toolCallId: 'q1', resumeData: '(skipped)' });
    expect(runPermissionResult).toHaveBeenCalledTimes(1);
    expect(runPermissionResult).toHaveBeenCalledWith(
      'ask_question',
      'q1',
      'ask_user',
      'dismissed',
      expect.objectContaining({ question: 'Continue?' }),
    );
  });
});

const PLAN_GOAL = { id: 'goal-123', status: 'active', judgeModelId: 'openai/gpt-5.5', objective: 'plan' };

function createPlanApprovalCtx(projectPath?: string) {
  const sendSignal = vi.fn().mockReturnValue({
    id: 'sig-1',
    type: 'system-reminder',
    accepted: Promise.resolve({ accepted: true, runId: 'run-1' }),
  });
  const listeners = new Set<(event: any) => void>();
  const emitSessionEvent = (event: any) => {
    for (const listener of [...listeners]) listener(event);
  };
  const state = {
    ...createMockState({
      session: {
        state: { get: vi.fn(() => ({ projectPath })), set: vi.fn().mockResolvedValue(undefined) },
        identity: { getResourceId: vi.fn(() => 'resource-1') },
        respondToToolSuspension: vi.fn().mockResolvedValue(undefined),
        abort: vi.fn(),
        sendSignal,
        subscribe: vi.fn((listener: (event: any) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        }),
      },
    }),
    goalManager: {
      getGoal: vi.fn(() => ({ id: 'goal-123', status: 'active', judgeModelId: 'openai/gpt-5.5' })),
    },
    chatContainer: {
      children: [] as unknown[],
      addChild: vi.fn(function (this: any, child: unknown) {
        this.children.push(child);
      }),
      clear: vi.fn(function (this: any) {
        this.children.length = 0;
      }),
      invalidate: vi.fn(),
    },
    ui: {
      requestRender: vi.fn(),
      setFocus: vi.fn(),
      hasOverlay: vi.fn(() => false),
      showOverlay: vi.fn(() => ({ hide: vi.fn() })),
    },
    editor: { handleInput: vi.fn() },
    inlinePromptChoices: new Map(),
    pendingSubmitPlanComponents: new Map(),
  } as any;
  const ctx = {
    state,
    notify: vi.fn(),
    showError: vi.fn(),
    addUserMessage: vi.fn(),
    fireMessage: vi.fn(),
    setGoal: vi.fn().mockResolvedValue(PLAN_GOAL),
    sendGoalReminder: vi.fn().mockResolvedValue(undefined),
  } as unknown as EventHandlerContext;
  return { state, ctx, sendSignal, listeners, emitSessionEvent };
}

async function renderPlanApproval(ctx: EventHandlerContext, state: any, planPath = PLAN_PATH) {
  const promise = handlePlanApproval(ctx, 'plan-1', planPath);
  for (let i = 0; i < 10 && state.chatContainer.children.length === 0; i++) {
    await new Promise(r => setTimeout(r, 5));
  }
  return { promise, component: state.chatContainer.children[0] as PlanApprovalInlineComponent };
}

describe('handlePlanApproval goal mode', () => {
  function deferredResume(state: any) {
    let releaseResume!: () => void;
    const resume = new Promise<void>(resolve => {
      releaseResume = resolve;
    });
    state.session.respondToToolSuspension = vi.fn().mockReturnValue(resume);
    return releaseResume;
  }

  it('replaces the goal with the title+plan objective before resuming the approved run', async () => {
    const projectPath = createTmpProjectWithPlan('Ship it', '1. Build\n2. Test');
    const { state, ctx } = createPlanApprovalCtx(projectPath);

    const { promise, component } = await renderPlanApproval(ctx, state, '.mastracode/plans/ship-it.md');
    await (component as any).onApprove();
    await promise;

    expect(ctx.setGoal).toHaveBeenCalledTimes(1);
    expect(ctx.setGoal).toHaveBeenCalledWith('# Ship it\n\n1. Build\n2. Test', 'Goal cancelled.');
    expect(mocks.switchModeWithPack).toHaveBeenCalledWith(ctx, 'build');
    expect(mocks.switchModeWithPack.mock.invocationCallOrder[0]).toBeLessThan(
      (state.session.respondToToolSuspension as any).mock.invocationCallOrder[0],
    );
    // An already-active goal would otherwise judge the resumed run, which
    // carries on into implementing the plan.
    expect((ctx.setGoal as any).mock.invocationCallOrder[0]).toBeLessThan(
      (state.session.respondToToolSuspension as any).mock.invocationCallOrder[0],
    );
    expect(state.session.respondToToolSuspension).toHaveBeenCalledWith({
      toolCallId: 'plan-1',
      resumeData: {
        action: 'approved',
        title: 'Ship it',
        path: '.mastracode/plans/ship-it.md',
        plan: '1. Build\n2. Test',
      },
    });
    expect(state.inlinePromptChoices.size).toBe(0);
    expect(ctx.addUserMessage).not.toHaveBeenCalled();
    expect(ctx.fireMessage).not.toHaveBeenCalled();
    // The goal handler does not send the "begin executing" reminder — the
    // goal judge keeps the agent driving toward the goal.
    expect(state.session.sendSignal).not.toHaveBeenCalled();
  });

  it('delivers the goal reminder into the resumed run once the approval result is recorded', async () => {
    const projectPath = createTmpProjectWithPlan(PLAN_TITLE, 'Build the feature');
    const { state, ctx, emitSessionEvent, listeners } = createPlanApprovalCtx(projectPath);
    const releaseResume = deferredResume(state);

    const { promise, component } = await renderPlanApproval(ctx, state, PLAN_PATH);
    const approval = (component as any).onApprove();

    await vi.waitFor(() => expect(state.session.respondToToolSuspension).toHaveBeenCalledTimes(1));
    let handlerResolved = false;
    void promise.then(() => {
      handlerResolved = true;
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    // The event queue is released so the resumed run renders as it streams.
    expect(handlerResolved).toBe(true);
    expect(ctx.sendGoalReminder).not.toHaveBeenCalled();

    // Another tool finishing is not the approval result.
    emitSessionEvent({ type: 'tool_end', toolCallId: 'other-tool' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ctx.sendGoalReminder).not.toHaveBeenCalled();

    emitSessionEvent({ type: 'tool_end', toolCallId: 'plan-1' });
    // Sent while the resumed run is still going — not after it ends.
    await vi.waitFor(() => expect(ctx.sendGoalReminder).toHaveBeenCalledWith(PLAN_GOAL, { persistIfIdle: true }));
    expect(listeners.size).toBe(0);

    releaseResume();
    await approval;
    await promise;

    expect(ctx.sendGoalReminder).toHaveBeenCalledTimes(1);
    expect(ctx.setGoal).toHaveBeenCalledTimes(1);
  });

  it('does not send the goal reminder when the resumed run ends without recording the approval', async () => {
    const projectPath = createTmpProjectWithPlan(PLAN_TITLE, 'Build the feature');
    const { state, ctx, emitSessionEvent, listeners } = createPlanApprovalCtx(projectPath);
    const releaseResume = deferredResume(state);

    const { promise, component } = await renderPlanApproval(ctx, state, PLAN_PATH);
    const approval = (component as any).onApprove();

    await vi.waitFor(() => expect(state.session.respondToToolSuspension).toHaveBeenCalledTimes(1));
    emitSessionEvent({ type: 'error', error: new Error('resume failed') });
    releaseResume();
    await approval;
    await promise;

    expect(ctx.sendGoalReminder).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  it('stops waiting for the approval result when the resume settles first', async () => {
    const projectPath = createTmpProjectWithPlan(PLAN_TITLE, 'Build the feature');
    const { state, ctx, listeners } = createPlanApprovalCtx(projectPath);

    const { promise, component } = await renderPlanApproval(ctx, state, PLAN_PATH);
    await (component as any).onApprove();
    await promise;

    expect(ctx.sendGoalReminder).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  it('falls back to a plain approval when no goal is set', async () => {
    const projectPath = createTmpProjectWithPlan(PLAN_TITLE, 'Build the feature');
    const { state, ctx, listeners } = createPlanApprovalCtx(projectPath);
    (ctx.setGoal as any).mockResolvedValue(null);

    const { promise, component } = await renderPlanApproval(ctx, state, PLAN_PATH);
    await (component as any).onApprove();
    await promise;

    expect(state.session.respondToToolSuspension).toHaveBeenCalledTimes(1);
    expect(state.session.subscribe).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
    expect(ctx.sendGoalReminder).not.toHaveBeenCalled();
  });

  it('still resumes the approved plan when setting the goal throws', async () => {
    const projectPath = createTmpProjectWithPlan(PLAN_TITLE, 'Build the feature');
    const { state, ctx, listeners } = createPlanApprovalCtx(projectPath);
    (ctx.setGoal as any).mockRejectedValue(new Error('storage unavailable'));

    const { promise, component } = await renderPlanApproval(ctx, state, PLAN_PATH);
    await (component as any).onApprove();
    await promise;

    expect(ctx.showError).toHaveBeenCalledWith('Failed to set goal: storage unavailable');
    expect(state.session.respondToToolSuspension).toHaveBeenCalledTimes(1);
    expect(state.session.subscribe).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
    expect(ctx.sendGoalReminder).not.toHaveBeenCalled();
  });

  it('approves without setting a goal in Factory mode', async () => {
    const projectPath = createTmpProjectWithPlan(PLAN_TITLE, 'Build the feature');
    const { state, ctx } = createPlanApprovalCtx(projectPath);
    state.local = undefined;

    const { promise, component } = await renderPlanApproval(ctx, state, PLAN_PATH);
    const rendered = component.renderChoices(80).join('\n');
    expect(rendered).toContain('switch to Build mode and implement');
    expect(rendered).not.toContain('as a goal');
    await (component as any).onApprove();
    await promise;

    expect(ctx.setGoal).not.toHaveBeenCalled();
    expect(ctx.showError).not.toHaveBeenCalled();
    expect(state.session.respondToToolSuspension).toHaveBeenCalledTimes(1);
    expect(ctx.sendGoalReminder).not.toHaveBeenCalled();
  });

  it('stops waiting for the approval result when the resume rejects', async () => {
    const projectPath = createTmpProjectWithPlan(PLAN_TITLE, 'Build the feature');
    const { state, ctx, listeners } = createPlanApprovalCtx(projectPath);
    state.session.respondToToolSuspension = vi.fn().mockRejectedValue(new Error('resume failed'));

    const { promise, component } = await renderPlanApproval(ctx, state, PLAN_PATH);
    await expect((component as any).onApprove()).rejects.toThrow('resume failed');
    await promise;

    expect(listeners.size).toBe(0);
    expect(ctx.sendGoalReminder).not.toHaveBeenCalled();
  });
});

describe('handlePlanApproval regular approval', () => {
  it('restores the approval prompt when approval cannot switch to the build model', async () => {
    const projectPath = createTmpProjectWithPlan(PLAN_TITLE, 'Build the feature');
    const { state, ctx } = createPlanApprovalCtx(projectPath);
    const runPermissionResult = vi.fn().mockResolvedValue(undefined);
    state.hookManager = { runPermissionResult };
    mocks.switchModeWithPack.mockRejectedValueOnce(new Error('model persistence failed'));

    const { promise, component } = await renderPlanApproval(ctx, state, PLAN_PATH);
    await (component as any).onApprove();

    expect(ctx.showError).toHaveBeenCalledWith('Failed to start plan: model persistence failed');
    expect(state.activeInlinePlanApproval).toBe(component);
    expect(state.inlinePromptChoices.has(component)).toBe(true);
    expect(state.session.respondToToolSuspension).not.toHaveBeenCalled();
    expect(state.session.state.set).not.toHaveBeenCalled();
    expect(state.previousPlanSnapshot).toBeDefined();
    expect(mocks.approvePlanFile).not.toHaveBeenCalled();
    expect(runPermissionResult).not.toHaveBeenCalled();

    mocks.switchModeWithPack.mockResolvedValueOnce(undefined);
    await (component as any).onApprove();
    await promise;

    expect(state.session.respondToToolSuspension).toHaveBeenCalledTimes(1);
    expect(state.previousPlanSnapshot).toBeUndefined();
    expect(mocks.approvePlanFile).toHaveBeenCalledTimes(1);
    // The reviewed text travels with the approval so the archive cannot pick up a later edit.
    expect(mocks.approvePlanFile).toHaveBeenCalledWith(expect.objectContaining({ plan: 'Build the feature' }));
    expect(runPermissionResult).toHaveBeenCalledWith('plan_approval', 'plan-1', 'submit_plan', 'approved', {
      path: PLAN_PATH,
    });
  });

  it('activates an existing streamed submit_plan component in place', async () => {
    const projectPath = createTmpProjectWithPlan(PLAN_TITLE, 'Build the feature');
    const { state, ctx } = createPlanApprovalCtx(projectPath);
    const streamedComponent = PlanApprovalInlineComponent.createStreaming(state.ui);
    streamedComponent.updateArgs({ path: PLAN_PATH });
    state.lastSubmitPlanComponent = streamedComponent;
    state.chatContainer.children.push(streamedComponent);

    handlePlanApproval(ctx, 'plan-1', PLAN_PATH);
    for (let i = 0; i < 10 && !state.activeInlinePlanApproval; i++) {
      await new Promise(r => setTimeout(r, 5));
    }

    expect(state.chatContainer.children.filter((child: unknown) => child === streamedComponent)).toHaveLength(1);
    expect(state.activeInlinePlanApproval).toBe(streamedComponent);
    expect(state.inlinePromptChoices.has(streamedComponent)).toBe(true);
    expect(state.chatContainer.invalidate).not.toHaveBeenCalled();
    expect(streamedComponent.renderChoices(80).join('\n')).toContain('as a goal');
    expect(streamedComponent.renderChoices(80).join('\n')).not.toContain('Use as /goal');
    // #20398: the notification now fires at event receipt in the subscription
    // listener, not inside the queued handler.
    expect(ctx.notify).not.toHaveBeenCalled();
  });

  it('releases the event queue after starting the plan resume', async () => {
    const projectPath = createTmpProjectWithPlan(PLAN_TITLE, 'Build the feature');
    const { state, ctx } = createPlanApprovalCtx(projectPath);
    let releaseResume!: () => void;
    const resume = new Promise<void>(resolve => {
      releaseResume = resolve;
    });
    state.session.respondToToolSuspension = vi.fn().mockReturnValue(resume);

    const { promise, component } = await renderPlanApproval(ctx, state, PLAN_PATH);
    const approval = (component as any).onApprove();

    await vi.waitFor(() => expect(state.session.respondToToolSuspension).toHaveBeenCalledTimes(1));
    let handlerResolved = false;
    void promise.then(() => {
      handlerResolved = true;
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(handlerResolved).toBe(true);

    releaseResume();
    await approval;
    await promise;
  });

  it('approves the plan without sending a handoff signal when no goal could be set', async () => {
    const projectPath = createTmpProjectWithPlan(PLAN_TITLE, 'Build the feature');
    const { state, ctx, sendSignal } = createPlanApprovalCtx(projectPath);
    (ctx.setGoal as any).mockResolvedValue(null);
    const runPermissionResult = vi.fn().mockResolvedValue(undefined);
    state.hookManager = { runPermissionResult };

    const { promise, component } = await renderPlanApproval(ctx, state, PLAN_PATH);

    await (component as any).onApprove();
    await promise;

    expect(state.session.respondToToolSuspension).toHaveBeenCalledWith({
      toolCallId: 'plan-1',
      resumeData: {
        action: 'approved',
        path: PLAN_PATH,
        title: PLAN_TITLE,
        plan: 'Build the feature',
      },
    });
    expect(state.inlinePromptChoices.size).toBe(0);
    expect(runPermissionResult).toHaveBeenCalledWith('plan_approval', 'plan-1', 'submit_plan', 'approved', {
      path: PLAN_PATH,
    });
    expect(ctx.addUserMessage).not.toHaveBeenCalled();
    expect(ctx.fireMessage).not.toHaveBeenCalled();
    expect(sendSignal).not.toHaveBeenCalled();
    expect(ctx.setGoal).toHaveBeenCalledTimes(1);
    expect(ctx.sendGoalReminder).not.toHaveBeenCalled();
  });

  it('rejects the plan by resuming with a rejection then aborting the run host-side', async () => {
    const projectPath = createTmpProjectWithPlan(PLAN_TITLE, 'Build the feature');
    const { state, ctx } = createPlanApprovalCtx(projectPath);

    const { promise, component } = await renderPlanApproval(ctx, state, PLAN_PATH);

    await (component as any).onReject();
    // onReject resumes fire-and-forget then aborts; let the async IIFE settle.
    await new Promise(r => setTimeout(r, 0));
    await promise;

    expect(state.session.respondToToolSuspension).toHaveBeenCalledWith({
      toolCallId: 'plan-1',
      resumeData: {
        action: 'rejected',
        path: PLAN_PATH,
        title: PLAN_TITLE,
        plan: 'Build the feature',
      },
    });
    // Host-side abort stops the resumed loop before it can emit trailing text,
    // and the flag suppresses the "Interrupted" UI.
    expect(state.session.abort).toHaveBeenCalledTimes(1);
    expect(state.planRejectionAbort).toBe(true);
    expect(state.inlinePromptChoices.size).toBe(0);
    expect(state.activeInlinePlanApproval).toBeUndefined();
  });

  it('renders a full plan instead of diffing against a snapshot from a different plan file', async () => {
    const projectPath = createTmpProjectWithPlan('New Plan', 'Build the new thing\nRun tests');
    const { state, ctx } = createPlanApprovalCtx(projectPath);
    // Snapshot is from a different plan file path — it must not diff against it.
    state.previousPlanSnapshot = {
      path: '.mastracode/plans/old-plan.md',
      plan: 'Delete something unrelated\nRewrite old feature',
    };

    const { component } = await renderPlanApproval(ctx, state, '.mastracode/plans/new-plan.md');
    const output = component.render(100).join('\n');

    expect(output).toContain('Build the new thing');
    expect(output).not.toContain('Changes from previous plan:');
    expect(state.previousPlanSnapshot).toEqual({
      path: '.mastracode/plans/new-plan.md',
      plan: 'Build the new thing\nRun tests',
    });
  });

  it('clears a stale snapshot and renders a full plan when the plan file is missing', async () => {
    const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-plan-test-'));
    tmpProjects.push(projectPath);
    const { state, ctx } = createPlanApprovalCtx(projectPath);
    state.previousPlanSnapshot = { path: '.mastracode/plans/old-plan.md', plan: 'Old stale plan' };

    const { component } = await renderPlanApproval(ctx, state, PLAN_PATH);
    const output = component.render(100).join('\n');

    expect(output).not.toContain('Changes from previous plan:');
    expect(state.previousPlanSnapshot).toBeUndefined();
  });

  it('reads and renders a plan submitted from a path outside .mastracode/plans/', async () => {
    const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-plan-test-'));
    tmpProjects.push(projectPath);
    const outsidePath = path.join(projectPath, 'notes', 'scratch-plan.md');
    fs.mkdirSync(path.dirname(outsidePath), { recursive: true });
    fs.writeFileSync(outsidePath, '# Scratch Plan\n\nBuild the scratch feature\n', 'utf-8');
    const { state, ctx } = createPlanApprovalCtx(projectPath);

    const { component } = await renderPlanApproval(ctx, state, 'notes/scratch-plan.md');
    const output = component.render(100).join('\n');

    expect(output).toContain('Scratch Plan');
    expect(output).toContain('Build the scratch feature');
  });

  it('renders an error in the approval card when the submitted plan file is missing', async () => {
    const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-plan-test-'));
    tmpProjects.push(projectPath);
    const { state, ctx } = createPlanApprovalCtx(projectPath);

    const { component } = await renderPlanApproval(ctx, state, '.mastracode/plans/does-not-exist.md');
    const output = component.render(100).join('\n');

    expect(output).toContain('Could not read the plan file');
    expect(output).toContain('does-not-exist.md');
  });

  it('renders a diff for a small resubmission of the same plan file', async () => {
    const projectPath = createTmpProjectWithPlan('Same Plan', 'Build the feature\nAdd focused tests\nUpdate docs');
    const { state, ctx } = createPlanApprovalCtx(projectPath);
    const samePlanPath = getSuggestedPlanRelativePath('Same Plan');
    state.previousPlanSnapshot = { path: samePlanPath, plan: 'Build the feature\nRun tests\nUpdate docs' };

    const { component } = await renderPlanApproval(ctx, state, samePlanPath);
    const output = component.render(100).join('\n');

    expect(output).toContain('Changes from previous plan:');
    expect(output).toContain('Add focused tests');
    expect(state.previousPlanSnapshot).toEqual({
      path: samePlanPath,
      plan: 'Build the feature\nAdd focused tests\nUpdate docs',
    });
  });
});

describe('handlePlanApproval choices in the prompt slot', () => {
  it('opens the plan choices in place of the input and closes them once answered', async () => {
    const projectPath = createTmpProjectWithPlan(PLAN_TITLE, 'Build the feature');
    const { state, ctx } = createPlanApprovalCtx(projectPath);

    const { promise, component } = await renderPlanApproval(ctx, state, PLAN_PATH);
    expect(state.ui.showOverlay).toHaveBeenCalled();
    expect(state.inlinePromptChoices.has(component)).toBe(true);
    // The plan stays in the chat; the choices are drawn in the slot.
    expect(component.render(100).join('\n')).not.toContain('Request changes');
    expect(component.renderChoices(100).join('\n')).toContain('Request changes');

    await (component as any).onApprove();
    await promise;
    expect(state.inlinePromptChoices.size).toBe(0);
  });
});
