// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DeleteDatasetDialog } from '../delete-dataset-dialog';
import { renderWithProviders } from '@/test/render';
import { toast } from '@/utils/toast';

vi.mock('@/utils/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const renderDialog = (onDelete: () => Promise<void>) => {
  const onOpenChange = vi.fn<(open: boolean) => void>();
  const onSuccess = vi.fn();
  renderWithProviders(
    <DeleteDatasetDialog
      open
      onOpenChange={onOpenChange}
      datasetName="Refunds"
      onDelete={onDelete}
      onSuccess={onSuccess}
    />,
  );
  return { onOpenChange, onSuccess };
};

describe('DeleteDatasetDialog', () => {
  describe('when the host deletes the dataset', () => {
    it('closes and reports the success', async () => {
      const { onOpenChange, onSuccess } = renderDialog(async () => {});

      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

      await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(toast.success).toHaveBeenCalledWith('Dataset deleted successfully');
    });
  });

  describe('when the deletion fails', () => {
    it('stays open and says why', async () => {
      const { onOpenChange, onSuccess } = renderDialog(() => Promise.reject(new Error('In use')));

      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to delete dataset: In use'));
      expect(onSuccess).not.toHaveBeenCalled();
      expect(onOpenChange).not.toHaveBeenCalledWith(false);
    });
  });
});
