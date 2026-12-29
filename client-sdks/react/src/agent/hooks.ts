import { v4 as uuid } from '@lukeed/uuid';
import { MastraClient } from '@mastra/client-js';
import type { SendAgentSignalParams } from '@mastra/client-js';
import type { AIV5Type, MastraDBMessage, MastraToolInvocationPart } from '@mastra/core/agent/message-list';
import { AIV5Adapter } from '@mastra/core/agent/message-list';
import type { CoreUserMessage } from '@mastra/core/llm';
import type { TracingOptions } from '@mastra/core/observability';
import type { RequestContext } from '@mastra/core/request-context';
import type { TaskItem } from '@mastra/core/signals';
import type { ChunkType, DataChunkType, NetworkChunkType, ThreadRunStatusChunk } from '@mastra/core/stream';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  accumulateChunk,
  accumulateNetworkChunk,
  CLIENT_MESSAGE_ID_KEY,
  finishStreamingAssistantMessage,
  fromCoreUserMessagesToMastraDBMessage,
} from '../lib/mastra-db';
import type { MastraDBMessageMetadata } from '../lib/mastra-db';
import { useMastraClient } from '../mastra-client-context';
import {
  extractLatestTasksFromMessages,
  extractTasksFromSignalChunk,
  extractTasksFromToolResultChunk,
} from './extract-tasks';
import { extractRunIdFromMessages } from './extractRunIdFromMessages';
import { mergeHistoryIntoConversation, mergeReconnectHistory } from './merge-history';
import { readPromptSuggestion, readPushedPromptSuggestion, shownPromptSuggestion } from './prompt-suggestion';
import type { PromptSuggestion } from './prompt-suggestion';
import { convertSignalDataToBase64String } from './signal-data';
import type { ClientToolsInput, ClientToolsResolver, ModelSettings } from './types';
import { createUserMessage } from './user-message';

const extractPendingToolApprovalIdsFromMessages = (messages: MastraDBMessage[], runId?: string) => {
  const pendingToolApprovalIds = new Set<string>();

  for (const message of messages) {
    const metadata = message.content?.metadata as MastraDBMessageMetadata | undefined;
    if (!metadata) continue;

    const metadataSources = [
      metadata.pendingToolApprovals,
      metadata.requireApprovalMetadata,
      metadata.suspendedTools,
    ] as Array<Record<string, { toolCallId?: unknown; runId?: unknown }> | undefined>;

    for (const source of metadataSources) {
      if (!source || typeof source !== 'object') continue;

      for (const suspensionData of Object.values(source)) {
        if (runId && suspensionData?.runId !== runId) continue;
        const toolCallId = suspensionData?.toolCallId;
        if (typeof toolCallId === 'string' && toolCallId.length > 0) {
          pendingToolApprovalIds.add(toolCallId);
        }
      }
    }
  }

  return pendingToolApprovalIds;
};

const LATE_MODEL_OUTPUT = new Set<string>([
  'step-start',
  'step-finish',
  'text-start',
  'text-delta',
  'text-end',
  'reasoning-start',
  'reasoning-delta',
  'reasoning-end',
  'redacted-reasoning',
  'tool-call-input-streaming-start',
  'tool-call-delta',
  'tool-call-input-streaming-end',
  'source',
  'file',
]);

const toolCallHasOutput = (parts: MastraDBMessage['content']['parts'], toolCallId: string): boolean =>
  parts.some(part => {
    if (part.type !== 'tool-invocation') return false;
    const invocation = (part as MastraToolInvocationPart).toolInvocation;
    if (invocation.toolCallId !== toolCallId) return false;
    return invocation.state === 'result' || (invocation as { result?: unknown }).result != null;
  });

const filterUnresolvedApprovals = <T extends { toolCallId: string }>(
  entries: Record<string, T> | undefined,
  parts: MastraDBMessage['content']['parts'],
): Record<string, T> | undefined => {
  if (!entries || typeof entries !== 'object') return undefined;
  const pending = Object.fromEntries(
    Object.entries(entries).filter(
      ([, approval]) =>
        approval &&
        typeof approval === 'object' &&
        typeof approval.toolCallId === 'string' &&
        !toolCallHasOutput(parts, approval.toolCallId),
    ),
  );
  return Object.keys(pending).length ? pending : undefined;
};

/**
 * Normalize persisted initial messages back into the stream-friendly shape the
 * UI renders from. Mirrors `main`'s `resolveInitialMessages`:
 *
 * - Converts persisted `pendingToolApprovals` (DB shape) into
 *   `requireApprovalMetadata` (stream shape) so reloaded threads still render
 *   approve/decline buttons, filtering out approvals whose tool already
 *   produced output, and marks the message `mode: 'stream'`.
 * - Drops assistant completion messages flagged `suppressFeedback`, which are
 *   persisted by the supervisor agent but must stay hidden on reload.
 */
const resolveInitialMessages = (messages: MastraDBMessage[]): MastraDBMessage[] =>
  messages
    .filter(message => {
      const metadata = message.content?.metadata as MastraDBMessageMetadata | undefined;
      if (metadata?.completionResult?.suppressFeedback || metadata?.isTaskCompleteResult?.suppressFeedback) {
        return false;
      }
      return true;
    })
    .map(message => {
      const metadata = message.content?.metadata as MastraDBMessageMetadata | undefined;

      // A persisted/refetched thread must never show a stuck "sending" bubble
      // and must never carry the optimistic correlation key: the pending status
      // and its `clientMessageId` are transient UI state. The `clientMessageId`
      // can survive into storage (it is sent to the server with the message), so
      // strip it on every reload regardless of pending status; the rendered row
      // key falls back to the stable server `id`.
      const normalizedMessage =
        metadata && (metadata.status === 'pending' || CLIENT_MESSAGE_ID_KEY in metadata)
          ? (() => {
              const { [CLIENT_MESSAGE_ID_KEY]: _omitClientMessageId, ...rest } = metadata;
              const { status: _omitStatus, ...restWithoutStatus } = rest;
              return {
                ...message,
                content: {
                  ...message.content,
                  metadata: metadata.status === 'pending' ? restWithoutStatus : rest,
                },
              };
            })()
          : message;

      const normalizedMetadata = normalizedMessage.content?.metadata as MastraDBMessageMetadata | undefined;
      if (
        !normalizedMetadata?.pendingToolApprovals &&
        !normalizedMetadata?.requireApprovalMetadata &&
        !normalizedMetadata?.suspendedTools
      ) {
        return normalizedMessage;
      }

      const { pendingToolApprovals, requireApprovalMetadata, suspendedTools, ...restMetadata } = normalizedMetadata;
      const parts = normalizedMessage.content.parts;
      const pending = filterUnresolvedApprovals(pendingToolApprovals, parts);
      const required = { ...filterUnresolvedApprovals(requireApprovalMetadata, parts), ...pending };
      const suspended = filterUnresolvedApprovals(suspendedTools, parts);

      return {
        ...normalizedMessage,
        content: {
          ...normalizedMessage.content,
          metadata: {
            ...restMetadata,
            ...(pendingToolApprovals ? { mode: 'stream' as const } : {}),
            ...(pending ? { pendingToolApprovals: pending } : {}),
            ...(Object.keys(required).length ? { requireApprovalMetadata: required } : {}),
            ...(suspended ? { suspendedTools: suspended } : {}),
          },
        },
      };
    });

type SignalContinuationOptions = {
  model?: string;
  maxSteps?: number;
  modelSettings?: {
    frequencyPenalty?: number;
    presencePenalty?: number;
    maxRetries?: number;
    maxOutputTokens?: number;
    temperature?: number;
    topK?: number;
    topP?: number;
  };
  instructions?: ModelSettings['instructions'];
  system?: ModelSettings['system'];
  providerOptions?: ModelSettings['providerOptions'];
  requireToolApproval?: boolean;
  tracingOptions?: TracingOptions;
};

type ActiveContinuation = {
  model?: string;
  requestContext?: RequestContext;
};

export interface MastraChatProps {
  agentId: string;
  resourceId?: string;
  threadId?: string;
  initialMessages?: MastraDBMessage[];
  /** Persistent request context used for tool approval/decline calls (e.g. agentVersionId). */
  requestContext?: RequestContext;
  /**
   * Client-side tool definitions. Forwarded once to `subscribeToThread` so
   * the client-js subscription drives the full client-tool execution loop
   * (execute, emit tool-result, continuation) without any logic in React.
   */
  clientTools?: ClientToolsInput;
  onSignalSent?: (signalId: string, preview: string) => void;
  onSignalEcho?: (signalId: string) => void;
  onThreadSignalsUnsupported?: () => void;
  /**
   * Use the agent-signals streaming path (sendSignal + subscribeToThread).
   * Defaults to `false`; set to `true` to opt into thread signals.
   */
  enableThreadSignals?: boolean;
  /** Override the legacy stream route for editor-owned hidden agents. */
  streamPath?: string;
  /**
   * Load stored thread messages through the thread subscription instead of
   * `initialMessages`. The subscription sends them as one `thread-history`
   * chunk and skips run parts already covered by it. Requires thread signals.
   */
  withInitialHistory?: boolean | { perPage?: number };
  /**
   * The thread is not created yet. Nothing is subscribed for it until a send creates it,
   * so a host can name the thread before it exists.
   */
  newThread?: boolean;
  /**
   * The suggestion saved on the thread (`thread.metadata.mastra.promptSuggestion`), shown on load. Not needed with
   * `withInitialHistory`, which brings it along.
   */
  initialPromptSuggestion?: PromptSuggestion;
}

interface SharedArgs {
  coreUserMessages: CoreUserMessage[];
  model?: string;
  requestContext?: RequestContext;
  threadId?: string;
  modelSettings?: ModelSettings;
  signal?: AbortSignal;
  tracingOptions?: TracingOptions;
}

/** JSON-serializable metadata attached to a user message sent through `useChat`. */
export type UserMessageMetadata = NonNullable<SendAgentSignalParams['signal']['metadata']>;

/** Attributes rendered on the user message tag the model sees, e.g. `{ timeZone: 'Asia/Tokyo' }`. */
export type UserMessageAttributes = NonNullable<SendAgentSignalParams['signal']['attributes']>;

export type SendMessageArgs = {
  message: string;
  coreUserMessages?: CoreUserMessage[];
  /**
   * Custom metadata for the user message. It is merged into the optimistic
   * message's `content.metadata` and, on the thread-signals path, sent with the
   * outgoing message. Internal keys (`mode`, `status`, `clientMessageId`) take
   * precedence over user-supplied values.
   */
  metadata?: UserMessageMetadata;
  /**
   * Attributes for the user message tag the model sees. Sent only on the
   * thread-signals path; the legacy `stream`, `generate` and `network` routes
   * have no attributes field and drop them.
   */
  attributes?: UserMessageAttributes;
} & (
  | ({ mode: 'generate' } & Omit<GenerateArgs, 'coreUserMessages'>)
  | ({ mode: 'stream' } & Omit<StreamArgs, 'coreUserMessages'>)
  | ({ mode: 'network' } & Omit<NetworkArgs, 'coreUserMessages'>)
  | ({ mode?: undefined } & Omit<StreamArgs, 'coreUserMessages'>)
);

export type GenerateArgs = SharedArgs & {
  onFinish?: (messages: MastraDBMessage[]) => Promise<void>;
  clientTools?: ClientToolsInput;
  clientToolsResolver?: ClientToolsResolver;
};

export type StreamArgs = SharedArgs & {
  onChunk?: (chunk: ChunkType) => Promise<void>;
  clientTools?: ClientToolsInput;
  clientToolsResolver?: ClientToolsResolver;
  signalId?: string;
  /**
   * Client-generated correlation id stamped on the optimistic pending bubble
   * and the outgoing message metadata so the server echo can reconcile them.
   * `sendMessage` mints one on the thread-signals path; pass your own to keep
   * the id a message you already show is keyed by.
   */
  clientMessageId?: string;
  /** Custom user-message metadata sent alongside the thread signal. */
  metadata?: UserMessageMetadata;
  /** User-message attributes sent alongside the thread signal. */
  attributes?: UserMessageAttributes;
};

export type QueueMessageArgs = {
  message: string;
  /** Keys the queued bubble, e.g. by the id a message the caller already shows is keyed by; one is minted when absent. */
  clientMessageId?: string;
  /** Attributes for the user message tag the model sees. */
  attributes?: UserMessageAttributes;
};

export type NetworkArgs = SharedArgs & {
  onNetworkChunk?: (chunk: NetworkChunkType) => Promise<void>;
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

const getErrorName = (error: unknown) => (isObject(error) && typeof error.name === 'string' ? error.name : undefined);

const isAbortError = (error: unknown) => getErrorName(error) === 'AbortError';

// A Mastra server writes a heartbeat every 25 seconds on a quiet thread stream: one that sends nothing for a minute is
// a connection left on a dead network (a phone that switched networks), and is reopened.
const THREAD_STREAM_IDLE_TIMEOUT_MS = 60_000;

// The text a failure shows, as the accumulator writes it.
const failureText = (error: unknown) => (typeof error === 'string' ? error : JSON.stringify(error));

// Whether the conversation already shows this failure of the run: a stream that reopens after a run failed replays it.
const showsFailure = (conversation: MastraDBMessage[], runId: string, error: unknown) =>
  conversation.some(
    message =>
      message.role === 'assistant' &&
      message.content.metadata?.status === 'error' &&
      message.content.metadata?.runId === runId &&
      message.content.parts.some(part => part.type === 'text' && part.text === failureText(error)),
  );

const threadSubscriptionKey = ({
  agentId,
  resourceId,
  threadId,
  streamPath,
  historyConfigKey,
}: {
  agentId: string;
  resourceId?: string;
  threadId: string;
  streamPath?: string;
  historyConfigKey: string;
}) => `${agentId}:${resourceId ?? ''}:${threadId}:${streamPath ?? ''}:${historyConfigKey}`;

// A caller that already shows the message keys it by this id, so the bubble stays the same element.
const withClientMessageKey = (message: MastraDBMessage, clientMessageId: string | undefined): MastraDBMessage =>
  clientMessageId
    ? {
        ...message,
        content: {
          ...message.content,
          metadata: { ...message.content.metadata, [CLIENT_MESSAGE_ID_KEY]: clientMessageId },
        },
      }
    : message;

// The optimistic bubble of a message the thread stream will echo: the echo finds it by its client key.
const pendingUserMessage = (message: MastraDBMessage, id: string, clientMessageId: string): MastraDBMessage => ({
  ...message,
  id,
  content: {
    ...message.content,
    metadata: {
      ...message.content.metadata,
      mode: 'stream',
      status: 'pending',
      [CLIENT_MESSAGE_ID_KEY]: clientMessageId,
    },
  },
});

// The conversation showing why an older run failed, under that run's own messages: a newer run's chunks go on into the
// last message. A conversation holding none of the run's messages can't place it, and stays as it is.
const withFailureOf = (conversation: MastraDBMessage[], runId: string, failure: MastraDBMessage[]) => {
  const end = conversation.findLastIndex(message => message.content.metadata?.runId === runId) + 1;
  return end === 0 ? conversation : [...conversation.slice(0, end), ...failure, ...conversation.slice(end)];
};

const isThreadSignalUnsupportedError = (error: unknown) => {
  if (!isObject(error)) return false;

  const status = error.status;
  if (status === 404 || status === 405 || status === 501) {
    return true;
  }

  return (
    status === 400 &&
    typeof error.message === 'string' &&
    error.message.includes('No active agent run found for signal target')
  );
};

type DataChunk = Extract<ChunkType, DataChunkType>;

const isDataChunk = (chunk: ChunkType): chunk is DataChunk =>
  typeof chunk.type === 'string' && chunk.type.startsWith('data-');

/**
 * Convert AI-SDK v5 UIMessages returned by the server (generate mode) into
 * `MastraDBMessage[]`, stamping the supplied metadata onto each message's
 * `content.metadata`. Private helper — `useChat` never exposes the AI-SDK
 * shape to consumers.
 */
const dbFromServerUiMessages = (
  uiMessages: AIV5Type.UIMessage[],
  metadata: MastraDBMessageMetadata,
): MastraDBMessage[] =>
  uiMessages.map(uiMsg => {
    const dbMsg = AIV5Adapter.fromUIMessage(uiMsg);
    return {
      ...dbMsg,
      content: {
        ...dbMsg.content,
        metadata: {
          ...(dbMsg.content.metadata ?? {}),
          ...metadata,
        },
      },
    };
  });

export const useChat = ({
  agentId,
  resourceId,
  threadId,
  initialMessages,
  requestContext: propsRequestContext,
  clientTools: hookClientTools,
  onSignalSent,
  onSignalEcho,
  onThreadSignalsUnsupported,
  enableThreadSignals = false,
  streamPath,
  withInitialHistory,
  newThread,
  initialPromptSuggestion,
}: MastraChatProps) => {
  const threadSignalsDisabled = enableThreadSignals === false;
  const _currentRunId = useRef<string | undefined>(undefined);
  // Bumped on every send so a cancel acknowledged after a newer send leaves that send alone.
  const _sendSeq = useRef(0);
  const _onChunk = useRef<((chunk: ChunkType) => Promise<void>) | undefined>(undefined);
  const _networkRunId = useRef<string | undefined>(undefined);
  const _onNetworkChunk = useRef<((chunk: NetworkChunkType) => Promise<void>) | undefined>(undefined);
  const _activeContinuation = useRef<ActiveContinuation>({ requestContext: propsRequestContext });
  // Tracks the active stream (untilIdle) request so a subsequent stream() call
  // can abort the previous one. Without this, a still-open prior stream keeps
  // its background-task pubsub subscription alive and fans events into a second
  // concurrent UI consumer, producing duplicate bg-task events and duplicate
  // continuation turns on the server.
  const _streamAbortRef = useRef<AbortController | null>(null);
  const _threadSubscriptionAbortRef = useRef<AbortController | null>(null);
  const _threadReconnectAttemptsRef = useRef(0);
  // Backoff belongs to one subscription target; another thread starts fresh.
  const _threadReconnectKeyRef = useRef<string | undefined>(undefined);
  const _threadReconnectTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Reopens the thread stream at once, while a reopen waits out its backoff.
  const _threadReconnectNowRef = useRef<(() => void) | undefined>(undefined);
  // Key of the last subscription that opened; a repeat means this is a reconnect.
  const _threadOpenedKeyRef = useRef<string | undefined>(undefined);
  const _threadSubscriptionRef = useRef<{ abort?: () => Promise<boolean> | boolean; unsubscribe?: () => void } | null>(
    null,
  );
  const _threadSubscriptionKeyRef = useRef<string | undefined>(undefined);
  const _threadSubscriptionPromiseRef = useRef<Promise<void> | null>(null);
  const _threadSignalsUnsupportedRef = useRef(false);
  const [messages, setMessages] = useState<MastraDBMessage[]>([]);
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const liveTasks = useRef<TaskItem[] | undefined>(undefined);
  const [toolCallApprovals, setToolCallApprovals] = useState<{
    [toolCallId: string]: { status: 'approved' | 'declined' };
  }>({});
  const [networkToolCallApprovals, setNetworkToolCallApprovals] = useState<{
    [toolName: string]: { status: 'approved' | 'declined' };
  }>({});
  const pendingToolApprovalIdsRef = useRef(new Set<string>());
  const liveApprovalIds = useRef(new Set<string>());
  const liveRunId = useRef<string | undefined>(undefined);
  const abortedRunIds = useRef(new Set<string>());
  const liveRunFinished = useRef(false);
  const pendingRunStatuses = useRef<Map<string, ThreadRunStatusChunk> | undefined>(undefined);
  const [isAwaitingToolApproval, setIsAwaitingToolApproval] = useState(false);

  const baseClient = useMastraClient();
  const [isRunning, setIsRunning] = useState(false);
  // The latest word on a thread's suggestion from its subscription: one saved in its history, one pushed, or none
  // once a run started. Until then the thread shows the suggestion it was loaded with.
  const [threadSuggestion, setThreadSuggestion] = useState<
    { threadId: string | undefined; suggestion: PromptSuggestion | undefined } | undefined
  >(undefined);
  const [subscriptionHistory, setSubscriptionHistory] = useState<
    { key: string; messages: MastraDBMessage[] } | undefined
  >(undefined);
  // `hasMore` from the initial `thread-history` chunk, keyed by the subscription
  // that delivered it so a stale page never describes a different thread or config.
  const [subscriptionPagination, setSubscriptionPagination] = useState<
    { key: string; pagination: { hasMore: boolean } } | undefined
  >(undefined);
  // The open thread's subscription request failure, keyed the same way so it never describes another thread.
  const [subscriptionFailure, setSubscriptionFailure] = useState<{ key: string; error: unknown } | undefined>(
    undefined,
  );
  const historyKey = `${agentId}:${resourceId ?? ''}:${threadId ?? ''}`;
  // The thread this hook currently shows, so a late generate response for another thread is dropped (#33176).
  const historyKeyRef = useRef(historyKey);
  historyKeyRef.current = historyKey;
  // Bumped by every generate, approval and decline so a late reply can tell it was superseded.
  const generateOpRef = useRef(0);
  const historyConfigKey = !withInitialHistory
    ? ''
    : withInitialHistory === true
      ? 'history'
      : `history:${withInitialHistory.perPage ?? ''}`;
  const openSubscriptionKey =
    !threadSignalsDisabled && threadId
      ? threadSubscriptionKey({ agentId, resourceId: resourceId || agentId, threadId, streamPath, historyConfigKey })
      : undefined;
  const initialHistoryPagination: { hasMore: boolean } | undefined =
    withInitialHistory && openSubscriptionKey && subscriptionPagination?.key === openSubscriptionKey
      ? subscriptionPagination.pagination
      : undefined;
  const threadSubscriptionError =
    openSubscriptionKey && subscriptionFailure?.key === openSubscriptionKey ? subscriptionFailure.error : undefined;
  const hydratedMessages =
    withInitialHistory && subscriptionHistory?.key === historyKey ? subscriptionHistory.messages : initialMessages;

  const lastHydration = useRef<
    | {
        agentId: string;
        resourceId?: string;
        threadId?: string;
        initialMessages: MastraChatProps['initialMessages'];
        formattedMessages: MastraDBMessage[];
      }
    | undefined
  >(undefined);

  useEffect(() => {
    const previous = lastHydration.current;
    const sameThread =
      previous?.agentId === agentId && previous.resourceId === resourceId && previous.threadId === threadId;
    if (sameThread && previous.initialMessages === hydratedMessages) return;
    const formattedMessages = resolveInitialMessages(hydratedMessages ?? []);
    lastHydration.current = { agentId, resourceId, threadId, initialMessages: hydratedMessages, formattedMessages };

    if (sameThread) {
      const latestRunId = liveRunId.current;
      setMessages(current =>
        mergeHistoryIntoConversation({
          conversation: current,
          history: formattedMessages,
          previousHistory: previous.formattedMessages,
          latestRunId,
        }),
      );
      setTasks(liveTasks.current ?? extractLatestTasksFromMessages(formattedMessages));
      // History may arrive before the live approval event, but must not undo
      // a live approval decision or terminal event, nor switch the active run.
      const historyRunId = extractRunIdFromMessages(formattedMessages);
      if (liveRunFinished.current) return;
      if (!liveRunId.current && isRunning && historyRunId !== _currentRunId.current) return;
    } else {
      liveTasks.current = undefined;
      liveApprovalIds.current.clear();
      liveRunId.current = undefined;
      liveRunFinished.current = false;
      if (previous) setIsRunning(false);
      setMessages(formattedMessages);
      setTasks(extractLatestTasksFromMessages(formattedMessages));
    }
    const pendingApprovals = extractPendingToolApprovalIdsFromMessages(formattedMessages, liveRunId.current);
    for (const toolCallId of liveApprovalIds.current) {
      if (pendingToolApprovalIdsRef.current.has(toolCallId)) pendingApprovals.add(toolCallId);
      else pendingApprovals.delete(toolCallId);
    }
    pendingToolApprovalIdsRef.current = pendingApprovals;
    setIsAwaitingToolApproval(pendingApprovals.size > 0);
    _currentRunId.current = liveRunId.current ?? extractRunIdFromMessages(formattedMessages);
  }, [agentId, resourceId, threadId, hydratedMessages, isRunning, isAwaitingToolApproval]);

  useEffect(() => {
    _activeContinuation.current = {
      ..._activeContinuation.current,
      requestContext: propsRequestContext,
    };
  }, [propsRequestContext]);

  type SignalContentPart =
    | { type: 'text'; text: string }
    | { type: 'file'; data: string; mediaType: string; filename?: string };
  type UserMessageSignalContents = string | SignalContentPart[];

  const normalizeSignalFileData = (data: string | URL | ArrayBuffer | Uint8Array) => {
    if (data instanceof URL) return data.toString();
    return convertSignalDataToBase64String(data);
  };

  const getSignalContents = (coreUserMessages: CoreUserMessage[]): UserMessageSignalContents => {
    const parts = coreUserMessages.reduce<SignalContentPart[]>((allParts, message) => {
      if (typeof message.content === 'string') {
        allParts.push({ type: 'text', text: message.content });
        return allParts;
      }

      for (const part of message.content) {
        if (part.type === 'text') {
          allParts.push({ type: 'text', text: part.text });
        } else if (part.type === 'file') {
          allParts.push({
            type: 'file',
            data: normalizeSignalFileData(part.data),
            mediaType: part.mimeType,
            ...(part.filename ? { filename: part.filename } : {}),
          });
        } else if (part.type === 'image') {
          allParts.push({
            type: 'file',
            data: normalizeSignalFileData(part.image),
            mediaType: part.mimeType ?? 'image/png',
          });
        }
      }

      return allParts;
    }, []);

    return parts.length === 1 && parts[0]?.type === 'text' ? parts[0].text : parts;
  };

  const markThreadSignalsUnsupported = useCallback(() => {
    _threadSignalsUnsupportedRef.current = true;
    onThreadSignalsUnsupported?.();
  }, [onThreadSignalsUnsupported]);

  const getSignalPreview = (coreUserMessages: CoreUserMessage[]) => {
    const preview = coreUserMessages
      .flatMap(message => {
        if (typeof message.content === 'string') {
          return [message.content];
        }

        return message.content.map(part => {
          if (part.type === 'text') return part.text;
          if (part.type === 'image') return 'Image';
          return part.filename ? `File: ${part.filename}` : 'File';
        });
      })
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();

    return preview || 'Attachment';
  };

  const closeThreadSubscription = useCallback(() => {
    clearTimeout(_threadReconnectTimerRef.current);
    _threadReconnectTimerRef.current = undefined;
    _threadReconnectNowRef.current = undefined;
    const subscription = _threadSubscriptionRef.current;
    if (subscription?.unsubscribe) {
      subscription.unsubscribe();
    } else {
      _threadSubscriptionAbortRef.current?.abort();
    }
    _threadSubscriptionRef.current = null;
    _threadSubscriptionAbortRef.current = null;
    _threadSubscriptionKeyRef.current = undefined;
    _threadSubscriptionPromiseRef.current = null;
    setSubscriptionPagination(undefined);
  }, []);

  const processStreamChunk = useCallback(
    async (chunk: ChunkType, onChunk?: (chunk: ChunkType) => Promise<void>) => {
      const isTerminal = chunk.type === 'finish' || chunk.type === 'abort' || chunk.type === 'error';
      const runId = 'runId' in chunk && typeof chunk.runId === 'string' ? chunk.runId : undefined;
      // Why an older run failed, replayed when the stream reopened after a newer run took over: shown, once, without
      // finishing the newer run.
      if (chunk.type === 'error' && runId && liveRunId.current && runId !== liveRunId.current) {
        setMessages(prev =>
          showsFailure(prev, runId, chunk.payload.error)
            ? prev
            : withFailureOf(
                prev,
                runId,
                accumulateChunk({ chunk, conversation: [], metadata: { mode: 'stream' as const, runId } }),
              ),
        );
        return;
      }
      // A delayed terminal event must not finish another run's message, clear
      // its approvals, or trigger its completion callback.
      if (isTerminal && liveRunId.current && chunk.runId !== liveRunId.current) return;
      // Model output that arrives after its run aborted would reopen the closed
      // reply. Only abort counts: a run that finishes suspended resumes under the
      // same run id. Tool updates addressed by tool-call id still apply.
      if (runId && abortedRunIds.current.has(runId) && LATE_MODEL_OUTPUT.has(chunk.type)) return;
      if (runId && chunk.type === 'abort') abortedRunIds.current.add(runId);
      setMessages(prev => {
        // A failure already shown is replayed when the stream reopens: once is enough.
        if (chunk.type === 'error' && runId && showsFailure(prev, runId, chunk.payload.error)) return prev;
        const metadata = { mode: 'stream' as const, runId };
        const next = accumulateChunk({ chunk, conversation: prev, metadata });
        // A resumed response can already exist in history; explicit framing
        // establishes ownership even when the accumulator deduplicates it.
        if ((chunk.type === 'start' || chunk.type === 'step-start') && chunk.payload?.messageId && runId) {
          return next.map(message =>
            message.id === chunk.payload.messageId && message.role === 'assistant'
              ? { ...message, content: { ...message.content, metadata: { ...message.content.metadata, ...metadata } } }
              : message,
          );
        }
        return next;
      });

      const streamedTasks = extractTasksFromToolResultChunk(chunk) ?? extractTasksFromSignalChunk(chunk);
      if (streamedTasks !== undefined) {
        liveTasks.current = streamedTasks;
        setTasks(streamedTasks);
      }

      if (
        chunk.type === 'data-user-message' &&
        isDataChunk(chunk) &&
        (chunk.data?.type === 'user-message' || chunk.data?.type === 'user') &&
        typeof chunk.data?.id === 'string'
      ) {
        onSignalEcho?.(chunk.data.id);
      }

      if (chunk.type === 'start') {
        setIsRunning(true);
        if ('runId' in chunk && typeof chunk.runId === 'string') {
          if (liveRunId.current !== chunk.runId) liveApprovalIds.current.clear();
          liveRunFinished.current = false;
          liveRunId.current = chunk.runId;
          _currentRunId.current = chunk.runId;
        }
      }

      if (chunk.type === 'tool-call-approval' || chunk.type === 'tool-call-suspended') {
        const toolCallId = chunk.payload?.toolCallId;
        if (typeof toolCallId === 'string') {
          liveApprovalIds.current.add(toolCallId);
          pendingToolApprovalIdsRef.current.add(toolCallId);
          setIsAwaitingToolApproval(true);
        }
        // Some runs (e.g. Inngest durable agents) emit no `start` chunk, so the
        // approval chunk is the only place the run ID reaches the client.
        if (runId) {
          if (!liveRunId.current || liveRunFinished.current) {
            liveRunId.current = runId;
            liveRunFinished.current = false;
          }
          if (liveRunId.current === runId) {
            _currentRunId.current = runId;
          }
        }
        setIsRunning(false);
      }

      if (chunk.type === 'tool-call-resumed') {
        const toolCallId = chunk.payload?.toolCallId;
        if (typeof toolCallId === 'string') {
          // Keep it as a live decision so stale hydrated history can't re-mark it pending.
          liveApprovalIds.current.add(toolCallId);
          pendingToolApprovalIdsRef.current.delete(toolCallId);
          setIsAwaitingToolApproval(pendingToolApprovalIdsRef.current.size > 0);
        }
      }

      if (isTerminal) {
        if (chunk.runId === liveRunId.current) liveRunFinished.current = true;
        for (const toolCallId of pendingToolApprovalIdsRef.current) liveApprovalIds.current.add(toolCallId);
        pendingToolApprovalIdsRef.current.clear();
        setIsAwaitingToolApproval(false);
        setIsRunning(false);
      }

      void (onChunk ?? _onChunk.current)?.(chunk);
    },
    [onSignalEcho],
  );

  const ensureThreadSubscription = useCallback(
    async ({ threadId, resourceId }: { threadId: string; resourceId?: string }) => {
      const subscriptionKey = threadSubscriptionKey({ agentId, resourceId, threadId, streamPath, historyConfigKey });
      if (_threadSubscriptionKeyRef.current === subscriptionKey && _threadSubscriptionPromiseRef.current) {
        await _threadSubscriptionPromiseRef.current;
        return;
      }

      // A reopened subscription re-sends the running run's unsaved steps, which
      // the screen may already show, so it always asks for history first.
      const isReconnect = _threadOpenedKeyRef.current === subscriptionKey;
      if (_threadReconnectKeyRef.current !== subscriptionKey) {
        _threadReconnectKeyRef.current = subscriptionKey;
        _threadReconnectAttemptsRef.current = 0;
      }
      closeThreadSubscription();
      const subscriptionAbort = new AbortController();
      _threadSubscriptionAbortRef.current = subscriptionAbort;
      _threadSubscriptionKeyRef.current = subscriptionKey;

      // Release the cached subscription state, but only while this attempt
      // still owns it — a newer attempt cleans up after itself.
      const releaseSubscriptionRefs = () => {
        if (_threadSubscriptionAbortRef.current !== subscriptionAbort) return;
        _threadSubscriptionRef.current = null;
        _threadSubscriptionAbortRef.current = null;
        _threadSubscriptionKeyRef.current = undefined;
        _threadSubscriptionPromiseRef.current = null;
        setSubscriptionPagination(undefined);
      };

      // Reopen after the stream ends or fails without us closing it (proxy
      // timeout, deploy, network drop), or signals that arrive while idle
      // never show until reload. Only the attempt that owned the refs retries.
      const scheduleReconnect = (owned: boolean) => {
        if (!owned || subscriptionAbort.signal.aborted) return;
        const attempt = _threadReconnectAttemptsRef.current++;
        const reopen = () => {
          clearTimeout(_threadReconnectTimerRef.current);
          _threadReconnectTimerRef.current = undefined;
          _threadReconnectNowRef.current = undefined;
          if (_threadSubscriptionAbortRef.current !== null) return;
          void ensureThreadSubscription({ threadId, resourceId }).catch(() => {});
        };
        _threadReconnectTimerRef.current = setTimeout(reopen, Math.min(500 * 2 ** attempt, 10_000));
        _threadReconnectNowRef.current = reopen;
      };

      const clientWithAbort = new MastraClient({
        ...baseClient!.options,
        abortSignal: subscriptionAbort.signal,
      });
      const subscriptionAgent = clientWithAbort.getAgent(agentId, undefined, { stream: streamPath });

      _threadSubscriptionPromiseRef.current = subscriptionAgent
        .subscribeToThread({
          resourceId,
          threadId,
          withRunStatus: true,
          ...(withInitialHistory ? { withInitialHistory } : isReconnect ? { withInitialHistory: true } : {}),
        })
        .then(response => {
          const subscription = response;
          if (_threadSubscriptionAbortRef.current !== subscriptionAbort) {
            subscription.unsubscribe();
            return;
          }
          _threadOpenedKeyRef.current = subscriptionKey;

          _threadSubscriptionRef.current = subscription;
          setSubscriptionFailure(undefined);
          void subscription
            .processDataStream({
              idleTimeoutMs: THREAD_STREAM_IDLE_TIMEOUT_MS,
              onChunk: chunk => {
                // History arrives on every reopen, so only live chunks prove the
                // stream is healthy; otherwise accept-then-close never backs off.
                if (chunk.type !== 'thread-history') _threadReconnectAttemptsRef.current = 0;
                if (chunk.type === 'data-prompt-suggestion' && isDataChunk(chunk)) {
                  const pushed = readPushedPromptSuggestion(chunk.data);
                  if (pushed?.threadId === threadId) setThreadSuggestion({ threadId, suggestion: pushed });
                  return;
                }
                if (chunk.type === 'start') setThreadSuggestion({ threadId, suggestion: undefined });
                if (chunk.type === 'thread-history') {
                  const saved = readPromptSuggestion(chunk.payload.promptSuggestion);
                  if (saved) setThreadSuggestion({ threadId, suggestion: saved });
                  // The run that was streaming when the connection dropped.
                  const interruptedRunId =
                    chunk.payload.activeRunId ?? (liveRunFinished.current ? undefined : liveRunId.current);
                  if (_threadSubscriptionAbortRef.current === subscriptionAbort) {
                    const { hasMore, activeRunId } = chunk.payload;
                    // The run kept showing as running while the stream was down: the reopened stream's history
                    // says whether it is still going. One that isn't ended meanwhile; its messages are stored.
                    if (
                      isReconnect &&
                      liveRunId.current &&
                      !liveRunFinished.current &&
                      activeRunId !== liveRunId.current
                    ) {
                      if (activeRunId) {
                        // Another run took the thread over, so the interrupted one and the approvals it waited on are
                        // over.
                        for (const toolCallId of pendingToolApprovalIdsRef.current)
                          liveApprovalIds.current.add(toolCallId);
                        pendingToolApprovalIdsRef.current.clear();
                        setIsAwaitingToolApproval(false);
                      }
                      // With no run, one waiting on an approval may still wait: its outcome will say.
                      if (activeRunId || pendingToolApprovalIdsRef.current.size === 0) {
                        liveRunFinished.current = true;
                        setIsRunning(false);
                      }
                    }
                    if (
                      activeRunId &&
                      activeRunId !== liveRunId.current &&
                      (!liveRunId.current || liveRunFinished.current)
                    ) {
                      liveRunId.current = activeRunId;
                      liveRunFinished.current = false;
                      _currentRunId.current = activeRunId;
                      setIsRunning(pendingToolApprovalIdsRef.current.size === 0);
                    }
                    if (withInitialHistory) {
                      setSubscriptionPagination(
                        typeof hasMore === 'boolean' ? { key: subscriptionKey, pagination: { hasMore } } : undefined,
                      );
                    }
                  }
                  // Merge history into `messages` now, as a queued update, so the
                  // live chunks right behind it accumulate onto the stored parts.
                  const history = resolveInitialMessages(chunk.payload.messages);
                  if (!withInitialHistory) {
                    setMessages(current =>
                      mergeReconnectHistory({ conversation: current, history, runId: interruptedRunId }),
                    );
                    return;
                  }
                  const previousHistory = lastHydration.current?.formattedMessages ?? [];
                  // The run the page follows now: history's active run, adopted above, or the one it followed last.
                  const latestRunId = liveRunId.current;
                  setMessages(current =>
                    mergeHistoryIntoConversation({
                      conversation: current,
                      history,
                      previousHistory,
                      activeRunId: isReconnect ? interruptedRunId : undefined,
                      latestRunId,
                    }),
                  );
                  setSubscriptionHistory({
                    key: `${agentId}:${resourceId ?? ''}:${threadId}`,
                    messages: chunk.payload.messages,
                  });
                  return;
                }
                if (chunk.type === 'thread-run-status') {
                  if (chunk.runId !== liveRunId.current) {
                    pendingRunStatuses.current?.set(chunk.runId, chunk);
                    return;
                  }
                  setIsRunning(false);
                  if (chunk.payload.status !== 'suspended') {
                    liveRunFinished.current = true;
                    for (const toolCallId of pendingToolApprovalIdsRef.current) liveApprovalIds.current.add(toolCallId);
                    pendingToolApprovalIdsRef.current.clear();
                    setIsAwaitingToolApproval(false);
                  }
                  return;
                }
                return processStreamChunk(chunk);
              },
            })
            .catch(error => {
              // The stream dropped (network, proxy, deploy): it reopens, and its history settles the run. Marking
              // the run idle now would show a reply the server is still writing as stopped.
              if (!isAbortError(error)) console.error('[useChat] Thread subscription failed', error);
            })
            .finally(() => {
              if (_threadSubscriptionRef.current === subscription) {
                _threadSubscriptionRef.current = null;
              }
              const ownsSubscription = _threadSubscriptionAbortRef.current === subscriptionAbort;
              releaseSubscriptionRefs();
              scheduleReconnect(ownsSubscription);
            });
        })
        .catch(error => {
          // Release on every failure so the next call retries with a fresh
          // fetch instead of re-awaiting this rejected promise. Without this,
          // an aborted mount-time subscribe strands the channel and the reply
          // never arrives until reload (issue #18768).
          const ownsSubscription = _threadSubscriptionAbortRef.current === subscriptionAbort;
          releaseSubscriptionRefs();

          if (isThreadSignalUnsupportedError(error)) {
            markThreadSignalsUnsupported();
            return;
          }
          if (!isAbortError(error)) {
            console.error('[useChat] Thread subscription failed', error);
            // Reopening failed (still offline): the run stays as it was until a stream opens and says.
            // Keep the first failure for this key: a new object would re-render, and a caller passing new
            // callbacks every render would re-run the subscribe effect and retry without end.
            if (ownsSubscription) {
              setSubscriptionFailure(current =>
                current?.key === subscriptionKey ? current : { key: subscriptionKey, error },
              );
            }
            scheduleReconnect(ownsSubscription);
          }
          throw error;
        });

      await _threadSubscriptionPromiseRef.current;
    },
    [
      agentId,
      baseClient,
      closeThreadSubscription,
      historyConfigKey,
      markThreadSignalsUnsupported,
      processStreamChunk,
      streamPath,
      withInitialHistory,
    ],
  );

  useEffect(() => {
    _threadSignalsUnsupportedRef.current = false;
    return closeThreadSubscription;
  }, [agentId, resourceId, threadId, closeThreadSubscription]);

  // The network came back, or the page came back to the foreground (a phone pauses pages in the background): a reopen
  // waiting out its backoff goes now.
  useEffect(() => {
    const reopenNow = () => _threadReconnectNowRef.current?.();
    const reopenIfVisible = () => {
      if (document.visibilityState === 'visible') reopenNow();
    };
    window.addEventListener('online', reopenNow);
    document.addEventListener('visibilitychange', reopenIfVisible);
    return () => {
      window.removeEventListener('online', reopenNow);
      document.removeEventListener('visibilitychange', reopenIfVisible);
    };
  }, []);

  useEffect(() => {
    if (!threadId || threadSignalsDisabled) {
      closeThreadSubscription();
      return;
    }
    // A thread that does not exist yet has nothing to follow. Its first send opens the subscription, so a draft
    // that is never sent holds no live connection.
    if (newThread) {
      if (_threadSubscriptionKeyRef.current !== openSubscriptionKey) closeThreadSubscription();
      return;
    }

    void ensureThreadSubscription({ threadId, resourceId: resourceId || agentId }).catch(error => {
      if (!isAbortError(error)) {
        console.error('[useChat] Thread subscription failed', error);
      }
    });
  }, [
    agentId,
    closeThreadSubscription,
    ensureThreadSubscription,
    newThread,
    openSubscriptionKey,
    resourceId,
    threadId,
    threadSignalsDisabled,
  ]);

  const generate = async ({
    coreUserMessages,
    model,
    requestContext,
    threadId,
    modelSettings,
    signal,
    onFinish,
    tracingOptions,
    clientTools,
    clientToolsResolver,
  }: GenerateArgs) => {
    const op = generateOpRef.current;
    const {
      frequencyPenalty,
      presencePenalty,
      maxRetries,
      maxTokens,
      temperature,
      topK,
      topP,
      instructions,
      system,
      providerOptions,
      maxSteps,
      requireToolApproval,
    } = modelSettings || {};
    const resolvedRequestContext = requestContext ?? propsRequestContext;
    const resolvedClientTools = clientTools ?? hookClientTools;
    _activeContinuation.current = {
      model,
      requestContext: resolvedRequestContext,
    };
    setIsRunning(true);

    const clientWithAbort = new MastraClient({
      ...baseClient!.options,
      abortSignal: signal,
    });

    const agent = clientWithAbort.getAgent(agentId, undefined, { stream: streamPath });

    const runId = uuid();
    _currentRunId.current = runId;
    const requestHistoryKey = historyKeyRef.current;

    const response = await agent.generate(coreUserMessages, {
      model,
      runId,
      maxSteps,
      modelSettings: {
        frequencyPenalty,
        presencePenalty,
        maxRetries,
        maxOutputTokens: maxTokens,
        temperature,
        topK,
        topP,
      },
      instructions,
      system,
      requestContext: resolvedRequestContext,
      ...(threadId ? { memory: { thread: threadId, resource: resourceId || agentId } } : {}),
      providerOptions,
      tracingOptions,
      requireToolApproval,
      clientTools: resolvedClientTools,
      clientToolsResolver,
    });

    // A newer request or a thread switch happened while this one was in flight; drop its reply.
    if (_currentRunId.current !== runId || generateOpRef.current !== op) return;
    if (historyKeyRef.current !== requestHistoryKey) {
      setIsRunning(false);
      return;
    }

    // Check if suspended for tool approval
    if (response.finishReason === 'suspended' && response.suspendPayload) {
      const { toolCallId, toolName, args } = response.suspendPayload;

      // Add uiMessages with requireApprovalMetadata so UI shows approval buttons
      if (response.response?.uiMessages) {
        const dbMessages = dbFromServerUiMessages(response.response.uiMessages, {
          mode: 'generate',
          requireApprovalMetadata: {
            [toolName]: { toolCallId, toolName, args },
          },
        });

        setMessages(prev => [...prev, ...dbMessages]);
      }

      // Set isRunning to false so approval buttons are enabled
      // The approval/decline functions will set isRunning to true when clicked
      setIsRunning(false);
      return;
    }

    setIsRunning(false);

    if (response && 'uiMessages' in response.response && response.response.uiMessages) {
      const dbMessages = dbFromServerUiMessages(response.response.uiMessages, { mode: 'generate' });
      void onFinish?.(dbMessages);
      setMessages(prev => [...prev, ...dbMessages]);
    }
  };

  const stream = async ({
    coreUserMessages,
    model,
    requestContext,
    threadId,
    onChunk,
    modelSettings,
    signal,
    tracingOptions,
    clientTools,
    clientToolsResolver,
    signalId,
    clientMessageId,
    metadata,
    attributes,
  }: StreamArgs) => {
    const {
      frequencyPenalty,
      presencePenalty,
      maxRetries,
      maxTokens,
      temperature,
      topK,
      topP,
      instructions,
      system,
      providerOptions,
      maxSteps,
      requireToolApproval,
    } = modelSettings || {};

    const resolvedRequestContext = requestContext ?? propsRequestContext;
    const resolvedClientTools = clientTools ?? hookClientTools;
    const signalContinuationOptions: SignalContinuationOptions = {
      model,
      maxSteps,
      modelSettings: {
        frequencyPenalty,
        presencePenalty,
        maxRetries,
        maxOutputTokens: maxTokens,
        temperature,
        topK,
        topP,
      },
      instructions,
      system,
      providerOptions,
      requireToolApproval,
      tracingOptions,
    };
    _activeContinuation.current = {
      model,
      requestContext: resolvedRequestContext,
    };
    setIsRunning(true);

    _streamAbortRef.current?.abort();
    const internalAbort = new AbortController();
    _streamAbortRef.current = internalAbort;

    if (signal) {
      if (signal.aborted) internalAbort.abort();
      else signal.addEventListener('abort', () => internalAbort.abort(), { once: true });
    }

    const clientWithAbort = new MastraClient({
      ...baseClient!.options,
      abortSignal: internalAbort.signal,
    });

    const agent = clientWithAbort.getAgent(agentId, undefined, { stream: streamPath });

    // Stop (or a newer send) aborts this controller on purpose; that ends the send, it doesn't fail it.
    // A caller-supplied signal keeps normal fetch semantics and still rejects.
    const stoppedHere = (error: unknown) => isAbortError(error) && internalAbort.signal.aborted && !signal?.aborted;
    const releaseRunning = () => {
      // A newer send owns the running state once it has replaced this controller.
      if (!_streamAbortRef.current || _streamAbortRef.current === internalAbort) setIsRunning(false);
    };
    const settleStopped = () => {
      releaseRunning();
      // The server never confirmed this turn, so its optimistic bubble must not stay pending.
      if (signalId) {
        setMessages(s => s.filter(m => !(m.id === signalId && m.content.metadata?.status === 'pending')));
      }
    };

    const streamWithLegacyRoute = async () => {
      try {
        await runLegacyRoute();
      } catch (error) {
        if (!stoppedHere(error)) throw error;
        settleStopped();
      }
    };

    const runLegacyRoute = async () => {
      const runId = uuid();
      _currentRunId.current = runId;
      const response = await agent.stream(coreUserMessages, {
        model,
        runId,
        maxSteps,
        untilIdle: true,
        modelSettings: {
          frequencyPenalty,
          presencePenalty,
          maxRetries,
          maxOutputTokens: maxTokens,
          temperature,
          topK,
          topP,
        },
        instructions,
        system,
        requestContext: resolvedRequestContext,
        ...(threadId ? { memory: { thread: threadId, resource: resourceId || agentId } } : {}),
        providerOptions,
        requireToolApproval,
        tracingOptions,
        clientTools: resolvedClientTools,
        clientToolsResolver,
      });

      _onChunk.current = onChunk;
      _currentRunId.current = runId;

      await response.processDataStream({
        onChunk: chunk => processStreamChunk(chunk, onChunk),
      });

      if (_streamAbortRef.current === internalAbort) {
        _streamAbortRef.current = null;
      }
      releaseRunning();
    };

    // The turn goes out on the legacy route instead: its bubble stays, no longer pending, under the same key.
    const sendPendingOnLegacyRoute = async () => {
      setMessages(prev => [
        ...prev.filter(message => message.id !== signalId),
        withClientMessageKey(fromCoreUserMessagesToMastraDBMessage(coreUserMessages), clientMessageId),
      ]);
      await streamWithLegacyRoute();
    };

    if (!threadId || _threadSignalsUnsupportedRef.current || threadSignalsDisabled) {
      await streamWithLegacyRoute();
      return;
    }

    _onChunk.current = onChunk;

    await ensureThreadSubscription({ threadId, resourceId: resourceId || agentId });

    if (_threadSignalsUnsupportedRef.current) {
      await sendPendingOnLegacyRoute();
      return;
    }

    const resolvedSignalId = signalId ?? uuid();
    const messageContents = getSignalContents(coreUserMessages);
    // RequestContext serializes to a plain record via its toJSON(), but the class has no
    // index signature, so it isn't assignable to the generated `Record<string, unknown>` body type.
    const requestContextRecord = resolvedRequestContext as Record<string, unknown> | undefined;
    const streamOptions = {
      model,
      maxSteps,
      modelSettings: {
        frequencyPenalty,
        presencePenalty,
        maxRetries,
        maxOutputTokens: maxTokens,
        temperature,
        topK,
        topP,
      },
      instructions,
      system,
      requestContext: requestContextRecord,
      providerOptions: providerOptions as any,
      requireToolApproval,
      tracingOptions,
      clientTools: resolvedClientTools,
      clientToolsResolver,
    };

    const liveRunIdBeforeSend = liveRunId.current;
    // An outcome can reach SSE before the acceptance response supplies its run ID.
    const earlyRunStatuses = new Map<string, ThreadRunStatusChunk>();
    pendingRunStatuses.current = earlyRunStatuses;
    try {
      const result = await agent.sendMessage({
        message:
          clientMessageId || metadata || attributes
            ? {
                contents: messageContents,
                ...(attributes ? { attributes } : {}),
                metadata: { ...metadata, ...(clientMessageId ? { [CLIENT_MESSAGE_ID_KEY]: clientMessageId } : {}) },
              }
            : messageContents,
        resourceId: resourceId || agentId,
        threadId,
        ifIdle: {
          streamOptions: {
            ...signalContinuationOptions,
            requestContext: requestContextRecord,
            clientTools: resolvedClientTools,
            clientToolsResolver,
          },
        },
      });
      // SSE may already have finished this run or moved on while the request was pending.
      if (
        _streamAbortRef.current === internalAbort &&
        liveRunId.current === liveRunIdBeforeSend &&
        liveRunId.current !== result.runId
      ) {
        liveApprovalIds.current.clear();
        liveRunId.current = result.runId;
        liveRunFinished.current = false;
        _currentRunId.current = result.runId;
        setIsRunning(true);
        const earlyStatus = earlyRunStatuses.get(result.runId);
        if (earlyStatus) {
          setIsRunning(false);
          if (earlyStatus.payload.status !== 'suspended') {
            liveRunFinished.current = true;
            for (const toolCallId of pendingToolApprovalIdsRef.current) liveApprovalIds.current.add(toolCallId);
            pendingToolApprovalIdsRef.current.clear();
            setIsAwaitingToolApproval(false);
          }
        }
      }
      const echoedSignalId =
        result.signal &&
        typeof result.signal === 'object' &&
        'id' in result.signal &&
        typeof result.signal.id === 'string'
          ? result.signal.id
          : resolvedSignalId;
      onSignalSent?.(echoedSignalId, getSignalPreview(coreUserMessages));
      if (pendingToolApprovalIdsRef.current.size > 0) {
        setIsRunning(false);
      }
    } catch (error) {
      if (stoppedHere(error)) {
        settleStopped();
        return;
      }
      if (isThreadSignalUnsupportedError(error)) {
        try {
          await agent.sendSignal({
            signal: {
              id: resolvedSignalId,
              type: 'user-message',
              contents: messageContents,
              ...(attributes ? { attributes } : {}),
              ...(clientMessageId || metadata
                ? {
                    metadata: { ...metadata, ...(clientMessageId ? { [CLIENT_MESSAGE_ID_KEY]: clientMessageId } : {}) },
                  }
                : {}),
            },
            resourceId: resourceId || agentId,
            threadId,
            ifIdle: { streamOptions },
          });
          onSignalSent?.(resolvedSignalId, getSignalPreview(coreUserMessages));
          return;
        } catch (signalError) {
          onSignalEcho?.(resolvedSignalId);
          if (stoppedHere(signalError)) {
            settleStopped();
            return;
          }
          if (isThreadSignalUnsupportedError(signalError)) {
            markThreadSignalsUnsupported();
            await sendPendingOnLegacyRoute();
            return;
          }
          throw signalError;
        }
      }
      throw error;
    } finally {
      if (pendingRunStatuses.current === earlyRunStatuses) pendingRunStatuses.current = undefined;
    }

    if (_streamAbortRef.current === internalAbort) {
      _streamAbortRef.current = null;
    }
  };

  const network = async ({
    coreUserMessages,
    model,
    requestContext,
    threadId,
    onNetworkChunk,
    modelSettings,
    signal,
    tracingOptions,
  }: NetworkArgs) => {
    const { frequencyPenalty, presencePenalty, maxRetries, maxTokens, temperature, topK, topP, maxSteps } =
      modelSettings || {};

    const resolvedRequestContext = requestContext ?? propsRequestContext;
    _activeContinuation.current = {
      model,
      requestContext: resolvedRequestContext,
    };
    setIsRunning(true);

    const clientWithAbort = new MastraClient({
      ...baseClient!.options,
      abortSignal: signal,
    });

    const agent = clientWithAbort.getAgent(agentId, undefined, { stream: streamPath });

    const runId = uuid();
    _currentRunId.current = runId;

    const response = await agent.network(coreUserMessages, {
      model,
      maxSteps,
      modelSettings: {
        frequencyPenalty,
        presencePenalty,
        maxRetries,
        maxOutputTokens: maxTokens,
        temperature,
        topK,
        topP,
      },
      runId,
      requestContext: resolvedRequestContext,
      ...(threadId ? { memory: { thread: threadId, resource: resourceId || agentId } } : {}),
      tracingOptions,
    });

    _onNetworkChunk.current = onNetworkChunk;
    _networkRunId.current = runId;

    // Accumulate network chunks into `messages` as `MastraDBMessage` (temporary
    // bridge until the next major), while still forwarding chunks to the
    // consumer for side-effects (OM, working memory, thread list, errors).
    await response.processDataStream({
      onChunk: async (chunk: NetworkChunkType) => {
        setMessages(prev =>
          accumulateNetworkChunk({ chunk, conversation: prev, metadata: { mode: 'network', runId } }),
        );
        void onNetworkChunk?.(chunk);
      },
    });

    setMessages(prev => finishStreamingAssistantMessage(prev));
    setIsRunning(false);
  };

  const handleCancelRun = () => {
    const runId = _currentRunId.current;
    const sendSeq = _sendSeq.current;
    const agent = baseClient?.getAgent(agentId);
    const threadSubscription = _threadSubscriptionRef.current;
    const streamAbort = _streamAbortRef.current;
    const cancellationAbort = new AbortController();
    const timeout = setTimeout(
      () => cancellationAbort.abort(new Error('Agent run cancellation was not acknowledged')),
      10_000,
    );
    // Stop execution explicitly: aborting the HTTP request only detaches a durable observer.
    const cancellation = (async () => {
      if (agent && runId) {
        while (true) {
          cancellationAbort.signal.throwIfAborted();
          const options = { signal: cancellationAbort.signal };
          const result = threadId
            ? await agent.abortThread({ threadId, resourceId: resourceId || agentId, expectedRunId: runId }, options)
            : await agent.abortRun(runId, options);
          // A run that already finished cannot be stopped, so the server reports it as terminal. Retrying
          // would never change the answer, and the run is over, so treat it like an acknowledged abort.
          if (result.aborted || result.reason === 'finished') return;
          // Stop can overtake stream registration. Keep the request alive until cancellation is applied.
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }
      // A send made while the abort was pending now streams over this subscription; keep it open.
      if (_sendSeq.current === sendSeq) await threadSubscription?.abort?.();
    })()
      .catch(error => {
        // Older servers and non-durable agents still stop when their HTTP request is aborted.
        if (isObject(error) && (error.status === 404 || error.status === 501)) return;
        throw error;
      })
      .then(
        () => {
          clearTimeout(timeout);
          streamAbort?.abort();
          if (_streamAbortRef.current === streamAbort) _streamAbortRef.current = null;
        },
        error => {
          clearTimeout(timeout);
          // Without a subscription to keep watching, the HTTP stream is the only way left to stop the run.
          if (!(threadSubscription && runId)) {
            streamAbort?.abort();
            if (_streamAbortRef.current === streamAbort) _streamAbortRef.current = null;
          }
          throw error;
        },
      );
    void cancellation.catch(error => console.error('[useChat] Failed to abort agent run', error));
    const resetRun = () => {
      closeThreadSubscription();
      setMessages(prev => finishStreamingAssistantMessage(prev));
      liveRunFinished.current = true;
      pendingToolApprovalIdsRef.current.clear();
      setIsAwaitingToolApproval(false);
      setIsRunning(false);
      _currentRunId.current = undefined;
      _onChunk.current = undefined;
      _networkRunId.current = undefined;
      _onNetworkChunk.current = undefined;
      _activeContinuation.current = {};
    };
    // With a live thread subscription the run keeps going until the server applies the abort. Stay
    // running and keep streaming its steps until then, so side effects it still performs are shown.
    if (!(threadSubscription && runId)) {
      resetRun();
      return cancellation;
    }
    const resetIfStillOurs = () => {
      if (
        _sendSeq.current === sendSeq &&
        _currentRunId.current === runId &&
        _threadSubscriptionRef.current === threadSubscription
      ) {
        resetRun();
      }
    };
    // An abort the server never confirmed may leave the run executing, so keep observing it over the
    // subscription until a terminal event arrives. The rejection is reported once, by the catch above.
    void cancellation.then(resetIfStillOurs, () => {});
    return cancellation;
  };

  const approveToolCall = async (toolCallId: string, resumeData?: unknown) => {
    const onChunk = _onChunk.current;
    const currentRunId = _currentRunId.current;
    const continuation = _activeContinuation.current;

    if (!currentRunId)
      return console.info('[approveToolCall] approveToolCall can only be called after a stream has started');

    setIsRunning(true);
    setToolCallApprovals(prev => ({ ...prev, [toolCallId]: { status: 'approved' } }));

    const agent = baseClient.getAgent(agentId, undefined, { stream: streamPath });
    if (_threadSubscriptionKeyRef.current && threadId) {
      try {
        await agent.sendToolApproval({
          resourceId: resourceId || agentId,
          threadId,
          toolCallId,
          approved: true,
          ...(continuation.model !== undefined ? { streamOptions: { model: continuation.model } } : {}),
          ...(resumeData !== undefined ? { resumeData } : {}),
          requestContext: continuation.requestContext,
        });
        liveRunId.current ??= currentRunId;
        liveApprovalIds.current.add(toolCallId);
        pendingToolApprovalIdsRef.current.delete(toolCallId);
        setIsAwaitingToolApproval(pendingToolApprovalIdsRef.current.size > 0);
        // The acknowledgement only means the decision was accepted. Once no approvals are pending the run resumes,
        // and its stream settles running; a restarted server may not stream a new `start` for it.
        if (pendingToolApprovalIdsRef.current.size > 0) setIsRunning(false);
      } catch (error) {
        setToolCallApprovals(prev => {
          const next = { ...prev };
          delete next[toolCallId];
          return next;
        });
        setIsRunning(false);
        throw error;
      }
      return;
    }

    try {
      const response =
        resumeData !== undefined
          ? await agent.resumeStream(resumeData as Parameters<typeof agent.resumeStream>[0], {
              runId: currentRunId,
              toolCallId,
              ...continuation,
            })
          : await agent.approveToolCall({
              runId: currentRunId,
              toolCallId,
              ...continuation,
            });

      await response.processDataStream({
        onChunk: async (chunk: ChunkType) => {
          await processStreamChunk(chunk, onChunk);
        },
      });
      setIsRunning(false);
    } catch (error) {
      setToolCallApprovals(prev => {
        const next = { ...prev };
        delete next[toolCallId];
        return next;
      });
      setIsRunning(false);
      throw error;
    }
  };

  const declineToolCall = async (toolCallId: string) => {
    const onChunk = _onChunk.current;
    const currentRunId = _currentRunId.current;
    const continuation = _activeContinuation.current;

    if (!currentRunId)
      return console.info('[declineToolCall] declineToolCall can only be called after a stream has started');

    setIsRunning(true);
    setToolCallApprovals(prev => ({ ...prev, [toolCallId]: { status: 'declined' } }));
    const agent = baseClient.getAgent(agentId, undefined, { stream: streamPath });
    if (_threadSubscriptionKeyRef.current && threadId) {
      try {
        await agent.sendToolApproval({
          resourceId: resourceId || agentId,
          threadId,
          toolCallId,
          approved: false,
          ...(continuation.model !== undefined ? { streamOptions: { model: continuation.model } } : {}),
          requestContext: continuation.requestContext,
        });
        liveRunId.current ??= currentRunId;
        liveApprovalIds.current.add(toolCallId);
        pendingToolApprovalIdsRef.current.delete(toolCallId);
        setIsAwaitingToolApproval(pendingToolApprovalIdsRef.current.size > 0);
        if (pendingToolApprovalIdsRef.current.size > 0) setIsRunning(false);
      } catch (error) {
        setToolCallApprovals(prev => {
          const next = { ...prev };
          delete next[toolCallId];
          return next;
        });
        setIsRunning(false);
        throw error;
      }
      return;
    }

    try {
      const response = await agent.declineToolCall({
        runId: currentRunId,
        toolCallId,
        ...continuation,
      });

      await response.processDataStream({
        onChunk: async (chunk: ChunkType) => {
          await processStreamChunk(chunk, onChunk);
        },
      });
      setIsRunning(false);
    } catch (error) {
      setToolCallApprovals(prev => {
        const next = { ...prev };
        delete next[toolCallId];
        return next;
      });
      setIsRunning(false);
      throw error;
    }
  };

  const approveToolCallGenerate = async (toolCallId: string) => {
    const currentRunId = _currentRunId.current;
    const continuation = _activeContinuation.current;

    if (!currentRunId)
      return console.info(
        '[approveToolCallGenerate] approveToolCallGenerate can only be called after a generate has started',
      );

    setIsRunning(true);
    setToolCallApprovals(prev => ({ ...prev, [toolCallId]: { status: 'approved' } }));

    const agent = baseClient.getAgent(agentId, undefined, { stream: streamPath });
    const op = ++generateOpRef.current;
    try {
      const requestHistoryKey = historyKeyRef.current;
      const response = await agent.approveToolCallGenerate({
        runId: currentRunId,
        toolCallId,
        ...continuation,
      });
      if (generateOpRef.current !== op) return;
      if (historyKeyRef.current !== requestHistoryKey) {
        setIsRunning(false);
        return;
      }

      if (response && 'uiMessages' in response.response && response.response.uiMessages) {
        const dbMessages = dbFromServerUiMessages(response.response.uiMessages, { mode: 'generate' });
        setMessages(prev => [...prev, ...dbMessages]);
      }

      setIsRunning(false);
    } catch (error) {
      // Drop the optimistic approval and stop running so the user can retry
      // instead of being stuck behind a failed request (#33072).
      setToolCallApprovals(prev => {
        const next = { ...prev };
        delete next[toolCallId];
        return next;
      });
      if (generateOpRef.current === op) setIsRunning(false);
      throw error;
    }
  };

  const declineToolCallGenerate = async (toolCallId: string) => {
    const currentRunId = _currentRunId.current;
    const continuation = _activeContinuation.current;

    if (!currentRunId)
      return console.info(
        '[declineToolCallGenerate] declineToolCallGenerate can only be called after a generate has started',
      );

    setIsRunning(true);
    setToolCallApprovals(prev => ({ ...prev, [toolCallId]: { status: 'declined' } }));

    const agent = baseClient.getAgent(agentId, undefined, { stream: streamPath });
    const op = ++generateOpRef.current;
    try {
      const requestHistoryKey = historyKeyRef.current;
      const response = await agent.declineToolCallGenerate({
        runId: currentRunId,
        toolCallId,
        ...continuation,
      });
      if (generateOpRef.current !== op) return;
      if (historyKeyRef.current !== requestHistoryKey) {
        setIsRunning(false);
        return;
      }

      if (response && 'uiMessages' in response.response && response.response.uiMessages) {
        const dbMessages = dbFromServerUiMessages(response.response.uiMessages, { mode: 'generate' });
        setMessages(prev => [...prev, ...dbMessages]);
      }

      setIsRunning(false);
    } catch (error) {
      // Drop the optimistic decline and stop running so the user can retry
      // instead of being stuck behind a failed request (#33072).
      setToolCallApprovals(prev => {
        const next = { ...prev };
        delete next[toolCallId];
        return next;
      });
      if (generateOpRef.current === op) setIsRunning(false);
      throw error;
    }
  };

  const approveNetworkToolCall = async (toolName: string, runId?: string) => {
    const onNetworkChunk = _onNetworkChunk.current;
    const networkRunId = runId || _networkRunId.current;
    const continuation = _activeContinuation.current;

    if (!networkRunId)
      return console.info(
        '[approveNetworkToolCall] approveNetworkToolCall can only be called after a network stream has started',
      );

    _currentRunId.current = networkRunId;
    setIsRunning(true);
    const approvalKey = runId ? `${runId}-${toolName}` : toolName;
    setNetworkToolCallApprovals(prev => ({
      ...prev,
      [approvalKey]: { status: 'approved' },
    }));

    try {
      const agent = baseClient.getAgent(agentId, undefined, { stream: streamPath });
      const response = await agent.approveNetworkToolCall({
        runId: networkRunId,
        ...continuation,
      });

      await response.processDataStream({
        onChunk: async (chunk: NetworkChunkType) => {
          setMessages(prev =>
            accumulateNetworkChunk({ chunk, conversation: prev, metadata: { mode: 'network', runId: networkRunId } }),
          );
          void onNetworkChunk?.(chunk);
        },
      });

      setMessages(prev => finishStreamingAssistantMessage(prev));
      setIsRunning(false);
    } catch (error) {
      // Drop the optimistic decision and stop running so the user can retry (#33072).
      setNetworkToolCallApprovals(prev => {
        const next = { ...prev };
        delete next[approvalKey];
        return next;
      });
      setIsRunning(false);
      throw error;
    }
  };

  const declineNetworkToolCall = async (toolName: string, runId?: string) => {
    const onNetworkChunk = _onNetworkChunk.current;
    const networkRunId = runId || _networkRunId.current;
    const continuation = _activeContinuation.current;

    if (!networkRunId)
      return console.info(
        '[declineNetworkToolCall] declineNetworkToolCall can only be called after a network stream has started',
      );

    _currentRunId.current = networkRunId;
    setIsRunning(true);
    const approvalKey = runId ? `${runId}-${toolName}` : toolName;
    setNetworkToolCallApprovals(prev => ({
      ...prev,
      [approvalKey]: { status: 'declined' },
    }));

    try {
      const agent = baseClient.getAgent(agentId, undefined, { stream: streamPath });
      const response = await agent.declineNetworkToolCall({
        runId: networkRunId,
        ...continuation,
      });

      await response.processDataStream({
        onChunk: async (chunk: NetworkChunkType) => {
          setMessages(prev =>
            accumulateNetworkChunk({ chunk, conversation: prev, metadata: { mode: 'network', runId: networkRunId } }),
          );
          void onNetworkChunk?.(chunk);
        },
      });

      setMessages(prev => finishStreamingAssistantMessage(prev));
      setIsRunning(false);
    } catch (error) {
      // Drop the optimistic decision and stop running so the user can retry (#33072).
      setNetworkToolCallApprovals(prev => {
        const next = { ...prev };
        delete next[approvalKey];
        return next;
      });
      setIsRunning(false);
      throw error;
    }
  };

  const sendMessage = async ({ mode = 'stream', metadata: userMetadata, attributes, ...args }: SendMessageArgs) => {
    _sendSeq.current += 1;
    if (!isRunning && !isAwaitingToolApproval) _currentRunId.current = undefined;
    const coreUserMessages = [createUserMessage(args.message, args.coreUserMessages)];

    // Use the same multipart message for the request and optimistic display.
    // Sending separate attachment messages would persist separate rows on reload.
    const coreDbUserMessage = fromCoreUserMessagesToMastraDBMessage(coreUserMessages);
    const dbUserMessage: MastraDBMessage = userMetadata
      ? {
          ...coreDbUserMessage,
          content: {
            ...coreDbUserMessage.content,
            metadata: { ...coreDbUserMessage.content.metadata, ...userMetadata },
          },
        }
      : coreDbUserMessage;
    const clientSetId =
      mode === 'stream' && args.threadId && !_threadSignalsUnsupportedRef.current && !threadSignalsDisabled
        ? `client-set-${uuid()}`
        : undefined;
    const signalId = clientSetId;
    // A caller that already shows the message under its own id passes it here, so the echo keeps that key.
    const requestedClientMessageId = 'clientMessageId' in args ? args.clientMessageId : undefined;
    const clientMessageId = clientSetId && (requestedClientMessageId ?? clientSetId);

    if (signalId) {
      // Signal path: append the user turn optimistically as `pending` with a
      // visibly client-owned id. The server echo can replace the final message
      // id while the matching client id reconciles the pending bubble.
      setMessages(s => [...s, pendingUserMessage(dbUserMessage, signalId, requestedClientMessageId ?? signalId)]);
    } else {
      setMessages(s => [...s, withClientMessageKey(dbUserMessage, requestedClientMessageId)]);
    }

    const generateOp = mode === 'generate' ? ++generateOpRef.current : undefined;
    try {
      if (mode === 'generate') {
        await generate({ ...args, coreUserMessages });
      } else if (mode === 'stream') {
        await stream({ ...args, coreUserMessages, signalId, clientMessageId, metadata: userMetadata, attributes });
      } else if (mode === 'network') {
        await network({ ...args, coreUserMessages });
      }
    } catch (error) {
      // A failed send (subscription setup, request, or stream) must not leave
      // the chat stranded in a "running" state until reload (issue #18768).
      // A reply the thread stream follows stays running: a follow-up that failed
      // to send (the phone was offline) doesn't stop the reply the server is
      // writing, and the stream says when it ends. One waiting on an approval
      // stays paused.
      const replyGoesOn =
        !!signalId &&
        !_threadSignalsUnsupportedRef.current &&
        !!liveRunId.current &&
        !liveRunFinished.current &&
        pendingToolApprovalIdsRef.current.size === 0;
      // A generate superseded by a newer one leaves the running state to the newer request.
      const superseded = generateOp !== undefined && generateOpRef.current !== generateOp;
      if (!replyGoesOn && !superseded) setIsRunning(false);
      // Drop the optimistic bubble instead of leaving it pending until reload
      // (issue #26831). If the server did accept the turn before the response
      // was lost, the message can still reappear through the live subscription
      // echo or when the caller reloads thread history.
      if (signalId) {
        setMessages(s => s.filter(m => !(m.id === signalId && m.content.metadata?.status === 'pending')));
      }
      throw error;
    }
  };

  /**
   * Queues a message behind the active run of the hook's thread, whose stream echoes it. It shows at once as pending
   * until the server's copy replaces it, and goes when the server refuses or cancels it.
   */
  const queueMessage = async ({ message, clientMessageId, attributes }: QueueMessageArgs): Promise<void> => {
    if (!threadId) throw new Error('useChat needs a threadId to queue a message');
    const id = `client-set-${uuid()}`;
    const key = clientMessageId ?? id;
    const dbUserMessage = fromCoreUserMessagesToMastraDBMessage([createUserMessage(message)]);
    setMessages(s => [...s, pendingUserMessage(dbUserMessage, id, key)]);
    try {
      await baseClient.getAgent(agentId).queueMessage({
        message: {
          contents: message,
          ...(attributes ? { attributes } : {}),
          metadata: { [CLIENT_MESSAGE_ID_KEY]: key },
        },
        resourceId: resourceId || agentId,
        threadId,
      });
    } catch (error) {
      setMessages(s => s.filter(m => !(m.id === id && m.content.metadata?.status === 'pending')));
      throw error;
    }
  };

  return {
    setMessages,
    sendMessage,
    queueMessage,
    isRunning,
    /**
     * The user's likely next message, while it still follows the last message and no run is going. The server
     * decides which runs make one; it arrives on the thread subscription, so it needs `enableThreadSignals`.
     */
    promptSuggestion: shownPromptSuggestion({
      suggestion:
        threadSuggestion && threadSuggestion.threadId === threadId
          ? threadSuggestion.suggestion
          : initialPromptSuggestion,
      messages,
      isRunning,
    }),
    activeRunId: isRunning || isAwaitingToolApproval ? _currentRunId.current : undefined,
    isAwaitingToolApproval,
    messages,
    /**
     * Pagination of the initial `thread-history` page from `withInitialHistory`:
     * `hasMore: true` when older messages exist, `false` when the page reached the
     * start of the thread, and `undefined` while history is disabled, pending, or
     * the subscription for the current agent/resource/thread/config has ended.
     */
    initialHistoryPagination,
    /**
     * Why the subscription request for the current agent/resource/thread/config failed, so a caller can stop
     * waiting on `initialHistoryPagination` and show the failure. Kept while a retry, such as the one a send
     * makes, is in flight, and cleared once an attempt opens the subscription. `undefined` while the
     * subscription is pending, open, or disabled.
     */
    threadSubscriptionError,
    tasks,
    approveToolCall,
    declineToolCall,
    approveToolCallGenerate,
    declineToolCallGenerate,
    cancelRun: handleCancelRun,
    toolCallApprovals,
    approveNetworkToolCall,
    declineNetworkToolCall,
    networkToolCallApprovals,
  };
};
