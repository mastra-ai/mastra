// @vitest-environment jsdom
import type { AddDatasetItemParams, MastraClient } from '@mastra/client-js';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DuplicateDatasetDialog } from '../duplicate-dataset-dialog';
import type { DuplicateDatasetDialogProps } from '../duplicate-dataset-dialog';
import { buildDatasetItem } from './fixtures/datasets';
import { renderWithProviders } from '@/test/render';

vi.mock('@/utils/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

type ItemsPage = Awaited<ReturnType<MastraClient['listDatasetItems']>>;

const page = (ids: string[], total: number): ItemsPage => ({
  items: ids.map(id => ({ ...buildDatasetItem({ id, input: { q: id } }), toolMocks: undefined })),
  pagination: { total, page: 0, perPage: 100, hasMore: false },
});

describe('DuplicateDatasetDialog', () => {
  describe('when the source dataset is duplicated', () => {
    it('creates the copy and adds every item of the source to it', async () => {
      const onListItems = vi.fn<DuplicateDatasetDialogProps['onListItems']>(async () => page(['a', 'b'], 2));
      const onCreateDataset = vi.fn<DuplicateDatasetDialogProps['onCreateDataset']>(async () => ({ id: 'copy' }));
      const onAddItem = vi.fn<(params: AddDatasetItemParams) => Promise<unknown>>(async () => ({}));
      const onSuccess = vi.fn<(datasetId: string) => void>();
      renderWithProviders(
        <DuplicateDatasetDialog
          open
          onOpenChange={vi.fn()}
          source={{ name: 'Refunds', description: 'Refund questions' }}
          onListItems={onListItems}
          onCreateDataset={onCreateDataset}
          onAddItem={onAddItem}
          onSuccess={onSuccess}
        />,
      );

      expect(screen.getByLabelText<HTMLInputElement>(/^Name/).value).toBe('Refunds (Copy)');
      fireEvent.click(screen.getByRole('button', { name: 'Duplicate dataset' }));

      await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('copy'));
      expect(onCreateDataset).toHaveBeenCalledWith({ name: 'Refunds (Copy)', description: 'Refund questions' });
      expect(onAddItem.mock.calls.map(([params]) => params.input)).toEqual([{ q: 'a' }, { q: 'b' }]);
      expect(onAddItem.mock.calls.every(([params]) => params.datasetId === 'copy')).toBe(true);
    });
  });
});
