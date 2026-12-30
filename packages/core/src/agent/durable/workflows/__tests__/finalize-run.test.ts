import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { RequestContext } from '../../../../request-context';
import { MASTRA_SCOPES_KEY } from '../../../../request-context';
import { MastraServerBase } from '../../../../server/base';
import { MessageList } from '../../../message-list';
import { resolveAgentScopes } from '../../../scopes';
import { globalRunRegistry } from '../../run-registry';
import type { DurableAgenticWorkflowInput, RunRegistryEntry } from '../../types';

const resolveRuntimeDependencies = vi.fn();
const authorizeDurableMemory = vi.fn().mockResolvedValue(undefined);

vi.mock('../../memory-fga', () => ({
  authorizeDurableMemory: (...args: any[]) => authorizeDurableMemory(...args),
  getDurableMemoryAuthorizationChecks: vi.fn(() => new Map()),
}));

// finalize also installs output processors on their own, which uses the module's other exports.
vi.mock('../../utils/resolve-runtime', async importOriginal => ({
  ...(await importOriginal<typeof import('../../utils/resolve-runtime')>()),
  resolveRuntimeDependencies: (...args: any[]) => resolveRuntimeDependencies(...args),
}));

const { runDurableFinishSideEffects, generateDurableThreadTitle } = await import('../finalize-run');

function makeInitData(
  state: Record<string, unknown>,
  options?: DurableAgenticWorkflowInput['options'],
): DurableAgenticWorkflowInput {
  return {
    runId: 'run-1',
    agentId: 'agent-1',
    agentName: 'agent-1',
    ...(options ? { options } : {}),
    state,
  } as unknown as DurableAgenticWorkflowInput;
}

function makeMessageListState() {
  const list = new MessageList({ threadId: 'thread-1', resourceId: 'resource-1' });
  list.add({ role: 'user', content: 'hello' }, 'user');
  list.add({ role: 'assistant', content: 'hi there' }, 'response');
  return list.serialize();
}

describe('runDurableFinishSideEffects', () => {
  beforeEach(() => {
    resolveRuntimeDependencies.mockReset();
    authorizeDurableMemory.mockReset().mockResolvedValue(undefined);
    globalRunRegistry.delete('run-1');
  });

  afterEach(() => {
    globalRunRegistry.delete('run-1');
  });

  it('persists with the save queue the rebuild returned, even when the registry entry is not updated', async () => {
    const flushMessages = vi.fn().mockResolvedValue(undefined);
    const createThread = vi.fn().mockResolvedValue(undefined);

    // A hydrated entry that was seeded without a save queue: resolveRuntimeDependencies
    // skips its registry write-back in that case, so the return value is the only handle.
    globalRunRegistry.set('run-1', {
      isPlaceholder: false,
      outputProcessors: [],
    } as unknown as RunRegistryEntry);

    resolveRuntimeDependencies.mockResolvedValue({
      saveQueueManager: { flushMessages },
      memory: { createThread },
    });

    await runDurableFinishSideEffects({
      runId: 'run-1',
      initData: makeInitData({ threadId: 'thread-1', resourceId: 'resource-1', threadExists: true }),
      messageListState: makeMessageListState(),
      mastra: { getLogger: () => undefined, getServer: () => undefined } as any,
    });

    expect(flushMessages).toHaveBeenCalledTimes(1);
  });

  it('denies before durable finish persistence writes', async () => {
    const denial = new Error('memory write denied');
    authorizeDurableMemory.mockRejectedValueOnce(denial);
    const flushMessages = vi.fn();
    const createThread = vi.fn();

    globalRunRegistry.set('run-1', {
      isPlaceholder: false,
      outputProcessors: [],
      saveQueueManager: { flushMessages },
      memory: { createThread },
    } as unknown as RunRegistryEntry);

    await expect(
      runDurableFinishSideEffects({
        runId: 'run-1',
        initData: makeInitData(
          { threadId: 'thread-1', resourceId: 'resource-1', threadExists: false },
          { actor: true },
        ),
        messageListState: makeMessageListState(),
      }),
    ).rejects.toBe(denial);

    expect(authorizeDurableMemory).toHaveBeenCalledWith(
      expect.any(Map),
      expect.objectContaining({
        permission: 'memory:write',
        threadId: 'thread-1',
        resourceId: 'resource-1',
        agentId: 'agent-1',
        actor: true,
      }),
    );
    expect(createThread).not.toHaveBeenCalled();
    expect(flushMessages).not.toHaveBeenCalled();
  });

  it('restores the run scopes from persisted entries as Core-written', async () => {
    class OutdatedServer extends MastraServerBase {}
    let restored: RequestContext | undefined;
    authorizeDurableMemory.mockImplementation(async (_checks, input) => {
      restored = input.requestContext;
      throw new Error('stop');
    });
    globalRunRegistry.set('run-1', {
      isPlaceholder: false,
      outputProcessors: [],
      saveQueueManager: { flushMessages: vi.fn() },
      memory: { createThread: vi.fn() },
    } as unknown as RunRegistryEntry);
    const initData = {
      ...makeInitData(
        {
          threadId: 'thread-1',
          resourceId: 'resource-1',
          threadExists: false,
          scopeGrant: { version: 1, scopes: ['org:a'] },
        },
        { actor: true },
      ),
      requestContextEntries: JSON.parse(JSON.stringify({ [MASTRA_SCOPES_KEY]: ['org:a'] })),
    } as DurableAgenticWorkflowInput;

    await expect(
      runDurableFinishSideEffects({ runId: 'run-1', initData, messageListState: makeMessageListState() }),
    ).rejects.toThrow('stop');

    expect(restored?.get(MASTRA_SCOPES_KEY)).toEqual(['org:a']);
    const outdated = { getMastraServer: () => new OutdatedServer({ app: {} }) };
    expect(() => resolveAgentScopes({ requestContext: restored, mastra: outdated })).not.toThrow();
  });

  it('denies before durable title generation when memory reads are denied', async () => {
    const denial = new Error('memory read denied');
    authorizeDurableMemory.mockImplementation(async (_checks, input) => {
      if (input.permission === 'memory:read') throw denial;
    });
    const generateThreadTitle = vi.fn();

    globalRunRegistry.set('run-1', {
      isPlaceholder: false,
      outputProcessors: [],
      generateThreadTitle,
    } as unknown as RunRegistryEntry);

    await expect(
      runDurableFinishSideEffects({
        runId: 'run-1',
        initData: makeInitData({ threadId: 'thread-1', resourceId: 'resource-1', threadExists: true }),
        messageListState: makeMessageListState(),
      }),
    ).rejects.toBe(denial);

    expect(generateThreadTitle).not.toHaveBeenCalled();
  });

  it('denies before durable title generation when memory writes are denied', async () => {
    const denial = new Error('memory write denied');
    authorizeDurableMemory.mockImplementation(async (_checks, input) => {
      if (input.permission === 'memory:write') throw denial;
    });
    const generateThreadTitle = vi.fn();

    globalRunRegistry.set('run-1', {
      isPlaceholder: false,
      outputProcessors: [],
      generateThreadTitle,
    } as unknown as RunRegistryEntry);

    await expect(
      runDurableFinishSideEffects({
        runId: 'run-1',
        initData: makeInitData({ threadId: 'thread-1', resourceId: 'resource-1', threadExists: true }),
        messageListState: makeMessageListState(),
      }),
    ).rejects.toBe(denial);

    expect(authorizeDurableMemory).toHaveBeenCalledWith(
      expect.any(Map),
      expect.objectContaining({ permission: 'memory:read' }),
    );
    expect(generateThreadTitle).not.toHaveBeenCalled();
  });

  // The OM processor already persisted the turn, so a principal that may read but not write the
  // thread skips the title instead of failing a completed run.
  it('skips the title without failing an observational-memory run when memory writes are denied', async () => {
    authorizeDurableMemory.mockImplementation(async (_checks, input) => {
      if (input.permission === 'memory:write') throw new Error('memory write denied');
    });
    const generateThreadTitle = vi.fn().mockResolvedValue('Title');

    globalRunRegistry.set('run-1', {
      isPlaceholder: false,
      outputProcessors: [],
      generateThreadTitle,
    } as unknown as RunRegistryEntry);

    const result = await runDurableFinishSideEffects({
      runId: 'run-1',
      initData: makeInitData({
        threadId: 'thread-1',
        resourceId: 'resource-1',
        threadExists: true,
        observationalMemory: true,
      }),
      messageListState: makeMessageListState(),
    });
    await result.titleGeneration;

    expect(generateThreadTitle).not.toHaveBeenCalled();
  });

  // #30478: the OM processor has already persisted the turn, so the run is titled like a regular Agent run.
  it('generates a title for an observational-memory run without flushing messages', async () => {
    const generateThreadTitle = vi.fn().mockResolvedValue(undefined);
    const flushMessages = vi.fn().mockResolvedValue(undefined);

    globalRunRegistry.set('run-1', {
      isPlaceholder: false,
      outputProcessors: [],
      generateThreadTitle,
      saveQueueManager: { flushMessages },
      memory: { createThread: vi.fn() },
    } as unknown as RunRegistryEntry);

    const result = await runDurableFinishSideEffects({
      runId: 'run-1',
      initData: makeInitData({
        threadId: 'thread-1',
        resourceId: 'resource-1',
        threadExists: true,
        observationalMemory: true,
      }),
      messageListState: makeMessageListState(),
    });

    await result.titleGeneration;

    expect(flushMessages).not.toHaveBeenCalled();
    expect(generateThreadTitle).toHaveBeenCalledTimes(1);
  });

  it('still generates a title for an ordinary run', async () => {
    const generateThreadTitle = vi.fn().mockResolvedValue(undefined);

    globalRunRegistry.set('run-1', {
      isPlaceholder: false,
      outputProcessors: [],
      generateThreadTitle,
    } as unknown as RunRegistryEntry);

    const result = await runDurableFinishSideEffects({
      runId: 'run-1',
      initData: makeInitData({ threadId: 'thread-1', resourceId: 'resource-1', threadExists: true }),
      messageListState: makeMessageListState(),
    });
    await result.titleGeneration;

    expect(generateThreadTitle).toHaveBeenCalledTimes(1);
  });

  it('returns title generation for the workflow to manage after finishing', async () => {
    let resolveTitle: () => void;
    const titlePending = new Promise<void>(resolve => {
      resolveTitle = resolve;
    });
    const generateThreadTitle = vi.fn().mockReturnValue(titlePending);

    globalRunRegistry.set('run-1', {
      isPlaceholder: false,
      outputProcessors: [],
      generateThreadTitle,
    } as unknown as RunRegistryEntry);

    const finishResult = await runDurableFinishSideEffects({
      runId: 'run-1',
      initData: makeInitData({ threadId: 'thread-1', resourceId: 'resource-1', threadExists: true }),
      messageListState: makeMessageListState(),
    });
    let titleResolved = false;
    const managedTitleGeneration = finishResult.titleGeneration?.then(() => {
      titleResolved = true;
    });

    expect(generateThreadTitle).toHaveBeenCalledTimes(1);
    expect(titleResolved).toBe(false);

    resolveTitle!();
    await managedTitleGeneration;
    expect(titleResolved).toBe(true);
  });

  it('handles title generation failures without failing the durable run', async () => {
    const error = new Error('title generation failed');
    const generateThreadTitle = vi.fn().mockRejectedValue(error);
    const warn = vi.fn();

    globalRunRegistry.set('run-1', {
      isPlaceholder: false,
      outputProcessors: [],
      generateThreadTitle,
    } as unknown as RunRegistryEntry);

    const result = await runDurableFinishSideEffects({
      runId: 'run-1',
      initData: makeInitData({ threadId: 'thread-1', resourceId: 'resource-1', threadExists: true }),
      messageListState: makeMessageListState(),
      logger: { warn } as any,
    });
    await expect(result.titleGeneration).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith('[DurableAgent] Error generating thread title', {
      runId: 'run-1',
      error,
    });
  });

  it('deserializes into the run MessageList the stream is already holding', async () => {
    const existing = new MessageList({ threadId: 'thread-1', resourceId: 'resource-1' });

    globalRunRegistry.set('run-1', {
      isPlaceholder: false,
      outputProcessors: [],
      messageList: existing,
    } as unknown as RunRegistryEntry);

    await runDurableFinishSideEffects({
      runId: 'run-1',
      initData: makeInitData({ threadId: 'thread-1', resourceId: 'resource-1', threadExists: true }),
      messageListState: makeMessageListState(),
    });

    expect(globalRunRegistry.get('run-1')?.messageList).toBe(existing);
    expect(existing.get.all.db().length).toBeGreaterThan(0);
  });

  // A background task whose tool-call step ran in another process can only write its result to the
  // stored thread. The run's final save must carry that result, not its own stale placeholder.
  describe('background task finished in another process', () => {
    function stateWithRunningCall() {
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
                  toolCallId: 'call-1',
                  toolName: 'research',
                  args: { ms: 3000 },
                  result: 'Background task started',
                },
                providerMetadata: { mastra: { backgroundTask: { taskId: 'task-1', status: 'running' } } },
              },
            ],
          },
        },
        'response',
      );
      return list.serialize();
    }

    function savedResult(list: MessageList) {
      const part = list.get.all
        .db()
        .flatMap(message => message.content.parts ?? [])
        .find(p => p.type === 'tool-invocation' && p.toolInvocation.toolCallId === 'call-1') as any;
      return part.toolInvocation.result;
    }

    function setup(statusAtCall: (call: number) => string) {
      let saves = 0;
      const saved: unknown[] = [];
      const flushMessages = vi.fn(async (list: MessageList) => {
        saved.push(structuredClone(savedResult(list)));
        saves++;
      });
      const getTask = vi.fn(async () => {
        const status = statusAtCall(saves);
        return {
          id: 'task-1',
          runId: 'run-1',
          toolName: 'research',
          status,
          ...(status === 'completed' ? { result: { waitedMs: 3000 } } : {}),
        };
      });
      globalRunRegistry.set('run-1', {
        isPlaceholder: false,
        outputProcessors: [],
        backgroundTaskManager: { getTask },
        tools: { research: { id: 'research', execute: async () => ({}) } },
      } as unknown as RunRegistryEntry);
      resolveRuntimeDependencies.mockResolvedValue({ saveQueueManager: { flushMessages }, memory: {} });
      return { flushMessages, saved };
    }

    function finish() {
      return runDurableFinishSideEffects({
        runId: 'run-1',
        initData: makeInitData({ threadId: 'thread-1', resourceId: 'resource-1', threadExists: true }),
        messageListState: stateWithRunningCall(),
        mastra: { getLogger: () => undefined, getServer: () => undefined } as any,
      });
    }

    it('saves the result of a task that finished before the run ended', async () => {
      const { flushMessages, saved } = setup(() => 'completed');

      await finish();

      expect(flushMessages).toHaveBeenCalledTimes(1);
      expect(saved).toEqual([{ waitedMs: 3000 }]);
    });

    it('saves again with the result of a task that finished during the final save', async () => {
      const { flushMessages, saved } = setup(saves => (saves === 0 ? 'running' : 'completed'));

      const result = await finish();

      expect(flushMessages).toHaveBeenCalledTimes(2);
      expect(saved).toEqual(['Background task started', { waitedMs: 3000 }]);
      // The finish event reports what was saved, not the placeholder from before the late result.
      const finishedToolOutputs = (messages: any[] | undefined) =>
        (messages ?? [])
          .flatMap(message => (Array.isArray(message.content) ? message.content : []))
          .filter((part: any) => part.type === 'tool-result')
          .map((part: any) => part.output);
      expect(finishedToolOutputs(result.finishMessages?.nonUser)).toEqual([
        { type: 'json', value: { waitedMs: 3000 } },
      ]);
      expect(JSON.stringify(result.finishMessages?.all)).not.toContain('Background task started');
    });

    it('saves once when the task is still running', async () => {
      const { flushMessages, saved } = setup(() => 'running');

      await finish();

      expect(flushMessages).toHaveBeenCalledTimes(1);
      expect(saved).toEqual(['Background task started']);
    });
  });

  // A recovered run or remote worker has no live registry config, only the JSON Schema
  // and options persisted in the workflow input.
  describe('structured output on a recovered run (persisted config only)', () => {
    const jsonSchema = {
      type: 'object',
      properties: { name: { type: 'string' }, age: { type: 'number' } },
      required: ['name', 'age'],
      additionalProperties: false,
    };

    async function finishRecovered({
      text,
      finishReason = 'stop',
      structuredOutput = {},
    }: {
      text: string;
      finishReason?: string;
      structuredOutput?: Record<string, unknown>;
    }) {
      let flushed: MessageList | undefined;
      const flushMessages = vi.fn(async (list: MessageList) => {
        flushed = list;
      });
      resolveRuntimeDependencies.mockResolvedValue({
        saveQueueManager: { flushMessages },
        memory: { createThread: vi.fn() },
      });

      const list = new MessageList({ threadId: 'thread-1', resourceId: 'resource-1' });
      list.add({ role: 'user', content: 'who is it?' }, 'user');
      list.add({ role: 'assistant', content: text }, 'response');

      await runDurableFinishSideEffects({
        runId: 'run-1',
        initData: {
          ...makeInitData({ threadId: 'thread-1', resourceId: 'resource-1', threadExists: true }),
          options: { structuredOutput: { schema: jsonSchema, ...structuredOutput } },
        } as unknown as DurableAgenticWorkflowInput,
        messageListState: list.serialize(),
        mastra: { getLogger: () => undefined } as any,
        outputResult: { text, finishReason } as any,
      });

      expect(globalRunRegistry.get('run-1')?.structuredOutput).toBeUndefined();
      expect(flushMessages).toHaveBeenCalledTimes(1);
      return flushed!.get.response.db().findLast(m => m.role === 'assistant')?.content.metadata?.structuredOutput;
    }

    it('validates with the persisted JSON Schema', async () => {
      await expect(finishRecovered({ text: JSON.stringify({ name: 'Alice', age: 30 }) })).resolves.toEqual({
        name: 'Alice',
        age: 30,
      });
    });

    it('saves nothing when validation fails without a fallback', async () => {
      await expect(finishRecovered({ text: JSON.stringify({ name: 'Alice' }) })).resolves.toBeUndefined();
    });

    it('saves the persisted fallbackValue when errorStrategy is fallback', async () => {
      await expect(
        finishRecovered({
          text: JSON.stringify({ name: 'Alice' }),
          structuredOutput: { errorStrategy: 'fallback', fallbackValue: { name: 'Fallback', age: 1 } },
        }),
      ).resolves.toEqual({ name: 'Fallback', age: 1 });
    });

    it.each(['length', 'content-filter'])('does not validate truncated output (%s)', async finishReason => {
      await expect(
        finishRecovered({ text: JSON.stringify({ name: 'Alice', age: 30 }), finishReason }),
      ).resolves.toBeUndefined();
    });
  });

  // Observational memory saves the turn from its output processor and the finish-step
  // flush is skipped, so the object must already be on the message when processors run.
  it('attaches structured output before output processors run (observational memory)', async () => {
    let seenByProcessor: unknown;
    const flushMessages = vi.fn();
    globalRunRegistry.set('run-1', {
      isPlaceholder: false,
      outputProcessors: [
        {
          id: 'om-like',
          processOutputResult: async ({ messages }: { messages: any[] }) => {
            seenByProcessor = messages.findLast(m => m.role === 'assistant')?.content.metadata?.structuredOutput;
            return messages;
          },
        },
      ],
      saveQueueManager: { flushMessages },
      memory: { createThread: vi.fn() },
    } as unknown as RunRegistryEntry);

    const text = JSON.stringify({ name: 'Alice', age: 30 });
    const list = new MessageList({ threadId: 'thread-1', resourceId: 'resource-1' });
    list.add({ role: 'user', content: 'who is it?' }, 'user');
    list.add({ role: 'assistant', content: text }, 'response');

    await runDurableFinishSideEffects({
      runId: 'run-1',
      initData: {
        ...makeInitData({
          threadId: 'thread-1',
          resourceId: 'resource-1',
          threadExists: true,
          observationalMemory: true,
        }),
        options: {
          structuredOutput: {
            schema: {
              type: 'object',
              properties: { name: { type: 'string' }, age: { type: 'number' } },
              required: ['name', 'age'],
            },
          },
        },
      } as unknown as DurableAgenticWorkflowInput,
      messageListState: list.serialize(),
      outputResult: { text, finishReason: 'stop' } as any,
    });

    expect(seenByProcessor).toEqual({ name: 'Alice', age: 30 });
    expect(flushMessages).not.toHaveBeenCalled();
  });

  describe('when the final output processor fails', () => {
    async function finishWithFailingProcessor({
      structuredOutput,
      trailingCompletionCheck,
    }: {
      structuredOutput?: boolean;
      trailingCompletionCheck?: boolean;
    }) {
      let flushed: MessageList | undefined;
      const flushMessages = vi.fn(async (list: MessageList) => {
        flushed = list;
      });
      globalRunRegistry.set('run-1', {
        isPlaceholder: false,
        outputProcessors: [
          {
            id: 'guard',
            processOutputResult: async () => {
              throw new Error('guard backend down');
            },
          },
        ],
        saveQueueManager: { flushMessages },
        memory: { createThread: vi.fn() },
      } as unknown as RunRegistryEntry);

      const answer = JSON.stringify({ name: 'Alice', age: 30 });
      const list = new MessageList({ threadId: 'thread-1', resourceId: 'resource-1' });
      list.add({ role: 'user', content: 'who is it?' }, 'user');
      list.add(
        {
          id: 'reply',
          role: 'assistant',
          createdAt: new Date(),
          content: {
            format: 2,
            parts: [
              { type: 'step-start' },
              {
                type: 'tool-invocation',
                toolInvocation: { state: 'result', toolCallId: 'c1', toolName: 'lookup', args: {}, result: 'found' },
              },
              { type: 'step-start' },
              { type: 'text', text: answer },
            ],
          },
        } as any,
        'response',
      );
      if (trailingCompletionCheck) {
        list.add(
          {
            id: 'check',
            role: 'assistant',
            createdAt: new Date(),
            content: {
              format: 2,
              parts: [{ type: 'text', text: 'completion feedback' }],
              metadata: { completionResult: { passed: true } },
            },
          } as any,
          'response',
        );
      }

      await expect(
        runDurableFinishSideEffects({
          runId: 'run-1',
          initData: {
            ...makeInitData({ threadId: 'thread-1', resourceId: 'resource-1', threadExists: true }),
            ...(structuredOutput
              ? {
                  options: {
                    structuredOutput: {
                      schema: { type: 'object', properties: { name: { type: 'string' }, age: { type: 'number' } } },
                    },
                  },
                }
              : {}),
          } as unknown as DurableAgenticWorkflowInput,
          messageListState: list.serialize(),
          outputResult: { text: answer, finishReason: 'stop' } as any,
        }),
      ).rejects.toThrow();
      expect(flushMessages).toHaveBeenCalledTimes(1);
      return flushed!.get.response.db();
    }

    it('drops the rejected answer, not a trailing completion-check message', async () => {
      const saved = await finishWithFailingProcessor({ trailingCompletionCheck: true });
      const reply = saved.find(m => m.id === 'reply')!;
      expect(reply.content.parts.map(p => p.type)).toEqual(['step-start', 'tool-invocation', 'step-start']);
      expect(saved.find(m => m.id === 'check')?.content.parts).toEqual([
        expect.objectContaining({ type: 'text', text: 'completion feedback' }),
      ]);
    });

    it('drops the rejected structured output with the answer', async () => {
      const saved = await finishWithFailingProcessor({ structuredOutput: true });
      const reply = saved.find(m => m.id === 'reply')!;
      expect(reply.content.parts.some(p => p.type === 'tool-invocation')).toBe(true);
      expect(reply.content.metadata?.structuredOutput).toBeUndefined();
    });
  });

  it('restores MastraMemory for output processors when the snapshot dropped it (#26147)', async () => {
    let seen: any;
    globalRunRegistry.set('run-1', {
      isPlaceholder: false,
      outputProcessors: [
        {
          id: 'probe',
          processOutputResult: ({ messages, requestContext }: any) => {
            seen = requestContext?.get('MastraMemory');
            return messages;
          },
        },
      ],
      saveQueueManager: { flushMessages: vi.fn() },
      memory: { createThread: vi.fn() },
    } as unknown as RunRegistryEntry);

    await runDurableFinishSideEffects({
      runId: 'run-1',
      initData: makeInitData({
        threadId: 'thread-1',
        resourceId: 'resource-1',
        threadExists: true,
        memoryConfig: { readOnly: true },
      }),
      messageListState: makeMessageListState(),
      mastra: { getLogger: () => undefined, getServer: () => undefined } as any,
    });

    expect(seen?.memoryConfig?.readOnly).toBe(true);
    expect(seen?.thread?.id).toBe('thread-1');
  });
});

describe('generateDurableThreadTitle', () => {
  it('does not re-create a thread that no longer exists when the title is ready', async () => {
    const createThread = vi.fn();
    const updateThread = vi.fn();
    const memory = {
      getThreadById: vi.fn().mockResolvedValue(null),
      getMergedThreadConfig: () => ({ generateTitle: true }),
      createThread,
      updateThread,
    };
    const agent = {
      resolveTitleGenerationConfig: () => ({ shouldGenerate: true }),
      filterUiMessagesByThread: (_list: unknown, _threadId: string, messages: unknown[]) => messages,
      getMostRecentUserMessage: (messages: any[]) => messages.find(m => m.role === 'user'),
      genTitle: vi.fn().mockResolvedValue('Late title'),
      __getLogger: () => ({ debug: vi.fn() }),
    };

    const title = await generateDurableThreadTitle({
      agent: agent as any,
      memory: memory as any,
      threadId: 'thread-1',
      resourceId: 'resource-1',
      messageListState: makeMessageListState(),
    } as any);

    expect(agent.genTitle).toHaveBeenCalledTimes(1);
    expect(title).toBeUndefined();
    expect(createThread).not.toHaveBeenCalled();
    expect(updateThread).not.toHaveBeenCalled();
  });
});
