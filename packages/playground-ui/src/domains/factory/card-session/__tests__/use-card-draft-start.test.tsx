// @vitest-environment jsdom
import type { WorkItem } from '@mastra/client-js';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { initialTranscript } from '../../../chat/transcript/services/transcript';
import { ChatModelsContext } from '../../session/thread/chat/context/ChatModelsContext';
import type { ChatModelsApi } from '../../session/thread/chat/context/ChatModelsContext';
import { ChatTranscriptContext } from '../../session/thread/chat/context/ChatTranscriptContext';
import type { ChatTranscriptApi } from '../../session/thread/chat/context/ChatTranscriptContext';
import { SessionHostContext } from '../../session/thread/chat/context/SessionHostContext';
import type { SessionHost } from '../../session/thread/chat/context/SessionHostContext';
import { useCardDraftStart } from '../use-card-draft-start';

afterEach(cleanup);

const item: WorkItem = {
  id: 'w1',
  orgId: 'org',
  createdBy: 'u1',
  factoryProjectId: 'fp-1',
  externalSource: null,
  parentWorkItemId: null,
  title: 'Fix the login redirect',
  stages: ['backlog'],
  stageHistory: [],
  sessions: {},
  metadata: null,
  revision: 1,
  version: 'v1',
  createdAt: '2026-11-27T00:00:00.000Z',
  updatedAt: '2026-11-27T00:00:00.000Z',
};

const models: ChatModelsApi = {
  activeModelId: 'openai/gpt-5',
  modelPacks: [],
  defaultModelPack: undefined,
  selectedPack: undefined,
  selection: { kind: 'default' },
  selectedThinkingLevel: undefined,
  switching: false,
  isLoading: false,
  error: undefined,
};

const transcript: ChatTranscriptApi = {
  transcript: initialTranscript,
  busy: false,
  phase: undefined,
  initializing: false,
  loadingHistory: false,
  initialHistoryReady: true,
  localUser: () => 'shown-1',
  failLocalUser: () => {},
  reset: () => {},
  resolvePrompt: () => {},
  clearPending: () => {},
  pushNotice: () => {},
  loadMore: { hasMore: false, isLoading: false },
};

// A card draft as hosts mounted it before `useDraftSessionStart`: no query client and no draft id.
const host: SessionHost = {
  factoryProjectId: 'fp-1',
  sessionId: undefined,
  threadId: undefined,
  draftSessionId: undefined,
  workItemId: 'w1',
  routeKind: 'card-draft',
  location: { pathname: '/cards/w1', search: '', state: null },
  LinkComponent: 'a',
  navigate: vi.fn(),
  links: {
    settings: section => `/settings/${section}`,
    thread: ({ threadId }) => `/sessions/${threadId}`,
    userThread: threadId => `/sessions/${threadId}`,
    newUserSession: () => '/sessions/new',
    channelThread: threadId => `/sessions/${threadId}`,
    knowledgePage: pageId => `/knowledge/${pageId}`,
    project: projectId => `/projects/${projectId}`,
    card: id => `/cards/${id}`,
    workItemBoard: () => '/board',
  },
  data: {
    viewer: { authEnabled: false },
    createUserSession: () => Promise.reject(new Error('not used')),
    answerParkedApproval: () => Promise.resolve(),
    onSessionTitleChanged: () => Promise.resolve(),
    invalidateSessions: () => Promise.resolve(),
  },
};

function CardDraft({ children }: { children: ReactNode }) {
  return (
    <SessionHostContext.Provider value={host}>
      <ChatModelsContext.Provider value={models}>
        <ChatTranscriptContext.Provider value={transcript}>{children}</ChatTranscriptContext.Provider>
      </ChatModelsContext.Provider>
    </SessionHostContext.Provider>
  );
}

it("still starts a card's session for a host without a query client or a draft id", async () => {
  const createSession = vi.fn(async () => ({ sessionId: 'session-new', threadId: 'thread-new' }));
  const bindSession = vi.fn(async () => ({}));
  const { result } = renderHook(() => useCardDraftStart(item, { ready: true, createSession, bindSession }), {
    wrapper: CardDraft,
  });

  expect(result.current.ready).toBe(true);
  await act(() => result.current.start({ prompt: 'Fix it', files: [] }));

  expect(createSession).toHaveBeenCalledWith(item, expect.any(Function));
  expect(bindSession).toHaveBeenCalledWith({
    workItemId: 'w1',
    sessionId: 'session-new',
    threadId: 'thread-new',
    branch: 'factory/item-w1',
  });
  expect(host.navigate).toHaveBeenCalledWith('/sessions/thread-new', {
    replace: true,
    state: expect.objectContaining({ handoffPrompt: 'Fix it', continuesTranscript: 'w1' }),
  });
});
