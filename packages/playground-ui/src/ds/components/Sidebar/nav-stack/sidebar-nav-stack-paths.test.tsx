// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { SidebarSection } from '../sections/sidebar-sections';
import { Sidebar } from '../sidebar';

const rootSections: SidebarSection[] = [
  {
    key: 'main',
    links: [
      { name: 'Overview', url: '/' },
      { name: 'Gateway', url: '/gateway?project=a' },
      { name: 'Gateway keys', url: '/gateway/keys' },
      { name: 'Settings', url: '/settings' },
      { name: 'Connect', url: '/settings/connect' },
      { name: 'Pinned', url: '/pinned', opensView: true },
      { name: 'Quiet gateway', url: '/gateway/quiet', opensView: false },
    ],
  },
];

function NavStackFixture({ value = 'root' }: { value?: string }) {
  return (
    <Sidebar.Provider>
      <Sidebar>
        <Sidebar.Nav aria-label="Main">
          <Sidebar.NavStack value={value} onValueChange={() => {}}>
            <Sidebar.NavStack.Root>
              <Sidebar.Sections sections={rootSections} />
            </Sidebar.NavStack.Root>
            <Sidebar.NavStack.View value="gateway" title="Gateway" paths={['/gateway']}>
              <Sidebar.Sections sections={[{ key: 'gateway', links: [{ name: 'Usage', url: '/gateway/usage' }] }]} />
            </Sidebar.NavStack.View>
            <Sidebar.NavStack.View value="settings" title="Settings" exactPaths={['/settings']}>
              <Sidebar.Sections sections={[{ key: 'settings', links: [{ name: 'Members', url: '/members' }] }]} />
            </Sidebar.NavStack.View>
          </Sidebar.NavStack>
        </Sidebar.Nav>
      </Sidebar>
    </Sidebar.Provider>
  );
}

function hasCaret(name: string) {
  const link = screen.getByRole('link', { name, hidden: true });
  return link.querySelector('[data-slot="sidebar-nav-caret"]') !== null;
}

afterEach(cleanup);

describe('Sidebar.NavStack.View paths', () => {
  it('puts a caret on links that lead into a view, from the paths the view owns', () => {
    render(<NavStackFixture />);
    expect(hasCaret('Gateway')).toBe(true);
    expect(hasCaret('Gateway keys')).toBe(true);
    expect(hasCaret('Settings')).toBe(true);
    expect(hasCaret('Connect')).toBe(false);
    expect(hasCaret('Overview')).toBe(false);
  });

  it('lets a link set its caret explicitly', () => {
    render(<NavStackFixture />);
    expect(hasCaret('Pinned')).toBe(true);
    expect(hasCaret('Quiet gateway')).toBe(false);
  });

  it('shows no caret on a link into the view it already sits in', () => {
    render(<NavStackFixture value="gateway" />);
    expect(hasCaret('Usage')).toBe(false);
  });
});
