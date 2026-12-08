import { Toaster } from '@mastra/playground-ui/components/Toaster';
import { toast } from '@mastra/playground-ui/utils/toast';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentCrumb, AgentSwitcher } from '../agent-crumb';
import { AGENT_ID, OTHER_AGENT_ID, twoAgents } from './fixtures/agent-crumbs';
import { TestLinkProvider } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

/** Holds `GET /api/agents` until the returned `release` is called. */
const holdAgents = () => {
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  server.use(
    http.get(`${TEST_BASE_URL}/api/agents`, async () => {
      await held;
      return HttpResponse.json(twoAgents);
    }),
  );
  return release;
};

const serveAgents = () => server.use(http.get(`${TEST_BASE_URL}/api/agents`, () => HttpResponse.json(twoAgents)));

const failAgents = () =>
  server.use(
    http.get(`${TEST_BASE_URL}/api/agents`, () =>
      // A 4xx surfaces at once: the client only retries server errors.
      HttpResponse.json({ error: 'Agents are unavailable' }, { status: 400 }),
    ),
  );

const renderCrumbs = (agentId = AGENT_ID, navigate = vi.fn<(path: string) => void>()) =>
  renderWithProviders(
    <TestLinkProvider navigate={navigate}>
      <Routes>
        <Route
          path="/agents/:agentId/chat"
          element={
            <>
              <span data-testid="crumb">
                <AgentCrumb />
              </span>
              <AgentSwitcher />
            </>
          }
        />
      </Routes>
      <Toaster />
    </TestLinkProvider>,
    { router: { initialEntries: [`/agents/${agentId}/chat`] } },
  );

const switcher = () => screen.getByRole('combobox', { name: 'Switch agent' });

afterEach(() => {
  toast.dismiss();
});

describe('agent crumbs', () => {
  describe('while the agents load', () => {
    it('shows a placeholder crumb and keeps the switcher closed', async () => {
      const release = holdAgents();
      renderCrumbs();

      expect(screen.getByTestId('crumb').textContent).toBe('');
      expect(switcher().hasAttribute('disabled')).toBe(true);
      expect(switcher().textContent).toContain('Loading agents...');

      release();

      await waitFor(() => expect(screen.getByTestId('crumb').textContent).toBe('Support Bot'));
      expect(switcher().hasAttribute('disabled')).toBe(false);
    });
  });

  describe('once the agents are loaded', () => {
    it('names the agent and switches to another one', async () => {
      serveAgents();
      const navigate = vi.fn<(path: string) => void>();
      renderCrumbs(AGENT_ID, navigate);

      await waitFor(() => expect(screen.getByTestId('crumb').textContent).toBe('Support Bot'));

      fireEvent.click(switcher());
      fireEvent.click(await screen.findByRole('option', { name: 'Echo Bot' }));

      expect(navigate).toHaveBeenCalledWith(`/agents/${OTHER_AGENT_ID}`);
    });

    it('names an agent the list does not know by its id', async () => {
      serveAgents();
      renderCrumbs('unlisted-agent');

      await waitFor(() => expect(switcher().hasAttribute('disabled')).toBe(false));
      expect(screen.getByTestId('crumb').textContent).toBe('unlisted-agent');
    });
  });

  describe('when reloading the agents fails', () => {
    it('keeps switching between the agents it already has', async () => {
      let requests = 0;
      server.use(
        http.get(`${TEST_BASE_URL}/api/agents`, () => {
          requests += 1;
          return requests === 1
            ? HttpResponse.json(twoAgents)
            : HttpResponse.json({ error: 'Reload failed' }, { status: 400 });
        }),
      );
      const navigate = vi.fn<(path: string) => void>();
      const { queryClient } = renderCrumbs(AGENT_ID, navigate);
      await waitFor(() => expect(switcher().hasAttribute('disabled')).toBe(false));

      // Coming back to the tab reloads the agents.
      fireEvent(window, new Event('visibilitychange'));
      await waitFor(() =>
        expect(
          queryClient.getQueryCache().findAll({ predicate: query => query.state.status === 'error' }),
        ).toHaveLength(1),
      );

      expect(screen.getByTestId('crumb').textContent).toBe('Support Bot');
      fireEvent.click(switcher());
      fireEvent.click(await screen.findByRole('option', { name: 'Echo Bot' }));
      expect(navigate).toHaveBeenCalledWith(`/agents/${OTHER_AGENT_ID}`);
    });
  });

  describe('when the agents fail to load', () => {
    it('names the agent by its id, keeps the switcher closed and says why', async () => {
      failAgents();
      renderCrumbs();

      expect(await screen.findByText(/^Error loading agents: /)).not.toBeNull();
      expect(screen.getByTestId('crumb').textContent).toBe(AGENT_ID);
      expect(switcher().hasAttribute('disabled')).toBe(true);
    });
  });
});
