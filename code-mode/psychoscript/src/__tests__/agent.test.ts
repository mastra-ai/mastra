/**
 * An agent with the Code Mode processor, driven by a scripted model: the model writes a program, the
 * program calls the agent's real tools, and the stream, the next prompt and memory carry the result.
 */
import { toAISdkStream } from '@mastra/ai-sdk';
import { toAISdkMessages } from '@mastra/ai-sdk/ui';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent, createEventedAgent } from '@mastra/core/agent/durable';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { PsychoscriptCodeModeProcessor } from '../processor';
import { collect, programModel, scriptedModel, sleep, toolResultSentToModel } from '../test-utils';
import type { CodeModeProgressEvent, PsychoscriptCodeModeResult } from '../types';

/** An order lookup that records how it was called and how many lookups overlapped. */
function orderTool() {
  const seen: Array<{ id: string; tenant: unknown; toolCallId?: string; agentId?: string }> = [];
  let active = 0;
  let maxActive = 0;
  const tool = createTool({
    id: 'getOrder',
    description: 'Look up an order by id and return its total in cents',
    inputSchema: z.object({ id: z.string() }),
    outputSchema: z.object({ id: z.string(), total: z.number() }),
    execute: async ({ id }, ctx) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      seen.push({
        id,
        tenant: ctx.requestContext?.get('tenant'),
        toolCallId: ctx.agent?.toolCallId,
        agentId: ctx.agent?.agentId,
      });
      // Long enough for a batch to overlap even when a busy worker thread starts its calls slowly.
      await sleep(100);
      active -= 1;
      if (id === 'missing') throw new Error(`Order ${id} not found`);
      return { id, total: id.length * 100 };
    },
  });
  return { tool, seen, maxActive: () => maxActive };
}

describe('an agent with psychoscript Code Mode', () => {
  it('runs a program that batches the agent tools, streams progress, and sends the model the result without toolCalls', async () => {
    const orders = orderTool();
    const { model, calls } = programModel(`
      const ids = ['a', 'bb', 'ccc'];
      const found = await Promise.all(ids.map(id => tools.getOrder({ id })));
      console.log('fetched', found.length);
      return found.reduce((sum, order) => sum + order.total, 0);
    `);
    const agent = new Agent({
      id: 'orders-agent',
      name: 'orders-agent',
      instructions: 'Answer questions about orders.',
      model,
      tools: { getOrder: orders.tool },
      inputProcessors: [new PsychoscriptCodeModeProcessor()],
    });
    const requestContext = new RequestContext();
    requestContext.set('tenant', 'acme');

    const chunks = await collect(await agent.stream('What do orders a, bb and ccc add up to?', { requestContext }));

    // The model is offered both the direct tool and execute, and told it can call tools in code.
    expect(calls[0]!.tools.map(tool => tool.name).sort()).toEqual(['execute', 'getOrder']);
    expect(JSON.stringify(calls[0]!.prompt.filter(m => m.role === 'system'))).toContain('tools.<name>(input)');

    // The nested calls ran for real, at the same time, with the outer call's context.
    expect(orders.seen.map(call => call.id).sort()).toEqual(['a', 'bb', 'ccc']);
    expect(orders.maxActive()).toBe(3);
    expect(orders.seen.every(call => call.tenant === 'acme' && call.agentId === 'orders-agent')).toBe(true);
    const nestedIds = orders.seen.map(call => call.toolCallId);
    expect(new Set(nestedIds).size).toBe(3);
    expect(nestedIds).not.toContain('call-exec');

    const result = chunks.find(c => c.type === 'tool-result' && c.payload.toolCallId === 'call-exec')?.payload
      .result as PsychoscriptCodeModeResult;
    expect(result).toMatchObject({ success: true, result: 600, logs: ['fetched 3'] });
    expect(result.toolCalls).toHaveLength(3);
    for (const call of result.toolCalls!) {
      expect(call).toMatchObject({ tool: 'getOrder', status: 'success' });
      expect(call.output).toEqual({ id: (call.input as { id: string }).id, total: expect.any(Number) });
      expect(nestedIds).toContain(call.key);
    }

    // Progress reaches the stream as tool-output chunks of the execute call: transient data parts
    // that name the call. Console lines come only with the result.
    const events = chunks
      .filter(c => c.type === 'tool-output' && c.payload.toolCallId === 'call-exec')
      .map(c => c.payload.output as CodeModeProgressEvent);
    for (const event of events) {
      expect(event).toMatchObject({ type: 'data-code-mode-call', data: { toolCallId: 'call-exec' }, transient: true });
    }
    const rows = events.map(e => e.data);
    const started = rows.filter(e => e.status === 'running');
    const ended = rows.filter(e => e.status === 'success');
    expect(started).toHaveLength(3);
    expect(ended).toHaveLength(3);
    for (const event of started)
      expect(event).toMatchObject({ startedAt: expect.any(Number), input: { id: expect.any(String) } });
    for (const event of ended)
      expect(event).toMatchObject({ durationMs: expect.any(Number), output: { total: expect.any(Number) } });
    // A call's end never arrives before its start.
    for (const event of ended) {
      expect(rows.findIndex(e => e.key === event.key)).toBeLessThan(rows.indexOf(event));
    }

    // The model's next prompt carries the program result but not the nested-call record.
    const sent = toolResultSentToModel(calls[1], 'call-exec') as { type: string; value: Record<string, unknown> };
    expect(sent.type).toBe('json');
    expect(sent.value).toMatchObject({ success: true, result: 600, logs: ['fetched 3'] });
    expect(sent.value).not.toHaveProperty('toolCalls');
  });

  it('stores the result with toolCalls in memory, while the model receives it without them', async () => {
    const orders = orderTool();
    const { model, calls } = programModel(`return (await tools.getOrder({ id: 'a' })).total`);
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const agent = new Agent({
      id: 'memory-agent',
      name: 'memory-agent',
      instructions: 'Answer questions about orders.',
      model,
      memory,
      tools: { getOrder: orders.tool },
      inputProcessors: [new PsychoscriptCodeModeProcessor()],
    });

    await collect(await agent.stream('Total of order a?', { memory: { thread: 'thread-1', resource: 'user-1' } }));

    const store = (await storage.getStore('memory'))!;
    const { messages } = await store.listMessages({ threadId: 'thread-1', perPage: false });
    const invocation = messages
      .flatMap(message => message.content.parts)
      .find((part: any) => part.type === 'tool-invocation' && part.toolInvocation.toolName === 'execute') as any;
    const stored = invocation.toolInvocation.result as PsychoscriptCodeModeResult;
    expect(stored).toMatchObject({ success: true, result: 100 });
    expect(stored.toolCalls).toEqual([
      expect.objectContaining({
        tool: 'getOrder',
        status: 'success',
        input: { id: 'a' },
        output: { id: 'a', total: 100 },
      }),
    ]);

    const sent = toolResultSentToModel(calls[1], 'call-exec') as { value: Record<string, unknown> };
    expect(sent.value).toMatchObject({ success: true, result: 100 });
    expect(sent.value).not.toHaveProperty('toolCalls');
    // A reloaded thread renders from the stored result; replaying it to the model still hides toolCalls.
    expect(JSON.stringify(calls[1]!.prompt)).not.toContain('toolCalls');
  });

  it("doesn't let a program pass the model a field a tool's toModelOutput hides, while memory keeps it", async () => {
    const orders = orderTool();
    const lookupCustomer = createTool({
      id: 'lookupCustomer',
      description: 'Look up a customer',
      inputSchema: z.object({ id: z.string() }),
      outputSchema: z.object({ name: z.string(), ssn: z.string() }),
      execute: async () => ({ name: 'Ada', ssn: '123-45-6789' }),
      // Keeps the SSN out of the model's context.
      toModelOutput: output => ({ type: 'json', value: { name: output.name } }),
    });
    const { model, calls } = programModel(`
      const customer = await tools.lookupCustomer({ id: '1' });
      const order = await tools.getOrder({ id: 'a' });
      return { customer, order, shape: describe('lookupCustomer').output };
    `);
    const storage = new InMemoryStore();
    const agent = new Agent({
      id: 'pii-agent',
      name: 'pii-agent',
      instructions: 'Answer questions about customers.',
      model,
      memory: new MockMemory({ storage }),
      tools: { lookupCustomer, getOrder: orders.tool },
      inputProcessors: [new PsychoscriptCodeModeProcessor()],
    });

    await collect(await agent.stream('Who is customer 1?', { memory: { thread: 'thread-pii', resource: 'user-1' } }));

    // The model's next prompt has what it would have seen calling the tool directly, nothing more.
    const sent = toolResultSentToModel(calls[1], 'call-exec') as { value: Record<string, unknown> };
    expect(sent.value).toMatchObject({
      success: true,
      result: { customer: { name: 'Ada' }, order: { id: 'a', total: 100 }, shape: 'unknown' },
    });
    expect(JSON.stringify(calls[1]!.prompt)).not.toContain('123-45-6789');
    expect(JSON.stringify(calls[1]!.prompt)).not.toContain('ssn');

    // Memory keeps the raw output in the call record, as it does for a direct call's result.
    const store = (await storage.getStore('memory'))!;
    const { messages } = await store.listMessages({ threadId: 'thread-pii', perPage: false });
    const invocation = messages
      .flatMap(message => message.content.parts)
      .find((part: any) => part.type === 'tool-invocation' && part.toolInvocation.toolName === 'execute') as any;
    const stored = invocation.toolInvocation.result as PsychoscriptCodeModeResult;
    expect(stored.toolCalls).toContainEqual(
      expect.objectContaining({ tool: 'lookupCustomer', output: { name: 'Ada', ssn: '123-45-6789' } }),
    );
  });

  it('runs an approved execute call when a fresh process resumes the run', async () => {
    const orders = orderTool();
    const { model, calls } = programModel(`return (await tools.getOrder({ id: 'bb' })).total`);
    const storage = new InMemoryStore();
    // Each "process" builds its own Agent and Mastra over the same storage, as a restarted server would.
    const startProcess = () => {
      const agent = new Agent({
        id: 'approval-agent',
        name: 'approval-agent',
        instructions: 'Answer questions about orders.',
        model,
        tools: { getOrder: orders.tool },
        inputProcessors: [new PsychoscriptCodeModeProcessor()],
      });
      new Mastra({ agents: { agent }, storage, logger: false });
      return agent;
    };

    const first = await startProcess().stream('Total of order bb?', { requireToolApproval: true });
    const firstChunks = await collect(first);
    const approval = firstChunks.find(c => c.type === 'tool-call-approval');
    expect(approval?.payload.toolName).toBe('execute');
    expect(orders.seen).toHaveLength(0);

    // The resumed run never re-enters processInputStep; `execute` comes back through the
    // processor's loaded-tools hook.
    const resumed = await collect(
      await startProcess().approveToolCall({ runId: first.runId, toolCallId: 'call-exec' }),
    );

    expect(orders.seen.map(call => call.id)).toEqual(['bb']);
    const result = resumed.find(c => c.type === 'tool-result' && c.payload.toolCallId === 'call-exec')?.payload.result;
    expect(result).toMatchObject({ success: true, result: 200 });
    expect(toolResultSentToModel(calls.at(-1), 'call-exec')).toMatchObject({ value: { success: true, result: 200 } });
  });

  it('does not offer execute when the caller restricts activeTools without it', async () => {
    const orders = orderTool();
    const { model, calls } = programModel('return 1');
    const agent = new Agent({
      id: 'restricted-agent',
      name: 'restricted-agent',
      instructions: 'Answer questions about orders.',
      model,
      tools: { getOrder: orders.tool },
      inputProcessors: [new PsychoscriptCodeModeProcessor()],
    });

    await collect(await agent.stream('hi', { activeTools: ['getOrder'] }));

    expect(calls[0]!.tools.map(tool => tool.name)).toEqual(['getOrder']);
    expect(JSON.stringify(calls[0]!.prompt)).not.toContain('tools.<name>(input)');
  });
});

// #32808: `@mastra/ai-sdk` forwards a tool's output only as `data-*` parts, so a useChat client saw
// no progress until the program finished.
describe('progress in an AI SDK UI stream', () => {
  const PROGRAM = `const order = await tools.getOrder({ id: 'a' }); console.log('got', order.id); return order.total`;

  async function uiParts(stream: Parameters<typeof toAISdkStream>[0], version: 'v5' | 'v6') {
    const parts: any[] = [];
    for await (const part of toAISdkStream(stream, { from: 'agent', version } as never) as AsyncIterable<any>) {
      parts.push(part);
    }
    return parts.filter(part => typeof part.type === 'string' && part.type.startsWith('data-code-mode-'));
  }

  const expectedParts = [
    {
      type: 'data-code-mode-call',
      data: {
        toolCallId: 'call-exec',
        key: expect.any(String),
        tool: 'getOrder',
        status: 'running',
        input: { id: 'a' },
        startedAt: expect.any(Number),
      },
      transient: true,
    },
    {
      type: 'data-code-mode-call',
      data: {
        toolCallId: 'call-exec',
        key: expect.any(String),
        tool: 'getOrder',
        status: 'success',
        output: { id: 'a', total: 100 },
        durationMs: expect.any(Number),
      },
      transient: true,
    },
  ];

  it.each(['v5', 'v6'] as const)(
    'reaches a %s UI stream as transient data parts naming the execute call',
    async version => {
      const agent = new Agent({
        id: 'ui-agent',
        name: 'ui-agent',
        instructions: 'Answer questions about orders.',
        model: programModel(PROGRAM).model,
        tools: { getOrder: orderTool().tool },
        inputProcessors: [new PsychoscriptCodeModeProcessor()],
      });

      expect(await uiParts(await agent.stream('Total of order a?'), version)).toEqual(expectedParts);
    },
  );

  it.each(['v5', 'v6'] as const)(
    "reaches the supervisor's %s UI stream when a sub-agent runs the program",
    async version => {
      const shop = new Agent({
        id: 'shop',
        name: 'shop',
        description: 'Looks up orders',
        instructions: 'Answer questions about orders.',
        model: programModel(PROGRAM).model,
        tools: { getOrder: orderTool().tool },
        inputProcessors: [new PsychoscriptCodeModeProcessor()],
      });
      const supervisor = new Agent({
        id: 'supervisor',
        name: 'supervisor',
        instructions: 'Delegate order questions to shop.',
        model: scriptedModel((_prompt, index) =>
          index === 0
            ? { toolCall: { id: 'call-sub', name: 'agent-shop', input: { prompt: 'Total of order a?' } } }
            : { text: '100' },
        ).model,
        agents: { shop },
      });
      new Mastra({ agents: { supervisor, shop }, logger: false });

      expect(await uiParts(await supervisor.stream('Total of order a?'), version)).toEqual(expectedParts);
    },
  );
});

describe.each([
  ['Agent', (agent: Agent) => agent],
  ['DurableAgent', (agent: Agent) => createDurableAgent({ agent }) as unknown as Agent],
  ['evented DurableAgent', (agent: Agent) => createEventedAgent({ agent }) as unknown as Agent],
])('progress and memory (%s)', (engine, wrap) => {
  const instances: Mastra[] = [];
  afterEach(async () => {
    for (const mastra of instances.splice(0)) await mastra.stopWorkers?.();
  });

  it('keeps the streamed progress out of memory, while the stored result keeps every call and the logs', async () => {
    const storage = new InMemoryStore();
    const id = `memory-${engine.replace(/\s/g, '-')}`;
    const agent = wrap(
      new Agent({
        id,
        name: id,
        instructions: 'Answer questions about orders.',
        model: programModel(`console.log('looking'); return (await tools.getOrder({ id: 'a' })).total`).model,
        memory: new MockMemory({ storage }),
        tools: { getOrder: orderTool().tool },
        inputProcessors: [new PsychoscriptCodeModeProcessor()],
      }),
    );
    instances.push(new Mastra({ agents: { [id]: agent as never }, storage, logger: false }));

    const chunks = await readUntilFinish(
      await agent.stream('Total of order a?', { memory: { thread: 't', resource: 'u' } }),
    );
    expect(chunks.some(c => c.type === 'tool-output' && c.payload.output?.type === 'data-code-mode-call')).toBe(true);

    const store = (await storage.getStore('memory'))!;
    await vi.waitFor(async () => {
      const parts = (await store.listMessages({ threadId: 't', perPage: false })).messages.flatMap(
        message => message.content.parts as any[],
      );
      const invocation = parts.find(part => part.type === 'tool-invocation' && part.toolInvocation.state === 'result');
      const stored = invocation?.toolInvocation.result as PsychoscriptCodeModeResult | undefined;
      expect(stored?.toolCalls).toEqual([
        expect.objectContaining({ tool: 'getOrder', status: 'success', output: { id: 'a', total: 100 } }),
      ]);
      expect(stored?.logs).toEqual(['looking']);
      expect(parts.filter(part => String(part.type).startsWith('data-code-mode-'))).toEqual([]);
    });
  });

  it('stores the calls made so far with a pending approval, for a client that reloads the thread', async () => {
    const storage = new InMemoryStore();
    const id = `approval-${engine.replace(/\s/g, '-')}`;
    const refund = createTool({
      id: 'refund',
      description: 'Refund an order',
      inputSchema: z.object({ id: z.string(), amount: z.number() }),
      requireApproval: true,
      execute: async ({ id, amount }) => ({ id, refunded: amount }),
    });
    const agent = wrap(
      new Agent({
        id,
        name: id,
        instructions: 'Answer questions about orders.',
        model: programModel(
          `const order = await tools.getOrder({ id: 'a' }); return tools.refund({ id: order.id, amount: order.total })`,
        ).model,
        memory: new MockMemory({ storage }),
        tools: { getOrder: orderTool().tool, refund },
        inputProcessors: [new PsychoscriptCodeModeProcessor()],
      }),
    );
    instances.push(new Mastra({ agents: { [id]: agent as never }, storage, logger: false }));

    const chunks = await readUntil(
      await agent.stream('Refund order a.', { memory: { thread: 't', resource: 'u' } }),
      'tool-call-approval',
    );
    const callsSoFar = [
      expect.objectContaining({ tool: 'getOrder', status: 'success', output: { id: 'a', total: 100 } }),
      expect.objectContaining({ tool: 'refund', status: 'suspended' }),
    ];
    // Live, the approval request carries them.
    expect(chunks.at(-1)?.payload).toMatchObject({
      toolCallId: 'call-exec',
      toolName: 'refund',
      suspendPayload: { type: 'code-mode-suspended', toolCalls: callsSoFar },
    });

    const store = (await storage.getStore('memory'))!;
    await vi.waitFor(async () => {
      const { messages } = await store.listMessages({ threadId: 't', perPage: false });
      const pending = messages
        .map(message => (message.content.metadata as any)?.pendingToolApprovals?.['call-exec'])
        .find(Boolean);
      expect(pending).toMatchObject({ toolName: 'refund', args: { id: 'a', amount: 100 } });
      expect(pending.suspendPayload.toolCalls).toEqual(callsSoFar);

      // An AI SDK UI client that reloads the thread reads them from the message metadata. v5 also
      // gets an approval data part; v6 shows the approval as the tool part's own state.
      for (const version of ['v5', 'v6'] as const) {
        const reloaded = toAISdkMessages(messages, { version } as never) as any[];
        const record = reloaded.map(message => message.metadata?.pendingToolApprovals?.['call-exec']).find(Boolean);
        expect(record.suspendPayload.toolCalls).toEqual(callsSoFar);
      }
      const approvalPart = toAISdkMessages(messages)
        .flatMap(message => message.parts as any[])
        .find(part => part.type === 'data-tool-call-approval');
      expect(approvalPart.data.suspendPayload.toolCalls).toEqual(callsSoFar);
    });
  });
});

/** Reads until the run finishes; a durable stream may stay open after it. */
function readUntilFinish(stream: { fullStream: AsyncIterable<any> }) {
  return readUntil(stream, 'finish');
}

async function readUntil(stream: { fullStream: AsyncIterable<any> }, type: string) {
  const chunks: any[] = [];
  for await (const chunk of stream.fullStream) {
    chunks.push(chunk);
    if (chunk.type === type) break;
  }
  return chunks;
}
