import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { expect, it } from 'vitest';
import { Agent } from '../agent';
import { InMemoryStore } from '../storage/mock';
import { createTool } from '../tools';
import { maxTurns, Conversation } from './index';

it('restores only the parent prefix and publishes only the selected result', async () => {
  const options = { storage: new InMemoryStore(), resourceId: 'team', agents: {} };
  const room = await Conversation.create(options);
  const [anchor] = await room.post({ sender: 'abhi', content: 'Relay', wait: true });
  await room.post({ sender: 'abhi', content: 'later', wait: true });
  const child = await room.thread({ messageId: anchor!.id });
  await child.post({ sender: 'saba', content: 'draft', wait: true });
  const [result] = await child.post({ sender: 'saba', content: 'approved', wait: true });
  const restored = await Conversation.load({ ...options, id: child.id });
  expect(restored.context.map(m => m.content)).toEqual(['Relay', 'draft', 'approved']);
  await room.report(restored, result!.id);
  const parent = await Conversation.load({ ...options, id: room.id });
  expect(parent.messages.map(m => m.content)).toEqual(['Relay', 'later', 'approved']);
  expect(parent.messages.at(-1)?.source).toEqual({ threadId: child.id, messageId: result!.id });
  await expect(Conversation.load({ ...options, id: child.id, resourceId: 'other' })).rejects.toThrow('not found');
});

it('still answers a mention when the agent makes an invalid conversation action', async () => {
  let calls = 0;
  const finish = { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  const model = new MockLanguageModelV2({
    doStream: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      stream: convertArrayToReadableStream(
        calls++ === 0
          ? [
              {
                type: 'tool-call',
                toolCallId: 't1',
                toolCallType: 'function',
                toolName: 'group_thread',
                input: JSON.stringify({ content: 'Check this', target: 'writer' }),
              },
              { ...finish, finishReason: 'tool-calls' },
            ]
          : [
              { type: 'text-start', id: 'x' },
              { type: 'text-delta', id: 'x', delta: 'Offline-only, so no cloud sync headline.' },
              { type: 'text-end', id: 'x' },
              finish,
            ],
      ),
    }),
  });
  const writer = new Agent({ id: 'writer', name: 'Writer', instructions: 'Write', model });
  const room = await Conversation.create({ storage: new InMemoryStore(), resourceId: 'team', agents: { writer } });
  const added = await room.post({ sender: 'abhi', content: '@writer headline with cloud sync', wait: true });
  expect(added.map(m => [m.sender, m.content])).toEqual([
    ['abhi', '@writer headline with cloud sync'],
    ['writer', 'Offline-only, so no cloud sync headline.'],
  ]);
});

it('closes an unresolved side discussion and brings its outcome back', async () => {
  const finish = { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  const text = (delta: string) => [
    { type: 'text-start', id: 'x' },
    { type: 'text-delta', id: 'x', delta },
    { type: 'text-end', id: 'x' },
    finish,
  ];
  const model = (turns: unknown[][]) => {
    let i = 0;
    return new MockLanguageModelV2({
      doStream: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream((turns[i++] ?? text('PASS')) as any),
      }),
    });
  };
  const writer = new Agent({
    id: 'writer',
    name: 'Writer',
    instructions: 'Write',
    model: model([text('Sync everywhere!'), text('Works fully offline.')]),
  });
  const reviewer = new Agent({
    id: 'reviewer',
    name: 'Reviewer',
    instructions: 'Review',
    model: model([
      [
        {
          type: 'tool-call',
          toolCallId: 't1',
          toolCallType: 'function',
          toolName: 'group_thread',
          input: JSON.stringify({ content: 'v1 is offline-only, please fix', target: 'writer' }),
        },
        { ...finish, finishReason: 'tool-calls' },
      ],
    ]),
  });
  const options = { storage: new InMemoryStore(), resourceId: 'team' };
  const room = await Conversation.create({
    ...options,
    participants: { writer, reviewer: { agent: reviewer, participation: 'observe' } },
  });
  await room.post({ sender: 'abhi', content: 'Offline-only. @writer headline', wait: true });
  const parent = await Conversation.load({
    ...options,
    participants: { writer, reviewer: { agent: reviewer, participation: 'observe' } },
    id: room.id,
  });
  const outcome = parent.messages.at(-1)!;
  expect([outcome.sender, outcome.content]).toEqual(['writer', 'Works fully offline.']);
  const thread = await Conversation.load({
    ...options,
    participants: { writer, reviewer: { agent: reviewer, participation: 'observe' } },
    id: outcome.source!.threadId,
  });
  expect(thread.resolved).toBe(true);
});

it('does not route mentions to removed agents after reloading a thread', async () => {
  const scout = new Agent({
    id: 'scout',
    name: 'Scout',
    instructions: 'Research',
    model: new MockLanguageModelV2({
      doStream: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'x' },
          { type: 'text-delta', id: 'x', delta: 'ok' },
          { type: 'text-end', id: 'x' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ]),
      }),
    }),
  });
  const options = { storage: new InMemoryStore(), resourceId: 'team', agents: { scout } };
  const room = await Conversation.create(options);
  const [anchor] = await room.post({ sender: 'abhi', content: 'Relay', wait: true });
  const child = await room.thread({ messageId: anchor!.id });
  await child.remove('scout');
  const restored = await Conversation.load({ ...options, id: child.id });
  expect(restored.handles).toEqual([]);
  expect(await restored.post({ sender: 'abhi', content: '@scout hello', wait: true })).toHaveLength(1);
  expect((await Conversation.load({ ...options, id: room.id })).handles).toEqual(['scout']);
});

it('accepts overlapping posts, isolates replies and cancels without losing the post', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const participant = (id: string) =>
    new Agent({
      id,
      name: id,
      instructions: 'Answer',
      model: new MockLanguageModelV2({
        doStream: async () => {
          if (id === 'writer') await gate;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream([
              { type: 'text-start', id: 'x' },
              { type: 'text-delta', id: 'x', delta: 'Ready' },
              { type: 'text-end', id: 'x' },
              { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
            ]),
          };
        },
      }),
    });
  const options = {
    storage: new InMemoryStore(),
    resourceId: 'team',
    agents: { writer: participant('writer'), scout: participant('scout') },
  };
  const room = await Conversation.create(options);
  const failures: string[] = [];
  room.subscribe(event => {
    if (event.type === 'turn.failed') failures.push(event.messageId);
  });
  const slow = await room.post({ sender: 'abhi', content: '@writer draft' });
  try {
    const fast = await room.post({ sender: 'saba', content: '@scout check', wait: true });
    expect(fast.map(m => m.sender)).toEqual(['saba', 'scout']);
    expect(room.messages.map(m => m.sender)).toEqual(['abhi', 'saba', 'scout']);
    slow.cancel();
  } finally {
    release();
  }
  await expect(slow.done).rejects.toThrow();
  expect(failures).toEqual([slow.message.id]);
  const restored = await Conversation.load({ ...options, id: room.id });
  expect(restored.messages.map(m => m.id)).toEqual(room.messages.map(m => m.id));
});

it('answers unaddressed messages with the last agent who spoke, else the first non-observer', async () => {
  const finish = { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  const say = (text: string) =>
    new MockLanguageModelV2({
      doStream: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'x' },
          { type: 'text-delta', id: 'x', delta: text },
          { type: 'text-end', id: 'x' },
          finish,
        ]),
      }),
    });
  const writer = new Agent({ id: 'writer', name: 'Writer', instructions: 'Write', model: say('writer here') });
  const scout = new Agent({ id: 'scout', name: 'Scout', instructions: 'Scout', model: say('scout here') });
  const room = await Conversation.create({
    storage: new InMemoryStore(),
    resourceId: 'team',
    agents: { writer, scout },
  });
  expect((await room.post({ sender: 'abhi', content: 'yo', wait: true })).map(m => m.sender)).toEqual([
    'abhi',
    'writer',
  ]);
  await room.post({ sender: 'abhi', content: '@scout hi', wait: true });
  expect((await room.post({ sender: 'abhi', content: 'and?', wait: true })).map(m => m.sender)).toEqual([
    'abhi',
    'scout',
  ]);

  await expect(room.post({ sender: 'writer', content: 'I approve' })).rejects.toThrow('"writer" is an agent');
  const posted = await room.post({ sender: 'abhi', content: '@writer again' });
  expect(posted.message.content).toBe('@writer again');
  expect((await posted.done).map(m => m.sender)).toEqual(['abhi', 'writer']);
});

it('routes @everyone to every member and ignores @mentions in agent replies', async () => {
  const finish = { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  const say = (text: string) =>
    new MockLanguageModelV2({
      doStream: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'x' },
          { type: 'text-delta', id: 'x', delta: text },
          { type: 'text-end', id: 'x' },
          finish,
        ]),
      }),
    });
  const writer = new Agent({ id: 'writer', name: 'Writer', instructions: 'Write', model: say('pass it on @scout') });
  const scout = new Agent({ id: 'scout', name: 'Scout', instructions: 'Scout', model: say('back to you @writer') });
  const room = await Conversation.create({
    storage: new InMemoryStore(),
    resourceId: 'team',
    agents: { writer, scout },
  });
  const everyone = await room.post({ sender: 'abhi', content: '@everyone hello', stopWhen: maxTurns(2), wait: true });
  expect(everyone.map(m => m.sender)).toEqual(['abhi', 'writer', 'scout']);
  const chain = await room.post({
    sender: 'abhi',
    content: '@writer start telephone',
    stopWhen: maxTurns(8),
    wait: true,
  });
  expect(chain.map(m => m.sender)).toEqual(['abhi', 'writer']);
});

it("runs the agent's own steps in a turn, so a tool result reaches the reply", async () => {
  const finish = { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  const text = (delta: string) => [
    { type: 'text-start', id: 'x' },
    { type: 'text-delta', id: 'x', delta },
    { type: 'text-end', id: 'x' },
  ];
  const lookup = [
    {
      type: 'tool-call',
      toolCallId: 't1',
      toolCallType: 'function',
      toolName: 'lookupOrder',
      input: JSON.stringify({ id: 'A-7' }),
    },
    { ...finish, finishReason: 'tool-calls' },
  ];
  const steps = [
    () => [...text('Let me check.'), ...lookup],
    (prompt: string) => [...text(prompt.includes('ships Tuesday') ? 'A-7 ships Tuesday.' : 'No idea.'), finish],
    () => lookup,
    () => [...text('PASS'), finish],
  ];
  let i = 0;
  const model = new MockLanguageModelV2({
    doStream: async ({ prompt }) => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      stream: convertArrayToReadableStream(steps[i++]!(JSON.stringify(prompt)) as any),
    }),
  });
  const lookupOrder = createTool({
    id: 'lookupOrder',
    description: 'Look up an order',
    execute: async () => 'ships Tuesday',
  });
  const clerk = new Agent({
    id: 'clerk',
    name: 'Clerk',
    instructions: 'Answer',
    model,
    tools: { lookupOrder },
    defaultOptions: { maxSteps: 3 },
  });
  const room = await Conversation.create({ storage: new InMemoryStore(), resourceId: 'team', agents: { clerk } });
  const replies = await room.post({ sender: 'abhi', content: '@clerk when does A-7 ship?', wait: true });
  expect(replies.map(m => [m.sender, m.content])).toEqual([
    ['abhi', '@clerk when does A-7 ship?'],
    ['clerk', 'Let me check.\n\nA-7 ships Tuesday.'],
  ]);
  expect((await room.post({ sender: 'abhi', content: '@clerk thanks', wait: true })).map(m => m.sender)).toEqual(['abhi']);
  expect(i).toBe(4);
});

it('saves a thread opened without a title with an empty title', async () => {
  const storage = new InMemoryStore();
  const room = await Conversation.create({ storage, resourceId: 'team', agents: {} });
  const [anchor] = await room.post({ sender: 'abhi', content: 'Relay', wait: true });
  const thread = await room.thread({ messageId: anchor!.id });
  const memory = await storage.getStore('memory');
  expect((await memory!.getThreadById({ threadId: thread.id }))?.title).toBe('');
});

it('posts only through group_reply for a participant set to reply with the tool', async () => {
  const finish = { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  const replyCall = (id: string, content: string) => [
    {
      type: 'tool-call',
      toolCallId: id,
      toolCallType: 'function',
      toolName: 'group_reply',
      input: JSON.stringify({ content }),
    },
    { ...finish, finishReason: 'tool-calls' },
  ];
  const text = (delta: string) => [
    { type: 'text-start', id: 'x' },
    { type: 'text-delta', id: 'x', delta },
    { type: 'text-end', id: 'x' },
    finish,
  ];
  const steps = [
    replyCall('r1', 'On it.'),
    replyCall('r2', 'A-7 ships Tuesday.'),
    text('Posted both.'),
    text('Nothing to add.'),
  ];
  let i = 0;
  const clerk = new Agent({
    id: 'clerk',
    name: 'Clerk',
    instructions: 'Answer',
    model: new MockLanguageModelV2({
      doStream: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream(steps[i++] as any),
      }),
    }),
  });
  const room = await Conversation.create({
    storage: new InMemoryStore(),
    resourceId: 'team',
    participants: { clerk: { agent: clerk, reply: 'tool' } },
  });
  const replies = await room.post({ sender: 'abhi', content: '@clerk when does A-7 ship?', wait: true });
  expect(replies.map(m => [m.sender, m.content])).toEqual([
    ['abhi', '@clerk when does A-7 ship?'],
    ['clerk', 'On it.'],
    ['clerk', 'A-7 ships Tuesday.'],
  ]);
  expect((await room.post({ sender: 'abhi', content: '@clerk thanks', wait: true })).map(m => m.sender)).toEqual(['abhi']);
});
