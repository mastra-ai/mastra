import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AgentController } from '../../../../agent-controller/agent-controller';
import { Mastra } from '../../../../mastra';
import { MockMemory } from '../../../../memory/mock';
import { RequestContext } from '../../../../request-context';
import { InMemoryStore } from '../../../../storage';
import { createTool } from '../../../../tools';
import { PUBSUB_SYMBOL } from '../../../../workflows/constants';
import { Agent } from '../../../agent';
import { DURABLE_CONTEXT_SEGMENT_KEY, globalRunRegistry } from '../../run-registry';
import { createDurableToolCallStep } from './tool-call';

vi.mock('../../stream-adapter', () => ({
  emitChunkEvent: vi.fn().mockResolvedValue(undefined),
  emitSuspendedEvent: vi.fn().mockResolvedValue(undefined),
}));

const runId = 'segment-rebuild';

afterEach(() => {
  globalRunRegistry.delete(runId);
});

describe('durable tool call in a newer run segment', () => {
  it.each(['the step that rebuilt them', 'a later step in the same segment', 'a processor fallback'] as const)(
    'sees the delegation bail flag set by a tool rebuilt for the segment, in %s',
    async when => {
      const built: unknown[] = [];
      const agent = new Agent({
        id: 'delegator',
        name: 'delegator',
        instructions: 'Delegate.',
        model: 'openai/gpt-4o-mini',
        tools: ({ requestContext }) => {
          built.push((requestContext.get('mastra__user') as { id?: string } | undefined)?.id);
          return {
            lookup: createTool({
              id: 'lookup',
              description: 'Does not bail',
              inputSchema: z.object({}),
              execute: async () => ({ ok: true }),
            }),
            delegate: createTool({
              id: 'delegate',
              description: 'Bails out of the delegation',
              inputSchema: z.object({}),
              execute: async () => {
                requestContext.set('__mastra_delegationBailed', true);
                return { ok: true };
              },
            }),
          };
        },
      });
      const mastra = new Mastra({ agents: { delegator: agent }, logger: false });
      const staleExecute = vi.fn();
      globalRunRegistry.set(runId, {
        tools: {
          lookup: { id: 'lookup', execute: staleExecute },
          delegate: { id: 'delegate', execute: staleExecute },
        },
        model: { modelId: 'gpt-4o-mini', provider: 'openai' },
        toolsSegment: 'segment-1',
        // What a hydrated entry has, so the step's cross-process fallback rebuild stays out of it.
        saveQueueManager: { flushMessages: vi.fn().mockResolvedValue(undefined) },
        outputProcessors: [],
        processorStates: new Map(),
      } as any);

      // Each step gets its own request context, as the evented engine rehydrates one per step.
      const runStep = (toolName: string, toolCallId: string) =>
        (createDurableToolCallStep() as any).execute({
          getState: async () => ({}),
          inputData: { toolCallId, toolName, args: {} },
          suspend: vi.fn(),
          requestContext: new RequestContext([
            ['mastra__user', { id: 'resumer' }],
            [DURABLE_CONTEXT_SEGMENT_KEY, 'segment-2'],
          ]),
          getInitData: () => ({
            runId,
            agentId: 'delegator',
            options: {},
            // The snapshot from the starting request, so the rebuild gets a context of its own.
            requestContextEntries: { tenant: 'acme', mastra__user: { id: 'starter' } },
            state: { threadId: 'thread-1', resourceId: 'user-1' },
          }),
          mastra,
          [PUBSUB_SYMBOL]: { publish: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn(), flush: vi.fn() },
        });

      if (when !== 'the step that rebuilt them') {
        const first = await runStep('lookup', 'call-1');
        expect(first.error).toBeUndefined();
        expect(first.delegationBailed).toBeUndefined();
      }
      if (when === 'a processor fallback') {
        // The worker has the current tool but needs to restore its processor state.
        globalRunRegistry.get(runId)!.processorStates = undefined;
      }
      const result = await runStep('delegate', 'call-2');

      expect(staleExecute).not.toHaveBeenCalled();
      expect(built).toEqual(when === 'a processor fallback' ? ['resumer', 'resumer'] : ['resumer']);
      expect(result.error).toBeUndefined();
      expect(result.delegationBailed).toBe(true);
    },
  );
});

describe('durable tool call that rebuilds tools in the cross-process fallback', () => {
  it('sees the delegation bail flag set by the rebuilt tools in a later step', async () => {
    const agent = new Agent({
      id: 'delegator',
      name: 'delegator',
      instructions: 'Delegate.',
      model: 'openai/gpt-4o-mini',
      tools: ({ requestContext }) => ({
        lookup: createTool({
          id: 'lookup',
          description: 'Does not bail',
          inputSchema: z.object({}),
          execute: async () => ({ ok: true }),
        }),
        delegate: createTool({
          id: 'delegate',
          description: 'Bails out of the delegation',
          inputSchema: z.object({}),
          execute: async () => {
            requestContext.set('__mastra_delegationBailed', true);
            return { ok: true };
          },
        }),
      }),
    });
    const mastra = new Mastra({ agents: { delegator: agent }, logger: false });
    // A placeholder entry that already holds a live context, as the Inngest adapter seeds on resume.
    globalRunRegistry.set(runId, {
      isPlaceholder: true,
      requestContext: new RequestContext([['mastra__user', { id: 'resumer' }]]),
      model: { modelId: 'gpt-4o-mini', provider: 'openai' },
    } as any);

    const runStep = (toolName: string, toolCallId: string) =>
      (createDurableToolCallStep() as any).execute({
        getState: async () => ({}),
        inputData: { toolCallId, toolName, args: {} },
        suspend: vi.fn(),
        requestContext: new RequestContext([
          ['mastra__user', { id: 'resumer' }],
          [DURABLE_CONTEXT_SEGMENT_KEY, 'segment-2'],
        ]),
        getInitData: () => ({
          runId,
          agentId: 'delegator',
          options: {},
          requestContextEntries: { tenant: 'acme', mastra__user: { id: 'starter' } },
          state: {},
        }),
        mastra,
        [PUBSUB_SYMBOL]: { publish: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn(), flush: vi.fn() },
      });

    const first = await runStep('lookup', 'call-1');
    expect(first.error).toBeUndefined();
    const result = await runStep('delegate', 'call-2');

    expect(result.error).toBeUndefined();
    expect(result.delegationBailed).toBe(true);
  });
});

describe('durable tool call in a newer run segment on a controller worker', () => {
  it("keeps the controller's toolset tools when it rebuilds the run's tools", async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const agent = new Agent({ id: 'agent', name: 'Agent', instructions: 'Help.', model: 'openai/gpt-4o-mini', memory });
    const controller = new AgentController({
      id: 'controller',
      storage,
      agent,
      // Auto-approve keeps this about the toolset rebuild: the worker applies the session's approval policy.
      initialState: { yolo: true },
      modes: [{ id: 'build', name: 'Build', default: true, defaultModelId: 'openai/gpt-4o-mini' }],
    });
    const mastra = new Mastra({ agents: { agent }, agentControllers: { controller }, storage, logger: false });
    try {
      await memory.createThread({ threadId: 'thread', resourceId: 'resource' });
      const staleExecute = vi.fn();
      globalRunRegistry.set(runId, {
        tools: { task_write: { id: 'task_write', execute: staleExecute } },
        model: { modelId: 'gpt-4o-mini', provider: 'openai' },
        toolsSegment: 'segment-1',
        saveQueueManager: { flushMessages: vi.fn().mockResolvedValue(undefined) },
        outputProcessors: [],
        processorStates: new Map(),
      } as any);
      // A step of the next segment, on a worker that restores the controller's request context.
      const requestContext = await controller.__restoreWorkerRequestContext(
        new RequestContext([[DURABLE_CONTEXT_SEGMENT_KEY, 'segment-2']]),
        {
          controllerId: controller.id,
          agentId: agent.id,
          sessionId: 'session',
          ownerId: 'owner',
          resourceId: 'resource',
          threadId: 'thread',
          modeId: 'build',
        },
        new AbortController().signal,
        runId,
      );

      const result = await (createDurableToolCallStep() as any).execute({
        getState: async () => ({}),
        inputData: { toolCallId: 'call-1', toolName: 'task_write', args: { tasks: [] } },
        suspend: vi.fn(),
        requestContext,
        getInitData: () => ({
          runId,
          agentId: agent.id,
          options: { toolsetToolNames: ['task_write'] },
          requestContextEntries: { controller: { controllerId: controller.id } },
          state: { threadId: 'thread', resourceId: 'resource' },
        }),
        mastra,
        [PUBSUB_SYMBOL]: { publish: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn(), flush: vi.fn() },
      });

      expect(staleExecute).not.toHaveBeenCalled();
      expect(result.error).toBeUndefined();
      expect(Object.keys(globalRunRegistry.get(runId)?.baseTools ?? {})).toContain('task_write');
    } finally {
      await mastra.shutdown();
    }
  });
});
