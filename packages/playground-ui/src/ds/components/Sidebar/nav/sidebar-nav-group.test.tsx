// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { SidebarNavGroup } from './sidebar-nav-group';
import { SidebarNavLink } from './sidebar-nav-link';
import { SidebarNavList } from './sidebar-nav-list';

afterEach(() => cleanup());

function Observability({ initiallyOpen = false }: { initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <SidebarNavList>
      <SidebarNavGroup title="Observability" open={open} onOpenChange={setOpen} isActive>
        <SidebarNavLink link={{ name: 'Traces', url: '/traces' }} />
        <SidebarNavLink link={{ name: 'Logs', url: '/logs' }} isActive />
      </SidebarNavGroup>
    </SidebarNavList>
  );
}

const trigger = () => screen.getByRole('button', { name: 'Observability' });
const page = () => screen.getByRole('link', { name: 'Traces' });

describe('SidebarNavGroup', () => {
  it('unfolds its pages under it and folds them back', async () => {
    const user = userEvent.setup();
    render(<Observability />);

    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    expect(page().closest('[inert]')).not.toBeNull();

    await user.click(trigger());
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(page().closest('[inert]')).toBeNull();

    await user.click(trigger());
    expect(page().closest('[inert]')).not.toBeNull();
  });

  it('names the pages it opens', () => {
    render(<Observability />);

    const pages = document.getElementById(trigger().getAttribute('aria-controls') ?? '');
    expect(pages?.contains(page())).toBe(true);
  });

  it('opens from the keyboard', async () => {
    const user = userEvent.setup();
    render(<Observability />);

    await user.tab();
    expect(document.activeElement).toBe(trigger());
    await user.keyboard('{Enter}');
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    await user.tab();
    expect(document.activeElement).toBe(page());
  });

  it('stands in for its current page while closed', async () => {
    const user = userEvent.setup();
    render(<Observability />);

    expect(trigger().getAttribute('aria-current')).toBe('page');

    await user.click(trigger());
    expect(trigger().getAttribute('aria-current')).toBeNull();
    expect(screen.getByRole('link', { name: 'Logs' }).getAttribute('aria-current')).toBe('page');
  });
});
