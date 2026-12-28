// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { SidebarNavFoldAround } from './sidebar-nav-fold-around';
import type { SidebarNavFoldAroundProps, SidebarNavFoldRow } from './sidebar-nav-fold-around';
import { SidebarNavLink } from './sidebar-nav-link';

afterEach(() => cleanup());

const agents = ['Researcher', 'Planner', 'Writer'];

function Agents({
  open,
  current,
  footer,
}: Pick<SidebarNavFoldAroundProps, 'open' | 'footer'> & { current?: SidebarNavFoldRow['key'] }) {
  return (
    <SidebarNavFoldAround
      open={open}
      footer={footer}
      rows={agents.map(name => ({
        key: name,
        isActive: name === current,
        row: <SidebarNavLink link={{ name, url: `/${name}` }} isActive={name === current} />,
      }))}
    />
  );
}

const isFolded = (name: string) => screen.getByRole('link', { name }).closest('[inert]') !== null;

describe('SidebarNavFoldAround', () => {
  it('keeps the current row in sight while the rest fold', () => {
    render(<Agents open={false} current="Planner" />);

    expect(isFolded('Planner')).toBe(false);
    expect(isFolded('Researcher')).toBe(true);
    expect(isFolded('Writer')).toBe(true);
  });

  it('folds every row when none is current', () => {
    render(<Agents open={false} />);

    expect(agents.map(isFolded)).toEqual([true, true, true]);
  });

  it('shows every row in order when open', () => {
    render(<Agents open current="Planner" />);

    expect(screen.getAllByRole('link').map(link => link.textContent)).toEqual(agents);
    expect(agents.map(isFolded)).toEqual([false, false, false]);
  });

  it('folds the footer with the rows, also when the current row is the last one', () => {
    const footer = <button type="button">Show 2 more</button>;
    const { rerender } = render(<Agents open={false} current="Writer" footer={footer} />);

    expect(screen.getByRole('button', { name: 'Show 2 more' }).closest('[inert]')).not.toBeNull();
    expect(isFolded('Writer')).toBe(false);

    rerender(<Agents open current="Writer" footer={footer} />);

    expect(screen.getByRole('button', { name: 'Show 2 more' }).closest('[inert]')).toBeNull();
  });
});
