import { screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';

import { renderWithProviders } from '../../../../../../e2e/ui/render';
import { RouterSessionHost } from '../RouterSessionHost';
import { useSessionHost } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';

function HostSession() {
  const { sessionId, threadId, workItemId } = useSessionHost();
  return (
    <output aria-label="host session">
      {JSON.stringify({ sessionId: sessionId ?? null, threadId: threadId ?? null, workItemId: workItemId ?? null })}
    </output>
  );
}

function renderAt(path: string) {
  renderWithProviders(
    <MemoryRouter initialEntries={[path]}>
      <RouterSessionHost>
        <Routes>
          <Route path="/factories/:factoryId/workspaces/:sessionId" element={<HostSession />} />
          <Route path="/factories/:factoryId/workspaces/:sessionId/threads/:threadId" element={<HostSession />} />
          <Route path="/factories/:factoryId/cards/:workItemId/new/:draftSessionId" element={<HostSession />} />
        </Routes>
      </RouterSessionHost>
    </MemoryRouter>,
  );
}

describe('session host routes', () => {
  it('opens the session a bare session link names', () => {
    renderAt('/factories/fp-1/workspaces/session-1');

    expect(screen.getByLabelText('host session')).toHaveTextContent(
      JSON.stringify({ sessionId: 'session-1', threadId: null, workItemId: null }),
    );
  });

  it('opens the session and thread a thread link names', () => {
    renderAt('/factories/fp-1/workspaces/session-1/threads/thread-1');

    expect(screen.getByLabelText('host session')).toHaveTextContent(
      JSON.stringify({ sessionId: 'session-1', threadId: 'thread-1', workItemId: null }),
    );
  });

  it('names the card a card draft link starts a session for', () => {
    renderAt('/factories/fp-1/cards/card-1/new/draft-1');

    expect(screen.getByLabelText('host session')).toHaveTextContent(
      JSON.stringify({ sessionId: null, threadId: null, workItemId: 'card-1' }),
    );
  });
});
