import type { ListWorkflowRunsResponse } from '@mastra/client-js';
import { Toaster } from '@mastra/playground-ui/components/Toaster';
import { TooltipProvider } from '@mastra/playground-ui/components/Tooltip';
import { toast } from '@mastra/playground-ui/utils/toast';
import type { AuthCapabilities } from '@mastra/react/hooks/auth';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { Outlet, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkflowLayout } from '../workflow-layout';
import { WORKFLOW_ID, noSchedules, packagesWithoutObservability, weatherWorkflow } from './fixtures/workflow';
import {
  authDisabledCapabilities,
  OPEN_RUN_ID,
  OTHER_RUN_ID,
  noRuns,
  openRun,
  runsAfterDeletingTheOpenRun,
  twoRuns,
  viewerCapabilities,
} from './fixtures/workflow-runs';
import { LIVE_RUN_ID, succeededRunChunks } from './fixtures/workflow-stream';
import { Workflow } from '@/pages/workflows/workflow';
import { stubLinkPaths, TestLinkProvider } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const WORKFLOW_URL = `${TEST_BASE_URL}/api/workflows/${WORKFLOW_ID}`;

const serveWorkflowPage = ({
  runs = twoRuns,
  capabilities = authDisabledCapabilities,
}: { runs?: ListWorkflowRunsResponse; capabilities?: AuthCapabilities } = {}) =>
  server.use(
    http.get(`${TEST_BASE_URL}/api/workflows`, () => HttpResponse.json({ [WORKFLOW_ID]: weatherWorkflow })),
    http.get(WORKFLOW_URL, () => HttpResponse.json(weatherWorkflow)),
    http.get(`${WORKFLOW_URL}/runs`, () => HttpResponse.json(runs)),
    http.get(`${WORKFLOW_URL}/runs/:runId`, () => HttpResponse.json(openRun)),
    http.get(`${TEST_BASE_URL}/api/schedules`, () => HttpResponse.json(noSchedules)),
    http.get(`${TEST_BASE_URL}/api/auth/capabilities`, () => HttpResponse.json(capabilities)),
    http.get(`${TEST_BASE_URL}/api/system/packages`, () => HttpResponse.json(packagesWithoutObservability)),
  );

const renderWorkflowPage = (
  path: string,
  {
    navigate = vi.fn<(path: string) => void>(),
    graph = <div data-testid="workflow-graph" />,
  }: { navigate?: (path: string) => void; graph?: ReactNode } = {},
) =>
  renderWithProviders(
    <TestLinkProvider navigate={navigate}>
      <TooltipProvider>
        <Routes>
          <Route
            path="/workflows/:workflowId"
            element={
              <WorkflowLayout>
                <Outlet />
              </WorkflowLayout>
            }
          >
            <Route path="graph" element={graph} />
            <Route path="graph/:runId" element={graph} />
          </Route>
        </Routes>
      </TooltipProvider>
      <Toaster />
    </TestLinkProvider>,
    { router: { initialEntries: [path] } },
  );

const NEW_RUN_PAGE = `/workflows/${WORKFLOW_ID}/graph`;
const OPEN_RUN_PAGE = `/workflows/${WORKFLOW_ID}/graph/${OPEN_RUN_ID}`;

const findRun = (runId: string) => screen.findByRole('link', { name: new RegExp(runId) });
const recentRunsToggle = () => screen.getByRole('button', { name: /Recent runs/ });

beforeEach(() => localStorage.clear());
afterEach(() => toast.dismiss());

describe('Workflow information panel', () => {
  describe('when the workflow has runs', () => {
    it('lists each run with its status, date and resource, and counts them', async () => {
      serveWorkflowPage();
      renderWorkflowPage(NEW_RUN_PAGE);

      const attributed = await findRun(OTHER_RUN_ID);
      const runs = screen.getByRole('navigation', { name: 'Workflow runs' });

      expect(
        within(runs)
          .getAllByRole('link')
          .map(link => link.textContent),
      ).toEqual([expect.stringContaining(OPEN_RUN_ID), expect.stringContaining(OTHER_RUN_ID)]);
      expect(within(attributed).getByLabelText('success')).not.toBeNull();
      expect(within(attributed).getByText(/2026/).getAttribute('datetime')).not.toBeNull();
      expect(within(attributed).getByTitle('Resource tenant-42')).not.toBeNull();
      expect(within(recentRunsToggle()).getByText('2')).not.toBeNull();
    });

    it('opens a run from its row', async () => {
      serveWorkflowPage();
      renderWorkflowPage(NEW_RUN_PAGE);

      expect((await findRun(OPEN_RUN_ID)).getAttribute('href')).toBe(
        stubLinkPaths.workflowRunLink(WORKFLOW_ID, OPEN_RUN_ID),
      );
    });

    it('shows the run form, with no new-run shortcut since no run is open', async () => {
      serveWorkflowPage();
      renderWorkflowPage(NEW_RUN_PAGE);

      await findRun(OPEN_RUN_ID);

      expect(screen.getByRole('button', { name: 'Run' })).not.toBeNull();
      expect(screen.queryByRole('link', { name: 'New workflow run' })).toBeNull();
    });
  });

  describe('when a run is open', () => {
    it('previews what the open run was started with, and nothing for the others', async () => {
      serveWorkflowPage();
      renderWorkflowPage(OPEN_RUN_PAGE);

      const open = await findRun(OPEN_RUN_ID);

      expect(await within(open).findByText('{"city":"Paris"}')).not.toBeNull();
      expect(within(await findRun(OTHER_RUN_ID)).queryByText('{"city":"Paris"}')).toBeNull();
    });

    it('offers a new run that goes back to the run form', async () => {
      serveWorkflowPage();
      renderWorkflowPage(OPEN_RUN_PAGE);

      const newRun = await screen.findByRole('link', { name: 'New workflow run' });

      expect(newRun.getAttribute('href')).toBe(`${stubLinkPaths.workflowLink(WORKFLOW_ID)}/graph`);
    });
  });

  describe('when the workflow has never run', () => {
    it('says the history will appear once the workflow runs, and counts none', async () => {
      serveWorkflowPage({ runs: noRuns });
      renderWorkflowPage(NEW_RUN_PAGE);

      expect(await screen.findByText('Your run history will appear here once you run the workflow')).not.toBeNull();
      expect(within(recentRunsToggle()).getByText('0')).not.toBeNull();
    });
  });

  describe('when the run history fails to load', () => {
    it('says so instead of claiming there are no runs, and shows no count', async () => {
      serveWorkflowPage();
      server.use(
        http.get(`${WORKFLOW_URL}/runs`, () =>
          // A 4xx surfaces at once: the client only retries server errors.
          HttpResponse.json({ error: 'Storage unavailable' }, { status: 400 }),
        ),
      );
      renderWorkflowPage(NEW_RUN_PAGE);

      expect(await screen.findByText('Unable to load workflow runs.')).not.toBeNull();
      expect(screen.queryByText('Your run history will appear here once you run the workflow')).toBeNull();
      expect(recentRunsToggle().textContent).toBe('Recent runs');
    });
  });

  describe('when a run is deleted', () => {
    it('asks first, deletes it, confirms, refreshes the list and goes back to the workflow', async () => {
      serveWorkflowPage();
      const deleted = vi.fn<(runId: string) => void>();
      server.use(
        http.delete(`${WORKFLOW_URL}/runs/:runId`, ({ params }) => {
          deleted(String(params.runId));
          server.use(http.get(`${WORKFLOW_URL}/runs`, () => HttpResponse.json(runsAfterDeletingTheOpenRun)));
          return HttpResponse.json({ message: 'Workflow run deleted' });
        }),
      );
      const navigate = vi.fn<(path: string) => void>();
      renderWorkflowPage(OPEN_RUN_PAGE, { navigate });

      const row = (await findRun(OPEN_RUN_ID)).closest('li');
      fireEvent.click(within(row ?? document.body).getByRole('button', { name: 'delete run' }));
      expect(await screen.findByText('Are you absolutely sure?')).not.toBeNull();
      expect(deleted).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

      expect(await screen.findByText('Workflow run deleted successfully')).not.toBeNull();
      expect(deleted).toHaveBeenCalledWith(OPEN_RUN_ID);
      expect(navigate).toHaveBeenCalledWith(stubLinkPaths.workflowLink(WORKFLOW_ID));
      await waitFor(() => expect(screen.queryByRole('link', { name: new RegExp(OPEN_RUN_ID) })).toBeNull());
      expect(screen.queryByText('Are you absolutely sure?')).toBeNull();
    });

    it('keeps the run when the confirmation is cancelled', async () => {
      serveWorkflowPage();
      const requests = recordRequests();
      renderWorkflowPage(NEW_RUN_PAGE);

      const row = (await findRun(OPEN_RUN_ID)).closest('li');
      fireEvent.click(within(row ?? document.body).getByRole('button', { name: 'delete run' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));

      await waitFor(() => expect(screen.queryByText('Are you absolutely sure?')).toBeNull());
      expect(requests.filter(path => path === `/api/workflows/${WORKFLOW_ID}/runs/${OPEN_RUN_ID}`)).toEqual([]);
      expect(screen.getByRole('link', { name: new RegExp(OPEN_RUN_ID) })).not.toBeNull();
    });

    it('says so and stays put when the deletion fails', async () => {
      serveWorkflowPage();
      server.use(
        http.delete(`${WORKFLOW_URL}/runs/:runId`, () =>
          HttpResponse.json({ error: 'Run is locked' }, { status: 400 }),
        ),
      );
      const navigate = vi.fn<(path: string) => void>();
      renderWorkflowPage(NEW_RUN_PAGE, { navigate });

      const row = (await findRun(OPEN_RUN_ID)).closest('li');
      fireEvent.click(within(row ?? document.body).getByRole('button', { name: 'delete run' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));

      expect(await screen.findByText('Failed to delete workflow run')).not.toBeNull();
      expect(navigate).not.toHaveBeenCalled();
      expect(screen.getByRole('link', { name: new RegExp(OPEN_RUN_ID) })).not.toBeNull();
    });

    it('still says a deletion failed when another one was confirmed before it finished', async () => {
      serveWorkflowPage();
      let failFirstDeletion = () => {};
      const firstDeletionFails = new Promise<void>(resolve => {
        failFirstDeletion = resolve;
      });
      server.use(
        http.delete(`${WORKFLOW_URL}/runs/:runId`, async ({ params }) => {
          if (params.runId !== OPEN_RUN_ID) return HttpResponse.json({ message: 'Workflow run deleted' });
          await firstDeletionFails;
          return HttpResponse.json({ error: 'Run is locked' }, { status: 400 });
        }),
      );
      renderWorkflowPage(NEW_RUN_PAGE);

      const deleteRun = async (runId: string) => {
        const row = (await findRun(runId)).closest('li');
        fireEvent.click(within(row ?? document.body).getByRole('button', { name: 'delete run' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
        await waitFor(() => expect(screen.queryByText('Are you absolutely sure?')).toBeNull());
      };
      await deleteRun(OPEN_RUN_ID);
      await deleteRun(OTHER_RUN_ID);
      expect(await screen.findByText('Workflow run deleted successfully')).not.toBeNull();

      failFirstDeletion();

      expect(await screen.findByText('Failed to delete workflow run')).not.toBeNull();
    });
  });

  describe('when the user may only read workflows', () => {
    it('offers neither deleting a run nor running the workflow', async () => {
      serveWorkflowPage({ capabilities: viewerCapabilities });
      renderWorkflowPage(NEW_RUN_PAGE);

      await findRun(OPEN_RUN_ID);

      expect(await screen.findByText("You don't have permission to execute workflows.")).not.toBeNull();
      expect(screen.queryByRole('button', { name: 'delete run' })).toBeNull();
    });
  });

  describe('when a resource ID is saved in the run options', () => {
    it('starts the next run for that resource', async () => {
      serveWorkflowPage();
      const createdFor = vi.fn<(resourceId: unknown) => void>();
      server.use(
        http.post(`${WORKFLOW_URL}/create-run`, async ({ request }) => {
          const body: unknown = await request.json();
          createdFor(body && typeof body === 'object' && 'resourceId' in body ? body.resourceId : undefined);
          return HttpResponse.json({ runId: LIVE_RUN_ID });
        }),
        http.post(
          `${WORKFLOW_URL}/stream`,
          () => new HttpResponse(succeededRunChunks.map(chunk => `${JSON.stringify(chunk)}\x1e`).join('')),
        ),
      );
      renderWorkflowPage(NEW_RUN_PAGE);

      fireEvent.click(await screen.findByRole('button', { name: 'Run options' }));
      fireEvent.change(await screen.findByLabelText('Resource ID'), { target: { value: 'tenant-42' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(screen.queryByLabelText('Resource ID')).toBeNull());
      fireEvent.click(screen.getByRole('button', { name: 'Run' }));

      await waitFor(() => expect(createdFor).toHaveBeenCalled());
      expect(createdFor).toHaveBeenCalledWith('tenant-42');
    });
  });

  describe('when the workflow details fail to load', () => {
    it('toasts the failure and shows the graph without the panel', async () => {
      serveWorkflowPage();
      server.use(
        http.get(WORKFLOW_URL, () => HttpResponse.json({ error: 'Workflow is unavailable' }, { status: 400 })),
      );
      renderWorkflowPage(NEW_RUN_PAGE);

      expect(await screen.findByText(/^Error loading workflow: .*Workflow is unavailable/)).not.toBeNull();
      expect(screen.getByTestId('workflow-graph')).not.toBeNull();
      expect(screen.queryByTestId('workflow-information-panel')).toBeNull();
      expect(screen.queryByRole('navigation', { name: 'Workflow runs' })).toBeNull();
    });

    it('asks for the details once instead of retrying each time the page mounts a reader', async () => {
      serveWorkflowPage();
      server.use(
        http.get(WORKFLOW_URL, () => HttpResponse.json({ error: 'Workflow is unavailable' }, { status: 400 })),
      );
      const requests = recordRequests();
      renderWorkflowPage(NEW_RUN_PAGE, { graph: <Workflow /> });

      await screen.findByText(/^Error loading workflow: .*Workflow is unavailable/);
      await new Promise(resolve => setTimeout(resolve, 300));

      expect(requests.filter(path => path === `/api/workflows/${WORKFLOW_ID}`)).toEqual([
        `/api/workflows/${WORKFLOW_ID}`,
      ]);
    });
  });
});
