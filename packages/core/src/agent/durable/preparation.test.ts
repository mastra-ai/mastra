import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { SpanType } from '../../observability';
import type { Processor } from '../../processors';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import { LocalFilesystem, Workspace } from '../../workspace';
import { Agent } from '../agent';
import { prepareForDurableExecution } from './preparation';

function createTextModel() {
  return new MockLanguageModelV2({
    doGenerate: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      finishReason: 'stop',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      content: [{ type: 'text', text: 'ok' }],
      warnings: [],
    }),
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: 'ok' },
        { type: 'text-end', id: 'text-1' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    }),
  });
}

// Marks the request a resolver call belongs to, so calls Mastra makes while registering the agent
// (with a fresh context) are not counted.
const PROBE_KEY = 'preparation-probe';

describe('durable preparation', () => {
  let basePath: string;

  beforeEach(async () => {
    basePath = await mkdtemp(join(tmpdir(), 'durable-preparation-'));
  });

  afterEach(async () => {
    await rm(basePath, { recursive: true, force: true });
  });

  /**
   * An agent whose workspace, memory and input processors are all functions of the request,
   * registered with Mastra so the workspace and memory side effects run as in an application.
   */
  function createDynamicAgent() {
    const calls = { workspace: 0, memory: 0, inputProcessors: 0 };
    const counted = (requestContext: RequestContext) => requestContext.get(PROBE_KEY) !== undefined;
    const workspace = new Workspace({ id: 'dynamic-workspace', filesystem: new LocalFilesystem({ basePath }) });
    const memory = new MockMemory();
    const marker: Processor = { id: 'marker', processInput: async ({ messages }) => messages };

    const agent = new Agent({
      id: 'dynamic-agent',
      name: 'Dynamic Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      workspace: ({ requestContext }) => {
        if (counted(requestContext)) calls.workspace++;
        return workspace;
      },
      memory: ({ requestContext }) => {
        if (counted(requestContext)) calls.memory++;
        return memory;
      },
      inputProcessors: ({ requestContext }) => {
        if (counted(requestContext)) calls.inputProcessors++;
        return [marker];
      },
    });
    const mastra = new Mastra({ logger: false, agents: { agent }, storage: new InMemoryStore() });

    return { agent, mastra, calls };
  }

  function probeContext() {
    const requestContext = new RequestContext();
    requestContext.set(PROBE_KEY, true);
    return requestContext;
  }

  it('runs each dynamic resolver once per preparation', async () => {
    const { agent, mastra, calls } = createDynamicAgent();

    await prepareForDurableExecution({
      agent,
      mastra,
      messages: 'Hello',
      requestContext: probeContext(),
      options: { memory: { thread: 'thread-1', resource: 'resource-1' } },
    });

    // Before preparation scopes: workspace 7, memory 10, inputProcessors 3.
    expect(calls).toEqual({ workspace: 1, memory: 1, inputProcessors: 1 });
  });

  it('records tool assembly under the run span', async () => {
    type RecordedSpan = {
      type: string;
      name?: string;
      children: RecordedSpan[];
      endedWith?: { output?: unknown };
    };
    const recordSpan = (type: string, name?: string): RecordedSpan & Record<string, unknown> => {
      const span: RecordedSpan & Record<string, unknown> = {
        id: `${type}-span`,
        traceId: 'trace',
        type,
        name,
        children: [],
        isValid: true,
        createChildSpan: (options: { type: string; name?: string }) => {
          const child = recordSpan(options.type, options.name);
          span.children.push(child);
          return child;
        },
        end: (options?: { output?: unknown }) => {
          span.endedWith = options ?? {};
        },
        error: () => {},
        update: () => {},
        exportSpan: () => ({ id: span.id }),
      };
      return span;
    };
    const parent = recordSpan('parent');
    const agent = new Agent({
      id: 'traced-agent',
      name: 'Traced Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      tools: {
        lookup: createTool({
          id: 'lookup',
          description: 'Looks something up',
          inputSchema: z.object({ query: z.string() }),
          execute: async () => ({ found: true }),
        }),
      },
    });

    await prepareForDurableExecution({
      agent,
      messages: 'Hello',
      options: { tracingContext: { currentSpan: parent as any } },
    });

    const [agentRun] = parent.children;
    expect(agentRun?.type).toBe(SpanType.AGENT_RUN);
    const prepareTools = agentRun?.children.find(child => child.name === 'agent:prepare-tools');
    expect(prepareTools?.endedWith).toEqual({ output: { toolCount: 1 } });
  });

  it('keeps the resolver calls of a plain generate() call', async () => {
    const { agent, calls } = createDynamicAgent();

    await agent.generate('Hello', {
      requestContext: probeContext(),
      memory: { thread: 'thread-1', resource: 'resource-1' },
    });

    // The plain path keeps its own resolution; preparation scopes do not reach it.
    expect(calls).toEqual({ workspace: 9, memory: 15, inputProcessors: 4 });
  });
});
