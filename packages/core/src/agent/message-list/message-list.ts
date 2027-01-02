import type { LanguageModelV2Prompt } from '@ai-sdk/provider-v5';
import type { LanguageModelV1Prompt, CoreMessage as CoreMessageV4 } from '@internal/ai-sdk-v4';
import type * as AIV4Type from '@internal/ai-sdk-v4';
import { v4 as randomUUID } from '@lukeed/uuid';

import { MastraError, ErrorDomain, ErrorCategory } from '../../error';
import type { IMastraLogger } from '../../logger';
import { messageDeclaresAuthoredTurn, sealUserTurnMessage } from '../../memory/turn-markup';
import type { AnySpan } from '../../observability/types';
import { resolveCurrentSpan } from '../../observability/utils';
import { getTransformedToolPayload, hasTransformedToolPayload } from '../../tools/payload-transform';
import type { IdGeneratorContext } from '../../types';
import { safeStringify } from '../../utils/safe-stringify';
import {
  createSignal,
  isCreatedAgentSignal,
  isTransientSignalMessage,
  isUserAuthoredMessage,
  mastraDBMessageToSignal,
} from '../signals';
import type { CreatedAgentSignal } from '../signals';
import { AIV4Adapter, AIV5Adapter, AIV6Adapter } from './adapters';
import { CacheKeyGenerator } from './cache/CacheKeyGenerator';
import {
  aiV4CoreMessageToV1PromptMessage,
  aiV5ModelMessageToV2PromptMessage,
  aiV5PromptToAIV6Prompt,
  aiV5PromptToAIV7Prompt,
  coreContentToString,
  messagesAreEqual,
  inputToMastraDBMessage as convertInputToMastraDBMessage,
  aiV4UIMessagesToAIV4CoreMessages,
  aiV5UIMessagesToAIV5ModelMessages as convertAIV5UIToModelMessages,
  aiV4CoreMessagesToAIV5ModelMessages as convertAIV4CoreToAIV5ModelMessages,
  systemMessageToAIV4Core,
  StepContentExtractor,
} from './conversion';
import type { ToolCallConversionMode } from './conversion';
import { isPersistedCopy } from './conversion/utils';
import { TypeDetector } from './detection/TypeDetector';
import type { StoredMessageLoader } from './memory-message-refs';
import { MessageMerger } from './merge';
import { startProcessorCall } from './processor-writes';
import { convertImageFilePart } from './prompt/convert-file';
import { convertToV1Messages } from './prompt/convert-to-mastra-v1';
import { downloadAssetsFromMessages, getAssetUrl } from './prompt/download-assets';
import type { AssetDownloadCache } from './prompt/download-assets';
import { isSendableFileData } from './prompt/image-utils';
import {
  getMessageAttachmentUrls,
  getUnavailableAttachmentUrls,
  unavailableAttachmentPlaceholder,
  withUnavailableAttachmentPlaceholders,
  withUnavailableAttachmentUrls,
} from './prompt/unavailable-attachments';
import { MessageStateManager } from './state';
import type {
  MastraDBMessage,
  MastraMessagePart,
  MastraStepStartPart,
  MastraMessageV1,
  MessageSource,
  MemoryInfo,
  UIMessageWithMetadata,
  SerializedMessageListState,
} from './state';
import type { MastraToolInvocation, MastraToolInvocationPart } from './state/types';
import type { AIV5Type, AIV5ResponseMessage, AIV6Type, MessageInput, MessageListInput } from './types';
import { dropCrossProviderExecutedParts, pruneOpenAICompactionHistory } from './utils/provider-compat';
import { repairStoredToolModelOutput } from './utils/repair-stored-tool-model-output';
import { mergeToolResultProviderMetadata } from './utils/response-item-metadata';
import { stampPart, stampToolPartUpdate } from './utils/stamp-part';
import {
  advancesToolInvocationState,
  isClientToolInvocationUpdate,
  isTerminalToolInvocationState,
} from './utils/tool-invocation-state';

/**
 * Anthropic hosted/server tool ids (`srvtoolu_*`) are stable between the call
 * and its result. They must never be rewritten by the provider-executed
 * toolName fallback — that fallback exists for providers (e.g. Google
 * `file_search`) whose result id differs from the call id.
 */
function isStableAnthropicHostedToolCallId(toolCallId: string | undefined): boolean {
  return typeof toolCallId === 'string' && toolCallId.startsWith('srvtoolu_');
}

function isSignalDataMessage<T extends { role: string; parts: Array<{ type: string }> }>(message: T): boolean {
  return message.role === 'system' && message.parts.length > 0 && message.parts.every(p => p.type.startsWith('data-'));
}

/**
 * Post-processes converted UI messages to merge non-user signal data parts into an
 * immediate neighbor assistant message, matching active-streaming behavior.
 *
 * Only checks immediate neighbors: append to preceding assistant, or prepend to
 * following assistant. If neither neighbor is assistant, convert the signal in-place
 * to an assistant message with just its data parts.
 */
function mergeSignalDataParts<T extends { role: string; parts: Array<{ type: string }> }>(messages: T[]): T[] {
  const result: T[] = [];
  for (let idx = 0; idx < messages.length; idx++) {
    const message = messages[idx]!;
    if (!isSignalDataMessage(message)) {
      result.push(message);
      continue;
    }

    const prev = result[result.length - 1];
    const next = messages[idx + 1];

    if (prev && prev.role === 'assistant') {
      result[result.length - 1] = { ...prev, parts: [...prev.parts, ...message.parts] };
    } else if (next && next.role === 'assistant') {
      messages[idx + 1] = { ...next, parts: [...message.parts, ...next.parts] } as T;
    } else {
      result.push({ ...message, role: 'assistant' } as T);
    }
  }
  return result;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isForegroundPrompt(entry: unknown, toolCallId: string, key?: string): entry is Record<string, unknown> {
  // Background tasks own their prompts beyond the initial dispatch result.
  return isPlainRecord(entry) && typeof entry.taskId !== 'string' && (entry.toolCallId ?? key) === toolCallId;
}

// Durable mapping can replay a snapshot taken before the tool step cleared its prompt.
function clearResolvedToolPrompts({ metadata, parts }: MastraDBMessage['content'], part: MastraToolInvocationPart) {
  const { state, toolCallId } = part.toolInvocation;
  if (part.preliminary || !isTerminalToolInvocationState(state)) return;

  // Older snapshots can carry the prompt directly in the transcript.
  for (const [index, prompt] of parts.entries()) {
    if (prompt.type !== 'data-tool-call-suspended' && prompt.type !== 'data-tool-call-approval') continue;
    if (!isForegroundPrompt(prompt.data, toolCallId) || prompt.data.resumed) continue;
    parts[index] = { ...prompt, data: { ...prompt.data, resumed: true } };
  }

  if (!metadata) return;
  for (const key of ['suspendedTools', 'pendingToolApprovals']) {
    const prompts = metadata[key];
    if (!isPlainRecord(prompts)) continue;
    const remaining = { ...prompts };
    for (const [id, entry] of Object.entries(prompts)) {
      if (isForegroundPrompt(entry, toolCallId, id)) delete remaining[id];
    }
    if (Object.keys(remaining).length) metadata[key] = remaining;
    else delete metadata[key];
  }
}

function mergeBackgroundTasks(
  existingBgTasks?: Record<string, unknown>,
  incomingBgTasks?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!existingBgTasks && !incomingBgTasks) {
    return undefined;
  }

  const merged: Record<string, unknown> = { ...(existingBgTasks ?? {}) };
  for (const [toolCallId, incomingTask] of Object.entries(incomingBgTasks ?? {})) {
    const existingTask = merged[toolCallId];
    merged[toolCallId] =
      isPlainRecord(existingTask) && isPlainRecord(incomingTask) ? { ...existingTask, ...incomingTask } : incomingTask;
  }
  return merged;
}

function advancesToolPart(current: MastraToolInvocationPart, incoming: MastraToolInvocationPart): boolean {
  if (advancesToolInvocationState(current.toolInvocation.state, incoming.toolInvocation.state)) return true;
  const currentTask = current.providerMetadata?.mastra?.backgroundTask as { status?: string } | undefined;
  const incomingTask = incoming.providerMetadata?.mastra?.backgroundTask as { status?: string } | undefined;
  return (
    currentTask?.status === 'running' && (incomingTask?.status === 'completed' || incomingTask?.status === 'failed')
  );
}

/** Whether `incoming` holds an earlier state of a tool call that `current` has already moved past. */
function hasOlderToolState(incoming: MastraDBMessage, current: MastraDBMessage): boolean {
  const held = new Map<string, MastraToolInvocationPart>();
  for (const part of current.content.parts) {
    if (part.type === 'tool-invocation') held.set(part.toolInvocation.toolCallId, part);
  }
  return incoming.content.parts.some(part => {
    if (part.type !== 'tool-invocation') return false;
    const currentPart = held.get(part.toolInvocation.toolCallId);
    return currentPart !== undefined && advancesToolPart(part, currentPart);
  });
}

/**
 * Returns `live` with every tool part that would not move its stored counterpart forward turned
 * into a bare call. The merger then uses it only to anchor surrounding parts: a stored outcome
 * stays canonical, and a stale or edited echo can't overwrite it. Live state may fill in a
 * pending call or advance a background result from running to completed or failed.
 */
function withoutStaleToolStates(
  stored: MastraDBMessage,
  live: MastraDBMessage,
  held: 'stored' | 'live',
): MastraDBMessage {
  const storedParts = new Map<string, MastraToolInvocationPart>();
  for (const part of stored.content.parts) {
    if (part.type === 'tool-invocation') storedParts.set(part.toolInvocation.toolCallId, part);
  }
  if (storedParts.size === 0) return live;

  // The merger copies metadata wholesale. On ties the held record may have an unsaved suspension time.
  const tasks = live.content.metadata?.backgroundTasks;
  const acceptedTasks = isPlainRecord(tasks) ? { ...tasks } : undefined;
  let changed = false;
  const parts = live.content.parts.map(part => {
    if (part.type !== 'tool-invocation') return part;
    const storedPart = storedParts.get(part.toolInvocation.toolCallId);
    if (!storedPart || advancesToolPart(storedPart, part)) return part;
    if (acceptedTasks && (held === 'stored' || advancesToolPart(part, storedPart)))
      delete acceptedTasks[part.toolInvocation.toolCallId];
    changed = true;
    const { toolCallId, toolName, args } = part.toolInvocation;
    return { type: 'tool-invocation' as const, toolInvocation: { state: 'call' as const, toolCallId, toolName, args } };
  });
  if (acceptedTasks) {
    const previous = stored.content.metadata?.backgroundTasks;
    const backgroundTasks = mergeBackgroundTasks(isPlainRecord(previous) ? previous : undefined, acceptedTasks);
    return { ...live, content: { ...live.content, parts, metadata: { ...live.content.metadata, backgroundTasks } } };
  }
  return changed ? { ...live, content: { ...live.content, parts } } : live;
}

/**
 * Returns only the tool parts of a client-sent assistant message that move a stored call
 * forward with a state a client produces (an approval answer or an outcome). The client's text,
 * reasoning, and metadata are its own rendering of the stored message, which can differ from
 * what was saved (an output processor may rewrite text before it is persisted), so none of it is
 * layered onto the stored copy. Only the new state and its outcome fields are taken; the call's
 * arguments and metadata stay as stored. A provider-executed call can only take an approval
 * answer, since the provider, not the client, produces its outcome. A mapped tool output comes
 * from `modelOutputs`, which only the server writes, never from the client's part metadata.
 */
function userTurnText(message: MastraDBMessage): string {
  const parts = message.content.parts
    .map(part => (part.type === 'text' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
  return typeof message.content.content === 'string' ? `${message.content.content}\n${parts}` : parts;
}

function clientToolOutcomes(
  stored: MastraDBMessage,
  live: MastraDBMessage,
  modelOutputs: ReadonlyMap<string, ClientToolModelOutput>,
): MastraDBMessage {
  const storedCalls = new Map<string, MastraToolInvocationPart>();
  for (const part of stored.content.parts) {
    if (part.type === 'tool-invocation') storedCalls.set(part.toolInvocation.toolCallId, part);
  }
  const parts = live.content.parts.flatMap(part => {
    if (part.type !== 'tool-invocation') return [];
    const { state, toolCallId, result, errorText, approval } = part.toolInvocation;
    const storedCall = storedCalls.get(toolCallId);
    if (
      !storedCall ||
      !isClientToolInvocationUpdate(state) ||
      !advancesToolInvocationState(storedCall.toolInvocation.state, state) ||
      (storedCall.providerExecuted && state !== 'approval-responded')
    ) {
      return [];
    }
    const toolInvocation = {
      ...storedCall.toolInvocation,
      state,
      result,
      errorText,
      approval: approval ?? storedCall.toolInvocation.approval,
    };
    const mapped = state === 'result' ? modelOutputs.get(toolCallId) : undefined;
    if (!mapped || mapped.toolName !== storedCall.toolInvocation.toolName) {
      return [{ type: 'tool-invocation' as const, toolInvocation }];
    }
    const mastra = {
      ...storedCall.providerMetadata?.mastra,
      modelOutputComputed: true,
      ...(mapped.modelOutput != null ? { modelOutput: mapped.modelOutput } : {}),
    };
    const providerMetadata = { mastra } as unknown as MastraToolInvocationPart['providerMetadata'];
    return [{ type: 'tool-invocation' as const, toolInvocation, providerMetadata }];
  });
  return { ...live, content: { format: 2, parts } };
}

/** `modelOutput` is absent when `toModelOutput` returned nothing and the raw result is used. */
type ClientToolModelOutput = { toolName: string; modelOutput?: unknown };

type MessageListAddOptions = {
  merge?: boolean;
};

/**
 * Locate the step boundary a loop iteration opened, for `rollbackToStepBoundary`.
 *
 * In order: the held reference, wherever it sits in the parts being rolled back; else the marker
 * carrying the boundary's `createdAt`, if exactly one does, provided the boundary was opened in
 * this message and the same parts still stand in front of it. Anything else is -1 and the caller
 * removes the message whole. The reference needs no such corroboration — a part physically
 * present in this message's array is the boundary, and nothing else can be.
 *
 * Reference first because it is exact. It is lost when a processor returns an array rather than
 * mutating the list: the runner re-adds each returned message with `{ merge: false }`
 * (`processors/runner.ts`), so a processor that maps or clones its messages hands back parts this
 * list has never seen. `stampPart` puts a `createdAt` on every marker and cloning carries it, so
 * the timestamp can find the anchor again.
 *
 * The rest of the conditions exist because a wrong match is worse than no match: too early
 * over-splices accepted content, too late strands the rejected step, which is the bug this
 * anchoring exists to prevent. The same processors that can clone parts can also drop them, and a
 * dropped boundary leaves a same-millisecond marker as the sole timestamp match, sitting further
 * down the message with the rejected step in front of it. So the checkpoint pins what preceded
 * the boundary — by identifying content, since types alone line up by coincidence once a
 * processor trims accepted parts — and which message it preceded it in.
 */
function findBoundaryIndex(
  parts: MastraMessagePart[],
  boundary: MastraStepStartPart,
  messageId: string,
  checkpoint: BoundaryCheckpoint | undefined,
): number {
  const byReference = parts.indexOf(boundary);
  if (byReference !== -1) return byReference;

  const stampedAt = boundary.createdAt;
  if (stampedAt == null || checkpoint === undefined || checkpoint.messageId !== messageId) return -1;

  const matches = parts.flatMap((part, index) =>
    // Unary + so a Date, or a string from some storage round trip, compares as a number or not at all.
    part.type === 'step-start' && part.createdAt != null && +part.createdAt === +stampedAt ? [index] : [],
  );
  if (matches.length !== 1) return -1;

  const index = matches[0]!;
  const prefix = prefixFingerprint(parts, index);
  const held = checkpoint.prefix;
  const same =
    prefix.length === held.length && prefix.every((token, i) => token[0] === held[i]![0] && token[1] === held[i]![1]);
  return same ? index : -1;
}

/** A preceding part, named by its type and by whatever identifies it within that type. */
type BoundaryToken = [type: string, identity: string | undefined];

/** Where a boundary was opened, and what stood in front of it there. */
type BoundaryCheckpoint = { messageId: string; prefix: BoundaryToken[] };

/**
 * Identify the parts preceding an index — what a splice at that index is actually a statement
 * about. A tool call is named by its id, text and reasoning by their own string, anything else by
 * its type alone. Each token holds that string as-is rather than building one out of it, so the
 * capture every iteration allocates a pair per preceding part and copies no content; the
 * comparing happens only on a rejection.
 */
function prefixFingerprint(parts: MastraMessagePart[], index: number): BoundaryToken[] {
  const tokens: BoundaryToken[] = [];
  for (let i = 0; i < index; i++) {
    const part = parts[i]!;
    if (part.type === 'text') tokens.push([part.type, part.text]);
    else if (part.type === 'tool-invocation') tokens.push([part.type, part.toolInvocation?.toolCallId]);
    else if (part.type === 'reasoning') tokens.push([part.type, part.reasoning]);
    else tokens.push([part.type, undefined]);
  }
  return tokens;
}

export class MessageList {
  private messages: MastraDBMessage[] = [];
  // Derived lookup state for `this.messages` so adding a message doesn't scan the whole list.
  // Trusted only while `messages` is still the same array at the same length; anything else
  // (reassignment, splice, external pushes) makes getMessageIndex() rebuild it.
  private messageIndex?: {
    messages: MastraDBMessage[];
    length: number;
    byId: Map<string, MastraDBMessage[]>;
    sorted: boolean;
  };

  // passed in by dev in input or context
  private systemMessages: AIV4Type.CoreSystemMessage[] = [];
  // passed in by us for a specific purpose, eg memory system message
  private taggedSystemMessages: Record<string, AIV4Type.CoreSystemMessage[]> = {};

  private memoryInfo: null | MemoryInfo = null;

  // Centralized state management for message tracking
  private stateManager = new MessageStateManager();

  // Response messages this run produced that were later pruned from the live context (e.g. by
  // observational memory after observing them). They no longer belong in the prompt, but they
  // are still part of the run's response — see getRunResponseMessages(). Keyed by id in pruning
  // order; the message is only held when pruned by this instance; a restored list has ids only.
  #prunedResponseMessages = new Map<string, MastraDBMessage | undefined>();

  // Message id -> hash of the text this run already wrote to the semantic recall index. Both
  // writers (the SemanticRecall output processor and Memory.saveMessages through the save queue)
  // read and update it, so whichever runs second skips what the first one embedded.
  #embeddedMessages = new Map<string, string>();

  // Tool call id -> what the server mapped a client-run tool's result to. Kept off the message
  // parts because clients can write part metadata.
  #clientToolModelOutputs = new Map<string, ClientToolModelOutput>();

  // Ids of stored messages that changed after loading (e.g. a token count added to a part) and must be
  // saved again. Kept apart from newUserMessages and newResponseMessages so they never show up as new
  // input, output or source. Keyed by id, which survives the serialize/deserialize in a response split.
  #messagesToResave = new Set<string>();

  // Legacy getters for backward compatibility - delegate to stateManager
  private get memoryMessages() {
    return this.stateManager.getMemoryMessages();
  }
  private get newUserMessages() {
    return this.stateManager.getUserMessages();
  }
  private get newResponseMessages() {
    return this.stateManager.getResponseMessages();
  }
  private get userContextMessages() {
    return this.stateManager.getContextMessages();
  }
  private get memoryMessagesPersisted() {
    return this.stateManager.getMemoryMessagesPersisted();
  }
  private get newUserMessagesPersisted() {
    return this.stateManager.getUserMessagesPersisted();
  }
  private get newResponseMessagesPersisted() {
    return this.stateManager.getResponseMessagesPersisted();
  }
  private get userContextMessagesPersisted() {
    return this.stateManager.getContextMessagesPersisted();
  }

  // Each attachment is downloaded at most once per MessageList (i.e. per run).
  private assetDownloads: AssetDownloadCache = new Map();
  // Attachment URLs newly found unavailable, by message id, awaiting persistence.
  private unavailableAttachmentUpdates = new Map<string, Set<string>>();

  private generateMessageId?: (context?: IdGeneratorContext) => string;
  private _agentNetworkAppend = false;
  private filterIncompleteToolCalls: boolean;
  private logger?: IMastraLogger;
  private responseMessageSplits = new Map<string, string>();

  private toAIV5UIMessages(messages: MastraDBMessage[], options?: { transformToolPayloads?: boolean }) {
    return mergeSignalDataParts(messages.map(message => AIV5Adapter.toUIMessage(message, options)));
  }

  private toAIV4UIMessages(messages: MastraDBMessage[], options?: { transformToolPayloads?: boolean }) {
    return mergeSignalDataParts(messages.map(message => AIV4Adapter.toUIMessage(message, options)));
  }

  private toAIV6UIMessages(messages: MastraDBMessage[]) {
    return mergeSignalDataParts(messages.map(AIV6Adapter.toUIMessage));
  }

  // Event recording for observability
  private isRecording = false;
  private spanRecordings = new Map<AnySpan, ReturnType<MessageList['getRecordedEvents']>>();
  private recordedEvents: Array<{
    type: 'add' | 'addSystem' | 'removeByIds' | 'clear';
    source?: MessageSource;
    count?: number;
    ids?: string[];
    text?: string;
    tag?: string;
    message?: CoreMessageV4;
  }> = [];

  constructor({
    threadId,
    resourceId,
    generateMessageId,
    logger,
    filterIncompleteToolCalls,
    // @ts-expect-error Flag for agent network messages
    _agentNetworkAppend,
  }: {
    threadId?: string;
    resourceId?: string;
    generateMessageId?: (context?: IdGeneratorContext) => string;
    logger?: IMastraLogger;
    filterIncompleteToolCalls?: boolean;
  } = {}) {
    if (threadId) {
      this.memoryInfo = { threadId, resourceId };
    }
    this.generateMessageId = generateMessageId;
    this.logger = logger;
    this.filterIncompleteToolCalls = filterIncompleteToolCalls ?? true;
    this._agentNetworkAppend = _agentNetworkAppend || false;
  }

  /**
   * Start recording mutations to the MessageList for observability/tracing.
   * A span scopes recording to that async context, allowing parallel processors.
   */
  public startRecording(span?: AnySpan): void {
    if (span) {
      this.spanRecordings.set(span, []);
      return;
    }
    this.isRecording = true;
    this.recordedEvents = [];
  }

  public hasRecordedEvents(): boolean {
    return this.recordedEvents.length > 0;
  }

  public getRecordedEvents(): Array<{
    type: 'add' | 'addSystem' | 'removeByIds' | 'clear';
    source?: MessageSource;
    count?: number;
    ids?: string[];
    text?: string;
    tag?: string;
    message?: CoreMessageV4;
  }> {
    const events = [...this.recordedEvents];
    return events;
  }

  /**
   * Stop recording and return the list of recorded events
   */
  public stopRecording(span?: AnySpan): Array<{
    type: 'add' | 'addSystem' | 'removeByIds' | 'clear';
    source?: MessageSource;
    count?: number;
    ids?: string[];
    text?: string;
    tag?: string;
    message?: CoreMessageV4;
  }> {
    if (span) {
      const events = this.spanRecordings.get(span) ?? [];
      this.spanRecordings.delete(span);
      return events;
    }
    this.isRecording = false;
    const events = this.getRecordedEvents();
    this.recordedEvents = [];
    return events;
  }

  private recordMutation(event: ReturnType<MessageList['getRecordedEvents']>[number]): void {
    // Child operations belong to the nearest processor recording. Parallel
    // processors share the list, but have separate async span contexts.
    if (this.spanRecordings.size > 0) {
      let span = resolveCurrentSpan();
      while (span) {
        const events = this.spanRecordings.get(span);
        if (events) {
          events.push(event);
          return;
        }
        span = span.parent;
      }
    }
    if (this.isRecording) this.recordedEvents.push(event);
  }

  public addSignal(signal: CreatedAgentSignal, options?: { source?: MessageSource }): CreatedAgentSignal {
    return this.addSignalAt(signal, options?.source ?? 'input');
  }

  /**
   * Adds the signals a run takes before a model request. A user message that was sent before input the model has
   * not answered yet goes before that input instead of after it: two replicas can each hold a message queued for
   * one thread, and the replica that starts the next turn starts it with its own, whichever was sent first.
   * Each takes a millisecond between that input and the message before it. When those milliseconds are too few
   * for all of them, none moves: placing only some would put the latest of them first. Every other signal is
   * added as `addSignal` adds it. Returns the transcript signals in the order given.
   * @internal
   */
  public addSignalsInSendOrder(signals: CreatedAgentSignal[]): CreatedAgentSignal[] {
    const sentBefore = new Map<number, Array<{ index: number; acceptedAt: number }>>();
    signals.forEach((signal, index) => {
      const input = this.laterUnansweredInputIndex(signal);
      if (input === undefined) return;
      const group = sentBefore.get(input) ?? [];
      group.push({ index, acceptedAt: signal.acceptedAt!.getTime() });
      sentBefore.set(input, group);
    });
    const placedAt = new Map<number, Date>();
    for (const [input, group] of sentBefore) {
      const time = this.messages[input]!.createdAt.getTime();
      const previous = this.messages[input - 1]?.createdAt.getTime();
      // Input that may already be saved is never moved to make room.
      if (previous !== undefined && time - previous <= group.length) {
        return signals.map(signal => this.addSignalAt(signal, 'input'));
      }
      // The latest sent is closest to the input; two sent in one millisecond keep the order they arrived in.
      group
        .sort((a, b) => b.acceptedAt - a.acceptedAt || b.index - a.index)
        .forEach(({ index }, position) => placedAt.set(index, new Date(time - 1 - position)));
    }
    return signals.map((signal, index) => this.addSignalAt(signal, 'input', placedAt.get(index)));
  }

  /**
   * Where the earliest input sent after a user message is in the list, among the input the model has not answered
   * yet. `undefined` when there is none, so the message keeps its arrival order.
   */
  private laterUnansweredInputIndex(signal: CreatedAgentSignal): number | undefined {
    if (signal.type !== 'user' || signal.transient || !signal.acceptedAt) return undefined;
    if (!this.getMessageIndex().sorted) this.sortMessages();
    const acceptedAt = signal.acceptedAt.getTime();
    let later: number | undefined;
    for (let index = this.messages.length - 1; index >= 0; index--) {
      const message = this.messages[index]!;
      // What the model answered, or read in an earlier turn, keeps its place.
      if (message.role === 'assistant' || this.memoryMessages.has(message)) break;
      if (message.role !== 'signal' || !isUserAuthoredMessage(message)) continue;
      const accepted = (message.content.metadata?.signal as { acceptedAt?: unknown } | undefined)?.acceptedAt;
      if (typeof accepted === 'string' && Date.parse(accepted) > acceptedAt) later = index;
    }
    return later;
  }

  private addSignalAt(signal: CreatedAgentSignal, source: MessageSource, placedAt?: Date): CreatedAgentSignal {
    // A signal that names the message it precedes (e.g. memory's temporal-gap reminder)
    // sorts just before that message instead of being stamped at arrival time.
    const precedesMessageId = signal.metadata?.precedesMessageId;
    const precededMessage = typeof precedesMessageId === 'string' ? this.getMessageById(precedesMessageId) : undefined;
    const createdAt = precededMessage
      ? new Date(precededMessage.createdAt.getTime() - 1)
      : (placedAt ?? this.generateCreatedAt(source, new Date()));
    const acceptedAt = signal.acceptedAt ?? signal.createdAt;
    const signalInput = {
      id: signal.id,
      tagName: signal.tagName,
      contents: signal.contents,
      attributes: signal.attributes,
      metadata: signal.metadata,
      author: signal.author,
      providerOptions: signal.providerOptions,
      createdAt,
      acceptedAt,
      queuedRunId: signal.queuedRunId,
    };
    const signalForTranscript =
      signal.type === 'state'
        ? createSignal({ ...signalInput, type: signal.type })
        : createSignal({ ...signalInput, type: signal.type, transient: signal.transient });

    const dbMessage = signalForTranscript.toDBMessage(this.memoryInfo ?? undefined);
    // Transient signals are delivery-only: when the same logical signal is re-sent within a
    // turn (e.g. from processInputStep, which runs once per model call), drop the previous
    // in-memory copy so the prompt keeps a single fresh copy near the latest message instead
    // of accumulating one copy per step. Matching is by signal id, or — for the documented
    // no-id pattern where each re-send mints a fresh UUID — by (type, tagName, contents).
    if (signalForTranscript.type !== 'state' && signalForTranscript.transient) {
      this.removeMatchingTransientSignals(dbMessage);
    }
    this.addOne(dbMessage, source);
    return signalForTranscript;
  }

  private removeMatchingTransientSignals(incoming: MastraDBMessage): void {
    const incomingMeta = incoming.content.metadata?.signal as
      | { id?: string; type?: string; tagName?: string }
      | undefined;
    // The stored copy's parts gain bookkeeping fields (e.g. a per-part `createdAt` stamp)
    // during conversion, so compare contents with those stripped.
    const serializeParts = (parts: MastraDBMessage['content']['parts']) =>
      JSON.stringify(parts.map(part => ({ ...part, createdAt: undefined })));
    const incomingParts = serializeParts(incoming.content.parts);

    for (let i = this.messages.length - 1; i >= 0; i--) {
      const existing = this.messages[i]!;
      if (!isTransientSignalMessage(existing)) continue;

      const existingMeta = existing.content.metadata?.signal as
        | { id?: string; type?: string; tagName?: string }
        | undefined;

      const sameId = existing.id === incoming.id;
      const sameLogicalSignal =
        !!incomingMeta &&
        !!existingMeta &&
        existingMeta.type === incomingMeta.type &&
        existingMeta.tagName === incomingMeta.tagName &&
        serializeParts(existing.content.parts) === incomingParts;

      if (sameId || sameLogicalSignal) {
        this.messages.splice(i, 1);
        this.stateManager.removeMessage(existing);
      }
    }
  }

  public add(messages: MessageListInput, messageSource: MessageSource, options: MessageListAddOptions = {}) {
    if (messageSource === `user`) messageSource = `input`;

    if (!messages) return this;
    const messageArray = Array.isArray(messages) ? messages : [messages];

    // Record event if recording is enabled
    this.recordMutation({
      type: 'add',
      source: messageSource,
      count: messageArray.length,
    });

    for (const message of messageArray) {
      if (isCreatedAgentSignal(message) && messageSource === 'input') {
        this.addSignal(message, { source: messageSource });
        continue;
      }

      const messageInput = isCreatedAgentSignal(message)
        ? message.toDBMessage(this.memoryInfo ?? undefined)
        : typeof message === `string`
          ? {
              role: 'user' as const,
              content: message,
            }
          : message;

      if (Array.isArray(messageInput)) {
        for (const nestedMessage of messageInput) {
          this.addOne(
            typeof nestedMessage === `string`
              ? {
                  role: 'user',
                  content: nestedMessage,
                }
              : nestedMessage,
            messageSource,
            options,
          );
        }
        continue;
      }

      this.addOne(
        typeof messageInput === `string`
          ? {
              role: 'user',
              content: messageInput,
            }
          : messageInput,
        messageSource,
        options,
      );
    }
    this.moveLiveMessagesPastStoredTies();
    return this;
  }

  public serialize(): SerializedMessageListState {
    const state = this.stateManager.serializeAll({
      messages: this.messages,
      systemMessages: this.systemMessages,
      taggedSystemMessages: this.taggedSystemMessages,
      memoryInfo: this.memoryInfo,
      agentNetworkAppend: this._agentNetworkAppend,
    });
    const lastStepBoundary = this.#locateLastStepBoundary();
    const prunedResponseMessageIds = this.#getPrunedResponseMessageIds();
    return {
      ...state,
      ...(lastStepBoundary ? { lastStepBoundary } : {}),
      ...(prunedResponseMessageIds.length > 0 ? { prunedResponseMessageIds } : {}),
      ...(this.#embeddedMessages.size > 0 ? { embeddedMessages: Object.fromEntries(this.#embeddedMessages) } : {}),
      ...(this.responseMessageSplits.size > 0
        ? { responseMessageSplits: Object.fromEntries(this.responseMessageSplits) }
        : {}),
    };
  }

  /**
   * The run's record of messages already written to the semantic recall index, as
   * message id -> hash of the embedded text. Returned live: embedding writers add to it after a
   * successful write and skip messages recorded with the same text.
   *
   * @internal
   */
  public getEmbeddedMessages(): Map<string, string> {
    return this.#embeddedMessages;
  }

  /** @internal */
  public setClientToolModelOutput(toolCallId: string, output: ClientToolModelOutput): void {
    this.#clientToolModelOutputs.set(toolCallId, output);
  }

  /**
   * Custom serialization for tracing/observability spans.
   * Returns a clean representation with just the essential data,
   * excluding internal state tracking, methods, and implementation details.
   *
   * This is automatically called by the span serialization system when
   * a MessageList instance appears in span input/output/attributes.
   */
  public serializeForSpan(): {
    messages: Array<{ role: string; content: unknown }>;
    systemMessages: Array<{ role: string; content: unknown; tag?: string }>;
  } {
    const coreMessages = this.all.aiV4.core();

    return {
      messages: coreMessages.map(msg => ({
        role: msg.role,
        content: msg.content,
      })),
      systemMessages: [
        // Untagged first (base instructions)
        ...this.systemMessages.map(m => ({ role: m.role, content: m.content })),
        // Tagged after (contextual additions)
        ...Object.entries(this.taggedSystemMessages).flatMap(([tag, msgs]) =>
          msgs.map(m => ({ role: m.role, content: m.content, tag })),
        ),
      ],
    };
  }

  public deserialize(state: SerializedMessageListState) {
    const data = this.stateManager.deserializeAll(state);
    this.messages = data.messages;
    this.systemMessages = data.systemMessages;
    this.taggedSystemMessages = data.taggedSystemMessages;
    this.memoryInfo = data.memoryInfo;
    this._agentNetworkAppend = data.agentNetworkAppend;
    this.responseMessageSplits = new Map(Object.entries(state.responseMessageSplits ?? {}));
    for (const message of this.messages) {
      this.updateLastCreatedAt(message);
    }
    this.#prunedResponseMessages = new Map((state.prunedResponseMessageIds ?? []).map(id => [id, undefined]));
    // Merged instead of replaced: durable runs restore older snapshots onto the live list at
    // finalize, and the live list can hold entries the snapshot lacks (the input save writes
    // them before the workflow starts). An entry only skips a message whose text still matches
    // its hash, so keeping an older entry can at most cause one extra embedding.
    for (const [messageId, textHash] of Object.entries(state.embeddedMessages ?? {})) {
      this.#embeddedMessages.set(messageId, textHash);
    }
    this.#lastStepBoundary = undefined;
    if (state.lastStepBoundary) {
      const { messageId, partIndex } = state.lastStepBoundary;
      const parts = this.messages.find(m => m.id === messageId)?.content.parts;
      const part = parts?.[partIndex];
      if (parts && part?.type === 'step-start') {
        this.#rememberBoundaryFingerprint(messageId, parts, part);
        this.#lastStepBoundary = part;
      }
    }
    return this;
  }

  /** @internal */
  public clone(): MessageList {
    const clone = new MessageList({
      generateMessageId: this.generateMessageId,
      logger: this.logger,
      filterIncompleteToolCalls: this.filterIncompleteToolCalls,
    }).deserialize(this.serialize());
    for (const id of this.#messagesToResave) clone.#messagesToResave.add(id);
    return clone;
  }

  /**
   * Return the transcript view that persistence-oriented output processors should store.
   * During final output processing, the current loop iteration may temporarily be exposed as a separate response
   * message so processors can transform it independently. This method coalesces that temporary split while preserving
   * the original response identity and order.
   */
  public cloneForPersistence(): MessageList {
    if (this.responseMessageSplits.size === 0) return this;

    const clone = this.clone();
    for (const [currentMessageId, earlierMessageId] of this.responseMessageSplits) {
      clone.coalesceSplitResponseMessages(earlierMessageId, currentMessageId);
    }
    return clone;
  }

  /**
   * Suspended tool calls are dropped from the prompt by default. When the caller opts out
   * they stay visible, but they are still paired with a pending result — providers reject a
   * tool call that has no result regardless of what the caller prefers.
   */
  private get promptConversionMode(): ToolCallConversionMode {
    return this.filterIncompleteToolCalls ? 'prompt' : 'prompt-with-suspended';
  }

  /**
   * Whether tool calls without a result are dropped from the prompt (the default) rather than
   * paired with a pending placeholder result. Lets prompt-shape-aware processors reason about
   * what a trailing assistant message will look like once converted.
   */
  get dropsIncompleteToolCalls(): boolean {
    return this.filterIncompleteToolCalls;
  }

  private getMessagesForModelPrompt(): MastraDBMessage[] {
    return this.messages.flatMap(message => {
      if ((message.role as string) === 'signal') {
        return this.convertSignalForModelPrompt(message);
      }
      // Stored text stays as written. Turn tags are escaped only on the copy the model reads.
      return [sealUserTurnMessage(message)];
    });
  }

  private convertSignalForModelPrompt(message: MastraDBMessage): MastraDBMessage[] {
    // Model providers only understand normal prompt messages, so project the signal into
    // its LLM-facing UserModelMessage. Preserve the original id/createdAt so MessageList's
    // timestamp/ordering bookkeeping stays anchored to the persisted signal row.
    const signalMessage = mastraDBMessageToSignal(message).toLLMMessage();
    const createdAt = message.createdAt;
    const promptMessage = {
      ...signalMessage,
      id: message.id,
      metadata: { createdAt },
    };

    // Signals never carry an authored turn, so every turn tag in their text is escaped.
    return [
      sealUserTurnMessage(
        convertInputToMastraDBMessage(promptMessage as MessageInput, 'input', {
          memoryInfo: this.memoryInfo,
          newMessageId: () => message.id,
          generateCreatedAt: (_messageSource, start) => {
            if (start instanceof Date) return start;
            if (typeof start === 'string' || typeof start === 'number') return new Date(start);
            return createdAt;
          },
          dbMessages: this.messages,
        }),
      ),
    ];
  }

  public makeMessageSourceChecker(): {
    memory: Set<string>;
    input: Set<string>;
    output: Set<string>;
    context: Set<string>;
    getSource: (message: MastraDBMessage) => MessageSource | null;
  } {
    const checker = this.stateManager.createSourceChecker();
    startProcessorCall(this, checker, this.messages);
    return checker;
  }

  /**
   * Ids of every message that entered this list from memory or as input, including messages
   * later promoted to the response or replaced by a copy with the same id.
   */
  public getRememberedAndInputMessageIds(): Set<string> {
    return new Set([...this.memoryMessagesPersisted, ...this.newUserMessagesPersisted].map(message => message.id));
  }

  public getLatestUserContent(): string | null {
    const currentUserMessages = this.all.core().filter(m => m.role === 'user');
    const content = currentUserMessages.at(-1)?.content;
    if (!content) return null;
    return coreContentToString(content);
  }

  public get get() {
    return {
      all: this.all,
      remembered: this.remembered,
      input: this.input,
      response: this.response,
    };
  }
  public get getPersisted() {
    return {
      remembered: this.rememberedPersisted,
      input: this.inputPersisted,
      taggedSystemMessages: this.taggedSystemMessages,
      response: this.responsePersisted,
    };
  }

  public get clear() {
    return {
      all: {
        db: (): MastraDBMessage[] => {
          const allMessages = [...this.messages];
          this.messages = [];
          this.stateManager.clearAll();
          if (allMessages.length > 0) {
            this.recordMutation({
              type: 'clear',
              count: allMessages.length,
            });
          }
          return allMessages;
        },
      },
      input: {
        db: (): MastraDBMessage[] => {
          const userMessages = this.messages.filter(m => this.stateManager.isUserMessage(m));
          this.messages = this.messages.filter(m => !this.stateManager.isUserMessage(m));
          this.stateManager.clearUserMessages();
          if (userMessages.length > 0) {
            this.recordMutation({
              type: 'clear',
              source: 'input',
              count: userMessages.length,
            });
          }
          return userMessages;
        },
      },
      response: {
        db: () => {
          const responseMessages = this.messages.filter(m => this.stateManager.isResponseMessage(m));
          this.messages = this.messages.filter(m => !this.stateManager.isResponseMessage(m));
          this.stateManager.clearResponseMessages();
          if (responseMessages.length > 0) {
            this.recordMutation({
              type: 'clear',
              source: 'response',
              count: responseMessages.length,
            });
          }
          return responseMessages;
        },
      },
    };
  }

  /**
   * Remove messages by ID
   * @param ids - Array of message IDs to remove
   * @param options.pruned - The messages are only being dropped from the live context (e.g. after
   *   observational memory has observed them). Response messages removed this way stay part of the
   *   run's response reported by getRunResponseMessages().
   * @returns Array of removed messages
   */
  public removeByIds(ids: string[], options?: { pruned?: boolean }): MastraDBMessage[] {
    const idsSet = new Set(ids);
    const removed: MastraDBMessage[] = [];
    const persistedResponse = this.newResponseMessagesPersisted;
    this.messages = this.messages.filter(m => {
      if (idsSet.has(m.id)) {
        removed.push(m);
        if (options?.pruned && persistedResponse.has(m)) {
          this.#prunedResponseMessages.set(m.id, m);
        } else if (!options?.pruned) {
          this.#prunedResponseMessages.delete(m.id);
        }
        this.stateManager.removeMessage(m);
        return false;
      }
      return true;
    });
    if (removed.length > 0) {
      this.recordMutation({
        type: 'removeByIds',
        ids,
        count: removed.length,
      });
    }
    return removed;
  }

  /**
   * Split an accumulated response message so result processors can transform the current loop iteration independently.
   * The original id stays with the earlier, potentially persisted parts so storage and client updates keep resolving
   * the same row while processors work with the current iteration under a temporary id.
   * @internal
   */
  public splitResponseMessageAtPartOffset(
    messageId: string,
    partOffset: number,
  ): { earlierMessageId: string; currentMessageId: string } | undefined {
    const messageIndex = this.messages.findIndex(message => message.id === messageId);
    const message = this.messages[messageIndex];
    const parts = message?.content.parts;
    if (
      !message ||
      !this.stateManager.isResponseMessage(message) ||
      !parts ||
      partOffset <= 0 ||
      partOffset >= parts.length
    ) {
      return undefined;
    }

    const contentForParts = (selectedParts: MastraMessagePart[]): MastraDBMessage['content'] => {
      const content = { ...message.content, parts: selectedParts };
      if (typeof content.content === 'string') {
        content.content = selectedParts.reduce((text, part) => (part.type === 'text' ? part.text : text), '');
      }
      if (Array.isArray(content.toolInvocations)) {
        const toolCallIds = new Set(
          selectedParts.flatMap(part =>
            part.type === 'tool-invocation' && part.toolInvocation ? [part.toolInvocation.toolCallId] : [],
          ),
        );
        content.toolInvocations = content.toolInvocations.filter(invocation => toolCallIds.has(invocation.toolCallId));
      }
      return content;
    };

    const earlierMessageId = messageId;
    const currentMessageId = this.newMessageId(message.role);
    const currentMessage: MastraDBMessage = {
      ...message,
      id: currentMessageId,
      content: contentForParts(parts.slice(partOffset)),
    };
    message.content = contentForParts(parts.slice(0, partOffset));
    this.messages.splice(messageIndex, 1, message, currentMessage);

    const prunedResponseMessages = this.#prunedResponseMessages;
    const state = this.serialize();
    for (const key of ['newResponseMessages', 'newResponseMessagesPersisted'] as const) {
      state[key] = state[key].flatMap(id => (id === messageId ? [earlierMessageId, currentMessageId] : [id]));
    }
    this.deserialize(state);
    for (const [id, message] of this.#prunedResponseMessages) {
      if (message === undefined) this.#prunedResponseMessages.set(id, prunedResponseMessages.get(id));
    }
    this.responseMessageSplits.set(currentMessageId, earlierMessageId);

    return { earlierMessageId, currentMessageId };
  }

  /**
   * Restore a split processor view to the accumulated response shape used for persistence.
   * The original response id belongs to the earlier iteration and remains stable unless the
   * processor removes that half, in which case the current survivor inherits it.
   * @internal
   */
  public coalesceSplitResponseMessages(earlierMessageId: string, currentMessageId: string): void {
    this.responseMessageSplits.delete(currentMessageId);
    const earlierIndex = this.messages.findIndex(message => message.id === earlierMessageId);
    const currentIndex = this.messages.findIndex(message => message.id === currentMessageId);
    const earlierMessage = this.messages[earlierIndex];
    const currentMessage = this.messages[currentIndex];

    if (!earlierMessage) {
      if (currentMessage) currentMessage.id = earlierMessageId;
      return;
    }

    if (!currentMessage) return;

    const parts = [...(earlierMessage.content.parts ?? []), ...(currentMessage.content.parts ?? [])];
    const content = {
      ...earlierMessage.content,
      ...currentMessage.content,
      parts,
    };
    if (typeof earlierMessage.content.content === 'string' || typeof currentMessage.content.content === 'string') {
      content.content = parts.reduce((text, part) => (part.type === 'text' ? part.text : text), '');
    }
    if (
      Array.isArray(earlierMessage.content.toolInvocations) ||
      Array.isArray(currentMessage.content.toolInvocations)
    ) {
      const invocations = [
        ...(earlierMessage.content.toolInvocations ?? []),
        ...(currentMessage.content.toolInvocations ?? []),
      ];
      const toolCallIds = new Set(
        parts.flatMap(part =>
          part.type === 'tool-invocation' && part.toolInvocation ? [part.toolInvocation.toolCallId] : [],
        ),
      );
      content.toolInvocations = invocations.filter(
        (invocation, index) =>
          toolCallIds.has(invocation.toolCallId) &&
          invocations.findIndex(candidate => candidate.toolCallId === invocation.toolCallId) === index,
      );
    }

    earlierMessage.content = content;
    this.messages.splice(Math.max(earlierIndex, currentIndex), 1);
    this.messages.splice(Math.min(earlierIndex, currentIndex), 1, earlierMessage);
    this.stateManager.removeMessage(currentMessage);
  }

  /**
   * Roll a response message back to the boundary the caller's loop iteration opened, discarding
   * the parts produced by that step while keeping every earlier, completed step intact.
   *
   * Used by the processor-retry path: the rejected attempt must not survive into the next
   * prompt (PR #12799), but the accepted steps before it must. Removing the whole message
   * instead — as that path used to do — also destroyed the reasoning (`rs_…`) and
   * tool-invocation (`fc_…`) parts of accepted steps, leaving a persisted assistant message
   * with an OpenAI text `itemId` and no reasoning item to pair with it, which OpenAI rejects
   * with a non-retryable 400 on replay (issue #22291).
   *
   * The boundary must be the marker handed back by `openStepBoundary()`, not "the last
   * `step-start` in the message". Markers are also synthesized *within* a single response
   * whenever a tool call is followed by text, and nothing stored on the part says which writer
   * produced it, so the last marker is routinely an intra-response one. Anchoring on it splices
   * below the rejected step and leaves part of the rejected attempt behind — on a first
   * iteration, which opens no boundary at all, that is the whole bug: a rejected tool call
   * survives, unexecuted and still carrying its `fc_…` item id.
   *
   * Where no boundary can be located — a first iteration, which opens none; a sealed message; or
   * a marker `findBoundaryIndex` cannot resolve — the message is removed whole. That is not a
   * claim that no accepted step exists, only that this cannot tell where one ends, and it is the
   * pre-#12799 behaviour, so the fallback is never worse than the path it replaced.
   *
   * Mirrors: `content.content` and `content.toolInvocations` are re-derived below, because
   * `MessageMerger` keeps both in step with the parts as a turn streams. `content.reasoning`
   * and `content.experimental_attachments` are deliberately *not* touched: the merger never
   * writes them (they are set once when a DB message is built from model messages), so they
   * describe the first chunk of the message — which a rollback that keeps any parts has by
   * definition kept. `AIV5Adapter` only re-synthesizes a part from either field when no such
   * part survives, so there is nothing to resurrect today. If the merger is ever changed to
   * update them per step, as it does `content.content`, they will need the same treatment here.
   * `content.metadata.structuredOutput` is invalidated for the same reason `content.content` is
   * re-derived: it is written per step and a retry that emits no object never overwrites it.
   *
   * @param messageId - ID of the message to roll back
   * @param boundary - the marker returned by `openStepBoundary()` for the step being discarded
   * @returns true if a message was found and rolled back or removed
   */
  public rollbackToStepBoundary(messageId: string, boundary?: MastraStepStartPart): boolean {
    const message = this.messages.find(m => m.id === messageId);
    if (!message) return false;

    const parts = message.content?.parts;
    if (!parts) {
      this.removeByIds([messageId]);
      return true;
    }

    // Reference, then timestamp, then give up — see findBoundaryIndex.
    const boundaryIndex = boundary
      ? findBoundaryIndex(parts, boundary, messageId, this.#boundaryFingerprints.get(boundary))
      : -1;

    // Nowhere to splice: discard the message rather than guess which parts were accepted.
    if (boundaryIndex === -1) {
      this.removeByIds([messageId]);
      return true;
    }

    // Drop the marker itself along with the step it opened, so the next iteration's
    // openStepBoundary() writes a fresh marker for the retry rather than reusing the rejected one.
    this.#truncateParts(message, boundaryIndex);
    return true;
  }

  /**
   * Cut a message back to its first `length` parts, removing it when none remain, and keep the
   * mirrors `MessageMerger` maintains beside the parts in step with what survived.
   */
  #truncateParts(message: MastraDBMessage, length: number): void {
    const parts = message.content.parts;
    parts.splice(length);

    if (parts.length === 0) {
      this.removeByIds([message.id]);
      return;
    }

    // `content.toolInvocations` is the legacy AIV4 mirror of the tool-invocation parts, also
    // maintained by MessageMerger. convert-to-mastra-v1 treats any entry that is in the mirror
    // but not in `parts` as an *unprocessed* invocation and pushes it back into the prompt, so
    // leaving the rejected step's calls behind would resurrect exactly what the rollback dropped.
    if (Array.isArray(message.content.toolInvocations)) {
      const survivingCallIds = new Set(
        parts.flatMap(part =>
          part.type === 'tool-invocation' && part.toolInvocation ? [part.toolInvocation.toolCallId] : [],
        ),
      );
      message.content.toolInvocations = message.content.toolInvocations.filter(invocation =>
        survivingCallIds.has(invocation.toolCallId),
      );
    }

    // `content.content` mirrors the latest text part (see MessageMerger), and readers such as
    // AIV4Adapter prefer it over `parts` when it is non-empty. Re-derive it from what survived,
    // otherwise the rejected attempt's text outlives the rollback whenever the retry emits no
    // text of its own to overwrite it.
    if (typeof message.content.content === 'string') {
      let lastText = '';
      for (const part of parts) {
        if (part.type === 'text') lastText = part.text;
      }
      message.content.content = lastText;
    }

    // `content.metadata.structuredOutput` is written straight onto the merged message by the
    // execution step, before output processors get a chance to reject the step, and nothing
    // clears it when a retry emits no object of its own — so the rejected attempt's object would
    // otherwise outlive the rollback, still readable on the message. Invalidate rather than
    // restore: the write is in place, so an earlier accepted object is already overwritten
    // whenever the rejected step produced one of its own, and there is nothing to roll back to
    // when it did not. Other metadata is left alone; the keys
    // that are step-derived, such as the model identity, are rewritten by the retry itself.
    if (message.content.metadata) {
      delete message.content.metadata.structuredOutput;
    }

    // Ensure the mutated message is persisted.
    if (!this.stateManager.isResponseMessage(message)) {
      this.stateManager.removeMessage(message);
      this.stateManager.addToSource(message, 'response');
    }
  }

  /** Response parts per message as of the last completed step; undefined until a step completes. */
  #completedStepParts: Map<string, number> | undefined;
  /** Structured output per message as of the last completed step. */
  #completedStepStructuredOutput: Map<string, unknown> | undefined;

  /**
   * Record the response as it stands now as the end of a completed step. Called by the loop when a
   * step finishes, before the next one can add to the response.
   * @internal
   */
  public markStepCompleted(): void {
    this.#completedStepParts = new Map(
      this.get.response.db().map(message => [message.id, message.content.parts?.length ?? 0]),
    );
    this.#completedStepStructuredOutput = new Map(
      this.get.response
        .db()
        .flatMap(message =>
          message.content.metadata?.structuredOutput !== undefined
            ? [[message.id, message.content.metadata.structuredOutput] as const]
            : [],
        ),
    );
  }

  /**
   * A copy of this list holding the input and only the response of completed steps: the parts and
   * messages a step still in flight added since the last {@link markStepCompleted} are left out.
   * A step whose tool calls all have results (an aborted call records a notice) counts as completed
   * even though the loop never reached its step-finish, and is kept whole. When the step is cut,
   * or kept whole without the text it already streamed, `inFlightText` is added as its own assistant message,
   * returned as `inFlightMessageId` so the caller can run it through the step processors it never reached.
   * @internal
   */
  public cloneWithCompletedSteps(inFlightText = ''): { turn: MessageList; inFlightMessageId?: string } {
    const clone = this.clone();
    const addInFlightText = () => {
      clone.add({ role: 'assistant', content: [{ type: 'text', text: inFlightText }] }, 'response', { merge: false });
      return clone.get.response.db().at(-1)!.id;
    };
    const completed = this.#completedStepParts;
    const pending = clone.get.response
      .db()
      .flatMap(message => (message.content.parts ?? []).slice(completed?.get(message.id) ?? 0));
    const toolCalls = pending.filter(part => part.type === 'tool-invocation');
    if (toolCalls.length > 0 && toolCalls.every(part => isTerminalToolInvocationState(part.toolInvocation.state))) {
      // Recovered eager work commits only the tool call and its result; the text streamed since is not in the list yet.
      const keptText = pending.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('');
      if (inFlightText.trim().length > 0 && !keptText.includes(inFlightText.trim())) {
        return { turn: clone, inFlightMessageId: addInFlightText() };
      }
      return { turn: clone };
    }
    for (const message of clone.get.response.db()) {
      const length = completed?.get(message.id);
      if (length === undefined) clone.removeByIds([message.id]);
      else if ((message.content.parts?.length ?? 0) > length) {
        // clone() shares content with this list; truncating it in place would cut the live step too.
        message.content = {
          ...message.content,
          parts: [...message.content.parts],
          ...(message.content.metadata ? { metadata: { ...message.content.metadata } } : {}),
        };
        clone.#truncateParts(message, length);
        // #truncateParts drops structuredOutput for rollback; a completed step keeps the object it produced.
        const structuredOutput = this.#completedStepStructuredOutput?.get(message.id);
        if (structuredOutput !== undefined) {
          message.content.metadata = { ...message.content.metadata, structuredOutput };
        }
      }
    }
    if (inFlightText.trim().length > 0) return { turn: clone, inFlightMessageId: addInFlightText() };
    return { turn: clone };
  }

  private all = {
    db: (): MastraDBMessage[] => this.messages,
    v1: (): MastraMessageV1[] => convertToV1Messages(this.all.db()),

    aiV5: {
      model: (): AIV5Type.ModelMessage[] => {
        const promptMessages = this.getMessagesForModelPrompt();
        return convertAIV5UIToModelMessages(
          this.toAIV5UIMessages(promptMessages, { transformToolPayloads: false }),
          promptMessages,
        );
      },
      ui: (): AIV5Type.UIMessage[] => this.toAIV5UIMessages(this.all.db()),

      // Used when calling AI SDK streamText/generateText
      prompt: (): AIV5Type.ModelMessage[] => {
        const systemMessages = convertAIV4CoreToAIV5ModelMessages(
          [...this.systemMessages, ...Object.values(this.taggedSystemMessages).flat()],
          `system`,
          this.createAdapterContext(),
          this.messages,
        );
        const promptMessages = this.getMessagesForModelPrompt();
        const modelMessages = convertAIV5UIToModelMessages(
          this.toAIV5UIMessages(promptMessages, { transformToolPayloads: false }),
          promptMessages,
          this.promptConversionMode,
        );

        return [...systemMessages, ...modelMessages];
      },

      // Used for creating LLM prompt messages without AI SDK streamText/generateText
      llmPrompt: async (
        options: {
          downloadConcurrency?: number;
          downloadRetries?: number;
          supportedUrls?: Record<string, RegExp[]>;
          /**
           * Provider this prompt is being sent to. Lets conversion drop stored
           * provider-executed tool results a different provider produced.
           * @see https://github.com/mastra-ai/mastra/issues/23082
           */
          targetProvider?: string;
          /**
           * Replace user attachments that fail to download with a text placeholder
           * instead of failing the whole prompt, and record them as unavailable.
           */
          skipUnavailableAttachments?: boolean;
        } = {
          downloadConcurrency: 10,
          downloadRetries: 3,
        },
      ): Promise<LanguageModelV2Prompt> => {
        const promptMessages = this.getMessagesForModelPrompt().map(withUnavailableAttachmentPlaceholders);
        const modelMessages = convertAIV5UIToModelMessages(
          this.toAIV5UIMessages(promptMessages, { transformToolPayloads: false }),
          promptMessages,
          this.promptConversionMode,
        );

        const storedModelOutputs = new Map<string, unknown>();
        for (const dbMsg of this.messages) {
          if (dbMsg.content?.format !== 2 || !dbMsg.content.parts) continue;

          for (const part of dbMsg.content.parts) {
            if (
              part.type === 'tool-invocation' &&
              part.toolInvocation?.state === 'result' &&
              part.providerMetadata?.mastra &&
              typeof part.providerMetadata.mastra === 'object' &&
              Object.hasOwn(part.providerMetadata.mastra, 'modelOutput') &&
              // A nullish `modelOutput` means the tool's toModelOutput opted out of mapping,
              // so the raw result must be kept.
              (part.providerMetadata.mastra as Record<string, unknown>).modelOutput != null
            ) {
              storedModelOutputs.set(
                part.toolInvocation.toolCallId,
                (part.providerMetadata.mastra as Record<string, unknown>).modelOutput,
              );
            }
          }
        }

        if (storedModelOutputs.size > 0) {
          for (const modelMsg of modelMessages) {
            if (modelMsg.role !== 'tool' || !Array.isArray(modelMsg.content)) continue;

            for (let i = 0; i < modelMsg.content.length; i++) {
              const part = modelMsg.content[i]!;
              if (part.type === 'tool-result' && storedModelOutputs.has(part.toolCallId)) {
                // The stored modelOutput is substituted into `output` here. The
                // internal `mastra.modelOutput` marker stays on the part: input
                // processors read it to tell a toModelOutput-mapped result apart
                // from a raw fallback (see ToolCallFilter).
                //
                // Only a valid tool-result output is substituted. Threads stored
                // before core 1.81.0 can hold an untagged `{ error }` from a hook
                // block; that becomes error-text, and any other untagged object
                // keeps the raw-result output so the request stays valid (#33027).
                // The marker then must not claim the raw fallback was mapped.
                const repaired = repairStoredToolModelOutput(storedModelOutputs.get(part.toolCallId));
                const mastraOptions = part.providerOptions?.mastra;
                if (repaired !== undefined) {
                  modelMsg.content[i] = {
                    ...part,
                    output: repaired as any,
                    ...(mastraOptions
                      ? {
                          providerOptions: {
                            ...part.providerOptions,
                            mastra: { ...mastraOptions, modelOutput: repaired as any },
                          },
                        }
                      : {}),
                  };
                } else if (mastraOptions && Object.hasOwn(mastraOptions, 'modelOutput')) {
                  const { modelOutput: _rejected, ...restMastra } = mastraOptions;
                  const { mastra: _mastra, ...restOptions } = part.providerOptions!;
                  const providerOptions = Object.keys(restMastra).length
                    ? { ...restOptions, mastra: restMastra }
                    : restOptions;
                  const { providerOptions: _old, ...restPart } = part;
                  modelMsg.content[i] = {
                    ...restPart,
                    ...(Object.keys(providerOptions).length ? { providerOptions } : {}),
                  };
                }
              }
            }
          }
        }
        const systemMessages = convertAIV4CoreToAIV5ModelMessages(
          [...this.systemMessages, ...Object.values(this.taggedSystemMessages).flat()],
          `system`,
          this.createAdapterContext(),
          this.messages,
        );

        // Attachments that failed to download while building this prompt.
        const unavailableUrls = new Set<string>();
        const downloadedAssets = await downloadAssetsFromMessages({
          messages: modelMessages,
          downloadConcurrency: options?.downloadConcurrency,
          downloadRetries: options?.downloadRetries,
          supportedUrls: options?.supportedUrls,
          cache: this.assetDownloads,
          // Invalid inline content gets the placeholder below; don't try to decode it first.
          isUnavailable: url => url.startsWith('data:') && !isSendableFileData(url),
          onUnavailable: (url, error) => {
            const isDataUrl = url.startsWith('data:');
            // A network download failure goes to error processors and fallback models first.
            if (!isDataUrl && !options?.skipUnavailableAttachments) throw error;
            unavailableUrls.add(url);
            if (!isDataUrl) this.recordUnavailableAttachment(url);
            this.logger?.warn(`Skipping an attachment that could not be downloaded: ${error.message}`);
          },
        });

        let messages = [...systemMessages, ...modelMessages];

        // Check if any messages have image/file content that needs processing
        const hasImageOrFileContent = modelMessages.some(
          message =>
            (message.role === 'user' || message.role === 'assistant') &&
            typeof message.content !== 'string' &&
            message.content.some(part => part.type === 'image' || part.type === 'file'),
        );

        if (hasImageOrFileContent) {
          messages = messages.map(message => {
            if (message.role === 'user') {
              if (typeof message.content === 'string') {
                return {
                  role: 'user' as const,
                  content: [{ type: 'text' as const, text: message.content }],
                  providerOptions: message.providerOptions,
                } as AIV5Type.ModelMessage;
              }

              const convertedContent = message.content
                .map(part => {
                  if (part.type === 'image' || part.type === 'file') {
                    const assetUrl = getAssetUrl(part);
                    const data = part.type === 'image' ? part.image : part.data;
                    const unsendable = typeof data === 'string' && !isSendableFileData(data, part.mediaType);
                    if (unsendable) {
                      const shown = data.startsWith('data:')
                        ? `${data.slice(0, data.indexOf(',') + 1)}<${data.length} chars>`
                        : `${part.mediaType ?? part.type} <${data.length} chars>`;
                      this.logger?.warn(`Skipping an attachment that is not a URL or valid file content: ${shown}`);
                    }
                    if (unsendable || (assetUrl && unavailableUrls.has(assetUrl))) {
                      const name = (part.type === 'file' && part.filename) || part.mediaType || part.type;
                      return { type: 'text' as const, text: unavailableAttachmentPlaceholder(name) };
                    }
                    return convertImageFilePart(part, downloadedAssets);
                  }
                  return part;
                })
                .filter(part => part.type !== 'text' || part.text !== '');

              return {
                role: 'user' as const,
                content: convertedContent,
                providerOptions: message.providerOptions,
              } as AIV5Type.ModelMessage;
            }

            if (message.role === 'assistant' && typeof message.content !== 'string') {
              const convertedContent = message.content.map(part => {
                if (part.type === 'file') {
                  return convertImageFilePart(part, downloadedAssets);
                }
                return part;
              });

              return {
                ...message,
                content: convertedContent,
              };
            }

            return message;
          });
        }

        messages = dropCrossProviderExecutedParts(messages, this.messages, options.targetProvider, this.logger);
        messages = pruneOpenAICompactionHistory(messages, options.targetProvider);

        return messages
          .filter(message => message != null)
          .map(aiV5ModelMessageToV2PromptMessage)
          .filter(
            message => message.role === 'system' || typeof message.content === 'string' || message.content.length > 0,
          );
      },
    },
    aiV6: {
      ui: () => this.toAIV6UIMessages(this.all.db()),

      // Builds the v5 prompt, then converts it to the shape AI SDK v6 (spec 'v3')
      // providers require (tool-result `media` -> `image-data`/`file-data`).
      llmPrompt: async (options?: {
        downloadConcurrency?: number;
        downloadRetries?: number;
        supportedUrls?: Record<string, RegExp[]>;
        targetProvider?: string;
        skipUnavailableAttachments?: boolean;
      }): Promise<LanguageModelV2Prompt> => aiV5PromptToAIV6Prompt(await this.all.aiV5.llmPrompt(options)),
    },
    aiV7: {
      ui: () => this.toAIV6UIMessages(this.all.db()),

      // Builds the v5 prompt, then converts tool-result `media` parts to the
      // file content shape AI SDK v7 (spec 'v4') providers require.
      llmPrompt: async (options?: {
        downloadConcurrency?: number;
        downloadRetries?: number;
        supportedUrls?: Record<string, RegExp[]>;
        targetProvider?: string;
        skipUnavailableAttachments?: boolean;
      }): Promise<LanguageModelV2Prompt> => aiV5PromptToAIV7Prompt(await this.all.aiV5.llmPrompt(options)),
    },

    /* @deprecated use list.get.all.aiV4.prompt() instead */
    prompt: () => this.all.aiV4.prompt(),
    /* @deprecated use list.get.all.aiV4.ui() */
    ui: (): UIMessageWithMetadata[] => this.toAIV4UIMessages(this.all.db()),
    /* @deprecated use list.get.all.aiV4.core() */
    core: (): CoreMessageV4[] =>
      aiV4UIMessagesToAIV4CoreMessages(this.toAIV4UIMessages(this.all.db(), { transformToolPayloads: false })),
    aiV4: {
      ui: (): UIMessageWithMetadata[] => this.toAIV4UIMessages(this.all.db()),
      core: (): CoreMessageV4[] =>
        aiV4UIMessagesToAIV4CoreMessages(
          this.toAIV4UIMessages(this.getMessagesForModelPrompt(), { transformToolPayloads: false }),
        ),

      // Used when calling AI SDK streamText/generateText
      prompt: () => {
        const coreMessages = this.all.aiV4.core();
        return [...this.systemMessages, ...Object.values(this.taggedSystemMessages).flat(), ...coreMessages];
      },

      // Used for creating LLM prompt messages without AI SDK streamText/generateText
      llmPrompt: (): LanguageModelV1Prompt => {
        const coreMessages = this.all.aiV4.core();

        const systemMessages = [...this.systemMessages, ...Object.values(this.taggedSystemMessages).flat()];
        return [...systemMessages, ...coreMessages].map(aiV4CoreMessageToV1PromptMessage);
      },
    },
  };

  private remembered = {
    db: () => this.messages.filter(m => this.memoryMessages.has(m)),
    v1: () => convertToV1Messages(this.remembered.db()),

    aiV5: {
      model: () =>
        convertAIV5UIToModelMessages(
          this.toAIV5UIMessages(this.remembered.db(), { transformToolPayloads: false }),
          this.messages,
        ),
      ui: (): AIV5Type.UIMessage[] => this.toAIV5UIMessages(this.remembered.db()),
    },
    aiV6: {
      ui: () => this.toAIV6UIMessages(this.remembered.db()),
    },

    /* @deprecated use list.get.remembered.aiV4.ui() */
    ui: (): UIMessageWithMetadata[] => this.toAIV4UIMessages(this.remembered.db()),
    /* @deprecated use list.get.remembered.aiV4.core() */
    core: (): CoreMessageV4[] =>
      aiV4UIMessagesToAIV4CoreMessages(this.toAIV4UIMessages(this.remembered.db(), { transformToolPayloads: false })),
    aiV4: {
      ui: (): UIMessageWithMetadata[] => this.toAIV4UIMessages(this.remembered.db()),
      core: (): CoreMessageV4[] =>
        aiV4UIMessagesToAIV4CoreMessages(this.toAIV4UIMessages(this.remembered.db(), { transformToolPayloads: false })),
    },
  };
  private rememberedPersisted = {
    db: () => this.all.db().filter(m => this.memoryMessagesPersisted.has(m)),
    v1: () => convertToV1Messages(this.rememberedPersisted.db()),

    aiV5: {
      model: () =>
        convertAIV5UIToModelMessages(
          this.toAIV5UIMessages(this.rememberedPersisted.db(), { transformToolPayloads: false }),
          this.messages,
        ),
      ui: (): AIV5Type.UIMessage[] => this.toAIV5UIMessages(this.rememberedPersisted.db()),
    },
    aiV6: {
      ui: () => this.toAIV6UIMessages(this.rememberedPersisted.db()),
    },

    /* @deprecated use list.getPersisted.remembered.aiV4.ui() */
    ui: () => this.toAIV4UIMessages(this.rememberedPersisted.db()),
    /* @deprecated use list.getPersisted.remembered.aiV4.core() */
    core: () =>
      aiV4UIMessagesToAIV4CoreMessages(
        this.toAIV4UIMessages(this.rememberedPersisted.db(), { transformToolPayloads: false }),
      ),
    aiV4: {
      ui: (): UIMessageWithMetadata[] => this.toAIV4UIMessages(this.rememberedPersisted.db()),
      core: (): CoreMessageV4[] =>
        aiV4UIMessagesToAIV4CoreMessages(
          this.toAIV4UIMessages(this.rememberedPersisted.db(), { transformToolPayloads: false }),
        ),
    },
  };

  private input = {
    db: () => this.messages.filter(m => this.newUserMessages.has(m)),
    v1: () => convertToV1Messages(this.input.db()),

    aiV5: {
      model: () =>
        convertAIV5UIToModelMessages(
          this.toAIV5UIMessages(this.input.db(), { transformToolPayloads: false }),
          this.messages,
        ),
      ui: (): AIV5Type.UIMessage[] => this.toAIV5UIMessages(this.input.db()),
    },
    aiV6: {
      ui: () => this.toAIV6UIMessages(this.input.db()),
    },

    /* @deprecated use list.get.input.aiV4.ui() instead */
    ui: () => this.toAIV4UIMessages(this.input.db()),
    /* @deprecated use list.get.core.aiV4.ui() instead */
    core: () =>
      aiV4UIMessagesToAIV4CoreMessages(this.toAIV4UIMessages(this.input.db(), { transformToolPayloads: false })),
    aiV4: {
      ui: (): UIMessageWithMetadata[] => this.toAIV4UIMessages(this.input.db()),
      core: (): CoreMessageV4[] =>
        aiV4UIMessagesToAIV4CoreMessages(this.toAIV4UIMessages(this.input.db(), { transformToolPayloads: false })),
    },
  };
  private inputPersisted = {
    db: (): MastraDBMessage[] => this.messages.filter(m => this.newUserMessagesPersisted.has(m)),
    v1: (): MastraMessageV1[] => convertToV1Messages(this.inputPersisted.db()),

    aiV5: {
      model: () =>
        convertAIV5UIToModelMessages(
          this.toAIV5UIMessages(this.inputPersisted.db(), { transformToolPayloads: false }),
          this.messages,
        ),
      ui: (): AIV5Type.UIMessage[] => this.toAIV5UIMessages(this.inputPersisted.db()),
    },
    aiV6: {
      ui: () => this.toAIV6UIMessages(this.inputPersisted.db()),
    },

    /* @deprecated use list.getPersisted.input.aiV4.ui() */
    ui: (): UIMessageWithMetadata[] => this.toAIV4UIMessages(this.inputPersisted.db()),
    /* @deprecated use list.getPersisted.input.aiV4.core() */
    core: () =>
      aiV4UIMessagesToAIV4CoreMessages(
        this.toAIV4UIMessages(this.inputPersisted.db(), { transformToolPayloads: false }),
      ),
    aiV4: {
      ui: (): UIMessageWithMetadata[] => this.toAIV4UIMessages(this.inputPersisted.db()),
      core: (): CoreMessageV4[] =>
        aiV4UIMessagesToAIV4CoreMessages(
          this.toAIV4UIMessages(this.inputPersisted.db(), { transformToolPayloads: false }),
        ),
    },
  };

  private response = {
    db: (): MastraDBMessage[] => this.messages.filter(m => this.newResponseMessages.has(m)),
    v1: (): MastraMessageV1[] => convertToV1Messages(this.response.db()),

    aiV5: {
      ui: (): AIV5Type.UIMessage[] => this.toAIV5UIMessages(this.response.db()),
      model: (): AIV5ResponseMessage[] =>
        convertAIV5UIToModelMessages(
          this.toAIV5UIMessages(this.response.db(), { transformToolPayloads: false }),
          this.messages,
        ).filter(m => m.role === `tool` || m.role === `assistant`),
      modelContent: (stepNumber?: number, stepToolCallIds?: string[]): AIV5Type.StepResult<any>['content'] => {
        if (typeof stepNumber === 'number') {
          // Delegate to StepContentExtractor for step-specific content extraction
          return StepContentExtractor.extractStepContent(
            this.response.aiV5.ui(),
            stepNumber,
            this.response.aiV5.stepContent,
            stepToolCallIds,
          );
        }

        return this.response.aiV5.model().map(this.response.aiV5.stepContent).flat();
      },
      stepContent: (message?: AIV5Type.ModelMessage): AIV5Type.StepResult<any>['content'] => {
        // Delegate to StepContentExtractor for content conversion
        return StepContentExtractor.convertToStepContent(message, this.messages, () =>
          this.response.aiV5.model().at(-1),
        );
      },
    },
    aiV6: {
      ui: () => this.toAIV6UIMessages(this.response.db()),
    },

    aiV4: {
      ui: (): UIMessageWithMetadata[] => this.toAIV4UIMessages(this.response.db()),
      core: (): CoreMessageV4[] =>
        aiV4UIMessagesToAIV4CoreMessages(this.toAIV4UIMessages(this.response.db(), { transformToolPayloads: false })),
    },
  };
  /** Ids of pruned response messages that are not (again) tracked as response messages in the live list. */
  #getPrunedResponseMessageIds(): string[] {
    if (this.#prunedResponseMessages.size === 0) return [];
    const liveResponseIds = new Set(this.responsePersisted.db().map(message => message.id));
    return Array.from(this.#prunedResponseMessages.keys()).filter(id => !liveResponseIds.has(id));
  }

  /**
   * Every response message this run produced, in order, including messages that were later pruned
   * from the live context (see removeByIds' `pruned` option). Use this to evaluate the whole run,
   * e.g. for scoring; use getPersisted.response for what is still in the list.
   *
   * A list restored from serialized state only knows pruned messages by id; `loadStoredMessages`
   * loads them from memory, where they were saved before being pruned. Pruned messages it cannot
   * load are left out.
   */
  public async getRunResponseMessages(loadStoredMessages?: StoredMessageLoader): Promise<MastraDBMessage[]> {
    const live = this.responsePersisted.db();
    const prunedIds = this.#getPrunedResponseMessageIds();
    if (prunedIds.length === 0) return live;

    const pruned: MastraDBMessage[] = [];
    const missingIds: string[] = [];
    for (const id of prunedIds) {
      const message = this.#prunedResponseMessages.get(id);
      if (message) pruned.push(message);
      else missingIds.push(id);
    }
    if (missingIds.length > 0 && loadStoredMessages) {
      const missing = new Set(missingIds);
      const stored = (await loadStoredMessages(missingIds)) ?? [];
      pruned.push(...stored.filter(message => missing.has(message.id)));
    }
    return [...pruned, ...live].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  }

  private responsePersisted = {
    db: (): MastraDBMessage[] => this.messages.filter(m => this.newResponseMessagesPersisted.has(m)),

    aiV5: {
      model: () =>
        convertAIV5UIToModelMessages(
          this.toAIV5UIMessages(this.responsePersisted.db(), { transformToolPayloads: false }),
          this.messages,
        ),
      ui: (): AIV5Type.UIMessage[] => this.toAIV5UIMessages(this.responsePersisted.db()),
    },
    aiV6: {
      ui: () => this.toAIV6UIMessages(this.responsePersisted.db()),
    },

    /* @deprecated use list.getPersisted.response.aiV4.ui() */
    ui: (): UIMessageWithMetadata[] => this.toAIV4UIMessages(this.responsePersisted.db()),
    aiV4: {
      ui: (): UIMessageWithMetadata[] => this.toAIV4UIMessages(this.responsePersisted.db()),
      core: (): CoreMessageV4[] =>
        aiV4UIMessagesToAIV4CoreMessages(
          this.toAIV4UIMessages(this.responsePersisted.db(), { transformToolPayloads: false }),
        ),
    },
  };

  private recordUnavailableAttachment(url: string) {
    for (const message of this.messages) {
      if (
        message.role !== 'user' ||
        getUnavailableAttachmentUrls(message).includes(url) ||
        !getMessageAttachmentUrls(message).includes(url)
      ) {
        continue;
      }
      message.content.metadata = withUnavailableAttachmentUrls(message.content.metadata, [url]);
      const urls = this.unavailableAttachmentUpdates.get(message.id) ?? new Set<string>();
      urls.add(url);
      this.unavailableAttachmentUpdates.set(message.id, urls);
    }
  }

  /**
   * Returns and clears the attachments newly recorded as unavailable while building
   * prompts. The in-memory messages already carry the record; callers persist it for
   * messages that were loaded from storage.
   */
  public drainUnavailableAttachmentUpdates(): { messageId: string; urls: string[] }[] {
    const updates = [...this.unavailableAttachmentUpdates].map(([messageId, urls]) => ({
      messageId,
      urls: [...urls],
    }));
    this.unavailableAttachmentUpdates.clear();
    return updates;
  }

  /**
   * Mark a message already in this list as changed after it was loaded, so the next save writes it
   * again through the normal whole-message save. It is not reported as new input, output or source.
   * Messages that are not in the list are ignored.
   */
  public markForResave(message: MastraDBMessage): void {
    if (this.messages.some(m => m.id === message.id)) this.#messagesToResave.add(message.id);
  }

  /**
   * The messages marked with {@link markForResave} and not yet drained. For save paths that read the
   * list instead of draining it; they pick these up next to the new input and response.
   */
  public getMessagesToResave(): MastraDBMessage[] {
    return this.messages.filter(m => this.#messagesToResave.has(m.id));
  }

  public drainUnsavedMessages(): MastraDBMessage[] {
    return this.drainUnsavedMessagesForSave().messages;
  }

  /**
   * Same as {@link drainUnsavedMessages}, plus `restore`, which marks the drained
   * messages unsaved again so a later save writes them after this one failed, and
   * `generatedMessageIds`, the IDs of the response messages this run generated.
   */
  public drainUnsavedMessagesForSave(): {
    messages: MastraDBMessage[];
    generatedMessageIds: string[];
    restore: () => void;
  } {
    const userMessages = [...this.newUserMessages];
    const responseMessages = [...this.newResponseMessages];
    const resaveIds = [...this.#messagesToResave];
    const messages = this.messages.filter(
      m => this.newUserMessages.has(m) || this.newResponseMessages.has(m) || this.#messagesToResave.has(m.id),
    );
    const generatedMessageIds = messages
      .filter(message => this.newResponseMessages.has(message))
      .map(message => message.id);
    this.newUserMessages.clear();
    this.newResponseMessages.clear();
    this.#messagesToResave.clear();
    return {
      messages: messages.map(message => this.transformMessageForTranscript(message)),
      generatedMessageIds,
      restore: () => {
        for (const message of userMessages) {
          if (this.messages.includes(message)) this.newUserMessages.add(message);
        }
        for (const message of responseMessages) {
          if (this.messages.includes(message)) this.newResponseMessages.add(message);
        }
        for (const id of resaveIds) {
          if (this.messages.some(m => m.id === id)) this.#messagesToResave.add(id);
        }
      },
    };
  }

  /**
   * Apply transcript payload transforms to messages without draining them.
   *
   * Persistence paths that read messages directly instead of draining (e.g.
   * the MessageHistory output processor persisting `get.response.db()`) must
   * apply the same transcript redaction as {@link drainUnsavedMessages}.
   * Otherwise the two writers race last-writer-wins on the same message id: a
   * background tool result committed via {@link updateToolInvocation} holds
   * the raw payload plus its transcript transform in providerMetadata, and a
   * direct save landing after the redacting save-queue flush would persist
   * the raw payload. The transform is idempotent — re-applying it to an
   * already-transformed message writes the same values.
   */
  public transformMessagesForTranscript(messages: MastraDBMessage[]): MastraDBMessage[] {
    return messages.map(message => this.transformMessageForTranscript(message));
  }

  private transformToolStateDataForTranscript(data: unknown, phase: 'approval' | 'suspend'): unknown {
    if (!data || typeof data !== 'object') {
      return data;
    }

    const stateData = data as Record<string, unknown>;
    const metadata = stateData.metadata ?? stateData.providerMetadata;
    const phaseTransform = getTransformedToolPayload(metadata, 'transcript', phase);
    const inputTransform = getTransformedToolPayload(metadata, 'transcript', 'input-available');
    const transformedArgs =
      phase === 'approval'
        ? hasTransformedToolPayload(phaseTransform)
          ? phaseTransform.transformed
          : hasTransformedToolPayload(inputTransform)
            ? inputTransform.transformed
            : undefined
        : hasTransformedToolPayload(inputTransform)
          ? inputTransform.transformed
          : hasTransformedToolPayload(phaseTransform)
            ? phaseTransform.transformed
            : undefined;
    const transformedSuspendPayload =
      phase === 'suspend' && hasTransformedToolPayload(phaseTransform) ? phaseTransform.transformed : undefined;

    return {
      ...stateData,
      ...(transformedArgs !== undefined ? { args: transformedArgs } : {}),
      ...(transformedSuspendPayload !== undefined ? { suspendPayload: transformedSuspendPayload } : {}),
    };
  }

  private transformMessageForTranscript(message: MastraDBMessage): MastraDBMessage {
    if (message.content?.format !== 2 || !message.content.parts) {
      return message;
    }

    let changed = false;
    const transformedByToolCallId = new Map<string, { args?: unknown; result?: unknown; errorText?: string }>();

    const parts = message.content.parts.map(part => {
      if (part.type === 'tool-invocation' && part.toolInvocation) {
        const inputTransform = getTransformedToolPayload(part.providerMetadata, 'transcript', 'input-available');
        // A provider-flagged error (`output-error` with a structured `result`) comes from a tool-result
        // chunk, so its transcript transform is stored under the output-available phase.
        const isProviderErrorResult =
          part.toolInvocation.state === 'output-error' &&
          part.toolInvocation.result !== undefined &&
          part.providerExecuted === true;
        const outputTransform =
          part.toolInvocation.state === 'result' || isProviderErrorResult
            ? (getTransformedToolPayload(part.providerMetadata, 'transcript', 'output-available') ??
              getTransformedToolPayload(part.providerMetadata, 'transcript', 'error'))
            : part.toolInvocation.state === 'output-error'
              ? getTransformedToolPayload(part.providerMetadata, 'transcript', 'error')
              : undefined;

        if (!inputTransform && !outputTransform) {
          return part;
        }

        changed = true;
        const transformedArgs = hasTransformedToolPayload(inputTransform)
          ? inputTransform.transformed
          : part.toolInvocation.args;
        const transformedResult =
          part.toolInvocation.state === 'result'
            ? hasTransformedToolPayload(outputTransform)
              ? outputTransform.transformed
              : part.toolInvocation.result
            : undefined;
        const transformedErrorResult = isProviderErrorResult
          ? hasTransformedToolPayload(outputTransform)
            ? outputTransform.transformed
            : part.toolInvocation.result
          : undefined;
        const transformedErrorText =
          part.toolInvocation.state === 'output-error'
            ? isProviderErrorResult && hasTransformedToolPayload(outputTransform)
              ? typeof transformedErrorResult === 'string'
                ? transformedErrorResult
                : safeStringify(transformedErrorResult)
              : hasTransformedToolPayload(outputTransform)
                ? (outputTransform.transformed as string)
                : part.toolInvocation.errorText
            : undefined;
        transformedByToolCallId.set(part.toolInvocation.toolCallId, {
          args: transformedArgs,
          ...(part.toolInvocation.state === 'result' ? { result: transformedResult } : {}),
          ...(part.toolInvocation.state === 'output-error'
            ? {
                errorText: transformedErrorText,
                ...(isProviderErrorResult ? { result: transformedErrorResult } : {}),
              }
            : {}),
        });

        return {
          ...part,
          toolInvocation: {
            ...part.toolInvocation,
            args: transformedArgs,
            ...(part.toolInvocation.state === 'result' ? { result: transformedResult } : {}),
            ...(part.toolInvocation.state === 'output-error'
              ? {
                  errorText: transformedErrorText,
                  ...(isProviderErrorResult ? { result: transformedErrorResult } : {}),
                }
              : {}),
          },
        };
      }

      if (part.type === 'data-tool-call-suspended' || part.type === 'data-tool-call-approval') {
        changed = true;
        return {
          ...part,
          data: this.transformToolStateDataForTranscript(
            part.data,
            part.type === 'data-tool-call-suspended' ? 'suspend' : 'approval',
          ),
        };
      }

      return part;
    });

    const toolInvocations = message.content.toolInvocations?.map(invocation => {
      const transformed = transformedByToolCallId.get(invocation.toolCallId);
      if (!transformed) {
        return invocation;
      }

      const invocationState = invocation.state as string;
      changed = true;
      return {
        ...invocation,
        ...(transformed.args !== undefined ? { args: transformed.args } : {}),
        ...((invocation.state === 'result' || invocationState === 'output-error') && 'result' in transformed
          ? { result: transformed.result }
          : {}),
        ...(invocationState === 'output-error' && transformed.errorText !== undefined
          ? { errorText: transformed.errorText }
          : {}),
      };
    });

    const metadata =
      message.content.metadata && typeof message.content.metadata === 'object'
        ? { ...(message.content.metadata as Record<string, unknown>) }
        : message.content.metadata;
    if (metadata && typeof metadata === 'object') {
      for (const [key, phase] of [
        ['suspendedTools', 'suspend'],
        ['pendingToolApprovals', 'approval'],
      ] as const) {
        const toolStates = metadata[key];
        if (!toolStates || typeof toolStates !== 'object') {
          continue;
        }
        changed = true;
        metadata[key] = Object.fromEntries(
          Object.entries(toolStates as Record<string, unknown>).map(([toolName, state]) => [
            toolName,
            this.transformToolStateDataForTranscript(state, phase),
          ]),
        );
      }
    }

    if (!changed) {
      return message;
    }

    return {
      ...message,
      content: {
        ...message.content,
        parts,
        ...(toolInvocations ? { toolInvocations } : {}),
        ...(metadata ? { metadata } : {}),
      },
    };
  }

  public getEarliestUnsavedMessageTimestamp(): number | undefined {
    const unsavedMessages = this.messages.filter(m => this.newUserMessages.has(m) || this.newResponseMessages.has(m));
    if (unsavedMessages.length === 0) return undefined;
    // Find the earliest createdAt among unsaved messages
    return Math.min(...unsavedMessages.map(m => new Date(m.createdAt).getTime()));
  }

  /**
   * Check if a message is a new user or response message that should be saved.
   * Checks by message ID to handle cases where the message object may be a copy.
   */
  public isNewMessage(messageOrId: MastraDBMessage | string): boolean {
    return this.stateManager.isNewMessage(messageOrId);
  }

  /**
   * Replace a tool-invocation part matching the given toolCallId with the
   * provided result part. Walks backwards through messages to find the match.
   * If the message was already persisted (e.g. as a memory message), it is
   * moved to the response source so it will be re-saved.
   *
   * @returns true if the tool call was found and updated, false otherwise.
   */
  public updateToolInvocation(
    inputPart: Extract<MastraMessagePart, { type: 'tool-invocation' }>,
    metadata?: Record<string, unknown>,
  ): boolean {
    if (!inputPart.toolInvocation?.toolCallId) {
      return false;
    }
    const toolCallId = inputPart.toolInvocation.toolCallId;
    // A background task's result belongs on that task's placeholder. Providers reuse tool-call ids
    // across turns, so a newer call with the same id must not receive an older task's result.
    const backgroundTaskIdOf = (part: MastraMessagePart | undefined) =>
      (part?.providerMetadata as any)?.mastra?.backgroundTask?.taskId as string | undefined;
    const taskId = backgroundTaskIdOf(inputPart);
    if (taskId) {
      for (let m = this.messages.length - 1; m >= 0; m--) {
        const msg = this.messages[m]!;
        if (msg.role !== 'assistant' || !msg.content?.parts) continue;
        for (let i = 0; i < msg.content.parts.length; i++) {
          const part = msg.content.parts[i];
          if (
            part?.type === 'tool-invocation' &&
            part.toolInvocation?.toolCallId === toolCallId &&
            backgroundTaskIdOf(part) === taskId
          ) {
            this.mergeToolResultIntoPart(msg, i, inputPart, metadata);
            return true;
          }
        }
      }
      // Without its own placeholder, a task result may only settle a call that has not settled yet
      // (it can finish before its placeholder is recorded). A settled call with the same id belongs
      // to another call, and provider-executed calls are never background tasks.
      for (let m = this.messages.length - 1; m >= 0; m--) {
        const msg = this.messages[m]!;
        if (msg.role !== 'assistant' || !msg.content?.parts) continue;
        for (let i = 0; i < msg.content.parts.length; i++) {
          const part = msg.content.parts[i];
          if (
            part?.type === 'tool-invocation' &&
            part.toolInvocation?.toolCallId === toolCallId &&
            !backgroundTaskIdOf(part) &&
            (part.toolInvocation.state === 'call' || part.toolInvocation.state === 'partial-call')
          ) {
            this.mergeToolResultIntoPart(msg, i, inputPart, metadata);
            return true;
          }
        }
      }
      return false;
    }

    // Pass 1: exact toolCallId match. Covers client tools and well-behaved
    // providers where the call and result share an id.
    for (let m = this.messages.length - 1; m >= 0; m--) {
      const msg = this.messages[m]!;
      if (msg.role !== 'assistant' || !msg.content?.parts) continue;

      for (let i = 0; i < msg.content.parts.length; i++) {
        const part = msg.content.parts[i];
        if (part?.type === 'tool-invocation' && part.toolInvocation?.toolCallId === toolCallId) {
          this.mergeToolResultIntoPart(msg, i, inputPart, metadata);
          return true;
        }
      }
    }

    // Pass 2 (fallback): some providers (e.g. @ai-sdk/google `file_search`
    // running alongside a client tool) assign the tool-result a DIFFERENT
    // toolCallId than the tool-call. Match a still-pending provider-executed
    // call by toolName and overwrite its id with the incoming one so the
    // next-turn replay sends a consistent id. The providerExecuted + state:'call'
    // guard leaves client tools (stable ids) untouched, and the legitimate
    // same-stream case (no state:'call' part exists yet) still returns false.
    //
    // Anthropic hosted tools are not in that set: `srvtoolu_*` ids are stable,
    // and a result can arrive before its own call is in the list. Matching by
    // name would rewrite an older pending hosted call (often next to signed
    // thinking) to a different id. Skip the fallback for those ids. Calls that
    // lack a toolName still match a result that also lacks one — a missing
    // name is not treated as a wildcard, and a stable hosted id is never renamed.
    const inputToolName = inputPart.toolInvocation.toolName;
    if (!isStableAnthropicHostedToolCallId(toolCallId)) {
      for (let m = this.messages.length - 1; m >= 0; m--) {
        const msg = this.messages[m]!;
        if (msg.role !== 'assistant' || !msg.content?.parts) continue;

        for (let i = 0; i < msg.content.parts.length; i++) {
          const part = msg.content.parts[i];
          if (part?.type !== 'tool-invocation') continue;
          // Cast to access providerExecuted which exists at runtime but isn't in the base type
          const candidate = part as typeof part & { providerExecuted?: boolean };
          if (
            candidate.providerExecuted === true &&
            candidate.toolInvocation?.state === 'call' &&
            !isStableAnthropicHostedToolCallId(candidate.toolInvocation.toolCallId) &&
            candidate.toolInvocation.toolName === inputToolName
          ) {
            // Reconcile the stored id so downstream replay uses the result's id.
            // Pass the prior id so the legacy `toolInvocations` array can be
            // resynced from its old key (it still holds the original id).
            const previousToolCallId = candidate.toolInvocation.toolCallId;
            candidate.toolInvocation.toolCallId = toolCallId;
            this.mergeToolResultIntoPart(msg, i, inputPart, metadata, previousToolCallId);
            return true;
          }
        }
      }
    }

    const message = `updateToolInvocation: no matching tool call found for toolCallId=${toolCallId}`;
    // A provider-executed result streamed in the same step as its call (or
    // before it) has no part in the list yet; buildMessagesFromChunks merges it
    // at step end, so a miss here is expected rather than a warning.
    if (inputPart.providerExecuted === true) {
      this.logger?.debug(message);
    } else {
      this.logger?.warn(message);
    }
    return false;
  }

  public updateMessageMetadataByToolCallId(toolCallId: string, metadata: Record<string, unknown>): boolean {
    if (!toolCallId) {
      return false;
    }

    for (let m = this.messages.length - 1; m >= 0; m--) {
      const msg = this.messages[m]!;
      if (msg.role !== 'assistant' || !msg.content?.parts) continue;

      const hasToolCall = msg.content.parts.some(
        part => part?.type === 'tool-invocation' && part.toolInvocation?.toolCallId === toolCallId,
      );
      if (!hasToolCall) continue;

      const existingMeta = (msg.content.metadata ?? {}) as Record<string, unknown>;
      const incomingMeta = (metadata ?? {}) as Record<string, unknown>;
      const existingBgTasks = existingMeta.backgroundTasks as Record<string, unknown> | undefined;
      const incomingBgTasks = incomingMeta.backgroundTasks as Record<string, unknown> | undefined;
      const backgroundTasks = mergeBackgroundTasks(existingBgTasks, incomingBgTasks);

      msg.content.metadata = {
        ...existingMeta,
        ...incomingMeta,
        ...(backgroundTasks ? { backgroundTasks } : {}),
      };

      // Update ordering and queue the edited metadata for persistence.
      this.lastCreatedAt = Math.max(this.lastCreatedAt || 0, Date.now());
      this.updateLastCreatedAt(msg);
      if (!this.stateManager.isResponseMessage(msg)) {
        this.stateManager.removeMessage(msg);
        this.stateManager.addToSource(msg, 'response');
      }

      return true;
    }

    this.logger?.warn(`updateMessageMetadataByToolCallId: no matching tool call found for toolCallId=${toolCallId}`);
    return false;
  }

  /**
   * Fail explicitly selected provider calls still in `call` or `partial-call` state.
   * Explicit IDs prevent masking unrelated missing-result bugs. Preserves args and
   * metadata, syncs legacy AIV4 invocations, and queues the message for persistence.
   * Returns whether any call changed.
   */
  public addOutputErrorsToProviderToolCalls(messageId: string, toolCallIds: string[], errorText?: string): boolean {
    if (!messageId || !toolCallIds?.length) {
      return false;
    }

    const targetIds = new Set(toolCallIds);
    const resolvedErrorText =
      errorText ?? 'Provider tool call did not complete: the model stream terminated with an error.';

    const msg = this.messages.find(m => m.id === messageId && m.role === 'assistant');
    if (!msg?.content?.parts) {
      return false;
    }

    let changed = false;
    const erroredToolCallIds: string[] = [];

    for (let i = 0; i < msg.content.parts.length; i++) {
      const part = msg.content.parts[i];
      if (part?.type !== 'tool-invocation') continue;
      // Cast to access providerExecuted which exists at runtime but isn't in the base type
      const candidate = part as typeof part & { providerExecuted?: boolean };
      const state = candidate.toolInvocation?.state;
      if (
        candidate.providerExecuted !== true ||
        !targetIds.has(candidate.toolInvocation?.toolCallId) ||
        (state !== 'call' && state !== 'partial-call')
      ) {
        continue;
      }

      candidate.toolInvocation = {
        ...candidate.toolInvocation,
        state: 'output-error',
        errorText: resolvedErrorText,
      };
      erroredToolCallIds.push(candidate.toolInvocation.toolCallId);
      changed = true;
    }

    if (!changed) {
      return false;
    }

    // The legacy AIV4 `content.toolInvocations` array has no `output-error`
    // state (its union is partial-call | call | result), so drop the abandoned
    // entries instead of leaving them as a dangling `call` in AIV4 transcripts.
    if (Array.isArray(msg.content.toolInvocations)) {
      msg.content.toolInvocations = msg.content.toolInvocations.filter(
        invocation => !erroredToolCallIds.includes(invocation.toolCallId),
      );
    }

    // Update ordering and queue the failed calls for persistence.
    this.lastCreatedAt = Math.max(this.lastCreatedAt || 0, Date.now());
    this.updateLastCreatedAt(msg);
    if (!this.stateManager.isResponseMessage(msg)) {
      this.stateManager.removeMessage(msg);
      this.stateManager.addToSource(msg, 'response');
    }

    return true;
  }

  /**
   * Merge a tool-result `inputPart` into the stored tool-invocation part at
   * `msg.content.parts[i]`: preserves the original call args, merges
   * providerExecuted/providerMetadata, merges per-toolCallId `backgroundTasks`
   * metadata, and moves the message to the response source so it is re-saved.
   * Shared by both the exact-toolCallId and provider-executed-toolName passes
   * of {@link updateToolInvocation}.
   */
  private mergeToolResultIntoPart(
    msg: MastraDBMessage,
    i: number,
    inputPart: Extract<MastraMessagePart, { type: 'tool-invocation' }>,
    metadata?: Record<string, unknown>,
    previousToolCallId?: string,
  ): void {
    const part = msg.content.parts![i] as Extract<MastraMessagePart, { type: 'tool-invocation' }>;
    // The legacy `content.toolInvocations` array (AIV4) is keyed by the id the
    // part had BEFORE any reconciliation; default to the part's current id.
    const priorToolCallId = previousToolCallId ?? part.toolInvocation.toolCallId;
    // Cast to access providerExecuted/providerMetadata which exist at runtime but aren't in the base type
    const originalPart = part as typeof part & { providerExecuted?: boolean; providerMetadata?: unknown };
    const inputPartWithMeta = inputPart as typeof inputPart & {
      providerExecuted?: boolean;
      providerMetadata?: unknown;
    };

    // `providerMetadata` is a two-level map — provider namespace -> key -> value —
    // so merging it must also be two levels deep. A one-level merge let a caller
    // either keep a whole namespace or clobber it, never replace a single key
    // inside it. That stranded stale keys: a completing background task passes
    // fresh `mastra.modelOutput`, and under a shallow merge either the dispatch's
    // placeholder survived or the rest of the `mastra` namespace was dropped.
    // Merging per-namespace preserves untouched sibling keys (the point of the
    // original shallow merge) while letting the incoming part replace the keys it
    // actually sets.
    const mergedProviderMetadata =
      originalPart.providerMetadata !== undefined || inputPartWithMeta.providerMetadata !== undefined
        ? (() => {
            const original = (originalPart.providerMetadata ?? {}) as Record<
              string,
              Record<string, AIV5Type.JSONValue>
            >;
            const incoming = (inputPartWithMeta.providerMetadata ?? {}) as Record<
              string,
              Record<string, AIV5Type.JSONValue>
            >;
            return mergeToolResultProviderMetadata(original, incoming) as AIV5Type.ProviderMetadata;
          })()
        : undefined;

    const mergedPart: Extract<MastraMessagePart, { type: 'tool-invocation' }> = {
      ...inputPart,
      toolInvocation: {
        ...inputPart.toolInvocation,
        args: part.toolInvocation.args,
      },
      // Preserve providerExecuted from original call if not in result
      ...(originalPart.providerExecuted !== undefined && inputPartWithMeta.providerExecuted === undefined
        ? { providerExecuted: originalPart.providerExecuted }
        : {}),
      ...(part.title !== undefined && inputPart.title === undefined ? { title: part.title } : {}),
      ...(mergedProviderMetadata !== undefined ? { providerMetadata: mergedProviderMetadata } : {}),
    };
    if (part.updatedAt !== undefined && mergedPart.updatedAt === undefined) mergedPart.updatedAt = part.updatedAt;
    stampToolPartUpdate(mergedPart, part.toolInvocation, inputPart.updatedAt);
    msg.content.parts![i] = mergedPart;

    // `backgroundTasks` is a per-toolCallId record — merge instead of
    // overwrite so multiple concurrent background dispatches on the
    // same assistant message don't clobber each other's metadata.
    const existingMeta = (msg.content.metadata ?? {}) as Record<string, unknown>;
    const incomingMeta = (metadata ?? {}) as Record<string, unknown>;
    const existingBgTasks = existingMeta.backgroundTasks as Record<string, unknown> | undefined;
    const incomingBgTasks = incomingMeta.backgroundTasks as Record<string, unknown> | undefined;
    const backgroundTasks = mergeBackgroundTasks(existingBgTasks, incomingBgTasks);

    msg.content.metadata = {
      ...existingMeta,
      ...incomingMeta,
      ...(backgroundTasks ? { backgroundTasks } : {}),
    };
    clearResolvedToolPrompts(msg.content, mergedPart);

    // Keep the legacy AIV4 `content.toolInvocations` array in sync so a later
    // transformMessageForTranscript() can still map this part back: carry over
    // the result and the (possibly reconciled) toolCallId, matching the entry by
    // the id it held before reconciliation. Spread the legacy entry first to
    // preserve its type, then override only the fields that change here.
    // A provider-executed error (`output-error`) is mirrored as a result: v4 has no error state.
    // Client-tool errors stay out of the mirror so v4 never reads them as successes.
    if (
      Array.isArray(msg.content.toolInvocations) &&
      (inputPart.toolInvocation.state === 'result' ||
        (inputPart.toolInvocation.state === 'output-error' &&
          (inputPartWithMeta.providerExecuted ?? originalPart.providerExecuted) === true))
    ) {
      const resultInvocation = inputPart.toolInvocation;
      msg.content.toolInvocations = msg.content.toolInvocations.map(invocation =>
        invocation.toolCallId === priorToolCallId
          ? {
              ...invocation,
              toolCallId: resultInvocation.toolCallId,
              state: 'result' as const,
              args: part.toolInvocation.args,
              result: resultInvocation.result,
            }
          : invocation,
      );
    }

    // Update ordering and queue the merged result for persistence.
    this.lastCreatedAt = Math.max(this.lastCreatedAt || 0, Date.now());
    this.updateLastCreatedAt(msg);
    if (!this.stateManager.isResponseMessage(msg)) {
      this.stateManager.removeMessage(msg);
      this.stateManager.addToSource(msg, 'response');
    }
  }

  /**
   * Append a `step-start` boundary to the last assistant message.
   * This marks the beginning of a new loop iteration so that
   * `convertToModelMessages` splits sequential tool-call turns into
   * separate message blocks instead of collapsing them into one.
   *
   * Respects sealed messages (post-observation) — if the last assistant
   * message is sealed, the step-start is not added.
   *
   * If the message was loaded from memory it is moved to the response
   * source so the updated content is re-saved.
   */
  public stepStart(): boolean {
    return this.openStepBoundary().appended;
  }

  /**
   * Open the boundary for a new loop iteration and hand back the marker that delimits it.
   *
   * This is `stepStart()` with the marker returned instead of discarded, for callers that
   * need to name *their own* boundary later — `rollbackToStepBoundary` is the only one today.
   * The distinction matters because `step-start` has several writers and they are
   * indistinguishable once stored: besides this loop boundary, a marker is synthesized inside a
   * single model response whenever a tool call is followed by text
   * (`build-messages-from-chunks.ts`, `MessageMerger.pushNewPart`, `addStartStepPartsForAIV5`).
   * Nothing on the part records which writer produced it — `model` in particular does not, since
   * `MessageMerger` deliberately copies it from the preceding marker onto the synthetic one.
   * So "the last `step-start`" is not "the boundary this iteration opened", and only the caller
   * that opened one can tell them apart. The reference is the primary handle; a checkpoint is
   * recorded alongside it so `findBoundaryIndex` can still recognise the marker if a processor
   * hands the list a cloned copy of the parts. Nothing new is written to the part itself.
   *
   * When the last part is already a `step-start` the iteration begins at *that* marker — nothing
   * has been appended after it — so it is returned rather than duplicated.
   *
   * @returns the marker beginning this iteration, and whether it had to be appended
   */
  public openStepBoundary(): { boundary?: MastraStepStartPart; appended: boolean } {
    const lastMsg = this.messages[this.messages.length - 1];
    if (!lastMsg || lastMsg.role !== 'assistant' || !lastMsg.content?.parts) {
      return { appended: false };
    }

    if (MessageMerger.isSealed(lastMsg)) {
      return { appended: false };
    }

    // Don't add a duplicate step-start
    const lastPart = lastMsg.content.parts[lastMsg.content.parts.length - 1];
    const appended = lastPart?.type !== 'step-start';

    // A reused marker can be unstamped — `MessageMerger` leaves one so when the marker before it
    // carries no `model` — which would cost this iteration its recovery in `findBoundaryIndex`.
    // `stampPart` is a no-op on a marker that already has a `createdAt`.
    const boundary = appended ? stampPart({ type: 'step-start' as const }) : stampPart(lastPart);
    if (appended) lastMsg.content.parts.push(boundary);
    this.#rememberBoundaryFingerprint(lastMsg.id, lastMsg.content.parts, boundary);
    this.#lastStepBoundary = boundary;

    // Ensure the mutated message is persisted. The reused branch stamps too, so it needs this as
    // much as the appended one does. When the reused marker was already stamped there is nothing
    // to write, and re-sourcing then costs one redundant write of a message this run produced.
    if (!this.stateManager.isResponseMessage(lastMsg)) {
      this.stateManager.removeMessage(lastMsg);
      this.stateManager.addToSource(lastMsg, 'response');
    }

    return { boundary, appended };
  }

  /**
   * What preceded a boundary when it was opened, and in which message, kept beside the part
   * rather than on it so nothing new has to survive serialization. `findBoundaryIndex` needs it
   * to tell a recovered boundary from a same-millisecond marker that merely took its place.
   */
  #boundaryFingerprints = new WeakMap<MastraStepStartPart, BoundaryCheckpoint>();

  #lastStepBoundary: MastraStepStartPart | undefined;

  /**
   * The parts of `message` written by the current loop iteration: those after the boundary the
   * latest `openStepBoundary()` opened, or all of them when that boundary is not in `message`
   * (a first iteration opens none, and a later one may have started a new message).
   * Intra-response `step-start` markers are not boundaries, so this never splits a single response.
   */
  public partsSinceStepBoundary(message: MastraDBMessage): MastraMessagePart[] {
    const parts = message.content.parts ?? [];
    const boundary = this.#lastStepBoundary;
    if (!boundary) return parts;
    const index = findBoundaryIndex(parts, boundary, message.id, this.#boundaryFingerprints.get(boundary));
    return index === -1 ? parts : parts.slice(index + 1);
  }

  #locateLastStepBoundary(): { messageId: string; partIndex: number } | undefined {
    const boundary = this.#lastStepBoundary;
    if (!boundary) return undefined;
    const checkpoint = this.#boundaryFingerprints.get(boundary);
    for (const message of this.messages) {
      const partIndex = findBoundaryIndex(message.content.parts ?? [], boundary, message.id, checkpoint);
      if (partIndex !== -1) return { messageId: message.id, partIndex };
    }
    return undefined;
  }

  #rememberBoundaryFingerprint(messageId: string, parts: MastraMessagePart[], boundary: MastraStepStartPart) {
    const index = parts.indexOf(boundary);
    if (index !== -1) this.#boundaryFingerprints.set(boundary, { messageId, prefix: prefixFingerprint(parts, index) });
  }

  /** Sealing is not optional: a moved id whose boundary is missing folds the next response into the previous row. */
  public rotateResponseMessageId(sealMessageId?: string): string {
    if (!this.markResponseMessageBoundary(sealMessageId)) this.markResponseMessageBoundary();
    return this.newMessageId('assistant');
  }

  public markResponseMessageBoundary(messageId?: string): boolean {
    const message = messageId
      ? this.messages.find(message => message.id === messageId)
      : [...this.messages].reverse().find(message => message.role === 'assistant');

    if (!message || message.role !== 'assistant') {
      return false;
    }

    message.content.metadata = {
      ...(message.content.metadata ?? {}),
      mastra: {
        ...((message.content.metadata?.mastra as Record<string, unknown> | undefined) ?? {}),
        responseBoundary: true,
      },
    };

    if (!this.stateManager.isResponseMessage(message)) {
      this.stateManager.removeMessage(message);
      this.stateManager.addToSource(message, 'response');
    }

    return true;
  }

  public enrichLastStepStart(model: string): boolean {
    const lastMsg = this.messages[this.messages.length - 1];
    if (!lastMsg || lastMsg.role !== 'assistant' || !lastMsg.content?.parts) {
      return false;
    }

    if (MessageMerger.isSealed(lastMsg)) {
      return false;
    }

    for (let i = lastMsg.content.parts.length - 1; i >= 0; i--) {
      const part = lastMsg.content.parts[i];
      if (part?.type !== 'step-start') {
        continue;
      }

      // Only stamp step-starts that haven't already been attributed. A prior
      // iteration (or a re-used message loaded from memory) may have already
      // stamped its model, and overwriting it would mis-attribute history.
      if (part.model) {
        return false;
      }

      part.model = model;

      if (!this.stateManager.isResponseMessage(lastMsg)) {
        this.stateManager.removeMessage(lastMsg);
        this.stateManager.addToSource(lastMsg, 'response');
      }

      return true;
    }

    return false;
  }

  public getSystemMessages(tag?: string): CoreMessageV4[] {
    if (tag) {
      return this.taggedSystemMessages[tag] || [];
    }
    return this.systemMessages;
  }

  /**
   * Get all system messages (both tagged and untagged)
   * @returns Array of all system messages
   */
  public getAllSystemMessages(): CoreMessageV4[] {
    return [...this.systemMessages, ...Object.values(this.taggedSystemMessages).flat()];
  }

  /**
   * Clear system messages, optionally for a specific tag
   * @param tag - If provided, only clears messages with this tag. Otherwise clears untagged messages.
   */
  public clearSystemMessages(tag?: string): this {
    if (tag) {
      delete this.taggedSystemMessages[tag];
    } else {
      this.systemMessages = [];
    }
    return this;
  }

  /**
   * Hold `tag`'s place in the system message order, so messages added under it later come before
   * the tags added in between. An empty slot adds no message.
   * @internal
   */
  public reserveSystemSlot(tag: string): this {
    this.taggedSystemMessages[tag] ||= [];
    return this;
  }

  /**
   * Replace the untagged system message bucket with the provided array while
   * leaving tagged system message buckets (owned by other processors) intact.
   * @param messages - Array of system messages to set as untagged
   */
  public replaceAllSystemMessages(messages: CoreMessageV4[]): this {
    this.systemMessages = [];

    for (const message of messages) {
      if (message.role !== 'system') continue;
      this.systemMessages.push(message);
    }

    return this;
  }

  public addSystem(
    messages:
      | CoreMessageV4
      | CoreMessageV4[]
      | AIV6Type.ModelMessage
      | AIV6Type.ModelMessage[]
      | AIV5Type.ModelMessage
      | AIV5Type.ModelMessage[]
      | MastraDBMessage
      | MastraDBMessage[]
      | string
      | string[]
      | null,
    tag?: string,
  ) {
    if (!messages) return this;
    for (const message of Array.isArray(messages) ? messages : [messages]) {
      this.addOneSystem(message, tag);
    }
    return this;
  }

  private addOneSystem(
    message: CoreMessageV4 | AIV6Type.ModelMessage | AIV5Type.ModelMessage | MastraDBMessage | string,
    tag?: string,
  ) {
    const coreMessage = systemMessageToAIV4Core(message);

    if (coreMessage.role !== `system`) {
      throw new Error(
        `Expected role "system" but saw ${coreMessage.role} for message ${JSON.stringify(coreMessage, null, 2)}`,
      );
    }

    if (tag && !this.isDuplicateSystem(coreMessage, tag)) {
      this.taggedSystemMessages[tag] ||= [];
      this.taggedSystemMessages[tag].push(coreMessage);
      this.recordMutation({
        type: 'addSystem',
        tag,
        message: coreMessage,
      });
    } else if (!tag && !this.isDuplicateSystem(coreMessage)) {
      this.systemMessages.push(coreMessage);
      this.recordMutation({
        type: 'addSystem',
        message: coreMessage,
      });
    }
  }

  private isDuplicateSystem(message: CoreMessageV4, tag?: string) {
    if (tag) {
      if (!this.taggedSystemMessages[tag]) return false;
      return this.taggedSystemMessages[tag].some(
        m =>
          CacheKeyGenerator.fromAIV4CoreMessageContent(m.content) ===
          CacheKeyGenerator.fromAIV4CoreMessageContent(message.content),
      );
    }
    return this.systemMessages.some(
      m =>
        CacheKeyGenerator.fromAIV4CoreMessageContent(m.content) ===
        CacheKeyGenerator.fromAIV4CoreMessageContent(message.content),
    );
  }

  private getMessageIndex() {
    const index = this.messageIndex;
    if (index && index.messages === this.messages && index.length === this.messages.length) return index;

    const byId = new Map<string, MastraDBMessage[]>();
    for (const message of this.messages) {
      const withId = byId.get(message.id);
      if (withId) withId.push(message);
      else byId.set(message.id, [message]);
    }
    this.messageIndex = { messages: this.messages, length: this.messages.length, byId, sorted: false };
    return this.messageIndex;
  }

  private getMessagesWithId(id: string): readonly MastraDBMessage[] {
    return this.getMessageIndex().byId.get(id) ?? [];
  }

  private getMessageById(id: string) {
    return this.getMessagesWithId(id)[0];
  }

  private appendMessage(message: MastraDBMessage) {
    const index = this.getMessageIndex();
    const previous = this.messages.at(-1);
    this.messages.push(message);
    index.length = this.messages.length;
    index.sorted &&= !previous || previous.createdAt.getTime() <= message.createdAt.getTime();
    const withId = index.byId.get(message.id);
    if (withId) withId.push(message);
    else index.byId.set(message.id, [message]);
  }

  private replaceMessageAt(position: number, message: MastraDBMessage) {
    const index = this.getMessageIndex();
    const previous = this.messages[position]!;
    this.messages[position] = message;
    index.sorted = false;

    const previousWithId = index.byId.get(previous.id)?.filter(m => m !== previous) ?? [];
    if (previousWithId.length) index.byId.set(previous.id, previousWithId);
    else index.byId.delete(previous.id);
    const withId = index.byId.get(message.id);
    if (withId) withId.push(message);
    else index.byId.set(message.id, [message]);
  }

  // make sure messages are always stored in order of when they were created!
  private sortMessages() {
    this.messages.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    this.getMessageIndex().sorted = true;
  }

  private shouldReplaceMessage(message: MastraDBMessage): { exists: boolean; shouldReplace?: boolean; id?: string } {
    if (!this.messages.length) return { exists: false };

    if (!(`id` in message) || !message?.id) {
      return { exists: false };
    }

    const existingMessage = this.getMessageById(message.id);
    if (!existingMessage) return { exists: false };

    return {
      exists: true,
      shouldReplace: !messagesAreEqual(existingMessage, message),
      id: existingMessage.id,
    };
  }

  private addOne(message: MessageInput, messageSource: MessageSource, options: MessageListAddOptions = {}) {
    if (
      (!(`content` in message) ||
        (!message.content &&
          // allow empty strings
          typeof message.content !== 'string')) &&
      (!(`parts` in message) || !message.parts)
    ) {
      throw new MastraError({
        id: 'INVALID_MESSAGE_CONTENT',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: `Message with role "${message.role}" must have either a 'content' property (string or array) or a 'parts' property (array) that is not empty, null, or undefined. Received message: ${JSON.stringify(message, null, 2)}`,
        details: {
          role: message.role as string,
          messageSource,
          hasContent: 'content' in message,
          hasParts: 'parts' in message,
        },
      });
    }

    if (message.role === `system`) {
      // In the past system messages were accidentally stored in the db. these should be ignored because memory is not supposed to store system messages.
      if (messageSource === `memory`) return null;

      // Check if the message is in a supported format for system messages
      const isSupportedSystemFormat =
        TypeDetector.isAIV4CoreMessage(message) ||
        TypeDetector.isAIV6CoreMessage(message) ||
        TypeDetector.isAIV5CoreMessage(message) ||
        TypeDetector.isMastraDBMessage(message);

      if (isSupportedSystemFormat) {
        return this.addSystem(message);
      }

      // if we didn't add the message and we didn't ignore this intentionally, then it's a problem!
      throw new MastraError({
        id: 'INVALID_SYSTEM_MESSAGE_FORMAT',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: `Invalid system message format. System messages must be CoreMessage format with 'role' and 'content' properties. The content should be a string or valid content array.`,
        details: {
          messageSource,
          receivedMessage: JSON.stringify(message, null, 2),
        },
      });
    }

    const messageV2 = convertInputToMastraDBMessage(message, messageSource, this.createAdapterContext());
    if (messageDeclaresAuthoredTurn(message) && messageV2.role === 'user' && !messageDeclaresAuthoredTurn(messageV2)) {
      const metadata = messageV2.content.metadata ?? {};
      const mastra =
        typeof metadata.mastra === 'object' && metadata.mastra !== null
          ? metadata.mastra
          : ({} as Record<string, unknown>);
      messageV2.content = {
        ...messageV2.content,
        metadata: { ...metadata, mastra: { ...mastra, userTurn: true } },
      };
    }
    const signalMetadata =
      messageV2.role === 'signal'
        ? (messageV2.content.metadata?.signal as { acceptedAt?: string; createdAt?: string } | undefined)
        : undefined;
    if (messageSource === 'input' && messageV2.role === 'signal' && !signalMetadata?.acceptedAt) {
      const acceptedAt = signalMetadata?.createdAt ?? messageV2.createdAt.toISOString();
      messageV2.createdAt = this.generateCreatedAt(messageSource, messageV2.createdAt);
      messageV2.content.metadata = {
        ...messageV2.content.metadata,
        signal: {
          ...signalMetadata,
          createdAt: messageV2.createdAt.toISOString(),
          acceptedAt,
        },
      };
    }

    const { exists, shouldReplace, id } = this.shouldReplaceMessage(messageV2);

    const latestMessage = this.messages.at(-1);
    const latestMessageIsAfterSealedBoundary = !latestMessage || !MessageMerger.isSealed(latestMessage);

    const replacementTarget = exists && id ? this.getMessageById(id) : undefined;

    // Stored history loads as the base layer, underneath whatever this run already holds.
    // When a stored row shares an id with a live message (client input, or a response part
    // such as a tool result), the stored copy must not replace it wholesale - that would drop
    // the client-supplied content from the prompt. Fold the stored copy into the live one and
    // keep the live message's source so it stays visible to output processing. A client-sent
    // assistant message contributes only tool outcomes for calls the stored copy has pending.
    const replacementTargetSource: MessageSource | undefined = !replacementTarget
      ? undefined
      : this.stateManager.isUserMessage(replacementTarget)
        ? 'input'
        : this.stateManager.isResponseMessage(replacementTarget)
          ? 'response'
          : this.stateManager.isContextMessage(replacementTarget)
            ? 'context'
            : undefined;

    if (
      messageSource === 'memory' &&
      replacementTarget &&
      replacementTargetSource &&
      !MessageMerger.isSealed(messageV2)
    ) {
      const replacementIndex = this.messages.indexOf(replacementTarget);
      if (replacementTargetSource === 'input') {
        MessageMerger.merge(messageV2, clientToolOutcomes(messageV2, replacementTarget, this.#clientToolModelOutputs));
      } else if (messageV2.role === 'user' && replacementTarget.role === 'user') {
        // The authored-turn mark belongs to the text it was set on, so the stored mark only
        // carries over when the live message keeps the same text.
        const keepStoredTurnMark =
          messageDeclaresAuthoredTurn(replacementTarget) || userTurnText(messageV2) === userTurnText(replacementTarget);
        messageV2.content = {
          ...messageV2.content,
          ...replacementTarget.content,
          metadata: {
            ...(messageV2.content.metadata ?? {}),
            ...(replacementTarget.content.metadata ?? {}),
          },
        };
        const mergedMastra = messageV2.content.metadata?.mastra;
        if (!keepStoredTurnMark && mergedMastra && typeof mergedMastra === 'object' && 'userTurn' in mergedMastra) {
          const { userTurn: _userTurn, ...mastra } = mergedMastra as Record<string, unknown>;
          messageV2.content.metadata = { ...messageV2.content.metadata, mastra };
        }
      } else {
        for (const incomingPart of replacementTarget.content.parts) {
          if (incomingPart.type !== 'text') continue;
          const storedPart = messageV2.content.parts.find(
            part => part.type === 'text' && part.text.trim() === incomingPart.text.trim(),
          );
          if (storedPart?.type === 'text') storedPart.text = incomingPart.text;
        }
        MessageMerger.merge(messageV2, withoutStaleToolStates(messageV2, replacementTarget, 'live'));
      }
      this.stateManager.removeMessage(replacementTarget);
      this.replaceMessageAt(replacementIndex, messageV2);
      this.pushMessageToSource(messageV2, 'memory');
      this.pushMessageToSource(messageV2, replacementTargetSource);
      this.updateLastCreatedAt(messageV2);
      this.sortMessages();
      return this;
    }

    if (messageSource === `memory`) {
      // messagesAreEqual only matches stored messages that share the incoming id
      for (const existingMessage of this.getMessagesWithId(messageV2.id)) {
        // don't double store any messages. Memory cleans messages when it saves them
        // (trimmed text, working memory removed), so a stored copy can differ from the live
        // message only by that cleanup. Treating it as new content would re-add a sealed
        // message under a new id with the same provider item ids (#29380).
        if (messagesAreEqual(existingMessage, messageV2) || isPersistedCopy(existingMessage, messageV2)) {
          return;
        }
      }

      // This run did not write the message in the list, so this is the same message at two points in time, never new
      // output. Keep the newer one under its own id, even at or before a sealed message.
      const ownMessage =
        replacementTarget &&
        (replacementTargetSource ||
          this.newResponseMessagesPersisted.has(replacementTarget) ||
          this.newUserMessagesPersisted.has(replacementTarget));
      if (replacementTarget && hasOlderToolState(messageV2, replacementTarget)) {
        // Storage can lag on one call but already have another result or new text. Keep the current seal.
        const { metadata, ...content } = messageV2.content;
        const backgroundTasks = metadata?.backgroundTasks;
        const incoming = backgroundTasks ? { ...content, metadata: { backgroundTasks } } : content;
        MessageMerger.merge(
          replacementTarget,
          withoutStaleToolStates(replacementTarget, { ...messageV2, content: incoming }, 'stored'),
        );
        return this;
      }
      if (shouldReplace && replacementTarget && !ownMessage) {
        const index = this.messages.indexOf(replacementTarget);
        this.stateManager.removeMessage(replacementTarget);
        this.replaceMessageAt(index, messageV2);
        this.pushMessageToSource(messageV2, 'memory');
        this.updateLastCreatedAt(messageV2);
        this.sortMessages();
        return this;
      }
    }

    const hasSealedReplacementTarget = !!replacementTarget && MessageMerger.isSealed(replacementTarget);

    // Keep this replacement-target guard here instead of MessageMerger.shouldMerge().
    // shouldMerge() only decides whether to append to the latest assistant message,
    // but replace-by-id can target an older sealed message elsewhere in the list.
    // An incoming message whose id belongs to an earlier message must update that message
    // in place; merging it into the latest one would re-save earlier turns' parts.
    const replacesEarlierMessage = !!replacementTarget && replacementTarget !== latestMessage;
    const isLatestFromMemory = latestMessage ? this.memoryMessages.has(latestMessage) : false;
    const shouldMerge =
      options.merge !== false &&
      latestMessageIsAfterSealedBoundary &&
      !hasSealedReplacementTarget &&
      !replacesEarlierMessage &&
      MessageMerger.shouldMerge(latestMessage, messageV2, messageSource, isLatestFromMemory, this._agentNetworkAppend);

    if (shouldMerge && latestMessage) {
      // Delegate merge logic to MessageMerger
      MessageMerger.merge(latestMessage, messageV2);
      this.updateLastCreatedAt(latestMessage);

      // If latest message gets appended to, it should be added to the proper source
      this.pushMessageToSource(latestMessage, messageSource);
    }
    // Else the last message and this message are not both assistant messages OR an existing message has been updated and should be replaced. add a new message to the array or update an existing one.
    else {
      let existingIndex = -1;
      if (shouldReplace) {
        existingIndex = this.messages.findIndex(m => m.id === id);
      }
      const existingMessage = existingIndex !== -1 && this.messages[existingIndex];

      if (shouldReplace && existingMessage) {
        // Scan on demand rather than caching: observational memory seals messages in place.
        const latestSealedIndex = this.messages.findLastIndex(message => MessageMerger.isSealed(message));
        const existingIsAtOrBeforeSealedBoundary = latestSealedIndex !== -1 && existingIndex <= latestSealedIndex;

        // If the existing message is sealed (e.g., after observation), don't replace it.
        // Instead, generate a new ID for the incoming message and add it as a new message.
        if (MessageMerger.isSealed(existingMessage)) {
          // Find the last part with sealedAt metadata in the EXISTING message.
          // The existing message has the seal boundary marker from insertObservationMarker.
          const existingParts = existingMessage.content?.parts || [];
          let sealedPartCount = 0;

          for (let i = existingParts.length - 1; i >= 0; i--) {
            const part = existingParts[i] as { metadata?: { mastra?: { sealedAt?: number } } };
            if (part?.metadata?.mastra?.sealedAt) {
              // The seal is at index i, so sealed content is parts 0 through i (inclusive)
              sealedPartCount = i + 1;
              break;
            }
          }

          // If no sealedAt found, use the entire existing message length as the boundary
          if (sealedPartCount === 0) {
            sealedPartCount = existingParts.length;
          }

          // Get parts from incoming message that are beyond the sealed boundary
          const incomingParts = messageV2.content.parts;

          let newParts: typeof incomingParts;

          if (incomingParts.length <= sealedPartCount) {
            // Incoming message has fewer or equal parts than the sealed boundary.
            // Check if these are truly stale (same content as the sealed message) or
            // new content flushed independently (e.g., text deltas flushed with the
            // same messageId but only containing a text part).
            if (messagesAreEqual(existingMessage, messageV2)) {
              // Stale message, ignore - don't replace, don't create new
              return this;
            }
            // Not stale — these are fresh parts (e.g., a text flush). Treat all as new.
            newParts = incomingParts;
          } else {
            newParts = incomingParts.slice(sealedPartCount);
          }

          // Only create a new message if there are actually new parts
          if (newParts.length > 0) {
            // Generate a new ID for the incoming message
            messageV2.id = this.generateMessageId?.({ idType: 'message', source: 'memory' }) ?? randomUUID();
            // Replace the parts with only the new ones
            messageV2.content.parts = newParts;
            // Legacy projections must describe only the suffix, not replay the sealed prefix.
            delete messageV2.content.reasoning;
            delete messageV2.content.experimental_attachments;
            if (messageV2.content.toolInvocations) {
              const callIds = new Set(
                newParts.flatMap(part => (part.type === 'tool-invocation' ? [part.toolInvocation.toolCallId] : [])),
              );
              messageV2.content.toolInvocations = messageV2.content.toolInvocations.filter(call =>
                callIds.has(call.toolCallId),
              );
            }
            if (messageV2.content.content !== undefined) {
              messageV2.content.content = newParts.map(part => (part.type === 'text' ? part.text : '')).join('');
            }
            // Ensure the new message has a timestamp after the sealed message
            if (messageV2.createdAt <= existingMessage.createdAt) {
              messageV2.createdAt = new Date(existingMessage.createdAt.getTime() + 1);
            }
            this.appendMessage(messageV2);
          }
          // If no new parts, don't add anything (the sealed message already has all the content)
        } else if (existingIsAtOrBeforeSealedBoundary) {
          messageV2.id = this.generateMessageId?.({ idType: 'message', source: 'memory' }) ?? randomUUID();
          if (messageV2.createdAt <= existingMessage.createdAt) {
            messageV2.createdAt = new Date(existingMessage.createdAt.getTime() + 1);
          }
          this.appendMessage(messageV2);
        } else {
          const isExistingFromMemory = this.memoryMessages.has(existingMessage);
          const shouldMergeIntoExisting =
            options.merge !== false &&
            MessageMerger.shouldMerge(
              existingMessage,
              messageV2,
              messageSource,
              isExistingFromMemory,
              this._agentNetworkAppend,
            );
          if (shouldMergeIntoExisting) {
            MessageMerger.merge(existingMessage, messageV2);
            this.updateLastCreatedAt(existingMessage);
            this.pushMessageToSource(existingMessage, messageSource);
            // Sort messages and return early — existingMessage stays in messages[] and its Sets
            this.sortMessages();
            return this;
          }
          // The replaced object must not linger in its old source set, otherwise a
          // client-echoed input message replaced by its stored copy would be re-persisted.
          this.stateManager.removeMessage(existingMessage);
          this.replaceMessageAt(existingIndex, messageV2);
        }
      } else if (!exists) {
        this.appendMessage(messageV2);
      }

      this.pushMessageToSource(messageV2, messageSource);
    }

    // Appending in createdAt order keeps the list sorted, and then the newest message is last,
    // so there's no need to walk and re-sort the whole list after every add.
    if (this.getMessageIndex().sorted) {
      const newestMessage = this.messages.at(-1);
      if (newestMessage) this.updateLastCreatedAt(newestMessage);
      return this;
    }

    for (const storedMessage of this.messages) {
      this.updateLastCreatedAt(storedMessage);
    }

    this.sortMessages();

    return this;
  }

  private pushMessageToSource(messageV2: MastraDBMessage, messageSource: MessageSource) {
    this.stateManager.addToSource(messageV2, messageSource);
  }

  private lastCreatedAt?: number;

  // A run's input can be stamped in the same millisecond as the stored message it follows
  // (the previous turn's answer, saved just before this turn was queued). Sorting on equal
  // timestamps would then put the stored answer last, and this turn's response would merge
  // into it. Stored history sits underneath the live turn, so a live message tied with a stored
  // one moves just past it. Every pass places the live messages again from their own timestamps,
  // in the order those timestamps and their arrival give, so a later history load cannot
  // reorder the turn: each keeps its own time unless that ties a stored message or would no
  // longer follow the live message before it, which was moved. A message that was loaded from
  // memory stays stored even if it is added again under another source, and a signal anchored
  // before a message (precedesMessageId) keeps its place.
  private seenAsStored = new WeakSet<MastraDBMessage>();
  private livePlacement = new WeakMap<MastraDBMessage, { own: number; placed: number; arrival: number }>();
  private liveArrivals = 0;

  private moveLiveMessagesPastStoredTies(): void {
    const memory = this.memoryMessages;
    if (!memory.size) return;
    for (const message of memory) this.seenAsStored.add(message);
    const live = this.messages.filter(message => !this.seenAsStored.has(message) && !this.isAnchoredSignal(message));
    if (!live.length) return;

    const storedTimes = new Set<number>();
    for (const message of memory) storedTimes.add(message.createdAt.getTime());

    const placements = live.map(message => {
      const time = message.createdAt.getTime();
      let placement = this.livePlacement.get(message);
      // A timestamp someone else set since the last pass is the message's own again.
      if (!placement || placement.placed !== time) {
        placement = { own: time, placed: time, arrival: placement?.arrival ?? this.liveArrivals++ };
        this.livePlacement.set(message, placement);
      }
      return { message, placement };
    });
    placements.sort((a, b) => a.placement.own - b.placement.own || a.placement.arrival - b.placement.arrival);

    let moved = false;
    let previous: { time: number; moved: boolean } | undefined;
    for (const { message, placement } of placements) {
      let time = placement.own;
      if (previous?.moved && time <= previous.time) time = previous.time + 1;
      while (storedTimes.has(time)) time++;
      previous = { time, moved: time !== placement.own };
      placement.placed = time;
      if (time === message.createdAt.getTime()) continue;

      const before = message.createdAt.toISOString();
      message.createdAt = new Date(time);
      const signal = message.content.metadata?.signal as { createdAt?: string } | undefined;
      if (signal?.createdAt === before) signal.createdAt = message.createdAt.toISOString();
      this.updateLastCreatedAt(message);
      // A message already saved under its old time must be saved again under the new one.
      if (this.newResponseMessagesPersisted.has(message)) this.newResponseMessages.add(message);
      else if (this.newUserMessagesPersisted.has(message)) this.newUserMessages.add(message);
      moved = true;
    }
    if (moved) this.sortMessages();
  }

  // A signal placed just before the message it names (addSignal's precedesMessageId) keeps that place.
  private isAnchoredSignal(message: MastraDBMessage): boolean {
    const signal = message.content.metadata?.signal as { metadata?: { precedesMessageId?: unknown } } | undefined;
    const precedes = signal?.metadata?.precedesMessageId;
    return typeof precedes === 'string' && this.getMessageById(precedes) !== undefined;
  }

  private updateLastCreatedAt(message: MastraDBMessage): void {
    // Message-level createdAt controls transcript ordering and OM observation boundaries.
    // Part timestamps are event metadata within a message and must not advance the
    // ordering watermark used to timestamp later messages/signals.
    this.lastCreatedAt = Math.max(this.lastCreatedAt || 0, message.createdAt.getTime());
  }

  // this makes sure messages added in order will always have a date atleast 1ms apart.
  private generateCreatedAt(messageSource: MessageSource, start?: unknown): Date {
    // Normalize timestamp
    const startDate: Date | undefined =
      start instanceof Date
        ? start
        : typeof start === 'string' || typeof start === 'number'
          ? new Date(start)
          : undefined;

    if (startDate && !this.lastCreatedAt) {
      this.lastCreatedAt = startDate.getTime();
      return startDate;
    }

    if (startDate && messageSource === `memory`) {
      // Preserve user-provided timestamps for memory messages to avoid re-ordering
      // Messages without timestamps will fall through to get generated incrementing timestamps
      return startDate;
    }

    const now = new Date();
    const nowTime = startDate?.getTime() || now.getTime();
    const lastTime = this.lastCreatedAt || 0;

    // make sure our new message is created later than the latest known ordering timestamp
    // it's expected that messages are added to the list in order if they don't have a createdAt date on them
    if (nowTime <= lastTime) {
      const newDate = new Date(lastTime + 1);
      this.lastCreatedAt = newDate.getTime();
      return newDate;
    }

    this.lastCreatedAt = nowTime;
    return startDate ?? now;
  }

  private newMessageId(role?: string): string {
    if (this.generateMessageId) {
      return this.generateMessageId({
        idType: 'message',
        source: 'agent',
        threadId: this.memoryInfo?.threadId,
        resourceId: this.memoryInfo?.resourceId,
        role,
      });
    }
    return randomUUID();
  }

  private createAdapterContext() {
    return {
      memoryInfo: this.memoryInfo,
      newMessageId: () => this.newMessageId(),
      generateCreatedAt: (messageSource: MessageSource, start?: unknown) =>
        this.generateCreatedAt(messageSource, start),
      dbMessages: this.messages,
    };
  }
}
