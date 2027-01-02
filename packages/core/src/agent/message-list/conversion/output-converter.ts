import { convertToCoreMessages as convertToCoreMessagesV4 } from '@internal/ai-sdk-v4';
import type { CoreMessage as CoreMessageV4, UIMessage as UIMessageV4 } from '@internal/ai-sdk-v4';
import * as AIV5 from '@internal/ai-sdk-v5';

import { deepEqual } from '../../../utils/deep-equal';
import { AIV4Adapter, AIV5Adapter, AIV6Adapter } from '../adapters';
import type { AdapterContext } from '../adapters';
import { TypeDetector } from '../detection/TypeDetector';
import { categorizeFileData } from '../prompt/image-utils';
import type { MastraDBMessage, MessageSource } from '../state/types';
import type { AIV5Type, AIV6Type } from '../types';
import {
  ensureAnthropicCompatibleMessages,
  pairOrphanedToolCalls,
  sanitizeOrphanedToolPairs,
} from '../utils/provider-compat';
import { hasReplayableReasoningMetadata } from '../utils/reasoning-metadata';
import {
  getResponseProviderItemId,
  getResponseProviderItemKey,
  getResponseResultItemId,
  RESPONSE_ITEM_ID_PROVIDERS,
  RESPONSE_RESULT_ITEM_ID_KEY,
  splitResultSignature,
} from '../utils/response-item-metadata';
import { normalizeToolOutput } from '../utils/unwrap-legacy-tool-output';

/**
 * Merges text parts that share the same OpenAI-compatible itemId.
 *
 * When OpenAI streams a response with web search, it interleaves `source` chunks
 * with text-deltas. If the streaming pipeline flushes text on these source chunks,
 * it creates multiple text parts all sharing the same `providerMetadata.openai.itemId`.
 *
 * When these parts are later converted to model messages, each part with an itemId
 * becomes an `item_reference` pointing to the same ID, causing OpenAI to reject
 * the request with: "Duplicate item found with id msg_*"
 *
 * This function merges consecutive text parts with the same itemId into a single part,
 * allowing source annotations between those text flushes, concatenating their text
 * content, and keeping the metadata from the first part.
 */
function isTextMergePassThroughPart(part: { type: string }): boolean {
  // Only source annotations are transparent for text-item merging. Tool,
  // reasoning, file, and step parts are merge boundaries.
  return part.type.startsWith('source-');
}

function mergeTextPartsWithDuplicateItemIds<T extends { type: string }>(parts: T[]): T[] {
  const result: T[] = [];

  for (const part of parts) {
    // Only process text parts with OpenAI-compatible itemId
    if (part.type !== 'text') {
      result.push(part);
      continue;
    }

    const textPart = part as T & { text: string; providerMetadata?: Record<string, unknown> };
    const itemId = getResponseProviderItemKey(textPart.providerMetadata);
    if (!itemId) {
      result.push(part);
      continue;
    }

    let merged = false;
    for (let index = result.length - 1; index >= 0; index--) {
      const previous = result[index]!;
      if (previous.type === 'text') {
        const previousTextPart = previous as T & { text: string; providerMetadata?: Record<string, unknown> };
        const previousItemId = getResponseProviderItemKey(previousTextPart.providerMetadata);

        if (previousItemId === itemId) {
          result[index] = {
            ...previousTextPart,
            text: previousTextPart.text + textPart.text,
          };
          merged = true;
        }

        break;
      }

      if (!isTextMergePassThroughPart(previous)) {
        break;
      }
    }

    if (merged) {
      continue;
    }

    result.push(part);
  }

  return result;
}

/**
 * Detects a hosted OpenAI `tool_search` part that can no longer be replayed.
 *
 * A hosted (provider-executed) `tool_search` call only replays as a pair of
 * `item_reference`s built from its Responses item ids. When those ids are
 * gone (e.g. a UI round-trip stripped providerMetadata), the provider instead
 * rebuilds a full `tool_search_call` without its required `arguments` and an
 * orphaned `function_call_output` — both rejected by the API. Such parts are
 * dropped from prompts; the model re-discovers tools on the next turn.
 *
 * A COMPLETED hosted search needs both ids — the call's and the output's. History
 * persisted before the two were kept apart carries only one (whichever half wrote
 * last), which conversion then copies onto both model parts, producing the same
 * `item_reference` twice ("Duplicate item found"). One id is therefore as
 * unreplayable as none. An in-flight call has no output yet, so its call id alone
 * is complete.
 *
 * A part with no provider metadata cannot be attributed, so it is treated as OpenAI's.
 *
 * Client-executed `tool_search` (non-null `call_id` in the input) replays as
 * a plain function call and is never dropped here.
 */
function isUnreplayableHostedToolSearchPart(part: AIV5Type.ToolUIPart): boolean {
  if (AIV5.getToolName(part) !== 'tool_search') return false;

  // Only a provider-executed search replays by item reference. A user-defined tool
  // that happens to be named `tool_search` is an ordinary client function call on
  // every provider, so it must survive even though it carries no item ids.
  if (!part.providerExecuted) return false;

  const callProviderMetadata =
    'callProviderMetadata' in part ? (part.callProviderMetadata as Record<string, unknown> | undefined) : undefined;

  // Other providers (e.g. Gemini) have a hosted tool of the same name that replays by
  // value. Mastra's own namespace does not say which provider ran the search.
  const namespaces = Object.keys(callProviderMetadata ?? {}).filter(key => key !== 'mastra');
  if (namespaces.length > 0 && !RESPONSE_ITEM_ID_PROVIDERS.some(provider => namespaces.includes(provider))) {
    return false;
  }

  const callItem = getResponseProviderItemId(callProviderMetadata);
  if (callItem) {
    // Both completed states emit a tool-call AND a tool-result, each carrying the
    // part's call metadata, so a lone id lands on both. An in-flight call emits no
    // result part, so its call id alone is complete.
    const isCompleted = part.state === 'output-available' || part.state === 'output-error';
    // Read the result id from the same namespace the call id came from -
    // getResponseProviderItemId picks one namespace, and a pair stored under a
    // DIFFERENT namespace does not make this id replayable.
    if (!isCompleted || getResponseResultItemId(callProviderMetadata, callItem.provider)) return false;
  }

  const input = part.input;
  if (input && typeof input === 'object' && typeof (input as Record<string, unknown>).call_id === 'string') {
    return false;
  }

  return true;
}

/**
 * Splits merged Responses item ids and signatures back onto
 * their own tool parts.
 *
 * A stored tool part holds the result's item id under `resultItemId` when it
 * differs from the call's (see {@link RESPONSE_RESULT_ITEM_ID_KEY}), and UI →
 * model conversion copies the same metadata onto both the tool-call and the
 * tool-result part. Rewrite each side to carry only its own id — call keeps
 * `itemId`, result gets `resultItemId` as its `itemId` — so the provider emits
 * two distinct `item_reference`s instead of the same one twice ("Duplicate
 * item found").
 */
function splitResponsesToolItemReferences(modelMessages: AIV5Type.ModelMessage[]): AIV5Type.ModelMessage[] {
  return modelMessages.map(msg => {
    if (typeof msg.content === 'string') return msg;

    let modified = false;
    const content = msg.content.map(part => {
      if (part.type !== 'tool-call' && part.type !== 'tool-result') return part;
      const original = (part as { providerOptions?: Record<string, Record<string, unknown>> }).providerOptions;
      if (!original) return part;

      const providerOptions = splitResultSignature(original, part.type);
      let rewritten = providerOptions === original ? undefined : providerOptions;
      const split = new Set<string>();
      for (const provider of RESPONSE_ITEM_ID_PROVIDERS) {
        const namespace = providerOptions[provider];
        if (!namespace) continue;
        const resultItemId = namespace[RESPONSE_RESULT_ITEM_ID_KEY];
        if (typeof resultItemId !== 'string') continue;

        const { [RESPONSE_RESULT_ITEM_ID_KEY]: _removed, ...rest } = namespace;
        split.add(provider);
        rewritten = {
          ...(rewritten ?? providerOptions),
          [provider]: part.type === 'tool-result' ? { ...rest, itemId: resultItemId } : rest,
        };
      }
      if (!rewritten) return part;

      // A namespace with no `resultItemId` has one id for both halves of the
      // pair. On the call part that is correct; on the result part it is the
      // call's id a second time ("Duplicate item found"), so drop it and let
      // the split namespace carry the reference.
      if (part.type === 'tool-result' && split.size > 0) {
        for (const provider of RESPONSE_ITEM_ID_PROVIDERS) {
          if (split.has(provider)) continue;
          const leftover: Record<string, unknown> | undefined = rewritten[provider];
          if (typeof leftover?.itemId !== 'string') continue;
          const { itemId: _duplicate, ...withoutItemId } = leftover;
          rewritten = { ...rewritten, [provider]: withoutItemId };
        }
      }

      modified = true;
      return { ...part, providerOptions: rewritten } as typeof part;
    });

    return modified ? ({ ...msg, content } as AIV5Type.ModelMessage) : msg;
  });
}

/**
 * Sanitizes AIV4 UI messages by filtering out incomplete tool calls.
 * Removes messages with empty parts arrays after sanitization.
 */
export function sanitizeAIV4UIMessages(messages: UIMessageV4[]): UIMessageV4[] {
  const msgs = messages
    .map(m => {
      if (m.parts.length === 0) return false;
      const safeParts = m.parts.filter(p => {
        // Mastra-only record of a terminal failure. It exists for DB/UI history
        // and must never reach a provider. Cast because the v4 UI part union has
        // no `error` member even though the adapter passes the part through.
        if ((p as { type: string }).type === 'error') return false;

        return (
          p.type !== `tool-invocation` ||
          // calls and partial-calls should be updated to be results at this point
          // if they haven't we can't send them back to the llm and need to remove them.
          (p.toolInvocation.state !== `call` && p.toolInvocation.state !== `partial-call`)
        );
      });

      // fully remove this message if it has an empty parts array after stripping out incomplete tool calls.
      if (!safeParts.length) return false;

      const sanitized = {
        ...m,
        parts: safeParts,
      };

      // ensure toolInvocations are also updated to only show results
      if (`toolInvocations` in m && m.toolInvocations) {
        sanitized.toolInvocations = m.toolInvocations.filter(t => t.state === `result`);
      }

      return sanitized;
    })
    .filter((m): m is UIMessageV4 => Boolean(m));
  return msgs;
}

/**
 * Sanitizes AIV5 UI messages by filtering out streaming states, data-* parts, empty text parts, and optionally incomplete tool calls.
 * Handles legacy data by filtering empty text parts that may exist in pre-existing DB records.
 */
export function sanitizeV5UIMessages(
  messages: AIV5Type.UIMessage[],
  mode: ToolCallConversionMode = 'response',
): AIV5Type.UIMessage[] {
  // Precompute the index of the last user message. A deferred provider-executed
  // tool call (e.g. Anthropic non-deterministically defers web_search across
  // steps N→N+1 within the same run) may legitimately carry `input-available`
  // state ONLY on the most recent surviving assistant message, AND only if no
  // user turn has followed it. On any earlier assistant turn (or after a later
  // user message) an unresolved provider-executed call is an orphan — provider
  // dropped the result chunk (#15668), run aborted mid-stream (#14148), or a
  // stale call from an earlier step (#14192) — and must be dropped to keep the
  // tool-call/tool-result invariant.
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }

  const getSafeParts = (m: AIV5Type.UIMessage, assistantTurnStillOpen: boolean) =>
    m.parts.filter(p => {
      // Filter out data-* parts (custom streaming data from writer.custom()).
      if (typeof p.type === 'string' && p.type.startsWith('data-')) {
        return false;
      }

      // Filter out Mastra-only `error` parts (persisted terminal-failure records).
      // Like data-* parts they are not provider content: an error-only assistant
      // message therefore drops out below instead of reaching the model as an
      // empty turn. Cast because the v5 UI part union has no `error` member even
      // though the adapter passes the part through.
      if ((p as { type: string }).type === 'error') {
        return false;
      }

      // Filter out empty text parts to handle legacy data from before this filtering was implemented.
      // For assistant messages, preserve empty text parts if they are the only parts (placeholder messages).
      // For user messages, always filter them out — Anthropic rejects empty user text content blocks.
      if (p.type === 'text' && (!('text' in p) || p.text === '' || p.text?.trim() === '')) {
        // Always filter empty text parts from user messages
        if (m.role === 'user') return false;

        // For non-user messages, only filter if there are other non-empty parts
        const hasNonEmptyParts = m.parts.some(
          part => !(part.type === 'text' && (!('text' in part) || part.text === '' || part.text?.trim() === '')),
        );
        if (hasNonEmptyParts) return false;
      }

      if (!AIV5.isToolUIPart(p)) return true;

      // When sending messages TO the LLM: keep completed tool calls and provider-executed tools.
      // Filter out incomplete client-side tool calls (input-available without providerExecuted)
      // and input-streaming states.
      if (mode !== 'response') {
        // Hosted tool_search parts whose Responses item ids were lost cannot be
        // replayed in any state — drop them before the state-based checks below.
        if (isUnreplayableHostedToolSearchPart(p)) return false;

        // Completed tools (client or provider) — keep them
        if (p.state === 'output-available' || p.state === 'output-error') return true;
        if (p.state === 'input-available') {
          // Provider-executed tools may be deferred by the provider (e.g. Anthropic non-deterministically
          // defers web_search when mixed with client tool calls). Keep these so the provider API sees
          // the server_tool_use block on the next request — but ONLY on the most recent surviving
          // assistant message. On any earlier assistant turn an unresolved provider-executed call is
          // an orphan (provider dropped the result chunk, or the run aborted mid-stream) and must be
          // dropped to keep the tool-call/tool-result invariant required by provider APIs. See #15668, #14148.
          // This holds whichever way the caller configured suspended tool calls — the provider decides
          // when it resumes its own call, not the caller.
          if (p.providerExecuted) return assistantTurnStillOpen;
          // Client-side suspended calls are kept only when the caller asked to see them. They are
          // paired with a pending result downstream so the prompt stays valid.
          return mode === 'prompt-with-suspended';
        }
        return false;
      }

      // When processing response messages FROM the LLM: keep input-available states
      // (tool calls waiting for client-side execution) but filter out input-streaming
      return p.state !== 'input-streaming';
    });

  let lastSurvivingAssistantIdx = -1;
  if (lastUserIdx !== messages.length - 1) {
    for (let i = messages.length - 1; i > lastUserIdx; i--) {
      const message = messages[i]!;
      if (message.role !== 'assistant' || message.parts.length === 0) continue;
      if (getSafeParts(message, true).length > 0) {
        lastSurvivingAssistantIdx = i;
        break;
      }
    }
  }

  const msgs = messages
    .map((m, idx) => {
      if (m.parts.length === 0) return false;

      // Deferred-provider-tool behavior is ONLY valid on the most recent surviving
      // assistant message AND only when no user turn has followed it.
      const assistantTurnStillOpen = m.role === 'assistant' && idx === lastSurvivingAssistantIdx;

      // Filter out streaming states and optionally input-available (which aren't supported by convertToModelMessages)
      const safeParts = getSafeParts(m, assistantTurnStillOpen);

      if (!safeParts.length) return false;

      // Merge text parts with duplicate OpenAI-compatible itemIds to prevent "Duplicate item found" errors.
      // This can happen when streaming flushes text multiple times for the same response
      // (e.g., when source citations are interleaved with text-deltas).
      const mergedParts = mergeTextPartsWithDuplicateItemIds(safeParts);

      const sanitized = {
        ...m,
        parts: mergedParts.map(part => {
          if (AIV5.isToolUIPart(part) && part.state === 'output-available') {
            return {
              ...part,
              // Preserve the AI SDK's native multimodal content wrapper here.
              // convertToModelMessages stringifies the raw array if it is unwrapped.
              // See: https://github.com/mastra-ai/mastra/issues/17876
              output: normalizeToolOutput(part.output, { unwrapContent: false }).output,
            };
          }
          return part;
        }),
      };

      return sanitized;
    })
    .filter((m): m is AIV5Type.UIMessage => Boolean(m));
  return msgs;
}

/**
 * Adds step-start parts between tool parts and non-tool parts for proper AIV5 message conversion.
 * This ensures AIV5.convertToModelMessages produces the correct message order.
 */
export function addStartStepPartsForAIV5(
  messages: AIV5Type.UIMessage[],
  deferredProviderResultIds: ReadonlySet<string> = new Set(),
): AIV5Type.UIMessage[] {
  for (const message of messages) {
    if (message.role !== `assistant`) continue;
    for (const [index, part] of message.parts.entries()) {
      if (!AIV5.isToolUIPart(part)) continue;
      const nextPart = message.parts.at(index + 1);
      // If we don't insert step-start between tools and other parts, AIV5.convertToModelMessages will incorrectly add extra tool parts in the wrong order
      // ex: ui message with parts: [tool-result, text] becomes [assistant-message-with-both-parts, tool-result-message], when it should become [tool-call-message, tool-result-message, text-message]
      // However, we should NOT add step-start between consecutive tool parts (parallel tool calls)
      if (nextPart && nextPart.type !== `step-start` && !AIV5.isToolUIPart(nextPart)) {
        message.parts.splice(index + 1, 0, { type: 'step-start' });
      }

      // Split client tools from completed provider-executed tools.
      // Anthropic requires tool_result to immediately follow tool_use. When a client tool_use and
      // a server_tool_use (with inline result) are in the same block, convertToModelMessages produces:
      //   assistant: [tool_use(client), server_tool_use(provider), tool_result(provider)]
      //   user:      [tool_result(client)]
      // Anthropic rejects this because tool_result(client) doesn't immediately follow tool_use(client).
      // Splitting them into separate blocks fixes the ordering.
      if (
        nextPart &&
        AIV5.isToolUIPart(nextPart) &&
        !part.providerExecuted &&
        nextPart.providerExecuted &&
        (nextPart.state === 'output-available' || nextPart.state === 'output-error') &&
        // A deferred result is moved into the next response (see moveDeferredProviderResults),
        // so the call stays an unresolved server_tool_use here, as it was originally sent.
        !deferredProviderResultIds.has(nextPart.toolCallId)
      ) {
        message.parts.splice(index + 1, 0, { type: 'step-start' });
      }
    }
  }
  return messages;
}

type AttachmentV4 = NonNullable<UIMessageV4['experimental_attachments']>[number];

/**
 * AI SDK v4's internal `attachmentsToParts` only accepts `http:`, `https:` and `data:`
 * URLs. Anything else (provider file IDs like OpenAI "file-...", `gs:`, `s3:`, or an
 * app-defined scheme) makes it throw, so those attachments are converted by Mastra instead.
 */
function isAttachmentSupportedByAIV4(attachment: AttachmentV4): boolean {
  if (categorizeFileData(attachment.url, attachment.contentType).type === 'providerFileId') return false;
  try {
    return ['http:', 'https:', 'data:'].includes(new URL(attachment.url).protocol);
  } catch {
    // Let AI SDK v4 report malformed URLs as before.
    return true;
  }
}

function attachmentToCorePart(attachment: AttachmentV4) {
  const mimeType = attachment.contentType || 'application/octet-stream';
  if (categorizeFileData(attachment.url, attachment.contentType).type === 'providerFileId') {
    return { type: 'file' as const, data: attachment.url, mimeType };
  }
  // Preserve the absolute URL unchanged, like AI SDK v4 does for http(s) attachments.
  // Whether the scheme is usable is up to the model provider.
  const url = new URL(attachment.url);
  if (mimeType.startsWith('image/')) return { type: 'image' as const, image: url, mimeType };
  return { type: 'file' as const, data: url, mimeType };
}

/**
 * Converts AIV4 UI messages to AIV4 Core messages.
 *
 * Attachments AI SDK v4's `convertToCoreMessages` cannot handle (see
 * `isAttachmentSupportedByAIV4`) are stripped before conversion and re-appended
 * as parts on the resulting user core message so they survive untouched.
 */
export function aiV4UIMessagesToAIV4CoreMessages(messages: UIMessageV4[]): CoreMessageV4[] {
  const sanitized = sanitizeAIV4UIMessages(messages);

  // Keyed by the user message's position among user messages: each user UI message
  // converts to exactly one user core message, in order.
  const strippedAttachmentsByUserIndex = new Map<number, AttachmentV4[]>();
  let userIndex = 0;

  const prepared = sanitized.map(m => {
    if (m.role !== 'user') return m;
    const currentUserIndex = userIndex++;

    if (!m.experimental_attachments?.length) return m;

    const strippedAttachments = m.experimental_attachments.filter(a => !isAttachmentSupportedByAIV4(a));
    if (!strippedAttachments.length) return m;

    strippedAttachmentsByUserIndex.set(currentUserIndex, strippedAttachments);
    const remaining = m.experimental_attachments.filter(a => !strippedAttachments.includes(a));
    return {
      ...m,
      experimental_attachments: remaining.length ? remaining : undefined,
    };
  });

  const coreMessages = convertToCoreMessagesV4(prepared);
  if (!strippedAttachmentsByUserIndex.size) return coreMessages;

  let coreUserIndex = 0;
  return coreMessages.map(coreMessage => {
    if (coreMessage.role !== 'user') return coreMessage;
    const strippedAttachments = strippedAttachmentsByUserIndex.get(coreUserIndex++);
    if (!strippedAttachments) return coreMessage;

    const existingContent =
      typeof coreMessage.content === 'string'
        ? [{ type: 'text' as const, text: coreMessage.content }]
        : coreMessage.content;

    return {
      ...coreMessage,
      content: [...existingContent, ...strippedAttachments.map(attachmentToCorePart)],
    };
  });
}

/**
 * Converts MCP-style tool results (`{ content: [...] }`) to model-native
 * multimodal tool result output without persisting a duplicate modelOutput copy.
 * Media is emitted in the V2-authored `media` shape; the spec-boundary prompt
 * converters translate it for V3/V4 models.
 */
function convertMcpContentToolResultOutput(output: unknown): unknown {
  if (!output || typeof output !== 'object') return undefined;

  const content = (output as Record<string, unknown>).content;
  if (!Array.isArray(content)) return undefined;

  const hasValidMultimodal = content.some(part => {
    if (!part || typeof part !== 'object') return false;
    const typedPart = part as Record<string, unknown>;
    return (typedPart.type === 'image' || typedPart.type === 'audio') && typeof typedPart.data === 'string';
  });
  if (!hasValidMultimodal) return undefined;

  const value = content
    .map(part => {
      if (!part || typeof part !== 'object') return null;
      const typedPart = part as Record<string, unknown>;
      switch (typedPart.type) {
        case 'text':
          return { type: 'text', text: String(typedPart.text ?? '') };
        case 'image':
          return typeof typedPart.data === 'string'
            ? { type: 'media', data: typedPart.data, mediaType: String(typedPart.mimeType ?? 'image/png') }
            : { type: 'text', text: JSON.stringify(typedPart) };
        case 'audio':
          return typeof typedPart.data === 'string'
            ? { type: 'media', data: typedPart.data, mediaType: String(typedPart.mimeType ?? 'audio/wav') }
            : { type: 'text', text: JSON.stringify(typedPart) };
        default:
          return { type: 'text', text: JSON.stringify(typedPart) };
      }
    })
    .filter(Boolean);

  return value.length > 0 ? { type: 'content', value } : undefined;
}

function collectRawToolResultOutputs(dbMessages: MastraDBMessage[]): Map<string, unknown> {
  const outputs = new Map<string, unknown>();
  for (const message of dbMessages) {
    if (message.content?.format !== 2 || !message.content.parts) continue;

    for (const part of message.content.parts) {
      if (part.type !== 'tool-invocation' || part.toolInvocation?.state !== 'result') continue;
      const mastraMetadata = part.providerMetadata?.mastra;
      if (mastraMetadata && typeof mastraMetadata === 'object' && 'modelOutput' in mastraMetadata) continue;
      outputs.set(part.toolInvocation.toolCallId, part.toolInvocation.result);
    }
  }
  return outputs;
}

function isDefaultToolResultOutput(output: unknown, rawOutput: unknown): boolean {
  if (!output || typeof output !== 'object') return false;
  const typedOutput = output as Record<string, unknown>;
  if (typedOutput.type !== 'json') return false;
  return typedOutput.value === rawOutput || deepEqual(typedOutput.value, rawOutput);
}

function applyMcpContentToolResultOutputs(
  modelMessages: AIV5Type.ModelMessage[],
  dbMessages: MastraDBMessage[],
): AIV5Type.ModelMessage[] {
  const rawOutputs = collectRawToolResultOutputs(dbMessages);
  if (rawOutputs.size === 0) return modelMessages;

  return modelMessages.map(message => {
    if (message.role !== 'tool' || !Array.isArray(message.content)) return message;

    let modified = false;
    const content = message.content.map(part => {
      if (part.type !== 'tool-result' || !rawOutputs.has(part.toolCallId)) return part;
      if (part.output?.type !== 'json') return part;
      const rawOutput = rawOutputs.get(part.toolCallId);
      let converted: ReturnType<typeof convertMcpContentToolResultOutput>;
      try {
        converted = convertMcpContentToolResultOutput(rawOutput);
        if (!converted) return part;
        if (!isDefaultToolResultOutput(part.output, rawOutput)) return part;
      } catch {
        // MCP content may contain values that cannot be serialized or structurally compared.
        // Preserve the original JSON output when the optional conversion cannot complete.
        return part;
      }
      modified = true;
      return { ...part, output: converted } as typeof part;
    });

    return modified ? ({ ...message, content } as AIV5Type.ModelMessage) : message;
  });
}

function collectProviderToolErrorResults(dbMessage: MastraDBMessage | undefined): Map<string, unknown> {
  const errors = new Map<string, unknown>();
  if (dbMessage?.content?.format !== 2 || !dbMessage.content.parts) return errors;

  for (const part of dbMessage.content.parts) {
    if (part.type !== 'tool-invocation' || part.toolInvocation?.state !== 'output-error') continue;
    if (!part.providerExecuted || part.toolInvocation.result === undefined) continue;
    errors.set(part.toolInvocation.toolCallId, part.toolInvocation.result);
  }
  return errors;
}

/**
 * The vendored AI SDK v5 `convertToModelMessages` builds a provider-executed
 * tool error's `error-json` value from the `errorText` string. Providers expect
 * the original structured error (e.g. Anthropic `tool_search_tool_result_error`),
 * so restore the object stored in the tool invocation's `result`. Results are
 * read from the UI message's own source message so a toolCallId reused in
 * another turn cannot overwrite this turn's error.
 */
function applyProviderToolErrorOutputs(
  modelMessages: AIV5Type.ModelMessage[],
  dbMessage: MastraDBMessage | undefined,
): AIV5Type.ModelMessage[] {
  const errorResults = collectProviderToolErrorResults(dbMessage);
  if (errorResults.size === 0) return modelMessages;

  return modelMessages.map(message => {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) return message;

    let modified = false;
    const content = message.content.map(part => {
      if (part.type !== 'tool-result' || part.output?.type !== 'error-json') return part;
      if (!errorResults.has(part.toolCallId)) return part;
      const value = errorResults.get(part.toolCallId);
      if (typeof value === 'string') return part;
      modified = true;
      return { ...part, output: { type: 'error-json', value: value ?? null } } as typeof part;
    });

    return modified ? ({ ...message, content } as AIV5Type.ModelMessage) : message;
  });
}

/**
 * Restores `providerOptions` on assistant file parts after `convertToModelMessages`.
 *
 * The vendored AI SDK v5 `convertToModelMessages` drops `providerMetadata` from
 * assistant file parts (fixed in v6 but not backported). This causes providers
 * like Google Gemini to reject round-tripped responses that require metadata
 * (e.g. `thoughtSignature` on generated images).
 *
 * We collect all `providerMetadata` values from assistant `file` UI parts in
 * order, then walk the model messages and assign them to assistant `file` parts
 * in the same order. The ordering is guaranteed to be preserved.
 */
function restoreAssistantFileProviderMetadata(
  modelMessages: AIV5Type.ModelMessage[],
  uiMessages: AIV5Type.UIMessage[],
): AIV5Type.ModelMessage[] {
  // Collect providerMetadata from ALL assistant file UI parts in order,
  // using undefined as a placeholder for parts without metadata so that
  // the indices stay aligned with the model-side file parts.
  const fileMetadata: (AIV5Type.ProviderMetadata | undefined)[] = [];
  for (const msg of uiMessages) {
    if (msg.role !== 'assistant') continue;
    for (const part of msg.parts) {
      if (part.type === 'file') {
        fileMetadata.push(part.providerMetadata ?? undefined);
      }
    }
  }

  if (fileMetadata.length === 0 || fileMetadata.every(m => m == null)) return modelMessages;

  // Walk model messages and restore providerOptions on assistant file parts
  let metadataIndex = 0;
  return modelMessages.map(msg => {
    if (msg.role !== 'assistant' || typeof msg.content === 'string') return msg;

    let modified = false;
    const content = msg.content.map(part => {
      if (part.type !== 'file' || metadataIndex >= fileMetadata.length) return part;
      const metadata = fileMetadata[metadataIndex++];
      if (part.providerOptions || !metadata) return part;
      modified = true;
      return { ...part, providerOptions: metadata };
    });

    return modified ? { ...msg, content } : msg;
  });
}

/**
 * How suspended (result-less) tool calls are handled when converting to model messages.
 *
 * - `response`: messages coming FROM the LLM. Suspended calls are kept so they stay in
 *   message history, and no pairing is enforced — nothing here is sent to a provider.
 * - `prompt`: messages going TO the LLM. Suspended calls are dropped.
 * - `prompt-with-suspended`: messages going TO the LLM with suspended calls kept visible to
 *   the agent. Each is paired with a pending result so the prompt stays valid.
 *
 * The last two both submit to a provider, so both enforce tool-call/tool-result pairing.
 * That requirement belongs to the provider protocol, not to the caller's preference.
 */
export type ToolCallConversionMode = 'response' | 'prompt' | 'prompt-with-suspended';

function isUnforwardableReasoningOnlyMessage(message: AIV5Type.ModelMessage): boolean {
  if (message.role !== 'assistant' || !Array.isArray(message.content) || message.content.length === 0) return false;
  return message.content.every(
    part => part.type === 'reasoning' && !hasReplayableReasoningMetadata(part.providerOptions),
  );
}

type ProviderCustomModelPart = {
  type: 'custom';
  kind: string;
  providerOptions?: AIV5Type.ProviderMetadata;
};

type ProviderCustomModelMessage = {
  role: 'assistant';
  content: ProviderCustomModelPart[];
};

function getProviderCustomUIPart(part: unknown):
  | {
      type: 'custom';
      kind: string;
      providerMetadata?: AIV5Type.ProviderMetadata;
    }
  | undefined {
  if (!part || typeof part !== 'object') return undefined;
  if (
    !('type' in part) ||
    part.type !== 'custom' ||
    !('kind' in part) ||
    typeof part.kind !== 'string' ||
    part.kind.length === 0
  ) {
    return undefined;
  }
  return part as {
    type: 'custom';
    kind: string;
    providerMetadata?: AIV5Type.ProviderMetadata;
  };
}

function convertUIMessageWithProviderCustomParts(uiMsg: AIV5Type.UIMessage): AIV5Type.ModelMessage[] {
  const produced: AIV5Type.ModelMessage[] = [];
  let regularParts: AIV5Type.UIMessage['parts'] = [];

  const flushRegularParts = () => {
    if (regularParts.length === 0) return;
    produced.push(...AIV5.convertToModelMessages([{ ...uiMsg, parts: regularParts }]));
    regularParts = [];
  };

  for (const part of uiMsg.parts) {
    const customPart = getProviderCustomUIPart(part);
    if (!customPart) {
      regularParts.push(part);
      continue;
    }

    flushRegularParts();
    if (uiMsg.role === 'assistant') {
      const message: ProviderCustomModelMessage = {
        role: 'assistant',
        content: [
          {
            type: 'custom',
            kind: customPart.kind,
            ...(customPart.providerMetadata ? { providerOptions: customPart.providerMetadata } : {}),
          },
        ],
      };
      // AI SDK v5's ModelMessage type predates provider custom parts, even though
      // newer provider specs accept and emit them at runtime.
      produced.push(message as unknown as AIV5Type.ModelMessage);
    }
  }

  flushRegularParts();
  return produced;
}

function collectDeferredProviderResultIds(dbMessages: MastraDBMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of dbMessages) {
    for (const part of message.content?.parts ?? []) {
      if (part.type === 'tool-invocation' && part.providerMetadata?.mastra?.deferredProviderResult === true) {
        ids.add(part.toolInvocation.toolCallId);
      }
    }
  }
  return ids;
}

/**
 * Replays a deferred provider-executed result (e.g. Anthropic web_search resumed after a
 * client tool) at the start of the response that actually returned it, after the client
 * tool results. The stored call is merged with its result, but rendering both in the
 * original assistant message would rewrite an already-sent prompt prefix and break
 * prompt caching (#33189).
 */
function moveDeferredProviderResults(
  messages: AIV5Type.ModelMessage[],
  deferredIds: ReadonlySet<string>,
): AIV5Type.ModelMessage[] {
  if (deferredIds.size === 0) return messages;
  const result = [...messages];
  for (let i = 0; i < result.length; i++) {
    const message = result[i]!;
    if (message.role !== 'assistant' || typeof message.content === 'string') continue;
    const callIds = new Set(message.content.flatMap(p => (p.type === 'tool-call' ? [p.toolCallId] : [])));
    const moved = message.content.filter(
      p => p.type === 'tool-result' && deferredIds.has(p.toolCallId) && callIds.has(p.toolCallId),
    );
    if (moved.length === 0) continue;
    result[i] = { ...message, content: message.content.filter(p => !moved.includes(p)) };

    let target = i + 1;
    while (result[target]?.role === 'tool') target++;
    const next = result[target];
    if (next?.role === 'assistant' && typeof next.content !== 'string') {
      result[target] = { ...next, content: [...moved, ...next.content] };
    } else {
      result.splice(target, 0, { role: 'assistant', content: moved });
    }
  }
  return result;
}

/**
 * Converts AIV5 UI messages to AIV5 Model messages.
 * Handles sanitization, step-start insertion, provider options restoration, and Anthropic compatibility.
 *
 * @param messages - AIV5 UI messages to convert
 * @param dbMessages - MastraDB messages used to look up tool call args for Anthropic compatibility
 * @param mode - How to handle suspended tool calls
 */
export function aiV5UIMessagesToAIV5ModelMessages(
  messages: AIV5Type.UIMessage[],
  dbMessages: MastraDBMessage[],
  mode: ToolCallConversionMode = 'response',
): AIV5Type.ModelMessage[] {
  const sanitized = sanitizeV5UIMessages(messages, mode);
  const deferredProviderResultIds = collectDeferredProviderResultIds(dbMessages);
  const preprocessed = addStartStepPartsForAIV5(sanitized, deferredProviderResultIds);

  // Convert per UI message: an assistant turn with a tool call splits into
  // [assistant, tool] model messages, so a batch convert + index-based attach
  // would misplace message-level providerOptions onto the tool message.
  const converted: AIV5Type.ModelMessage[] = [];
  const dbMessagesById = new Map(dbMessages.map(message => [message.id, message]));
  for (const uiMsg of preprocessed) {
    const produced = applyProviderToolErrorOutputs(
      convertUIMessageWithProviderCustomParts(uiMsg),
      dbMessagesById.get(uiMsg.id),
    );
    if (produced.length === 0) continue;

    const providerMetadata =
      uiMsg.metadata && typeof uiMsg.metadata === 'object' && 'providerMetadata' in uiMsg.metadata
        ? (uiMsg.metadata as { providerMetadata?: AIV5Type.ProviderMetadata }).providerMetadata
        : undefined;

    if (providerMetadata) {
      let target = -1;
      for (let index = produced.length - 1; index >= 0; index--) {
        if (produced[index]?.role === uiMsg.role) {
          target = index;
          break;
        }
      }
      if (target !== -1) {
        produced[target] = { ...produced[target], providerOptions: providerMetadata } as AIV5Type.ModelMessage;
      }
    }

    for (const message of produced) {
      if (mode !== 'response' && isUnforwardableReasoningOnlyMessage(message)) continue;
      converted.push(message);
    }
  }

  const withSplitItemReferences = splitResponsesToolItemReferences(
    moveDeferredProviderResults(converted, deferredProviderResultIds),
  );
  const withFileMetadata = restoreAssistantFileProviderMetadata(withSplitItemReferences, preprocessed);
  const withMcpContentOutputs = applyMcpContentToolResultOutputs(withFileMetadata, dbMessages);

  // Add input field to tool-result parts for Anthropic API compatibility (fixes issue #11376)
  const anthropicCompat = ensureAnthropicCompatibleMessages(withMcpContentOutputs, dbMessages);

  switch (mode) {
    case 'prompt':
      return sanitizeOrphanedToolPairs(anthropicCompat);
    case 'prompt-with-suspended':
      return pairOrphanedToolCalls(anthropicCompat);
    default:
      return anthropicCompat;
  }
}

/**
 * Converts AIV4 Core messages to AIV5 Model messages.
 */
export function aiV4CoreMessagesToAIV5ModelMessages(
  messages: CoreMessageV4[],
  source: MessageSource,
  adapterContext: AdapterContext,
  dbMessages: MastraDBMessage[],
): AIV5Type.ModelMessage[] {
  return aiV5UIMessagesToAIV5ModelMessages(
    messages.map(m => AIV4Adapter.fromCoreMessage(m, adapterContext, source)).map(m => AIV5Adapter.toUIMessage(m)),
    dbMessages,
  );
}

/**
 * Converts various message formats to AIV4 CoreMessage format for system messages.
 * Supports string, MastraDBMessage, or AI SDK message types.
 */
export function systemMessageToAIV4Core(
  message: CoreMessageV4 | AIV5Type.ModelMessage | AIV6Type.ModelMessage | MastraDBMessage | string,
): CoreMessageV4 {
  if (typeof message === `string`) {
    return { role: 'system', content: message };
  }

  if (TypeDetector.isAIV6CoreMessage(message)) {
    const dbMsg = AIV6Adapter.fromModelMessage(message as AIV6Type.ModelMessage, 'system');
    return AIV4Adapter.systemToV4Core(dbMsg);
  }

  if (TypeDetector.isAIV5CoreMessage(message)) {
    const dbMsg = AIV5Adapter.fromModelMessage(message as AIV5Type.ModelMessage, 'system');
    return AIV4Adapter.systemToV4Core(dbMsg);
  }

  if (TypeDetector.isMastraDBMessage(message)) {
    return AIV4Adapter.systemToV4Core(message);
  }

  return message;
}
