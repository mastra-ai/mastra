import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { RequestContext } from '@mastra/core/di';
import { useMastraClient } from '@mastra/react';
import { useChat } from '@mastra/react/chat';
import { useKeepAgentMessages } from '@mastra/react/hooks/agents';
import {
  memoryStatusQueryKey,
  memoryThreadMessagesQueryKey,
  observationalMemoryQueryKey,
  useMemoryConfig,
} from '@mastra/react/hooks/memory';
import { useQueryClient } from '@tanstack/react-query';
import { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import type { ReactNode } from 'react';
import { getCanSendWhileStreaming } from './can-send-while-streaming';
import { withContextSignalsInReplies } from './context-signals';
import { NOOP_OBSERVATIONAL_MEMORY, useAgentChatFeatures } from './features';
import { withoutHiddenSignals } from './hidden-signals';
import { withoutMemoryActivity } from './memory-activity';
import type { ChatProps } from './types';
import { useChatSendHandler } from './use-chat-send-handler';
import {
  ChatAgentContext,
  ChatMessagesContext,
  ChatRunningContext,
  ChatSendContext,
  ChatTasksContext,
} from '@/domains/chat/context/chat-context';
import type {
  AgentContextValue,
  MessagesContextValue,
  RunningContextValue,
  SendContextValue,
  TasksContextValue,
} from '@/domains/chat/context/chat-context';
import { ToolCallProvider } from '@/domains/chat/context/tool-call-context';
import {
  buildGlobalOmPartsByCycleId,
  convertOmPartsInMastraMessage,
  hasInProgressBufferingMarkers,
  injectBufferingEnds,
  markOmMarkersAsDisconnected,
  scanOmInitialState,
} from '@/domains/chat/om/om-parts-converter';
import type { OmTerminalExtractionCache } from '@/domains/chat/om/om-parts-converter';
import { useEntityRequestContext } from '@/domains/request-context/hooks/use-entity-request-context';
import { useEntityTracingOptions } from '@/domains/run-options/hooks/use-entity-tracing-options';

/**
 * Runtime + dispatch context for the main agent chat.
 *
 * Replaces the assistant-ui `MastraRuntimeProvider` (`useExternalStoreRuntime`)
 * and `ToolCallProvider`. It drives `useChat` from `@mastra/react`, preserves the
 * full streaming / generate / network behaviour (OM lifecycle, working-memory
 * refresh, thread-list refresh, stream errors, approvals, cancel), and exposes a
 * plain-prop context consumed by `MessageRow`/`MessageFactory` and the composer.
 */
export function ChatProvider({
  children,
  agentId,
  initialMessages,
  threadId,
  refreshThreadList,
  settings,
  requestContext,
  modelVersion,
  agentVersionId,
  supportsMemory,
  previewMessages,
}: Readonly<{
  children: ReactNode;
  /** Drawn before the conversation until its history is in. The chat itself never takes them for its own. */
  previewMessages?: MastraDBMessage[];
}> &
  ChatProps) {
  const [tracingOptions] = useEntityTracingOptions('agent', agentId);
  const features = useAgentChatFeatures();
  const modelOverride = features.modelOverride;

  // Errors emitted as `error` chunks (or thrown by sendMessage) are not persisted
  // to server memory, so they get wiped from useChat's `messages` state when
  // `initialMessages` refreshes after a stream ends. Track them in a parallel
  // state that survives those resets so the chat still surfaces the failure.
  const [streamErrors, setStreamErrors] = useState<MastraDBMessage[]>([]);
  const [threadSignalsUnsupported, setThreadSignalsUnsupported] = useState(false);
  const threadSignalsUnsupportedRef = useRef(false);
  const modelSettings = (settings ?? features.settings)?.modelSettings ?? {};
  const threadSignalsEnabled =
    (window as { MASTRA_AGENT_SIGNALS?: string }).MASTRA_AGENT_SIGNALS !== 'false' &&
    supportsMemory !== false &&
    !modelSettings.chatWithLegacyStream;

  // Clear persisted stream errors when switching threads/agents so they don't
  // leak across conversations.
  useEffect(() => {
    setStreamErrors([]);
    threadSignalsUnsupportedRef.current = false;
    setThreadSignalsUnsupported(false);
  }, [agentId, threadId]);

  const chatRequestContext = useMemo(() => {
    if (!agentVersionId && !requestContext) return undefined;
    const ctx = new RequestContext();
    Object.entries(requestContext ?? {}).forEach(([key, value]) => {
      ctx.set(key, value);
    });
    if (agentVersionId) {
      ctx.set('agentVersionId', agentVersionId);
    }
    return ctx;
  }, [agentVersionId, requestContext]);

  const {
    messages: chatMessages,
    tasks,
    sendMessage,
    cancelRun,
    isRunning: isRunningStream,
    activeRunId,
    isAwaitingToolApproval,
    setMessages,
    approveToolCall,
    declineToolCall,
    approveToolCallGenerate,
    declineToolCallGenerate,
    toolCallApprovals,
    approveNetworkToolCall,
    declineNetworkToolCall,
    networkToolCallApprovals,
  } = useChat({
    agentId,
    threadId,
    initialMessages,
    requestContext: chatRequestContext,
    enableThreadSignals: threadSignalsEnabled,
    onSignalSent: () => {
      refreshThreadList?.();
    },
    onThreadSignalsUnsupported: () => {
      threadSignalsUnsupportedRef.current = true;
      setThreadSignalsUnsupported(true);
    },
  });

  const isRunning = isRunningStream || isAwaitingToolApproval;
  useKeepAgentMessages({ agentId, threadId, requestContext, isRunning });

  const messages = useMemo(() => {
    if (!previewMessages) return chatMessages;
    const previewIds = new Set(previewMessages.map(message => message.id));
    return [...previewMessages, ...chatMessages.filter(message => !previewIds.has(message.id))];
  }, [previewMessages, chatMessages]);

  const refreshWorkingMemory = features.refreshWorkingMemory;
  const queryClient = useQueryClient();
  const baseClient = useMastraClient();

  const { data: memoryConfigData } = useMemoryConfig({
    agentId: agentId,
    requestContext: useEntityRequestContext('agent', agentId)[0],
    queryOptions: { enabled: Boolean(agentId) && supportsMemory !== false },
  });
  const omConfig = memoryConfigData?.config?.observationalMemory as unknown;
  const isOMEnabled =
    omConfig === true ||
    (typeof omConfig === 'object' && omConfig !== null && (!('enabled' in omConfig) || omConfig.enabled !== false));
  const {
    setIsObservingFromStream,
    setIsReflectingFromStream,
    signalObservationsUpdated,
    setStreamProgress,
    markCycleIdActivated,
  } = features.observationalMemory ?? NOOP_OBSERVATIONAL_MEMORY;

  const handleObservationStart = useCallback(
    (operationType?: string) => {
      if (operationType === 'reflection') {
        setIsReflectingFromStream(true);
      } else {
        setIsObservingFromStream(true);
      }
    },
    [setIsObservingFromStream, setIsReflectingFromStream],
  );

  const handleProgressUpdate = useCallback(
    (data: any) => {
      if (data.threadId && data.threadId !== threadId) {
        return;
      }
      setStreamProgress({
        windows: data.windows,
        recordId: data.recordId,
        threadId: data.threadId,
        stepNumber: data.stepNumber,
        generationCount: data.generationCount,
      });
    },
    [setStreamProgress, threadId],
  );

  const refreshObservationalMemory = useCallback(
    (operationType?: string) => {
      if (operationType === 'reflection') {
        setIsReflectingFromStream(false);
      } else {
        setIsObservingFromStream(false);
      }
      signalObservationsUpdated();
      void queryClient.invalidateQueries({ queryKey: ['observational-memory', agentId] });
      void queryClient.invalidateQueries({ queryKey: ['memory-status', agentId] });
      // Force an immediate refetch of the memory timeline panel, which uses the
      // playground-ui hooks keyed under the ['memory', ...] prefix. Scope to the
      // active thread so unrelated memory caches and other threads are untouched,
      // and refetch (not just invalidate) so the panel shows live data right away.
      void queryClient.refetchQueries({ queryKey: observationalMemoryQueryKey(agentId, threadId) });
      void queryClient.refetchQueries({ queryKey: memoryThreadMessagesQueryKey(threadId) });
      void queryClient.refetchQueries({ queryKey: memoryStatusQueryKey(agentId, threadId) });
    },
    [agentId, queryClient, setIsObservingFromStream, setIsReflectingFromStream, signalObservationsUpdated, threadId],
  );

  const handleActivation = useCallback(
    (data: any) => {
      const cycleId = data?.cycleId;
      if (cycleId) {
        markCycleIdActivated(cycleId);
      }
    },
    [markCycleIdActivated],
  );

  const resetObservationalMemoryStreamState = useCallback(() => {
    setIsObservingFromStream(false);
    setIsReflectingFromStream(false);
    setMessages(prev => markOmMarkersAsDisconnected(prev));
    void queryClient.invalidateQueries({ queryKey: ['observational-memory', agentId] });
    void queryClient.invalidateQueries({ queryKey: ['memory-status', agentId] });
    // Force an immediate refetch of the memory timeline panel on stream reset (see refreshObservationalMemory).
    void queryClient.refetchQueries({ queryKey: observationalMemoryQueryKey(agentId, threadId) });
    void queryClient.refetchQueries({ queryKey: memoryThreadMessagesQueryKey(threadId) });
    void queryClient.refetchQueries({ queryKey: memoryStatusQueryKey(agentId, threadId) });
  }, [agentId, queryClient, setIsObservingFromStream, setIsReflectingFromStream, setMessages, threadId]);

  // On initial load, scan messages for activation markers + last progress so
  // buffering badges show as activated and token counts are accurate on reload.
  useEffect(() => {
    const { activatedCycleIds, lastProgress } = scanOmInitialState(initialMessages || []);
    for (const cycleId of activatedCycleIds) {
      markCycleIdActivated(cycleId);
    }
    if (lastProgress) {
      handleProgressUpdate(lastProgress);
    }
  }, [handleProgressUpdate, initialMessages, markCycleIdActivated]);

  useEffect(() => {
    if (!threadId || !hasInProgressBufferingMarkers(initialMessages || [])) return;

    let cancelled = false;
    baseClient
      .awaitBufferStatus({ agentId, resourceId: agentId, threadId })
      .then(result => {
        if (cancelled) return;
        setMessages(prev => injectBufferingEnds(prev, result?.record));
      })
      .catch(() => {
        if (cancelled) return;
        setMessages(prev => markOmMarkersAsDisconnected(prev));
      });

    return () => {
      cancelled = true;
    };
  }, [agentId, baseClient, initialMessages, setMessages, threadId]);

  const {
    frequencyPenalty,
    presencePenalty,
    maxRetries,
    maxSteps,
    maxTokens,
    temperature,
    topK,
    topP,
    seed,
    chatWithGenerate,
    chatWithNetwork,
    chatWithLegacyStream,
    providerOptions,
    requireToolApproval,
  } = modelSettings;

  const modelSettingsArgs = {
    frequencyPenalty,
    presencePenalty,
    maxRetries,
    temperature,
    topK,
    topP,
    seed,
    maxTokens,
    providerOptions,
    maxSteps,
    requireToolApproval,
  };

  const { send, cancel, setModelContext } = useChatSendHandler({
    agentId,
    requestContext,
    agentVersionId,
    threadId,
    modelSettingsArgs,
    model: modelOverride,
    chatWithNetwork,
    chatWithGenerate,
    maxSteps,
    isOMEnabled,
    tracingOptions,
    threadSignalsUnsupportedRef,
    isRunningStream,
    sendMessage,
    cancelRun,
    setMessages,
    setStreamErrors,
    refreshThreadList,
    refreshWorkingMemory,
    handleObservationStart,
    handleProgressUpdate,
    refreshObservationalMemory,
    handleActivation,
    resetObservationalMemoryStreamState,
    signalTimelineRefresh: signalObservationsUpdated,
  });

  const isSupportedModel = modelVersion === 'v2' || modelVersion === 'v3';

  // Build a global OM cycle index then convert OM parts to dynamic-tool form so
  // OM badges render. Strip transient error messages from `messages` (the same
  // errors live in `streamErrors`, which survives the post-stream refresh).
  const omTerminalExtractionCacheRef = useRef<OmTerminalExtractionCache>(new Map());
  const globalOmParts = useMemo(
    () => buildGlobalOmPartsByCycleId(messages, omTerminalExtractionCacheRef.current),
    [messages],
  );

  const { hideMemoryActivity, hiddenSignals } = features;
  const contextWithTools = features.contextSignals === 'with-tools';
  const renderMessages = useMemo<MastraDBMessage[]>(() => {
    const kept = messages.filter(msg => msg.content?.metadata?.status !== 'error');
    const shown = [...withoutHiddenSignals(kept, hiddenSignals ?? []), ...streamErrors];
    const drawn = hideMemoryActivity
      ? withoutMemoryActivity(shown)
      : shown.map(msg => convertOmPartsInMastraMessage(msg, globalOmParts));
    return contextWithTools ? withContextSignalsInReplies(drawn) : drawn;
  }, [messages, streamErrors, globalOmParts, hideMemoryActivity, contextWithTools, hiddenSignals]);

  const usesSignalStreamTransport = !chatWithGenerate && !chatWithNetwork && !chatWithLegacyStream;
  const canSendWhileStreaming = getCanSendWhileStreaming({
    isSupportedModel,
    threadSignalsEnabled: threadSignalsEnabled && usesSignalStreamTransport,
    threadId,
    threadSignalsUnsupported,
  });

  const messagesValue = useMemo<MessagesContextValue>(() => ({ messages: renderMessages }), [renderMessages]);
  const runningValue = useMemo<RunningContextValue>(
    () => ({ isRunning, activeRunId, cancelRun: cancel, canSendWhileStreaming }),
    [isRunning, activeRunId, cancel, canSendWhileStreaming],
  );
  const sendValue = useMemo<SendContextValue>(() => ({ send, setModelContext }), [send, setModelContext]);
  const tasksValue = useMemo<TasksContextValue>(() => ({ tasks }), [tasks]);
  const agentValue = useMemo<AgentContextValue>(
    () => ({ agentId, agentVersionId, requestContext }),
    [agentId, agentVersionId, requestContext],
  );

  return (
    <ChatAgentContext.Provider value={agentValue}>
      <ChatRunningContext.Provider value={runningValue}>
        <ChatMessagesContext.Provider value={messagesValue}>
          <ChatTasksContext.Provider value={tasksValue}>
            <ChatSendContext.Provider value={sendValue}>
              <ToolCallProvider
                approveToolcall={approveToolCall}
                declineToolcall={declineToolCall}
                approveToolcallGenerate={approveToolCallGenerate}
                declineToolcallGenerate={declineToolCallGenerate}
                approveNetworkToolcall={approveNetworkToolCall}
                declineNetworkToolcall={declineNetworkToolCall}
                isRunning={isRunningStream}
                toolCallApprovals={toolCallApprovals}
                networkToolCallApprovals={networkToolCallApprovals}
                approvalOptions={features.toolApproval}
              >
                {children}
              </ToolCallProvider>
            </ChatSendContext.Provider>
          </ChatTasksContext.Provider>
        </ChatMessagesContext.Provider>
      </ChatRunningContext.Provider>
    </ChatAgentContext.Provider>
  );
}
