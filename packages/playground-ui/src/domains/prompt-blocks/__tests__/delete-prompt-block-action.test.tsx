// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeletePromptBlockAction } from '..';
import { LinkComponentProvider } from '@/lib/framework';
import { StubLink, stubLinkPaths } from '@/test/link-provider';
import { renderWithProviders } from '@/test/render';
import { toast } from '@/utils/toast';

vi.mock('@/utils/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const navigate = vi.fn<(path: string) => void>();

const renderAction = (onDelete: () => Promise<void>) =>
  renderWithProviders(
    <LinkComponentProvider Link={StubLink} navigate={navigate} paths={stubLinkPaths}>
      <DeletePromptBlockAction blockName="My Block" onDelete={onDelete} />
    </LinkComponentProvider>,
  );

beforeEach(() => {
  navigate.mockReset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
});

describe('DeletePromptBlockAction', () => {
  it('asks to confirm, naming the block', async () => {
    renderAction(async () => {});

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    expect((await screen.findByRole('alertdialog')).textContent).toContain('My Block');
  });

  describe('when the person cancels', () => {
    it('closes without deleting', async () => {
      const onDelete = vi.fn(async () => {});
      renderAction(onDelete);

      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(onDelete).not.toHaveBeenCalled();
    });
  });

  describe('when the host deletes the block', () => {
    it('says so and goes back to the list', async () => {
      const onDelete = vi.fn(async () => {});
      renderAction(onDelete);

      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Delete prompt block' }));

      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/prompt-blocks'));
      expect(onDelete).toHaveBeenCalledTimes(1);
      expect(toast.success).toHaveBeenCalledWith('Prompt block deleted');
    });
  });

  describe('when the deletion fails', () => {
    it('stays open and says why', async () => {
      renderAction(() => Promise.reject(new Error('In use')));

      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Delete prompt block' }));

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('In use'));
      expect(navigate).not.toHaveBeenCalled();
      expect(screen.getByRole('alertdialog')).not.toBeNull();
    });
  });
});
