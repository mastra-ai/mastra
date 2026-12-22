import { TransformStream } from 'node:stream/web';
import type { ReadableStream } from 'node:stream/web';
import type { MessageList } from '../../agent/message-list';
import { isTerminalToolInvocationState } from '../../agent/message-list/utils/tool-invocation-state';
import type { ChunkType } from '../../stream/types';
import { inferProviderExecuted } from '../../tools/provider-tool-utils';

const MAX_TOOL_CALL_ID_LENGTH = 40;

/**
 * Give a client-executed tool call a fresh `toolCallId` when the model reuses one that the
 * message list already holds. Some OpenAI-compatible gateways restart numbering on every
 * response (`call_0`, `call_0`, ...). Mastra merges every step of a run into one assistant
 * message and correlates calls with results by `toolCallId`, so a reused id would drop the
 * later call and pair its result with the earlier one. The fresh id flows through the stream,
 * the message list, storage and the next prompt.
 *
 * Provider-executed calls keep their id: their results can arrive in a later step under it.
 * A stream can leave the `providerExecuted` flag out, so `resolveTool` lets the tool
 * definition decide, as the rest of the step does.
 *
 * Only finished calls hold their id. A call still without a result is the one a recovered run
 * streams again when it re-runs the interrupted step; renaming it would orphan anything keyed
 * by its id, such as a code-mode checkpoint.
 */
export function remapReusedToolCallIds<OUTPUT = undefined>(
  stream: ReadableStream<ChunkType<OUTPUT>>,
  messageList: MessageList,
  resolveTool: (toolName: string) => unknown,
): ReadableStream<ChunkType<OUTPUT>> {
  type T = ChunkType<OUTPUT>;
  let usedIds: Set<string> | undefined;
  const getUsedIds = () => {
    if (!usedIds) {
      usedIds = new Set();
      for (const message of messageList.get.all.db()) {
        if (message.role !== 'assistant') continue;
        for (const part of message.content?.parts ?? []) {
          if (
            part?.type === 'tool-invocation' &&
            part.toolInvocation?.toolCallId &&
            isTerminalToolInvocationState(part.toolInvocation.state)
          ) {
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

  const isProviderExecuted = (payload: { toolName: string; providerExecuted?: boolean }) =>
    inferProviderExecuted(payload.providerExecuted, resolveTool(payload.toolName)) === true;

  const withId = <C extends T & { payload: { toolCallId: string } }>(chunk: C, toolCallId: string): C =>
    toolCallId === chunk.payload.toolCallId ? chunk : { ...chunk, payload: { ...chunk.payload, toolCallId } };

  const assignId = (providerId: string) => {
    const used = getUsedIds();
    let id = providerId;
    // OpenAI Chat Completions rejects replayed tool-call ids over 40 characters, so the provider id
    // is shortened to make room for the suffix. The counter guarantees progress when the random
    // part repeats (tests stub randomUUID).
    for (let n = 0; used.has(id); n++) {
      const suffix = `_${globalThis.crypto.randomUUID().slice(0, 8)}${n ? `_${n}` : ''}`;
      id = providerId.slice(0, MAX_TOOL_CALL_ID_LENGTH - suffix.length) + suffix;
    }
    used.add(id);
    lastIds.set(providerId, id);
    return id;
  };

  return stream.pipeThrough(
    new TransformStream<T, T>({
      transform(chunk, controller) {
        switch (chunk.type) {
          case 'tool-call-input-streaming-start': {
            if (isProviderExecuted(chunk.payload)) break;
            const { toolCallId } = chunk.payload;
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
            if (isProviderExecuted(chunk.payload)) break;
            const { toolCallId } = chunk.payload;
            const id = openCalls.get(toolCallId) ?? assignId(toolCallId);
            openCalls.delete(toolCallId);
            getUsedIds().add(toolCallId);
            controller.enqueue(withId(chunk, id));
            return;
          }
          case 'tool-result':
          case 'tool-error': {
            if (chunk.type === 'tool-result' && isProviderExecuted(chunk.payload)) break;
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
