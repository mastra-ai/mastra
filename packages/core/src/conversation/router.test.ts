import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { expect, it } from 'vitest';
import { Agent } from '../agent';
import { Group, GroupManager, maxTurns, routers, textIncludes } from '../group';
import type { Router } from '../group';
import { InMemoryStore } from '../storage/mock';

const finish = { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
const agent = (id: string, reply: string) =>
  new Agent({
    id,
    name: id,
    instructions: id,
    model: new MockLanguageModelV2({
      doStream: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'x' },
          { type: 'text-delta', id: 'x', delta: reply },
          { type: 'text-end', id: 'x' },
          finish,
        ]),
      }),
    }),
  });

// Calls conversation_handoff on its first step, then replies with text.
const handing = (id: string, to: string, reply: string) => {
  let calls = 0;
  return new Agent({
    id,
    name: id,
    instructions: id,
    model: new MockLanguageModelV2({
      doStream: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream(
          calls++ % 2 === 0
            ? [
                {
                  type: 'tool-call',
                  toolCallId: `h${calls}`,
                  toolCallType: 'function',
                  toolName: 'conversation_handoff',
                  input: JSON.stringify({ to, reason: 'needs research' }),
                },
                { ...finish, finishReason: 'tool-calls' },
              ]
            : [
                { type: 'text-start', id: 'x' },
                { type: 'text-delta', id: 'x', delta: reply },
                { type: 'text-end', id: 'x' },
                finish,
              ],
        ),
      }),
    }),
  });
};

it('lets a group router decide who answers, in branches and after reload', async () => {
  const seen: string[] = [];
  // Every human post goes to the lead; the lead hands off with the tool as usual.
  const router: Router = input => {
    seen.push(`${input.message.sender}:${[...input.spoke].join(',')}`);
    return input.message.role === 'human' ? ['lead'] : undefined;
  };
  const location = { storage: new InMemoryStore(), resourceId: 'team' };
  const group = new Group(
    {
      id: 'launch',
      participants: {
        lead: handing('lead', 'scout', 'On it, scout will check competitors.'),
        scout: agent('scout', 'Done.'),
      },
      router,
    },
    location,
  );

  const room = await group.createConversation();
  const first = await room.send({ sender: 'abhi', content: '@scout what do competitors do?' });
  expect(first.map(m => m.sender)).toEqual(['abhi', 'lead', 'scout']);
  expect(seen).toEqual(['abhi:', 'lead:lead', 'scout:lead,scout']);
  expect(first[1]!.content).toBe('On it, scout will check competitors.');

  const restored = await group.getConversation(room.id);
  const thread = await restored.branch({ messageId: first[0]!.id });
  const reply = await thread.send({ sender: 'abhi', content: 'scout, anything else?' });
  expect(reply.map(m => m.sender)).toEqual(['abhi', 'lead', 'scout']);
});

it('drops unknown handles and the sender from routes', async () => {
  const group = new Group({
    participants: { solo: agent('solo', '@solo @ghost thanks') },
    router: () => ['solo', 'ghost', 'solo'],
  });
  const room = await group.createConversation();
  const messages = await room.send({ sender: 'abhi', content: 'hi' });
  expect(messages.map(m => m.sender)).toEqual(['abhi', 'solo']);
});

it('rotates human posts through speakers with roundRobin', async () => {
  const group = new Group({
    participants: { a: agent('a', 'A here, @b?'), b: agent('b', 'B here.'), c: agent('c', 'C here.') },
    router: routers.roundRobin(['a', 'b']),
  });
  const room = await group.createConversation();
  const senders = [];
  for (let i = 0; i < 3; i++) senders.push((await room.send({ sender: 'abhi', content: 'next' }))[1]!.sender);
  // Agent replies don't hand off, so a's @b is ignored and c is never in the rotation.
  expect(senders).toEqual(['a', 'b', 'a']);
  expect(room.messages).toHaveLength(6);
});

it('runs a sequence and lets stopWhen cut it short', async () => {
  const group = new Group({
    participants: { draft: agent('draft', 'v1'), edit: agent('edit', 'v2 DONE'), ship: agent('ship', 'shipped') },
    router: { type: 'sequence', order: ['draft', 'edit', 'ship'] },
  });
  const room = await group.createConversation();
  expect((await room.send({ sender: 'abhi', content: 'go' })).map(m => m.sender)).toEqual([
    'abhi',
    'draft',
    'edit',
    'ship',
  ]);
  const stopped = await room.send({ sender: 'abhi', content: 'again', stopWhen: textIncludes('DONE') });
  expect(stopped.map(m => m.sender)).toEqual(['abhi', 'draft', 'edit']);
  const one = await room.send({ sender: 'abhi', content: 'once', stopWhen: maxTurns(1) });
  expect(one.map(m => m.sender)).toEqual(['abhi', 'draft']);
});

it('stores router specs with dynamic groups', async () => {
  const agents = { a: agent('a', 'A.'), b: agent('b', 'B.') };
  const manager = new GroupManager(
    () => storage,
    async id => agents[id as 'a' | 'b'],
  );
  const storage = new InMemoryStore();
  const created = await manager.create({
    resourceId: 'team',
    name: 'Pair',
    participants: { a: { id: 'a' }, b: { id: 'b' } },
    router: { type: 'roundRobin' },
  });
  expect((await manager.describe(created.id, { resourceId: 'team' })).router).toEqual({ type: 'roundRobin' });

  const group = await manager.get(created.id, { resourceId: 'team' });
  expect(group.routerSpec).toEqual({ type: 'roundRobin' });
  const room = await group.createConversation();
  await room.send({ sender: 'abhi', content: '@b first' });
  const second = await room.send({ sender: 'abhi', content: '@b second' });
  // roundRobin ignores mentions: the first post went to a, the second to b.
  expect(room.messages.filter(m => m.role === 'agent').map(m => m.sender)).toEqual(['a', 'b']);
  expect(second[1]!.sender).toBe('b');
});

it('rejects a selector spec whose agent does not exist', async () => {
  const storage = new InMemoryStore();
  const manager = new GroupManager(
    () => storage,
    async id => {
      if (id === 'a') return agent('a', 'A.');
      throw new Error(`Agent ${id} not found`);
    },
  );
  await expect(
    manager.create({
      resourceId: 'team',
      name: 'Picked',
      participants: { a: { id: 'a' } },
      router: { type: 'selector', agent: 'missing' },
    }),
  ).rejects.toThrow('missing');
  expect(await manager.list({ resourceId: 'team' })).toEqual([]);
});

it('treats @handles in agent replies as references and records tool handoffs', async () => {
  const group = new Group(
    {
      participants: {
        lead: agent('lead', 'Thanks @scout, nice work.'),
        writer: handing('writer', 'scout', 'Scout, can you verify pricing?'),
        scout: agent('scout', 'Verified.'),
      },
    },
    { storage: new InMemoryStore(), resourceId: 'team' },
  );
  const room = await group.createConversation();
  const events: unknown[] = [];
  room.subscribe(e => {
    if (e.type === 'handoff') events.push(e);
  });
  expect((await room.send({ sender: 'abhi', content: '@lead wrap up' })).map(m => m.sender)).toEqual(['abhi', 'lead']);
  expect((await room.send({ sender: 'abhi', content: '@writer go' })).map(m => m.sender)).toEqual([
    'abhi',
    'writer',
    'scout',
  ]);
  expect(events).toEqual([{ type: 'handoff', from: 'writer', to: 'scout', reason: 'needs research' }]);
});

it('tells a router which conversation a post is in, so a thread can route differently', async () => {
  const location = { storage: new InMemoryStore(), resourceId: 'team' };
  const group = new Group(
    {
      participants: { lead: agent('lead', 'Lead here.'), worker: agent('worker', 'Worker here.') },
      router: ({ message, conversation }) =>
        message.role === 'human' ? (conversation.parent ? 'worker' : 'lead') : [],
    },
    location,
  );
  const room = await group.createConversation();
  const [post] = await room.send({ sender: 'abhi', content: 'hello' });
  expect(room.messages.map(m => m.sender)).toEqual(['abhi', 'lead']);
  const thread = await room.branch({ messageId: post!.id });
  const restored = await group.getConversation(thread.id);
  expect((await restored.send({ sender: 'abhi', content: 'hello' })).map(m => m.sender)).toEqual(['abhi', 'worker']);
});
