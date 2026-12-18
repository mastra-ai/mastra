import type { Agent } from '../agent';
import type { actions } from './tools';
import type { ConversationMessage, Turn } from './types';
function target(resourceId: string, roomId: string, handle: string) {
  return { resourceId, threadId: `group:${roomId}:${handle}` };
}
function notification(roomId: string, message: ConversationMessage, contents: string) {
  return {
    type: 'notification' as const,
    contents,
    author: { id: message.sender, name: message.sender },
    attributes: { conversationId: roomId, messageId: message.id },
  };
}
export async function persist(
  agent: Agent,
  resourceId: string | undefined,
  roomId: string,
  handle: string,
  message: ConversationMessage,
  turn: Turn,
) {
  if (!resourceId || !agent.hasOwnMemory()) return;
  await agent.sendSignal(notification(roomId, message, JSON.stringify(message)), {
    ...target(resourceId, roomId, handle),
    ifActive: { behavior: 'persist' },
    ifIdle: { behavior: 'persist', streamOptions: { requestContext: turn.requestContext } },
  }).accepted;
}
export async function deliver({
  agent,
  handle,
  resourceId,
  roomId,
  latest,
  turn,
  tools,
  prompt,
  onText,
}: {
  agent: Agent;
  handle: string;
  resourceId?: string;
  roomId: string;
  latest: ConversationMessage;
  turn: Turn;
  tools?: ReturnType<typeof actions>;
  prompt: string;
  onText: (text: string) => void;
}) {
  const options = {
    toolsets: tools ? { conversation: tools } : undefined,
    abortSignal: turn.signal,
    requestContext: turn.requestContext,
    tracingContext: turn.tracingContext,
  };
  async function start() {
    // Standalone agents without thread memory have no private signal inbox.
    if (!resourceId || !agent.hasOwnMemory()) return agent.stream(prompt, options);
    const accepted = await agent.sendSignal(notification(roomId, latest, prompt), {
      ...target(resourceId, roomId, handle),
      ifActive: { behavior: 'deliver' },
      ifIdle: { behavior: 'wake', streamOptions: options },
    }).accepted;
    if (accepted.action === 'deliver') return;
    if (accepted.action !== 'wake') throw new Error(`Signal to @${handle} was not admitted`);
    return accepted.output;
  }
  const output = await start();
  if (!output) return;
  let reply = '';
  for await (const chunk of output.fullStream) {
    if (chunk.type === 'error') throw chunk.payload.error;
    if (chunk.type === 'abort') throw new Error('Agent aborted');
    if (chunk.type === 'text-start' && reply) {
      reply += '\n\n';
      onText('\n\n');
    }
    if (chunk.type === 'text-delta') {
      reply += chunk.payload.text;
      onText(chunk.payload.text);
    }
  }
  turn.signal?.throwIfAborted();
  return reply;
}
