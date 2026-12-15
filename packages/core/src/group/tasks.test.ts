import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { expect, it } from 'vitest';
import { Agent } from '../agent';
import type { TaskRecord } from '../storage/domains/thread-state/base';
import { InMemoryStore } from '../storage/mock';
import { mutateTaskList, TASK_STATE_TYPE } from '../tools/builtin/task-tools';
import type { ConversationEvent } from './index';
import { Conversation } from './index';

const finish = { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
const text = (delta: string) => [
  { type: 'text-start', id: 'x' },
  { type: 'text-delta', id: 'x', delta },
  { type: 'text-end', id: 'x' },
  finish,
];
const call = (toolName: string, input: object) => [
  { type: 'tool-call', toolCallId: toolName, toolCallType: 'function', toolName, input: JSON.stringify(input) },
  { ...finish, finishReason: 'tool-calls' },
];
function scripted(steps: ((prompt: string) => object[])[]) {
  let i = 0;
  return new MockLanguageModelV2({
    doStream: async ({ prompt }) => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      stream: convertArrayToReadableStream(steps[Math.min(i++, steps.length - 1)]!(JSON.stringify(prompt)) as never),
    }),
  });
}

it('runs an assigned task in its own thread and brings the result back as the task card', async () => {
  const scout = new Agent({
    id: 'scout',
    name: 'Scout',
    instructions: 'Research',
    model: scripted([
      () => call('group_task_create', { content: 'Draft the Relay tagline', assignee: 'writer' }),
      () => text('Logged a task for @writer.'),
    ]),
  });
  const writer = new Agent({
    id: 'writer',
    name: 'Writer',
    instructions: 'Write',
    model: scripted([
      () =>
        call('group_task_update', {
          id: 'task_draft_the_relay_tagline',
          status: 'completed',
          result: 'Debug offline. Ship faster.',
        }),
      () => text('Done: Offline-first debugging for everyone.'),
    ]),
  });
  const options = { storage: new InMemoryStore(), resourceId: 'team', agents: { scout, writer } };
  const room = await Conversation.create(options);
  const events: ConversationEvent[] = [];
  room.subscribe(e => events.push(e));

  const replies = await room.post({ sender: 'abhi', content: '@scout who owns the tagline?', wait: true });
  expect(replies.map(m => m.sender)).toEqual(['abhi', 'scout', 'writer']);
  expect(replies[2]!.content).toBe('Debug offline. Ship faster.');

  const [task] = await room.listTasks();
  expect(task).toMatchObject({
    content: 'Draft the Relay tagline',
    createdBy: 'scout',
    assignee: 'writer',
    status: 'completed',
    result: 'Debug offline. Ship faster.',
  });
  expect(task!.threadId).toBeDefined();
  expect(replies[2]!.source).toEqual(expect.objectContaining({ threadId: task!.threadId }));
  const taskThread = await Conversation.load({ ...options, id: task!.threadId! });
  expect(taskThread.parent).toMatchObject({ threadId: room.id, messageId: replies[1]!.id });
  expect(taskThread.messages.map(m => [m.sender, m.content])).toEqual([
    ['scout', '@writer Task: Draft the Relay tagline'],
    ['writer', 'Completed "Draft the Relay tagline":\nDebug offline. Ship faster.'],
  ]);
  expect(taskThread.resolved).toBe(true);
  expect(replies[1]!.taskId).toBe(task!.id);
  expect(replies[2]!.taskId).toBe(task!.id);
  const restored = await Conversation.load({ ...options, id: room.id });
  expect(restored.messages.map(m => m.taskId)).toEqual([undefined, task!.id, task!.id]);
  expect(events.filter(e => e.type === 'task.updated').map(e => e.task.status)).toEqual([
    'pending',
    'pending',
    'completed',
  ]);

  const thread = await room.thread({ messageId: replies[0]!.id });
  await thread.createTask({ actor: 'abhi', content: 'Review copy', assignee: 'scout' });
  const reloaded = await Conversation.load({ ...options, id: thread.id });
  expect((await reloaded.listTasks()).map(t => t.content)).toEqual(['Draft the Relay tagline', 'Review copy']);
  await expect(room.createTask({ actor: 'abhi', content: 'x', assignee: 'nobody' })).rejects.toThrow(
    'Unknown participant',
  );
});

it('does not run the assignee again in the main conversation when the creator also hands off to them', async () => {
  const scout = new Agent({
    id: 'scout',
    name: 'Scout',
    instructions: 'Research',
    model: scripted([
      () => [
        {
          type: 'tool-call',
          toolCallId: 'a',
          toolCallType: 'function',
          toolName: 'group_task_create',
          input: JSON.stringify({ content: 'Draft the Relay tagline', assignee: 'writer' }),
        },
        {
          type: 'tool-call',
          toolCallId: 'b',
          toolCallType: 'function',
          toolName: 'group_handoff',
          input: JSON.stringify({ to: 'writer' }),
        },
        { ...finish, finishReason: 'tool-calls' },
      ],
      () => text('Logged a task for @writer.'),
    ]),
  });
  let writerTurns = 0;
  const writer = new Agent({
    id: 'writer',
    name: 'Writer',
    instructions: 'Write',
    model: scripted([
      () => {
        writerTurns++;
        return call('group_task_update', {
          id: 'task_draft_the_relay_tagline',
          status: 'completed',
          result: 'Debug offline. Ship faster.',
        });
      },
      () => text('Done.'),
    ]),
  });
  const room = await Conversation.create({
    storage: new InMemoryStore(),
    resourceId: 'team',
    agents: { scout, writer },
  });
  const replies = await room.post({ sender: 'abhi', content: '@scout who owns the tagline?', wait: true });
  expect(replies.map(m => [m.sender, m.content])).toEqual([
    ['abhi', '@scout who owns the tagline?'],
    ['scout', 'Logged a task for @writer.'],
    ['writer', 'Debug offline. Ship faster.'],
  ]);
  expect(writerTurns).toBe(1);
});

it('completes an assigned task with the final reply when the assignee never marks it done', async () => {
  const scout = new Agent({
    id: 'scout',
    name: 'Scout',
    instructions: 'Research',
    model: scripted([
      () => call('group_task_create', { content: 'List competitors', assignee: 'writer' }),
      () => text('Logged.'),
    ]),
  });
  const writer = new Agent({
    id: 'writer',
    name: 'Writer',
    instructions: 'Write',
    model: scripted([() => text('GDB, LLDB, WinDbg.')]),
  });
  const room = await Conversation.create({
    storage: new InMemoryStore(),
    resourceId: 'team',
    agents: { scout, writer },
  });
  const replies = await room.post({ sender: 'abhi', content: '@scout plan it', wait: true });
  expect(replies.at(-1)).toMatchObject({ sender: 'writer', content: 'GDB, LLDB, WinDbg.' });
  expect(await room.listTasks()).toEqual([
    expect.objectContaining({ status: 'completed', result: 'GDB, LLDB, WinDbg.' }),
  ]);
});

it('keeps tasks across updates when the conversation has no storage', async () => {
  const room = new Conversation({
    agents: { writer: new Agent({ id: 'w', name: 'w', instructions: 'w', model: 'openai/gpt-4.1-mini' }) },
  });
  const task = await room.createTask({ actor: 'writer', content: 'Draft tagline' });
  await room.updateTask({ actor: 'writer', taskId: task.id, status: 'completed', result: 'Debug anywhere.' });
  expect(await room.listTasks()).toMatchObject([{ id: task.id, status: 'completed', result: 'Debug anywhere.' }]);
});

it('stores group tasks as standard thread task records the built-in task tools can read', async () => {
  const storage = new InMemoryStore();
  const writer = new Agent({ id: 'w', name: 'w', instructions: 'w', model: 'openai/gpt-4.1-mini' });
  const room = await Conversation.create({ storage, resourceId: 'r', agents: { writer } });
  await room.createTask({ actor: 'writer', content: 'Draft tagline', activeForm: 'Drafting tagline' });
  const state = await storage.getStore('threadState');
  const records = await state!.getState<TaskRecord[]>({ threadId: room.id, type: TASK_STATE_TYPE });
  expect(records).toMatchObject([
    { content: 'Draft tagline', status: 'pending', activeForm: 'Drafting tagline', createdBy: 'writer' },
  ]);
});

it('serializes group board writes with task tool writes on the same thread', async () => {
  const storage = new InMemoryStore();
  const writer = new Agent({ id: 'w', name: 'w', instructions: 'w', model: 'openai/gpt-4.1-mini' });
  const room = await Conversation.create({ storage, resourceId: 'r', agents: { writer } });
  const state = (await storage.getStore('threadState'))!;
  const toolWrite = (n: number) =>
    mutateTaskList<TaskRecord, void>(state, room.id, tasks => ({
      tasks: [...tasks, { id: `tool_${n}`, content: `tool ${n}`, status: 'pending', activeForm: `tool ${n}` }],
      result: undefined,
    }));
  await Promise.all([
    room.createTask({ actor: 'writer', content: 'group 1' }),
    toolWrite(1),
    room.createTask({ actor: 'writer', content: 'group 2' }),
    toolWrite(2),
  ]);
  const records = await state.getState<TaskRecord[]>({ threadId: room.id, type: TASK_STATE_TYPE });
  expect(records?.map(t => t.content).sort()).toEqual(['group 1', 'group 2', 'tool 1', 'tool 2']);
});

it("does not let a participant complete another participant's task", async () => {
  const writer = new Agent({
    id: 'writer',
    name: 'Writer',
    instructions: 'Write',
    model: scripted([() => call('group_task_create', { content: 'Draft the tagline' }), () => text('On it.')]),
  });
  const reviewer = new Agent({
    id: 'reviewer',
    name: 'Reviewer',
    instructions: 'Review',
    model: scripted([
      () => call('group_task_update', { id: 'task_draft_the_tagline', status: 'completed', result: 'Reviewer copy' }),
      () => text('PASS'),
    ]),
  });
  const room = await Conversation.create({
    storage: new InMemoryStore(),
    resourceId: 'team',
    agents: { writer, reviewer },
    participation: { reviewer: 'observe' },
  });

  const replies = await room.post({ sender: 'abhi', content: '@writer draft a tagline', wait: true });

  expect(replies.map(m => m.sender)).toEqual(['abhi', 'writer']);
  expect(await room.listTasks()).toMatchObject([{ createdBy: 'writer', status: 'pending' }]);
  expect(replies.filter(m => m.taskId).map(m => m.sender)).toEqual(['writer']);
});
