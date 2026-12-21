import { fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { Route, Routes } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import WorkflowsPage from '../index';
import { listedWorkflows, noWorkflows, runCounts } from './fixtures/workflows';
import { TestLinkProvider } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

/** Answers `GET /api/workflows/run-counts` and records every request. */
const serveRunCounts = (response = HttpResponse.json(runCounts)) => {
  const onRunCountsRequest = vi.fn<() => void>();
  server.use(
    http.get(`${TEST_BASE_URL}/api/workflows/run-counts`, () => {
      onRunCountsRequest();
      return response.clone();
    }),
  );
  return onRunCountsRequest;
};

const serveWorkflows = (workflows = listedWorkflows) =>
  server.use(http.get(`${TEST_BASE_URL}/api/workflows`, () => HttpResponse.json(workflows)));

const failWorkflows = (status: number) =>
  server.use(
    http.get(`${TEST_BASE_URL}/api/workflows`, () =>
      // A 4xx surfaces at once: the client only retries server errors.
      HttpResponse.json({ error: 'Workflows are unavailable' }, { status }),
    ),
  );

const renderPage = () =>
  renderWithProviders(
    <TestLinkProvider>
      <Routes>
        <Route path="/workflows" element={<WorkflowsPage />} />
      </Routes>
    </TestLinkProvider>,
    { router: { initialEntries: ['/workflows'] } },
  );

/** The names of the listed workflows, top to bottom. */
const rowNames = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[data-row-index]')).map(
    row => row.querySelector('a')?.getAttribute('href')?.replace('/workflows/', '') ?? '',
  );

const search = (text: string) =>
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search workflows' }), {
    target: { value: text },
  });

describe('Workflows page', () => {
  describe('while the workflows load', () => {
    it('shows the list loading under the search, and asks for the run counts at the same time', async () => {
      let release: () => void = () => {};
      const held = new Promise<void>(resolve => {
        release = resolve;
      });
      server.use(
        http.get(`${TEST_BASE_URL}/api/workflows`, async () => {
          await held;
          return HttpResponse.json(listedWorkflows);
        }),
      );
      const onRunCountsRequest = serveRunCounts();
      renderPage();

      expect(await screen.findByRole('status', { name: 'Loading workflows' })).not.toBeNull();
      expect(screen.getByRole('searchbox', { name: 'Search workflows' })).not.toBeNull();
      // Not after the workflows: both requests are on their way together.
      await waitFor(() => expect(onRunCountsRequest).toHaveBeenCalledTimes(1));

      release();

      expect(await screen.findByText('eng-runner')).not.toBeNull();
      expect(screen.queryByRole('status', { name: 'Loading workflows' })).toBeNull();
    });
  });

  describe('once the workflows are loaded', () => {
    it('lists them with their running and pending-input counts, from one request', async () => {
      serveWorkflows();
      const onRunCountsRequest = serveRunCounts();
      renderPage();

      expect(await screen.findByLabelText('3 runs in progress')).not.toBeNull();
      expect(screen.getByLabelText('2 runs awaiting input')).not.toBeNull();
      expect(screen.getByText('prd-fix-product')).not.toBeNull();
      expect(onRunCountsRequest).toHaveBeenCalledTimes(1);
    });

    it('links to the schedules', async () => {
      serveWorkflows();
      serveRunCounts();
      renderPage();

      await screen.findByText('eng-runner');

      expect(screen.getByRole('link', { name: 'Schedules' }).getAttribute('href')).toBe('/workflows/schedules');
    });
  });

  describe('when searching', () => {
    it('narrows the list to the workflows that match', async () => {
      serveWorkflows();
      serveRunCounts();
      renderPage();
      await screen.findByText('eng-runner');

      search('Bug pipeline');

      await waitFor(() => expect(screen.queryByText('eng-runner')).toBeNull());
      expect(screen.getByText('prd-fix-product')).not.toBeNull();
    });

    it('says when nothing matches', async () => {
      serveWorkflows();
      serveRunCounts();
      renderPage();
      await screen.findByText('eng-runner');

      search('zzz-no-such-workflow');

      expect(await screen.findByText('No Workflows match your search')).not.toBeNull();
    });
  });

  describe('when sorted from the Name column', () => {
    it('orders the workflows A to Z, then Z to A', async () => {
      serveWorkflows();
      serveRunCounts();
      renderPage();
      await screen.findByText('eng-runner');
      expect(rowNames()).toEqual(['prdFixProduct', 'engRunner']);

      fireEvent.click(screen.getByRole('button', { name: 'Name, not sorted, sort ascending' }));
      expect(rowNames()).toEqual(['engRunner', 'prdFixProduct']);

      fireEvent.click(screen.getByRole('button', { name: 'Name, sorted ascending, sort descending' }));
      expect(rowNames()).toEqual(['prdFixProduct', 'engRunner']);
    });
  });

  describe('when the server cannot count runs', () => {
    it('leaves the count columns blank and asks only once', async () => {
      serveWorkflows();
      const onRunCountsRequest = serveRunCounts(new HttpResponse(null, { status: 404 }));
      renderPage();

      await screen.findByText('eng-runner');
      await waitFor(() => expect(onRunCountsRequest).toHaveBeenCalledTimes(1));

      expect(screen.queryByLabelText(/runs? in progress/)).toBeNull();
      expect(screen.queryByLabelText(/awaiting input/)).toBeNull();
    });
  });

  describe('when there are no workflows', () => {
    it('explains where to start', async () => {
      serveWorkflows(noWorkflows);
      serveRunCounts();
      renderPage();

      expect(await screen.findByRole('heading', { name: 'No Workflows yet' })).not.toBeNull();
      expect(screen.queryByRole('searchbox', { name: 'Search workflows' })).toBeNull();
    });
  });

  describe('when the workflows fail to load', () => {
    it('says why', async () => {
      failWorkflows(400);
      serveRunCounts();
      renderPage();

      expect(await screen.findByRole('heading', { name: 'Failed to load workflows' })).not.toBeNull();
      expect(screen.getByText(/Workflows are unavailable/)).not.toBeNull();
      expect(screen.queryByRole('searchbox', { name: 'Search workflows' })).toBeNull();
    });

    it('asks to log in again when the session ended', async () => {
      failWorkflows(401);
      serveRunCounts();
      renderPage();

      expect(await screen.findByRole('heading', { name: 'Session Expired' })).not.toBeNull();
    });

    it('says the workflows are off limits when access is denied', async () => {
      failWorkflows(403);
      serveRunCounts();
      renderPage();

      expect(await screen.findByRole('heading', { name: 'Permission Denied' })).not.toBeNull();
    });
  });

  describe('when reloading the workflows fails', () => {
    /** Loads the workflows, then answers the reload that coming back to the tab starts with `status`. */
    const reloadFailingWith = async (status: number) => {
      let requests = 0;
      server.use(
        http.get(`${TEST_BASE_URL}/api/workflows`, () => {
          requests += 1;
          return requests === 1
            ? HttpResponse.json(listedWorkflows)
            : HttpResponse.json({ error: 'Reload failed' }, { status });
        }),
      );
      serveRunCounts();
      const { queryClient } = renderPage();
      expect(await screen.findByText('eng-runner')).not.toBeNull();

      fireEvent(window, new Event('visibilitychange'));

      // The reload has failed once the list's query holds the error; nothing else on the page fails.
      await waitFor(() =>
        expect(
          queryClient.getQueryCache().findAll({ predicate: query => query.state.status === 'error' }),
        ).toHaveLength(1),
      );
    };

    it('keeps showing the workflows it has', async () => {
      await reloadFailingWith(400);

      expect(screen.queryByRole('heading', { name: 'Failed to load workflows' })).toBeNull();
      expect(screen.getByText('eng-runner')).not.toBeNull();
    });

    it('asks to log in again when the session ended', async () => {
      await reloadFailingWith(401);

      expect(await screen.findByRole('heading', { name: 'Session Expired' })).not.toBeNull();
      expect(screen.queryByText('eng-runner')).toBeNull();
    });

    it('says the workflows are off limits when access was taken away', async () => {
      await reloadFailingWith(403);

      expect(await screen.findByRole('heading', { name: 'Permission Denied' })).not.toBeNull();
      expect(screen.queryByText('eng-runner')).toBeNull();
    });
  });
});
