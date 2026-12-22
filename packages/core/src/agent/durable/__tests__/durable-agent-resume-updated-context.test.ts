/**
 * #33699: a cold resume with a partial request context must see values an earlier tool wrote
 * to the run's request context, not the values the run started with.
 */
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Mastra } from '../../../mastra';
import { MASTRA_VERSIONS_KEY, RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { DurableStepIds } from '../constants';
import { createDurableAgent } from '../create-durable-agent';
import { globalRunRegistry } from '../run-registry';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function createModel() {
  return new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      const toolMessages = prompt.filter(message => message.role === 'tool').length;
      const parts =
        toolMessages === 0
          ? [
              { type: 'tool-call', toolCallId: 'call-set', toolName: 'setColor', input: '{}' },
              { type: 'finish', finishReason: 'tool-calls', usage },
            ]
          : toolMessages === 1
            ? [
                { type: 'tool-call', toolCallId: 'call-read', toolName: 'readColor', input: '{}' },
                { type: 'finish', finishReason: 'tool-calls', usage },
              ]
            : [
                { type: 'text-start', id: 't' },
                { type: 'text-delta', id: 't', delta: 'done' },
                { type: 'text-end', id: 't' },
                { type: 'finish', finishReason: 'stop', usage },
              ];
      return {
        stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }, ...parts] as any[]),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  });
}

function startProcess(storage: InMemoryStore, seen: unknown[]) {
  globalRunRegistry.clear();
  const agent = new Agent({
    id: 'color-agent',
    name: 'color-agent',
    instructions: 'Use the tools.',
    model: createModel(),
    tools: {
      setColor: createTool({
        id: 'setColor',
        description: 'Changes the color',
        inputSchema: z.object({}),
        execute: async (_input, context) => {
          context?.requestContext?.set('color', 'blue');
          return { ok: true };
        },
      }),
      readColor: createTool({
        id: 'readColor',
        description: 'Reads the color',
        inputSchema: z.object({}),
        requireApproval: true,
        execute: async (_input, context) => {
          seen.push(context?.requestContext?.get('color'));
          return { ok: true };
        },
      }),
    },
  });
  const durableAgent = createDurableAgent({ agent });
  new Mastra({ agents: { durableAgent }, storage, logger: false });
  return durableAgent;
}

async function suspendForApproval() {
  const storage = new InMemoryStore();
  const seen: unknown[] = [];
  const agent = startProcess(storage, seen);
  const stream = await agent.stream('Go', { requestContext: new RequestContext<unknown>([['color', 'red']]) });
  let toolCallId: string | undefined;
  for await (const chunk of stream.fullStream as AsyncIterable<any>) {
    if (chunk.type === 'tool-call-approval') {
      toolCallId = chunk.payload.toolCallId;
      break;
    }
  }
  expect(toolCallId).toBe('call-read');
  const workflows = (await storage.getStore('workflows'))!;
  await vi.waitFor(async () => {
    const run = await workflows.getWorkflowRunById({ runId: stream.runId, workflowName: DurableStepIds.AGENTIC_LOOP });
    expect((run?.snapshot as any)?.status).toBe('suspended');
  });
  return { agent, storage, seen, runId: stream.runId, toolCallId: toolCallId! };
}

async function approve(
  agent: ReturnType<typeof startProcess>,
  runId: string,
  toolCallId: string,
  requestContext: RequestContext<unknown>,
) {
  const stream = await agent.approveToolCall({ runId, toolCallId, requestContext });
  let text = '';
  for await (const chunk of stream.fullStream as AsyncIterable<any>) {
    if (chunk.type === 'text-delta') text += chunk.payload.text;
  }
  return text;
}

describe('durable agent cold resume keeps request context values updated before suspension (#33699)', () => {
  it('sees the value an earlier tool set when the caller passes only some keys', async () => {
    const run = await suspendForApproval();
    const freshProcess = startProcess(run.storage, run.seen);

    expect(
      await approve(freshProcess, run.runId, run.toolCallId, new RequestContext<unknown>([['format', 'card']])),
    ).toBe('done');

    expect(run.seen).toEqual(['blue']);
  });

  it('rebuilds the agent with the values saved at suspension', async () => {
    const run = await suspendForApproval();
    const freshProcess = startProcess(run.storage, run.seen);
    const callerContext = new RequestContext<unknown>([['format', 'card']]);
    const prepare = vi.spyOn(freshProcess as any, 'prepare').mockImplementationOnce(async (_messages, options) => {
      run.seen.push((options as any).requestContext.get('color'));
      throw new Error('prepare failed');
    });

    await expect(
      freshProcess.approveToolCall({ runId: run.runId, toolCallId: run.toolCallId, requestContext: callerContext }),
    ).rejects.toThrow('prepare failed');

    expect(prepare).toHaveBeenCalledTimes(1);
    expect(run.seen).toEqual(['blue']);
    // A failed rebuild never leaves the run's start values on the caller's context.
    expect(callerContext.get('color')).not.toBe('red');
    expect(callerContext.get('format')).toBe('card');
  });

  it("never copies the suspended run's framework state onto the caller's context", async () => {
    const run = await suspendForApproval();
    const workflows = (await run.storage.getStore('workflows'))!;
    const stored = await workflows.loadWorkflowSnapshot({
      workflowName: DurableStepIds.AGENTIC_LOOP,
      runId: run.runId,
    });
    await workflows.persistWorkflowSnapshot({
      workflowName: DurableStepIds.AGENTIC_LOOP,
      runId: run.runId,
      snapshot: {
        ...stored!,
        requestContext: {
          ...stored!.requestContext,
          [MASTRA_VERSIONS_KEY]: { agents: { stale: { versionId: 'frozen' } } },
          MastraMemory: { thread: { id: 'stale' } },
        },
      },
    });
    const freshProcess = startProcess(run.storage, run.seen);
    const callerContext = new RequestContext<unknown>([['format', 'card']]);
    const seenByPrepare: string[][] = [];
    const prepare = (freshProcess as any).prepare.bind(freshProcess);
    vi.spyOn(freshProcess as any, 'prepare').mockImplementation(async (messages, options) => {
      seenByPrepare.push([...(options as any).requestContext.keys(), ...callerContext.keys()]);
      return prepare(messages, options);
    });

    expect(await approve(freshProcess, run.runId, run.toolCallId, callerContext)).toBe('done');

    expect(run.seen).toEqual(['blue']);
    expect(seenByPrepare.length).toBeGreaterThan(0);
    for (const keys of seenByPrepare) {
      expect(keys).not.toContain(MASTRA_VERSIONS_KEY);
      expect(keys).not.toContain('MastraMemory');
    }
  });

  it("keeps the caller's explicit value on a cold resume", async () => {
    const run = await suspendForApproval();
    const freshProcess = startProcess(run.storage, run.seen);

    expect(
      await approve(freshProcess, run.runId, run.toolCallId, new RequestContext<unknown>([['color', 'green']])),
    ).toBe('done');

    expect(run.seen).toEqual(['green']);
  });
});
