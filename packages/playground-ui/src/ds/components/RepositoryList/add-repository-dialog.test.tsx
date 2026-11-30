// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AddRepositoryDialog } from './add-repository-dialog';
import type { AddRepositoryDialogProps } from './add-repository-dialog';

afterEach(cleanup);

const REPOSITORIES = [
  { key: '1:10', fullName: 'acme/web', provider: 'github' as const, private: true, defaultBranch: 'main' },
  { key: '1:11', fullName: 'acme/api', provider: 'github' as const, private: false },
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

  it('stays open and disabled while a repository is being added', () => {
    const { onOpenChange } = renderDialog({ addingKey: '1:10' });

    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Add acme/api' })).toHaveProperty('disabled', true);
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('shows the empty message when nothing is left to add', () => {
    renderDialog({ repositories: [] });

    expect(screen.getByText('No more repositories available.')).toBeTruthy();
  });

  it('narrows the list to one account from the search field', async () => {
    const onAccountKeyChange = vi.fn();
    renderDialog({
      accounts: [
        { key: '1', name: 'acme' },
        { key: '2', name: 'acme-labs' },
      ],
      onAccountKeyChange,
    });

    await userEvent.click(screen.getByRole('button', { name: 'Filter by account' }));
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'acme-labs' }));

    expect(onAccountKeyChange).toHaveBeenCalledWith('2');
  });

  it('shows no account filter for a single account', () => {
    renderDialog({ accounts: [{ key: '1', name: 'acme' }], onAccountKeyChange: vi.fn() });

    expect(screen.queryByRole('button', { name: 'Filter by account' })).toBeNull();
  });

  it('connects another account', () => {
    const onConnectAccount = vi.fn();
    renderDialog({ onConnectAccount });

    fireEvent.click(screen.getByRole('button', { name: 'Connect account' }));

    expect(onConnectAccount).toHaveBeenCalled();
  });
});
