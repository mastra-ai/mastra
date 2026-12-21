import { Toaster } from '@mastra/playground-ui/components/Toaster';
import { toast } from '@mastra/playground-ui/utils/toast';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkflowCrumb, WorkflowSwitcher } from '../workflow-crumbs';
import { OTHER_WORKFLOW_ID, WORKFLOW_ID, twoWorkflows } from './fixtures/workflow';
import { TestLinkProvider } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

/** Holds `GET /api/workflows` until the returned `release` is called. */
const holdWorkflows = () => {
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  server.use(
    http.get(`${TEST_BASE_URL}/api/workflows`, async () => {
      await held;
      return HttpResponse.json(twoWorkflows);
    }),
  );
  return release;
};

const serveWorkflows = () =>
  server.use(http.get(`${TEST_BASE_URL}/api/workflows`, () => HttpResponse.json(twoWorkflows)));

const failWorkflows = () =>
  server.use(
    http.get(`${TEST_BASE_URL}/api/workflows`, () =>
      // A 4xx surfaces at once: the client only retries server errors.
      HttpResponse.json({ error: 'Workflows are unavailable' }, { status: 400 }),
    ),
  );

const renderCrumbs = (workflowId = WORKFLOW_ID, navigate = vi.fn<(path: string) => void>()) =>
  renderWithProviders(
    <TestLinkProvider navigate={navigate}>
      <Routes>
        <Route
          path="/workflows/:workflowId/graph"
          element={
            <>
              <span data-testid="crumb">
                <WorkflowCrumb />
              </span>
              <WorkflowSwitcher />
            </>
          }
        />
      </Routes>
      <Toaster />
    </TestLinkProvider>,
    { router: { initialEntries: [`/workflows/${workflowId}/graph`] } },
  );

const switcher = () => screen.getByRole('combobox', { name: 'Switch workflow' });

afterEach(() => {
  toast.dismiss();
});

describe('workflow crumbs', () => {
  describe('while the workflows load', () => {
    it('shows a placeholder crumb and keeps the switcher closed', async () => {
      const release = holdWorkflows();
      renderCrumbs();

      expect(screen.getByTestId('crumb').textContent).toBe('');
      expect(switcher().hasAttribute('disabled')).toBe(true);

      release();

      await waitFor(() => expect(screen.getByTestId('crumb').textContent).toBe('Weather report'));
      expect(switcher().hasAttribute('disabled')).toBe(false);
    });
  });

  describe('once the workflows are loaded', () => {
    it('names the workflow and switches to another one', async () => {
      serveWorkflows();
      const navigate = vi.fn<(path: string) => void>();
      renderCrumbs(WORKFLOW_ID, navigate);

      await waitFor(() => expect(screen.getByTestId('crumb').textContent).toBe('Weather report'));

      fireEvent.click(switcher());
      fireEvent.click(await screen.findByRole('option', { name: 'Traffic report' }));

      expect(navigate).toHaveBeenCalledWith(`/workflows/${OTHER_WORKFLOW_ID}`);
    });

    it('names a workflow the list does not know by its id', async () => {
      serveWorkflows();
      renderCrumbs('unlisted-workflow');

      await waitFor(() => expect(switcher().hasAttribute('disabled')).toBe(false));
      expect(screen.getByTestId('crumb').textContent).toBe('unlisted-workflow');
    });
  });

  describe('when reloading the workflows fails', () => {
    it('keeps switching between the workflows it already has', async () => {
      let requests = 0;
      server.use(
        http.get(`${TEST_BASE_URL}/api/workflows`, () => {
          requests += 1;
          return requests === 1
            ? HttpResponse.json(twoWorkflows)
            : HttpResponse.json({ error: 'Reload failed' }, { status: 400 });
        }),
      );
      const navigate = vi.fn<(path: string) => void>();
      const { queryClient } = renderCrumbs(WORKFLOW_ID, navigate);
      await waitFor(() => expect(switcher().hasAttribute('disabled')).toBe(false));

      // Coming back to the tab reloads the workflows.
      fireEvent(window, new Event('visibilitychange'));
      await waitFor(() =>
        expect(
          queryClient.getQueryCache().findAll({ predicate: query => query.state.status === 'error' }),
        ).toHaveLength(1),
      );

      expect(screen.getByTestId('crumb').textContent).toBe('Weather report');
      fireEvent.click(switcher());
      fireEvent.click(await screen.findByRole('option', { name: 'Traffic report' }));
      expect(navigate).toHaveBeenCalledWith(`/workflows/${OTHER_WORKFLOW_ID}`);
    });
  });

  describe('when the workflows fail to load', () => {
    it('names the workflow by its id, keeps the switcher closed and says why', async () => {
      failWorkflows();
      renderCrumbs();

      expect(await screen.findByText(/^Error loading workflows: /)).not.toBeNull();
      expect(screen.getByTestId('crumb').textContent).toBe(WORKFLOW_ID);
      expect(switcher().hasAttribute('disabled')).toBe(true);
    });
  });
});
