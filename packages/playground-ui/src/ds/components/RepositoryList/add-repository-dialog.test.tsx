// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
});
