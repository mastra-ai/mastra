/**
 * Calls waiting on the same thread all wake when the run holding it parks on a tool approval. Only one of them may
 * take the parked run over at a time: a second successor that registers while the first is still running cannot
 * take the thread lease, so the thread's active run and its lease owner disagree and approving the newest run fails
 * with AgentThreadLeaseConflictError (#31494).
 */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { createSignal } from '../signals';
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

type SetupOptions = {
  durable?: boolean;
  failPreparationFor?: string;
  preparationDelays?: Record<string, number>;
  /** Called when the caller's preparation starts; preparation goes on once the returned promise settles. */
  preparationGates?: Record<string, () => Promise<void>>;
};

function createAgent(id: string, { failPreparationFor, preparationDelays = {}, preparationGates = {} }: SetupOptions) {
  return new Agent({
    id,
    name: id,
    // Async instructions make preparation yield, so every released waiter leaves the wait before any registers.
    instructions: async ({ requestContext }) => {
      const caller = requestContext.get('caller') as string;
      await sleep(preparationDelays[caller] ?? 30);
      await preparationGates[caller]?.();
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
}

/** Builds the agent under test plus a second agent on the same Mastra, so both share one thread runtime. */
function setupAgents(options: SetupOptions = {}) {
  const agent = createAgent('parked-successor-agent', options);
  const other = createAgent('parked-successor-other-agent', {});
  const mastra = new Mastra({
    // The native durable engine starts runs through Agent's durable path, which takes the thread in #onReservedThread.
    ...(options.durable && { durable: { executionEngine: 'default' as const } }),
    agents: { agent, other },
    storage: new InMemoryStore(),
    logger: false,
  });
  return {
    agent: mastra.getAgent('agent') as unknown as Agent<any, any, any, any>,
    other: mastra.getAgent('other') as unknown as Agent<any, any, any, any>,
  };
}

function setup(options: SetupOptions = {}) {
  return setupAgents(options).agent;
}

type Started = {
  caller: string;
  runId: string;
  startedAt: number;
  parked: Promise<{ toolCallId: string; parkedAt: number }>;
};

/** `parkOnApproval` settles `parked` at the approval request, for streams that stay open while the run is parked. */
function start(
  agent: Agent<any, any, any, any>,
  caller: string,
  thread: string,
  { parkOnApproval = false } = {},
): Promise<Started> {
  return (async () => {
    const context = new RequestContext();
    context.set('caller', caller);
    const output = await agent.stream(`message from ${caller}`, {
      memory: { thread, resource: RESOURCE },
      requestContext: context,
    });
    const startedAt = Date.now();
    const parked = new Promise<{ toolCallId: string; parkedAt: number }>((resolve, reject) => {
      void (async () => {
        let toolCallId = '';
        for await (const chunk of output.fullStream) {
          if (chunk.type !== 'tool-call-approval') continue;
          toolCallId = chunk.payload.toolCallId;
          if (parkOnApproval) resolve({ toolCallId, parkedAt: Date.now() });
        }
        resolve({ toolCallId, parkedAt: Date.now() });
      })().catch(reject);
    });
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
    let preparingB!: () => void;
    const bPreparing = new Promise<void>(resolve => (preparingB = resolve));
    let continueB!: () => void;
    const bContinues = new Promise<void>(resolve => (continueB = resolve));
    const agent = setup({ preparationGates: { b: () => (preparingB(), bContinues) } });
    const pubsub = agent.getPubSub();

    const a = await start(agent, 'a', thread);
    await a.parked;
    const b = start(agent, 'b', thread);
    // B is preparing, so it has left the wait holding the parked run's claim, when A is aborted and the thread goes idle.
    await bPreparing;
    expect(agentThreadStreamRuntime.abortRun(a.runId, pubsub)).toBe(true);
    const c = start(agent, 'c', thread);
    await sleep(50);
    continueB();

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

    agentThreadStreamRuntime.releaseThreadRunReservation('first', pubsub);
    await second;
    expect(secondResult).toBe('reserved');
    agentThreadStreamRuntime.releaseThreadRunReservation('second', pubsub);
  });

  it('lets the next waiter take over when a durable successor fails to start', async () => {
    const thread = 'parked-successor-durable-thread';
    const agent = setup({ failPreparationFor: 'b', durable: true });
    const options = { parkOnApproval: true };

    const a = await start(agent, 'a', thread, options);
    // A durable run's stream stays open while it is parked, so start both waiters once A has parked:
    // the same park releases them, and B claims the thread first.
    await a.parked;
    const b = start(agent, 'b', thread, options);
    const c = start(agent, 'c', thread, options);

    await expect(b).rejects.toThrow('preparation failed for b');
    // B's failed start gave its claim up, so C was not left waiting behind it.
    const startedC = await c;
    await startedC.parked;
    expect(
      agentThreadStreamRuntime.getActiveThreadRunId({ threadId: thread, resourceId: RESOURCE }, agent.getPubSub()),
    ).toBe(startedC.runId);
  }, 20_000);

  it('keeps queued idle work behind a pending successor claim', async () => {
    const thread = 'parked-successor-queued-thread';
    const { agent, other } = setupAgents();
    const pubsub = agent.getPubSub();
    const target = { threadId: thread, resourceId: RESOURCE };

    const a = await start(agent, 'a', thread);
    // Another agent's idle work, queued while A runs, starts its own run once the thread is free.
    const queued = await agentThreadStreamRuntime.sendSignal(
      other,
      createSignal({ type: 'user-message', contents: 'queued while a runs' }),
      {
        ...target,
        ifIdle: { streamOptions: { memory: { thread, resource: RESOURCE } } as any },
      },
      pubsub,
    ).accepted;
    expect(queued).toMatchObject({ action: 'deliver' });
    expect((queued as { runId: string }).runId).not.toBe(a.runId);
    await a.parked;

    const memory = { thread, resource: RESOURCE };
    expect(await agentThreadStreamRuntime.waitForCrossAgentThreadRun(agent, { memory, runId: 'first' }, pubsub)).toBe(
      'suspended',
    );
    // Aborting A frees the thread, but the queued work must not take it while 'first' still holds the claim.
    expect(agentThreadStreamRuntime.abortRun(a.runId, pubsub)).toBe(true);
    await sleep(50);
    expect(agentThreadStreamRuntime.getActiveThreadRunId(target, pubsub)).toBeUndefined();

    // Giving the claim up lets the queued work start.
    agentThreadStreamRuntime.releaseThreadRunReservation('first', pubsub);
    await vi.waitFor(() =>
      expect(agentThreadStreamRuntime.getActiveThreadRunId(target, pubsub)).toBe((queued as { runId: string }).runId),
    );
  }, 20_000);
});
