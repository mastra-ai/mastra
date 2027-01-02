import { AsyncLocalStorage } from 'node:async_hooks';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import type { InputProcessor, OutputProcessor } from '../../processors';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY, RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import { withTimeout } from './signals-test-utils';

const memory = { thread: 'parent', resource: 'user' };
const target = { threadId: memory.thread, resourceId: memory.resource };
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

afterEach(() => agentThreadStreamRuntime.resetForTests());

function setup(
  execute: () => Promise<void>,
  beforeAnswer?: (message: string) => Promise<void>,
  options: {
    onOutput?: () => Promise<void>;
    toModelOutput?: () => Promise<unknown>;
    inputProcessors?: InputProcessor[];
    outputProcessors?: OutputProcessor[];
    suspendAgain?: boolean;
  } = {},
) {
  const storage = new InMemoryStore();
  const history = new MockMemory({ storage });
  let calls = 0;
  const model = new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      const call = ++calls <= (options.suspendAgain ? 2 : 1);
      if (!call) await beforeAnswer?.(JSON.stringify(prompt.filter(m => m.role === 'user').at(-1)));
      const parts = call
        ? [
            { type: 'tool-call' as const, toolName: 'check', toolCallId: `c${calls}`, input: '{}' },
            { type: 'finish' as const, finishReason: 'tool-calls' as const, usage },
          ]
        : [
            { type: 'text-start' as const, id: 't' },
            { type: 'text-delta' as const, id: 't', delta: 'answer' },
            { type: 'text-end' as const, id: 't' },
            { type: 'finish' as const, finishReason: 'stop' as const, usage },
          ];
      return { stream: convertArrayToReadableStream([{ type: 'stream-start' as const, warnings: [] }, ...parts]) };
    },
  });
  const check = createTool({
    id: 'check',
    description: 'Check',
    inputSchema: z.object({}),
    requireApproval: true,
    onOutput: options.onOutput,
    toModelOutput: options.toModelOutput,
    execute: async () => {
      await execute();
      return 'checked';
    },
  });
  function boot() {
    const agent = new Agent({
      id: 'agent',
      name: 'agent',
      instructions: 'Test',
      model,
      memory: history,
      tools: { check },
      inputProcessors: options.inputProcessors,
      outputProcessors: options.outputProcessors,
    });
    new Mastra({ agents: { agent }, storage, logger: false });
    return agent;
  }
  const agent = boot();
  async function park() {
    const first = await agent.stream('start', { memory });
    await first.consumeStream();
    expect(first.status).toBe('suspended');
    return { runId: first.runId, toolCallId: 'c1' };
  }
  return { agent, boot, history, park };
}

it.each(['approveToolCall', 'declineToolCall'] as const)(
  '%s leaves neither the parent nor its branch busy',
  async method => {
    const { agent, history, park } = setup(async () => {});
    const run = await park();
    const { thread } = await history.cloneThread({ sourceThreadId: memory.thread, newThreadId: 'branch' });
    const resumed = await agent[method]({ ...run, memory: { thread: thread.id, resource: memory.resource } });
    await resumed.consumeStream();
    await vi.waitFor(() => expect(agent.getActiveThreadRunId(target)).toBeUndefined());
    expect(agent.getActiveThreadRunId({ ...target, threadId: thread.id })).toBeUndefined();
    const next = await withTimeout(agent.stream('next', { memory }), 'parent stayed busy', 2000);
    expect(await next.text).toBe('answer');
  },
);

it.each(['memory', 'context'])('uses the saved target after restart despite a different %s target', async source => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { park, boot } = setup(async () => {
    entered.resolve();
    await release.promise;
  });
  const run = await park();
  agentThreadStreamRuntime.resetForTests();
  const agent = boot();
  const requestContext = new RequestContext();
  requestContext.set(MASTRA_THREAD_ID_KEY, 'other');
  const resumed = await agent.approveToolCall({
    ...run,
    ...(source === 'context' ? { requestContext } : { memory: { thread: 'other', resource: 'other-user' } }),
  });
  const done = resumed.consumeStream();
  try {
    await withTimeout(entered.promise, 'tool did not run', 2000);
    expect(agent.getActiveThreadRunId(target)).toBe(run.runId);
    expect(requestContext.get(MASTRA_THREAD_ID_KEY)).toBe('other');
  } finally {
    release.resolve();
    await done;
  }
});

it('does not replace an authenticated resource with the saved resource', async () => {
  const { agent, park } = setup(async () => {});
  const run = await park();
  const requestContext = new RequestContext();
  requestContext.set(MASTRA_RESOURCE_ID_KEY, 'other-user');
  await expect(agent.approveToolCall({ ...run, requestContext })).rejects.toMatchObject({
    id: 'AGENT_SCOPES_CONFLICT',
  });
  await (await agent.approveToolCall(run)).consumeStream();
});

it('makes outside turns wait while an approved tool runs', async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const order: string[] = [];
  const { agent, park } = setup(
    async () => {
      started.resolve();
      await release.promise;
    },
    async message => {
      order.push(message.includes('outside') ? 'outside' : 'parent');
    },
  );
  const resumed = await agent.approveToolCall(await park());
  const done = resumed.consumeStream();
  try {
    await withTimeout(started.promise, 'tool did not start', 2000);
    const next = agent.stream('outside', { memory }).then(output => output.consumeStream());
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(order).toEqual([]);
    release.resolve();
    await withTimeout(Promise.all([done, next]), 'thread stayed busy', 3000);
    expect(order).toEqual(['parent', 'outside']);
  } finally {
    release.resolve();
  }
});

it('lets an approved tool await its own agent on the same thread', async () => {
  let nested: string | undefined;
  const { agent, park } = setup(async () => {
    nested = await (await agent.stream('nested', { memory })).text;
  });
  const resumed = await agent.approveToolCall(await park());
  await withTimeout(resumed.consumeStream(), 'nested turn waited on its own tool', 2000);
  expect(nested).toBe('answer');
});

it('lets a worker use the approved tool context while outside turns wait', async () => {
  const job = Promise.withResolvers<ReturnType<typeof AsyncLocalStorage.snapshot>>();
  const release = Promise.withResolvers<void>();
  const order: string[] = [];
  let parentFinished = false;
  const { agent, park } = setup(
    async () => {
      job.resolve(AsyncLocalStorage.snapshot());
      await worker;
    },
    async message => {
      if (message.includes('outside')) parentFinished = resumed.status === 'success';
      order.push(message.includes('outside') ? 'outside' : message.includes('nested') ? 'nested' : 'parent');
    },
  );
  // Start the consumer outside the run. Only the queued job carries its context.
  const worker = job.promise.then(async invoke => {
    await release.promise;
    return invoke(async () => (await agent.stream('nested', { memory })).text);
  });
  const resumed = await agent.approveToolCall(await park());
  const done = resumed.consumeStream();
  try {
    await withTimeout(job.promise, 'tool did not enqueue the job', 2000);
    const outside = agent.stream('outside', { memory }).then(output => output.text);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(order).toEqual([]);
    release.resolve();
    await withTimeout(Promise.all([worker, done, outside]), 'worker or turn stalled', 3000);
    expect(await worker).toBe('answer');
    expect(resumed.status).toBe('success');
    expect(await outside).toBe('answer');
    expect(parentFinished).toBe(true);
    expect(order).toEqual(['nested', 'parent', 'outside']);
  } finally {
    release.resolve();
  }
});

for (const method of ['approveToolCall', 'declineToolCall'] as const) {
  // Declining skips the tool and its output callbacks.
  const sites = [
    'onStepFinish',
    'onIterationComplete',
    'prepareStep',
    'processInputStep',
    'processOutputStep',
    'processOutputStream',
    'model',
  ];
  if (method === 'approveToolCall') sites.push('onOutput', 'toModelOutput');
  it.each(sites)(`${method} lets %s call back without admitting outside turns`, async site => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let armed = false;
    let nested: string | undefined;
    let outsideStarted = false;
    async function callback() {
      if (!armed) return;
      armed = false;
      entered.resolve();
      await release.promise;
      nested = await (await agent.stream('nested', { memory })).text;
    }
    const { agent, park } = setup(
      async () => {},
      async message => {
        if (message.includes('outside')) outsideStarted = true;
        if (site === 'model') await callback();
      },
      {
        onOutput: site === 'onOutput' ? callback : undefined,
        toModelOutput:
          site === 'toModelOutput'
            ? async () => {
                await callback();
                return { type: 'text', value: 'checked' };
              }
            : undefined,
        inputProcessors:
          site === 'processInputStep'
            ? [
                {
                  id: 'input',
                  name: 'input',
                  processInputStep: async () => {
                    await callback();
                    return {};
                  },
                },
              ]
            : undefined,
        outputProcessors: [
          {
            id: 'output',
            name: 'output',
            processOutputStep: async ({ messages }) => {
              if (site === 'processOutputStep') await callback();
              return messages;
            },
            processOutputStream: async ({ part }) => {
              if (site === 'processOutputStream') await callback();
              return part;
            },
          },
        ],
      },
    );
    const run = await park();
    armed = true;
    const done = agent[method]({
      ...run,
      onStepFinish: site === 'onStepFinish' ? callback : undefined,
      onIterationComplete: site === 'onIterationComplete' ? callback : undefined,
      prepareStep:
        site === 'prepareStep'
          ? async () => {
              await callback();
              return {};
            }
          : undefined,
    }).then(output => output.consumeStream());
    try {
      await withTimeout(entered.promise, 'callback did not run', 2000);
      const outside = agent.stream('outside', { memory }).then(output => output.text);
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(outsideStarted).toBe(false);
      release.resolve();
      await withTimeout(Promise.all([done, outside]), 'callback waited on its own run', 2000);
      expect(nested).toBe('answer');
      expect(outsideStarted).toBe(true);
    } finally {
      release.resolve();
    }
  });
}

it.each(['finish', 'failure', 'abort', 'suspend'])(
  'does not admit a detached callback from a previous segment after %s',
  async end => {
    const fire = Promise.withResolvers<void>();
    const busy = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const controller = new AbortController();
    let detached: Promise<string> | undefined;
    let started = false;
    const { agent, park } = setup(
      async () => {
        if (detached) {
          busy.resolve();
          await release.promise;
          return;
        }
        detached = fire.promise.then(async () => (await agent.stream('detached', { memory })).text);
        if (end === 'abort') controller.abort();
      },
      async message => {
        if (message.includes('detached')) started = true;
        else if (message.includes('holder')) {
          busy.resolve();
          await release.promise;
        } else if (end === 'failure') throw new Error('model failed');
      },
      { suspendAgain: end === 'suspend' },
    );
    const run = await park();
    const first = await agent.approveToolCall({ ...run, abortSignal: controller.signal });
    await first.consumeStream();
    expect(first.status).toBe(
      new Map([
        ['finish', 'success'],
        ['failure', 'failed'],
        ['abort', 'canceled'],
        ['suspend', 'suspended'],
      ]).get(end),
    );
    const holder = (
      end === 'suspend' ? agent.approveToolCall({ ...run, toolCallId: 'c2' }) : agent.stream('holder', { memory })
    ).then(output => output.consumeStream());
    try {
      await withTimeout(busy.promise, 'next segment did not start', 2000);
      fire.resolve();
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(started).toBe(false);
      release.resolve();
      await withTimeout(Promise.all([holder, detached]), 'thread stayed busy', 2000);
      expect(started).toBe(true);
    } finally {
      release.resolve();
    }
  },
);
