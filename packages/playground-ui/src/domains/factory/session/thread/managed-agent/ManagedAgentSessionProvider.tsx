import type { ModelSelectionRequest } from '@internal/factory-contract';
import { isThinkingLevelSetting, thinkingProviderOptions } from '@mastra/core/llm/reasoning';
import type { ThinkingLevelSetting } from '@mastra/core/llm/reasoning';
import { omEventFromChunk } from '@mastra/core/memory/om-events';
import type { ChunkType } from '@mastra/core/stream';
import { useChat, useMastraClient } from '@mastra/react';
import { agentObjectiveQueryKey, useAgentObjective, useAgentObjectiveActions } from '@mastra/react/hooks/agents';
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { ChatCommandsProvider } from '../chat/context/ChatCommandsProvider';

import { ChatConnectionContext } from '../chat/context/ChatConnectionContext';
import type { ChatConnectionApi } from '../chat/context/ChatConnectionContext';
import { ChatModelsContext } from '../chat/context/ChatModelsContext';
import type { ChatModelsApi } from '../chat/context/ChatModelsContext';

import { ChatRuntimeContext } from '../chat/context/ChatRuntimeContext';
import type { ChatRuntimeApi } from '../chat/context/ChatRuntimeContext';
import { ChatSessionActionsContext } from '../chat/context/ChatSessionActionsContext';
import type { ChatSessionActionsApi, OutgoingMessage } from '../chat/context/ChatSessionActionsContext';
import { ChatSessionContext } from '../chat/context/ChatSessionContext';
import type { ChatSessionContextApi } from '../chat/context/ChatSessionContext';
import { ChatThinkingContext } from '../chat/context/ChatThinkingContext';
import type { ChatThinkingApi } from '../chat/context/ChatThinkingContext';
import { ChatThreadMessagesContext } from '../chat/context/ChatThreadMessagesContext';
import { ChatTranscriptContext } from '../chat/context/ChatTranscriptContext';
import type { ChatTranscriptApi } from '../chat/context/ChatTranscriptContext';
import { ComposerImagesContext } from '../chat/context/ComposerImagesContext';
import { useSessionHost } from '../chat/context/SessionHostContext';
import { initialChatRuntime, runtimeReducer } from '../chat/services/runtime';
import type { GoalSnapshot } from '../chat/services/runtime';
import { chatSessionPhase } from '../chat/services/sessionStatus';
import { managedAgentTranscript } from './managedAgentTranscript';
import { browserTimeZoneAttributes } from '@/domains/agents/chat/browser-time-zone';
import type { PendingImage } from '@/domains/chat/transcript';
import { createLocalMessageId } from '@/domains/chat/transcript/services/transcript';
import type { NoticeEntry } from '@/domains/chat/transcript/services/transcript';
import { DEFAULT_THINKING_LEVEL } from '@/domains/factory/models/model-packs';
import type { ActivityStatus } from '@/ds/components/Activity';
import { ChatAnnotationsProvider } from '@/ds/components/ai/annotations';

const NO_SELECTION: ModelSelectionRequest = { kind: 'default' };

/** Thread metadata key holding the model and thinking level picked for that thread. */
const THREAD_MODEL_KEY = 'sessionModel';

interface ThreadModel {
  modelId?: string;
  thinkingLevel?: ThinkingLevelSetting;
}

function readThreadModel(metadata: Record<string, unknown> | undefined): ThreadModel {
  const value = metadata?.[THREAD_MODEL_KEY];
  if (!value || typeof value !== 'object') return {};
  const modelId = 'modelId' in value && typeof value.modelId === 'string' ? value.modelId : undefined;
  const level = 'thinkingLevel' in value ? value.thinkingLevel : undefined;
  return { modelId, thinkingLevel: isThinkingLevelSetting(level) ? level : undefined };
}

/** What a draft picked, and which fields it changed: a field reset to the default is changed, not untouched. */
interface DraftPicks {
  model: ThreadModel;
  changedModel: boolean;
  changedLevel: boolean;
}

const NO_DRAFT_PICKS: DraftPicks = { model: {}, changedModel: false, changedLevel: false };

function pickOnDraft(draft: DraftPicks, change: (current: ThreadModel) => ThreadModel): DraftPicks {
  const model = change(draft.model);
  return {
    model,
    changedModel: draft.changedModel || model.modelId !== draft.model.modelId,
    changedLevel: draft.changedLevel || model.thinkingLevel !== draft.model.thinkingLevel,
  };
}

/** The model a draft's thread runs on: what the draft changed, else what the thread already holds. */
function withDraftPicks(saved: ThreadModel, draft: DraftPicks): ThreadModel {
  return {
    modelId: draft.changedModel ? draft.model.modelId : saved.modelId,
    thinkingLevel: draft.changedLevel ? draft.model.thinkingLevel : saved.thinkingLevel,
  };
}

const managedAgentThreadsKey = (agentId: string, resourceId: string | undefined) =>
  ['managed-agent-session', agentId, resourceId, 'threads'] as const;

const managedAgentThreadKey = (agentId: string, threadId: string | undefined) =>
  ['managed-agent-session', agentId, 'thread', threadId] as const;

/** A memory thread and the resource that owns it. */
export interface ManagedAgentThread {
  id: string;
  resourceId: string;
}

/** Where the session's thread lives, or where a new-session draft creates it. */
export type ManagedAgentThreadSource =
  | {
      /** Owns the thread; a draft's first message creates its thread here. */
      resourceId: string;
      /** The routed thread; absent on a new-session draft until the first message creates one. */
      threadId?: string;
      createThread?: undefined;
    }
  | {
      resourceId?: undefined;
      threadId?: undefined;
      /**
       * Creates a draft's thread when the host owns that step, e.g. a server that picks the
       * thread's resource. The first message goes to the thread and resource it returns.
       */
      createThread: () => Promise<ManagedAgentThread>;
    };

/**
 * Fills the session view's contexts from a managed agent's memory thread instead of an
 * Agent Controller session. The thread id is the session id. The thread's model and thinking
 * level live in its metadata and ride along on each send. Permissions have no managed-agent
 * path yet, so they are left out and the view hides them.
 */
export function ManagedAgentSessionProvider({
  agentId,
  resourceId,
  threadId,
  createThread,
  baseUrl,
  activeModelId,
  onActivityChange,
  beforeFirstSend,
  children,
}: ManagedAgentThreadSource & {
  agentId: string;
  baseUrl: string;
  activeModelId?: string;
  /** Reports the open thread's belt state (`working`, `ready` = waiting on you, or none) to hosts that draw it outside the view. */
  onActivityChange?: (threadId: string, status: ActivityStatus | undefined) => void;
  /** Runs before the message that creates the thread, e.g. to tie the new thread to a board card. A rejection stops the send. */
  beforeFirstSend?: () => Promise<void>;
  children: ReactNode;
}) {
  const client = useMastraClient();
  const queryClient = useQueryClient();
  // A draft's thread once its first message opened it. The chat runs on it from then, before the route
  // catches up, so Stop and tool replies answer the run where it runs.
  const [opened, setOpened] = useState<ManagedAgentThread>();
  // A draft's picks wait here until its first message stores them on the thread it opens.
  const [draftPicks, setDraftPicks] = useState(NO_DRAFT_PICKS);
  // Both belong to one draft: once the route moves, to the opened thread or anywhere else, the next
  // draft starts over. Resetting on the move, not when the send returns, keeps the composer from
  // showing the defaults before the route has left the draft.
  const [draftFor, setDraftFor] = useState(threadId);
  if (draftFor !== threadId) {
    setDraftFor(threadId);
    setDraftPicks(NO_DRAFT_PICKS);
    setOpened(undefined);
  }
  const chat = useChat({
    agentId,
    resourceId: threadId ? resourceId : (opened?.resourceId ?? resourceId),
    threadId: threadId ?? opened?.id,
    enableThreadSignals: true,
    withInitialHistory: true,
  });
  // A draft's first message binds the chat to its thread, then sends through the chat that render made.
  const latestChat = useRef(chat);
  useLayoutEffect(() => {
    latestChat.current = chat;
  });
  const [notices, setNotices] = useState<NoticeEntry[]>([]);
  const [resolvedPrompts, setResolvedPrompts] = useState<ReadonlySet<string>>(() => new Set());
  const [images, setImages] = useState<PendingImage[]>([]);
  const [evaluation, setEvaluation] = useState<GoalSnapshot>();
  const objective = useAgentObjective({ agentId, threadId, resourceId });
  const objectiveActions = useAgentObjectiveActions({ agentId, threadId, resourceId });
  // A draft opens its thread once. The composer opens it before the first message, the send goes to it
  // before the route catches up, and a failed send retries on it instead of opening another.
  const draftThread = useRef<Promise<ManagedAgentThread> | undefined>(undefined);
  const openDraftThread = () => {
    draftThread.current ??= (
      createThread
        ? createThread()
        : client
            .createMemoryThread({ agentId, resourceId })
            .then(thread => ({ id: thread.id, resourceId: thread.resourceId }))
    ).catch((error: unknown) => {
      draftThread.current = undefined;
      throw error;
    });
    return draftThread.current;
  };
  const historyError = chat.threadSubscriptionError;
  const historyLoading =
    Boolean(threadId) && !historyError && chat.initialHistoryPagination === undefined && chat.messages.length === 0;

  const threadsKey = managedAgentThreadsKey(agentId, resourceId);
  const threadsQuery = useQuery({
    queryKey: threadsKey,
    // Without a resource the list would hold every thread of the agent.
    queryFn: resourceId ? () => client.listMemoryThreads({ agentId, resourceId }) : skipToken,
  });

  // The open thread itself, not the list: the list stops at one page, and the model lives on the thread.
  const threadKey = managedAgentThreadKey(agentId, threadId);
  const loadThread = useCallback(
    (id: string) => client.getMemoryThread({ threadId: id, agentId }).get(),
    [client, agentId],
  );
  const threadQuery = useQuery({
    queryKey: threadKey,
    queryFn: threadId ? () => loadThread(threadId) : skipToken,
  });
  // The first message stores the picks made up to then; this holds the latest for it to read.
  const latestDraftPicks = useRef(NO_DRAFT_PICKS);
  useEffect(() => {
    latestDraftPicks.current = NO_DRAFT_PICKS;
    draftThread.current = undefined;
  }, [threadId]);
  const threadModel = threadId ? readThreadModel(threadQuery.data?.metadata ?? undefined) : draftPicks.model;
  const modelId = threadModel.modelId ?? activeModelId;
  // The server replaces metadata whole, so two changes that read it at once would each drop the other's.
  const metadataWrites = useRef<Promise<unknown>>(Promise.resolve());
  /** Applies a change to the model a thread holds, writing only when it differs, and returns the result. */
  const changeThreadModel = useCallback(
    (id: string, threadResourceId: string | undefined, change: (current: ThreadModel) => ThreadModel) => {
      const write = async () => {
        const memoryThread = client.getMemoryThread({ threadId: id, agentId });
        const latest = await memoryThread.get();
        const metadata = latest.metadata ?? undefined;
        const saved = readThreadModel(metadata);
        const next = change(saved);
        if (next.modelId !== saved.modelId || next.thinkingLevel !== saved.thinkingLevel) {
          await memoryThread.update({
            resourceId: threadResourceId,
            metadata: { ...metadata, [THREAD_MODEL_KEY]: next },
          });
        }
        return next;
      };
      // Each change waits for the one before it, failed or not.
      const queued = metadataWrites.current.then(write, write);
      metadataWrites.current = queued;
      return queued;
    },
    [client, agentId],
  );
  const saveThreadModel = useMutation({
    // Callers pass a change, not a whole value: the cached thread may not have loaded yet.
    mutationFn: async (change: (current: ThreadModel) => ThreadModel) => {
      if (!threadId) {
        const next = pickOnDraft(latestDraftPicks.current, change);
        latestDraftPicks.current = next;
        setDraftPicks(next);
        // Once the first message opened the thread, the pick goes there too, after the picks it stored.
        if (opened) await changeThreadModel(opened.id, opened.resourceId, change);
        return;
      }
      await changeThreadModel(threadId, resourceId, change);
    },
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: threadKey }),
        queryClient.invalidateQueries({ queryKey: threadsKey }),
      ]),
  });

  const [omState, dispatchOm] = useReducer(runtimeReducer, initialChatRuntime);

  const onChunk = useCallback(
    async (chunk: ChunkType) => {
      const omEvent = omEventFromChunk(chunk, threadId);
      if (omEvent) dispatchOm({ type: 'event', event: omEvent });
      if (chunk.type !== 'goal') return;
      const { objective, status, iteration, maxRuns, passed, reason, pending } = chunk.payload;
      setEvaluation({ objective, status, iteration, maxRuns, passed, reason });
      // Judge progress arrives as pending chunks; only the verdict gets a transcript row.
      if (pending || !threadId) return;
      void queryClient.invalidateQueries({ queryKey: agentObjectiveQueryKey(agentId, { threadId, resourceId }) });
      setNotices(prev => [
        ...prev,
        {
          kind: 'notice',
          id: createLocalMessageId(),
          level: 'info',
          text: `Goal ${passed ? 'met' : `not met yet (${iteration}/${maxRuns})`}${reason ? `: ${reason}` : ''}`,
        },
      ]);
    },
    [queryClient, agentId, threadId, resourceId],
  );

  /** The thread a message goes to and the model it runs on. */
  const sendTarget = async () => {
    if (threadId) {
      // A message sent before the thread loads still goes out with the thread's own model.
      const thread = await queryClient.ensureQueryData({ queryKey: threadKey, queryFn: () => loadThread(threadId) });
      return { threadId, model: readThreadModel(thread.metadata ?? undefined) };
    }
    const draft = opened ?? (await openDraftThread());
    flushSync(() => setOpened(draft));
    // The route opens the new thread next and reads the model from it, so the draft's picks move there,
    // over whatever its host saved on it.
    const model = await changeThreadModel(draft.id, draft.resourceId, saved =>
      withDraftPicks(saved, latestDraftPicks.current),
    );
    return { threadId: draft.id, model };
  };

  const sendMutation = useMutation({
    mutationFn: async (message: OutgoingMessage | string) => {
      const outgoing = typeof message === 'string' ? { text: message } : message;
      if (beforeFirstSend && chat.messages.length === 0 && !historyLoading && !historyError) await beforeFirstSend();
      const target = await sendTarget();
      const sendModel = target.model;
      const sendModelId = sendModel.modelId ?? activeModelId;
      await latestChat.current.sendMessage({
        message: outgoing.text,
        ...browserTimeZoneAttributes(),
        threadId: target.threadId,
        onChunk,
        ...(sendModel.modelId ? { model: sendModel.modelId } : {}),
        modelSettings: {
          providerOptions: sendModelId ? thinkingProviderOptions(sendModelId, sendModel.thinkingLevel) : undefined,
        },
        coreUserMessages: outgoing.files?.length
          ? [
              {
                role: 'user',
                content: outgoing.files.map(file => ({
                  type: 'file' as const,
                  data: file.data,
                  mimeType: file.mediaType,
                })),
              },
            ]
          : undefined,
      });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: threadsKey }),
  });

  const replyMutation = useMutation({
    mutationFn: async ({ toolCallId, approved, resumeData }: ReplyInput) => {
      if (chat.activeRunId || !threadId) {
        if (approved) await chat.approveToolCall(toolCallId, resumeData);
        else await chat.declineToolCall(toolCallId);
        return;
      }
      // A thread opened after its run paused has no live stream; the reply goes to the thread and the
      // resumed run's output arrives on the thread subscription.
      await client.getAgent(agentId).sendToolApproval({
        resourceId,
        threadId,
        toolCallId,
        approved,
        ...(resumeData !== undefined ? { resumeData } : {}),
      });
    },
  });

  const createThreadMutation = useMutation({
    mutationFn: async () => ({ id: (await openDraftThread()).id }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: threadsKey }),
  });

  const { navigate, links } = useSessionHost();
  const cloneThreadMutation = useMutation({
    mutationFn: async () => {
      if (!threadId) return;
      const { thread } = await client.getMemoryThread({ threadId, agentId }).clone({ resourceId });
      await queryClient.invalidateQueries({ queryKey: threadsKey });
      navigate(links.userThread(thread.id));
    },
  });

  const resolvePrompt = useCallback((id: string) => setResolvedPrompts(prev => new Set(prev).add(id)), []);
  const pushNotice = useCallback(
    (text: string, level: 'info' | 'error' = 'info') =>
      setNotices(prev => [...prev, { kind: 'notice', id: createLocalMessageId(), level, text }]),
    [],
  );

  const record = objective.data?.goal;
  const runtime = useMemo<ChatRuntimeApi>(() => {
    // A live evaluation is newer than the stored record until the record changes objective.
    const goal: GoalSnapshot | undefined = !record
      ? undefined
      : evaluation?.objective === record.objective
        ? evaluation
        : {
            objective: record.objective,
            status: record.status,
            iteration: record.runsUsed,
            maxRuns: record.maxRuns ?? 0,
            passed: record.status === 'done',
          };
    return {
      followUpCount: omState.followUpCount,
      runsStarted: omState.runsStarted,
      omPhase: omState.omPhase,
      omProgress: omState.omProgress,
      bufferingMessages: omState.bufferingMessages,
      bufferingObservations: omState.bufferingObservations,
      tokensPerSec: 0,
      goal,
    };
  }, [record, evaluation, omState]);

  const running = chat.isRunning;
  const activity: ActivityStatus | undefined = chat.isAwaitingToolApproval ? 'ready' : running ? 'working' : undefined;
  useEffect(() => {
    if (!threadId || !onActivityChange) return;
    onActivityChange(threadId, activity);
    return () => onActivityChange(threadId, undefined);
  }, [threadId, activity, onActivityChange]);
  const session = useMemo<ChatSessionContextApi>(
    () => ({
      sessionId: threadId ?? '',
      resourceId: resourceId ?? '',
      sessionEnabled: true,
      sandboxReady: true,
      resourceReady: true,
      sandboxPreparing: false,
      resourceEnabled: Boolean(threadId),
      sessionThreadId: threadId,
      baseUrl,
      kind: 'user',
    }),
    [threadId, resourceId, baseUrl],
  );

  const connection = useMemo<ChatConnectionApi>(() => ({ status: 'ready', threadId }), [threadId]);

  const transcript = useMemo<ChatTranscriptApi>(() => {
    const state = managedAgentTranscript({ messages: chat.messages, threadId, running, notices, resolvedPrompts });
    return {
      transcript: state,
      busy: running || chat.isAwaitingToolApproval,
      phase: chatSessionPhase({
        sessionError: false,
        threadError: Boolean(historyError),
        hasThread: Boolean(threadId),
        running,
        initializing: historyLoading,
        pending: state.pending,
      }),
      initializing: historyLoading,
      loadingHistory: historyLoading,
      initialHistoryReady: !historyLoading,
      // useChat shows the user's message itself, so the local echo is a no-op.
      localUser: () => createLocalMessageId(),
      failLocalUser: () => {},
      reset: () => {
        setNotices([]);
        setResolvedPrompts(new Set());
      },
      resolvePrompt,
      clearPending: () => {},
      pushNotice,
      loadMore: { hasMore: false, isLoading: false },
    };
  }, [
    chat.messages,
    chat.isAwaitingToolApproval,
    threadId,
    running,
    notices,
    resolvedPrompts,
    historyLoading,
    historyError,
    resolvePrompt,
    pushNotice,
  ]);

  const { modelId: pickedModelId, thinkingLevel } = threadModel;
  const saveModel = saveThreadModel.mutateAsync;
  const models = useMemo<ChatModelsApi>(
    () => ({
      activeModelId: modelId,
      modelPacks: [],
      defaultModelPack: undefined,
      selectedPack: undefined,
      selection: pickedModelId ? { kind: 'model', modelId: pickedModelId, thinkingLevel } : NO_SELECTION,
      selectedThinkingLevel: thinkingLevel,
      switching: saveThreadModel.isPending,
      isLoading: Boolean(threadId) && threadQuery.isPending,
      error: undefined,
      // Packs aren't stored for managed agents; a pick is a single model, and default drops it.
      select: selection =>
        saveModel(current =>
          selection.kind === 'model'
            ? { modelId: selection.modelId, thinkingLevel: selection.thinkingLevel ?? current.thinkingLevel }
            : { thinkingLevel: current.thinkingLevel },
        ),
    }),
    [modelId, pickedModelId, thinkingLevel, saveThreadModel.isPending, threadQuery.isPending, threadId, saveModel],
  );

  const threadsLoaded = !threadsQuery.isPending;
  const thinking = useMemo<ChatThinkingApi>(
    () => ({
      level: thinkingLevel
        ? { level: thinkingLevel, origin: 'session' }
        : { level: DEFAULT_THINKING_LEVEL, origin: 'built-in' },
      thinkingDefault: { level: DEFAULT_THINKING_LEVEL, origin: 'built-in' },
      loadError: undefined,
      override: thinkingLevel,
      setLevel: level => saveModel(current => ({ ...current, thinkingLevel: level })),
      resetLevel: () => saveModel(current => ({ modelId: current.modelId })),
      // A draft's level is local, so there is nothing to wait for.
      sessionLevel: { loaded: !threadId || threadsLoaded, level: thinkingLevel, load: async () => thinkingLevel },
    }),
    [thinkingLevel, saveModel, threadsLoaded, threadId],
  );

  const threadList = threadsQuery.data?.threads;
  const actions: ChatSessionActionsApi = {
    send: sendMutation.mutateAsync,
    sending: sendMutation.isPending,
    abort: async () => chat.cancelRun(),
    approveTool: (toolCallId, approved) => replyMutation.mutateAsync({ toolCallId, approved }),
    respondToSuspension: (toolCallId, resumeData) =>
      replyMutation.mutateAsync({ toolCallId, approved: true, resumeData }),
    replying: replyMutation.isPending,
    createThread: createThreadMutation.mutateAsync,
    switchingThread: false,
    followUp: threadId
      ? text => {
          const { attributes } = browserTimeZoneAttributes();
          return client
            .getAgent(agentId)
            .queueMessage({ message: attributes ? { contents: text, attributes } : text, resourceId, threadId });
        }
      : undefined,
    goal: threadId
      ? {
          // A user change makes the stored record the newest goal state.
          set: objective => objectiveActions.set.mutateAsync({ objective }).finally(() => setEvaluation(undefined)),
          pause: () =>
            objectiveActions.update.mutateAsync({ status: 'paused' }).finally(() => setEvaluation(undefined)),
          resume: () =>
            objectiveActions.update.mutateAsync({ status: 'active' }).finally(() => setEvaluation(undefined)),
          clear: () => objectiveActions.clear.mutateAsync().finally(() => setEvaluation(undefined)),
        }
      : undefined,
    threads: {
      list: threadList?.map(thread => ({ id: thread.id, title: thread.title ?? undefined })),
      ...(threadId ? { clone: () => cloneThreadMutation.mutateAsync() } : {}),
    },
  };

  const messages = { threadId, isPending: historyLoading, error: historyError };

  return (
    <ChatSessionContext.Provider value={session}>
      <ChatConnectionContext.Provider value={connection}>
        <ChatRuntimeContext.Provider value={runtime}>
          <ChatThreadMessagesContext.Provider value={messages}>
            <ChatSessionActionsContext.Provider value={actions}>
              <ChatTranscriptContext.Provider value={transcript}>
                <ChatModelsContext.Provider value={models}>
                  <ChatThinkingContext.Provider value={thinking}>
                    <ChatCommandsProvider>
                      <ComposerImagesContext.Provider value={{ images, setImages }}>
                        <ChatAnnotationsProvider>{children}</ChatAnnotationsProvider>
                      </ComposerImagesContext.Provider>
                    </ChatCommandsProvider>
                  </ChatThinkingContext.Provider>
                </ChatModelsContext.Provider>
              </ChatTranscriptContext.Provider>
            </ChatSessionActionsContext.Provider>
          </ChatThreadMessagesContext.Provider>
        </ChatRuntimeContext.Provider>
      </ChatConnectionContext.Provider>
    </ChatSessionContext.Provider>
  );
}

type ResumeData = Parameters<ChatSessionActionsApi['respondToSuspension']>[1];

interface ReplyInput {
  toolCallId: string;
  approved: boolean;
  resumeData?: ResumeData;
}
