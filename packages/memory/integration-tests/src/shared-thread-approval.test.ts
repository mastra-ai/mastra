import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSignal } from '@mastra/core/signals';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setup } from './shared-thread-agent';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

let dir: string;
let url: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'shared-thread-'));
  url = `file:${join(dir, 'test.db')}`;
});
let active: ReturnType<typeof setup>;
afterEach(async () => {
  await active?.storage.close();
  await rm(dir, { recursive: true, force: true });
});
function start(...args: Parameters<typeof setup>) {
  active = setup(...args);
  return active;
}

it.each([true, false])('keeps the intervening reply out of the resumed stream (approve: %s)', async approve => {
  const t = start(url, [{ call: 'c1' }, { text: 'Answer B' }, { text: 'Answer A' }]);
  const a = await t.ask('Question A');
  await t.ask('Question B');
  const reply = await t.answer(a, 'c1', approve);
  expect.soft(reply).toEqual({ text: 'Answer A', deltas: 'Answer A' });
  expect(await t.stored()).toEqual(['Answer A', 'Answer B', approve ? 'c1:result' : 'c1:output-denied']);
});

it.each([false, true])('preserves both parked calls and replies (overlap: %s)', async overlap => {
  const started = deferred();
  const gate = deferred();
  const t = start(url, [
    { call: 'c1' },
    { call: 'c2' },
    { text: 'Answer A', started: started.resolve, wait: overlap ? gate.promise : undefined },
    { text: 'Answer B' },
  ]);
  const a = await t.ask('Question A');
  const b = await t.ask('Question B');
  const resumed = t.answer(a, 'c1');
  if (overlap) await started.promise;
  else await resumed;
  try {
    expect.soft((await t.answer(b, 'c2')).text).toBe('Answer B');
  } finally {
    gate.resolve();
  }
  expect.soft((await resumed).text).toBe('Answer A');
  expect(await t.stored()).toEqual(['Answer A', 'Answer B', 'c1:result', 'c2:result']);
});

it.each([false, true])('resumes in a different process (durable: %s)', async durable => {
  // Park and finish the intervening turn in a separate process. Only the database survives.
  const runId = execFileSync(
    process.execPath,
    ['--import', 'tsx', 'src/park-shared-thread.mts', url, String(durable)],
    {
      encoding: 'utf8',
      timeout: 30000,
    },
  ).trim();
  const t = start(url, [{ text: 'Answer A' }], durable);
  expect.soft((await t.answer(runId, 'c1')).text).toBe('Answer A');
  // The checkpointed engine continues in A's original tool message. B stays separate in both engines.
  expect(await t.stored()).toEqual(
    durable ? ['Answer B', 'c1:result + Answer A'] : ['Answer A', 'Answer B', 'c1:result'],
  );
});

for (const store of ['memory', 'libsql']) {
  for (const via of ['text', 'user', 'reactive', 'sendMessage'] as const) {
    it.each(['A', 'B'])(
      `preserves the parked result and both replies after clock skew on ${store} via ${via} (last save: %s)`,
      async last => {
        const t = start(store === 'memory' ? undefined : url, [
          { call: 'c1' },
          ...(via === 'sendMessage' ? [] : [{ text: 'Answer B' }]),
          { text: 'Answer A' },
        ]);
        const a = await t.ask('Question A');
        const rows = (await t.storage.getStore('memory'))!;
        const writes = vi.spyOn(rows, 'saveMessages');
        // B reads A's parked call, but B's clock puts its question before that call.
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          vi.setSystemTime(Date.now() - 60_000);
          if (via === 'text') {
            await t.ask('Question B');
          } else if (via === 'sendMessage') {
            // A second agent sees the parked message but does not own the suspended run.
            const other = setup(t.storage, [{ text: 'Answer B' }]);
            const sent = await other.agent.sendMessage('Question B', { threadId: 'thread', resourceId: 'user' })
              .accepted;
            if (sent.action !== 'wake') throw new Error(`Expected wake, got ${sent.action}`);
            await sent.output.consumeStream();
          } else {
            const stream = await t.agent.stream(createSignal({ type: via, contents: 'Question B' }), {
              memory: { thread: 'thread', resource: 'user' },
            });
            await stream.consumeStream();
          }
        } finally {
          vi.useRealTimers();
        }
        const reply = structuredClone(
          writes.mock.calls
            .flatMap(([batch]) => batch.messages)
            .find(m => m.content.parts.some(part => part.type === 'text' && part.text === 'Answer B')),
        );
        writes.mockRestore();
        expect(reply).toBeDefined();
        await t.answer(a, 'c1');
        // Retry the actual write from B after A saves, without depending on scheduler timing.
        if (last === 'B') await rows.saveMessages({ messages: [reply!] });
        expect(await t.stored()).toEqual(['Answer A', 'Answer B', 'c1:result']);
      },
    );
  }
}

for (const backend of ['memory', 'libsql']) {
  it.each(['tool', 'assistant', 'same call', 'different call'] as const)(
    `checks first reply ownership for client %s input on ${backend}`,
    async role => {
      const t = start(backend === 'libsql' ? url : undefined, [{ text: 'Answer' }]);
      await t.storage.init();
      const store = (await t.storage.getStore('memory'))!;
      const now = Date.now();
      await store.saveThread({
        thread: {
          id: 'thread',
          title: 'Thread',
          resourceId: 'user',
          createdAt: new Date(now),
          updatedAt: new Date(now),
        },
      });
      const row = { threadId: 'thread', resourceId: 'user', role: 'assistant' as const };
      await store.saveMessages({
        messages: [
          {
            ...row,
            id: 'call',
            createdAt: new Date(now - 2000),
            content: {
              format: 2,
              parts: [
                {
                  type: 'tool-invocation',
                  toolInvocation: {
                    toolName: 'client',
                    toolCallId: role === 'same call' ? 'earlier' : 'client1',
                    args: {},
                    state: 'call',
                  },
                },
              ],
            },
          },
          {
            ...row,
            id: 'other',
            createdAt: new Date(now + 60000),
            content: {
              format: 2,
              parts: role.endsWith('call')
                ? [
                    {
                      type: 'tool-invocation',
                      toolInvocation: {
                        toolName: 'client',
                        toolCallId: role === 'same call' ? 'client1' : 'client2',
                        args: {},
                        state: 'call',
                      },
                    },
                  ]
                : [{ type: 'text', text: 'Other' }],
            },
          },
        ],
      });
      const stream = await t.agent.stream(
        role !== 'assistant'
          ? {
              role: 'tool',
              content: [
                {
                  type: 'tool-result',
                  toolName: 'client',
                  toolCallId: 'client1',
                  output: { type: 'text', value: 'result' },
                },
              ],
            }
          : { role: 'assistant', content: 'incoming' },
        { memory: { thread: 'thread', resource: 'user', options: { retainFullInput: role.endsWith('call') } } },
      );
      await stream.consumeStream();
      const expected =
        role === 'same call'
          ? ['client1:call + Answer', 'client1:result']
          : [role === 'different call' ? 'client2:call' : 'Other', 'Answer'];
      expect(await t.stored()).toEqual(expect.arrayContaining(expected));
    },
  );
}

for (const backend of ['memory', 'libsql']) {
  it.each(['question', 'user', 'reactive', 'sendMessage'] as const)(
    `uses the last input to decide whether to continue a retained call with %s on ${backend}`,
    async via => {
      const t = start(backend === 'libsql' ? url : undefined, [{ text: 'Answer' }]);
      await t.storage.init();
      const store = (await t.storage.getStore('memory'))!;
      const now = Date.now();
      const thread = {
        id: 'thread',
        resourceId: 'user',
        title: 'Thread',
        createdAt: new Date(now),
        updatedAt: new Date(now),
      };
      await store.saveThread({ thread });
      const invocation = { toolName: 'client', toolCallId: 'client1', args: {} };
      const row = { threadId: thread.id, resourceId: thread.resourceId, role: 'assistant' as const };
      await store.saveMessages({
        messages: [
          {
            ...row,
            id: 'parked',
            createdAt: new Date(now + 60000),
            content: {
              format: 2,
              parts: [{ type: 'tool-invocation', toolInvocation: { ...invocation, state: 'call' } }],
            },
          },
        ],
      });
      const result = {
        ...row,
        id: 'result',
        createdAt: new Date(now - 1000),
        content: {
          format: 2 as const,
          parts: [
            {
              type: 'tool-invocation' as const,
              toolInvocation: { ...invocation, state: 'result' as const, result: 'done' },
            },
          ],
        },
      };
      const memory = { thread: thread.id, resource: thread.resourceId, options: { retainFullInput: true } };
      if (via === 'sendMessage') {
        // sendMessage takes one signal. The processor adds the result after that signal.
        const sent = await t.agent.sendMessage('New question', {
          threadId: thread.id,
          resourceId: thread.resourceId,
          ifIdle: {
            streamOptions: {
              memory,
              inputProcessors: [
                { id: 'retain-result', processInput: ({ messageList }) => messageList.add(result, 'input') },
              ],
            },
          },
        }).accepted;
        if (sent.action !== 'wake') throw new Error(`Expected wake, got ${sent.action}`);
        await sent.output.consumeStream();
      } else {
        const question = via === 'question' ? 'New question' : createSignal({ type: via, contents: 'New question' });
        const stream = await t.agent.stream([result, question], { memory });
        await stream.consumeStream();
      }
      const expected = via === 'sendMessage' ? ['client1:call + Answer', 'client1:result'] : ['client1:call', 'Answer'];
      expect(await t.stored()).toEqual(expect.arrayContaining(expected));
    },
  );
}
for (const backend of ['memory', 'libsql']) {
  it.each([
    { result: 'new ID', retainFullInput: true, newQuestion: false },
    { result: 'tool message', retainFullInput: true, newQuestion: false },
    { result: 'stored ID', retainFullInput: true, newQuestion: true },
    { result: 'stored ID', retainFullInput: false, newQuestion: true },
  ])(
    `uses send order for an echoed question and $result on ${backend} (retain: $retainFullInput)`,
    async ({ result, retainFullInput, newQuestion }) => {
      const t = start(backend === 'libsql' ? url : undefined, [{ text: 'Answer' }]);
      await t.storage.init();
      const store = (await t.storage.getStore('memory'))!;
      const now = Date.now();
      const row = { threadId: 'thread', resourceId: 'user' };
      const question = { id: 'old', role: 'user' as const, parts: [{ type: 'text' as const, text: 'Old question' }] };
      await store.saveThread({
        thread: {
          id: row.threadId,
          resourceId: row.resourceId,
          title: 'Thread',
          createdAt: new Date(now),
          updatedAt: new Date(now),
        },
      });
      // Recalled IDs take their stored timestamps, which put them after newly sent input.
      await store.saveMessages({
        messages: [
          {
            ...row,
            id: question.id,
            role: 'user',
            createdAt: new Date(now + 59000),
            content: { format: 2, parts: question.parts },
          },
          {
            ...row,
            id: 'stored',
            role: 'assistant',
            createdAt: new Date(now + 60000),
            content: {
              format: 2,
              parts: [
                {
                  type: 'tool-invocation',
                  toolInvocation: { toolCallId: 'client1', toolName: 'client', args: {}, state: 'call' },
                },
              ],
            },
          },
        ],
      });
      const outcome =
        result === 'tool message'
          ? {
              role: 'tool' as const,
              content: [
                {
                  type: 'tool-result' as const,
                  toolCallId: 'client1',
                  toolName: 'client',
                  output: { type: 'text' as const, value: 'done' },
                },
              ],
            }
          : {
              id: result === 'stored ID' ? 'stored' : 'other',
              role: 'assistant' as const,
              parts: [
                {
                  type: 'tool-client' as const,
                  toolCallId: 'client1',
                  state: 'output-available' as const,
                  input: {},
                  output: 'done',
                },
              ],
            };
      const next = { id: 'new', role: 'user' as const, parts: [{ type: 'text' as const, text: 'New question' }] };
      const output = await t.agent.stream(newQuestion ? [question, outcome, next] : [question, outcome], {
        memory: { thread: row.threadId, resource: row.resourceId, options: { retainFullInput } },
      });
      await output.consumeStream();
      const { messages } = await store.listMessages({ threadId: row.threadId, perPage: false });
      const answers = messages.filter(m => m.content.parts.some(p => p.type === 'text' && p.text === 'Answer'));
      expect(answers).toHaveLength(1);
      if (newQuestion) expect(answers[0]!.id).not.toBe('stored');
      else expect(answers[0]!.id).toBe('stored');
    },
  );
}
