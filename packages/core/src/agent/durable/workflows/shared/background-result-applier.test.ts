import { describe, expect, it } from 'vitest';
import { MessageList } from '../../../message-list';
import type { RunRegistryEntry } from '../../types';
import { foldStoredBackgroundResults } from './background-result-applier';
import { recordBackgroundResult } from './background-results';

const runId = 'run-1';
const taskId = 'task-1';
const toolCallId = 'call-1';

function listWithRunningCall() {
  const list = new MessageList({ threadId: 'thread-1', resourceId: 'resource-1' });
  list.add({ role: 'user', content: 'research this' }, 'input');
  list.add(
    {
      id: 'assistant-1',
      role: 'assistant',
      createdAt: new Date(),
      content: {
        format: 2,
        parts: [
          {
            type: 'tool-invocation',
            toolInvocation: {
              state: 'result',
              toolCallId,
              toolName: 'research',
              args: { ms: 3000 },
              result: 'Background task started',
            },
            providerMetadata: { mastra: { backgroundTask: { taskId, status: 'running' } } },
          },
        ],
      },
    },
    'response',
  );
  return list;
}

function invocation(list: MessageList) {
  return list.get.all
    .db()
    .flatMap(message => message.content.parts ?? [])
    .find(part => part.type === 'tool-invocation' && part.toolInvocation.toolCallId === toolCallId) as any;
}

function managerWith(task: Record<string, unknown> | null) {
  return {
    getTask: async (id: string) =>
      task && id === taskId
        ? ({ id: taskId, runId, toolName: 'research', startedAt: new Date(), completedAt: new Date(), ...task } as any)
        : null,
  };
}

function fold(list: MessageList, bgManager: ReturnType<typeof managerWith>, registryEntry?: RunRegistryEntry) {
  return foldStoredBackgroundResults({ list, runId, agentId: 'agent-1', registryEntry, bgManager, mastra: undefined });
}

describe('foldStoredBackgroundResults', () => {
  it('writes a completed task result over its placeholder', async () => {
    const list = listWithRunningCall();

    expect(await fold(list, managerWith({ status: 'completed', result: { waitedMs: 3000 } }))).toBe(true);

    const part = invocation(list);
    expect(part.toolInvocation.result).toEqual({ waitedMs: 3000 });
    expect(part.toolInvocation.args).toEqual({ ms: 3000 });
    expect(part.providerMetadata.mastra.backgroundTask.status).toBe('completed');
  });

  it.each(['failed', 'timed_out'])('writes a tool error for a %s task', async status => {
    const list = listWithRunningCall();

    expect(await fold(list, managerWith({ status, error: { message: 'research broke' } }))).toBe(true);

    const part = invocation(list);
    expect(part.providerMetadata.mastra.backgroundTask.status).toBe('failed');
    expect(JSON.stringify(part)).toContain('research broke');
    expect(part.toolInvocation.result).not.toBe('Background task started');
  });

  it('describes the status when a failed task stored no error', async () => {
    const list = listWithRunningCall();

    await fold(list, managerWith({ status: 'timed_out' }));

    expect(JSON.stringify(invocation(list))).toContain('Background task timed_out');
  });

  it.each(['pending', 'running'])('leaves the placeholder while the task is %s', async status => {
    const list = listWithRunningCall();

    expect(await fold(list, managerWith({ status }))).toBe(false);

    const part = invocation(list);
    expect(part.toolInvocation.result).toBe('Background task started');
    expect(part.providerMetadata.mastra.backgroundTask.status).toBe('running');
  });

  it('leaves the placeholder when the task is not found', async () => {
    const list = listWithRunningCall();

    expect(await fold(list, managerWith(null))).toBe(false);
    expect(invocation(list).toolInvocation.result).toBe('Background task started');
  });

  it('skips a task this process applies itself', async () => {
    const list = listWithRunningCall();
    const registryEntry = { isPlaceholder: false } as unknown as RunRegistryEntry;
    recordBackgroundResult(registryEntry, taskId, toolCallId, Promise.resolve()).apply = async () => {};

    expect(await fold(list, managerWith({ status: 'completed', result: { waitedMs: 3000 } }), registryEntry)).toBe(
      false,
    );
    expect(invocation(list).toolInvocation.result).toBe('Background task started');
  });

  it('does not reapply a result already written', async () => {
    const list = listWithRunningCall();
    const manager = managerWith({ status: 'completed', result: { waitedMs: 3000 } });

    await fold(list, manager);

    expect(await fold(list, manager)).toBe(false);
  });
});
