import { waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import type { WorkItem } from '@internal/factory-contract';
import { SessionCardContext } from '@mastra/playground-ui/domains/factory/card-panel/session-card-context';
import { PageTitle } from '@mastra/playground-ui/domains/factory/session/thread/chat/components/PageTitle';
import { ChatSessionActionsContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ChatSessionActionsContext';
import type { ChatSessionActionsApi } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ChatSessionActionsContext';
import { ChatSessionContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ChatSessionContext';
import type { ChatSessionContextApi } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ChatSessionContext';
import {
  SessionHostContext,
  useSessionHost,
} from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';
import { renderWithProviders } from '../../../../../../e2e/ui/render';

const THREAD_ID = 'thread-1';
const THREADS = { list: [{ id: THREAD_ID, title: 'Fix login' }] };

const ACTIONS: ChatSessionActionsApi = {
  send: async () => undefined,
  sending: false,
  abort: async () => undefined,
  approveTool: async () => undefined,
  respondToSuspension: async () => undefined,
  replying: false,
  createThread: async () => ({ id: 'thread-2' }),
  switchingThread: false,
};

const SESSION: ChatSessionContextApi = {
  sessionId: 'session-1',
  resourceId: 'resource-1',
  sessionEnabled: true,
  resourceReady: true,
  sandboxReady: true,
  sandboxPreparing: false,
  resourceEnabled: true,
  baseUrl: 'http://localhost:4111',
  kind: 'factory',
};

const CARD: WorkItem = {
  id: 'card-1',
  orgId: 'org-1',
  createdBy: 'user-1',
  githubProjectId: 'fp-1',
  board: 'work',
  source: 'linear-issue',
  sourceKey: 'linear:ENG-123',
  parentWorkItemId: null,
  title: 'Login fails',
  url: null,
  stages: ['queued'],
  stageHistory: [],
  sessions: {},
  metadata: {},
  triageType: null,
  acceptedAt: null,
  description: null,
  revision: 1,
  createdAt: '2026-09-08T12:00:00Z',
  updatedAt: '2026-09-08T12:00:00Z',
};

/** Re-provides the session host and actions with only the given optional capabilities. */
function Host({ threads, children }: { threads?: ChatSessionActionsApi['threads']; children: ReactNode }) {
  const host = useSessionHost();
  return (
    <SessionHostContext.Provider value={{ ...host, threadId: THREAD_ID }}>
      <ChatSessionContext.Provider value={SESSION}>
        <ChatSessionActionsContext.Provider value={{ ...ACTIONS, threads }}>
          {children}
        </ChatSessionActionsContext.Provider>
      </ChatSessionContext.Provider>
    </SessionHostContext.Provider>
  );
}

function renderTitle(threads?: ChatSessionActionsApi['threads'], item?: WorkItem) {
  return renderWithProviders(
    <Host threads={threads}>
      <SessionCardContext.Provider
        value={{
          item,
          sessionItems: item ? [item] : [],
          board: undefined,
          boards: [],
          loading: false,
          failed: false,
          boardsLoading: false,
          boardsFailed: false,
        }}
      >
        <PageTitle />
      </SessionCardContext.Provider>
    </Host>,
  );
}

afterEach(() => {
  document.title = '';
});

describe('Session host without optional capabilities', () => {
  it('titles the tab from the thread list when the host has threads', async () => {
    renderTitle(THREADS);
    await waitFor(() => expect(document.title).toBe('Fix login | Mastra Factory'));
  });

  it('keeps the default tab title when the host has no threads', () => {
    renderTitle();
    expect(document.title).toBe('Mastra Factory');
  });

  it('titles the tab from the card the thread works on', async () => {
    renderTitle(THREADS, CARD);
    await waitFor(() => expect(document.title).toBe('ENG-123 | Mastra Factory'));
  });

  it('falls back to the thread title when the thread has no card', async () => {
    renderTitle(THREADS);
    await waitFor(() => expect(document.title).toBe('Fix login | Mastra Factory'));
  });
});
