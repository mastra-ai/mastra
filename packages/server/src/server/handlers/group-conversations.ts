import { ConversationManager, GroupManager } from '@mastra/core/conversation';
import { z } from 'zod/v4';
import { HTTPException } from '../http-exception';
import type { ServerContext } from '../server-adapter/routes';
import { createRoute } from '../server-adapter/routes/route-builder';
import { getAgentFromSystem } from './agents';
import { getEffectiveResourceId } from './utils';

const id = z.string().min(1);
const pathParamSchema = z.object({ conversationId: id });
const link = z.object({ threadId: id, messageId: id });
const roomSchema = z.object({
  id,
  members: z.array(id),
  resolved: z.boolean(),
  parent: link.optional(),
  messages: z.array(
    z.object({ id, sender: id, role: z.enum(['human', 'agent']), content: z.string(), source: link.optional() }),
  ),
});
const base = { requiresAuth: true, responseType: 'json' as const, tags: ['Group conversations'] };
function scope({ mastra, requestContext }: ServerContext) {
  const resourceId =
    getEffectiveResourceId(requestContext, undefined) ?? (mastra.getServer()?.auth ? undefined : 'studio');
  if (!resourceId) throw new HTTPException(403, { message: 'A resource identity is required' });
  const manager = new ConversationManager(
    () => mastra.getStorage(),
    agentId => getAgentFromSystem({ mastra, requestContext, agentId }),
  );
  const groups = new GroupManager(
    () => mastra.getStorage(),
    agentId => getAgentFromSystem({ mastra, requestContext, agentId }),
  );
  return { manager, groups, resourceId };
}
async function load(ctx: ServerContext & { conversationId: string }) {
  const { manager, resourceId } = scope(ctx);
  try {
    return await manager.get(ctx.conversationId, { resourceId });
  } catch (error) {
    if (error instanceof Error && error.message === 'Conversation not found')
      throw new HTTPException(404, { message: 'Conversation not found' });
    throw error;
  }
}
function snapshot({ id, members, resolved, parent, messages }: Awaited<ReturnType<typeof load>>) {
  return { id, members, resolved, parent, messages };
}
export const LIST_GROUP_CONVERSATIONS_ROUTE = createRoute({
  ...base,
  method: 'GET',
  path: '/conversations',
  summary: 'List group conversations',
  responseSchema: z.array(
    z.object({
      id,
      groupId: id.optional(),
      title: z.string().optional(),
      parentThreadId: id.optional(),
      parentMessageId: id.optional(),
    }),
  ),
  handler: async ctx => {
    const { manager, resourceId } = scope(ctx);
    return (await manager.list({ resourceId })).map(({ id, groupId, title, parentThreadId, parentMessageId }) => ({
      id,
      groupId,
      title,
      parentThreadId: typeof parentThreadId === 'string' ? parentThreadId : undefined,
      parentMessageId: typeof parentMessageId === 'string' ? parentMessageId : undefined,
    }));
  },
});
export const CREATE_GROUP_CONVERSATION_ROUTE = createRoute({
  ...base,
  method: 'POST',
  path: '/conversations',
  summary: 'Create a group conversation',
  bodySchema: z.object({
    title: z.string().trim().min(1),
    participants: z.record(
      z.string().regex(/^[a-z][a-z0-9_-]*$/),
      z.object({ id, participation: z.enum(['mention', 'observe']).optional() }),
    ),
  }),
  responseSchema: roomSchema,
  handler: async ctx => {
    const { manager, resourceId } = scope(ctx);
    return snapshot(await manager.create({ resourceId, title: ctx.title, participants: ctx.participants }));
  },
});
export const GET_GROUP_CONVERSATION_ROUTE = createRoute({
  ...base,
  method: 'GET',
  path: '/conversations/:conversationId',
  summary: 'Read a group conversation',
  pathParamSchema,
  responseSchema: roomSchema,
  handler: async ctx => snapshot(await load(ctx)),
});
export const SEND_GROUP_MESSAGE_ROUTE = createRoute({
  ...base,
  method: 'POST',
  path: '/conversations/:conversationId/messages',
  summary: 'Send a group message',
  pathParamSchema,
  bodySchema: z.object({ content: z.string().trim().min(1) }),
  responseSchema: roomSchema,
  handler: async ctx => {
    const room = await load(ctx);
    if (room.resolved) throw new HTTPException(409, { message: 'Conversation resolved' });
    await room.send({
      sender: 'You',
      content: ctx.content,
      signal: ctx.abortSignal,
      requestContext: ctx.requestContext,
    });
    return snapshot(room);
  },
});
export const STREAM_GROUP_MESSAGE_ROUTE = createRoute({
  ...base,
  method: 'POST',
  path: '/conversations/:conversationId/messages/stream',
  responseType: 'stream',
  summary: 'Send a group message and stream replies',
  description:
    'Streams `delta` events as participants reply, `branch` events when a side discussion opens, then a final `done` or `error` event.',
  pathParamSchema,
  bodySchema: z.object({ content: z.string().trim().min(1) }),
  responseSchema: z.unknown(),
  handler: async ctx => {
    const room = await load(ctx);
    if (room.resolved) throw new HTTPException(409, { message: 'Conversation resolved' });
    return new ReadableStream({
      async start(controller) {
        try {
          await room.send({
            sender: 'You',
            content: ctx.content,
            signal: ctx.abortSignal,
            requestContext: ctx.requestContext,
            onDelta: (sender, text, target, replace) =>
              controller.enqueue({ type: 'delta', conversationId: target.id, sender, text, replace: !!replace }),
            onBranch: child => controller.enqueue({ type: 'branch', conversation: snapshot(child) }),
          });
          controller.enqueue({ type: 'done', conversation: snapshot(room) });
        } catch (error) {
          controller.enqueue({ type: 'error', message: error instanceof Error ? error.message : 'Send failed' });
        }
        controller.close();
      },
    });
  },
});
export const BRANCH_GROUP_CONVERSATION_ROUTE = createRoute({
  ...base,
  method: 'POST',
  path: '/conversations/:conversationId/branches',
  summary: 'Branch a group conversation',
  pathParamSchema,
  bodySchema: z.object({ messageId: id, title: z.string().trim().min(1).optional() }),
  responseSchema: roomSchema,
  handler: async ctx => {
    const room = await load(ctx);
    if (!room.messages.some(m => m.id === ctx.messageId))
      throw new HTTPException(404, { message: 'Parent message not found' });
    return snapshot(await room.branch({ messageId: ctx.messageId, title: ctx.title }));
  },
});

const groupSchema = z.object({ id, name: z.string() });
export const LIST_GROUPS_ROUTE = createRoute({
  ...base,
  method: 'GET',
  path: '/groups',
  summary: 'List groups',
  responseSchema: z.array(groupSchema),
  handler: async ctx => {
    const { groups, resourceId } = scope(ctx);
    return groups.list({ resourceId });
  },
});
export const CREATE_GROUP_ROUTE = createRoute({
  ...base,
  method: 'POST',
  path: '/groups',
  summary: 'Create a group',
  bodySchema: z.object({
    name: z.string().trim().min(1),
    participants: z.record(
      z.string().regex(/^[a-z][a-z0-9_-]*$/),
      z.object({ id, participation: z.enum(['mention', 'observe']).optional() }),
    ),
  }),
  responseSchema: groupSchema,
  handler: async ctx => {
    const { groups, resourceId } = scope(ctx);
    const group = await groups.create({ resourceId, name: ctx.name, participants: ctx.participants });
    return { id: group.id, name: group.name };
  },
});
export const START_GROUP_CONVERSATION_ROUTE = createRoute({
  ...base,
  method: 'POST',
  path: '/groups/:groupId/conversations',
  summary: 'Start a conversation with a group',
  pathParamSchema: z.object({ groupId: id }),
  bodySchema: z.object({ title: z.string().trim().min(1) }),
  responseSchema: roomSchema,
  handler: async ctx => {
    const { groups, resourceId } = scope(ctx);
    const group = await groups.get(ctx.groupId, { resourceId }).catch(error => {
      if (error instanceof Error && error.message === 'Group not found')
        throw new HTTPException(404, { message: error.message });
      throw error;
    });
    return snapshot(await group.startConversation({ title: ctx.title }));
  },
});
