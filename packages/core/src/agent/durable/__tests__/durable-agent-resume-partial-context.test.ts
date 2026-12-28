/**
 * COR-1759: a cold resume (fresh process) with a request context holding only some keys
 * must rebuild the agent with the run's saved values too, as a warm resume does.
 */
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Mastra } from '../../../mastra';
import { MASTRA_SCOPES_KEY, RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { DurableStepIds } from '../constants';
import { createDurableAgent } from '../create-durable-agent';
import { createEventedAgent } from '../create-evented-agent';
import { globalRunRegistry } from '../run-registry';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function createModel() {
  return new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      const answered = prompt.some(message => message.role === 'tool');
      const parts = answered
        ? [
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'done' },
            { type: 'text-end', id: 't' },
            { type: 'finish', finishReason: 'stop', usage },
          ]
        : [
            { type: 'tool-call', toolCallId: 'call-1', toolName: 'whoami', input: '{}' },
            { type: 'finish', finishReason: 'tool-calls', usage },
          ];
      return {
        stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }, ...parts] as any[]),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  });
}

type Engine = 'durable' | 'evented';
type Seen = { instructions: unknown[]; tool: unknown[] };

function startProcess(engine: Engine, storage: InMemoryStore, seen: Seen) {
  globalRunRegistry.clear();
  const agent = new Agent({
    id: 'tenant-agent',
    name: 'tenant-agent',
    instructions: ({ requestContext }) => {
      const tenant = requestContext.get('tenant');
      seen.instructions.push(tenant);
      if (!tenant) throw new Error('tenant missing');
      return `Serve ${tenant}.`;
    },
    model: createModel(),
    tools: {
      whoami: createTool({
        id: 'whoami',
        description: 'Reports tenant and caller',
        inputSchema: z.object({}),
        requireApproval: true,
        execute: async (_input, context) => {
          seen.tool.push({ tenant: context?.requestContext?.get('tenant'), who: context?.requestContext?.get('who') });
          return { ok: true };
        },
      }),
    },
  });
  const durableAgent = engine === 'durable' ? createDurableAgent({ agent }) : createEventedAgent({ agent });
  new Mastra({ agents: { durableAgent }, storage, logger: false });
  return durableAgent;
}

function context(entries: Record<string, unknown>) {
  return new RequestContext<unknown>(Object.entries(entries));
}

async function suspendForApproval(engine: Engine) {
  const storage = new InMemoryStore();
  const seen: Seen = { instructions: [], tool: [] };
  const agent = startProcess(engine, storage, seen);
  const stream = await agent.stream('Who am I?', { requestContext: context({ tenant: 'acme', who: 'first' }) });
  let toolCallId: string | undefined;
  for await (const chunk of stream.fullStream as AsyncIterable<any>) {
    if (chunk.type === 'tool-call-approval') {
      toolCallId = chunk.payload.toolCallId;
      break;
    }
  }
  expect(toolCallId).toBeTruthy();
  const workflows = (await storage.getStore('workflows'))!;
  await vi.waitFor(async () => {
    const run = await workflows.getWorkflowRunById({ runId: stream.runId, workflowName: DurableStepIds.AGENTIC_LOOP });
    expect((run?.snapshot as any)?.status).toBe('suspended');
  });
  seen.instructions.length = 0;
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

describe.each(['durable', 'evented'] as const)(
  '%s agent cold resume with a partial request context (COR-1759)',
  engine => {
    it("rebuilds the agent with the run's saved values when the caller passes only some keys", async () => {
      const run = await suspendForApproval(engine);
      const freshProcess = startProcess(engine, run.storage, run.seen);
      const callerContext = context({ who: 'second' });

      expect(await approve(freshProcess, run.runId, run.toolCallId, callerContext)).toBe('done');

      expect(run.seen.instructions.length).toBeGreaterThan(0);
      expect(run.seen.instructions.every(tenant => tenant === 'acme')).toBe(true);
      expect(run.seen.tool).toEqual([{ tenant: 'acme', who: 'second' }]);
      // Saved scopes are applied on the run's own context, never copied into the caller's.
      expect(callerContext.has(MASTRA_SCOPES_KEY)).toBe(false);
    });

    it("keeps the caller's values over the run's saved ones", async () => {
      const run = await suspendForApproval(engine);
      const freshProcess = startProcess(engine, run.storage, run.seen);

      expect(await approve(freshProcess, run.runId, run.toolCallId, context({ tenant: 'globex', who: 'second' }))).toBe(
        'done',
      );

      expect(run.seen.instructions.every(tenant => tenant === 'globex')).toBe(true);
      expect(run.seen.tool).toEqual([{ tenant: 'globex', who: 'second' }]);
    });

    it('resumes in the same process with only some keys', async () => {
      const run = await suspendForApproval(engine);

      expect(await approve(run.agent, run.runId, run.toolCallId, context({ who: 'second' }))).toBe('done');

      expect(run.seen.tool).toEqual([{ tenant: 'acme', who: 'second' }]);
    });
  },
);
