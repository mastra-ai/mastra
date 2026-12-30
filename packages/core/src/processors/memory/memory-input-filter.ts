/**
 * MemoryInputFilter — the input boundary between a client's request body and stored memory.
 *
 * ## What it is
 *
 * An input processor owned by memory. `Memory.getInputProcessors()` pushes it first, ahead of
 * MessageHistory, WorkingMemory, SemanticRecall, and Observational Memory, so it sees and can
 * rewrite the raw request input before any loader reads it.
 *
 * ## Why it exists
 *
 * Clients that use memory are told to send only the new message each turn (see the warning in
 * `docs/src/content/en/docs/memory/message-history.mdx` and the `prepareSendMessagesRequest`
 * example in `docs/src/content/en/integrations/agentic-ui/ai-sdk-ui.mdx`). Many don't. The
 * default `useChat` shape echoes the entire conversation back on every request, and that echo
 * is lossy: it is whatever the UI happened to have, not what was persisted.
 *
 * When memory treated that echo as the newest truth, three things went wrong:
 *
 *   1. The echoed copy was persisted over the stored row, so the client's `createdAt` rewrote
 *      the thread's ordering and the stored message lost its server-assigned identity.
 *   2. Assistant echoes carry text and tool calls but usually not the reasoning that produced
 *      them. Replaying text item ids without their reasoning item id makes OpenAI reject the
 *      request with "Item 'msg_*' of type 'message' was provided without its required
 *      'reasoning' item" (issue #24052).
 *   3. Whitespace differences between the stored text and the echoed text made the two copies
 *      look like distinct parts, so the model saw the assistant turn twice.
 *
 * Stripping provider metadata at send time only hid the symptom, and only for one provider path.
 * The fix is here: decide what the request is actually allowed to contribute before memory
 * loads. Memory is the base layer for a thread; the request may only add what memory doesn't
 * already have.
 *
 * ## What the request is allowed to contribute
 *
 * For a thread that already has stored messages, based on the tail of the input:
 *
 *   - ends with user message(s) → keep those, back to the last assistant message. Several
 *     consecutive user messages are all kept: they are all new, and they are stamped server-side
 *     (the normal client shape sends no ids, so ids and `createdAt` come from the server, and a
 *     client-supplied `createdAt` cannot reorder the thread). If that assistant message carries
 *     client tool updates (a result, error, denial, or approval answer), keep the ones that fill
 *     in a call its stored copy still has pending; see `answeringStoredCalls`.
 *   - ends with an assistant message → keep only its trailing run of client tool updates. This
 *     is the client-side tool flow: the assistant turn was stored with a pending call, and the
 *     client is returning the outcome for it. Everything earlier in that message is already
 *     stored. An update for a call the stored copy already finished is ignored. A split reply can hold calls on several rows.
 *   - ends with an assistant message and no new results → drop it, but only if it exists in
 *     storage (see the `listMessagesById` check below). Internal callers such as the agent
 *     network pass assistant-role instruction messages that were never persisted; those are
 *     the whole prompt and must survive.
 *
 * For a thread with nothing stored, the entire input is the seed. Assistant provider metadata is
 * stripped there, because item ids name server-side items that this request never created — that
 * is exactly the orphaned-reference shape from #24052. Tool results keep their metadata: that
 * data came from the client.
 *
 * A caller that assembled the input itself can opt out of all of the above with
 * `retainFullInput`. The input is then processed exactly as supplied — no trim, no seed strip —
 * which is what the nested `useAgent` structuring pass needs so its replayed request keeps the
 * same message prefix as the parent run.
 *
 * ## What happens after this runs
 *
 * Loaders add stored rows as `memory`. `MessageList.add` treats a memory-sourced message that
 * collides by id with input as authoritative — the stored copy keeps its text, reasoning,
 * provider metadata, and `createdAt`, and the only thing taken from the input is a tool outcome
 * for a call the stored copy still has pending. The merged message stays tagged `input` so that
 * outcome is still persisted. See `clientToolOutcomes` in
 * `packages/core/src/agent/message-list/message-list.ts`.
 */
import type { MastraDBMessage, MastraMessagePart, MessageList } from '../../agent';
import type { MastraToolInvocationPart } from '../../agent/message-list';
import { MessageMerger } from '../../agent/message-list/merge';
import {
  advancesToolInvocationState,
  isClientToolInvocationUpdate,
} from '../../agent/message-list/utils/tool-invocation-state';
import { parseMemoryRequestContext } from '../../memory';
import type { RequestContext } from '../../request-context';
import type { MemoryStorage } from '../../storage';
import type { Processor } from '../index';

const CALL_PAGE_SIZE = 32;
// Standalone outcomes can arrive long after the call. Bound the cost of an unmatched id.
const MAX_HISTORY_PAGES = 4;

export interface MemoryInputFilterOptions {
  storage: MemoryStorage;
  /**
   * When true, the request input is left exactly as supplied and no trimming or seeding is
   * performed. Used by callers that assemble the input themselves and need the message
   * sequence preserved (for example the nested `useAgent` structuring pass, which replays
   * the parent request's messages).
   */
  retainFullInput?: boolean;
}

function stripAssistantProviderMetadata(message: MastraDBMessage): MastraDBMessage {
  if (message.role !== 'assistant') return message;

  return {
    ...message,
    content: {
      ...message.content,
      parts: message.content.parts.map(part => {
        if (part.type === 'tool-invocation' && isClientToolInvocationUpdate(part.toolInvocation.state)) return part;
        const {
          providerMetadata: _providerMetadata,
          providerOptions: _providerOptions,
          ...rest
        } = part as Record<string, unknown>;
        return rest as MastraMessagePart;
      }),
    },
  };
}

export class MemoryInputFilter implements Processor {
  readonly id = 'memory-input-filter';
  readonly name = 'MemoryInputFilter';

  private storage: MemoryStorage;
  /** Whether the request input is processed verbatim. Public so callers and tests can introspect it. */
  readonly retainFullInput: boolean;

  constructor(options: MemoryInputFilterOptions) {
    this.storage = options.storage;
    this.retainFullInput = options.retainFullInput === true;
  }

  async processInput({
    messageList,
    requestContext,
  }: {
    messages: MastraDBMessage[];
    messageList: MessageList;
    abort: (reason?: string) => never;
    requestContext?: RequestContext;
  }): Promise<MessageList> {
    const input = messageList.get.input.db();
    if (input.length === 0) return messageList;

    // The caller assembled this input itself and needs it processed verbatim: skip the trim
    // against stored history. Loaders still add stored rows underneath, and the same-id
    // layering in MessageList.add still applies.
    if (this.retainFullInput) return messageList;

    const context = parseMemoryRequestContext(requestContext);
    const threadId = context?.thread?.id ?? messageList.serialize().memoryInfo?.threadId;
    const resourceId = context?.resourceId ?? messageList.serialize().memoryInfo?.resourceId;
    if (!threadId) return messageList;

    const lastMessage = input.at(-1)!;
    let retainedInput: MastraDBMessage[];
    let boundaryAssistant: MastraDBMessage | undefined;

    if (lastMessage.role === 'user') {
      const lastAssistantIndex = input.findLastIndex(message => message.role === 'assistant');
      retainedInput = input.slice(lastAssistantIndex + 1);
      boundaryAssistant = input[lastAssistantIndex];
    } else if (lastMessage.role === 'assistant') {
      const trailingResults: Extract<MastraMessagePart, { type: 'tool-invocation' }>[] = [];
      for (let index = lastMessage.content.parts.length - 1; index >= 0; index--) {
        const part = lastMessage.content.parts[index]!;
        // Stream data parts (e.g. observational memory buffering markers) are appended
        // after the parts they annotate and carry no model content. Skip them so they
        // don't terminate the trailing-result run and drop the client's tool result.
        if (part.type.startsWith('data-')) continue;
        if (part.type !== 'tool-invocation' || !isClientToolInvocationUpdate(part.toolInvocation.state)) break;
        trailingResults.unshift(part);
      }
      retainedInput =
        trailingResults.length > 0
          ? [
              {
                ...lastMessage,
                content: {
                  ...lastMessage.content,
                  content: '',
                  parts: trailingResults,
                },
              },
            ]
          : [];
    } else {
      return messageList;
    }

    const inputUnchanged =
      retainedInput.length === input.length && retainedInput.every((message, index) => message === input[index]);
    if (inputUnchanged) return messageList;

    const stored = await this.storage.listMessages({
      threadId,
      resourceId,
      page: 0,
      perPage: 1,
      orderBy: { field: 'createdAt', direction: 'DESC' },
      includeTotal: false,
    });

    if (stored.messages.length === 0) {
      const seeded = input.map(stripAssistantProviderMetadata);
      messageList.clear.input.db();
      for (const message of seeded) {
        messageList.add(message, 'input', { merge: false });
      }
      return messageList;
    }

    // A trailing assistant message with no new tool results is only a redundant echo
    // when it refers to a message that already exists in storage. Internal callers
    // (for example the agent network) pass assistant-role instruction messages that
    // were never persisted; dropping those would delete the prompt, so keep them.
    if (retainedInput.length === 0) {
      const { messages: persisted } = lastMessage.id
        ? await this.storage.listMessagesById({ messageIds: [lastMessage.id] })
        : { messages: [] };
      if (persisted.length === 0) return messageList;
    }

    const reply = boundaryAssistant ?? retainedInput[0];
    const rows: MastraDBMessage[] = [];
    if (reply?.role === 'assistant') {
      const updates = await this.answeringStoredCalls(
        reply,
        threadId,
        resourceId,
        stored.messages[0]!,
        !boundaryAssistant,
        rows,
      );
      retainedInput = boundaryAssistant ? [...updates, ...retainedInput] : updates;
    }

    messageList.clear.input.db();
    for (const message of retainedInput) {
      messageList.add(message, 'input', { merge: false });
    }
    // Layer now: durable input is saved before history loads, and a short window may never load
    // the call. MessageList merges outcomes into its argument, so don't mutate the store's copy.
    if (rows.length) messageList.add(structuredClone(rows), 'memory');
    return messageList;
  }

  /** A folded UI reply uses its first row's id. A standalone client result can have a fresh id
   * instead: match by call id, including across intervening turns. Keep unmatched standalone
   * outcomes under their own id because the client can hold calls we never persisted. */
  private async answeringStoredCalls(
    reply: MastraDBMessage,
    threadId: string,
    resourceId: string | undefined,
    latest: MastraDBMessage,
    standalone: boolean,
    rows: MastraDBMessage[],
  ): Promise<MastraDBMessage[]> {
    const pending = new Map<string, MastraToolInvocationPart>();
    for (const part of reply.content.parts) {
      if (part.type === 'tool-invocation' && isClientToolInvocationUpdate(part.toolInvocation.state))
        pending.set(part.toolInvocation.toolCallId, part);
    }
    if (!pending.size) return [];
    const anchor =
      reply.id === latest.id
        ? latest
        : (await this.storage.listMessagesById({ messageIds: [reply.id] })).messages.find(row => row.id === reply.id);
    const belongs = (row: MastraDBMessage) =>
      row.threadId === threadId && (resourceId === undefined || row.resourceId === resourceId);
    if (anchor ? !belongs(anchor) || anchor.role !== 'assistant' : !standalone) return [];
    const results: MastraDBMessage[] = [];
    const take = (row: MastraDBMessage) => {
      if (row.role !== 'assistant' || !belongs(row)) return;
      const parts: MastraToolInvocationPart[] = [];
      for (const part of row.content.parts) {
        if (part.type !== 'tool-invocation') continue;
        const call = part.toolInvocation;
        const update = pending.get(call.toolCallId);
        if (!update) continue;
        pending.delete(call.toolCallId);
        if (advancesToolInvocationState(call.state, update.toolInvocation.state)) parts.push(update);
      }
      if (!parts.length) return;
      const sealed = MessageMerger.isSealed(row);
      if (!sealed) rows.push(row);
      results.push({ ...reply, id: sealed ? crypto.randomUUID() : row.id, content: { format: 2, parts } });
    };

    take(anchor ?? latest);
    if (pending.size) {
      // Start inclusively and locate the anchor in storage order. The question, the reply and
      // even the next question can have identical timestamps.
      let reachedAnchor = !anchor;
      pages: for (let page = 0; anchor || page < MAX_HISTORY_PAGES; page++) {
        const batch = await this.storage.listMessages({
          threadId,
          resourceId,
          page,
          perPage: CALL_PAGE_SIZE,
          includeTotal: false,
          filter: anchor ? { dateRange: { start: anchor.createdAt } } : undefined,
          orderBy: { field: 'createdAt', direction: anchor ? 'ASC' : 'DESC' },
        });
        for (const row of batch.messages) {
          if (!reachedAnchor) {
            if (row.id === anchor?.id) reachedAnchor = true;
            continue;
          }
          if (anchor && row.role === 'user') break pages;
          take(row);
          if (!pending.size) break pages;
        }
        if (!batch.hasMore || !batch.messages.length) break;
      }
    }
    if (!anchor && pending.size) results.push({ ...reply, content: { format: 2, parts: [...pending.values()] } });
    return results;
  }
}
