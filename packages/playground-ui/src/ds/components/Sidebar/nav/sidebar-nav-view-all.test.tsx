// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { SidebarNavViewAll } from './sidebar-nav-view-all';

afterEach(() => cleanup());

describe('SidebarNavViewAll', () => {
  it('links to the page with the whole list', () => {
    render(<SidebarNavViewAll href="/agents">View all 40 agents</SidebarNavViewAll>);

    const link = screen.getByRole('link', { name: 'View all 40 agents' });
    expect(link.getAttribute('href')).toBe('/agents');
    expect(link.getAttribute('aria-current')).toBeNull();
  });

  it('marks the page you are on', () => {
    render(
      <SidebarNavViewAll href="/agents" isActive>
        View all 40 agents
      </SidebarNavViewAll>,
    );

    expect(screen.getByRole('link').getAttribute('aria-current')).toBe('page');
  });

  it('renders nothing on the collapsed rail, where its label has no room', () => {
    render(
      <SidebarNavViewAll href="/agents" state="collapsed">
        View all 40 agents
      </SidebarNavViewAll>,
    );

    expect(screen.queryByRole('link')).toBeNull();
  });
});
