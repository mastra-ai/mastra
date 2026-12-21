// @vitest-environment jsdom
import type { GetWorkflowResponse } from '@mastra/client-js';
import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes, useParams } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import EditDatasetPage from '../index';
import { buildListDatasetsResponse } from '@/domains/datasets/components/__tests__/fixtures/datasets';
import { noScorers } from '@/domains/experiments/components/__tests__/fixtures/target-registries';
import { server } from '@/test/msw-server';

const BASE_URL = 'http://localhost:4111';

const emptyWorkflows: Record<string, GetWorkflowResponse> = {};

const baseDataset = {
  id: 'ds-1',
  name: 'My DS',
  description: 'Old description',
  version: 1,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

function DatasetProbe() {
  const { datasetId } = useParams();
  return <div data-testid="dataset-probe">{datasetId}</div>;
}

const renderPage = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/datasets/ds-1/edit']}>
          <Routes>
            <Route path="/datasets/:datasetId/edit" element={<EditDatasetPage />} />
            <Route path="/datasets/:datasetId" element={<DatasetProbe />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </MastraReactProvider>,
  );
};

beforeEach(() => {
  server.use(
    http.get(`${BASE_URL}/api/workflows`, () => HttpResponse.json(emptyWorkflows)),
    http.get(`${BASE_URL}/api/datasets/ds-1`, () => HttpResponse.json(baseDataset)),
    // The tag and scorer pickers load these. Left unhandled, each request fails and the client
    // retries it with backoff past the end of the test, after jsdom is gone.
    http.get(`${BASE_URL}/api/datasets`, () => HttpResponse.json(buildListDatasetsResponse([]))),
    http.get(`${BASE_URL}/api/scores/scorers`, () => HttpResponse.json(noScorers)),
  );
});

afterEach(() => cleanup());

describe('EditDatasetPage', () => {
  it('pre-fills the form with the loaded dataset', async () => {
    renderPage();

    const nameInput = await screen.findByLabelText<HTMLInputElement>(/^Name/);
    expect(nameInput.value).toBe('My DS');
    expect(screen.getByLabelText<HTMLInputElement>('Description').value).toBe('Old description');
  });

  it('saves changes via PATCH and navigates back to the dataset page', async () => {
    let body: Record<string, unknown> | undefined;
    server.use(
      http.patch(`${BASE_URL}/api/datasets/ds-1`, async ({ request }) => {
        body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ ...baseDataset, name: 'Renamed DS' });
      }),
    );

    renderPage();

    const nameInput = await screen.findByLabelText(/^Name/);
    fireEvent.change(nameInput, { target: { value: 'Renamed DS' } });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));

    await waitFor(() => expect(body?.name).toBe('Renamed DS'));
    expect((await screen.findByTestId('dataset-probe')).textContent).toBe('ds-1');
  });

  it('navigates back to the dataset page on Cancel', async () => {
    renderPage();

    await screen.findByLabelText(/^Name/);
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));

    expect((await screen.findByTestId('dataset-probe')).textContent).toBe('ds-1');
  });

  it('shows a validation message when existing items fail the new schema', async () => {
    server.use(
      http.patch(`${BASE_URL}/api/datasets/ds-1`, () =>
        HttpResponse.json(
          { message: 'Validation failed', cause: { failingItems: [{ id: 'item-1' }, { id: 'item-2' }] } },
          { status: 400 },
        ),
      ),
    );

    renderPage();

    await screen.findByLabelText(/^Name/);
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));

    expect(await screen.findByText(/2 existing item\(s\) fail validation/i)).toBeDefined();
    // Stays on the edit page so the user can fix the schema
    expect(screen.queryByTestId('dataset-probe')).toBeNull();
  });
});

describe('EditDatasetPage, when a field cannot load its options', () => {
  describe('when the scorers fail to load', () => {
    it('says so in the default scorers field and loads them again from "Try again"', async () => {
      let fail = true;
      server.use(
        http.get(`${BASE_URL}/api/scores/scorers`, () =>
          fail ? HttpResponse.json({ error: 'Registry offline' }, { status: 500 }) : HttpResponse.json(noScorers),
        ),
      );
      renderPage();

      const alert = await screen.findByRole('alert');
      expect(within(alert).getByText('Could not load the scorers.')).toBeTruthy();
      expect(screen.getByText('Default scorers')).toBeTruthy();

      fail = false;
      fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

      await waitFor(() => expect(screen.queryByText('Could not load the scorers.')).toBeNull());
      expect(screen.getByRole('combobox', { name: /Default scorers/ }).hasAttribute('disabled')).toBe(false);
    });
  });

  describe('when the workflows to import schemas from fail to load', () => {
    it('says so in the schema section and loads them again from "Try again"', async () => {
      let fail = true;
      server.use(
        http.get(`${BASE_URL}/api/workflows`, () =>
          fail ? HttpResponse.json({ error: 'Registry offline' }, { status: 500 }) : HttpResponse.json(emptyWorkflows),
        ),
      );
      renderPage();

      const alert = await screen.findByRole('alert');
      expect(within(alert).getByText('Could not load the workflows to import schemas from.')).toBeTruthy();

      fail = false;
      fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

      await waitFor(() =>
        expect(screen.queryByText('Could not load the workflows to import schemas from.')).toBeNull(),
      );
      expect(screen.getByRole('button', { name: 'Schema Configuration (Optional)' }).hasAttribute('disabled')).toBe(
        false,
      );
    });
  });
});
