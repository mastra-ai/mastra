// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { SidebarNavShowMore } from './sidebar-nav-show-more';
import type { SidebarNavShowMoreProps } from './sidebar-nav-show-more';

afterEach(() => cleanup());

function FoldedList({ foldedCount, variant }: Pick<SidebarNavShowMoreProps, 'foldedCount' | 'variant'>) {
  const [expanded, setExpanded] = useState(false);
  return (
    <SidebarNavShowMore
      foldedCount={foldedCount}
      expanded={expanded}
      onExpandedChange={setExpanded}
      variant={variant}
    />
  );
}

describe('SidebarNavShowMore', () => {
  it.each(['inline', 'row'] as const)('unfolds the hidden rows and folds them back (%s)', async variant => {
    const user = userEvent.setup();
    render(<FoldedList foldedCount={3} variant={variant} />);

    const toggle = screen.getByRole('button', { name: 'Show 3 more' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    await user.click(toggle);
    expect(screen.getByRole('button', { name: 'Show less' }).getAttribute('aria-expanded')).toBe('true');

    await user.click(screen.getByRole('button', { name: 'Show less' }));
    expect(screen.queryByRole('button', { name: 'Show 3 more' })).not.toBeNull();
  });

  it.each([0, -2])('renders nothing when the list is not longer than the fold (%i)', foldedCount => {
    render(<FoldedList foldedCount={foldedCount} />);

    expect(screen.queryByRole('button')).toBeNull();
  });

  it('renders nothing on the collapsed rail, where its label has no room', () => {
    render(<SidebarNavShowMore foldedCount={3} expanded={false} onExpandedChange={() => {}} state="collapsed" />);

    expect(screen.queryByRole('button')).toBeNull();
  });

  it('names the rows it shows and hides', () => {
    render(
      <SidebarNavShowMore
        variant="row"
        foldedCount={3}
        expanded={false}
        onExpandedChange={() => {}}
        controls="agents"
      />,
    );

    expect(screen.getByRole('button', { name: 'Show 3 more' }).getAttribute('aria-controls')).toBe('agents');
  });
});
