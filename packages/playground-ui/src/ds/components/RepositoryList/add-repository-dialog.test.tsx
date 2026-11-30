// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AddRepositoryDialog } from './add-repository-dialog';
import type { AddRepositoryDialogProps, AddRepositoryOption } from './add-repository-dialog';
import { RepositoryAccountMenu } from './repository-account-menu';
import { Button } from '@/ds/components/Button';

afterEach(cleanup);

const REPOSITORIES: AddRepositoryOption[] = [
  { key: '1:10', fullName: 'acme/web', provider: 'github', private: true, defaultBranch: 'main' },
  { key: '1:11', fullName: 'acme/api', provider: 'github', private: false },
];

const ACCOUNTS = [
  { key: '1', name: 'acme' },
  { key: '2', name: 'acme-labs' },
];

function renderDialog(props: Partial<AddRepositoryDialogProps> = {}) {
  const handlers = { onOpenChange: vi.fn(), onAdd: vi.fn(), onQueryChange: vi.fn() };
  render(
    <AddRepositoryDialog
      open
      repositories={REPOSITORIES}
      query=""
      emptyMessage="No more repositories available."
      {...handlers}
      {...props}
    />,
  );
  return handlers;
}

describe('AddRepositoryDialog', () => {
  it('adds the repository you pick', () => {
    const { onAdd } = renderDialog();

    expect(screen.getByRole('dialog', { name: 'Add repository' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add acme/api' }));

    expect(onAdd).toHaveBeenCalledWith(REPOSITORIES[1]);
  });

  it('closes on Cancel', () => {
    const { onOpenChange } = renderDialog();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(onOpenChange).toHaveBeenCalledWith(false, expect.anything());
  });

  it('shows the empty message when nothing is left to add', () => {
    renderDialog({ repositories: [] });

    expect(screen.getByText('No more repositories available.')).toBeTruthy();
  });

  it('shows the error instead of the empty message when loading failed', () => {
    renderDialog({ repositories: [], error: "Couldn't load repositories from GitHub." });

    expect(screen.getByText("Couldn't load repositories from GitHub.")).toBeTruthy();
    expect(screen.queryByText('No more repositories available.')).toBeNull();
  });

  it('connects another account from the footer action', () => {
    const onConnectAccount = vi.fn();
    renderDialog({ footerAction: <Button onClick={onConnectAccount}>Connect account</Button> });

    fireEvent.click(screen.getByRole('button', { name: 'Connect account' }));

    expect(onConnectAccount).toHaveBeenCalled();
  });

  it('narrows the list to one account from the search action', async () => {
    const onAccountKeyChange = vi.fn();
    renderDialog({
      searchAction: <RepositoryAccountMenu accounts={ACCOUNTS} onAccountKeyChange={onAccountKeyChange} />,
    });

    await userEvent.click(screen.getByRole('button', { name: 'Filter by account' }));
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'acme-labs' }));

    expect(onAccountKeyChange).toHaveBeenCalledWith('2');
  });

  describe('when a repository is being added', () => {
    it('disables Cancel and the other Add buttons', () => {
      renderDialog({ addingKey: '1:10' });

      expect(screen.getByRole('button', { name: 'Cancel' })).toHaveProperty('disabled', true);
      expect(screen.getByRole('button', { name: 'Add acme/api' })).toHaveProperty('disabled', true);
    });

    it('disables Refresh', () => {
      const onRefresh = vi.fn();
      renderDialog({ addingKey: '1:10', onRefresh });

      fireEvent.click(screen.getByRole('button', { name: 'Refresh repositories' }));

      expect(onRefresh).not.toHaveBeenCalled();
    });

    it('hides the close button', () => {
      renderDialog({ addingKey: '1:10' });

      expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    });

    it('stays open on Escape', () => {
      const { onOpenChange } = renderDialog({ addingKey: '1:10' });

      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });

      expect(onOpenChange).not.toHaveBeenCalled();
    });
  });
});
