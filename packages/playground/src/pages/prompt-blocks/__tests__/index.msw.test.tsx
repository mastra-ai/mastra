import { LinkComponentProvider } from '@mastra/playground-ui/lib/framework';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { Route, Routes, useLocation } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PromptBlocksPage from '../index';
import { fewPromptBlocks, noPromptBlocks, pagedPromptBlocks, systemPackages } from './fixtures/prompt-blocks';
import { Link } from '@/lib/link';
import { stubLinkPaths, TestLinkProvider } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const onListRequest = vi.fn<(page: number, perPage: number) => void>();
let listRequests: URL[] = [];

const usePagedPromptBlocks = () => {
  server.use(
    http.get(`${TEST_BASE_URL}/api/stored/prompt-blocks`, ({ request }) => {
      const url = new URL(request.url);
      listRequests.push(url);
      const page = Number(url.searchParams.get('page') ?? 0);
      const perPage = Number(url.searchParams.get('perPage') ?? 100);
      onListRequest(page, perPage);
      return HttpResponse.json(pagedPromptBlocks(page, perPage));
    }),
    http.get(`${TEST_BASE_URL}/api/system/packages`, () => HttpResponse.json(systemPackages)),
  );
};

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

const renderPage = (initialEntry = '/prompt-blocks') =>
  renderWithProviders(
    <TestLinkProvider>
      <Routes>
        <Route path="/prompt-blocks" element={<PromptBlocksPage />} />
      </Routes>
      <LocationProbe />
    </TestLinkProvider>,
    { router: { initialEntries: [initialEntry] } },
  );

beforeEach(() => {
  onListRequest.mockClear();
  listRequests = [];
});

describe('Prompt Blocks page', () => {
  describe('while the first page loads', () => {
    it('shows the list loading until the blocks arrive', async () => {
      let releaseFirstPage: () => void = () => {};
      const gate = new Promise<void>(resolve => {
        releaseFirstPage = resolve;
      });
      server.use(
        http.get(`${TEST_BASE_URL}/api/stored/prompt-blocks`, async () => {
          await gate;
          return HttpResponse.json(fewPromptBlocks);
        }),
        http.get(`${TEST_BASE_URL}/api/system/packages`, () => HttpResponse.json(systemPackages)),
      );
      renderPage();

      expect(await screen.findByRole('status', { name: 'Loading prompt blocks' })).not.toBeNull();

      releaseFirstPage();

      await waitFor(() => expect(screen.queryByRole('status', { name: 'Loading prompt blocks' })).toBeNull());
      expect(screen.getByText('Prompt Block 1')).not.toBeNull();
    });
  });

  describe('when the blocks fail to load', () => {
    it('says why', async () => {
      server.use(
        http.get(`${TEST_BASE_URL}/api/stored/prompt-blocks`, () =>
          HttpResponse.json({ error: 'boom' }, { status: 500 }),
        ),
        http.get(`${TEST_BASE_URL}/api/system/packages`, () => HttpResponse.json(systemPackages)),
      );
      renderPage();

      // The client retries a failed read with backoff before it surfaces.
      expect(
        await screen.findByRole('heading', { name: 'Failed to load prompt blocks' }, { timeout: 5000 }),
      ).not.toBeNull();
    });
  });

  describe('when reloading the blocks fails', () => {
    /** Loads the blocks, then answers the reload that coming back to the tab starts with `status`. */
    const reloadFailingWith = async (status: number) => {
      let requests = 0;
      server.use(
        http.get(`${TEST_BASE_URL}/api/stored/prompt-blocks`, () => {
          requests += 1;
          // A 4xx surfaces at once: the client only retries server errors.
          return requests === 1
            ? HttpResponse.json(fewPromptBlocks)
            : HttpResponse.json({ error: 'Reload failed' }, { status });
        }),
        http.get(`${TEST_BASE_URL}/api/system/packages`, () => HttpResponse.json(systemPackages)),
      );
      const { queryClient } = renderPage();
      expect(await screen.findByText('Prompt Block 1')).not.toBeNull();

      fireEvent(window, new Event('visibilitychange'));

      // The reload has failed once the list's query holds the error; nothing else on the page fails.
      await waitFor(() =>
        expect(
          queryClient.getQueryCache().findAll({ predicate: query => query.state.status === 'error' }),
        ).toHaveLength(1),
      );
    };

    it('keeps showing the blocks it has', async () => {
      await reloadFailingWith(400);

      expect(screen.queryByRole('heading', { name: 'Failed to load prompt blocks' })).toBeNull();
      expect(screen.getByText('Prompt Block 1')).not.toBeNull();
    });

    it('asks to log in again when the session ended', async () => {
      await reloadFailingWith(401);

      expect(await screen.findByRole('heading', { name: 'Session Expired' })).not.toBeNull();
      expect(screen.queryByText('Prompt Block 1')).toBeNull();
    });

    it('says the blocks are off limits when access was taken away', async () => {
      await reloadFailingWith(403);

      expect(await screen.findByRole('heading', { name: 'Permission Denied' })).not.toBeNull();
      expect(screen.queryByText('Prompt Block 1')).toBeNull();
    });
  });

  describe('when there are more blocks than one page', () => {
    it('requests 50 blocks per page', async () => {
      usePagedPromptBlocks();
      renderPage();

      await screen.findByText('Prompt Block 1');

      expect(onListRequest).toHaveBeenCalledWith(0, 50);
    });

    it('shows only the first page of blocks', async () => {
      usePagedPromptBlocks();
      renderPage();

      expect(await screen.findByText('Prompt Block 1')).not.toBeNull();
      expect(screen.getByText('Prompt Block 50')).not.toBeNull();
      expect(screen.queryByText('Prompt Block 51')).toBeNull();
    });

    it('shows numbered pages with Prev disabled on the first page', async () => {
      usePagedPromptBlocks();
      renderPage();

      expect((await screen.findByRole('button', { name: 'Page 1' })).getAttribute('aria-current')).toBe('page');
      expect(screen.getByRole('button', { name: 'Page 2' })).not.toBeNull();
      expect(screen.getByRole('button', { name: 'Prev' }).getAttribute('aria-disabled')).toBe('true');
    });
  });

  describe('when navigating between pages', () => {
    it('loads the next page', async () => {
      usePagedPromptBlocks();
      renderPage();

      fireEvent.click(await screen.findByRole('button', { name: 'Next' }));

      expect(await screen.findByText('Prompt Block 51')).not.toBeNull();
      expect(screen.queryByText('Prompt Block 1')).toBeNull();
      expect(onListRequest).toHaveBeenCalledWith(1, 50);
    });

    it('returns to the previous page', async () => {
      usePagedPromptBlocks();
      renderPage();

      fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
      await screen.findByText('Prompt Block 51');

      fireEvent.click(screen.getByRole('button', { name: 'Prev' }));

      expect(await screen.findByText('Prompt Block 1')).not.toBeNull();
    });
  });

  describe('when a page request is in flight', () => {
    it('ignores extra Next clicks until the page arrives', async () => {
      let releaseNextPage: () => void = () => {};
      const gate = new Promise<void>(resolve => {
        releaseNextPage = resolve;
      });
      server.use(
        http.get(`${TEST_BASE_URL}/api/stored/prompt-blocks`, async ({ request }) => {
          const url = new URL(request.url);
          const page = Number(url.searchParams.get('page') ?? 0);
          const perPage = Number(url.searchParams.get('perPage') ?? 100);
          onListRequest(page, perPage);
          if (page > 0) await gate;
          return HttpResponse.json(pagedPromptBlocks(page, perPage));
        }),
        http.get(`${TEST_BASE_URL}/api/system/packages`, () => HttpResponse.json(systemPackages)),
      );
      renderPage();

      const nextButton = await screen.findByRole('button', { name: 'Next' });
      fireEvent.click(nextButton);
      fireEvent.click(nextButton);
      fireEvent.click(nextButton);
      releaseNextPage();

      expect(await screen.findByText('Prompt Block 51')).not.toBeNull();
      expect(onListRequest).toHaveBeenCalledWith(1, 50);
      expect(onListRequest).not.toHaveBeenCalledWith(2, 50);
    });
  });

  describe('when searching from a later page', () => {
    it('resets to the first page', async () => {
      usePagedPromptBlocks();
      renderPage();

      fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
      await screen.findByText('Prompt Block 51');

      fireEvent.change(screen.getByPlaceholderText('Search by name or description'), {
        target: { value: 'Prompt Block 2' },
      });

      expect(await screen.findByText('Prompt Block 2')).not.toBeNull();
      expect(screen.queryByText('Prompt Block 51')).toBeNull();
    });
  });

  describe('when the CMS is available', () => {
    const useCmsEnabled = () => {
      server.use(
        http.get(`${TEST_BASE_URL}/api/stored/prompt-blocks`, () => HttpResponse.json(fewPromptBlocks)),
        http.get(`${TEST_BASE_URL}/api/system/packages`, () =>
          HttpResponse.json({ ...systemPackages, cmsEnabled: true }),
        ),
      );
    };

    const renderPageWithRouter = () =>
      renderWithProviders(
        // Real react-router Link so the C shortcut's synthetic click navigates the MemoryRouter.
        <LinkComponentProvider Link={Link} navigate={() => {}} paths={stubLinkPaths}>
          <Routes>
            <Route path="/prompt-blocks" element={<PromptBlocksPage />} />
            <Route path="/cms/prompt-blocks/create" element={<div>Create prompt page</div>} />
          </Routes>
        </LinkComponentProvider>,
        { router: { initialEntries: ['/prompt-blocks'] } },
      );

    it('shows a New prompt link to the create page in the header slot', async () => {
      useCmsEnabled();
      renderPageWithRouter();

      const link = await screen.findByRole('link', { name: 'New prompt' });
      expect(link.getAttribute('href')).toBe('/cms/prompt-blocks/create');
    });

    it('navigates to the create page when pressing C', async () => {
      useCmsEnabled();
      renderPageWithRouter();

      await screen.findByRole('link', { name: 'New prompt' });
      fireEvent.keyDown(window, { key: 'c' });

      expect(await screen.findByText('Create prompt page')).not.toBeNull();
    });
  });

  describe('when blocks are sorted from the Updated column', () => {
    it('does not ask the server for a sort by default', async () => {
      usePagedPromptBlocks();
      renderPage();

      await screen.findByText('Prompt Block 1');

      expect(listRequests[0].searchParams.get('orderBy[field]')).toBeNull();
      expect(screen.getByRole('button', { name: 'Updated, not sorted, sort ascending' })).not.toBeNull();
    });

    it('asks the server for oldest-updated first and writes it to the URL', async () => {
      usePagedPromptBlocks();
      renderPage();

      await screen.findByText('Prompt Block 1');
      fireEvent.click(screen.getByRole('button', { name: 'Updated, not sorted, sort ascending' }));

      await waitFor(() => expect(listRequests.at(-1)?.searchParams.get('orderBy[field]')).toBe('updatedAt'));
      expect(listRequests.at(-1)?.searchParams.get('orderBy[direction]')).toBe('ASC');
      expect(screen.getByTestId('location').textContent).toBe('/prompt-blocks?sort=updatedAt&dir=asc');
    });

    it('goes back to the first page when the sort changes', async () => {
      usePagedPromptBlocks();
      renderPage();

      fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
      await screen.findByText('Prompt Block 51');
      fireEvent.click(screen.getByRole('button', { name: 'Updated, not sorted, sort ascending' }));

      await waitFor(() => expect(listRequests.at(-1)?.searchParams.get('orderBy[direction]')).toBe('ASC'));
      expect(listRequests.at(-1)?.searchParams.get('page')).toBe('0');
    });

    it('restores the sort from the URL', async () => {
      usePagedPromptBlocks();
      renderPage('/prompt-blocks?sort=updatedAt&dir=desc');

      await screen.findByText('Prompt Block 1');

      expect(listRequests[0].searchParams.get('orderBy[field]')).toBe('updatedAt');
      expect(listRequests[0].searchParams.get('orderBy[direction]')).toBe('DESC');
      expect(screen.getByRole('button', { name: 'Updated, sorted descending, sort ascending' })).not.toBeNull();
    });
  });

  describe('when there are no blocks and the CMS is available', () => {
    it('shows the empty state without a New prompt header action', async () => {
      server.use(
        http.get(`${TEST_BASE_URL}/api/stored/prompt-blocks`, () => HttpResponse.json(noPromptBlocks)),
        http.get(`${TEST_BASE_URL}/api/system/packages`, () =>
          HttpResponse.json({ ...systemPackages, cmsEnabled: true }),
        ),
      );
      renderWithProviders(
        <TestLinkProvider>
          <PromptBlocksPage />
        </TestLinkProvider>,
        { router: { initialEntries: ['/prompt-blocks'] } },
      );

      await screen.findByText('No Prompts yet');

      expect(screen.queryByRole('link', { name: 'New prompt' })).toBeNull();
    });
  });

  describe('when all blocks fit on one page', () => {
    it('shows no page navigation', async () => {
      server.use(
        http.get(`${TEST_BASE_URL}/api/stored/prompt-blocks`, () => HttpResponse.json(fewPromptBlocks)),
        http.get(`${TEST_BASE_URL}/api/system/packages`, () => HttpResponse.json(systemPackages)),
      );
      renderPage();

      expect(await screen.findByText('Prompt Block 1')).not.toBeNull();
      expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Prev' })).toBeNull();
    });
  });
});
