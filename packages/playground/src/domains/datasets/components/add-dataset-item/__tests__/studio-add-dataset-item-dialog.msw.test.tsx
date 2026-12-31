import { CreateDatasetDialog } from '@mastra/playground-ui/domains/datasets/components/create-dataset-dialog';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { StudioAddDatasetItemDialog } from '../studio-add-dataset-item-dialog';
import {
  buildDataset,
  buildDatasetItem,
  buildListDatasetsResponse,
} from '@/domains/datasets/components/__tests__/fixtures/datasets';
import { TestLinkProvider } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

/** Fails the datasets list until the test flips `fail`. */
function failDatasets() {
  const state = { fail: true };
  server.use(
    http.get(`${TEST_BASE_URL}/api/datasets`, () =>
      state.fail
        ? HttpResponse.json({ error: 'Storage offline' }, { status: 500 })
        : HttpResponse.json(buildListDatasetsResponse([buildDataset({ id: 'dataset-1', name: 'Support QA' })])),
    ),
  );
  return state;
}

/** The dialog as the traces page opens it: no dataset yet, and a way to create one. */
const renderTraceDialog = () =>
  renderWithProviders(
    <TestLinkProvider>
      <StudioAddDatasetItemDialog
        initialInput="What is the weather in Paris?"
        open
        onOpenChange={vi.fn()}
        renderCreateDatasetDialog={props => (
          <CreateDatasetDialog {...props} onCreate={async () => ({ id: 'dataset-new' })} />
        )}
      />
    </TestLinkProvider>,
    { router: true },
  );

describe('Studio add-item dialog', () => {
  describe('when the datasets to pick from fail to load', () => {
    it('says so instead of waiting, and lists them once "Try again" succeeds', async () => {
      const datasets = failDatasets();
      renderTraceDialog();

      const alert = await screen.findByRole('alert');
      expect(within(alert).getByText('Could not load the datasets.')).toBeTruthy();
      expect(screen.queryByText('Loading datasets…')).toBeNull();

      datasets.fail = false;
      fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
      expect(screen.getByRole('combobox', { name: 'Dataset' }).getAttribute('data-disabled')).toBeNull();
    });

    it('still offers to create a dataset', async () => {
      failDatasets();
      renderTraceDialog();

      const alert = await screen.findByRole('alert');
      fireEvent.click(within(alert).getByRole('button', { name: 'Create dataset' }));

      expect(await screen.findByText('Create new dataset')).toBeTruthy();
    });

    it('adds the item to the dataset just created, without the list', async () => {
      failDatasets();
      const addedTo = vi.fn<(datasetId: string) => void>();
      server.use(
        http.get(`${TEST_BASE_URL}/api/datasets/dataset-new`, () =>
          HttpResponse.json(buildDataset({ id: 'dataset-new', name: 'Fresh dataset' })),
        ),
        http.post(`${TEST_BASE_URL}/api/datasets/:datasetId/items`, ({ params }) => {
          addedTo(String(params.datasetId));
          return HttpResponse.json(buildDatasetItem({ datasetId: String(params.datasetId) }));
        }),
      );
      renderTraceDialog();

      fireEvent.click(within(await screen.findByRole('alert')).getByRole('button', { name: 'Create dataset' }));
      fireEvent.change(await screen.findByPlaceholderText('Enter dataset name'), {
        target: { value: 'Fresh dataset' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Create dataset' }));

      // The list is still down, yet the new dataset is picked and the item can be added to it.
      await waitFor(() =>
        expect(screen.getByRole('combobox', { name: 'Dataset' }).textContent).toContain('Fresh dataset'),
      );
      expect(screen.queryByText('Could not load the datasets.')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Add item' }));

      await waitFor(() => expect(addedTo).toHaveBeenCalledWith('dataset-new'));
    });
  });
});
