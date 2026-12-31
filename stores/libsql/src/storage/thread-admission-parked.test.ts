import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent, createEventedAgent } from '@mastra/core/agent/durable';
import { AgentController } from '@mastra/core/agent-controller';
import { InMemoryServerCache } from '@mastra/core/cache';
import { EventEmitterPubSub } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { createTool } from '@mastra/core/tools';
import { Workspace } from '@mastra/core/workspace';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import z from 'zod';

import { LibSQLStore } from './index';

/**
 * A session's durable agent on a LibSQL file is admitted to its thread by the store. While its turn is parked on a
 * question or an approval, the store keeps naming that run as the thread's run, and a message to the session is
 * delivered to it and taken once the question is answered. After another agent answered past the question, a message
 * starts a turn of its own. An approval still runs after the agent's own turn took the thread over from it. Another agent's parked approval keeps
 * the thread.
 */

vi.setConfig({ testTimeout: 30_000 });

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const RESOURCE_ID = 'customer';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // On Windows the local driver keeps a closed database file open until the process exits.
    }
  }
});
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup().catch(() => {});
});

function stream(parts: unknown[]) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: 'stream-start', warnings: [] });
      controller.enqueue({ type: 'response-metadata', id: 'r', modelId: 'mock', timestamp: new Date(0) });
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
}

const toolCall = (toolName: string, id: number) =>
  stream([
    { type: 'tool-call', toolCallId: `call-${id}`, toolName, input: '{"amount":5}' },
    { type: 'finish', finishReason: 'tool-calls', usage },
  ]);

const reply = (text: string) =>
  stream([
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: text },
    { type: 'text-end', id: 't' },
    { type: 'finish', finishReason: 'stop', usage },
  ]);

/** Calls `refund` or `confirm` when the user's message names it, and answers anything else. */
function makeModel(prompts: string[]) {
  return new MastraLanguageModelV2Mock({
    doStream: async ({ prompt }: { prompt: Array<{ role: string; content: unknown }> }) => {
      prompts.push(JSON.stringify(prompt));
      const last = prompt.at(-1);
      const text = last?.role === 'user' ? JSON.stringify(last.content) : '';
      if (text.includes('refund')) return { stream: toolCall('refund', prompts.length) };
      if (text.includes('confirm')) return { stream: toolCall('confirm', prompts.length) };
      return { stream: reply(last?.role === 'tool' ? 'done' : 'answered') };
    },
  } as never);
}

async function setup(engine: 'durable' | 'evented') {
  const dir = mkdtempSync(join(tmpdir(), 'libsql-thread-admission-parked-'));
  dirs.push(dir);
  const storage = new LibSQLStore({ id: 'thread-admission-parked', url: `file:${join(dir, 'mastra.db')}` });
  await storage.init();
  const memory = new MockMemory({ storage, options: { lastMessages: 20 } });
  const refunds: number[] = [];
  const refund = createTool({
    id: 'refund',
    description: 'Refund the customer.',
    inputSchema: z.object({ amount: z.number() }),
    requireApproval: true,
    execute: async ({ amount }) => {
      refunds.push(amount);
      return { refunded: amount };
    },
  });
  // Asks the customer a question, and goes on once it is answered.
  const confirm = createTool({
    id: 'confirm',
    description: 'Ask the customer to confirm.',
    inputSchema: z.object({ amount: z.number() }),
    execute: async (_input, context) => {
      if (context?.agent?.resumeData !== undefined) return `confirmed: ${context.agent.resumeData}`;
      await context?.agent?.suspend?.({ question: 'Confirm?' });
      return 'unreachable';
    },
  });
  const cache = new InMemoryServerCache();
  const pubsub = new EventEmitterPubSub();
  const durable = (agent: Agent<any, any, any, any>) =>
    engine === 'durable' ? createDurableAgent({ agent, cache, pubsub }) : createEventedAgent({ agent, cache, pubsub });
  const prompts: string[] = [];
  const otherPrompts: string[] = [];
  const support = durable(
    new Agent({
      id: 'support',
      name: 'support',
      instructions: 'Help the customer.',
      model: makeModel(prompts),
      memory,
      tools: { refund, confirm },
    }),
  );
  // Other agents on the same thread: a plain one, as an application's own check, and a durable one that asks for
  // its own approval.
  const checker = new Agent({
    id: 'checker',
    name: 'checker',
    instructions: 'Check the work.',
    model: makeModel(otherPrompts),
    memory,
  });
  const billing = durable(
    new Agent({
      id: 'billing',
      name: 'billing',
      instructions: 'Handle billing.',
      model: makeModel(otherPrompts),
      memory,
      tools: { refund },
    }),
  );
  const mastra = new Mastra({
    agents: { support: support as any, checker, billing: billing as any },
    storage,
    cache,
    pubsub,
    logger: false,
  });
  cleanups.push(async () => {
    await mastra.shutdown();
    await storage.close();
  });
  const agent = mastra.getAgent('support');
  const controller = new AgentController({
    agent,
    pubsub,
    storage,
    workspace: new Workspace({ name: 'support-workspace', skills: ['/tmp/test-skills'] }),
    id: 'support-controller',
    initialState: { yolo: false } as any,
    modes: [{ id: 'default', name: 'Default', default: true, agent }],
  });
  await controller.init();
  const session = await controller.createSession({ id: 'support-session', ownerId: 'owner', resourceId: RESOURCE_ID });
  await session.thread.create();
  const threadId = session.thread.requireId();
  const events: any[] = [];
  session.subscribe(event => void events.push(event));
  let endsBeforeNow = 0;
  /** How each turn the session showed since the turn parked ended. */
  const ends = () =>
    events
      .filter(event => event.type === 'agent_end')
      .slice(endsBeforeNow)
      .map(event => event.reason);

  /** The customer's message parks the session's turn on the refund's approval. */
  const parkOnApproval = async () => {
    void session.sendMessage({ content: 'I want a refund' }).catch(() => {});
    await vi.waitFor(() => expect(events.some(event => event.type === 'tool_approval_required')).toBe(true));
    endsBeforeNow = events.filter(event => event.type === 'agent_end').length;
    return events.find(event => event.type === 'tool_approval_required');
  };
  /** The customer's message parks the session's turn on the confirm question; nothing needs approval here. */
  const parkOnQuestion = async () => {
    await session.state.set({ yolo: true } as any);
    await session.sendMessage({ content: 'Please confirm' });
    expect(session.displayState.get().pendingSuspensions.size).toBe(1);
  };
  /** An agent's own turn on the session's thread, run to its end or its park. */
  const runOnThread = async (agentId: 'support' | 'checker' | 'billing', message: string) => {
    const output = await mastra
      .getAgent(agentId)
      .stream(message, { memory: { thread: threadId, resource: RESOURCE_ID } });
    let text = '';
    for await (const chunk of output.fullStream as AsyncIterable<any>) {
      if (chunk.type === 'text-delta') text += chunk.payload.text;
    }
    return text;
  };
  return { session, parkOnApproval, parkOnQuestion, ends, prompts, otherPrompts, refunds, runOnThread };
}

describe.each(['durable', 'evented'] as const)('a parked turn on a LibSQL file (%s agent)', engine => {
  it('an approval still runs when approved after the same agent answered past it', async () => {
    const { session, parkOnApproval, prompts, refunds, runOnThread } = await setup(engine);
    const approval = await parkOnApproval();

    // The agent's own turn on the thread takes the thread over from the parked one.
    expect(await runOnThread('support', 'Is the order shipped?')).toBe('answered');
    expect(prompts).toHaveLength(2);

    expect(session.respondToToolApproval({ decision: 'approve', toolCallId: approval.toolCallId })).toMatchObject({
      accepted: true,
    });
    await vi.waitFor(() => expect(refunds).toEqual([5]));
  });

  it('the session shows another agent answering past its question, then a message starts a turn of its own, and the question can still be answered', async () => {
    const { session, parkOnQuestion, ends, prompts, runOnThread } = await setup(engine);
    await parkOnQuestion();

    expect(await runOnThread('checker', 'Is the order shipped?')).toBe('answered');
    await vi.waitFor(() => expect(ends()).toEqual(['suspended', 'complete']));

    // The other agent took the thread over from the parked turn, as an agent of the same kind does.
    const sent = session.sendSignal({ content: 'Are you there?' } as any, { requireDelivery: true });
    expect((await sent.accepted).action).toBe('wake');
    await vi.waitFor(() => expect(ends()).toEqual(['suspended', 'complete', 'complete']));
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('Are you there?');

    await session.respondToToolSuspension({ resumeData: 'yes' });
    await vi.waitFor(() => expect(prompts.some(prompt => prompt.includes('confirmed: yes'))).toBe(true));
    expect(prompts).toHaveLength(3);
  });

  it('a message while the question is the last thing on the thread waits for its answer', async () => {
    const { session, parkOnQuestion, prompts } = await setup(engine);
    await parkOnQuestion();

    const sent = session.sendSignal({ content: 'Are you there?' } as any, { requireDelivery: true });
    expect((await sent.accepted).action).toBe('deliver');
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(prompts).toHaveLength(1);

    await session.respondToToolSuspension({ resumeData: 'yes' });
    await vi.waitFor(() => expect(prompts.some(prompt => prompt.includes('Are you there?'))).toBe(true));
    expect(prompts[1]).toContain('confirmed: yes');
  });

  it("another agent's parked approval keeps the thread", async () => {
    const { session, prompts, otherPrompts, refunds, runOnThread } = await setup(engine);
    // The billing agent's turn parks on its own approval. Its stream stays open while it waits.
    void runOnThread('billing', 'Process the refund').catch(() => {});
    await vi.waitFor(() => expect(otherPrompts).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(refunds).toEqual([]);

    const sent = session.sendSignal({ content: 'Are you there?' } as any, { requireDelivery: true });
    expect(await sent.accepted).toMatchObject({ action: 'blocked', reason: 'thread-blocked' });
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(prompts).toEqual([]);
  });
});
