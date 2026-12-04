import { screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';

import { server } from '../../../../../../e2e/ui/msw-server';
import { TEST_BASE_URL, renderWithProviders } from '../../../../../../e2e/ui/render';
import { ChatSessionContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ChatSessionContext';
import { SessionsSection } from '../SessionsSection';
import { LIVE_SESSION, testChatSession } from './fixtures/sessionsSection';

const FACTORY_ID = 'factory-project-1';
const SHOWN_KEY = `factory:${FACTORY_ID}:nav:sessionsShown`;

/** A Factory without repositories, which lists sessions only once it has some. */
function stubFactoryWithoutRepositories(rows: () => Response | Promise<Response>) {
  server.use(
    http.get(`${TEST_BASE_URL}/web/factory/projects`, () =>
      HttpResponse.json({ projects: [{ id: FACTORY_ID, name: 'Acme Factory', repositories: [] }] }),
    ),
    http.get(`${TEST_BASE_URL}/web/factory/projects/:factoryId/session-rows`, rows),
  );
}

const noSessions = () => HttpResponse.json({ total: 0, matching: 0, groups: [], boards: [], owners: [] });

function renderSection() {
  return renderWithProviders(
    <MemoryRouter initialEntries={[`/factories/${FACTORY_ID}/work`]}>
      <ChatSessionContext.Provider value={testChatSession(FACTORY_ID, 'github-project-1', LIVE_SESSION)}>
        <Routes>
          <Route path="/factories/:factoryId/work" element={<SessionsSection />} />
        </Routes>
      </ChatSessionContext.Provider>
    </MemoryRouter>,
  );
}

describe('Sessions section before its rows load', () => {
  it('shows nothing on a first visit until the rows answer, then leaves no section when the Factory has none', async () => {
    let answer = () => {};
    const answered = new Promise<void>(resolve => {
      answer = resolve;
    });
    let asked = false;
    stubFactoryWithoutRepositories(async () => {
      asked = true;
      await answered;
      return noSessions();
    });
    renderSection();

    // No placeholder that could vanish: the section is last in the nav, so appearing later moves nothing.
    await waitFor(() => expect(asked).toBe(true));
    expect(screen.queryByRole('status', { name: 'Loading sessions' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Sessions' })).not.toBeInTheDocument();

    answer();
    await waitFor(() => expect(localStorage.getItem(SHOWN_KEY)).toBe('false'));
    expect(screen.queryByRole('region', { name: 'Sessions' })).not.toBeInTheDocument();
  });

  it('shows nothing on a reload that last saw no section, while the rows load', async () => {
    localStorage.setItem(SHOWN_KEY, 'false');
    stubFactoryWithoutRepositories(() => new Promise<Response>(() => {}));
    renderSection();

    // Give the Factory list time to answer: the section still never appears, not even as a skeleton.
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(screen.queryByRole('status', { name: 'Loading sessions' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Sessions' })).not.toBeInTheDocument();
  });

  it('shows the section with its rows loading on a reload that last saw it', async () => {
    localStorage.setItem(SHOWN_KEY, 'true');
    stubFactoryWithoutRepositories(() => new Promise<Response>(() => {}));
    renderSection();

    expect(await screen.findByRole('region', { name: 'Sessions' })).toBeInTheDocument();
  });
});
