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

function setup() {
  const agent = new Agent({
    id: 'tracing-agent',
    name: 'tracing-agent',
    instructions: 'test',
    model: new MockLanguageModelV2(),
    tools: {
      lookup: createTool({
        id: 'lookup',
        description: 'Look something up',
        inputSchema: z.object({}),
        execute: async () => ({ ok: true }),
      }),
    },
  });
  return new Mastra({ agents: { agent }, logger: false });
}

const tracingError = new Error('exporter down');

/** A parent whose child span throws from `end` and `error`, and optionally when its context is entered. */
function throwingTrace(options: { context?: boolean } = {}): RestoreRuntimeTrace & { ends: number } {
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
          ...(options.context
            ? {
                executeInContext: () => {
                  throw tracingError;
                },
              }
            : {}),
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
    { label: 'the span throws when it ends', context: false },
    { label: 'entering the span context throws too', context: true },
  ])('a model-step rebuild still returns its runtime and writes it back when $label', async ({ context }) => {
    const mastra = setup();
    const trace = throwingTrace({ context });

    const resolved = await resolveRuntimeDependencies({ ...input(), mastra, restoreTrace: trace });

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
