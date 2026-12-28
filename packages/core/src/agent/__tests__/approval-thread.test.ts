import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY, RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { createDurableAgent, createEventedAgent } from '../durable';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import { agentThreadStreamTopic } from '../thread-stream-topic';
import { ControlledLeasePubSub, withTimeout } from './signals-test-utils';

const memory = { thread: 'parent', resource: 'user' };
const target = { threadId: memory.thread, resourceId: memory.resource };
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

afterEach(() => agentThreadStreamRuntime.resetForTests());

function setup(
  execute: () => Promise<void>,
  requireApproval = true,
  beforeAnswer?: (message: string) => Promise<void>,
  parkOutside = false,
  parkParent = false,
  pubsub?: ControlledLeasePubSub,
) {
  const storage = new InMemoryStore();
  const history = new MockMemory({ storage });
  let first = true;
  let asked = false;
  const model = new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      const call = first;
      first = false;
      if (!call) await beforeAnswer?.(JSON.stringify(prompt.filter(m => m.role === 'user').at(-1)));
      if (!call && parkParent && !asked && JSON.stringify(prompt.at(-1)).includes('checked')) {
        asked = true;
        return {
          stream: convertArrayToReadableStream([
            { type: 'tool-call' as const, toolName: 'confirm', toolCallId: 'c2', input: '{}' },
            { type: 'finish' as const, finishReason: 'tool-calls' as const, usage },
          ]),
        };
      }
      const parts =
        call || (parkOutside && JSON.stringify(prompt.at(-1)).includes('outside'))
          ? [
              { type: 'tool-call' as const, toolName: 'check', toolCallId: 'c1', input: '{}' },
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
    requireApproval,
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
      tools: {
        check,
        ...(parkParent
          ? {
              confirm: createTool({
                id: 'confirm',
                description: 'Confirm',
                inputSchema: z.object({}),
                requireApproval: true,
                execute: async () => 'confirmed',
              }),
            }
          : {}),
      },
    });
    new Mastra({ agents: { agent }, storage, pubsub, logger: false });
    return agent;
  }
  const agent = boot();
  async function park() {
    const first = await agent.stream('start', { memory });
    await first.consumeStream();
    expect(first.status).toBe('suspended');
    return { runId: first.runId, toolCallId: 'c1' };
  }
  return { agent, boot, history, park, storage, model };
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

it.each([true, false])('only the live tool can reenter its parent thread (approval: %s)', async approval => {
  const entered = Promise.withResolvers<void>();
  const enterNested = Promise.withResolvers<void>();
  const nestedDone = Promise.withResolvers<void>();
  const finishTool = Promise.withResolvers<void>();
  const answering = Promise.withResolvers<void>();
  const finishAnswer = Promise.withResolvers<void>();
  const outside: string[] = [];
  let detached: Promise<void> | undefined;
  async function turn(message: string) {
    const result = await agent.stream(message, { memory });
    await result.consumeStream();
  }
  const { agent } = setup(
    async () => {
      entered.resolve();
      await enterNested.promise;
      await withTimeout(turn('nested'), 'nested stream blocked', 1500);
      nestedDone.resolve();
      // This callback inherits the tool's async context but runs after execute returns.
      detached = answering.promise.then(() => turn('outside-detached'));
      await finishTool.promise;
    },
    approval,
    async message => {
      if (message.includes('outside')) outside.push(message);
      else if (message.includes('start')) {
        answering.resolve();
        await finishAnswer.promise;
      }
    },
  );
  const initial = await agent.stream('start', { memory });
  const done = initial.consumeStream().then(async () => {
    if (approval) await (await agent.approveToolCall({ runId: initial.runId, toolCallId: 'c1' })).consumeStream();
  });
  const others: Promise<void>[] = [];
  try {
    await withTimeout(entered.promise, 'tool did not start', 2000);
    others.push(turn('outside-first'));
    enterNested.resolve();
    await withTimeout(nestedDone.promise, 'nested turn waited for its own tool', 2000);
    expect(agent.getActiveThreadRunId(target)).toBe(initial.runId);
    others.push(turn('outside-later'));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(outside).toEqual([]);
    finishTool.resolve();
    await withTimeout(answering.promise, 'parent did not resume', 2000);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(outside).toEqual([]);
  } finally {
    enterNested.resolve();
    finishTool.resolve();
    finishAnswer.resolve();
    await withTimeout(Promise.all([done, ...others, detached]), 'thread stayed busy', 2000);
  }
  expect(outside).toHaveLength(3);
  await vi.waitFor(() => expect(agent.getActiveThreadRunId(target)).toBeUndefined());
});

it('allows a child tool to call back into its live grandparent run', async () => {
  const completed = Promise.withResolvers<void>();
  const child = setup(async () => {
    const nested = await agent.stream('callback', { memory });
    await nested.consumeStream();
    completed.resolve();
  }, false);
  const { agent, park } = setup(async () => {
    const inner = await child.agent.stream('child', { memory: { ...memory, thread: 'child' } });
    await inner.consumeStream();
  });
  const run = await park();
  const resumed = await agent.approveToolCall(run);
  await withTimeout(Promise.all([resumed.consumeStream(), completed.promise]), 'child waited on grandparent', 2000);
  expect(resumed.status).toBe('success');
});

it('leaves the parent in charge when a nested stream registers after its tool returns', async () => {
  const preparing = Promise.withResolvers<void>();
  const prepared = Promise.withResolvers<void>();
  const answering = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let nested: Promise<void> | undefined;
  const { agent, park } = setup(
    async () => {
      nested = agent
        .stream('nested', {
          memory,
          inputProcessors: [
            {
              id: 'slow-preparation',
              async processInput({ messages }) {
                preparing.resolve();
                await prepared.promise;
                return messages;
              },
            },
          ],
        })
        .then(async output => {
          await output.consumeStream();
        });
      await preparing.promise;
    },
    true,
    async message => {
      if (message.includes('start')) {
        answering.resolve();
        await finish.promise;
      }
    },
  );
  const run = await park();
  const resumed = await agent.approveToolCall(run);
  const done = resumed.consumeStream();
  try {
    await withTimeout(answering.promise, 'parent did not start its reply', 2000);
    prepared.resolve();
    await withTimeout(nested!, 'nested stream did not finish', 2000);
    expect(agent.getActiveThreadRunId(target)).toBe(run.runId);
  } finally {
    prepared.resolve();
    finish.resolve();
    await done;
  }
  await vi.waitFor(() => expect(agent.getActiveThreadRunId(target)).toBeUndefined());
});

it.each(['durable', 'evented'] as const)('%s child leaves the plain parent in charge of the thread', async engine => {
  const answering = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let childFinished = false;
  let outsideStarted = false;
  const { agent, park, storage, model } = setup(
    async () => {
      const result = await child.stream('nested', { memory });
      await result.output.consumeStream();
      childFinished = result.output.status === 'success';
    },
    true,
    async message => {
      if (message.includes('outside')) outsideStarted = true;
      if (message.includes('start')) {
        answering.resolve();
        await finish.promise;
      }
    },
  );
  const wrap = engine === 'durable' ? createDurableAgent : createEventedAgent;
  const child = wrap({
    agent: new Agent({ id: 'child', name: 'child', instructions: 'Test', model, memory: new MockMemory({ storage }) }),
  });
  new Mastra({ agents: { agent, child }, storage, logger: false });
  const run = await park();
  const resumed = await agent.approveToolCall(run);
  const done = resumed.consumeStream();
  let outside: Promise<unknown> | undefined;
  try {
    await withTimeout(answering.promise, 'parent did not start its reply', 3000);
    expect(childFinished).toBe(true);
    outside = agent.stream('outside', { memory }).then(output => output.consumeStream());
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(agent.getActiveThreadRunId(target)).toBe(run.runId);
    expect(outsideStarted).toBe(false);
  } finally {
    finish.resolve();
    await Promise.all([done, outside]);
  }
  expect(outsideStarted).toBe(true);
});

it.each(['plain', 'durable', 'evented'] as const)('%s late child waits for the new thread owner', async engine => {
  await lateChild(engine, 'busy');
});
it.each(['plain', 'durable', 'evented'] as const)('%s late child takes an unclaimed thread', async engine => {
  await lateChild(engine, 'free');
});

it.each(['plain', 'durable', 'evented'] as const)(
  '%s late child aborted while waiting saves no reply',
  async engine => {
    await lateChild(engine, 'aborted');
  },
);

async function lateChild(engine: 'plain' | 'durable' | 'evented', state: 'busy' | 'free' | 'aborted') {
  const preparing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const outsideReady = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const nestedStarted = Promise.withResolvers<void>();
  const nestedFinish = Promise.withResolvers<void>();
  const controller = new AbortController();
  let nested: Promise<void> | undefined;
  let started = false;
  let returned = false;
  const { agent, park, storage, model, history } = setup(
    async () => {
      const options = {
        memory,
        abortSignal: controller.signal,
        runId: 'nested-run',
      };
      nested = (async () => {
        const result = await child.stream('nested', options);
        returned = true;
        await ('output' in result ? result.output : result).consumeStream();
      })();
      await preparing.promise;
    },
    true,
    async msg => {
      if (msg.includes('outside')) {
        outsideReady.resolve();
        await finish.promise;
      }
      if (msg.includes('nested')) {
        started = true;
        nestedStarted.resolve();
        await nestedFinish.promise;
      }
    },
  );
  const base = new Agent({
    id: 'child',
    name: 'child',
    instructions: async () => {
      preparing.resolve();
      await release.promise;
      return 'Test';
    },
    model,
    memory: history,
  });
  const child =
    engine === 'plain'
      ? base
      : engine === 'durable'
        ? createDurableAgent({ agent: base })
        : createEventedAgent({ agent: base });
  new Mastra({ agents: { agent, child }, storage, logger: false });
  let outside: Promise<void> | undefined;
  try {
    const run = await park();
    await (await agent.approveToolCall(run)).consumeStream();
    await vi.waitFor(() => expect(agent.getActiveThreadRunId(target)).toBeUndefined());
    if (state !== 'free') {
      const output = await agent.stream('outside', { memory });
      outside = output.consumeStream();
      await withTimeout(outsideReady.promise, 'outside not ready', 2000);
      release.resolve();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(started).toBe(false);
      expect(returned).toBe(false);
      if (state === 'aborted') controller.abort();
      finish.resolve();
      await outside;
    } else release.resolve();
    if (state === 'aborted') {
      await withTimeout(nested!, 'aborted stream did not settle', 2000);
      expect(started).toBe(false);
      const { messages } = await history.recall({ ...target, perPage: false });
      expect(messages.filter(m => m.role === 'assistant' && m.content.parts.some(p => p.type === 'text'))).toHaveLength(
        2,
      );
    } else {
      await withTimeout(nestedStarted.promise, 'nested did not start', 2000);
      await vi.waitFor(() => expect(agent.getActiveThreadRunId(target)).toBe('nested-run'));
    }
  } finally {
    release.resolve();
    finish.resolve();
    nestedFinish.resolve();
    await Promise.all([outside, nested]);
  }
}

for (const engine of ['durable', 'evented'] as const) {
  for (const mode of ['busy', 'parked', 'plain third', 'failure', 'released', 'deleted'] as const) {
    it(`${engine} delayed child and outside reservation finish without overlap (${mode})`, async () => {
      const prepared = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const calls: string[] = [];
      let nested: Promise<void> | undefined;
      let inModel = false;
      let overlap = false;
      const { agent, storage, history, model } = setup(
        async () => {
          nested = (async () => {
            const output = await child.stream('child', { memory, runId: 'late' });
            await output.output.consumeStream();
          })();
          await prepared.promise;
        },
        false,
        async msg => {
          if (inModel) overlap = true;
          inModel = true;
          calls.push(['child', 'outside', 'third'].find(key => msg.includes(key)) ?? 'parent');
          await new Promise(resolve => setTimeout(resolve, 25));
          inModel = false;
        },
        mode === 'parked',
      );
      const base = new Agent({
        id: 'child',
        name: 'child',
        instructions: 'Test',
        model,
        memory: history,
        tools: {
          check: createTool({
            id: 'check',
            description: 'Check',
            inputSchema: z.object({}),
            requireApproval: true,
            execute: async () => 'checked',
          }),
        },
        inputProcessors: [
          {
            id: 'delay',
            processInput: async ({ messages }) => {
              if (JSON.stringify(messages.at(-1)).includes('child')) {
                prepared.resolve();
                await release.promise;
                if (mode === 'failure') throw new Error('processor failed');
              }
              return messages;
            },
          },
        ],
      });
      const child = engine === 'durable' ? createDurableAgent({ agent: base }) : createEventedAgent({ agent: base });
      new Mastra({ agents: { agent, child }, storage, logger: false });
      const store = (await storage.getStore('memory'))!;
      const parent = await agent.stream('parent', { memory });
      await withTimeout(parent.consumeStream(), 'parent did not finish', 2000);
      await vi.waitFor(() => expect(agent.getActiveThreadRunId(target)).toBe('late'));
      expect(await store.getSignalRun(target)).toBe('late');
      const turn = async (text: string) => {
        const out = await child.stream(text, { memory, closeOnSuspend: true });
        await out.output.consumeStream();
        if (text === 'outside' && mode === 'parked') expect(out.output.status).toBe('suspended');
      };
      try {
        const outside = turn('outside');
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(calls).toEqual(['parent']);
        if (mode === 'released')
          await store.closeSignalRun({ threadId: target.threadId, runId: 'late', consumedIds: [] });
        if (mode === 'deleted') await store.deleteThread(target);
        const third =
          mode === 'plain third'
            ? agent.stream('third', { memory }).then(out => out.consumeStream())
            : mode === 'busy'
              ? turn('third')
              : undefined;
        const result =
          mode === 'failure'
            ? nested!.then(
                () => false,
                () => true,
              )
            : nested;
        release.resolve();
        const [failed] = await withTimeout(Promise.all([result, outside, third]), 'thread stayed busy', 3000);
        expect(overlap).toBe(false);
        if (mode === 'failure') expect(failed).toBe(true);
        expect(calls.slice(0, 2)).toEqual(['parent', mode === 'failure' ? 'outside' : 'child']);
        expect(calls.slice(mode === 'failure' ? 1 : 2).sort()).toEqual(third ? ['outside', 'third'] : ['outside']);
      } finally {
        release.resolve();
      }
    });
  }
}

it('waits for a plain child still answering after its parent finishes', async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const calls: string[] = [];
  let child: Promise<unknown> | undefined;
  const { agent } = setup(
    async () => {
      child = agent.stream('child', { memory }).then(out => out.consumeStream());
      await started.promise;
    },
    false,
    async msg => {
      if (msg.includes('child')) {
        started.resolve();
        await finish.promise;
      }
      if (msg.includes('outside')) calls.push('outside');
    },
  );
  const parent = await agent.stream('parent', { memory });
  await withTimeout(parent.consumeStream(), 'parent blocked', 2000);
  const outside = agent.stream('outside', { memory }).then(out => out.consumeStream());
  try {
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(calls).toEqual([]);
  } finally {
    finish.resolve();
    await withTimeout(Promise.all([child, outside]), 'thread stayed busy', 2000);
  }
  expect(calls).toEqual(['outside']);
});

it.each(['finish', 'error', 'abort'] as const)('reports the unfinished nested stream until %s', async end => {
  const started = Promise.withResolvers<void>();
  const releaseParent = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const controller = new AbortController();
  let child: Promise<unknown> | undefined;
  const { agent } = setup(
    async () => {
      child = agent
        .stream('child', { memory, runId: 'child-run', abortSignal: controller.signal, maxRetries: 0 })
        .then(out => out.consumeStream());
      await releaseParent.promise;
    },
    false,
    async msg => {
      if (!msg.includes('child')) return;
      started.resolve();
      await finish.promise;
      if (end === 'error') throw new Error('child failed');
    },
  );
  const parent = await agent.stream('parent', { memory });
  const done = parent.consumeStream();
  try {
    await withTimeout(started.promise, 'child blocked', 2000);
    expect(agent.getActiveThreadRunId(target)).toBe(parent.runId);
    releaseParent.resolve();
    await withTimeout(done, 'parent blocked', 2000);
    await vi.waitFor(() => expect(agent.getActiveThreadRunId(target)).toBe('child-run'));
  } finally {
    releaseParent.resolve();
    if (end === 'abort') controller.abort();
    finish.resolve();
    await withTimeout(Promise.allSettled([child, done]), 'child blocked', 2000);
  }
  await vi.waitFor(() => expect(agent.getActiveThreadRunId(target)).toBeUndefined());
});

it.each(['send', 'queue', 'before end'] as const)(
  'routes messages through the active child instead of starting a competing run: %s',
  async mode => {
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const calls: string[] = [];
    const children: Promise<unknown>[] = [];
    const { agent } = setup(
      async () => {
        for (const id of ['one', 'two']) {
          children.push(agent.stream(id, { memory, runId: id }).then(output => output.consumeStream()));
          await vi.waitFor(() => expect(calls).toContain(id));
        }
        if (mode === 'before end') await agent.queueMessage('outside', target).accepted;
      },
      false,
      async message => {
        const id = ['one', 'two', 'outside'].find(k => message.includes(k));
        if (!id) return;
        calls.push(id);
        if (id !== 'outside') await gates[id === 'one' ? 0 : 1]!.promise;
      },
    );
    try {
      const parent = await agent.stream('parent', { memory });
      await withTimeout(parent.consumeStream(), 'parent blocked', 3000);
      if (mode === 'send') {
        const receipt = await agent.sendMessage('outside', target).accepted;
        expect(receipt.action).toBe('deliver');
        if (receipt.action === 'deliver') expect(receipt.runId).toBe('one');
      }
      if (mode === 'queue') await agent.queueMessage('outside', target).accepted;
      await new Promise(resolve => setTimeout(resolve, 100));
      if (mode !== 'send') expect(calls).toEqual(['one', 'two']);
      gates[0]!.resolve();
      await vi.waitFor(() => expect(agent.getActiveThreadRunId(target)).toBe('two'));
      // A sent message joins the first child's run. Only queued messages wait for both.
      if (mode !== 'send') expect(calls).toEqual(['one', 'two']);
    } finally {
      for (const gate of gates) gate.resolve();
      await Promise.all(children);
    }
    await vi.waitFor(() => expect(calls).toEqual(['one', 'two', 'outside']), { timeout: 3000 });
  },
);

for (const engine of ['plain', 'durable', 'evented'] as const) {
  for (const failure of [true, false]) {
    if (failure && engine === 'plain') continue;
    it(`${engine} child ${failure ? 'wakes queued input on failed preparation' : 'does not delay approval behind another agent'}`, async () => {
      const preparing = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      const outside = Promise.withResolvers<void>();
      let outsideActive = false;
      let overlap = false;
      const calls: string[] = [];
      let nested: Promise<unknown> | undefined;
      const { agent, storage, model } = setup(
        async () => {
          nested = child
            .stream('child', { memory })
            .then(out => ('output' in out ? out.output : out).consumeStream())
            .catch(() => 'failed');
          await preparing.promise;
        },
        false,
        async msg => {
          if (msg.includes('outside')) {
            calls.push('outside');
            outsideActive = true;
            if (!failure) await outside.promise;
            outsideActive = false;
          }
          if (msg.includes('child')) {
            overlap ||= outsideActive;
            calls.push('child');
          }
        },
        false,
        !failure,
      );
      const base = new Agent({
        id: 'child',
        name: 'child',
        instructions: 'Test',
        model,
        memory: new MockMemory({ storage }),
        inputProcessors: [
          {
            id: 'pause',
            processInput: async ({ messages }) => {
              if (JSON.stringify(messages.at(-1)).includes('child')) {
                preparing.resolve();
                await proceed.promise;
                if (failure) throw new Error('prep failed');
              }
              return messages;
            },
          },
        ],
      });
      const child =
        engine === 'plain'
          ? base
          : engine === 'durable'
            ? createDurableAgent({ agent: base })
            : createEventedAgent({ agent: base });
      new Mastra({ agents: { agent, child }, storage, logger: false });
      const parent = await agent.stream('parent', { memory });
      await withTimeout(parent.consumeStream(), 'parent blocked', 3000);
      if (failure) {
        await child.queueMessage('outside', target).accepted;
        proceed.resolve();
        expect(await nested).toBe('failed');
        await vi.waitFor(() => expect(calls).toEqual(['outside']), { timeout: 3000 });
        return;
      }
      expect(parent.status).toBe('suspended');
      const other = child
        .stream('outside', { memory })
        .then(out => ('output' in out ? out.output : out).consumeStream());
      try {
        proceed.resolve();
        if (engine !== 'plain') await withTimeout(nested!, 'child blocked', 3000);
        const approved = await withTimeout(
          agent.approveToolCall({ runId: parent.runId, toolCallId: 'c2' }),
          'approval blocked',
          3000,
        );
        await withTimeout(approved.consumeStream(), 'approved reply blocked', 3000);
      } finally {
        outside.resolve();
        await withTimeout(Promise.all([other, nested]), 'outside blocked', 3000);
      }
      expect(overlap).toBe(false);
      expect(calls.sort()).toEqual(['child', 'outside']);
    });
  }
}

class SharedBus extends ControlledLeasePubSub {
  override get deliversAcrossProcesses() {
    return true;
  }
}

it.each(['plain', 'default', 'evented'] as const)('keeps a shared lease for an unfinished %s child', async engine => {
  const bus = new SharedBus();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let result: Promise<string> | undefined;
  const { agent, model, storage } = setup(
    async () => {
      result = (async () => {
        const stream = await child.stream('nested', { memory, runId: 'child' });
        let text = '';
        for await (const chunk of stream.fullStream) {
          if (chunk.type === 'error') throw chunk.payload.error;
          if (chunk.type === 'text-delta') text += chunk.payload.text;
        }
        return text;
      })().catch(error => String(error));
      if (engine === 'evented') await new Promise(resolve => setTimeout(resolve, 200));
      else await started.promise;
    },
    false,
    async message => {
      if (message.includes('nested')) {
        started.resolve();
        await finish.promise;
      }
    },
    false,
    false,
    bus,
  );
  const child = new Agent({
    id: 'child',
    name: 'child',
    instructions: 'Test',
    model,
    memory: new MockMemory({ storage }),
    ...(engine === 'plain' ? {} : { durable: { executionEngine: engine } }),
  });
  new Mastra({ agents: { agent, child }, storage, pubsub: bus, logger: false });
  try {
    const parent = await agent.stream('parent', { memory });
    await withTimeout(parent.consumeStream(), 'parent blocked', 2000);
    if (engine !== 'evented')
      await vi.waitFor(async () =>
        expect(
          await agentThreadStreamRuntime.isRunHoldingThreadLease(bus, 'child', memory.thread, memory.resource),
        ).toBe(true),
      );
  } finally {
    finish.resolve();
  }
  expect(await withTimeout(result!, 'child blocked', 3000)).toBe('answer');
  await vi.waitFor(() => expect(bus.owners.size).toBe(0));
});

for (const sibling of [false, true]) {
  for (const when of ['before', 'after']) {
    for (const op of ['queueMessage', 'sendMessage', 'stream', 'persist', 'discard'] as const) {
      if ((op === 'persist' || op === 'discard') && (sibling || when === 'before')) continue;
      it(`answers ${op} during lease transfer ${when} child ends, sibling=${sibling}`, async () => {
        const bus = new SharedBus();
        const transfer = Promise.withResolvers<void>();
        const moving = Promise.withResolvers<void>();
        bus.onTransferLease = moving.resolve;
        bus.transferLeaseWait = transfer.promise;
        const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        const children: Promise<unknown>[] = [];
        const calls: string[] = [];
        let held = false;
        const { agent, model, storage, history } = setup(
          async () => {
            for (const id of sibling ? ['one', 'two'] : ['one']) {
              children.push(child.stream(id, { memory, runId: id }).then(output => output.consumeStream()));
              await vi.waitFor(() => expect(calls).toContain(id));
            }
          },
          false,
          async message => {
            const id = ['one', 'two', 'outside'].find(k => message.includes(k));
            if (!id) return;
            if (id === 'outside')
              held = await agentThreadStreamRuntime.isRunHoldingThreadLease(
                bus,
                'outside',
                memory.thread,
                memory.resource,
              );
            calls.push(id);
            if (id !== 'outside') await gates[id === 'one' ? 0 : 1]!.promise;
          },
          false,
          false,
          bus,
        );
        const child = new Agent({
          id: 'child',
          name: 'child',
          instructions: 'Test',
          model,
          memory: new MockMemory({ storage }),
        });
        new Mastra({ agents: { agent, child }, storage, pubsub: bus, logger: false });
        const send = async () => {
          if (op === 'stream') return (await agent.stream('outside', { memory, runId: 'outside' })).consumeStream();
          if (op === 'persist' || op === 'discard')
            return agent.sendSignal(
              { type: 'user', tagName: 'user', contents: 'outside' },
              { ...target, ifActive: { behavior: op } },
            ).accepted;
          return agent[op]('outside', target).accepted;
        };
        try {
          await (await agent.stream('parent', { memory })).consumeStream();
          await withTimeout(moving.promise, 'transfer never started', 2000);
          const early = when === 'before' ? send() : undefined;
          gates[0]!.resolve();
          await children[0];
          if (!early)
            await vi.waitFor(() => expect(agent.getActiveThreadRunId(target)).toBe(sibling ? 'two' : undefined));
          const result = early ?? send();
          await new Promise(resolve => setTimeout(resolve, 50));
          transfer.resolve();
          gates[1]!.resolve();
          await withTimeout(result, 'input blocked', 3000);
          await vi.waitFor(() => expect(calls).toContain('outside'), { timeout: 3000 });
          if (op === 'stream') expect(held).toBe(true);
          await vi.waitFor(() => expect(bus.owners.size).toBe(0));
          const { messages } = await history.recall({ ...target, perPage: false });
          const input = messages.findIndex(
            m => m.role !== 'assistant' && m.content.parts.some(p => p.type === 'text' && p.text === 'outside'),
          );
          expect(
            input >= 0 &&
              messages
                .slice(input + 1)
                .some(
                  m => m.role === 'assistant' && m.content.parts.some(p => p.type === 'text' && p.text === 'answer'),
                ),
          ).toBe(true);
        } finally {
          transfer.resolve();
          for (const gate of gates) gate.resolve();
          await Promise.all(children);
        }
      });
    }
  }
}

it.each(['approve', 'decline', 'abort', 'takeover', 'late parent'] as const)(
  'parked child during lease transfer: %s',
  async action => {
    const bus = new SharedBus();
    const transfer = Promise.withResolvers<void>();
    const moving = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const park = Promise.withResolvers<void>();
    bus.onTransferLease = moving.resolve;
    bus.transferLeaseWait = transfer.promise;
    let parked: Promise<void>;
    let executions = 0;
    const { agent, model, storage } = setup(
      async () => {
        parked = child.stream('outside', { memory, runId: 'child' }).then(async output => {
          await output.consumeStream();
          expect(output.status).toBe('suspended');
        });
        await started.promise;
      },
      false,
      async message => {
        if (message.includes('outside')) {
          started.resolve();
          await park.promise;
        }
      },
      true,
      false,
      bus,
    );
    const child = new Agent({
      id: 'child',
      name: 'child',
      instructions: 'Test',
      model,
      memory: new MockMemory({ storage }),
      tools: {
        check: createTool({
          id: 'check',
          description: 'Check',
          inputSchema: z.object({}),
          requireApproval: true,
          execute: async () => {
            executions++;
            return 'checked';
          },
        }),
      },
    });
    new Mastra({ agents: { agent, child }, storage, pubsub: bus, logger: false });
    try {
      await (await agent.stream('parent', { memory })).consumeStream();
      await withTimeout(moving.promise, 'transfer never started', 2000);
      park.resolve();
      await parked!;
      if (action === 'late parent') {
        transfer.resolve();
        await vi.waitFor(async () =>
          expect(
            await agentThreadStreamRuntime.isRunHoldingThreadLease(bus, 'child', memory.thread, memory.resource),
          ).toBe(true),
        );
        const registration = bus.publishedData.find(
          event => event?.type === 'run-registered' && event.runId !== 'child',
        );
        await replayCompletedRun(bus, registration);
        expect(agent.getActiveThreadRunId(target)).toBe('child');
        child.abortRunStream('child');
        return;
      }
      const method = action === 'decline' ? 'declineToolCall' : 'approveToolCall';
      let settled = false;
      const result = child[method]({ runId: 'child', toolCallId: 'c1' })
        .then(
          async output => {
            await output.consumeStream();
            return output.status;
          },
          () => 'refused',
        )
        .finally(() => {
          settled = true;
        });
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(settled).toBe(false);
      if (action === 'abort') expect(child.abortRunStream('child')).toBe(true);
      if (action === 'takeover') for (const key of bus.owners.keys()) bus.owners.set(key, 'successor');
      transfer.resolve();
      expect(await withTimeout(result, 'resume blocked', 2000)).toBe(
        action === 'abort' || action === 'takeover' ? 'refused' : 'success',
      );
      expect(executions).toBe(action === 'approve' ? 1 : 0);
      if (action === 'takeover') {
        expect([...bus.owners.values()]).toEqual(['successor']);
        return;
      }
      await vi.waitFor(() => expect(bus.owners.size).toBe(0));
    } finally {
      transfer.resolve();
      park.resolve();
    }
  },
);

async function replayCompletedRun(bus: SharedBus, registration: { runId: string; streamId: string; sourceId: string }) {
  const topic = agentThreadStreamTopic(memory.resource, memory.thread);
  for (const type of ['run-registered', 'run-completed'])
    await bus.publish(topic, { data: { ...registration, type, status: 'success' } });
  await bus.flush();
}

it('releases a parked run after another local run finishes without a handoff', async () => {
  const bus = new SharedBus();
  const { agent, park } = setup(async () => {}, true, undefined, false, false, bus);
  const { runId } = await park();
  expect(agent.getActiveThreadRunId(target)).toBe(runId);
  const registration = bus.publishedData.find(event => event?.type === 'run-registered' && event.runId === runId);
  await replayCompletedRun(bus, { ...registration, runId: 'checker', streamId: 'checker-stream' });
  await vi.waitFor(() => expect(agent.getActiveThreadRunId(target)).toBeUndefined());
});
