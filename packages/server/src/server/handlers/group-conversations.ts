import type { Conversation, ConversationEvent, Group } from '@mastra/core/group';
import { GroupManager, routerSpecSchema, storedReplyCheckSchema } from '@mastra/core/group';
import { z } from 'zod/v4';
import { HTTPException } from '../http-exception';
import type { ServerContext } from '../server-adapter/routes';
import { createRoute } from '../server-adapter/routes/route-builder';
import { getAgentFromSystem } from './agents';
import { getEffectiveResourceId } from './utils';

const id = z.string().min(1);
const groupParams = z.object({ groupId: id });
const pathParamSchema = z.object({ groupId: id, conversationId: id });
const link = z.object({ threadId: id, messageId: id });
const roomSchema = z.object({
  id,
  handles: z.array(id),
  resolved: z.boolean(),
  waiting: z.object({ handle: id, messageId: id }).optional(),
  parent: link.optional(),
  messages: z.array(
    z.object({
      id,
      sender: id,
      role: z.enum(['human', 'agent']),
      content: z.string(),
      source: link.optional(),
      taskId: z.string().optional(),
    }),
  ),
});
const base = { requiresAuth: true, responseType: 'json' as const, tags: ['Group conversations'] };
function scope({ mastra, requestContext }: ServerContext) {
  const resourceId =
    getEffectiveResourceId(requestContext, undefined) ?? (mastra.getServer()?.auth ? undefined : 'studio');
  if (!resourceId) throw new HTTPException(403, { message: 'A resource identity is required' });
  const groups = new GroupManager(
    () => mastra.getStorage(),
    agentId => getAgentFromSystem({ mastra, requestContext, agentId }),
    classifierId => mastra.getClassifierById(classifierId),
  );
  return { groups, resourceId };
}
function registered(ctx: ServerContext, groupId: string) {
  return ctx.mastra.listGroups().find(g => g.id === groupId);
}
function describeRegistered(group: Group) {
  const at = new Date(0);
  return {
    id: group.id,
    name: group.name,
    participants: group.participants,
    router: group.routerSpec,
    createdAt: at,
    updatedAt: at,
  };
}
async function group(ctx: ServerContext & { groupId: string }) {
  const { groups, resourceId } = scope(ctx);
  const code = registered(ctx, ctx.groupId);
  if (code) {
    const storage = ctx.mastra.getStorage();
    if (!storage) throw new HTTPException(500, { message: 'Groups require storage' });
    return code.scoped({ storage, resourceId });
  }
  try {
    return await groups.get(ctx.groupId, { resourceId });
  } catch (error) {
    if (error instanceof Error && error.message === 'Group not found')
      throw new HTTPException(404, { message: error.message });
    throw error;
  }
}
async function load(ctx: ServerContext & { groupId: string; conversationId: string }) {
  const owner = await group(ctx);
  try {
    return await owner.getConversation(ctx.conversationId);
  } catch (error) {
    if (error instanceof Error && error.message === 'Conversation not found')
      throw new HTTPException(404, { message: error.message });
    throw error;
  }
}
function snapshot({ id, handles, resolved, parent, messages }: Awaited<ReturnType<typeof load>>) {
  return { id, handles, resolved, parent, messages };
}
export const LIST_GROUP_CONVERSATIONS_ROUTE = createRoute({
  ...base,
  method: 'GET',
  path: '/groups/:groupId/conversations',
  summary: 'List conversations in a group',
  pathParamSchema: groupParams,
  responseSchema: z.array(
    z.object({
      id,
      title: z.string().optional(),
      parentThreadId: id.optional(),
      parentMessageId: id.optional(),
      createdAt: z.coerce.date(),
      updatedAt: z.coerce.date(),
    }),
  ),
  handler: async ctx => (await group(ctx)).listConversations(),
});
export const CREATE_GROUP_CONVERSATION_ROUTE = createRoute({
  ...base,
  method: 'POST',
  path: '/groups/:groupId/conversations',
  summary: 'Create a conversation with a group',
  pathParamSchema: groupParams,
  bodySchema: z.object({ title: z.string().trim().min(1) }),
  responseSchema: roomSchema,
  handler: async ctx => snapshot(await (await group(ctx)).createConversation({ title: ctx.title })),
});
export const GET_GROUP_CONVERSATION_ROUTE = createRoute({
  ...base,
  method: 'GET',
  path: '/groups/:groupId/conversations/:conversationId',
  summary: 'Read a group conversation',
  pathParamSchema,
  responseSchema: roomSchema,
  handler: async ctx => {
    const room = await load(ctx);
    const waiting = (await room.interrupted())?.waiting;
    return { ...snapshot(room), ...(waiting && { waiting }) };
  },
});
export const SEND_GROUP_MESSAGE_ROUTE = createRoute({
  ...base,
  method: 'POST',
  path: '/groups/:groupId/conversations/:conversationId/messages',
  summary: 'Send a group message',
  pathParamSchema,
  bodySchema: z.object({ content: z.string().trim().min(1) }),
  responseSchema: roomSchema,
  handler: async ctx => {
    const room = await load(ctx);
    if (room.resolved) throw new HTTPException(409, { message: 'Conversation resolved' });
    await room.post({
      sender: 'You',
      content: ctx.content,
      signal: ctx.abortSignal,
      requestContext: ctx.requestContext,
      wait: true,
    });
    return snapshot(room);
  },
});
// Only in-flight runs share a writer. An idle subscriber must not pin request-scoped agents.
type Channel = {
  listeners: Set<(event: ConversationEvent | { type: 'turn.completed'; messageId: string }) => void>;
  active?: { room: Conversation; pending: number; unsubscribe: () => void };
};
const channels = new WeakMap<ServerContext['mastra'], Map<string, Channel>>();
function channelFor(ctx: ServerContext & { groupId: string; conversationId: string }) {
  let rooms = channels.get(ctx.mastra);
  if (!rooms) channels.set(ctx.mastra, (rooms = new Map()));
  const key = JSON.stringify([scope(ctx).resourceId, ctx.groupId, ctx.conversationId]);
  const channel: Channel = rooms.get(key) ?? { listeners: new Set() };
  rooms.set(key, channel);
  return {
    channel,
    cleanup() {
      if (!channel.active && !channel.listeners.size && rooms.get(key) === channel) rooms.delete(key);
    },
  };
}
export const POST_GROUP_MESSAGE_ROUTE = createRoute({
  ...base,
  method: 'POST',
  path: '/groups/:groupId/conversations/:conversationId/posts',
  summary: 'Post a message without waiting for participant replies',
  pathParamSchema,
  bodySchema: z.object({ content: z.string().trim().min(1) }),
  responseSchema: roomSchema.shape.messages.element,
  handler: async ctx => {
    const room = await load(ctx);
    if (room.resolved) throw new HTTPException(409, { message: 'Conversation resolved' });
    const { channel, cleanup } = channelFor(ctx);
    const active = (channel.active ??= {
      room,
      pending: 0,
      unsubscribe: room.subscribe(event => {
        for (const listener of channel.listeners) listener(event);
        if (event.type !== 'message.created' || !room.parent) return;
        const parent = channelFor({ ...ctx, conversationId: room.parent.threadId });
        for (const listener of parent.channel.listeners)
          listener({ type: 'thread.message.created', threadId: room.id, message: event.message });
        parent.cleanup();
      }),
    });
    active.pending++;
    const release = () => {
      if (!--active.pending) {
        active.unsubscribe();
        channel.active = undefined;
        cleanup();
      }
    };
    try {
      const { message, done } = await active.room.post({
        sender: 'You',
        content: ctx.content,
        requestContext: ctx.requestContext,
      });
      void done.then(() => {
        for (const listener of channel.listeners) listener({ type: 'turn.completed', messageId: message.id });
        // Task work left running in the background still reaches subscribers.
        void active.room.settled().finally(release);
      }, release);
      return message;
    } catch (error) {
      release();
      throw error;
    }
  },
});
export const RESUME_GROUP_CONVERSATION_ROUTE = createRoute({
  ...base,
  method: 'POST',
  path: '/groups/:groupId/conversations/:conversationId/resume',
  summary: 'Continue an run that was interrupted by a crash or failure',
  pathParamSchema,
  responseSchema: z.object({ resumed: z.boolean() }),
  handler: async ctx => {
    const room = await load(ctx);
    const state = await room.interrupted();
    if (!state) return { resumed: false };
    const { channel, cleanup } = channelFor(ctx);
    if (channel.active) throw new HTTPException(409, { message: 'Conversation has an run in progress' });
    const unsubscribe = room.subscribe(event => {
      for (const listener of channel.listeners) listener(event);
    });
    channel.active = { room, pending: 1, unsubscribe };
    const release = () => {
      unsubscribe();
      channel.active = undefined;
      cleanup();
    };
    const resumed = await room.resume({ requestContext: ctx.requestContext }).catch(error => {
      release();
      throw error;
    });
    if (!resumed) {
      release();
      return { resumed: false };
    }
    void resumed.done.then(() => {
      release();
      for (const listener of channel.listeners) listener({ type: 'turn.completed', messageId: state.postId });
    }, release);
    return { resumed: true };
  },
});
export const GROUP_EVENTS_ROUTE = createRoute({
  ...base,
  method: 'GET',
  path: '/groups/:groupId/conversations/:conversationId/events',
  responseType: 'stream',
  summary: 'Subscribe to live group conversation events',
  pathParamSchema,
  responseSchema: z.unknown(),
  handler: async ctx => {
    await load(ctx);
    const { channel, cleanup } = channelFor(ctx);
    let detach: () => void;
    return new ReadableStream(
      {
        start(controller) {
          const abort = () => {
            detach();
            controller.close();
          };
          const listener: Parameters<typeof channel.listeners.add>[0] = event => {
            if ((controller.desiredSize ?? 0) <= 0) {
              abort();
              return;
            }
            controller.enqueue(event.type === 'turn.failed' ? { type: event.type, messageId: event.messageId } : event);
          };
          detach = () => {
            channel.listeners.delete(listener);
            ctx.abortSignal.removeEventListener('abort', abort);
            cleanup();
          };
          channel.listeners.add(listener);
          if (ctx.abortSignal.aborted) return abort();
          ctx.abortSignal.addEventListener('abort', abort, { once: true });
          controller.enqueue({ type: 'ready' });
        },
        cancel() {
          detach();
        },
      },
      { highWaterMark: 512 },
    );
  },
});
export const STREAM_GROUP_MESSAGE_ROUTE = createRoute({
  ...base,
  method: 'POST',
  path: '/groups/:groupId/conversations/:conversationId/messages/stream',
  responseType: 'stream',
  summary: 'Send a group message and stream replies',
  description:
    'Streams `delta` events as participants reply, `thread` events when a side thread opens, then a final `done` or `error` event.',
  pathParamSchema,
  bodySchema: z.object({ content: z.string().trim().min(1) }),
  responseSchema: z.unknown(),
  handler: async ctx => {
    const room = await load(ctx);
    if (room.resolved) throw new HTTPException(409, { message: 'Conversation resolved' });
    // Subscribers follow this run, and the task work it leaves running in the background, until both are done.
    const { channel, cleanup } = channelFor(ctx);
    const unsubscribe = room.subscribe(event => {
      for (const listener of channel.listeners) listener(event);
    });
    return new ReadableStream({
      async start(controller) {
        try {
          await room.post({
            sender: 'You',
            content: ctx.content,
            signal: ctx.abortSignal,
            requestContext: ctx.requestContext,
            onDelta: ({ handle, text, conversation, replace }) =>
              controller.enqueue({ type: 'delta', conversationId: conversation.id, sender: handle, text, replace }),
            onThread: child => controller.enqueue({ type: 'thread', conversation: snapshot(child) }),
            wait: true,
          });
          controller.enqueue({ type: 'done', conversation: snapshot(room) });
        } catch (error) {
          controller.enqueue({ type: 'error', message: error instanceof Error ? error.message : 'Send failed' });
        }
        controller.close();
        void room.settled().finally(() => {
          unsubscribe();
          cleanup();
        });
      },
    });
  },
});
export const THREAD_GROUP_CONVERSATION_ROUTE = createRoute({
  ...base,
  method: 'POST',
  path: '/groups/:groupId/conversations/:conversationId/threads',
  summary: 'Open a thread on a group conversation',
  pathParamSchema,
  bodySchema: z.object({ messageId: id, title: z.string().trim().min(1).optional() }),
  responseSchema: roomSchema,
  handler: async ctx => {
    const room = await load(ctx);
    if (!room.messages.some(m => m.id === ctx.messageId))
      throw new HTTPException(404, { message: 'Parent message not found' });
    return snapshot(await room.thread({ messageId: ctx.messageId, title: ctx.title }));
  },
});

const participantsSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9_-]*$/),
  z
    .object({
      id,
      participation: z.enum(['mention', 'observe', 'always']).optional(),
      shouldReply: storedReplyCheckSchema.optional(),
    })
    .refine(
      p => !p.shouldReply || (p.participation ?? 'observe') === 'observe',
      'shouldReply only applies to observers',
    ),
);
const groupSchema = z.object({
  id,
  name: z.string(),
  participants: participantsSchema,
  router: routerSpecSchema.optional(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});
const taskSchema = z.object({
  id,
  content: z.string(),
  activeForm: z.string(),
  status: z.enum(['pending', 'in_progress', 'completed']),
  createdBy: id,
  assignee: id.optional(),
  result: z.string().optional(),
  brief: z.string().optional(),
  briefing: z.enum(['thread', 'private']).optional(),
  threadId: id.optional(),
});
async function changeTask(
  ctx: ServerContext & { groupId: string; conversationId: string },
  change: (room: Conversation) => ReturnType<Conversation['createTask']>,
) {
  const { channel, cleanup } = channelFor(ctx);
  const room = channel.active?.room ?? (await load(ctx));
  try {
    const task = await change(room);
    if (!channel.active) for (const listener of channel.listeners) listener({ type: 'task.updated', task });
    return task;
  } catch (error) {
    if (error instanceof Error && /^Unknown (task|participant)/.test(error.message))
      throw new HTTPException(error.message.startsWith('Unknown task') ? 404 : 400, { message: error.message });
    throw error;
  } finally {
    cleanup();
  }
}

export const LIST_GROUP_TASKS_ROUTE = createRoute({
  ...base,
  method: 'GET',
  path: '/groups/:groupId/conversations/:conversationId/tasks',
  summary: 'List tasks on the conversation board',
  pathParamSchema,
  responseSchema: z.array(taskSchema),
  handler: async ctx => (await load(ctx)).listTasks(),
});

export const CREATE_GROUP_TASK_ROUTE = createRoute({
  ...base,
  method: 'POST',
  path: '/groups/:groupId/conversations/:conversationId/tasks',
  summary: 'Add a task to the conversation board',
  pathParamSchema,
  bodySchema: z.object({
    content: z.string().trim().min(1),
    brief: z.string().trim().min(1).optional(),
    briefing: z.enum(['thread', 'private']).optional(),
    activeForm: z.string().trim().min(1).optional(),
    assignee: id.optional(),
  }),
  responseSchema: taskSchema,
  handler: async ({ content, brief, briefing, activeForm, assignee, ...ctx }) =>
    changeTask(ctx, room => room.createTask({ actor: 'You', content, brief, briefing, activeForm, assignee })),
});

export const UPDATE_GROUP_TASK_ROUTE = createRoute({
  ...base,
  method: 'PATCH',
  path: '/groups/:groupId/conversations/:conversationId/tasks/:taskId',
  summary: 'Update a task on the conversation board',
  pathParamSchema: pathParamSchema.extend({ taskId: id }),
  bodySchema: z.object({ status: taskSchema.shape.status, result: z.string().trim().min(1).optional() }),
  responseSchema: taskSchema,
  handler: async ({ taskId, status, result, ...ctx }) =>
    changeTask(ctx, room => room.updateTask({ actor: 'You', taskId, status, result })),
});

export const LIST_GROUPS_ROUTE = createRoute({
  ...base,
  method: 'GET',
  path: '/groups',
  summary: 'List groups',
  responseSchema: z.array(groupSchema),
  handler: async ctx => {
    const { groups, resourceId } = scope(ctx);
    return [...ctx.mastra.listGroups().map(describeRegistered), ...(await groups.list({ resourceId }))];
  },
});
export const CREATE_GROUP_ROUTE = createRoute({
  ...base,
  method: 'POST',
  path: '/groups',
  summary: 'Create a group',
  bodySchema: z
    .object({
      name: z.string().trim().min(1),
      participants: participantsSchema,
      router: routerSpecSchema.optional(),
    })
    .refine(
      ({ participants, router }) =>
        !router || !('order' in router) || !router.order || router.order.every(h => h in participants),
      { message: 'Router order must list group handles', path: ['router'] },
    ),
  responseSchema: groupSchema,
  handler: async ctx => {
    const { groups, resourceId } = scope(ctx);
    const group = await groups.create({
      resourceId,
      name: ctx.name,
      participants: ctx.participants,
      router: ctx.router,
    });
    return groups.describe(group.id, { resourceId });
  },
});
export const GET_GROUP_ROUTE = createRoute({
  ...base,
  method: 'GET',
  path: '/groups/:groupId',
  summary: 'Get a group',
  pathParamSchema: groupParams,
  responseSchema: groupSchema,
  handler: async ctx => {
    const { groups, resourceId } = scope(ctx);
    const code = registered(ctx, ctx.groupId);
    if (code) return describeRegistered(code);
    try {
      return await groups.describe(ctx.groupId, { resourceId });
    } catch (error) {
      if (error instanceof Error && error.message === 'Group not found')
        throw new HTTPException(404, { message: error.message });
      throw error;
    }
  },
});
