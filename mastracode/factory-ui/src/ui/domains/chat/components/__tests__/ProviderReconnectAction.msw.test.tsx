import { screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { ChatModelsProvider } from '../../context/ChatModelsProvider';
import { RouterSessionHost } from '../../context/RouterSessionHost';
import { describe, expect, it } from 'vitest';

import { server } from '../../../../../../e2e/ui/msw-server';
import { TEST_BASE_URL, renderWithProviders } from '../../../../../../e2e/ui/render';
import { ChatSessionContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ChatSessionContext';
import { ChatConnectionContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ChatConnectionContext';
import type { ChatSessionContextApi } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ChatSessionContext';
import { ProviderReconnectAction } from '@mastra/playground-ui/domains/factory/session/thread/chat/components/ProviderReconnectAction';

const VIEWER_ID = 'user-1';
const ward = { id: 'user-2', name: 'Ward Peeters' };
// An automatic run: the server names the Factory as the session's owner.
const theFactory = { id: 'factory-project:factory-1', name: 'Factory' };

const liveSession: ChatSessionContextApi = {
  sessionId: 'session-1',
  resourceId: 'user-1',
  sessionThreadId: 'thread-1',
  sessionEnabled: true,
  resourceReady: true,
  sandboxReady: true,
  sandboxPreparing: false,
  resourceEnabled: true,
  baseUrl: TEST_BASE_URL,
  kind: 'user',
  draftSessionId: undefined,
  factorySessionState: { factoryProjectId: 'factory-1', projectRepositoryId: 'repository-1' },
};

function serveSession(modelScope: 'factory' | 'user') {
  server.use(
    http.get(`${TEST_BASE_URL}/auth/me`, () =>
      HttpResponse.json({ authenticated: true, authEnabled: true, user: { userId: VIEWER_ID } }),
    ),
    http.get(`${TEST_BASE_URL}/web/factory/projects/factory-1`, () =>
      HttpResponse.json({ project: { id: 'factory-1', modelScope: 'hybrid' } }),
    ),
    http.get(`${TEST_BASE_URL}/web/config/models`, () =>
      HttpResponse.json({ models: [], modelScope, defaultModelId: null }),
    ),
    http.get(`${TEST_BASE_URL}/web/config/default-model`, () =>
      HttpResponse.json({ modelId: null, thinkingLevel: null, modelPacks: [], defaultModelPackId: null }),
    ),
  );
}

function renderAction(session: ChatSessionContextApi) {
  renderWithProviders(
    <MemoryRouter initialEntries={['/factories/factory-1/sessions/session-1']}>
      <RouterSessionHost>
        <ChatSessionContext.Provider value={session}>
          <ChatConnectionContext.Provider value={{ status: 'ready', threadId: 'thread-1' }}>
            <ChatModelsProvider>
              <ProviderReconnectAction entryId="failed-reply" recoveries={['credentials', 'model']} />
            </ChatModelsProvider>
          </ChatConnectionContext.Provider>
        </ChatSessionContext.Provider>
      </RouterSessionHost>
    </MemoryRouter>,
  );
}

describe('ProviderReconnectAction', () => {
  it.each([
    {
      modelScope: 'factory',
      ownedBy: 'nobody',
      owner: undefined,
      href: '/factories/factory-1/settings/models#factory-defaults',
    },
    {
      modelScope: 'factory',
      ownedBy: 'a teammate',
      owner: ward,
      href: '/factories/factory-1/settings/models#factory-defaults',
    },
    {
      modelScope: 'user',
      ownedBy: 'nobody',
      owner: undefined,
      href: '/factories/factory-1/settings/models#personal-defaults',
    },
    {
      modelScope: 'user',
      ownedBy: 'the viewer',
      owner: { id: VIEWER_ID },
      href: '/factories/factory-1/settings/models#personal-defaults',
    },
  ] as const)('links a $modelScope-scoped session owned by $ownedBy to $href', async ({ modelScope, owner, href }) => {
    serveSession(modelScope);
    renderAction({ ...liveSession, owner });

    expect(await screen.findByRole('link', { name: 'Review credentials' })).toHaveAttribute('href', href);
  });

  it('names the teammate whose connection a personal-credential session runs on', async () => {
    serveSession('user');
    renderAction({ ...liveSession, owner: ward });

    expect(await screen.findByText('Ward Peeters needs to reconnect')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Review credentials' })).not.toBeInTheDocument();
  });

  it('sends a run the Factory started itself to model routing, since nobody can sign in as the Factory', async () => {
    serveSession('user');
    renderAction({ ...liveSession, owner: theFactory });

    expect(await screen.findByRole('link', { name: 'Review model routing' })).toHaveAttribute(
      'href',
      '/factories/factory-1/settings/models',
    );
    expect(screen.queryByText(/needs to reconnect/)).not.toBeInTheDocument();
  });
});
