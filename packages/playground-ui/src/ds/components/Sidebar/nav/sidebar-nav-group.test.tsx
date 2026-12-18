// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useSidebar } from '../root/sidebar-context';
import { SidebarProvider } from '../root/sidebar-provider';
import { SidebarNavGroup } from './sidebar-nav-group';
import { SidebarNavLink } from './sidebar-nav-link';
import { SidebarNavList } from './sidebar-nav-list';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  configurable: true,
  value: vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  })),
});

function SidebarState() {
  return <output aria-label="Sidebar">{useSidebar().state}</output>;
}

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

  describe('on the collapsed rail', () => {
    function CollapsedObservability({ initiallyOpen = false }: { initiallyOpen?: boolean }) {
      return (
        <SidebarProvider defaultState="collapsed">
          <SidebarState />
          <Observability initiallyOpen={initiallyOpen} />
        </SidebarProvider>
      );
    }

    it('opens the sidebar with its group unfolded', async () => {
      const user = userEvent.setup();
      render(<CollapsedObservability />);

      expect(screen.getByLabelText('Sidebar').textContent).toBe('collapsed');
      expect(trigger().getAttribute('aria-expanded')).toBe('false');
      expect(trigger().hasAttribute('aria-controls')).toBe(false);
      await user.click(trigger());
      expect(screen.getByLabelText('Sidebar').textContent).toBe('default');
      expect(trigger().getAttribute('aria-expanded')).toBe('true');
      expect(page().closest('[inert]')).toBeNull();
    });

    it('stands in for its current page even while open, since its pages have no room', () => {
      render(<CollapsedObservability initiallyOpen />);

      expect(trigger().getAttribute('aria-current')).toBe('page');
    });
  });
});
