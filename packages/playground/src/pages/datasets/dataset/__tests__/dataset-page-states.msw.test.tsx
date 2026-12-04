import type { DatasetItem, MastraClient } from '@mastra/client-js';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { Route, Routes, useLocation } from 'react-router';
import { beforeEach, describe, expect, it } from 'vitest';

import { DatasetPage } from '../index';
import { buildListDatasetsResponse } from '@/domains/datasets/components/__tests__/fixtures/datasets';
import {
  DATASET_ID,
  dataset,
  items,
} from '@/domains/datasets/components/dataset-detail/__tests__/fixtures/dataset-items';
import {
  noAgents,
  noScorers,
  noWorkflows,
} from '@/domains/experiments/components/__tests__/fixtures/target-registries';
import { useMockIntersectionObserver } from '@/test/intersection-observer';
import { TestLinkProvider } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

let itemsRequests: URL[] = [];

const itemsPage = (datasetItems: DatasetItem[]): Awaited<ReturnType<MastraClient['listDatasetItems']>> => ({
  items: datasetItems,
  pagination: { total: datasetItems.length, page: 0, perPage: 10, hasMore: false },
});

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

const renderPage = (search = '') =>
  renderWithProviders(
    <TestLinkProvider>
      <LocationProbe />
      <Routes>
        <Route path="/datasets/:datasetId" element={<DatasetPage />} />
      </Routes>
    </TestLinkProvider>,
    { router: { initialEntries: [`/datasets/${DATASET_ID}${search}`] } },
  );

beforeEach(() => {
  itemsRequests = [];
  server.use(
    http.get(`${TEST_BASE_URL}/api/datasets`, () => HttpResponse.json(buildListDatasetsResponse([dataset]))),
    http.get(`${TEST_BASE_URL}/api/datasets/${DATASET_ID}`, () => HttpResponse.json(dataset)),
    http.get(`${TEST_BASE_URL}/api/datasets/${DATASET_ID}/items`, ({ request }) => {
      itemsRequests.push(new URL(request.url));
      return HttpResponse.json(itemsPage(items));
    }),
    http.get(`${TEST_BASE_URL}/api/datasets/${DATASET_ID}/versions`, () =>
      HttpResponse.json({ versions: [], pagination: { total: 0, page: 0, perPage: 10, hasMore: false } }),
    ),
    http.get(`${TEST_BASE_URL}/api/agents`, () => HttpResponse.json(noAgents)),
    http.get(`${TEST_BASE_URL}/api/workflows`, () => HttpResponse.json(noWorkflows)),
    http.get(`${TEST_BASE_URL}/api/scores/scorers`, () => HttpResponse.json(noScorers)),
  );
});

/** The requests of the sortable list: the page also lists the items unsorted for the item panel. */
const sortedRequests = () => itemsRequests.filter(url => url.searchParams.has('orderBy[field]'));

describe('Dataset page', () => {
  describe('when the dataset is still loading', () => {
    it('shows the items skeleton in the page frame', async () => {
      let release = () => {};
      const held = new Promise<void>(resolve => {
        release = resolve;
      });
      server.use(
        http.get(`${TEST_BASE_URL}/api/datasets/${DATASET_ID}`, async () => {
          await held;
          return HttpResponse.json(dataset);
        }),
      );
      try {
        renderPage();

        expect(await screen.findByRole('status', { name: 'Loading items' })).toBeTruthy();
        expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toBeTruthy();
      } finally {
        release();
      }
    });
  });

  describe('when the dataset does not exist', () => {
    it('says so with a way back to the datasets', async () => {
      server.use(
        http.get(`${TEST_BASE_URL}/api/datasets/${DATASET_ID}`, () =>
          HttpResponse.json({ error: 'Not found' }, { status: 404 }),
        ),
      );

      renderPage();

      expect(await screen.findByText('Dataset not found')).toBeTruthy();
      expect(screen.getByRole('link', { name: /Back to datasets/ }).getAttribute('href')).toBe('/datasets');
    });
  });

  describe('when items are sorted from the Created column', () => {
    it('does not ask the server for a sort by default', async () => {
      renderPage();

      await screen.findByRole('button', { name: 'Created, not sorted, sort ascending' });

      expect(sortedRequests()).toEqual([]);
    });

    it('asks the server for oldest-first and writes it to the URL', async () => {
      renderPage();

      fireEvent.click(await screen.findByRole('button', { name: 'Created, not sorted, sort ascending' }));

      await waitFor(() => expect(sortedRequests().at(-1)?.searchParams.get('orderBy[field]')).toBe('createdAt'));
      expect(sortedRequests().at(-1)?.searchParams.get('orderBy[direction]')).toBe('ASC');
      expect(screen.getByTestId('location').textContent).toBe(`/datasets/${DATASET_ID}?sort=createdAt&dir=asc`);
    });

    it('restores the sort from the URL', async () => {
      renderPage('?sort=createdAt&dir=desc');

      expect(await screen.findByRole('button', { name: 'Created, sorted descending, sort ascending' })).toBeTruthy();
      // The header shows the sort from the first frame (the page skeleton); the request follows once the dataset loads.
      await waitFor(() => expect(sortedRequests()[0]?.searchParams.get('orderBy[direction]')).toBe('DESC'));
    });
  });

  describe('when the first page of items loads and the next one fails', () => {
    const { intersect } = useMockIntersectionObserver();
    const [firstItem, ...laterItems] = items;
    // A total beyond the first page, so the list asks for a second one once its end scrolls into view.
    const firstPage = {
      ...itemsPage(firstItem ? [firstItem] : []),
      pagination: { total: 40, page: 0, perPage: 10, hasMore: true },
    };
    let secondPageFails = true;

    beforeEach(() => {
      secondPageFails = true;
      server.use(
        http.get(`${TEST_BASE_URL}/api/datasets/${DATASET_ID}/items`, ({ request }) => {
          const page = new URL(request.url).searchParams.get('page');
          if (page !== '1') return HttpResponse.json(firstPage);
          if (secondPageFails) return HttpResponse.json({ error: 'Storage offline' }, { status: 500 });
          return HttpResponse.json({
            ...itemsPage(laterItems),
            pagination: { total: 40, page: 1, perPage: 10, hasMore: false },
          });
        }),
      );
    });

    it('keeps the loaded items and the search, and offers to load the page again', async () => {
      renderPage();

      await screen.findByLabelText('Select item item-a');
      act(() => intersect(true));

      const alert = await screen.findByRole('alert');
      expect(within(alert).getByText('Could not load more items.')).toBeTruthy();
      expect(screen.getByLabelText('Select item item-a')).toBeTruthy();
      expect(screen.getByRole('searchbox', { name: 'Search items' })).toBeTruthy();
      expect(screen.queryByText('Failed to load items')).toBeNull();

      secondPageFails = false;
      fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

      expect(await screen.findByLabelText('Select item item-b')).toBeTruthy();
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });
});
