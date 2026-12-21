// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { SidebarNavFold } from './sidebar-nav-fold';
import { SidebarNavHeader } from './sidebar-nav-header';
import type { SidebarNavHeaderProps } from './sidebar-nav-header';
import { SidebarNavLink } from './sidebar-nav-link';

afterEach(() => cleanup());

function AgentsSection({ action }: Pick<SidebarNavHeaderProps, 'action'>) {
  const [open, setOpen] = useState(true);
  return (
    <section>
      <SidebarNavHeader open={open} onOpenChange={setOpen} controls="agents" action={action}>
        Agents
      </SidebarNavHeader>
      <SidebarNavFold id="agents" open={open}>
        <SidebarNavLink link={{ name: 'Researcher', url: '/researcher' }} />
      </SidebarNavFold>
    </section>
  );
}

describe('a collapsible sidebar section', () => {
  it('closes its rows and opens them again from its title', async () => {
    const user = userEvent.setup();
    render(<AgentsSection />);

    const toggle = screen.getByRole('button', { name: 'Agents' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-controls')).toBe('agents');
    const row = screen.getByRole('link', { name: 'Researcher' });
    expect(row.closest('[inert]')).toBeNull();

    await user.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    // Closed rows stay in the page for the fold's animation, but out of reach of focus and assistive tech.
    expect(row.closest('[inert]')).not.toBeNull();

    await user.click(toggle);
    expect(row.closest('[inert]')).toBeNull();
  });

  it('puts its action out of reach while closed', async () => {
    const user = userEvent.setup();
    render(<AgentsSection action={<button type="button">New agent</button>} />);
    const action = () => screen.getByRole('button', { name: 'New agent' });
    expect(action().closest('[inert]')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Agents' }));
    expect(action().closest('[inert]')).not.toBeNull();
  });

  it('keeps a plain title when the section does not fold', () => {
    render(<SidebarNavHeader>Resources</SidebarNavHeader>);

    expect(screen.getByText('Resources')).not.toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
