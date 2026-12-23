import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkflow } from '../../../../workflows/create';
import { MessageList } from '../../../message-list';
import { globalRunRegistry } from '../../run-registry';
import { createDurableBackgroundTaskCheckStep } from './background-task-check';

function makeRunningTask(id: string) {
  return {
    id,
    toolName: 'dummy',
    toolCallId: id,
    runId: 'run-1',
    agentId: 'a1',
    status: 'running' as const,
    retryCount: 0,
    maxRetries: 0,
    timeoutMs: 1000,
    createdAt: new Date(),
    args: {},
  };
}

function baseInput() {
  return {
    stepResult: { isContinued: false },
    output: { text: '', toolCalls: [], toolResults: [] },
  };
}

function setupRegistry({
  skipBgTaskWait,
  waitTimeoutMs,
  runningTasks = [makeRunningTask('t1')],
}: {
  skipBgTaskWait?: boolean;
  waitTimeoutMs?: number;
  runningTasks?: ReturnType<typeof makeRunningTask>[];
}) {
  const listTasks = vi.fn(async () => ({ tasks: runningTasks, total: runningTasks.length }));
  const waitForNextTask = vi.fn(async () => runningTasks[0]);

  const bgManager = { listTasks, waitForNextTask, config: {} } as any;

  const runId = 'run-1';
  const agentId = 'a1';

  globalRunRegistry.set(runId, {
    backgroundTaskManager: bgManager,
    backgroundTasksConfig: waitTimeoutMs ? { waitTimeoutMs } : undefined,
    tools: {},
    model: {} as any,
  } as any);

  const getInitData = () => () => ({
    runId,
    agentId,
    options: skipBgTaskWait ? { skipBgTaskWait } : undefined,
    state: { threadId: 'thread-1', resourceId: 'user-1' },
  });

  return { listTasks, waitForNextTask, getInitData, runId };
}

afterEach(() => {
  globalRunRegistry.delete('run-1');
});

describe('createDurableBackgroundTaskCheckStep', () => {
  it('passes through unchanged when no manager is configured', async () => {
    const runId = 'run-no-mgr';
    globalRunRegistry.set(runId, { tools: {}, model: {} as any } as any);

    const step = createDurableBackgroundTaskCheckStep();
    const input = baseInput();
    const result = await (step as any).execute({
      inputData: input,
      retryCount: 0,
      getInitData: () => ({ runId, agentId: 'a1' }),
    });

    expect(result).toBe(input);
    globalRunRegistry.delete(runId);
  });

  it.each(['error', 'other'])(
    'does not revive terminal %s signal-discard state when a background task completes',
    async reason => {
      const { listTasks, waitForNextTask } = setupRegistry({});
      let complete!: () => void;
      const completion = new Promise<void>(resolve => {
        complete = resolve;
      });
      waitForNextTask.mockImplementationOnce(async () => {
        queueMicrotask(complete);
        await completion;
        return makeRunningTask('t1');
      });
      const step = createDurableBackgroundTaskCheckStep();
      const workflow = createWorkflow({
        id: 'terminal-background-check',
        inputSchema: step.inputSchema,
        outputSchema: step.outputSchema,
      })
        .then(step)
        .commit();
      const run = await workflow.createRun();
      const input = {
        ...baseInput(),
        runId: 'run-1',
        agentId: 'a1',
        stepResult: { reason, isContinued: false, signalPreempted: true },
      };
      const result = await run.start({ inputData: input });
      if (result.status !== 'success') throw new Error(`Background check failed: ${result.status}`);
      expect(result.result).toEqual(input);
      expect(listTasks).not.toHaveBeenCalled();
      expect(waitForNextTask).not.toHaveBeenCalled();
    },
  );

  it('passes through unchanged when there are no running tasks', async () => {
    const { waitForNextTask, getInitData } = setupRegistry({ runningTasks: [] });
    const step = createDurableBackgroundTaskCheckStep();

    const input = baseInput();
    const result = await (step as any).execute({
      inputData: input,
      retryCount: 0,
      getInitData: getInitData(),
      getState: async () => ({ messageListState: new MessageList().serialize() }),
    });

    expect(result).toBe(input);
    expect(waitForNextTask).not.toHaveBeenCalled();
  });

  it('skips the in-loop wait when skipBgTaskWait is set and flags pending', async () => {
    const { waitForNextTask, getInitData } = setupRegistry({
      skipBgTaskWait: true,
      waitTimeoutMs: 60_000,
    });
    const step = createDurableBackgroundTaskCheckStep();

    const result = await (step as any).execute({
      inputData: baseInput(),
      retryCount: 0,
      getInitData: getInitData(),
      getState: async () => ({ messageListState: new MessageList().serialize() }),
    });

    expect(waitForNextTask).not.toHaveBeenCalled();
    expect(result.backgroundTaskPending).toBe(true);
  });

  it('returns immediately on retryCount=0 when waitTimeoutMs IS configured', async () => {
    const { waitForNextTask, getInitData } = setupRegistry({ waitTimeoutMs: 60_000 });
    const step = createDurableBackgroundTaskCheckStep();

    const result = await (step as any).execute({
      inputData: baseInput(),
      retryCount: 0,
      getInitData: getInitData(),
      getState: async () => ({ messageListState: new MessageList().serialize() }),
    });

    // When waitTimeoutMs is explicitly configured, the caller drives
    // continuation externally — match the regular agent's retryCount=0 skip.
    expect(waitForNextTask).not.toHaveBeenCalled();
    expect(result.backgroundTaskPending).toBe(true);
  });

  it('waits with 1s default when no waitTimeoutMs is configured (retryCount=0)', async () => {
    const { waitForNextTask, getInitData } = setupRegistry({});
    const step = createDurableBackgroundTaskCheckStep();

    const result = await (step as any).execute({
      inputData: baseInput(),
      retryCount: 0,
      getInitData: getInitData(),
      getState: async () => ({ messageListState: new MessageList().serialize() }),
    });

    // No explicit waitTimeoutMs — durable agent must wait with a default
    // to keep the workflow and pubsub subscription alive.
    expect(waitForNextTask).toHaveBeenCalledTimes(1);
    expect(waitForNextTask).toHaveBeenCalledWith(['t1'], expect.objectContaining({ timeoutMs: 1000 }));
    expect(result.backgroundTaskPending).toBe(true);
    expect(result.stepResult.isContinued).toBe(true);
  });

  it('waits with configured timeout on subsequent invocations (retryCount>0)', async () => {
    const { waitForNextTask, getInitData } = setupRegistry({ waitTimeoutMs: 60_000 });
    const step = createDurableBackgroundTaskCheckStep();

    const result = await (step as any).execute({
      inputData: baseInput(),
      retryCount: 1,
      getInitData: getInitData(),
      getState: async () => ({ messageListState: new MessageList().serialize() }),
    });

    expect(waitForNextTask).toHaveBeenCalledTimes(1);
    expect(waitForNextTask).toHaveBeenCalledWith(['t1'], expect.objectContaining({ timeoutMs: 60_000 }));
    expect(result.backgroundTaskPending).toBe(true);
    expect(result.stepResult.isContinued).toBe(true);
  });
});
