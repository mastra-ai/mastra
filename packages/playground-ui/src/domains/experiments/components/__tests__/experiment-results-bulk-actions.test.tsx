// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExperimentResultsBulkActions } from '../experiment-results-bulk-actions';
import { toast } from '@/utils/toast';

vi.mock('@/utils/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ExperimentResultsBulkActions', () => {
  describe('when requesting a review of the selection is rejected', () => {
    it('says so and lets the user try again', async () => {
      const onRequestReview = vi.fn(() => Promise.reject(new Error('Storage offline')));
      render(
        <ExperimentResultsBulkActions
          selectedResults={[{ tags: null }]}
          onClearSelection={vi.fn()}
          onRequestReview={onRequestReview}
        />,
      );

      const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Request review' });
      fireEvent.click(button);

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to request review: Storage offline'));
      expect(button.disabled).toBe(false);
    });
  });
});
