import type { DatasetItem, DatasetRecord, MastraClient } from '@mastra/client-js';
import { formatDate } from '@mastra/playground-ui/utils/date-format';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';

import { DatasetPage } from '../index';
import { buildDataset, buildListDatasetsResponse } from '@/domains/datasets/components/__tests__/fixtures/datasets';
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
import { TestLinkProvider } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const newDataset: DatasetRecord = { ...dataset, version: 0 };

function mockDataset(
  record: DatasetRecord,
  datasetItems: DatasetItem[],
  versions: Awaited<ReturnType<MastraClient['listDatasetVersions']>>['versions'] = [],
) {
  const itemsResponse: Awaited<ReturnType<MastraClient['listDatasetItems']>> = {
    items: datasetItems,
    pagination: { total: datasetItems.length, page: 0, perPage: 10, hasMore: false },
  };
  server.use(
    http.get(`${TEST_BASE_URL}/api/datasets`, () => HttpResponse.json(buildListDatasetsResponse([record]))),
    http.get(`${TEST_BASE_URL}/api/datasets/${DATASET_ID}`, () => HttpResponse.json(record)),
    http.get(`${TEST_BASE_URL}/api/datasets/${DATASET_ID}/items`, () => HttpResponse.json(itemsResponse)),
    http.get(`${TEST_BASE_URL}/api/datasets/${DATASET_ID}/versions`, () =>
      HttpResponse.json({ versions, pagination: { total: versions.length, page: 0, perPage: 10, hasMore: false } }),
    ),
    // The experiment target pickers load these. Left unhandled, each request fails and the client
    // retries it with backoff past the end of the test, after jsdom is gone.
    http.get(`${TEST_BASE_URL}/api/agents`, () => HttpResponse.json(noAgents)),
    http.get(`${TEST_BASE_URL}/api/workflows`, () => HttpResponse.json(noWorkflows)),
    http.get(`${TEST_BASE_URL}/api/scores/scorers`, () => HttpResponse.json(noScorers)),
  );
}

function renderPage(search = '') {
  return renderWithProviders(
    <TestLinkProvider>
      <Routes>
        <Route path="/datasets/:datasetId" element={<DatasetPage />} />
      </Routes>
    </TestLinkProvider>,
    { router: { initialEntries: [`/datasets/${DATASET_ID}${search}`] } },
  );
}

function getPageHeader() {
  return screen.getAllByRole('banner')[0];
}

function getBreadcrumb() {
  return screen.getByRole('navigation', { name: 'Breadcrumb' });
}

function getVersionCrumb(label: string) {
  return within(getBreadcrumb()).getByText(label, { ignore: '.sr-only' });
}

function openVersionSwitcher() {
  fireEvent.click(within(getBreadcrumb()).getByRole('combobox', { name: 'Switch dataset version' }));
}

const V1_CREATED_AT = '2026-10-01T09:00:00.000Z';
const V2_CREATED_AT = '2026-10-10T15:30:00.000Z';
const versionHistory = [
  { id: 'v2', datasetId: DATASET_ID, version: 2, createdAt: V2_CREATED_AT },
  { id: 'v1', datasetId: DATASET_ID, version: 1, createdAt: V1_CREATED_AT },
];

describe('DatasetPage', () => {
  describe('when the datasets to copy the checked items into fail to load', () => {
    it('says so in the copy dialog and loads them again from "Try again"', async () => {
      mockDataset(dataset, items);
      let fail = true;
      server.use(
        http.get(`${TEST_BASE_URL}/api/datasets`, () =>
          fail
            ? HttpResponse.json({ error: 'Storage offline' }, { status: 500 })
            : HttpResponse.json(buildListDatasetsResponse([dataset, buildDataset({ id: 'other', name: 'Other' })])),
        ),
      );
      renderPage();

      fireEvent.click(await screen.findByLabelText('Select item item-a'));
      fireEvent.click(screen.getByRole('button', { name: '1 selected' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy items to dataset' }));

      // The dialog shows its skeleton, then its error part in its place.
      const alert = await screen.findByRole('alert');
      expect(within(alert).getByText('Could not load the datasets.')).toBeTruthy();
      expect(screen.getByRole('dialog', { name: 'Add Items to Dataset' }).contains(alert)).toBe(true);

      fail = false;
      fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
      const copyDialog = screen.getByRole('dialog', { name: 'Add Items to Dataset' });
      expect(within(copyDialog).getByRole('button', { name: 'Add items' })).toBeTruthy();
    });
  });

  describe('when a later page of the datasets to copy the checked items into fails to load', () => {
    it('keeps the loaded datasets pickable and lists the missing one after "Try again"', async () => {
      mockDataset(dataset, items);
      let fail = true;
      server.use(
        http.get(`${TEST_BASE_URL}/api/datasets`, ({ request }) => {
          if (new URL(request.url).searchParams.get('page') === '0') {
            const first = buildListDatasetsResponse([dataset, buildDataset({ id: 'support', name: 'Support' })]);
            return HttpResponse.json({ ...first, pagination: { ...first.pagination, total: 3, hasMore: true } });
          }
          return fail
            ? HttpResponse.json({ error: 'Storage offline' }, { status: 500 })
            : HttpResponse.json(buildListDatasetsResponse([buildDataset({ id: 'billing', name: 'Billing' })]));
        }),
      );
      renderPage();

      fireEvent.click(await screen.findByLabelText('Select item item-a'));
      fireEvent.click(screen.getByRole('button', { name: '1 selected' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy items to dataset' }));

      const copyDialog = await screen.findByRole('dialog', { name: 'Add Items to Dataset' });
      // The client retries a failed read itself before the dialog reports it.
      const notice = await within(copyDialog).findByRole('alert', {}, { timeout: 3000 });
      expect(within(notice).getByText('Some datasets could not be loaded.')).toBeTruthy();

      fireEvent.click(within(copyDialog).getByRole('combobox'));
      const support = within(await screen.findByRole('listbox')).getByRole('option', { name: 'Support' });
      await act(async () => {
        fireEvent.pointerDown(support, { pointerType: 'mouse' });
        fireEvent.click(support, { detail: 1 });
      });
      expect(within(copyDialog).getByRole<HTMLButtonElement>('button', { name: 'Add items' }).disabled).toBe(false);

      fail = false;
      fireEvent.click(within(notice).getByRole('button', { name: 'Try again' }));

      await waitFor(() => expect(within(copyDialog).queryByRole('alert')).toBeNull());
      fireEvent.click(within(copyDialog).getByRole('combobox'));
      expect(within(await screen.findByRole('listbox')).getByRole('option', { name: 'Billing' })).toBeTruthy();
    });
  });

  describe('when the dataset has items', () => {
    it('renders the dataset actions in the page header', async () => {
      mockDataset(dataset, items);
      renderPage();

      const runButton = await screen.findByRole('button', { name: /new experiment/i });
      const header = getPageHeader();
      const link = within(header).getByRole('link', { name: 'Experiments' });

      expect(header.contains(runButton)).toBe(true);
      expect(link.getAttribute('href')).toBe(`/experiments?dataset=${DATASET_ID}`);
      expect(within(header).getByRole('button', { name: 'Dataset actions menu' })).toBeDefined();
    });

    it('shows the dataset name in the breadcrumb as a single switcher, not a link', async () => {
      mockDataset(dataset, items);
      renderPage();
      await screen.findByRole('button', { name: /new experiment/i });

      const breadcrumb = getBreadcrumb();
      expect(within(breadcrumb).getByText(dataset.name, { ignore: '.sr-only' })).toBeDefined();
      expect(within(breadcrumb).queryByText(DATASET_ID, { ignore: '.sr-only' })).toBeNull();
      expect(within(breadcrumb).queryByRole('link', { name: dataset.name })).toBeNull();
      expect(within(breadcrumb).getByRole('combobox', { name: 'Switch dataset' })).toBeDefined();
    });

    it('lands on the latest version, shown in the breadcrumb', async () => {
      mockDataset(dataset, items);
      renderPage();
      await screen.findByRole('button', { name: /new experiment/i });

      expect(getVersionCrumb('Latest (v1)').closest('[aria-current="page"]')).not.toBeNull();
      expect(within(getBreadcrumb()).getByRole('combobox', { name: 'Switch dataset version' })).toBeDefined();
      expect(screen.getAllByRole('combobox', { name: 'Switch dataset version' })).toHaveLength(1);
    });

    it('orders "New experiment" before "Experiments"', async () => {
      mockDataset(dataset, items);
      renderPage();

      const runButton = await screen.findByRole('button', { name: /new experiment/i });
      const link = within(getPageHeader()).getByRole('link', { name: 'Experiments' });

      expect(runButton.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('places the Schema action right after "Experiments"', async () => {
      mockDataset(dataset, items);
      renderPage();
      await screen.findByRole('button', { name: /new experiment/i });

      const header = getPageHeader();
      const link = within(header).getByRole('link', { name: 'Experiments' });
      const schemaButton = within(header).getByRole('button', { name: 'Schema' });
      const menuButton = within(header).getByRole('button', { name: 'Dataset actions menu' });

      expect(link.compareDocumentPosition(schemaButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(schemaButton.compareDocumentPosition(menuButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('opens the dataset schema dialog from the Schema action', async () => {
      mockDataset(dataset, items);
      renderPage();
      await screen.findByRole('button', { name: /new experiment/i });

      fireEvent.click(within(getPageHeader()).getByRole('button', { name: 'Schema' }));

      expect(await screen.findByRole('dialog', { name: 'Dataset schema' })).toBeDefined();
    });

    it('shows the tag editor', async () => {
      mockDataset(dataset, items);
      renderPage();
      await screen.findByRole('button', { name: /new experiment/i });

      expect(screen.getByTestId('dataset-tags-editor')).toBeDefined();
    });
  });

  describe('when the dataset is new and empty', () => {
    it('only keeps the Schema action and the dataset menu in the header', async () => {
      mockDataset(newDataset, []);
      renderPage();
      await screen.findByText('No items yet');

      const header = getPageHeader();
      expect(within(header).getByRole('button', { name: 'Schema' })).toBeDefined();
      expect(within(header).getByRole('button', { name: 'Dataset actions menu' })).toBeDefined();
      expect(screen.queryByRole('button', { name: /new experiment/i })).toBeNull();
      expect(screen.queryByRole('link', { name: 'Experiments' })).toBeNull();
    });

    it('still shows the latest version in the breadcrumb', async () => {
      mockDataset(newDataset, []);
      renderPage();
      await screen.findByText('No items yet');

      expect(getVersionCrumb('Latest (v0)')).toBeDefined();
    });

    it('shows when the dataset was created under its only version', async () => {
      mockDataset(newDataset, []);
      renderPage();
      await screen.findByText('No items yet');

      openVersionSwitcher();

      const option = await screen.findByRole('option', { name: /^Latest \(v0\)/ });
      expect(within(option).getByText(`Created ${formatDate(newDataset.createdAt, 'date-time')}`)).toBeDefined();
    });

    it('hides the tag editor', async () => {
      mockDataset(newDataset, []);
      renderPage();
      await screen.findByText('No items yet');

      expect(screen.queryByTestId('dataset-tags-editor')).toBeNull();
    });
  });

  describe('when the dataset is empty but already tagged', () => {
    it('keeps the tag editor so existing tags stay visible', async () => {
      mockDataset({ ...newDataset, tags: ['prod'] }, []);
      renderPage();
      await screen.findByText('No items yet');

      expect(screen.getByTestId('dataset-tags-editor')).toBeDefined();
    });
  });

  describe('when the dataset is empty but has a version history', () => {
    it('keeps the experiments link, without "New experiment"', async () => {
      mockDataset(dataset, []);
      renderPage();
      await screen.findByText('No items yet');

      const header = getPageHeader();
      expect(within(header).getByRole('link', { name: 'Experiments' })).toBeDefined();
      expect(screen.queryByRole('button', { name: /new experiment/i })).toBeNull();
    });
  });

  describe('when the URL points to an older version', () => {
    it('shows that version in the breadcrumb', async () => {
      mockDataset({ ...dataset, version: 2 }, items);
      renderPage('?version=1');
      await screen.findByRole('button', { name: /new experiment/i });

      expect(getVersionCrumb('v1')).toBeDefined();
    });
  });

  describe('when the version switcher is opened on a dataset with a version history', () => {
    it('shows when each version was created', async () => {
      mockDataset({ ...dataset, version: 2 }, items, versionHistory);
      renderPage();
      await screen.findByRole('button', { name: /new experiment/i });

      openVersionSwitcher();

      const latest = await screen.findByRole('option', { name: /^Latest \(v2\)/ });
      const older = screen.getByRole('option', { name: /^v1/ });
      expect(within(latest).getByText(`Created ${formatDate(V2_CREATED_AT, 'date-time')}`)).toBeDefined();
      expect(within(older).getByText(`Created ${formatDate(V1_CREATED_AT, 'date-time')}`)).toBeDefined();
    });
  });

  describe('when another version is picked from the breadcrumb', () => {
    it('switches the breadcrumb to that version', async () => {
      mockDataset({ ...dataset, version: 2 }, items, versionHistory);
      renderPage();
      await screen.findByRole('button', { name: /new experiment/i });

      openVersionSwitcher();
      fireEvent.click(await screen.findByRole('option', { name: /^v1/ }));

      expect(await within(getBreadcrumb()).findByText('v1', { ignore: '.sr-only' })).toBeDefined();
    });
  });
});
