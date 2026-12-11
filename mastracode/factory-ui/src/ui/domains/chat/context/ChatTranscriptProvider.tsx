import { useSessionHost } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';
import type { AgentControllerEvent } from '@mastra/client-js';
import type { MastraDBMessage } from '@mastra/core/agent-controller';
import type { ReactNode } from 'react';
import { useContext, useEffectEvent, useLayoutEffect, useReducer } from 'react';

import { chatSessionPhase } from '@mastra/playground-ui/domains/factory/session/thread/chat/services/sessionStatus';
import { useAgentControllerTranscript } from '../hooks/useAgentControllerTranscript';
import {
  initialChatRuntime,
  runtimeReducer,
} from '@mastra/playground-ui/domains/factory/session/thread/chat/services/runtime';
import type {
  ChatRuntimeState,
  SessionStateSnapshot,
} from '@mastra/playground-ui/domains/factory/session/thread/chat/services/runtime';
import type {
  TimelineEntry,
  TranscriptState,
} from '@mastra/playground-ui/domains/factory/session/thread/chat/services/transcript';
import { ChatPromptSuggestionContext } from '@mastra/playground-ui/domains/chat/context/chat-context';
import { shownPromptSuggestion } from '@mastra/react/chat';
import type { PromptSuggestion } from '@mastra/react/chat';
import { SessionFavicon } from '../components/SessionFavicon';
import { ChatConnectionProvider } from './ChatConnectionProvider';
import { ChatRuntimeContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ChatRuntimeContext';
import { ChatThreadMessagesContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ChatThreadMessagesContext';
import { ChatTranscriptContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ChatTranscriptContext';
import type {
  ChatTranscriptApi,
  LoadMoreHistory,
} from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ChatTranscriptContext';
import { useChatConnection } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatConnection';
import { useChatMessagesError } from './useChatMessagesError';
import { useChatMessagesInitializing } from './useChatMessagesInitializing';
import { useChatSessionContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatSessionContext';

export function ChatTranscriptProvider({
  children,
  threadId,
  initialMessages,
  hasMoreHistory = false,
  isLoadingMoreHistory = false,
  loadMoreHistory,
}: {
  children: ReactNode;
  threadId?: string;
  initialMessages?: MastraDBMessage[];
  hasMoreHistory?: boolean;
  isLoadingMoreHistory?: boolean;
  loadMoreHistory?: () => void;
}) {
  const viewerId = useSessionHost().data.viewer?.user?.userId;
  const transcriptApi = useAgentControllerTranscript({ initialThreadId: threadId, initialMessages, viewerId });
  const [runtime, dispatchRuntime] = useReducer(runtimeReducer, initialChatRuntime);
  const onEvent = (event: AgentControllerEvent, opensStream: boolean) => {
    transcriptApi.onEvent(event, opensStream);
    dispatchRuntime({ type: 'event', event });
  };
  const reset = (nextThreadId?: string, state?: SessionStateSnapshot) => {
    transcriptApi.reset(nextThreadId);
    dispatchRuntime({ type: 'reset', threadId: nextThreadId, state });
  };
  const mergeWindow = useEffectEvent((messages: MastraDBMessage[]) => transcriptApi.mergeWindow(messages));
  // Before paint: a transcript continued into another thread would show its empty state until the merge.
  useLayoutEffect(() => {
    if (initialMessages === undefined) return;
    mergeWindow(initialMessages);
  }, [initialMessages]);

  const loadMore: LoadMoreHistory = {
    hasMore: hasMoreHistory,
    isLoading: isLoadingMoreHistory,
    load: loadMoreHistory,
  };

  return (
    <ChatConnectionProvider onEvent={onEvent}>
      <ChatRuntimeValueProvider
        runtime={runtime}
        threadId={transcriptApi.transcript.threadId ?? threadId}
        clearModelFallback={() => dispatchRuntime({ type: 'clear-model-fallback' })}
      >
        <ChatTranscriptValueProvider
          threadId={threadId}
          viewerId={viewerId}
          transcriptApi={transcriptApi}
          reset={reset}
          loadMore={loadMore}
          promptSuggestion={runtime.promptSuggestion}
        >
          {children}
        </ChatTranscriptValueProvider>
      </ChatRuntimeValueProvider>
    </ChatConnectionProvider>
  );
}

function ChatRuntimeValueProvider({
  children,
  runtime,
  threadId,
  clearModelFallback,
}: {
  children: ReactNode;
  runtime: ChatRuntimeState;
  threadId?: string;
  clearModelFallback: () => void;
}) {
  const { state } = useChatConnection();
  const sessionState = !threadId || state?.threadId === threadId ? state : undefined;
  return (
    <ChatRuntimeContext.Provider
      value={{
        usage: runtime.usage ?? sessionState?.tokenUsage,
        followUpCount: runtime.followUpCount,
        omProgress: runtime.omProgress ?? sessionState?.omProgress,
        omPhase: runtime.omPhase,
        bufferingMessages: runtime.bufferingMessages,
        bufferingObservations: runtime.bufferingObservations,
        goal: runtime.goal,
        runsStarted: runtime.runsStarted,
        fallbackModelId: runtime.fallbackModelId,
        clearModelFallback,
        tokensPerSec: runtime.tokensPerSec,
      }}
    >
      {children}
    </ChatRuntimeContext.Provider>
  );
}

function ChatTranscriptValueProvider({
  children,
  threadId,
  viewerId,
  transcriptApi,
  reset,
  loadMore,
  promptSuggestion,
}: {
  children: ReactNode;
  threadId?: string;
  viewerId?: string;
  transcriptApi: ReturnType<typeof useAgentControllerTranscript>;
  reset: ChatTranscriptApi['reset'];
  loadMore: LoadMoreHistory;
  promptSuggestion?: PromptSuggestion;
}) {
  const connection = useChatConnection();
  const { sessionError, sandboxPreparing } = useChatSessionContext();
  const messagesThreadId = useContext(ChatThreadMessagesContext)?.threadId;
  const messagesInitializing = useChatMessagesInitializing();
  const messagesError = useChatMessagesError();
  const { transcript, initialHistoryReady, localUser, failLocalUser, resolvePrompt, clearPending, pushNotice } =
    transcriptApi;
  const effectiveThreadId = transcript.threadId ?? threadId ?? connection.createdThreadId;

  const effectiveTranscript: TranscriptState = {
    ...transcript,
    threadId: effectiveThreadId,
    tasks: connection.state?.tasks ?? transcript.tasks,
  };
  const busy = connection.state?.running === true || effectiveTranscript.pending;
  const historyMerging = Boolean(messagesThreadId) && !messagesError && !initialHistoryReady;
  const loadingHistory = messagesInitializing || historyMerging;
  const initializing = sandboxPreparing || loadingHistory;
  const phase = chatSessionPhase({
    sessionError: Boolean(sessionError),
    threadError: messagesError || connection.status === 'error',
    hasThread: Boolean(effectiveThreadId),
    running: connection.state?.running === true,
    initializing,
    pending: effectiveTranscript.pending,
  });
  const transcriptValue: ChatTranscriptApi = {
    transcript: effectiveTranscript,
    viewerId,
    busy,
    phase,
    initializing,
    loadingHistory,
    initialHistoryReady,
    localUser,
    failLocalUser,
    reset,
    resolvePrompt,
    clearPending,
    pushNotice,
    loadMore,
  };

  const shownSuggestion = shownPromptSuggestion({
    suggestion: promptSuggestion,
    messages: transcriptMessages(effectiveTranscript.entries),
    isRunning: busy,
  });

  return (
    <ChatTranscriptContext.Provider value={transcriptValue}>
      <ChatPromptSuggestionContext.Provider value={shownSuggestion}>
        <SessionFavicon state={phase} />
        {children}
      </ChatPromptSuggestionContext.Provider>
    </ChatTranscriptContext.Provider>
  );
}

function transcriptMessages(entries: TimelineEntry[]): MastraDBMessage[] {
  return entries.flatMap(entry => (entry.kind === 'message' ? [entry.message] : []));
}
