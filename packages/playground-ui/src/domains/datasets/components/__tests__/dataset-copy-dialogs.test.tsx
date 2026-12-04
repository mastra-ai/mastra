// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { OnDatasetCopyProgress } from '../../utils/dataset-item-copy';
import { AddItemsToDatasetDialog, AddItemsToDatasetDialogSkeleton } from '../add-items-to-dataset-dialog';
import { CreateDatasetFromItemsDialog } from '../create-dataset-from-items-dialog';
import { DuplicateDatasetDialog } from '../duplicate-dataset-dialog';
import { buildDataset } from './fixtures/datasets';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders } from '@/test/render';
import { toast } from '@/utils/toast';

vi.mock('@/utils/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

/** A copy the test settles when it wants, after reporting where it stands. */
function heldCopy<Result>(result: Result) {
  let release = () => {};
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  const run = vi.fn(async (...args: unknown[]) => {
    const onProgress = args.at(-1);
    if (typeof onProgress === 'function') {
      const report: OnDatasetCopyProgress = progress => onProgress(progress);
      report({ phase: 'copying', current: 1, total: 2 });
    }
    await held;
    return result;
  });
  return { run, release };
}

describe('DuplicateDatasetDialog', () => {
  describe('when the source dataset is duplicated', () => {
    it('hands the host the copy name, shows its progress, then reports the copy', async () => {
      const requests = recordRequests();
      const copy = heldCopy({ id: 'copy' });
      const onSuccess = vi.fn();
      renderWithProviders(
        <DuplicateDatasetDialog
          open
          onOpenChange={vi.fn()}
          source={{ name: 'Refunds', description: 'Refund questions' }}
          onDuplicate={copy.run}
          onSuccess={onSuccess}
        />,
      );

      expect(screen.getByLabelText<HTMLInputElement>(/^Name/).value).toBe('Refunds (Copy)');
      fireEvent.click(screen.getByRole('button', { name: 'Duplicate dataset' }));

      expect(await screen.findByText('Copying items: 1 / 2')).toBeTruthy();
      copy.release();
      await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('copy'));
      expect(copy.run).toHaveBeenCalledWith(
        { name: 'Refunds (Copy)', description: 'Refund questions' },
        expect.any(Function),
      );
      expect(requests).toEqual([]);
    });
  });

  describe('when the duplication fails', () => {
    it('says why and keeps the dialog open', async () => {
      const onOpenChange = vi.fn();
      renderWithProviders(
        <DuplicateDatasetDialog
          open
          onOpenChange={onOpenChange}
          source={{ name: 'Refunds' }}
          onDuplicate={async () => {
            throw new Error('Storage offline');
          }}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Duplicate dataset' }));

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to duplicate dataset: Storage offline'));
      expect(onOpenChange).not.toHaveBeenCalledWith(false);
    });
  });
});

describe('CreateDatasetFromItemsDialog', () => {
  describe('when a dataset is created from the checked items', () => {
    it('hands the host the new name and reports the new dataset', async () => {
      const copy = heldCopy({ id: 'fresh' });
      const onSuccess = vi.fn();
      renderWithProviders(
        <CreateDatasetFromItemsDialog
          open
          onOpenChange={vi.fn()}
          itemCount={2}
          onCreate={copy.run}
          onSuccess={onSuccess}
        />,
      );

      expect(screen.getByText('2 items will be copied to the new dataset')).toBeTruthy();
      fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Hard cases' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create dataset' }));

      expect(await screen.findByText('Copying items: 1 / 2')).toBeTruthy();
      copy.release();
      await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('fresh'));
      expect(copy.run).toHaveBeenCalledWith({ name: 'Hard cases', description: undefined }, expect.any(Function));
    });
  });
});

describe('AddItemsToDatasetDialog', () => {
  describe('when the checked items are copied to another dataset', () => {
    it('hands the host the picked dataset and names it once done', async () => {
      const copy = heldCopy(undefined);
      const onSuccess = vi.fn();
      renderWithProviders(
        <AddItemsToDatasetDialog
          open
          onOpenChange={vi.fn()}
          itemCount={2}
          datasets={[buildDataset({ id: 'target', name: 'Target' })]}
          onAdd={copy.run}
          onSuccess={onSuccess}
        />,
      );

      fireEvent.click(screen.getByRole('combobox'));
      const option = await screen.findByRole('option', { name: 'Target' });
      fireEvent.pointerDown(option);
      fireEvent.click(option);
      fireEvent.click(screen.getByRole('button', { name: 'Add items' }));

      expect(await screen.findByText('Copying items: 1 / 2')).toBeTruthy();
      copy.release();
      await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('target'));
      expect(copy.run).toHaveBeenCalledWith('target', expect.any(Function));
      expect(toast.success).toHaveBeenCalledWith('Added 2 items to "Target"');
    });
  });

  describe('when the host is still loading the datasets', () => {
    it('shows the dialog with a disabled picker', () => {
      renderWithProviders(<AddItemsToDatasetDialogSkeleton open onOpenChange={vi.fn()} />);

      const picker = screen.getByRole('combobox');
      expect(picker.getAttribute('aria-busy')).toBe('true');
      expect(picker.hasAttribute('disabled') || picker.getAttribute('aria-disabled') === 'true').toBe(true);
    });
  });
});
