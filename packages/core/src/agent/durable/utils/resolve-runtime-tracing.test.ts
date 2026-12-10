/**
 * Tracing a cold rebuild must never fail it or change its outcome. A broken exporter or tracing bridge
 * can throw when the `agent:restore-runtime` span ends or when its context is entered. The rebuild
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

const RUN_ID = 'run-restore-tracing';

/** Counts tool assemblies: the agent's `tools` callback runs once per assembly. */
let toolAssemblies = 0;

function setup() {
  const agent = new Agent({
    id: 'tracing-agent',
    name: 'tracing-agent',
    instructions: 'test',
    model: new MockLanguageModelV2(),
    tools: () => {
      toolAssemblies++;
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

/** A parent whose child span throws from `end` and `error`, and optionally has a misbehaving context bridge. */
function throwingTrace(options: { context?: Bridge } = {}): RestoreRuntimeTrace & { ends: number } {
  const trace = {
    caller: 'model-step' as const,
    ends: 0,
    parent: () =>
      ({
        createChildSpan: () => ({
          // `agent:prepare-tools` nests under it and ends normally.
          createChildSpan: () => ({ end: () => {}, error: () => {}, update: () => {} }),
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
