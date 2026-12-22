/* eslint-disable react-refresh/only-export-components -- a fixture module: its data, spies and provider travel together */
import type { ModelCatalogEntry } from '@internal/factory-contract';
import { forwardRef, useState } from 'react';
import type { ReactNode } from 'react';
import { fn } from 'storybook/test';

import { ChatCommandsProvider } from '@/domains/factory/session/thread/chat/context/ChatCommandsProvider';
import { ChatConnectionContext } from '@/domains/factory/session/thread/chat/context/ChatConnectionContext';
import type { ConnectionStatus } from '@/domains/factory/session/thread/chat/context/ChatConnectionContext';
import { ChatModelsContext } from '@/domains/factory/session/thread/chat/context/ChatModelsContext';
import type { ChatModelsApi } from '@/domains/factory/session/thread/chat/context/ChatModelsContext';
import { ChatRuntimeContext } from '@/domains/factory/session/thread/chat/context/ChatRuntimeContext';
import type { ChatRuntimeApi } from '@/domains/factory/session/thread/chat/context/ChatRuntimeContext';
import { ChatSessionActionsContext } from '@/domains/factory/session/thread/chat/context/ChatSessionActionsContext';
import type { ChatSessionActionsApi } from '@/domains/factory/session/thread/chat/context/ChatSessionActionsContext';
import { ChatSessionContext } from '@/domains/factory/session/thread/chat/context/ChatSessionContext';
import type { ChatSessionContextApi } from '@/domains/factory/session/thread/chat/context/ChatSessionContext';
import { ChatThinkingContext } from '@/domains/factory/session/thread/chat/context/ChatThinkingContext';
import type { ChatThinkingApi } from '@/domains/factory/session/thread/chat/context/ChatThinkingContext';
import { ChatThreadMessagesContext } from '@/domains/factory/session/thread/chat/context/ChatThreadMessagesContext';
import { ChatTranscriptContext } from '@/domains/factory/session/thread/chat/context/ChatTranscriptContext';
import type { ChatTranscriptApi } from '@/domains/factory/session/thread/chat/context/ChatTranscriptContext';
import { ComposerImagesContext } from '@/domains/factory/session/thread/chat/context/ComposerImagesContext';
import type { PendingImage } from '@/domains/factory/session/thread/chat/context/ComposerImagesContext';
import { SessionHostContext } from '@/domains/factory/session/thread/chat/context/SessionHostContext';
import type {
  SessionHost,
  SessionHostData,
  SessionLinkProps,
} from '@/domains/factory/session/thread/chat/context/SessionHostContext';
import type { ChatSessionPhase } from '@/domains/factory/session/thread/chat/services/sessionStatus';
import type { TimelineEntry } from '@/domains/factory/session/thread/chat/services/transcript';
import { ChatAnnotationsProvider } from '@/ds/components/ai/annotations';
import { TooltipProvider } from '@/ds/components/Tooltip';

/** The models a personal Factory session can pick, each on the viewer's own key. */
export const sessionModels: ModelCatalogEntry[] = [
  {
    id: 'anthropic/claude-sonnet-4-5',
    provider: 'anthropic',
    modelName: 'claude-sonnet-4-5',
    hasApiKey: true,
    reasoningOptions: [{ type: 'effort', values: ['low', 'medium', 'high'] }],
    credentialLabel: 'Anthropic API key',
    credentialHolder: 'personal',
  },
  {
    id: 'anthropic/claude-haiku-4-5',
    provider: 'anthropic',
    modelName: 'claude-haiku-4-5',
    hasApiKey: true,
    reasoningOptions: [{ type: 'effort', values: ['low', 'medium', 'high'] }],
    credentialLabel: 'Anthropic API key',
    credentialHolder: 'personal',
  },
  {
    id: 'openai/gpt-5',
    provider: 'openai',
    modelName: 'gpt-5',
    hasApiKey: true,
    reasoningOptions: [{ type: 'effort', values: ['minimal', 'low', 'medium', 'high'] }],
    credentialLabel: 'OpenAI API key',
    credentialHolder: 'personal',
  },
];

/** What a story asserts on: every write the session's surfaces can ask for. */
export interface FactorySessionSpies {
  actions: ChatSessionActionsApi;
  transcript: Pick<
    ChatTranscriptApi,
    'localUser' | 'failLocalUser' | 'reset' | 'resolvePrompt' | 'clearPending' | 'pushNotice'
  >;
  selectModel: NonNullable<ChatModelsApi['select']>;
  thinking: Pick<ChatThinkingApi, 'setLevel' | 'resetLevel'>;
  navigate: SessionHost['navigate'];
}

/** Fresh spies; Storybook clears them between stories, so a module-level set is safe to share. */
export function factorySessionSpies(): FactorySessionSpies {
  return {
    actions: {
      send: fn(async () => undefined),
      sending: false,
      abort: fn(async () => undefined),
      approveTool: fn(async () => undefined),
      respondToSuspension: fn(async () => undefined),
      replying: false,
      createThread: fn(async () => ({ id: 'thread-new' })),
      switchingThread: false,
      followUp: fn(async () => undefined),
      goal: {
        set: fn(async () => undefined),
        pause: fn(async () => undefined),
        resume: fn(async () => undefined),
        clear: fn(async () => undefined),
      },
    },
    transcript: {
      localUser: fn(() => 'local-message'),
      failLocalUser: fn(),
      reset: fn(),
      resolvePrompt: fn(),
      clearPending: fn(),
      pushNotice: fn(),
    },
    selectModel: fn(async () => undefined),
    thinking: { setLevel: fn(async () => undefined), resetLevel: fn(async () => undefined) },
    navigate: fn(),
  };
}

const StoryLink = forwardRef<HTMLAnchorElement, SessionLinkProps>(function StoryLink(
  { returnHere: _returnHere, ...props },
  ref,
) {
  return <a ref={ref} {...props} />;
});

const links: SessionHost['links'] = {
  settings: (section, anchor) => (anchor ? `/settings/${section}#${anchor}` : `/settings/${section}`),
  thread: ({ sessionId, threadId }) => `/workspaces/${sessionId}/threads/${threadId}`,
  userThread: threadId => `/user/threads/${threadId}`,
  newUserSession: () => '/user/new',
  channelThread: threadId => `/threads/${threadId}`,
  knowledgePage: pageId => `/knowledge?page=${pageId}`,
  project: projectId => `/projects/${projectId}`,
  card: workItemId => `/cards/${workItemId}`,
  workItemBoard: () => '/boards/work',
};

const SESSION_ID = 'session-ledger-export';

export interface FactorySessionProps {
  spies: FactorySessionSpies;
  /** The session's connection; `connecting` on a thread page reads as the thread preparing. */
  connection?: ConnectionStatus;
  phase?: ChatSessionPhase;
  /** Defaults to whether the phase is a live run. */
  busy?: boolean;
  entries?: TimelineEntry[];
  tasks?: ChatTranscriptApi['transcript']['tasks'];
  /** The thread's first messages are still loading. */
  loadingHistory?: boolean;
  /** Why the thread's messages couldn't be read. */
  historyError?: Error;
  session?: Partial<ChatSessionContextApi>;
  runtime?: Partial<ChatRuntimeApi>;
  models?: Partial<ChatModelsApi>;
  /** The session's thinking level; `null` for a host without one. */
  thinking?: Partial<ChatThinkingApi> | null;
  host?: Partial<Omit<SessionHost, 'data' | 'navigate'>>;
  hostData?: Partial<SessionHostData>;
  initialDraft?: string;
  initialImages?: PendingImage[];
  children: ReactNode;
}

/**
 * A Factory session's contexts with fixed values, the way `RouterSessionHost` and the session provider
 * hand them to the chat: a personal session on its thread page, connected and idle unless a story says otherwise.
 */
export function FactorySession({
  spies,
  connection = 'ready',
  phase,
  busy = phase === 'working',
  entries = [],
  tasks = [],
  loadingHistory = false,
  historyError,
  session,
  runtime,
  models,
  thinking,
  host,
  hostData,
  initialDraft,
  initialImages = [],
  children,
}: FactorySessionProps) {
  const [images, setImages] = useState<PendingImage[]>(initialImages);

  const sessionHost: SessionHost = {
    factoryProjectId: 'project-ledger',
    sessionId: undefined,
    threadId: SESSION_ID,
    draftSessionId: undefined,
    routeKind: 'user-thread',
    location: { pathname: `/user/threads/${SESSION_ID}`, search: '', state: null },
    LinkComponent: StoryLink,
    links,
    ...host,
    navigate: spies.navigate,
    data: {
      viewer: { authEnabled: true, user: { userId: 'user-dana', name: 'Dana Ruiz' } },
      createUserSession: async () => {
        throw new Error('Stories start no sessions');
      },
      answerParkedApproval: async () => undefined,
      onSessionTitleChanged: async () => undefined,
      invalidateSessions: async () => undefined,
      ...hostData,
    },
  };

  const chatSession: ChatSessionContextApi = {
    sessionId: SESSION_ID,
    resourceId: 'user-dana',
    sessionEnabled: true,
    resourceReady: true,
    sandboxReady: true,
    sandboxPreparing: false,
    resourceEnabled: true,
    baseUrl: 'http://localhost:4111',
    kind: 'user',
    factorySessionState: { factoryProjectId: 'project-ledger', projectRepositoryId: 'repo-ledger' },
    ...session,
  };

  const transcript: ChatTranscriptApi = {
    transcript: { entries, pending: false, tasks, threadId: SESSION_ID },
    viewerId: 'user-dana',
    busy,
    phase,
    initializing: phase === 'initializing',
    loadingHistory,
    initialHistoryReady: !loadingHistory,
    loadMore: { hasMore: false, isLoading: false },
    ...spies.transcript,
  };

  const chatRuntime: ChatRuntimeApi = {
    followUpCount: 0,
    runsStarted: 1,
    omPhase: 'idle',
    bufferingMessages: false,
    bufferingObservations: false,
    tokensPerSec: 0,
    ...runtime,
  };

  const chatModels: ChatModelsApi = {
    activeModelId: 'anthropic/claude-sonnet-4-5',
    modelPacks: [],
    defaultModelPack: undefined,
    selectedPack: undefined,
    selection: { kind: 'default' },
    selectedThinkingLevel: undefined,
    switching: false,
    isLoading: false,
    error: undefined,
    select: spies.selectModel,
    catalog: { modelScope: 'user', projectModelScope: 'user', models: sessionModels },
    ...models,
  };

  const chatThinking: ChatThinkingApi | null =
    thinking === null
      ? null
      : {
          level: { level: 'medium', origin: 'personal' },
          thinkingDefault: { level: 'medium', origin: 'personal' },
          loadError: undefined,
          override: undefined,
          sessionLevel: { loaded: true, level: undefined, load: async () => undefined },
          ...spies.thinking,
          ...thinking,
        };

  return (
    <TooltipProvider>
      <SessionHostContext.Provider value={sessionHost}>
        <ChatSessionContext.Provider value={chatSession}>
          <ChatConnectionContext.Provider value={{ status: connection, threadId: SESSION_ID }}>
            <ChatTranscriptContext.Provider value={transcript}>
              <ChatRuntimeContext.Provider value={chatRuntime}>
                <ChatModelsContext.Provider value={chatModels}>
                  <ChatThinkingContext.Provider value={chatThinking}>
                    <ChatSessionActionsContext.Provider value={spies.actions}>
                      <ComposerImagesContext.Provider value={{ images, setImages }}>
                        <ChatAnnotationsProvider>
                          <ChatThreadMessagesContext.Provider
                            value={{ threadId: SESSION_ID, isPending: loadingHistory, error: historyError }}
                          >
                            <ChatCommandsProvider initialDraft={initialDraft}>{children}</ChatCommandsProvider>
                          </ChatThreadMessagesContext.Provider>
                        </ChatAnnotationsProvider>
                      </ComposerImagesContext.Provider>
                    </ChatSessionActionsContext.Provider>
                  </ChatThinkingContext.Provider>
                </ChatModelsContext.Provider>
              </ChatRuntimeContext.Provider>
            </ChatTranscriptContext.Provider>
          </ChatConnectionContext.Provider>
        </ChatSessionContext.Provider>
      </SessionHostContext.Provider>
    </TooltipProvider>
  );
}
