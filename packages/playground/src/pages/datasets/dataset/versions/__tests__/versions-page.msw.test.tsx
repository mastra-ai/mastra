import type { MastraClient } from '@mastra/client-js';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';

import { DatasetCompareVersionsPage } from '../index';
import { buildListDatasetsResponse } from '@/domains/datasets/components/__tests__/fixtures/datasets';
import {
  DATASET_ID,
  dataset,
  items,
} from '@/domains/datasets/components/dataset-detail/__tests__/fixtures/dataset-items';
import { TestLinkProvider } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const versions: Awaited<ReturnType<MastraClient['listDatasetVersions']>> = {
  versions: [
    { id: 'v2', datasetId: DATASET_ID, version: 2, createdAt: '2026-10-10T15:30:00.000Z' },
    { id: 'v1', datasetId: DATASET_ID, version: 1, createdAt: '2026-10-01T09:00:00.000Z' },
  ],
  pagination: { total: 2, page: 0, perPage: 10, hasMore: false },
};

const itemsResponse: Awaited<ReturnType<MastraClient['listDatasetItems']>> = {
  items,
  pagination: { total: items.length, page: 0, perPage: 10, hasMore: false },
};

function renderPage() {
  return renderWithProviders(
    <TestLinkProvider>
      <Routes>
        <Route path="/datasets/:datasetId/versions" element={<DatasetCompareVersionsPage />} />
      </Routes>
    </TestLinkProvider>,
    { router: { initialEntries: [`/datasets/${DATASET_ID}/versions?ids=2,1`] } },
  );
}

describe('DatasetCompareVersionsPage', () => {
  describe('when the versions fail to load', () => {
    it('says so in place of the version pickers and loads them again from "Try again"', async () => {
      let fail = true;
      server.use(
        http.get(`${TEST_BASE_URL}/api/datasets`, () => HttpResponse.json(buildListDatasetsResponse([dataset]))),
        http.get(`${TEST_BASE_URL}/api/datasets/${DATASET_ID}`, () => HttpResponse.json(dataset)),
        http.get(`${TEST_BASE_URL}/api/datasets/${DATASET_ID}/items`, () => HttpResponse.json(itemsResponse)),
        http.get(`${TEST_BASE_URL}/api/datasets/${DATASET_ID}/versions`, () =>
          fail ? HttpResponse.json({ error: 'Storage offline' }, { status: 500 }) : HttpResponse.json(versions),
        ),
      );
      renderPage();

      const message = await screen.findByText('Could not load the versions.');
      const alert = message.closest('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(screen.queryByRole('combobox', { name: 'Version A' })).toBeNull();

      fail = false;
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

      await waitFor(() => expect(screen.getByRole('combobox', { name: 'Version A' }).textContent).toMatch(/^v2 /));
      expect(screen.queryByText('Could not load the versions.')).toBeNull();
    });
  });
});
