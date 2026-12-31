// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeletePromptBlockAction } from '../index';
import { LinkComponentProvider } from '@/lib/framework';
import { Toaster, toast } from '@/lib/toast';
import { StubLink, stubLinkPaths } from '@/test/link-provider';
import { renderWithProviders } from '@/test/render';

const navigate = vi.fn<(path: string) => void>();

const renderAction = (onDelete: () => Promise<void>) =>
  renderWithProviders(
    <LinkComponentProvider Link={StubLink} navigate={navigate} paths={stubLinkPaths}>
      <DeletePromptBlockAction blockName="My Block" onDelete={onDelete} />
      <Toaster />
    </LinkComponentProvider>,
  );

beforeEach(() => {
  navigate.mockReset();
});

afterEach(() => {
  toast.dismiss();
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
      expect(await screen.findByText('Prompt block deleted')).not.toBeNull();
    });
  });

  describe('when the deletion fails', () => {
    it('stays open and says why', async () => {
      renderAction(() => Promise.reject(new Error('In use')));

      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Delete prompt block' }));

      expect(await screen.findByText('In use')).not.toBeNull();
      expect(navigate).not.toHaveBeenCalled();
      expect(screen.getByRole('alertdialog')).not.toBeNull();
    });
  });
});
