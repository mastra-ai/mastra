/**
 * An agent with the Code Mode processor, driven by a scripted model: the model writes a program, the
 * program calls the agent's real tools, and the stream, the next prompt and memory carry the result.
 */
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { PsychoscriptCodeModeProcessor } from '../processor';
import { collect, programModel, sleep, toolResultSentToModel } from '../test-utils';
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
      await sleep(30);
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
    expect(JSON.stringify(calls[0]!.prompt.filter(m => m.role === 'system'))).toContain('tools[\\"<name>\\"](input)');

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

    // Progress reaches the stream as tool-output chunks of the execute call, in contract shape.
    const events = chunks
      .filter(c => c.type === 'tool-output' && c.payload.toolCallId === 'call-exec')
      .map(c => c.payload.output as CodeModeProgressEvent);
    const started = events.filter(e => e.type === 'code-mode-call' && e.status === 'running');
    const ended = events.filter(e => e.type === 'code-mode-call' && e.status === 'success');
    expect(started).toHaveLength(3);
    expect(ended).toHaveLength(3);
    for (const event of started)
      expect(event).toMatchObject({ startedAt: expect.any(Number), input: { id: expect.any(String) } });
    for (const event of ended)
      expect(event).toMatchObject({ durationMs: expect.any(Number), output: { total: expect.any(Number) } });
    expect(events).toContainEqual({ type: 'code-mode-log', message: 'fetched 3' });
    // A call's end never arrives before its start.
    for (const event of ended) {
      const key = (event as { key: string }).key;
      expect(events.findIndex(e => (e as { key?: string }).key === key)).toBeLessThan(events.indexOf(event));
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
    expect(JSON.stringify(calls[0]!.prompt)).not.toContain('tools[\\"<name>\\"]');
  });
});
