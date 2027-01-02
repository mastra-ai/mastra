import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FGADeniedError } from '../../../auth/ee/fga-check';
import type { IFGAProvider } from '../../../auth/ee/interfaces/fga';
import { Mastra } from '../../../mastra';
import type { MastraMemory } from '../../../memory/memory';
import { RequestContext } from '../../../request-context';
import { MessageList } from '../../message-list';
import { persistDurableRunInput } from '../persist-run-input';
import { globalRunRegistry } from '../run-registry';
import type { DurableAgenticWorkflowInput, RunRegistryEntry } from '../types';

const runIds: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const runId of runIds.splice(0)) {
    globalRunRegistry.delete(runId);
  }
});

function setup({
  observationalMemory = false,
  denyMemoryWrite = false,
  readOnly = false,
  tripwire = false,
  continuationInput = false,
}: {
  observationalMemory?: boolean;
  denyMemoryWrite?: boolean;
  readOnly?: boolean;
  tripwire?: boolean;
  /** Accepted run input that answers a stored turn instead of opening a new one. */
  continuationInput?: boolean;
} = {}) {
  const operations: string[] = [];
  const fga: IFGAProvider = {
    check: async () => !denyMemoryWrite,
    filterAccessible: async () => [],
    require: async (_user, input) => {
      operations.push(`authorize:${input.permission}`);
      if (denyMemoryWrite) {
        throw new FGADeniedError(_user, input.resource, input.permission);
      }
    },
  };
  const mastra = new Mastra({ server: { fga }, logger: false });
  const runId = `persist-run-input-${randomUUID()}`;
  runIds.push(runId);
  const threadId = `thread-${runId}`;
  const resourceId = `resource-${runId}`;
  const messageList = new MessageList({ threadId, resourceId });
  if (continuationInput) {
    // A continuation after a client tool result: only the outcome comes back.
    messageList.add(
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call_card',
            toolName: 'ask_person',
            output: { type: 'text', value: 'The person said yes.' },
          },
        ],
      } as any,
      'input',
    );
  } else {
    messageList.add({ role: 'user', content: 'Do it.' }, 'input');
  }
  const getMergedThreadConfig = vi.fn((config?: Record<string, unknown>) => ({
    ...config,
    // Deliberately independent of state.observationalMemory: this also covers
    // OM configured only on the Memory instance.
    observationalMemory: observationalMemory ? { enabled: true } : false,
  }));
  const memory = { getMergedThreadConfig } as unknown as MastraMemory;
  const flushMessages = vi.fn(
    async (_messageList: MessageList, _threadId: string, _memoryConfig?: unknown, _options?: unknown) => {
      operations.push('flushMessages');
    },
  );
  const beforeSave = vi.fn(async () => {
    operations.push('beforeSave');
  });
  const requestContext = new RequestContext();
  requestContext.set('user', { id: 'writer' });
  const entry = {
    tools: {},
    model: { provider: 'test', modelId: 'test-model' },
    memory,
    messageList,
    requestContext,
    saveQueueManager: { flushMessages },
    ...(tripwire ? { tripwire: true } : {}),
  } as unknown as RunRegistryEntry;
  globalRunRegistry.set(runId, entry, mastra);
  const workflowInput = {
    runId,
    agentId: 'agent-persist-run-input',
    options: {},
    state: {
      threadId,
      resourceId,
      memoryConfig: readOnly ? { readOnly: true } : {},
      observationalMemory: false,
    },
  } as DurableAgenticWorkflowInput;

  return {
    runId,
    mastra,
    workflowInput,
    messageList,
    threadId,
    operations,
    beforeSave,
    flushMessages,
    getMergedThreadConfig,
  };
}

describe('persistDurableRunInput observational-memory guard', () => {
  it('retains authorization and beforeSave but skips the pre-workflow flush for an OM continuation', async () => {
    const context = setup({ observationalMemory: true, continuationInput: true });

    await persistDurableRunInput(context.runId, context.workflowInput, context.mastra, context.beforeSave);

    expect(context.operations).toEqual(['authorize:memory:write', 'beforeSave']);
    expect(context.beforeSave).toHaveBeenCalledTimes(1);
    expect(context.flushMessages).not.toHaveBeenCalled();
    expect(context.getMergedThreadConfig).toHaveBeenCalledWith({});
  });

  it('flushes the input of an OM run that opens a new turn', async () => {
    const context = setup({ observationalMemory: true });

    await persistDurableRunInput(context.runId, context.workflowInput, context.mastra, context.beforeSave);

    expect(context.operations).toEqual(['authorize:memory:write', 'beforeSave', 'flushMessages']);
    expect(context.flushMessages).toHaveBeenCalledTimes(1);
    // The input predicate short-circuits the guard for a new turn, so the merged
    // config is never read: ordinary durable runs keep their pre-guard behavior.
    expect(context.getMergedThreadConfig).not.toHaveBeenCalled();
  });

  it('retains authorization, beforeSave, and the input flush without OM', async () => {
    const context = setup();

    await persistDurableRunInput(context.runId, context.workflowInput, context.mastra, context.beforeSave);

    expect(context.operations).toEqual(['authorize:memory:write', 'beforeSave', 'flushMessages']);
    expect(context.flushMessages).toHaveBeenCalledTimes(1);
    const [messageList, threadId, memoryConfig, options] = context.flushMessages.mock.calls[0]!;
    expect(messageList).not.toBe(context.messageList);
    expect(messageList.get.all.db()).toEqual(context.messageList.get.all.db());
    expect(threadId).toBe(context.threadId);
    expect(memoryConfig).toEqual({});
    expect(options).toEqual({ throwOnError: true, beforePersist: expect.any(Function) });
  });

  it('does not run beforeSave or flush when OM memory-write authorization is denied', async () => {
    const context = setup({ observationalMemory: true, denyMemoryWrite: true });

    await expect(
      persistDurableRunInput(context.runId, context.workflowInput, context.mastra, context.beforeSave),
    ).rejects.toThrow(FGADeniedError);

    expect(context.operations).toEqual(['authorize:memory:write']);
    expect(context.beforeSave).not.toHaveBeenCalled();
    expect(context.flushMessages).not.toHaveBeenCalled();
  });

  it.each([
    ['read-only memory', { readOnly: true }],
    ['a tripped entry', { tripwire: true }],
  ])('does not authorize or write for %s', async (_name, options) => {
    const context = setup(options);

    await persistDurableRunInput(context.runId, context.workflowInput, context.mastra, context.beforeSave);

    expect(context.operations).toEqual([]);
    expect(context.beforeSave).not.toHaveBeenCalled();
    expect(context.flushMessages).not.toHaveBeenCalled();
    expect(context.getMergedThreadConfig).not.toHaveBeenCalled();
  });
});
