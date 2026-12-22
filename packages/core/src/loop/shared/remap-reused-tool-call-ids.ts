import { TransformStream } from 'node:stream/web';
import type { ReadableStream } from 'node:stream/web';
import type { MessageList } from '../../agent/message-list';
import type { ChunkType } from '../../stream/types';

/**
 * Give a client-executed tool call a fresh `toolCallId` when the model reuses one that the
 * message list already holds. Some OpenAI-compatible gateways restart numbering on every
 * response (`call_0`, `call_0`, ...). Mastra merges every step of a run into one assistant
 * message and correlates calls with results by `toolCallId`, so a reused id would drop the
 * later call and pair its result with the earlier one. The fresh id flows through the stream,
 * the message list, storage and the next prompt.
 *
 * Provider-executed calls keep their id: their results can arrive in a later step under it.
 */
export function remapReusedToolCallIds<OUTPUT = undefined>(
  stream: ReadableStream<ChunkType<OUTPUT>>,
  messageList: MessageList,
): ReadableStream<ChunkType<OUTPUT>> {
  type T = ChunkType<OUTPUT>;
  let usedIds: Set<string> | undefined;
  const getUsedIds = () => {
    if (!usedIds) {
      usedIds = new Set();
      for (const message of messageList.get.all.db()) {
        if (message.role !== 'assistant') continue;
        for (const part of message.content?.parts ?? []) {
          if (part?.type === 'tool-invocation' && part.toolInvocation?.toolCallId) {
            usedIds.add(part.toolInvocation.toolCallId);
          }
        }
      }
    }
    return usedIds;
  };
  // Provider id -> id used for the call currently streaming its input.
  const openCalls = new Map<string, string>();
  // Provider id -> id given to the latest call in this step, for any result that follows it.
  const lastIds = new Map<string, string>();

  const withId = <C extends T & { payload: { toolCallId: string } }>(chunk: C, toolCallId: string): C =>
    toolCallId === chunk.payload.toolCallId ? chunk : { ...chunk, payload: { ...chunk.payload, toolCallId } };

  const assignId = (providerId: string) => {
    const id = getUsedIds().has(providerId) ? `${providerId}_${globalThis.crypto.randomUUID()}` : providerId;
    lastIds.set(providerId, id);
    return id;
  };

  return stream.pipeThrough(
    new TransformStream<T, T>({
      transform(chunk, controller) {
        switch (chunk.type) {
          case 'tool-call-input-streaming-start': {
            const { toolCallId, providerExecuted } = chunk.payload;
            if (providerExecuted) break;
            const id = openCalls.get(toolCallId) ?? assignId(toolCallId);
            openCalls.set(toolCallId, id);
            controller.enqueue(withId(chunk, id));
            return;
          }
          case 'tool-call-delta':
          case 'tool-call-input-streaming-end': {
            const id = openCalls.get(chunk.payload.toolCallId);
            if (id) {
              controller.enqueue(withId(chunk, id));
              return;
            }
            break;
          }
          case 'tool-call': {
            const { toolCallId, providerExecuted } = chunk.payload;
            if (providerExecuted) break;
            const id = openCalls.get(toolCallId) ?? assignId(toolCallId);
            openCalls.delete(toolCallId);
            getUsedIds().add(toolCallId);
            controller.enqueue(withId(chunk, id));
            return;
          }
          case 'tool-result':
          case 'tool-error': {
            const id = lastIds.get(chunk.payload.toolCallId);
            if (id) {
              controller.enqueue(withId(chunk, id));
              return;
            }
            break;
          }
        }
        controller.enqueue(chunk);
      },
    }),
  );
}
