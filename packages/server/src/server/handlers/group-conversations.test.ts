import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MASTRA_RESOURCE_ID_KEY } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { createMockModel } from '@mastra/core/test-utils/llm-mock';
import { expect, it } from 'vitest';
import {
  CREATE_GROUP_ROUTE,
  GET_GROUP_ROUTE,
  LIST_GROUPS_ROUTE,
  CREATE_GROUP_CONVERSATION_ROUTE,
  SEND_GROUP_MESSAGE_ROUTE,
  POST_GROUP_MESSAGE_ROUTE,
  STREAM_GROUP_MESSAGE_ROUTE,
  BRANCH_GROUP_CONVERSATION_ROUTE,
  GET_GROUP_CONVERSATION_ROUTE,
  LIST_GROUP_CONVERSATIONS_ROUTE,
  LIST_GROUP_TASKS_ROUTE,
  CREATE_GROUP_TASK_ROUTE,
  UPDATE_GROUP_TASK_ROUTE,
  GROUP_EVENTS_ROUTE,
  RESUME_GROUP_CONVERSATION_ROUTE,
} from './group-conversations';
import { createTestServerContext } from './test-utils';

it('restores the group and its branch only for the originating resource', async () => {
  const writer = new Agent({
    id: 'writer',
    name: 'Writer',
    instructions: 'Write',
    model: createMockModel({ mockText: 'ok' }),
  });
  const mastra = new Mastra({ storage: new InMemoryStore(), agents: { writer } });
  const ctx = createTestServerContext({ mastra });
  ctx.requestContext.set(MASTRA_RESOURCE_ID_KEY, 'alice');
  const group = await CREATE_GROUP_ROUTE.handler({
    ...ctx,
    name: 'Marketing',
    participants: { writer: { id: 'writer' } },
  });
  expect(group).toMatchObject({ name: 'Marketing', participants: { writer: { id: 'writer' } } });
  expect(await LIST_GROUPS_ROUTE.handler(ctx)).toEqual([group]);
  expect(await GET_GROUP_ROUTE.handler({ ...ctx, groupId: group.id })).toEqual(group);
  const room = await CREATE_GROUP_CONVERSATION_ROUTE.handler({ ...ctx, groupId: group.id, title: 'Relay' });
  const params = { ...ctx, groupId: group.id, conversationId: room.id };
  const sent = await SEND_GROUP_MESSAGE_ROUTE.handler({ ...params, content: 'Offline only' });
  const messageId = sent.messages[0]!.id;
  const child = await BRANCH_GROUP_CONVERSATION_ROUTE.handler({ ...params, messageId });
  expect(
    await GET_GROUP_CONVERSATION_ROUTE.handler({ ...ctx, groupId: group.id, conversationId: child.id }),
  ).toMatchObject({
    members: ['writer'],
    parent: { threadId: room.id, messageId },
    messages: [],
  });
  expect((await GET_GROUP_CONVERSATION_ROUTE.handler(params)).messages).toMatchObject([
    { role: 'human', content: 'Offline only' },
    { role: 'agent', sender: 'writer', content: 'ok' },
  ]);
  expect(await LIST_GROUP_CONVERSATIONS_ROUTE.handler({ ...ctx, groupId: group.id })).toHaveLength(2);
  const other = await CREATE_GROUP_ROUTE.handler({ ...ctx, name: 'Other', participants: { writer: { id: 'writer' } } });
  expect(await LIST_GROUP_CONVERSATIONS_ROUTE.handler({ ...ctx, groupId: other.id })).toEqual([]);
  await expect(
    GET_GROUP_CONVERSATION_ROUTE.handler({ ...ctx, groupId: other.id, conversationId: room.id }),
  ).rejects.toMatchObject({ status: 404 });
  ctx.requestContext.set(MASTRA_RESOURCE_ID_KEY, 'bob');
  expect(await LIST_GROUPS_ROUTE.handler(ctx)).toEqual([]);
  await expect(GET_GROUP_ROUTE.handler({ ...ctx, groupId: group.id })).rejects.toMatchObject({ status: 404 });
  await expect(
    CREATE_GROUP_CONVERSATION_ROUTE.handler({ ...ctx, groupId: group.id, title: 'Private' }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(LIST_GROUP_CONVERSATIONS_ROUTE.handler({ ...ctx, groupId: group.id })).rejects.toMatchObject({
    status: 404,
  });
  await expect(GET_GROUP_CONVERSATION_ROUTE.handler(params)).rejects.toMatchObject({ status: 404 });
  await expect(SEND_GROUP_MESSAGE_ROUTE.handler({ ...params, content: 'Not mine' })).rejects.toMatchObject({
    status: 404,
  });
});

it('streams a mentioned agent reply and persists it', async () => {
  const writer = new Agent({
    id: 'writer',
    name: 'Writer',
    instructions: 'Write',
    model: createMockModel({ mockText: 'Relay works offline.' }),
  });
  const mastra = new Mastra({ storage: new InMemoryStore(), agents: { writer } });
  const ctx = createTestServerContext({ mastra });
  ctx.requestContext.set(MASTRA_RESOURCE_ID_KEY, 'alice');
  const group = await CREATE_GROUP_ROUTE.handler({
    ...ctx,
    name: 'Launch',
    participants: { writer: { id: 'writer' } },
  });
  const room = await CREATE_GROUP_CONVERSATION_ROUTE.handler({ ...ctx, groupId: group.id, title: 'Relay' });
  const stream = (await STREAM_GROUP_MESSAGE_ROUTE.handler({
    ...ctx,
    groupId: group.id,
    conversationId: room.id,
    content: '@writer headline?',
  })) as ReadableStream<any>;
  const events: any[] = [];
  for await (const event of stream) events.push(event);
  const deltas = events.filter(e => e.type === 'delta');
  expect(deltas.length).toBeGreaterThan(0);
  expect(deltas.every(e => e.conversationId === room.id && e.sender === 'writer')).toBe(true);
  expect(deltas.map(e => e.text).join('')).toBe('Relay works offline.');
  expect(events.at(-1)).toMatchObject({ type: 'done' });
  expect(
    (await GET_GROUP_CONVERSATION_ROUTE.handler({ ...ctx, groupId: group.id, conversationId: room.id })).messages,
  ).toMatchObject([
    { sender: 'You', content: '@writer headline?' },
    { sender: 'writer', content: 'Relay works offline.' },
  ]);
});

it("passes a thread's new messages to its parent's subscribers", async () => {
  const writer = new Agent({
    id: 'writer',
    name: 'Writer',
    instructions: 'Write',
    model: createMockModel({ mockText: 'ok' }),
  });
  const mastra = new Mastra({ storage: new InMemoryStore(), agents: { writer } });
  const ctx = createTestServerContext({ mastra });
  ctx.requestContext.set(MASTRA_RESOURCE_ID_KEY, 'alice');
  const group = await CREATE_GROUP_ROUTE.handler({
    ...ctx,
    name: 'Launch',
    participants: { writer: { id: 'writer' } },
  });
  const room = await CREATE_GROUP_CONVERSATION_ROUTE.handler({ ...ctx, groupId: group.id, title: 'Relay' });
  const params = { ...ctx, groupId: group.id, conversationId: room.id };
  const sent = await SEND_GROUP_MESSAGE_ROUTE.handler({ ...params, content: 'Offline only' });
  const thread = await BRANCH_GROUP_CONVERSATION_ROUTE.handler({ ...params, messageId: sent.messages[0]!.id });
  const reader = ((await GROUP_EVENTS_ROUTE.handler(params)) as ReadableStream<any>).getReader();
  expect((await reader.read()).value).toMatchObject({ type: 'ready' });

  await POST_GROUP_MESSAGE_ROUTE.handler({ ...params, conversationId: thread.id, content: '@writer shorter?' });
  expect((await reader.read()).value).toMatchObject({
    type: 'thread.message.created',
    threadId: thread.id,
    message: { sender: 'You', content: '@writer shorter?' },
  });
  expect((await reader.read()).value).toMatchObject({
    type: 'thread.message.created',
    threadId: thread.id,
    message: { sender: 'writer', content: 'ok' },
  });
  await reader.cancel();
});

it('manages the conversation task board and notifies subscribers', async () => {
  const writer = new Agent({
    id: 'writer',
    name: 'Writer',
    instructions: 'Write',
    model: createMockModel({ mockText: 'ok' }),
  });
  const mastra = new Mastra({ storage: new InMemoryStore(), agents: { writer } });
  const ctx = createTestServerContext({ mastra });
  ctx.requestContext.set(MASTRA_RESOURCE_ID_KEY, 'alice');
  const group = await CREATE_GROUP_ROUTE.handler({
    ...ctx,
    name: 'Launch',
    participants: { writer: { id: 'writer' } },
  });
  const room = await CREATE_GROUP_CONVERSATION_ROUTE.handler({ ...ctx, groupId: group.id, title: 'Relay' });
  const params = { ...ctx, groupId: group.id, conversationId: room.id };
  const events = (await GROUP_EVENTS_ROUTE.handler(params)) as ReadableStream<any>;
  const reader = events.getReader();
  expect((await reader.read()).value).toMatchObject({ type: 'ready' });

  const task = await CREATE_GROUP_TASK_ROUTE.handler({
    ...params,
    content: 'Draft tagline',
    brief: 'One line, offline-first, no cloud claims.',
  });
  expect(task).toMatchObject({
    content: 'Draft tagline',
    brief: 'One line, offline-first, no cloud claims.',
    status: 'pending',
    createdBy: 'You',
  });
  expect((await reader.read()).value).toMatchObject({ type: 'task.updated', task: { id: task.id } });

  const done = await UPDATE_GROUP_TASK_ROUTE.handler({
    ...params,
    taskId: task.id,
    status: 'completed',
    result: 'Shipped',
  });
  expect(done).toMatchObject({ status: 'completed', result: 'Shipped' });
  expect((await reader.read()).value).toMatchObject({ type: 'task.updated', task: { status: 'completed' } });
  await reader.cancel();

  expect(await LIST_GROUP_TASKS_ROUTE.handler(params)).toMatchObject([{ id: task.id, status: 'completed' }]);
  await expect(
    UPDATE_GROUP_TASK_ROUTE.handler({ ...params, taskId: 'missing', status: 'completed' }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    CREATE_GROUP_TASK_ROUTE.handler({ ...params, content: 'Nope', assignee: 'ghost' }),
  ).rejects.toMatchObject({ status: 400 });
});

it('stores a router spec and rejects orders that name non-members', async () => {
  const agent = (id: string) => new Agent({ id, name: id, instructions: id, model: createMockModel({ mockText: id }) });
  const mastra = new Mastra({ storage: new InMemoryStore(), agents: { a: agent('a'), b: agent('b') } });
  const ctx = createTestServerContext({ mastra });
  ctx.requestContext.set(MASTRA_RESOURCE_ID_KEY, 'alice');
  const participants = { a: { id: 'a' }, b: { id: 'b' } };
  const body = { name: 'Pipeline', participants, router: { type: 'sequence' as const, order: ['a', 'b'] } };
  expect(
    CREATE_GROUP_ROUTE.bodySchema!.safeParse({ ...body, router: { type: 'sequence', order: ['a', 'z'] } }).success,
  ).toBe(false);
  const group = await CREATE_GROUP_ROUTE.handler({ ...ctx, ...CREATE_GROUP_ROUTE.bodySchema!.parse(body) });
  expect(group.router).toEqual(body.router);
  const room = await CREATE_GROUP_CONVERSATION_ROUTE.handler({ ...ctx, groupId: group.id });
  const sent = await SEND_GROUP_MESSAGE_ROUTE.handler({
    ...ctx,
    groupId: group.id,
    conversationId: room.id,
    content: 'go',
  });
  expect(sent.messages.map(m => m.sender)).toEqual(['You', 'a', 'b']);
});

it('resumes an exchange after the server restarts', async () => {
  const storage = new InMemoryStore();
  const writer = (mockText: string, fail = false) =>
    new Agent({
      id: 'writer',
      name: 'Writer',
      instructions: 'Write',
      model: createMockModel({
        mockText,
        spyStream: () => {
          if (fail) throw new Error('process died');
        },
      }),
    });
  const before = createTestServerContext({ mastra: new Mastra({ storage, agents: { writer: writer('', true) } }) });
  const group = await CREATE_GROUP_ROUTE.handler({
    ...before,
    name: 'Team',
    participants: { writer: { id: 'writer' } },
  });
  const room = await CREATE_GROUP_CONVERSATION_ROUTE.handler({ ...before, groupId: group.id, title: 'Relay' });
  await expect(
    SEND_GROUP_MESSAGE_ROUTE.handler({ ...before, groupId: group.id, conversationId: room.id, content: '@writer go' }),
  ).rejects.toThrow();

  const after = createTestServerContext({
    mastra: new Mastra({ storage, agents: { writer: writer('Relay ships.') } }),
  });
  const params = { ...after, groupId: group.id, conversationId: room.id };
  const reader = ((await GROUP_EVENTS_ROUTE.handler(params)) as ReadableStream<any>).getReader();
  expect(await RESUME_GROUP_CONVERSATION_ROUTE.handler(params)).toEqual({ resumed: true });
  const seen: string[] = [];
  while (!seen.includes('turn.completed')) {
    const { value } = await reader.read();
    seen.push(value.type);
  }
  await reader.cancel();
  expect((await GET_GROUP_CONVERSATION_ROUTE.handler(params)).messages).toMatchObject([
    { role: 'human', content: '@writer go' },
    { role: 'agent', sender: 'writer', content: 'Relay ships.' },
  ]);
  expect(await RESUME_GROUP_CONVERSATION_ROUTE.handler(params)).toEqual({ resumed: false });
});
