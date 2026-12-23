// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { SidebarProvider } from '../root/sidebar-provider';
import { SidebarNavViewAll } from './sidebar-nav-view-all';
import type { LinkComponentProps } from '@/ds/types/link-component';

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

  it("routes through the sidebar's LinkComponent", () => {
    const Link = (props: LinkComponentProps) => <a data-router="" {...props} />;
    render(
      <SidebarProvider LinkComponent={Link}>
        <SidebarNavViewAll href="/agents">View all 40 agents</SidebarNavViewAll>
      </SidebarProvider>,
    );

    expect(screen.getByRole('link').hasAttribute('data-router')).toBe(true);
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
