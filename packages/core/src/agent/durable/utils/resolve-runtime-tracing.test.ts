/**
 * Tracing a cold rebuild must never fail it or change its outcome. A broken exporter or tracing bridge
 * can throw when the `agent:restore-runtime` span ends or when its context is entered, and when tool
 * assembly creates or ends its `agent:prepare-tools` span under it. The rebuild
 * must then still return the runtime, write it back to the run registry, and fail only with its own
 * errors.
 *
 * The rebuild, the agent and Mastra are real. The span is a stand-in whose methods throw, which no
 * working tracer would do on demand.
 */
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Mastra } from '../../../mastra';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { MessageList } from '../../message-list';
import { getRunRegistryEntry, globalRunRegistry } from '../run-registry';
import { DurableAgentNotFoundError, rebuildRunToolsFromMastra, resolveRuntimeDependencies } from './resolve-runtime';
import type { RestoreRuntimeTrace } from './resolve-runtime';
import { serializeDurableOptions, serializeToolsetToolNames } from './serialize-state';

const RUN_ID = 'run-restore-tracing';

/** Counts tool assemblies: the agent's `tools` callback runs once per assembly. */
let toolAssemblies = 0;

const toolsError = new Error('tool source down');

function setup({ failTools = false } = {}) {
  const agent = new Agent({
    id: 'tracing-agent',
    name: 'tracing-agent',
    instructions: 'test',
    model: new MockLanguageModelV2(),
    tools: () => {
      toolAssemblies++;
      if (failTools) throw toolsError;
      return {
        lookup: createTool({
          id: 'lookup',
          description: 'Look something up',
          inputSchema: z.object({}),
          execute: async () => ({ ok: true }),
        }),
      };
    },
  });
  const mastra = new Mastra({ agents: { agent }, logger: false });
  toolAssemblies = 0;
  return mastra;
}

const tracingError = new Error('exporter down');

/**
 * How the span's context bridge misbehaves: it throws before running the work, rejects while the work
 * it started is still running, or rejects first and runs the work later.
 */
type Bridge = 'throws' | 'rejects-after-start' | 'runs-late';

const bridges: Record<Bridge, (fn: () => Promise<unknown>) => Promise<unknown>> = {
  throws: () => {
    throw tracingError;
  },
  'rejects-after-start': fn => {
    void fn().catch(() => {});
    return Promise.reject(tracingError);
  },
  'runs-late': fn => {
    setTimeout(() => void fn().catch(() => {}), 0);
    return Promise.reject(tracingError);
  },
};

/**
 * How the `agent:prepare-tools` span, created under the restore span by tool assembly, misbehaves: its
 * creation throws, or its `end` and `error` do.
 */
type PrepareSpan = 'ends-normally' | 'create-throws' | 'end-throws';

const prepareSpans: Record<PrepareSpan, () => unknown> = {
  'ends-normally': () => ({ end: () => {}, error: () => {}, update: () => {} }),
  'create-throws': () => {
    throw tracingError;
  },
  'end-throws': () => ({
    end: () => {
      throw tracingError;
    },
    error: () => {
      throw tracingError;
    },
    update: () => {},
  }),
};

/** A parent whose child span throws from `end` and `error`, and optionally has a misbehaving context bridge. */
function throwingTrace(
  options: { context?: Bridge; prepareSpan?: PrepareSpan } = {},
): RestoreRuntimeTrace & { ends: number } {
  const trace = {
    caller: 'model-step' as const,
    ends: 0,
    parent: () =>
      ({
        createChildSpan: () => ({
          createChildSpan: prepareSpans[options.prepareSpan ?? 'ends-normally'],
          end: () => {
            trace.ends++;
            throw tracingError;
          },
          error: () => {
            trace.ends++;
            throw tracingError;
          },
          ...(options.context ? { executeInContext: bridges[options.context] } : {}),
        }),
      }) as any,
  };
  return trace;
}

const input = (agentId = 'tracing-agent') => ({
  mastra: undefined as unknown as Mastra,
  runId: RUN_ID,
  agentId,
  input: {
    messageListState: new MessageList().serialize(),
    state: { threadId: undefined, resourceId: undefined },
    options: {},
    modelConfig: { provider: 'mock', modelId: 'mock' },
  } as any,
});

afterEach(() => {
  globalRunRegistry.delete(RUN_ID);
});

describe('tracing never changes a cold rebuild', () => {
  it.each([
    { label: 'the span throws when it ends', context: undefined },
    { label: 'entering the span context throws too', context: 'throws' as const },
    { label: 'the context bridge rejects while the work runs', context: 'rejects-after-start' as const },
    { label: 'the context bridge rejects and runs the work later', context: 'runs-late' as const },
  ])('a model-step rebuild still returns its runtime and writes it back when $label', async ({ context }) => {
    const mastra = setup();
    const trace = throwingTrace({ context });

    const resolved = await resolveRuntimeDependencies({ ...input(), mastra, restoreTrace: trace });
    // Let a bridge that runs the work late do so before counting.
    await new Promise(resolve => setTimeout(resolve, 10));

    // Each phase's work ran once, whatever the bridge did.
    expect(toolAssemblies).toBe(1);
    expect(trace.ends).toBe(1);
    expect(Object.keys(resolved.tools)).toContain('lookup');
    const entry = getRunRegistryEntry(RUN_ID, mastra);
    expect(entry?.isPlaceholder).toBe(false);
    expect(entry?.model).toBe(resolved.model);
    expect(Object.keys(entry?.tools ?? {})).toContain('lookup');
  });

  it.each([
    { label: 'creating the tool preparation span throws', prepareSpan: 'create-throws' as const },
    { label: 'the tool preparation span throws when it ends', prepareSpan: 'end-throws' as const },
  ])('a model-step rebuild still returns its runtime and writes it back when $label', async ({ prepareSpan }) => {
    const mastra = setup();
    const trace = throwingTrace({ prepareSpan });

    const resolved = await resolveRuntimeDependencies({ ...input(), mastra, restoreTrace: trace });

    expect(toolAssemblies).toBe(1);
    expect(Object.keys(resolved.tools)).toContain('lookup');
    const entry = getRunRegistryEntry(RUN_ID, mastra);
    expect(entry?.isPlaceholder).toBe(false);
    expect(Object.keys(entry?.tools ?? {})).toContain('lookup');
  });

  it('a tool-step rebuild whose tool assembly fails reports that error when the preparation span throws as it records it', async () => {
    const mastra = setup({ failTools: true });
    const trace = throwingTrace({ prepareSpan: 'end-throws' });

    const rebuilding = rebuildRunToolsFromMastra({
      mastra,
      runId: RUN_ID,
      agentId: 'tracing-agent',
      state: { threadId: undefined, resourceId: undefined } as any,
      options: {} as any,
      rehydrateProcessors: true,
      restoreTrace: { ...trace, caller: 'tool-step' },
    });

    await expect(rebuilding).rejects.toMatchObject({ name: 'DurableProcessorRebuildError', cause: toolsError });
    expect(toolAssemblies).toBe(1);
  });

  it.each(['model-step', 'tool-step'] as const)(
    'a %s rebuild that cannot restore a call-time toolset records it as a failed tools phase',
    async caller => {
      const mastra = setup();
      let recorded: { error?: any; metadata?: any } | undefined;
      const trace: RestoreRuntimeTrace = {
        caller,
        parent: () =>
          ({
            createChildSpan: () => ({
              createChildSpan: prepareSpans['ends-normally'],
              end: () => {},
              error: (args: { error?: unknown; metadata?: unknown }) => {
                recorded = args;
              },
            }),
          }) as any,
      };
      // A toolset tool only the calling process had, which this worker cannot rebuild.
      const shout = createTool({
        id: 'shout',
        description: 'Shout',
        inputSchema: z.object({}),
        execute: async () => 1,
      });
      const options = JSON.parse(
        JSON.stringify(serializeDurableOptions({ toolsetToolNames: serializeToolsetToolNames({ extra: { shout } }) })),
      );

      const rebuilding =
        caller === 'model-step'
          ? resolveRuntimeDependencies({
              ...input(),
              mastra,
              input: { ...input().input, options },
              restoreTrace: trace,
            })
          : rebuildRunToolsFromMastra({
              mastra,
              runId: RUN_ID,
              agentId: 'tracing-agent',
              state: { threadId: undefined, resourceId: undefined } as any,
              options,
              restoreTrace: trace,
            });

      await expect(rebuilding).rejects.toMatchObject({ id: 'DURABLE_AGENT_TOOLSETS_UNAVAILABLE' });
      expect(recorded?.error).toMatchObject({ id: 'DURABLE_AGENT_TOOLSETS_UNAVAILABLE' });
      expect(recorded?.metadata).toMatchObject({ failedPhase: 'tools', phasesMs: { tools: expect.any(Number) } });
    },
  );

  it('a failed rebuild fails with its own error when the span throws as it records it', async () => {
    const mastra = setup();
    const trace = throwingTrace();

    await expect(
      resolveRuntimeDependencies({ ...input('not-registered'), mastra, restoreTrace: trace }),
    ).rejects.toBeInstanceOf(DurableAgentNotFoundError);
    expect(trace.ends).toBe(1);
  });

  it('a tool-step rebuild still returns its tools and writes them back when the span throws as it ends', async () => {
    const mastra = setup();
    const trace = throwingTrace();

    const rebuilt = await rebuildRunToolsFromMastra({
      mastra,
      runId: RUN_ID,
      agentId: 'tracing-agent',
      state: { threadId: undefined, resourceId: undefined } as any,
      options: {} as any,
      rehydrateProcessors: true,
      restoreTrace: { ...trace, caller: 'tool-step' },
    });

    expect(trace.ends).toBe(1);
    expect(Object.keys(rebuilt?.tools ?? {})).toContain('lookup');
    expect(getRunRegistryEntry(RUN_ID, mastra)?.processorStates).toBeDefined();
  });
});
