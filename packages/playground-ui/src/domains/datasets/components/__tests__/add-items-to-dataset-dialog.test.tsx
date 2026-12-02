// @vitest-environment jsdom
import type { AddDatasetItemParams } from '@mastra/client-js';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AddItemsToDatasetDialog, AddItemsToDatasetDialogSkeleton } from '../add-items-to-dataset-dialog';
import { buildDataset } from './fixtures/datasets';
import { datasetItem } from '@/domains/datasets/components/items/__tests__/fixtures/dataset-items';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders } from '@/test/render';

vi.mock('@/utils/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const pick = async (name: string) => {
  fireEvent.click(screen.getByRole('combobox'));
  const option = within(await screen.findByRole('listbox')).getByRole('option', { name });
  await act(async () => {
    fireEvent.pointerDown(option, { pointerType: 'mouse' });
    fireEvent.click(option, { detail: 1 });
  });
};

describe('AddItemsToDatasetDialog', () => {
  describe('when the checked items are copied to another dataset', () => {
    it('adds each of them to it through the host, without a request of its own', async () => {
      const requests = recordRequests();
      const onAddItem = vi.fn<(params: AddDatasetItemParams) => Promise<unknown>>(async () => ({}));
      const onSuccess = vi.fn<(datasetId: string) => void>();
      renderWithProviders(
        <AddItemsToDatasetDialog
          open
          onOpenChange={vi.fn()}
          items={[datasetItem('item-a', { q: 'a' })]}
          datasets={[buildDataset({ id: 'ds-target', name: 'Target' })]}
          onAddItem={onAddItem}
          onSuccess={onSuccess}
        />,
      );

      await pick('Target');
      fireEvent.click(screen.getByRole('button', { name: 'Add items' }));

      await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('ds-target'));
      expect(onAddItem).toHaveBeenCalledWith(expect.objectContaining({ datasetId: 'ds-target', input: { q: 'a' } }));
      expect(requests).toEqual([]);
    });
  });

  describe('when the host is still loading the datasets', () => {
    it('shows the dialog with a disabled picker', () => {
      renderWithProviders(<AddItemsToDatasetDialogSkeleton open onOpenChange={vi.fn()} />);

      expect(screen.getByText('Loading datasets...')).toBeTruthy();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Add items' }).disabled).toBe(true);
    });
  });
});
