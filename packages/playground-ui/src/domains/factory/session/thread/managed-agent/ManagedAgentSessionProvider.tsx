import { defaultModelPack } from '@internal/factory-contract';
import type {
  ModelPack,
  ModelPackSet,
  ModelSelectionRequest,
  PersonalModelDefaultsResponse,
} from '@internal/factory-contract';
import type { SessionModelCatalog } from '@mastra/client-js';
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { isThinkingLevelSetting, MASTRA_GATEWAY_PREFIX, thinkingProviderOptions } from '@mastra/core/llm/reasoning';
import type { ThinkingLevelSetting } from '@mastra/core/llm/reasoning';
import { omEventFromChunk } from '@mastra/core/memory/om-events';
import type { ChunkType } from '@mastra/core/stream';
import { useChat, useMastraClient } from '@mastra/react';
import { agentObjectiveQueryKey, useAgentObjective, useAgentObjectiveActions } from '@mastra/react/hooks/agents';
import { sessionModelCatalogQueryOptions, useChatModelCatalogRead, useFactoryWeb } from '@mastra/react/hooks/factory';
import type { PersonalModelDefaults } from '@mastra/react/hooks/factory';
import { isCancelledError, skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useEffectEvent, useMemo, useReducer, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ChatCommandsProvider } from '../chat/context/ChatCommandsProvider';

import { ChatConnectionContext } from '../chat/context/ChatConnectionContext';
import type { ChatConnectionApi } from '../chat/context/ChatConnectionContext';
import { routedModelDefaults } from '../chat/context/chatDefaultModel';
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
import { selectionPack } from '../chat/services/modelSelection';
import { initialChatRuntime, runtimeReducer } from '../chat/services/runtime';
import type { GoalSnapshot } from '../chat/services/runtime';
import { chatSessionPhase } from '../chat/services/sessionStatus';
import { AGENT_THINKING_DEFAULT, personalThinkingDefault } from '../chat/services/thinkingLevels';
import { managedAgentTranscript } from './managedAgentTranscript';
import { readThreadPreview, saveThreadPreview } from './threadPreviews';
import { browserTimeZoneAttributes } from '@/domains/agents/chat/browser-time-zone';
import type { PendingImage } from '@/domains/chat/transcript';
import { createLocalMessageId, localUserMessage } from '@/domains/chat/transcript/services/transcript';
import type { NoticeEntry } from '@/domains/chat/transcript/services/transcript';
import type { ActivityStatus } from '@/ds/components/Activity';
import { ChatAnnotationsProvider } from '@/ds/components/ai/annotations';

const NO_SELECTION: ModelSelectionRequest = { kind: 'default' };

/** Thread metadata key holding the model or pack and thinking level picked for that thread. */
const THREAD_MODEL_KEY = 'sessionModel';

interface ThreadModel {
  modelId?: string;
  packId?: string;
  thinkingLevel?: ThinkingLevelSetting;
}

function readThreadModel(metadata: Record<string, unknown> | undefined): ThreadModel {
  const value = metadata?.[THREAD_MODEL_KEY];
  if (!value || typeof value !== 'object') return {};
  const modelId = 'modelId' in value && typeof value.modelId === 'string' ? value.modelId : undefined;
  const packId = 'packId' in value && typeof value.packId === 'string' ? value.packId : undefined;
  const level = 'thinkingLevel' in value ? value.thinkingLevel : undefined;
  return { modelId, packId, thinkingLevel: isThinkingLevelSetting(level) ? level : undefined };
}

function threadSelection({ modelId, packId, thinkingLevel }: ThreadModel): ModelSelectionRequest {
  if (modelId) return { kind: 'model', modelId, thinkingLevel };
  if (packId) return { kind: 'pack', packId };
  return NO_SELECTION;
}

/** A pack carries its own level, so picking one drops a level picked before; a model or default keeps it. */
function pickedThreadModel(selection: ModelSelectionRequest, current: ThreadModel): ThreadModel {
  if (selection.kind === 'pack') return { packId: selection.packId };
  if (selection.kind === 'model') {
    return { modelId: selection.modelId, thinkingLevel: selection.thinkingLevel ?? current.thinkingLevel };
  }
  return { thinkingLevel: current.thinkingLevel };
}

interface ResolvedThreadModel {
  pack: ModelPack | undefined;
  /** Absent when the thread runs on the agent's own model. */
  modelId: string | undefined;
  thinkingLevel: ThinkingLevelSetting | undefined;
}

/** Without a model of its own, a thread runs on its pack, else the person's default pack. */
function resolveThreadModel(model: ThreadModel, packs: ModelPackSet): ResolvedThreadModel {
  const pack = model.modelId ? undefined : selectionPack(threadSelection(model), packs);
  const packModel = pack?.models[0];
  return {
    pack,
    modelId: model.modelId ?? packModel?.modelId,
    thinkingLevel: model.thinkingLevel ?? packModel?.thinkingLevel,
  };
}

const personalPacks = (personal: PersonalModelDefaultsResponse | undefined) =>
  routedModelDefaults('user', undefined, personal);

const NO_PERSONAL_DEFAULTS_RESPONSE: PersonalModelDefaultsResponse = {
  modelId: null,
  thinkingLevel: null,
  modelPacks: [],
  defaultModelPackId: null,
};

/** A host that reads no personal defaults gets none: no packs, and no thinking level unless the thread picks one. */
const NO_PERSONAL_DEFAULTS: PersonalModelDefaults = {
  data: NO_PERSONAL_DEFAULTS_RESPONSE,
  error: undefined,
  load: () => Promise.resolve(NO_PERSONAL_DEFAULTS_RESPONSE),
};

const managedAgentThreadKey = (address: string) => ['managed-agent-session', 'thread', address] as const;

interface ManagedAgentSessionProps {
  agentId: string;
  resourceId: string;
  /**
   * The thread the session shows. A host that mints a draft's thread id up front passes it from the draft on,
   * with `newThread`; otherwise it is absent on a draft until the first message creates one.
   */
  threadId?: string;
  /**
   * `threadId` names a thread not created yet. Nothing is read for it until this turns false, while the chat
   * keeps its identity, so a prompt shown on the draft stays the same bubble once its thread exists.
   */
  newThread?: boolean;
  baseUrl: string;
  activeModelId?: string;
  /**
   * The person's model packs and thinking default, read by the host with `usePersonalModelDefaults`.
   * Without it the session offers no packs and sends no thinking level unless the thread picks one.
   */
  personalDefaults?: PersonalModelDefaults;
  /** Reports the open thread's belt state (`working`, `ready` = waiting on you, or none) to hosts that draw it outside the view. */
  onActivityChange?: (threadId: string, status: ActivityStatus | undefined) => void;
  /** Runs before the message that creates the thread, e.g. to tie the new thread to a board card. A rejection stops the send. */
  beforeFirstSend?: () => Promise<void>;
  children: ReactNode;
}

/**
 * Fills the session view's contexts from a managed agent's memory thread instead of an
 * Agent Controller session. The thread id is the session id. The thread's model and thinking
 * level live in its metadata and ride along on each send. Permissions have no managed-agent
 * path yet, so they are left out and the view hides them.
 */
export function ManagedAgentSessionProvider(props: ManagedAgentSessionProps) {
  const { data } = useSessionHost();
  const viewerId = data.viewer?.user?.userId;
  const { baseUrl, agentId, resourceId, threadId } = props;
  // A draft moves to a shared resource on its first send. Keep its composer mounted across that move.
  const session = [baseUrl, viewerId, agentId, threadId];
  const address = JSON.stringify([...session, resourceId]);
  return <ManagedThread key={JSON.stringify(session)} {...props} address={address} viewerId={viewerId} />;
}

function ManagedThread({
  address,
  viewerId,
  agentId,
  resourceId,
  threadId,
  newThread = false,
  baseUrl,
  activeModelId,
  personalDefaults = NO_PERSONAL_DEFAULTS,
  onActivityChange,
  beforeFirstSend,
  children,
}: ManagedAgentSessionProps & {
  address: string;
  viewerId?: string;
}) {
  const client = useMastraClient();
  const web = useFactoryWeb();
  const queryClient = useQueryClient();
  const chat = useChat({
    agentId,
    resourceId,
    threadId,
    newThread,
    enableThreadSignals: true,
    withInitialHistory: !newThread,
  });
  // A thread not created yet has no history, model or goal to read; everything stored is read for this one.
  const routedThreadId = newThread ? undefined : threadId;
  const [notices, setNotices] = useState<NoticeEntry[]>([]);
  const [resolvedPrompts, setResolvedPrompts] = useState<ReadonlySet<string>>(() => new Set());
  // Prompts shown before they go out, e.g. while a draft creates its thread. Sending one hands it to useChat.
  const [shownPrompts, setShownPrompts] = useState<MastraDBMessage[]>([]);
  const dropShownPrompt = useCallback(
    (id: string) => setShownPrompts(prev => prev.filter(prompt => prompt.id !== id)),
    [],
  );
  const [images, setImages] = useState<PendingImage[]>([]);
  const [evaluation, setEvaluation] = useState<GoalSnapshot>();
  const objective = useAgentObjective({ agentId, threadId: routedThreadId, resourceId });
  const objectiveActions = useAgentObjectiveActions({ agentId, threadId: routedThreadId, resourceId });
  // A draft's composer creates the thread, then sends before the route catches up: that send goes to it.
  const draftThreadId = useRef<string | undefined>(undefined);
  const historyError = chat.threadSubscriptionError;
  // Only an empty transcript waits on history: a prompt already shown is the thread's first message.
  const transcriptEmpty = chat.messages.length === 0 && shownPrompts.length === 0;
  const historyLoading =
    Boolean(routedThreadId) && !historyError && chat.initialHistoryPagination === undefined && transcriptEmpty;

  const threadsKey = ['managed-agent-session', 'threads', baseUrl, viewerId, agentId, resourceId] as const;
  const threadsQuery = useQuery({
    queryKey: threadsKey,
    queryFn: () => client.listMemoryThreads({ agentId, resourceId }),
  });

  // The open thread itself, not the list: the list stops at one page, and the model lives on the thread.
  const threadKey = managedAgentThreadKey(address);
  const loadThread = useCallback(
    (id: string) => client.getMemoryThread({ threadId: id, agentId }).get(),
    [client, agentId],
  );
  const cached = viewerId && historyLoading ? readThreadPreview(queryClient, address) : undefined;
  const threadQuery = useQuery({
    queryKey: threadKey,
    queryFn: routedThreadId ? () => loadThread(routedThreadId) : skipToken,
    // The host may still consider the thread fresh after access changed.
    ...(cached && { refetchOnMount: 'always' }),
  });
  const threadConfirmed =
    threadQuery.isFetchedAfterMount &&
    threadQuery.isSuccess &&
    threadQuery.data.id === routedThreadId &&
    threadQuery.data.resourceId === resourceId;
  const preview = threadConfirmed ? cached : undefined;
  // A draft has no thread to store a pick on yet; the thread its first message creates takes it.
  const [draftModel, setDraftModel] = useState<ThreadModel>({});
  const storedModel = useMemo(
    () => (routedThreadId ? readThreadModel(threadQuery.data?.metadata ?? undefined) : draftModel),
    [routedThreadId, threadQuery.data, draftModel],
  );
  const { data: personal, error: defaultsError, load: readPersonalDefaults } = personalDefaults;
  const defaultsPending = personal === undefined && defaultsError === undefined;
  const packs = useMemo(() => personalPacks(personal), [personal]);
  const resolvedModel = useMemo(() => resolveThreadModel(storedModel, packs), [storedModel, packs]);
  // Without the person's defaults, a thread on a pack has no known model; the picker shows the read's failure instead.
  const modelId = resolvedModel.modelId ?? (defaultsError ? undefined : activeModelId);
  // Packs and the thinking default live in the person's defaults. A send or a pin that needs them waits for them,
  // and fails rather than guess a model when they can't be read.
  const loadPersonalDefaults = useCallback(
    () =>
      readPersonalDefaults().catch((cause: unknown) => {
        throw new Error('Unable to load your model defaults. Try again.', { cause });
      }),
    [readPersonalDefaults],
  );
  const saveThreadModel = useMutation({
    // Callers pass a change, not a whole value: the cached thread may not have loaded yet.
    mutationFn: async (change: (current: ThreadModel) => ThreadModel) => {
      if (!routedThreadId) return;
      const memoryThread = client.getMemoryThread({ threadId: routedThreadId, agentId });
      // The server replaces metadata whole, so merge into what the thread holds now, not a cached copy.
      const latest = await memoryThread.get();
      const metadata = latest.metadata ?? undefined;
      await memoryThread.update({
        resourceId,
        metadata: { ...metadata, [THREAD_MODEL_KEY]: change(readThreadModel(metadata)) },
      });
    },
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: threadKey }),
        queryClient.invalidateQueries({ queryKey: threadsKey }),
      ]),
  });
  const saveModel = saveThreadModel.mutateAsync;
  const changeModel = useCallback(
    async (change: (current: ThreadModel) => ThreadModel) => {
      if (routedThreadId) return saveModel(change);
      setDraftModel(change);
    },
    [routedThreadId, saveModel],
  );
  // The thread's model as saved, read before a send or a level change; a draft's lives here until its thread exists.
  const savedModel = useCallback(async (): Promise<ThreadModel> => {
    if (!routedThreadId) return draftModel;
    const thread = await queryClient.ensureQueryData({
      queryKey: managedAgentThreadKey(address),
      queryFn: () => loadThread(routedThreadId),
    });
    return readThreadModel(thread.metadata ?? undefined);
  }, [routedThreadId, queryClient, address, loadThread, draftModel]);
  // A level of its own detaches the thread from its pack onto the pack's model, as standalone Factory does, so the
  // override reads as the session's and a reset falls back to the person's default rather than the pack's level.
  // The pack is resolved from the thread as saved, not as rendered: another tab may have picked one since. A thread
  // on a model of its own has no pack to resolve, so an outage of the person's defaults doesn't stop its level.
  const detachFromPack = useCallback(
    async (thinkingLevel: ThinkingLevelSetting | undefined) => {
      const saved = await savedModel();
      const latestPacks = personalPacks(saved.modelId ? undefined : await loadPersonalDefaults());
      return changeModel(current => ({ modelId: resolveThreadModel(current, latestPacks).modelId, thinkingLevel }));
    },
    [savedModel, loadPersonalDefaults, changeModel],
  );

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

  const loadSessionCatalog = (sessionId: string): Promise<SessionModelCatalog> =>
    queryClient
      .ensureQueryData(sessionModelCatalogQueryOptions(web, { sessionId, resourceId, threadId: sessionId }))
      .catch((cause: unknown) => {
        // Leaving the thread cancels the read it shares with the model picker; the message still goes out.
        if (isCancelledError(cause)) return loadSessionCatalog(sessionId);
        throw new Error("Unable to load this session's models. Try again, or turn thinking off.", { cause });
      });

  const sendMutation = useMutation({
    mutationFn: async (message: OutgoingMessage | string) => {
      const outgoing = typeof message === 'string' ? { text: message } : message;
      const sendThreadId = threadId ?? draftThreadId.current;
      if (beforeFirstSend && chat.messages.length === 0 && !historyLoading && !historyError) await beforeFirstSend();
      // A message sent before the thread or the person's defaults load still goes out on the thread's own model.
      const sendStored = await savedModel();
      // A thread with its own model and level needs nothing from the person's defaults, so their outage doesn't stop it.
      const sendPersonal = sendStored.modelId && sendStored.thinkingLevel ? undefined : await loadPersonalDefaults();
      const sendModel = resolveThreadModel(sendStored, personalPacks(sendPersonal));
      const sendModelId = sendModel.modelId ?? activeModelId;
      const sendLevel = sendModel.thinkingLevel ?? sendPersonal?.thinkingLevel ?? undefined;
      // Only its session's catalog says whether the gateway can be asked to think, so a level waits for that catalog, and
      // the send fails rather than drop the level when it can't be read. A draft's thread exists by now.
      const sendCatalog =
        sendThreadId && sendModelId?.startsWith(MASTRA_GATEWAY_PREFIX) && sendLevel && sendLevel !== 'off'
          ? await loadSessionCatalog(sendThreadId)
          : undefined;
      const reasoningOptions = sendCatalog?.models.find(model => model.id === sendModelId)?.reasoningOptions;
      // useChat keys its copy of a shown prompt by the prompt's id, so the bubble stays one element across the send.
      const shownMessageId = outgoing.shownMessageId;
      if (shownMessageId) dropShownPrompt(shownMessageId);
      await chat.sendMessage({
        message: outgoing.text,
        clientMessageId: shownMessageId,
        ...browserTimeZoneAttributes(),
        threadId: sendThreadId,
        onChunk,
        ...(sendModel.modelId ? { model: sendModel.modelId } : {}),
        modelSettings: {
          providerOptions: sendModelId ? thinkingProviderOptions(sendModelId, sendLevel, reasoningOptions) : undefined,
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
      // Kept until the send lands, so a retry after a failed first send reuses the thread the draft created.
      draftThreadId.current = undefined;
    },
    // A send that failed before useChat took the prompt drops it, as useChat drops its own copy of a failed send.
    onError: (_error, message) => {
      if (typeof message !== 'string' && message.shownMessageId) dropShownPrompt(message.shownMessageId);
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
    mutationFn: async () => {
      // A retry after a failed first send goes to the thread the draft already created, saving the pick as it
      // stands now, since it may have changed after the failure.
      const draftId = draftThreadId.current;
      if (draftId) {
        const memoryThread = client.getMemoryThread({ threadId: draftId, agentId });
        const { metadata } = await memoryThread.get();
        await memoryThread.update({ resourceId, metadata: { ...metadata, [THREAD_MODEL_KEY]: draftModel } });
        return { id: draftId };
      }
      const picked = Object.values(draftModel).some(value => value !== undefined);
      const thread = await client.createMemoryThread({
        agentId,
        resourceId,
        // A minted thread id is the one the session already shows.
        ...(newThread && threadId ? { threadId } : {}),
        ...(picked ? { metadata: { [THREAD_MODEL_KEY]: draftModel } } : {}),
      });
      draftThreadId.current = thread.id;
      return { id: thread.id };
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: threadsKey }),
  });

  const { navigate, links } = useSessionHost();
  const cloneThreadMutation = useMutation({
    mutationFn: async () => {
      if (!routedThreadId) return;
      const { thread } = await client.getMemoryThread({ threadId: routedThreadId, agentId }).clone({ resourceId });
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
    if (!routedThreadId || !onActivityChange) return;
    onActivityChange(routedThreadId, activity);
    return () => onActivityChange(routedThreadId, undefined);
  }, [routedThreadId, activity, onActivityChange]);
  const session = useMemo<ChatSessionContextApi>(
    () => ({
      sessionId: routedThreadId ?? '',
      resourceId,
      sessionEnabled: true,
      sandboxReady: true,
      resourceReady: true,
      sandboxPreparing: false,
      resourceEnabled: Boolean(routedThreadId),
      sessionThreadId: routedThreadId,
      baseUrl,
      kind: 'user',
    }),
    [routedThreadId, resourceId, baseUrl],
  );

  const connection = useMemo<ChatConnectionApi>(
    () => ({ status: 'ready', threadId: routedThreadId }),
    [routedThreadId],
  );

  const localUser = useCallback((text: string, _steer?: boolean, files?: OutgoingMessage['files']) => {
    const id = createLocalMessageId();
    setShownPrompts(prev => [...prev, localUserMessage({ id, text, files })]);
    return id;
  }, []);
  const transcript = useMemo<ChatTranscriptApi>(() => {
    const state =
      preview ??
      managedAgentTranscript({
        messages: shownPrompts.length ? [...chat.messages, ...shownPrompts] : chat.messages,
        threadId: routedThreadId,
        running,
        notices,
        resolvedPrompts,
      });
    return {
      transcript: state,
      busy: running || chat.isAwaitingToolApproval,
      phase: chatSessionPhase({
        sessionError: false,
        threadError: Boolean(historyError),
        hasThread: Boolean(routedThreadId),
        running,
        initializing: historyLoading,
        pending: state.pending,
      }),
      initializing: historyLoading,
      loadingHistory: historyLoading && !preview,
      initialHistoryReady: !historyLoading,
      localUser,
      failLocalUser: dropShownPrompt,
      reset: () => {
        setNotices([]);
        setResolvedPrompts(new Set());
        setShownPrompts([]);
      },
      resolvePrompt,
      clearPending: () => {},
      pushNotice,
      loadMore: { hasMore: false, isLoading: false },
    };
  }, [
    preview,
    chat.messages,
    chat.isAwaitingToolApproval,
    shownPrompts,
    routedThreadId,
    running,
    notices,
    resolvedPrompts,
    historyLoading,
    localUser,
    dropShownPrompt,
    historyError,
    resolvePrompt,
    pushNotice,
  ]);

  // Snapshot each history page once. Live tokens and optimistic prompts must never drive cache writes.
  const recordHistory = useEffectEvent(() => {
    if (!viewerId || !routedThreadId) return;
    if (historyError || threadQuery.isError) saveThreadPreview(queryClient, address);
    else if (chat.initialHistoryPagination) saveThreadPreview(queryClient, address, transcript.transcript);
  });
  useEffect(() => {
    recordHistory();
  }, [chat.initialHistoryPagination, historyError, threadQuery.isError]);

  const { catalog } = useChatModelCatalogRead({
    factoryId: undefined,
    kind: 'user',
    // A draft has no session to read a session catalog for, so it reads the settings catalog. A minted thread id names
    // the draft, so the session it becomes is known as the draft's own.
    draftSessionId: routedThreadId ? undefined : (threadId ?? 'draft'),
    sessionId: routedThreadId ?? '',
    resourceId,
    threadId: routedThreadId ?? '',
    resourceReady: true,
  });
  const selectModel = useCallback(
    (selection: ModelSelectionRequest) => changeModel(current => pickedThreadModel(selection, current)),
    [changeModel],
  );
  const models = useMemo<ChatModelsApi>(
    () => ({
      catalog,
      activeModelId: modelId,
      modelPacks: packs.modelPacks,
      defaultModelPack: defaultModelPack(packs),
      selectedPack: resolvedModel.pack,
      // A send carries one model, so a pack runs only its first.
      packsRunFirstModelOnly: true,
      selection: threadSelection(storedModel),
      selectedThinkingLevel: resolvedModel.thinkingLevel,
      switching: saveThreadModel.isPending,
      isLoading: (Boolean(routedThreadId) && threadQuery.isPending) || defaultsPending,
      error: defaultsError,
      select: selectModel,
    }),
    [
      catalog,
      modelId,
      packs,
      resolvedModel,
      storedModel,
      saveThreadModel.isPending,
      routedThreadId,
      threadQuery.isPending,
      defaultsPending,
      defaultsError,
      selectModel,
    ],
  );

  const threadsLoaded = !threadsQuery.isPending;
  const thinking = useMemo<ChatThinkingApi>(() => {
    // With no level of its own or the person's, a send carries none and the agent decides; the picker says so.
    const thinkingDefault = defaultsPending
      ? undefined
      : personal?.thinkingLevel
        ? personalThinkingDefault(personal.thinkingLevel)
        : AGENT_THINKING_DEFAULT;
    const override = resolvedModel.thinkingLevel;
    const sessionLevel = storedModel.thinkingLevel;
    return {
      level: override ? { level: override, origin: 'session' } : thinkingDefault,
      thinkingDefault,
      loadError: defaultsError,
      override,
      setLevel: detachFromPack,
      resetLevel: () => detachFromPack(undefined),
      sessionLevel: { loaded: threadsLoaded, level: sessionLevel, load: async () => sessionLevel },
    };
  }, [personal, defaultsPending, resolvedModel, storedModel, detachFromPack, threadsLoaded, defaultsError]);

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
    // A handoff into a new thread starts it on the model or pack the card had picked.
    model: { setSelection: selectModel },
    followUp: routedThreadId
      ? (text, options) => {
          // useChat shows the queued copy under the prompt's key, so the bubble stays one element across the hand-off.
          const shownMessageId = options?.shownMessageId;
          if (shownMessageId) dropShownPrompt(shownMessageId);
          return chat.queueMessage({ message: text, clientMessageId: shownMessageId, ...browserTimeZoneAttributes() });
        }
      : undefined,
    goal: routedThreadId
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
      ...(routedThreadId ? { clone: () => cloneThreadMutation.mutateAsync() } : {}),
    },
  };

  const messages = { threadId: routedThreadId, isPending: historyLoading, error: historyError };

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
