/**
 * Calls waiting on the same thread all wake when the run holding it parks on a tool approval. Only one of them may
 * take the parked run over at a time: a second successor that registers while the first is still running cannot
 * take the thread lease, so the thread's active run and its lease owner disagree and approving the newest run fails
 * with AgentThreadLeaseConflictError (#31494).
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import { convertArrayToReadableStream, MockLanguageModelV2 } from './mock-model';

const RESOURCE = 'parked-successor-user';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Asks for the approval-gated `write` tool on every new user turn and answers with text once it has its result. */
function createModel() {
  let calls = 0;
  return new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      calls++;
      const hasToolResult = prompt.at(-1)?.role === 'tool';
      // Keep each turn in flight long enough for the next caller to start waiting behind it.
      await sleep(150);
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: `id-${calls}`, modelId: 'mock-model-id', timestamp: new Date(0) },
          ...(hasToolResult
            ? [
                { type: 'text-start', id: 't' },
                { type: 'text-delta', id: 't', delta: 'Written.' },
                { type: 'text-end', id: 't' },
              ]
            : [{ type: 'tool-call', toolCallId: `call-${calls}`, toolName: 'write', input: '{"text":"x"}' }]),
          {
            type: 'finish',
            finishReason: hasToolResult ? 'stop' : 'tool-calls',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          },
        ]) as any,
      };
    },
  });
}

function setup({
  failPreparationFor,
  preparationDelays = {},
}: { failPreparationFor?: string; preparationDelays?: Record<string, number> } = {}) {
  const agent = new Agent({
    id: 'parked-successor-agent',
    name: 'parked-successor-agent',
    // Async instructions make preparation yield, so every released waiter leaves the wait before any registers.
    instructions: async ({ requestContext }) => {
      const caller = requestContext.get('caller') as string;
      await sleep(preparationDelays[caller] ?? 30);
      if (failPreparationFor && caller === failPreparationFor) {
        throw new Error(`preparation failed for ${failPreparationFor}`);
      }
      return 'Write what you are asked to.';
    },
    model: createModel(),
    memory: new MockMemory(),
    tools: {
      write: createTool({
        id: 'write',
        description: 'Writes text',
        inputSchema: z.object({ text: z.string() }),
        requireApproval: true,
        execute: async () => ({ ok: true }),
      }),
    },
  });
  new Mastra({ agents: { agent }, storage: new InMemoryStore(), logger: false });
  return agent;
}

type Started = {
  caller: string;
  runId: string;
  startedAt: number;
  parked: Promise<{ toolCallId: string; parkedAt: number }>;
};

function start(agent: Agent<any, any, any, any>, caller: string, thread: string): Promise<Started> {
  return (async () => {
    const context = new RequestContext();
    context.set('caller', caller);
    const output = await agent.stream(`message from ${caller}`, {
      memory: { thread, resource: RESOURCE },
      requestContext: context,
    });
    const startedAt = Date.now();
    const parked = (async () => {
      let toolCallId = '';
      for await (const chunk of output.fullStream) {
        if (chunk.type === 'tool-call-approval') toolCallId = chunk.payload.toolCallId;
      }
      return { toolCallId, parkedAt: Date.now() };
    })();
    return { caller, runId: output.runId, startedAt, parked };
  })();
}

async function drain(output: { fullStream: AsyncIterable<unknown> }) {
  for await (const _chunk of output.fullStream) {
    // consume
  }
}

describe('successor of a parked run (#31494)', () => {
  it('lets the waiters released by one park take the thread over one at a time', async () => {
    const thread = 'parked-successor-thread';
    const agent = setup();

    const a = await start(agent, 'a', thread);
    await sleep(20);
    const b = start(agent, 'b', thread);
    await sleep(20);
    const c = start(agent, 'c', thread);

    const parkedA = await a.parked;
    expect(parkedA.toolCallId).toBeTruthy();

    const [first, second] = (await Promise.all([b, c])).sort((x, y) => x.startedAt - y.startedAt);
    const parkedFirst = await first.parked;
    const parkedSecond = await second.parked;
    expect(parkedFirst.toolCallId).toBeTruthy();
    expect(parkedSecond.toolCallId).toBeTruthy();

    // The second successor registered only once the first had parked, so it took the lease from it.
    expect(second.startedAt).toBeGreaterThanOrEqual(parkedFirst.parkedAt);
    expect(
      agentThreadStreamRuntime.getActiveThreadRunId({ threadId: thread, resourceId: RESOURCE }, agent.getPubSub()),
    ).toBe(second.runId);

    const resumed = await agent.approveToolCall({
      runId: second.runId,
      toolCallId: parkedSecond.toolCallId,
      memory: { thread, resource: RESOURCE },
    } as any);
    await drain(resumed);
    expect(await resumed.text).toBe('Written.');
  }, 20_000);

  it('lets the next waiter take over when the claiming successor fails to prepare', async () => {
    const thread = 'parked-successor-failing-thread';
    const agent = setup({ failPreparationFor: 'b' });

    const a = await start(agent, 'a', thread);
    await sleep(20);
    const b = start(agent, 'b', thread);
    await sleep(20);
    const c = start(agent, 'c', thread);

    await a.parked;
    await expect(b).rejects.toThrow('preparation failed for b');
    const startedC = await c;
    const parkedC = await startedC.parked;

    expect(
      agentThreadStreamRuntime.getActiveThreadRunId({ threadId: thread, resourceId: RESOURCE }, agent.getPubSub()),
    ).toBe(startedC.runId);
    const resumed = await agent.approveToolCall({
      runId: startedC.runId,
      toolCallId: parkedC.toolCallId,
      memory: { thread, resource: RESOURCE },
    } as any);
    await drain(resumed);
    expect(await resumed.text).toBe('Written.');
  }, 20_000);

  it('keeps a new caller behind the successor when the parked run is aborted while the successor prepares', async () => {
    const thread = 'parked-successor-aborted-thread';
    const agent = setup({ preparationDelays: { b: 200 } });
    const pubsub = agent.getPubSub();

    const a = await start(agent, 'a', thread);
    await a.parked;
    const b = start(agent, 'b', thread);
    // B has claimed the parked run and is still preparing when A is aborted, which leaves the thread idle.
    await sleep(50);
    expect(agentThreadStreamRuntime.abortRun(a.runId, pubsub)).toBe(true);
    const c = start(agent, 'c', thread);

    const startedB = await b;
    const parkedB = await startedB.parked;
    const startedC = await c;
    const parkedC = await startedC.parked;
    expect(parkedB.toolCallId).toBeTruthy();
    expect(parkedC.toolCallId).toBeTruthy();

    // C waited for B to register and park instead of reserving the idle thread, so it took the lease from B.
    expect(startedC.startedAt).toBeGreaterThanOrEqual(parkedB.parkedAt);
    expect(agentThreadStreamRuntime.getActiveThreadRunId({ threadId: thread, resourceId: RESOURCE }, pubsub)).toBe(
      startedC.runId,
    );
    const resumed = await agent.approveToolCall({
      runId: startedC.runId,
      toolCallId: parkedC.toolCallId,
      memory: { thread, resource: RESOURCE },
    } as any);
    await drain(resumed);
    expect(await resumed.text).toBe('Written.');
  }, 20_000);

  it('releases a parked run to one waiting successor at a time', async () => {
    const thread = 'parked-successor-runtime-thread';
    const agent = setup();
    const a = await start(agent, 'a', thread);
    await a.parked;

    const pubsub = agent.getPubSub();
    const memory = { thread, resource: RESOURCE };
    const first = await agentThreadStreamRuntime.waitForCrossAgentThreadRun(agent, { memory, runId: 'first' }, pubsub);
    expect(first).toBe('suspended');

    let secondResult: string | undefined;
    const second = agentThreadStreamRuntime
      .waitForCrossAgentThreadRun(agent, { memory, runId: 'second' }, pubsub)
      .then(result => (secondResult = result));
    await sleep(50);
    expect(secondResult).toBeUndefined();

    agentThreadStreamRuntime.releaseThreadRunReservation('first', pubsub);
    await second;
    expect(secondResult).toBe('suspended');
    agentThreadStreamRuntime.releaseThreadRunReservation('second', pubsub);
  });

  it('keeps the successor claim after the parked run leaves the thread', async () => {
    const thread = 'parked-successor-idle-thread';
    const agent = setup();
    const pubsub = agent.getPubSub();
    const a = await start(agent, 'a', thread);
    await a.parked;

    const memory = { thread, resource: RESOURCE };
    expect(await agentThreadStreamRuntime.waitForCrossAgentThreadRun(agent, { memory, runId: 'first' }, pubsub)).toBe(
      'suspended',
    );
    expect(agentThreadStreamRuntime.abortRun(a.runId, pubsub)).toBe(true);
    expect(agentThreadStreamRuntime.getActiveThreadRunId({ threadId: thread, resourceId: RESOURCE }, pubsub)).toBe(
      undefined,
    );

    let secondResult: string | undefined;
    const second = agentThreadStreamRuntime
      .waitForCrossAgentThreadRun(agent, { memory, runId: 'second' }, pubsub)
      .then(result => (secondResult = result));
    await sleep(50);
    expect(secondResult).toBeUndefined();

    agentThreadStreamRuntime.releaseParkedSuccessorReservation('first', pubsub);
    await second;
    expect(secondResult).toBe('reserved');
    agentThreadStreamRuntime.releaseThreadRunReservation('second', pubsub);
  });
});
