/**
 * Durable Code Mode inside a real agent: nested approval and suspend park the `execute` call on a
 * checkpoint in the server cache, and the program resumes from it, in the same process or a
 * fresh Agent and Mastra over the same storage and cache.
 */
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { PsychoscriptCodeModeProcessor } from '../processor';
import { collect, programModel, scriptedModel, SharedTestCache, sleep, toolResultCount } from '../test-utils';
import { createPsychoscriptTool } from '../tool';
import type { CodeModeProgressEvent, CodeModeSuspendPayload, PsychoscriptCodeModeResult } from '../types';

/** Tools that count how often each one really ran. */
function shopTools() {
  const ran = {
    getOrder: 0,
    refund: 0,
    askSize: 0,
    step: [] as number[],
    waitForAbort: 0,
    guardedRefund: 0,
    delegating: [] as Array<{ resumeData: unknown }>,
    approvalChecks: [] as unknown[],
  };
  let releaseWait = false;
  const tools = {
    conditionalRefund: createTool({
      id: 'conditionalRefund',
      description: 'Refunds; large amounts need approval',
      inputSchema: z.object({ amount: z.number() }),
      requireApproval: (input: { amount: number }, context?: unknown) => {
        ran.approvalChecks.push(context);
        return input.amount > 100;
      },
      execute: async ({ amount }) => ({ amount }),
    }),
    guardedRefund: createTool({
      id: 'guardedRefund',
      description: 'Refund an order inside the refund window',
      inputSchema: z.object({ id: z.string(), amount: z.number().max(500) }),
      requireApproval: true,
      beforeApproval: async ({ id }) => (id === 'old' ? { proceed: false, output: 'Refund window closed' } : undefined),
      execute: async ({ id, amount }) => {
        ran.guardedRefund += 1;
        return { refunded: id, amount };
      },
    }),
    delegating: createTool({
      id: 'delegating',
      description: 'Stands in for a sub-agent that asks for approval of its own tool',
      inputSchema: z.object({}),
      execute: async (_input, ctx) => {
        ran.delegating.push({ resumeData: ctx.agent?.resumeData });
        if (!ctx.agent?.resumeData) {
          return ctx.agent?.suspend(
            { inner: true },
            { requireToolApproval: { toolName: 'innerWrite', args: { path: '/x' } }, runId: 'sub-run-1' },
          );
        }
        return { delegated: ctx.agent.resumeData };
      },
    }),
    getOrder: createTool({
      id: 'getOrder',
      description: 'Look up an order',
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => {
        ran.getOrder += 1;
        return { id, total: 100 };
      },
    }),
    refund: createTool({
      id: 'refund',
      description: 'Refund an order',
      inputSchema: z.object({ id: z.string(), amount: z.number() }),
      requireApproval: true,
      execute: async ({ id, amount }) => {
        ran.refund += 1;
        return { refunded: id, amount };
      },
    }),
    askSize: createTool({
      id: 'askSize',
      description: 'Ask the customer for a size',
      inputSchema: z.object({ question: z.string() }),
      suspendSchema: z.object({ question: z.string() }),
      resumeSchema: z.object({ size: z.string() }),
      execute: async ({ question }, ctx) => {
        ran.askSize += 1;
        if (!ctx.agent?.resumeData) return ctx.agent?.suspend({ question });
        return { size: ctx.agent.resumeData.size };
      },
    }),
    slowStep: createTool({
      id: 'slowStep',
      description: 'A slow step with a side effect',
      inputSchema: z.object({ n: z.number() }),
      execute: async ({ n }) => {
        await sleep(50);
        ran.step.push(n);
        return { n };
      },
    }),
    readStep: createTool({
      id: 'readStep',
      description: 'A step that only reads',
      inputSchema: z.object({ n: z.number() }),
      mcp: { annotations: { readOnlyHint: true } },
      execute: async ({ n }) => ({ n }),
    }),
    slowRead: createTool({
      id: 'slowRead',
      description: 'A read that takes a moment',
      inputSchema: z.object({ n: z.number() }),
      mcp: { annotations: { readOnlyHint: true } },
      execute: async ({ n }) => {
        await sleep(50);
        return { n };
      },
    }),
    idempotentStep: createTool({
      id: 'idempotentStep',
      description: 'A step that is safe to repeat',
      inputSchema: z.object({ n: z.number() }),
      mcp: { annotations: { idempotentHint: true } },
      execute: async ({ n }) => ({ n }),
    }),
    write: createTool({
      id: 'write',
      description: 'A write that takes a moment',
      inputSchema: z.object({ n: z.number() }),
      execute: async ({ n }) => {
        await sleep(20);
        ran.step.push(n);
        return { n };
      },
    }),
    step: createTool({
      id: 'step',
      description: 'A step with a side effect',
      inputSchema: z.object({ n: z.number() }),
      execute: async ({ n }) => {
        ran.step.push(n);
        return { n };
      },
    }),
    waitForAbort: createTool({
      id: 'waitForAbort',
      description: 'Waits until aborted, or returns once released',
      inputSchema: z.object({}),
      execute: async (_input, ctx) => {
        ran.waitForAbort += 1;
        if (releaseWait) return { released: true };
        return new Promise((_resolve, reject) =>
          ctx.abortSignal?.addEventListener('abort', () => reject(new Error('aborted'))),
        );
      },
    }),
  };
  return { tools, ran, release: () => (releaseWait = true) };
}

/** The nested-call events streamed for the `execute` call. */
function callEvents(chunks: any[]) {
  return chunks
    .filter(c => c.type === 'tool-output' && c.payload.toolCallId === 'call-exec')
    .map(c => (c.payload.output as CodeModeProgressEvent).data);
}

function executeResult(chunks: any[], toolCallId = 'call-exec') {
  return chunks.find(c => c.type === 'tool-result' && c.payload.toolCallId === toolCallId)?.payload.result as
    | PsychoscriptCodeModeResult
    | undefined;
}

const REFUND_PROGRAM = `
  const order = await tools.getOrder({ id: 'a' });
  console.log('refunding', order.id);
  const refund = await tools.refund({ id: order.id, amount: order.total });
  return refund;
`;

const DELEGATING_PROGRAM = 'return await tools.delegating({})';

describe('nested approval', () => {
  /** Each call builds a fresh Agent and Mastra over the same storage and cache, as a restarted server would. */
  function shop(code: string, options: { memory?: boolean; model?: ReturnType<typeof programModel> } = {}) {
    const { tools, ran } = shopTools();
    const { model, calls } = options.model ?? programModel(code);
    const storage = new InMemoryStore();
    const cache = new SharedTestCache();
    const startProcess = () => {
      const agent = new Agent({
        id: 'shop',
        name: 'shop',
        instructions: 'Help with orders.',
        model,
        tools,
        ...(options.memory ? { memory: new MockMemory({ storage }) } : {}),
        inputProcessors: [new PsychoscriptCodeModeProcessor()],
      });
      const mastra = new Mastra({ agents: { agent }, storage, cache, logger: false });
      return { agent, mastra };
    };
    return { startProcess, ran, calls, cache };
  }

  it('asks for approval with the nested tool and its input, then runs only the approved call on approve', async () => {
    const { startProcess, ran, cache } = shop(REFUND_PROGRAM);
    const { agent } = startProcess();

    const first = await agent.stream('Refund order a');
    const firstChunks = await collect(first);

    const approval = firstChunks.find(c => c.type === 'tool-call-approval');
    expect(approval?.payload).toMatchObject({
      toolCallId: 'call-exec',
      toolName: 'refund',
      args: { id: 'a', amount: 100 },
    });
    expect(ran).toMatchObject({ getOrder: 1, refund: 0 });
    // The client saw the nested call park before the run suspended.
    expect(callEvents(firstChunks).map(e => [e.tool, e.status])).toEqual([
      ['getOrder', 'running'],
      ['getOrder', 'success'],
      ['refund', 'running'],
      ['refund', 'suspended'],
    ]);
    const [parked] = await cache.checkpoints();
    expect(parked?.record.phase).toBe('suspended');

    const resumed = await collect(await agent.approveToolCall({ runId: first.runId, toolCallId: 'call-exec' }));

    // The line logged before the pause is in the snapshot and comes back with the result.
    expect(executeResult(resumed)).toMatchObject({
      success: true,
      result: { refunded: 'a', amount: 100 },
      logs: ['refunding a'],
    });
    expect(ran).toMatchObject({ getOrder: 1, refund: 1 });
    expect(executeResult(resumed)?.toolCalls?.map(c => [c.tool, c.status])).toEqual([
      ['getOrder', 'success'],
      ['refund', 'success'],
    ]);
    // A finished program leaves no checkpoint behind.
    expect(await cache.checkpoints()).toEqual([]);
  });

  it('resumes an approved program in a fresh Agent and Mastra over the same storage and cache', async () => {
    const { startProcess, ran } = shop(REFUND_PROGRAM);

    const first = await startProcess().agent.stream('Refund order a');
    expect((await collect(first)).some(c => c.type === 'tool-call-approval')).toBe(true);

    const resumed = await collect(
      await startProcess().agent.approveToolCall({ runId: first.runId, toolCallId: 'call-exec' }),
    );

    expect(executeResult(resumed)).toMatchObject({
      success: true,
      result: { refunded: 'a', amount: 100 },
      logs: ['refunding a'],
    });
    expect(ran).toMatchObject({ getOrder: 1, refund: 1 });
    // The resumed stream replays the rows finished before the suspension.
    expect(callEvents(resumed).map(e => [e.tool, e.status])).toEqual([
      ['getOrder', 'running'],
      ['getOrder', 'success'],
      ['refund', 'running'],
      ['refund', 'success'],
    ]);
  });

  it('lets a sibling call in flight finish before suspending, so approving does not run it again', async () => {
    const { startProcess, ran } = shop(`
      const [slow, refund] = await Promise.all([
        tools.slowStep({ n: 7 }),
        tools.refund({ id: 'a', amount: 1 }),
      ]);
      return [slow.n, refund.amount];
    `);
    const first = await startProcess().agent.stream('Refund order a');
    const firstChunks = await collect(first);
    expect(firstChunks.some(c => c.type === 'tool-call-approval')).toBe(true);
    expect(ran.step).toEqual([7]);

    const resumed = await collect(
      await startProcess().agent.approveToolCall({ runId: first.runId, toolCallId: 'call-exec' }),
    );

    expect(executeResult(resumed)).toMatchObject({ success: true, result: [7, 1] });
    expect(ran.step).toEqual([7]);
    expect(ran.refund).toBe(1);
  });

  it('never runs the nested tool when the approval is declined', async () => {
    const { startProcess, ran } = shop(REFUND_PROGRAM);
    const { agent } = startProcess();

    const first = await agent.stream('Refund order a');
    await collect(first);
    const declined = await collect(await agent.declineToolCall({ runId: first.runId, toolCallId: 'call-exec' }));

    expect(ran).toMatchObject({ getOrder: 1, refund: 0 });
    // Declining denies the whole execute call: no program result.
    expect(executeResult(declined)).toBeUndefined();
  });

  it('asks again instead of running the tool when the same tool call id and code come back after a decline', async () => {
    // Tool call ids repeat across loop iterations: the model calls the same program under the
    // declined call's id. The declined call's checkpoint must not count as an approval. Mastra
    // renames the repeated id (#31609), so count every result the model got back.
    const script = scriptedModel(prompt => {
      const answered = toolResultCount(prompt);
      return answered < 2
        ? { toolCall: { id: 'call-exec', name: 'execute', input: { code: REFUND_PROGRAM } } }
        : { text: 'done' };
    });
    const { startProcess, ran } = shop(REFUND_PROGRAM, { model: script });
    const { agent } = startProcess();

    const first = await agent.stream('Refund order a');
    await collect(first);
    const afterDecline = await collect(await agent.declineToolCall({ runId: first.runId, toolCallId: 'call-exec' }));

    expect(ran.refund).toBe(0);
    // The repeated call starts over and asks for approval of its own refund.
    const approvals = afterDecline.filter(c => c.type === 'tool-call-approval');
    expect(approvals.map(c => c.payload.toolName)).toEqual(['refund']);
    expect(ran.getOrder).toBe(2);

    // One approval runs the repeated call's refund: its checkpoint counts it as the second
    // invocation, not the declined one's (#32731).
    const repeatedCallId = approvals[0].payload.toolCallId;
    expect(repeatedCallId).toMatch(/^call-exec_/);
    const approved = await collect(await agent.approveToolCall({ runId: first.runId, toolCallId: repeatedCallId }));
    expect(approved.some(c => c.type === 'tool-call-approval')).toBe(false);
    expect(executeResult(approved, repeatedCallId)).toMatchObject({
      success: true,
      result: { refunded: 'a', amount: 100 },
    });
    expect(ran).toMatchObject({ getOrder: 2, refund: 1 });
  });

  it('asks again when a rerun finds the approval request was never handed to the agent run', async () => {
    // Stands in for a crash after the checkpoint was written but before the agent run stored the
    // approval request: the rerun must not treat the checkpoint as an approval.
    const { tools, ran } = shopTools();
    const cache = new SharedTestCache();
    const tool = createPsychoscriptTool({ tools, checkpoints: { cache } });
    const suspends: unknown[] = [];
    const context = (suspend: (payload: unknown, options: unknown) => Promise<void>) =>
      ({
        runId: 'run-1',
        agent: {
          toolCallId: 'call-exec',
          messages: [],
          getMessages: () => conversation({ state: 'call', pendingApproval: false }),
          suspend,
        },
      }) as never;

    await expect(
      tool.execute!(
        { code: REFUND_PROGRAM },
        context(async () => {
          throw new Error('process died');
        }),
      ),
    ).rejects.toThrow('process died');
    expect((await cache.checkpoints())[0]?.record.phase).toBe('pending-approval');

    await tool.execute!(
      { code: REFUND_PROGRAM },
      context(async (_payload, options) => void suspends.push(options)),
    );
    expect(ran).toMatchObject({ getOrder: 1, refund: 0 });
    expect(suspends).toEqual([{ requireToolApproval: { toolName: 'refund', args: { id: 'a', amount: 100 } } }]);

    // Handed over this time; the rerun after approval runs the refund.
    const result = await tool.execute!(
      { code: REFUND_PROGRAM },
      context(async () => {}),
    );
    expect(result).toMatchObject({ success: true, result: { refunded: 'a', amount: 100 } });
    expect(ran).toMatchObject({ getOrder: 1, refund: 1 });
  });

  it('starts over and asks again when the approval comes after the checkpoint expired', async () => {
    const { startProcess, ran, cache } = shop(REFUND_PROGRAM);
    const { agent } = startProcess();
    const first = await agent.stream('Refund order a');
    await collect(first);

    const [parked] = await cache.checkpoints();
    await cache.delete(parked!.key);
    const resumed = await collect(await agent.approveToolCall({ runId: first.runId, toolCallId: 'call-exec' }));

    // The approval belonged to the lost checkpoint: the rerun's refund needs its own.
    expect(resumed.filter(c => c.type === 'tool-call-approval').map(c => c.payload.toolName)).toEqual(['refund']);
    expect(ran).toMatchObject({ getOrder: 2, refund: 0 });
  });

  it("evaluates the run's function-form requireToolApproval for each nested call", async () => {
    const { startProcess, ran } = shop(`
      const order = await tools.getOrder({ id: 'a' });
      await tools.step({ n: 1 });
      return order.total;
    `);
    const { agent } = startProcess();
    const asked: string[] = [];
    const first = await agent.stream('go', {
      requireToolApproval: ({ toolName }) => {
        asked.push(toolName);
        return toolName === 'step';
      },
    });
    const chunks = await collect(first);

    expect(asked).toEqual(['execute', 'getOrder', 'step']);
    expect(chunks.find(c => c.type === 'tool-call-approval')?.payload).toMatchObject({
      toolName: 'step',
      args: { n: 1 },
    });
    expect(ran.getOrder).toBe(1);
    expect(ran.step).toEqual([]);

    const resumed = await collect(await agent.approveToolCall({ runId: first.runId, toolCallId: 'call-exec' }));
    expect(executeResult(resumed)).toMatchObject({ success: true, result: 100 });
    expect(ran.step).toEqual([1]);
  });

  it("runs the tool's input validation and beforeApproval hook before asking, as a catchable error", async () => {
    const { startProcess, ran } = shop(`
      const errors = [];
      for (const input of [{ id: 'old', amount: 1 }, { id: 'a', amount: 9999 }]) {
        try { await tools.guardedRefund(input) } catch (e) { errors.push(e.message) }
      }
      return errors;
    `);
    const chunks = await collect(await startProcess().agent.stream('go'));

    expect(chunks.some(c => c.type === 'tool-call-approval')).toBe(false);
    const [closed, invalid] = executeResult(chunks)?.result as string[];
    expect(closed).toBe('Refund window closed');
    expect(invalid).toMatch(/amount/);
    expect(ran.guardedRefund).toBe(0);
  });

  it("asks for a sub-agent's own approval and hands the approval back to it on resume", async () => {
    const { tools, ran } = shopTools();
    const cache = new SharedTestCache();
    const tool = createPsychoscriptTool({ tools, checkpoints: { cache } });
    const suspends: unknown[] = [];
    const context = {
      runId: 'run-1',
      agent: {
        toolCallId: 'call-exec',
        messages: [],
        getMessages: () => conversation({ state: 'call', pendingApproval: false, code: DELEGATING_PROGRAM }),
        suspend: async (_payload: unknown, options: unknown) => void suspends.push(options),
      },
    } as never;

    await tool.execute!({ code: DELEGATING_PROGRAM }, context);
    expect(suspends).toEqual([{ requireToolApproval: { toolName: 'innerWrite', args: { path: '/x' } } }]);

    const result = await tool.execute!({ code: DELEGATING_PROGRAM }, context);
    expect(result).toMatchObject({ success: true, result: { delegated: { approved: true } } });
    expect(ran.delegating.map(call => call.resumeData)).toEqual([undefined, { approved: true }]);
  });

  // #32731: the sub-agent's program parked before its step's message joined the sub-agent's
  // conversation, so the first approval was refused and asked again.
  it("runs a sub-agent's gated nested call on the supervisor's first approval", async () => {
    const { tools, ran } = shopTools();
    const storage = new InMemoryStore();
    const shop = new Agent({
      id: 'shop',
      name: 'shop',
      description: 'Refunds orders',
      instructions: 'Help with orders.',
      model: programModel(REFUND_PROGRAM).model,
      tools,
      memory: new MockMemory({ storage }),
      inputProcessors: [new PsychoscriptCodeModeProcessor()],
    });
    const supervisor = new Agent({
      id: 'supervisor',
      name: 'supervisor',
      instructions: 'Delegate order work to shop.',
      model: scriptedModel((prompt, index) =>
        index === 0
          ? { toolCall: { id: 'call-sub', name: 'agent-shop', input: { prompt: 'Refund order a' } } }
          : { text: 'Refunded.' },
      ).model,
      agents: { shop },
      memory: new MockMemory({ storage }),
    });
    new Mastra({ agents: { supervisor, shop }, storage, cache: new SharedTestCache(), logger: false });
    const memory = { thread: 'thread-sub', resource: 'user-1' };

    const first = await supervisor.stream('Refund order a', { memory });
    const approval = (await collect(first)).find(c => c.type === 'tool-call-approval');
    expect(approval?.payload).toMatchObject({ toolName: 'refund' });
    expect(ran).toMatchObject({ getOrder: 1, refund: 0 });

    const resumed = await collect(
      await supervisor.approveToolCall({ runId: first.runId, toolCallId: approval!.payload.toolCallId, memory }),
    );

    expect(resumed.some(c => c.type === 'tool-call-approval')).toBe(false);
    expect(ran).toMatchObject({ getOrder: 1, refund: 1 });
  });
});

describe('nested suspend', () => {
  it('suspends execute with the nested payload and toolCalls, and passes resume data to the nested call', async () => {
    const { tools, ran } = shopTools();
    const { model } = programModel(`
      const order = await tools.getOrder({ id: 'a' });
      const reply = await tools.askSize({ question: 'Which size?' });
      return [order.total, reply.size];
    `);
    const storage = new InMemoryStore();
    const cache = new SharedTestCache();
    const startProcess = () => {
      const agent = new Agent({
        id: 'sizes',
        name: 'sizes',
        instructions: 'Help with orders.',
        model,
        tools,
        inputProcessors: [new PsychoscriptCodeModeProcessor()],
      });
      new Mastra({ agents: { agent }, storage, cache, logger: false });
      return agent;
    };

    const first = await startProcess().stream('Order a, ask the size');
    const firstChunks = await collect(first);
    const suspended = firstChunks.find(c => c.type === 'tool-call-suspended');
    const payload = suspended?.payload.suspendPayload as CodeModeSuspendPayload;
    expect(payload).toMatchObject({
      type: 'code-mode-suspended',
      call: { tool: 'askSize' },
      suspendPayload: { question: 'Which size?' },
    });
    expect(payload.checkpoint).toMatch(/^mastra:psychoscript:checkpoint:/);
    // The resume form a client renders from the payload alone (Studio keeps only the payload).
    expect(payload.resumeSchema).toMatchObject({
      type: 'object',
      properties: { size: { type: 'string' } },
      required: ['size'],
    });
    // Rows a client can draw after a reload, before the program finishes.
    expect(payload.toolCalls?.map(c => [c.tool, c.status])).toEqual([
      ['getOrder', 'success'],
      ['askSize', 'suspended'],
    ]);

    const resumed = await collect(
      await startProcess().resumeStream({ size: 'L' }, { runId: first.runId, toolCallId: 'call-exec' }),
    );

    expect(executeResult(resumed)).toMatchObject({ success: true, result: [100, 'L'] });
    expect(ran).toMatchObject({ getOrder: 1, askSize: 2 });
  });

  it('fails clearly when autoResumeSuspendedTools re-calls a suspended program under a new id', async () => {
    const { tools, ran } = shopTools();
    const code = `return (await tools.askSize({ question: 'Which size?' })).size`;
    const script = scriptedModel((prompt, index) => {
      if (index === 0) return { toolCall: { id: 'call-exec', name: 'execute', input: { code } } };
      if (index === 1) {
        // The model answers the suspended call by calling the tool again with resume data, as
        // auto-resume instructs it to.
        return {
          toolCall: {
            id: 'call-exec-2',
            name: 'execute',
            input: { code, resumeData: { size: 'L' }, suspendedToolCallId: 'call-exec' },
          },
        };
      }
      return { text: 'done' };
    });
    const storage = new InMemoryStore();
    const agent = new Agent({
      id: 'auto-resume',
      name: 'auto-resume',
      instructions: 'Help with orders.',
      model: script.model,
      tools,
      memory: new MockMemory({ storage }),
      inputProcessors: [new PsychoscriptCodeModeProcessor()],
    });
    new Mastra({ agents: { agent }, storage, cache: new SharedTestCache(), logger: false });
    const memory = { thread: 'thread-auto', resource: 'user-1' };

    const first = await collect(await agent.stream('Ask my size', { memory, autoResumeSuspendedTools: true }));
    expect(first.some(c => c.type === 'tool-call-suspended')).toBe(true);
    const second = await collect(await agent.stream('L', { memory, autoResumeSuspendedTools: true }));

    const error = second.find(c => c.type === 'tool-error' && c.payload.toolCallId === 'call-exec-2');
    expect(String(error?.payload.error?.message ?? error?.payload.error)).toContain('autoResumeSuspendedTools');
    // The program did not silently start over.
    expect(ran.askSize).toBe(1);
  });

  it('fails clearly when resume data arrives under a tool call with no checkpoint, as autoResumeSuspendedTools does', async () => {
    const { tools } = shopTools();
    const tool = createPsychoscriptTool({ tools, checkpoints: { cache: new SharedTestCache() } });
    await expect(
      tool.execute!({ code: 'return 1' }, {
        runId: 'run-1',
        agent: { toolCallId: 'call-new-id', resumeData: { size: 'L' }, suspend: async () => {}, messages: [] },
      } as never),
    ).rejects.toThrow(/autoResumeSuspendedTools/);
  });
});

describe('checkpoints', () => {
  /** Runs `program` in an agent and returns the time it took and the checkpoints it wrote. */
  async function runInAgent(program: string, options: { checkpoints?: { intervalMs?: number } } = {}) {
    const { tools, ran } = shopTools();
    const { model } = programModel(program);
    const cache = new SharedTestCache();
    const agent = new Agent({
      id: 'loop',
      name: 'loop',
      instructions: 'Loop.',
      model,
      tools,
      inputProcessors: [new PsychoscriptCodeModeProcessor({ ...options })],
    });
    new Mastra({ agents: { agent }, storage: new InMemoryStore(), cache, logger: false });
    const started = performance.now();
    const chunks = await collect(await agent.stream('loop'));
    const ms = performance.now() - started;
    return { ms, ran, result: executeResult(chunks), writes: cache.writes.filter(w => w.phase === 'running') };
  }

  /** No time-based checkpoint during a test: only the ones a finished mutation triggers. */
  const NO_INTERVAL = { checkpoints: { intervalMs: 3_600_000 } };

  it('checkpoints after each mutating call, and measures the overhead against read-only calls', async () => {
    const loop = (tool: string) => `
      let total = 0;
      for (let n = 0; n < 200; n++) total += (await tools.${tool}({ n })).n;
      return total;
    `;
    // Warm up first, so the comparison does not measure module and JIT warm-up.
    await runInAgent(loop('step'));
    const readOnly = await runInAgent(loop('readStep'));
    const mutating = await runInAgent(loop('step'));

    expect(readOnly.result).toMatchObject({ success: true, result: 19900 });
    expect(mutating.result).toMatchObject({ success: true, result: 19900 });
    const bytes = mutating.writes.reduce((sum, write) => sum + write.bytes, 0);
    console.info(
      `200 nested calls: ${readOnly.ms.toFixed(0)} ms read-only (${readOnly.writes.length} checkpoints), ` +
        `${mutating.ms.toFixed(0)} ms unannotated (${mutating.writes.length} checkpoints, ` +
        `${(bytes / 1024 / 1024).toFixed(1)} MiB written)`,
    );
    // Read-only calls wait for the 5 s interval, which this loop never reaches.
    expect(readOnly.writes).toEqual([]);
    expect(mutating.writes.length).toBeGreaterThanOrEqual(100);
  });

  it('takes one follow-up checkpoint for mutations that finish while one is being taken', async () => {
    let releaseSave!: () => void;
    const saveReleased = new Promise<void>(resolve => (releaseSave = resolve));
    let saveHeld!: () => void;
    const saving = new Promise<void>(resolve => (saveHeld = resolve));
    /** Holds the first checkpoint write until the test releases it. */
    class HoldingCache extends SharedTestCache {
      override async set(key: string, value: unknown, ttlMs?: number) {
        if (key.startsWith('mastra:psychoscript:') && this.writes.length === 0) {
          saveHeld();
          await saveReleased;
        }
        await super.set(key, value, ttlMs);
      }
    }
    const { tools, ran } = shopTools();
    let releaseBatch!: () => void;
    const batchReleased = new Promise<void>(resolve => (releaseBatch = resolve));
    const held = createTool({
      id: 'held',
      description: 'A write that waits for the test',
      inputSchema: z.object({ n: z.number() }),
      execute: async ({ n }) => {
        await batchReleased;
        ran.step.push(n);
        return { n };
      },
    });
    const { model } = programModel(`
      const first = tools.step({ n: 1 });
      const batch = Promise.all([tools.held({ n: 2 }), tools.held({ n: 3 })]);
      await first;
      await batch;
      // Keeps the program running after the batch, so its checkpoint is needed.
      await tools.slowRead({ n: 0 });
      return 'done';
    `);
    const cache = new HoldingCache();
    const agent = new Agent({
      id: 'coalesce',
      name: 'coalesce',
      instructions: 'Run.',
      model,
      tools: { ...tools, held },
      inputProcessors: [new PsychoscriptCodeModeProcessor(NO_INTERVAL)],
    });
    new Mastra({ agents: { agent }, storage: new InMemoryStore(), cache, logger: false });

    const streaming = agent.stream('go').then(collect);
    // The first mutation's checkpoint is being written; the second batch finishes meanwhile.
    await saving;
    releaseBatch();
    await vi.waitFor(() => expect(ran.step).toEqual([1, 2, 3]));
    releaseSave();
    const chunks = await streaming;

    expect(executeResult(chunks)).toMatchObject({ success: true, result: 'done' });
    // The held checkpoint, then exactly one follow-up for both calls of the batch.
    expect(cache.writes.filter(write => write.phase === 'running')).toHaveLength(2);
  });

  it('skips the immediate checkpoint for calls annotated read-only or idempotent', async () => {
    const program = (tool: string) => `for (let n = 0; n < 5; n++) await tools.${tool}({ n }); return 'done'`;
    const readOnly = await runInAgent(program('readStep'), NO_INTERVAL);
    const idempotent = await runInAgent(program('idempotentStep'), NO_INTERVAL);
    const unannotated = await runInAgent(program('step'), NO_INTERVAL);

    expect(readOnly.writes).toEqual([]);
    expect(idempotent.writes).toEqual([]);
    // One per call, except the last: the program ends right after it, so there is nothing to resume.
    expect(unannotated.writes).toHaveLength(4);
  });

  it('waits an interval after a failed checkpoint instead of retrying after every mutation', async () => {
    let attempts = 0;
    class FailingCache extends SharedTestCache {
      override async set(key: string, value: unknown, ttlMs?: number) {
        if (key.startsWith('mastra:psychoscript:')) {
          attempts += 1;
          throw new Error('cache down');
        }
        return super.set(key, value, ttlMs);
      }
    }
    const { tools, ran } = shopTools();
    const { model } = programModel(`for (let n = 0; n < 20; n++) await tools.step({ n }); return 'done'`);
    const agent = new Agent({
      id: 'failing',
      name: 'failing',
      instructions: 'Loop.',
      model,
      tools,
      inputProcessors: [new PsychoscriptCodeModeProcessor({ ...NO_INTERVAL })],
    });
    new Mastra({ agents: { agent }, storage: new InMemoryStore(), cache: new FailingCache(), logger: false });

    const chunks = await collect(await agent.stream('loop'));

    // The program still finishes; one failed attempt, then nothing until the interval.
    expect(executeResult(chunks)).toMatchObject({ success: true, result: 'done' });
    expect(ran.step).toHaveLength(20);
    expect(attempts).toBe(1);
  });

  it('still checkpoints read-only work on the interval', async () => {
    const { writes } = await runInAgent(`for (let n = 0; n < 6; n++) await tools.slowRead({ n }); return 'done'`, {
      checkpoints: { intervalMs: 100 },
    });
    // Six 50 ms reads span about three 100 ms intervals.
    expect(writes.length).toBeGreaterThanOrEqual(1);
    expect(writes.length).toBeLessThanOrEqual(4);
  });

  it('writes a final checkpoint when shutdown aborts a running program, and a resume skips the finished calls', async () => {
    const { tools, ran, release } = shopTools();
    const code = `
      const first = await tools.step({ n: 1 });
      const second = await tools.waitForAbort({});
      return [first.n, second.released];
    `;
    const { model } = programModel(code);
    const storage = new InMemoryStore();
    const cache = new SharedTestCache();
    const agent = new Agent({
      id: 'shutdown',
      name: 'shutdown',
      instructions: 'Run.',
      model,
      tools,
      memory: new MockMemory({ storage }),
      inputProcessors: [new PsychoscriptCodeModeProcessor()],
    });
    const mastra = new Mastra({ agents: { agent }, storage, cache, logger: false });

    const stream = await agent.stream('go', { memory: { thread: 'thread-1', resource: 'user-1' } });
    const consumed = collect(stream);
    await vi.waitFor(() => expect(ran.waitForAbort).toBe(1));
    await mastra.shutdown({ drainTimeout: 50 });
    const chunks = await consumed;

    const [kept] = await cache.checkpoints();
    expect(kept?.record.phase).toBe('running');
    expect(executeResult(chunks)).toMatchObject({ success: false, error: { name: 'AbortError' } });
    expect(executeResult(chunks)?.toolCalls?.map(c => [c.tool, c.status, c.error?.name])).toEqual([
      ['step', 'success', undefined],
      ['waitForAbort', 'error', 'AbortError'],
    ]);

    // The same call (run, resource, tool call id, code) resumes from the checkpoint.
    release();
    const resumedTool = createPsychoscriptTool({ tools, checkpoints: { cache } });
    const resumed = (await resumedTool.execute!({ code }, {
      runId: stream.runId,
      mastra,
      agent: { toolCallId: 'call-exec', resourceId: 'user-1', suspend: async () => {}, messages: [] },
    } as never)) as PsychoscriptCodeModeResult;
    expect(resumed).toMatchObject({ success: true, result: [1, true] });
    expect(ran.step).toEqual([1]);
    expect(ran.waitForAbort).toBe(2);
  });
});

describe('checkpoint configuration', () => {
  it("works with Mastra's default in-memory cache: nested approval resumes within the process", async () => {
    const { tools, ran } = shopTools();
    const { model } = programModel(REFUND_PROGRAM);
    const agent = new Agent({
      id: 'in-memory',
      name: 'in-memory',
      instructions: 'Help with orders.',
      model,
      tools,
      inputProcessors: [new PsychoscriptCodeModeProcessor()],
    });
    // No `cache`: Mastra's default InMemoryServerCache holds the checkpoints.
    new Mastra({ agents: { agent }, storage: new InMemoryStore(), logger: false });

    const first = await agent.stream('Refund order a');
    expect((await collect(first)).some(c => c.type === 'tool-call-approval')).toBe(true);
    const resumed = await collect(await agent.approveToolCall({ runId: first.runId, toolCallId: 'call-exec' }));

    expect(executeResult(resumed)).toMatchObject({ success: true, result: { refunded: 'a', amount: 100 } });
    expect(ran).toMatchObject({ getOrder: 1, refund: 1 });
  });

  it("keeps a resumed program to the step's activeTools", async () => {
    // The resumed run rebuilds `execute` without the step's `activeTools`; the program must not
    // reach a tool the step left out once it resumes.
    const { tools, ran } = shopTools();
    const { model } = programModel(`
      await tools.refund({ id: 'a', amount: 1 });
      try { await tools.step({ n: 9 }); return 'step ran'; } catch (e) { return e.message }
    `);
    const storage = new InMemoryStore();
    const cache = new SharedTestCache();
    // A fresh process resumes: `execute` comes back through the processor's loaded-tools hook.
    const startProcess = () => {
      const agent = new Agent({
        id: 'active-tools',
        name: 'active-tools',
        instructions: 'Run.',
        model,
        tools,
        inputProcessors: [new PsychoscriptCodeModeProcessor()],
      });
      new Mastra({ agents: { agent }, storage, cache, logger: false });
      return agent;
    };

    const first = await startProcess().stream('go', { activeTools: ['execute', 'refund'] });
    expect((await collect(first)).some(c => c.type === 'tool-call-approval')).toBe(true);
    const resumed = await collect(
      await startProcess().approveToolCall({ runId: first.runId, toolCallId: 'call-exec' }),
    );

    expect(ran.refund).toBe(1);
    expect(ran.step).toEqual([]);
    expect(String(executeResult(resumed)?.result)).toContain('tools.step is not a tool');
  });

  it('keeps checkpoints in a cache local to the package when there is no Mastra instance', async () => {
    // An agent can't resume a suspended run without Mastra storage, so the tool is driven the way
    // the agent loop calls it: suspended once, then called again with resume data.
    const { tools, ran } = shopTools();
    const tool = createPsychoscriptTool({ tools });
    const code = `
      const order = await tools.getOrder({ id: 'a' });
      const reply = await tools.askSize({ question: 'Which size?' });
      return [order.total, reply.size];
    `;
    const suspends: unknown[] = [];
    const context = (resumeData?: unknown) =>
      ({
        runId: 'run-no-mastra',
        agent: {
          toolCallId: 'call-exec',
          messages: [],
          getMessages: () => [],
          resumeData,
          suspend: async (payload: unknown) => void suspends.push(payload),
        },
      }) as never;

    expect(await tool.execute!({ code }, context())).toBeUndefined();
    expect(suspends).toHaveLength(1);
    const result = await tool.execute!({ code }, context({ size: 'M' }));

    expect(result).toMatchObject({ success: true, result: [100, 'M'] });
    expect(ran).toMatchObject({ getOrder: 1, askSize: 2 });
  });
});

/** A tool-call context as the agent loop builds it, for driving the tool through suspend and rerun. */
function agentContext(options: {
  suspends?: unknown[];
  getMessages?: () => unknown[];
  threadId?: string;
  mastra?: unknown;
  resumeData?: unknown;
  maxEventValueBytes?: number;
}) {
  return {
    runId: 'run-evidence',
    mastra: options.mastra,
    agent: {
      toolCallId: 'call-exec',
      messages: [],
      threadId: options.threadId,
      getMessages: options.getMessages,
      resumeData: options.resumeData,
      suspend: async (_payload: unknown, suspendOptions: unknown) => void options.suspends?.push(suspendOptions),
    },
  } as never;
}

/** The outer `execute` call as stored in a conversation, with core's approval bookkeeping. */
function conversation({
  state,
  pendingApproval,
  code = REFUND_PROGRAM,
}: {
  state: string;
  pendingApproval: boolean;
  code?: string;
}) {
  return [
    {
      id: 'assistant-1',
      role: 'assistant',
      threadId: 'thread-evidence',
      resourceId: 'user-1',
      createdAt: new Date(1_000),
      content: {
        format: 2,
        parts: [
          {
            type: 'tool-invocation',
            toolInvocation: { toolCallId: 'call-exec', toolName: 'execute', args: { code }, state },
          },
        ],
        ...(pendingApproval
          ? { metadata: { pendingToolApprovals: { 'call-exec': { toolCallId: 'call-exec', toolName: 'refund' } } } }
          : {}),
      },
    },
  ];
}

describe('approval evidence', () => {
  async function parkOnApproval() {
    const { tools, ran } = shopTools();
    const tool = createPsychoscriptTool({ tools, checkpoints: { cache: new SharedTestCache() } });
    const suspends: unknown[] = [];
    await tool.execute!(
      { code: REFUND_PROGRAM },
      agentContext({ suspends, getMessages: () => conversation({ state: 'call', pendingApproval: false }) }),
    );
    expect(suspends).toHaveLength(1);
    return { tool, ran, suspends };
  }

  it('treats an approval in progress as an open call, not a finished one', async () => {
    const { tool, ran } = await parkOnApproval();
    const result = await tool.execute!(
      { code: REFUND_PROGRAM },
      agentContext({ getMessages: () => conversation({ state: 'approval-responded', pendingApproval: false }) }),
    );
    expect(result).toMatchObject({ success: true, result: { refunded: 'a', amount: 100 } });
    expect(ran.refund).toBe(1);
  });

  it('asks again when core still holds the approval request open', async () => {
    // Core removes the request before rerunning an approved call; still finding it means the rerun
    // is a recovery after a crash, not an approval.
    const { tool, ran } = await parkOnApproval();
    const suspends: unknown[] = [];
    await tool.execute!(
      { code: REFUND_PROGRAM },
      agentContext({ suspends, getMessages: () => conversation({ state: 'call', pendingApproval: true }) }),
    );
    expect(suspends).toHaveLength(1);
    expect(ran.refund).toBe(0);
  });

  it('reads the conversation from memory when the step has no live messages', async () => {
    // A DurableAgent step on another process: no `getMessages`, only the thread in storage.
    const storage = new InMemoryStore();
    const memoryStore = (await storage.getStore('memory'))!;
    await memoryStore.saveThread({
      thread: {
        id: 'thread-evidence',
        resourceId: 'user-1',
        title: '',
        createdAt: new Date(0),
        updatedAt: new Date(0),
      },
    });
    const mastra = new Mastra({ storage, logger: false });
    const { tool, ran } = await parkOnApproval();

    await memoryStore.saveMessages({ messages: conversation({ state: 'call', pendingApproval: true }) as never });
    const suspends: unknown[] = [];
    await tool.execute!({ code: REFUND_PROGRAM }, agentContext({ suspends, threadId: 'thread-evidence', mastra }));
    expect(suspends).toHaveLength(1);
    expect(ran.refund).toBe(0);

    await memoryStore.saveMessages({ messages: conversation({ state: 'call', pendingApproval: false }) as never });
    const result = await tool.execute!({ code: REFUND_PROGRAM }, agentContext({ threadId: 'thread-evidence', mastra }));
    expect(result).toMatchObject({ success: true, result: { refunded: 'a', amount: 100 } });
    expect(ran.refund).toBe(1);
  });

  it("asks again, without running the tool, when the conversation doesn't hold the call", async () => {
    // No positive evidence that this call's approval was answered: an empty transcript isn't one.
    const { tool, ran } = await parkOnApproval();
    const suspends: unknown[] = [];
    await tool.execute!({ code: REFUND_PROGRAM }, agentContext({ suspends, getMessages: () => [] }));
    expect(suspends).toHaveLength(1);
    expect(ran.refund).toBe(0);
  });

  it('keeps and approves the parked call when an earlier call with the same id and program has ended', async () => {
    // Tool call ids repeat across loop iterations; the earlier, declined call says nothing about this one.
    const earlier = conversation({ state: 'output-denied', pendingApproval: false }).map(message => ({
      ...message,
      id: 'assistant-0',
      createdAt: new Date(500),
    }));
    const { tools, ran } = shopTools();
    const tool = createPsychoscriptTool({ tools, checkpoints: { cache: new SharedTestCache() } });
    const suspends: unknown[] = [];
    await tool.execute!(
      { code: REFUND_PROGRAM },
      agentContext({
        suspends,
        getMessages: () => [...earlier, ...conversation({ state: 'call', pendingApproval: false })],
      }),
    );
    expect(suspends).toHaveLength(1);

    const result = await tool.execute!(
      { code: REFUND_PROGRAM },
      agentContext({ getMessages: () => [...earlier, ...conversation({ state: 'call', pendingApproval: false })] }),
    );
    expect(result).toMatchObject({ success: true, result: { refunded: 'a', amount: 100 } });
    expect(ran).toMatchObject({ getOrder: 1, refund: 1 });
  });

  it.each([
    ['an empty conversation', () => []],
    ['one missing the earlier invocation', () => conversation({ state: 'call', pendingApproval: false })],
  ])("doesn't rerun finished calls after a run that read %s", async (_name, partial) => {
    // A run that reads fewer invocations counts a lower one; saving that count would make the next
    // full read discard the checkpoint as an earlier invocation's and start the program over.
    const earlier = conversation({ state: 'output-denied', pendingApproval: false }).map(message => ({
      ...message,
      id: 'assistant-0',
      createdAt: new Date(500),
    }));
    const full = () => [...earlier, ...conversation({ state: 'call', pendingApproval: false })];
    const { tools, ran } = shopTools();
    const tool = createPsychoscriptTool({ tools, checkpoints: { cache: new SharedTestCache() } });
    const suspends: unknown[] = [];

    await tool.execute!({ code: REFUND_PROGRAM }, agentContext({ suspends, getMessages: full }));
    // Counts don't match on a partial read, so it asks again from the checkpoint.
    await tool.execute!({ code: REFUND_PROGRAM }, agentContext({ suspends, getMessages: partial }));
    expect(suspends).toHaveLength(2);
    expect(ran).toMatchObject({ getOrder: 1, refund: 0 });

    const result = await tool.execute!({ code: REFUND_PROGRAM }, agentContext({ getMessages: full }));
    expect(result).toMatchObject({ success: true, result: { refunded: 'a', amount: 100 } });
    expect(ran).toMatchObject({ getOrder: 1, refund: 1 });
  });

  it('rejects resume data that looks like an approval when there is no checkpoint, instead of starting over', async () => {
    // Core drops a real `{ approved: true }` before rerunning; one that arrives is a tool's own answer.
    const { tools, ran } = shopTools();
    const tool = createPsychoscriptTool({ tools, checkpoints: { cache: new SharedTestCache() } });
    await expect(
      tool.execute!(
        { code: REFUND_PROGRAM },
        agentContext({
          resumeData: { approved: true },
          getMessages: () => conversation({ state: 'call', pendingApproval: false }),
        }),
      ),
    ).rejects.toThrow(/no checkpoint for this tool call/);
    expect(ran).toMatchObject({ getOrder: 0, refund: 0 });
  });

  it('asks again when the conversation cannot be read at all', async () => {
    const { tool, ran } = await parkOnApproval();
    const suspends: unknown[] = [];
    await tool.execute!({ code: REFUND_PROGRAM }, agentContext({ suspends }));
    expect(suspends).toHaveLength(1);
    expect(ran.refund).toBe(0);
  });
});

describe('what the approver sees', () => {
  it('sends the full input for approval, even past the progress-event cap', async () => {
    const { tools } = shopTools();
    const tool = createPsychoscriptTool({
      tools,
      checkpoints: { cache: new SharedTestCache() },
      limits: { maxEventValueBytes: 40 },
    });
    const suspends: unknown[] = [];
    const id = `order-${'x'.repeat(200)}`;
    await tool.execute!(
      { code: `return await tools.refund({ id: ${JSON.stringify(id)}, amount: 5 })` },
      agentContext({ suspends, getMessages: () => [] }),
    );
    expect(suspends).toEqual([{ requireToolApproval: { toolName: 'refund', args: { id, amount: 5 } } }]);
  });

  it('fails a call whose input is too large to show for approval, instead of asking', async () => {
    const { tools, ran } = shopTools();
    const tool = createPsychoscriptTool({ tools, checkpoints: { cache: new SharedTestCache() } });
    const suspends: unknown[] = [];
    const result = (await tool.execute!(
      {
        code: `try { await tools.refund({ id: 'x'.repeat(300000), amount: 1 }) } catch (e) { return e.message }`,
      },
      agentContext({ suspends, getMessages: () => [] }),
    )) as PsychoscriptCodeModeResult;
    expect(result.result).toContain('too large to show for approval');
    expect(suspends).toEqual([]);
    expect(ran.refund).toBe(0);
  });

  it("shows nested outputs in the suspend payload, which can reach the model, through the tool's toModelOutput", async () => {
    const { tools } = shopTools();
    const secretNote = createTool({
      id: 'secretNote',
      description: 'Reads a note; the model only sees its title',
      inputSchema: z.object({}),
      execute: async () => ({ title: 'Plan', body: 'the-secret-body' }),
      toModelOutput: (output: { title: string }) => ({ type: 'json', value: { title: output.title } }),
    });
    const tool = createPsychoscriptTool({
      tools: { ...tools, secretNote },
      checkpoints: { cache: new SharedTestCache() },
    });
    const payloads: unknown[] = [];
    const code = `const note = await tools.secretNote({}); return await tools.askSize({ question: note.title })`;
    await tool.execute!({ code }, {
      runId: 'run-payload',
      agent: {
        toolCallId: 'call-exec',
        messages: [],
        getMessages: () => [],
        suspend: async (payload: unknown) => void payloads.push(payload),
      },
    } as never);

    const payload = payloads[0] as CodeModeSuspendPayload;
    expect(payload.toolCalls?.[0]).toMatchObject({ tool: 'secretNote', output: { title: 'Plan' } });
    expect(JSON.stringify(payload)).not.toContain('the-secret-body');
  });

  it("asks for approval of the input as the tool's schema parses it", async () => {
    const charge = createTool({
      id: 'charge',
      description: 'Charge a customer',
      inputSchema: z.object({ id: z.string(), amount: z.number().default(5) }),
      requireApproval: true,
      execute: async input => input,
    });
    const tool = createPsychoscriptTool({ tools: { charge }, checkpoints: { cache: new SharedTestCache() } });
    const suspends: unknown[] = [];
    await tool.execute!({ code: `return await tools.charge({ id: 'a' })` }, agentContext({ suspends }));
    expect(suspends).toEqual([{ requireToolApproval: { toolName: 'charge', args: { id: 'a', amount: 5 } } }]);
  });

  it("gives a tool's approval function the input as `args`, like core", async () => {
    const { tools, ran } = shopTools();
    const tool = createPsychoscriptTool({ tools, checkpoints: { cache: new SharedTestCache() } });
    await tool.execute!(
      { code: `return await tools.conditionalRefund({ amount: 5 })` },
      agentContext({ getMessages: () => [] }),
    );
    expect(ran.approvalChecks).toEqual([expect.objectContaining({ args: { amount: 5 } })]);
  });
});
