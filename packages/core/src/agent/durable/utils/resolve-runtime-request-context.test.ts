import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { Mastra } from '../../../mastra';
import type { OutputProcessor } from '../../../processors';
import { ProcessorState } from '../../../processors/runner';
import { MASTRA_AUTH_TOKEN_KEY, MASTRA_SCOPES_KEY, RequestContext } from '../../../request-context';
import { Agent } from '../../agent';
import { MessageList } from '../../message-list';
import { getRunAgentScopes } from '../../scopes';
import { DURABLE_CONTEXT_SEGMENT_KEY, globalRunRegistry } from '../run-registry';
import { DurableProcessorRebuildError, rebuildRunToolsFromMastra, resolveRuntimeDependencies } from './resolve-runtime';

/**
 * Regression coverage for #20210: when a durable run is rehydrated on a
 * cross-process worker (e.g. an Inngest step delegating to a subagent), the
 * step input carries no `requestContextEntries` snapshot. The rebuild must fall
 * back to the run-level RequestContext instead of resolving tools with an empty
 * one, otherwise request-scoped configuration is silently dropped.
 */
function makeMastra(agent: unknown) {
  return { getAgentById: () => agent } as any;
}

function makeAgent() {
  return {
    getToolsForExecution: vi.fn().mockResolvedValue({}),
    getMemory: vi.fn().mockResolvedValue(undefined),
    getWorkspace: vi.fn().mockResolvedValue(undefined),
  };
}

describe('rebuildRunToolsFromMastra request context', () => {
  it.each(['empty', 'placeholder', 'authoritative'] as const)(
    'shares the winning processor pipeline during concurrent %s hydration',
    async registryState => {
      const runId = `concurrent-hydration-${registryState}`;
      const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const bothStarted = Promise.withResolvers<void>();
      const pipelines = [[{ id: 'first' }], [{ id: 'second' }]];
      const contexts: RequestContext[] = [];
      const agent = {
        ...makeAgent(),
        getToolsForExecution: vi.fn().mockResolvedValue({ rebuilt: {} }),
        __listOutputProcessors: vi.fn().mockImplementation(async (requestContext: RequestContext) => {
          const index = agent.__listOutputProcessors.mock.calls.length - 1;
          contexts[index] = requestContext;
          requestContext.set('hydration', index);
          if (index === 1) bothStarted.resolve();
          await gates[index]!.promise;
          return pipelines[index];
        }),
      };
      const snapshot = {};
      if (registryState === 'placeholder') {
        globalRunRegistry.set(runId, { isPlaceholder: true, tools: {} } as any);
      }
      // Sibling steps of one run share the same Mastra instance. Steps of one segment share one build,
      // so these come from two segments, which build separately.
      const mastra = makeMastra(agent);
      const rebuild = (segment: string) =>
        rebuildRunToolsFromMastra({
          mastra,
          runId,
          agentId: 'agent-1',
          state: {} as any,
          requestContext: new RequestContext([[DURABLE_CONTEXT_SEGMENT_KEY, segment]]),
          rehydrateProcessors: true,
        });
      const firstCall = rebuild('segment-1');
      const secondCall = rebuild('segment-2');
      try {
        // Two segments build separately; if they were to share one build the second never starts.
        await Promise.race([
          bothStarted.promise,
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('the second build never started: the two segments shared one')), 5000),
          ),
        ]);
        if (registryState === 'authoritative') {
          globalRunRegistry.set(runId, { model: {}, tools: snapshot } as any);
        }
        gates[0]!.resolve();
        const first = await firstCall;
        const published = globalRunRegistry.get(runId)!;
        const state = new ProcessorState();
        state.customState.processedChunks = 1;
        published.processorStates!.set('first', state);
        gates[1]!.resolve();
        const second = await secondCall;

        expect(globalRunRegistry.get(runId)).toBe(published);
        expect(first?.outputProcessors).toBe(pipelines[0]);
        expect(second?.outputProcessors).toBe(first?.outputProcessors);
        expect(second?.processorStates).toBe(first?.processorStates);
        expect(second?.processorStates).toBe(published.processorStates);
        expect(second?.processorStates?.get('first')).toBe(state);
        expect(state.customState.processedChunks).toBe(1);
        expect(published.requestContext).toBe(contexts[0]);
        expect(published.requestContext?.get('hydration')).toBe(0);
        if (registryState === 'authoritative') {
          expect(published.tools).toBe(snapshot);
          expect(published.tools).toEqual({});
        }
      } finally {
        gates.forEach(gate => gate.resolve());
        await Promise.allSettled([firstCall, secondCall]);
        globalRunRegistry.delete(runId);
      }
    },
  );

  it('retains the missing-agent fallback when processor hydration is requested', async () => {
    const runId = 'missing-agent-rebuild';
    const getAgentById = vi.fn().mockImplementation(() => {
      throw new Error('Agent with id missing-agent not found');
    });

    await expect(
      rebuildRunToolsFromMastra({
        mastra: { getAgentById } as any,
        runId,
        agentId: 'missing-agent',
        state: {} as any,
        rehydrateProcessors: true,
      }),
    ).resolves.toBeUndefined();
    expect(getAgentById).toHaveBeenCalledWith('missing-agent');
    expect(globalRunRegistry.has(runId)).toBe(false);
  });

  it('rebuilds the save queue without resolving processors for persistence-only callers', async () => {
    const runId = 'persistence-only-rebuild';
    const memory = {};
    const listOutputProcessors = vi.fn().mockRejectedValue(new Error('must not resolve processors'));
    const agent = {
      ...makeAgent(),
      getMemory: vi.fn().mockResolvedValue(memory),
      __listOutputProcessors: listOutputProcessors,
    };

    try {
      const rebuilt = await rebuildRunToolsFromMastra({
        mastra: makeMastra(agent),
        runId,
        agentId: 'agent-1',
        state: {} as any,
      });

      expect(rebuilt?.saveQueueManager).toBeDefined();
      expect(rebuilt?.memory).toBe(memory);
      expect(listOutputProcessors).not.toHaveBeenCalled();
      expect(globalRunRegistry.get(runId)?.outputProcessors).toBeUndefined();
      expect(globalRunRegistry.get(runId)?.errorProcessors).toBeUndefined();
    } finally {
      globalRunRegistry.delete(runId);
    }
  });

  it.each(['persistence-only', 'live-pipeline'] as const)(
    'keeps runtime resolution failures non-fatal for a %s rebuild',
    async registryState => {
      const runId = `resolution-failure-${registryState}`;
      const agent = makeAgent();
      agent.getWorkspace.mockRejectedValue(new Error('workspace resolution failed'));
      const outputProcessors: [] = [];
      const processorStates = new Map();
      if (registryState === 'live-pipeline') {
        globalRunRegistry.set(runId, { tools: {}, outputProcessors, processorStates } as any);
      }

      try {
        await expect(
          rebuildRunToolsFromMastra({
            mastra: makeMastra(agent),
            runId,
            agentId: 'agent-1',
            state: {} as any,
            rehydrateProcessors: registryState === 'live-pipeline',
          }),
        ).resolves.toBeUndefined();
        if (registryState === 'live-pipeline') {
          expect(globalRunRegistry.get(runId)?.outputProcessors).toBe(outputProcessors);
          expect(globalRunRegistry.get(runId)?.processorStates).toBe(processorStates);
        }
      } finally {
        globalRunRegistry.delete(runId);
      }
    },
  );

  it('falls back to the run-level context when the step input has no snapshot', async () => {
    const agent = makeAgent();
    const requestContext: RequestContext = new RequestContext([['tenantId', 'acme'] as const]);

    await rebuildRunToolsFromMastra({
      mastra: makeMastra(agent),
      runId: 'run-1',
      agentId: 'agent-1',
      state: {} as any,
      requestContext,
    });

    const used = agent.getToolsForExecution.mock.calls[0]![0].requestContext;
    expect(used.get('tenantId')).toBe('acme');
  });

  it('prefers the step input snapshot when present', async () => {
    const agent = makeAgent();

    await rebuildRunToolsFromMastra({
      mastra: makeMastra(agent),
      runId: 'run-1',
      agentId: 'agent-1',
      state: {} as any,
      requestContextEntries: { tenantId: 'from-snapshot' },
      requestContext: new RequestContext([['tenantId', 'from-run'] as const]),
    });

    const used = agent.getToolsForExecution.mock.calls[0]![0].requestContext;
    expect(used.get('tenantId')).toBe('from-snapshot');
  });

  it('carries the live auth token over the snapshot, which never persists it', async () => {
    const agent = makeAgent();

    const runLevel: RequestContext = new RequestContext<unknown>([['tenantId', 'from-run'] as const]);
    runLevel.setRaw(MASTRA_AUTH_TOKEN_KEY, 'live-bearer-token');

    await rebuildRunToolsFromMastra({
      mastra: makeMastra(agent),
      runId: 'run-1',
      agentId: 'agent-1',
      state: {} as any,
      // The snapshot deliberately excludes the token (see preparation.ts).
      requestContextEntries: { tenantId: 'from-snapshot' },
      requestContext: runLevel,
    });

    const used = agent.getToolsForExecution.mock.calls[0]![0].requestContext;
    expect(used.get('tenantId')).toBe('from-snapshot');
    expect(used.getRaw(MASTRA_AUTH_TOKEN_KEY)).toBe('live-bearer-token');
  });

  it('drops a stale token from a legacy snapshot when no live token exists', async () => {
    const agent = makeAgent();

    await rebuildRunToolsFromMastra({
      mastra: makeMastra(agent),
      runId: 'run-1',
      agentId: 'agent-1',
      state: {} as any,
      // Legacy snapshot written before the token was excluded from persistence.
      requestContextEntries: { tenantId: 'from-snapshot', [MASTRA_AUTH_TOKEN_KEY]: 'stale-bearer-token' },
      requestContext: new RequestContext([['tenantId', 'from-run'] as const]),
    });

    const used = agent.getToolsForExecution.mock.calls[0]![0].requestContext;
    expect(used.get('tenantId')).toBe('from-snapshot');
    expect(used.getRaw(MASTRA_AUTH_TOKEN_KEY)).toBeUndefined();
  });
});

describe('a model step whose rebuild failed on a process new to the run', () => {
  // With its output processors lost, the step would publish what they exist to hide, so it fails. Whether
  // defaultOptions return any depends on the scopes the run was granted, so they resolve with those.
  it("fails when defaultOptions give the run's scopes an output processor", async () => {
    const redact: OutputProcessor = { id: 'redact', processOutputResult: ({ messages }) => messages };
    const agent = new Agent({
      id: 'scoped-output-agent',
      name: 'scoped-output-agent',
      instructions: 'Answer.',
      model: new MockLanguageModelV2(),
      tools: () => {
        throw new Error('tool source down');
      },
      defaultOptions: ({ requestContext }) => ({
        outputProcessors: getRunAgentScopes(requestContext).includes('org:a') ? [redact] : [],
      }),
    });
    const mastra = new Mastra({ agents: { agent }, logger: false });

    try {
      await expect(
        resolveRuntimeDependencies({
          mastra,
          runId: 'scoped-run',
          agentId: 'scoped-output-agent',
          input: {
            messageListState: new MessageList().serialize(),
            state: { scopeGrant: { version: 1, scopes: ['org:a'] } },
            options: { optionSources: { outputProcessors: 'defaults' } },
            modelConfig: { provider: 'mock', modelId: 'mock' },
            requestContextEntries: { [MASTRA_SCOPES_KEY]: ['org:a'] },
          } as any,
        }),
      ).rejects.toBeInstanceOf(DurableProcessorRebuildError);
    } finally {
      globalRunRegistry.delete('scoped-run');
    }
  });
});
