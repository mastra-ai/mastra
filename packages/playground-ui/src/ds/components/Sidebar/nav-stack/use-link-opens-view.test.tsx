// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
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
      { name: 'Gateway limits', url: '/gateway#limits' },
      { name: 'Settings', url: '/settings' },
      { name: 'Connect', url: '/settings/connect' },
      { name: 'Pinned', url: '/pinned', opensView: true },
      { name: 'Quiet gateway', url: '/gateway/quiet', opensView: false },
    ],
  },
];

function viewForUrl(pathname: string) {
  if (pathname === '/gateway' || pathname.startsWith('/gateway/')) return 'gateway';
  if (pathname === '/settings') return 'settings';
  if (pathname === '/') return 'root';
  return undefined;
}

function NavStackFixture({ value = 'root', withViewForUrl = true }: { value?: string; withViewForUrl?: boolean }) {
  return (
    <Sidebar.Provider>
      <Sidebar>
        <Sidebar.Nav aria-label="Main">
          <Sidebar.NavStack value={value} onValueChange={() => {}} viewForUrl={withViewForUrl ? viewForUrl : undefined}>
            <Sidebar.NavStack.Root>
              <Sidebar.Sections sections={rootSections} />
            </Sidebar.NavStack.Root>
            <Sidebar.NavStack.View value="gateway" title="Gateway">
              <Sidebar.Sections
                sections={[
                  {
                    key: 'gateway',
                    links: [
                      { name: 'Usage', url: '/gateway/usage' },
                      { name: 'Home', url: '/' },
                      { name: 'Gateway settings', url: '/settings' },
                    ],
                  },
                ]}
              />
            </Sidebar.NavStack.View>
            <Sidebar.NavStack.View value="settings" title="Settings">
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
  return link.querySelector('svg[data-central-icon="IconChevronRightMedium"]') !== null;
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

describe('Sidebar.NavStack viewForUrl', () => {
  it('puts a caret on links that lead into another view', () => {
    render(<NavStackFixture />);
    expect(hasCaret('Gateway')).toBe(true);
    expect(hasCaret('Gateway keys')).toBe(true);
    expect(hasCaret('Gateway limits')).toBe(true);
    expect(hasCaret('Settings')).toBe(true);
    expect(hasCaret('Connect')).toBe(false);
    expect(hasCaret('Overview')).toBe(false);
  });

  it('lets a link set its caret explicitly', () => {
    render(<NavStackFixture />);
    expect(hasCaret('Pinned')).toBe(true);
    expect(hasCaret('Quiet gateway')).toBe(false);
  });

  it('shows no caret on a link into the view it sits in or back to the root', () => {
    render(<NavStackFixture value="gateway" />);
    expect(hasCaret('Usage')).toBe(false);
    expect(hasCaret('Home')).toBe(false);
    expect(hasCaret('Gateway settings')).toBe(true);
  });

  it('shows carets only where opensView says so without viewForUrl', () => {
    render(<NavStackFixture withViewForUrl={false} />);
    expect(hasCaret('Gateway')).toBe(false);
    expect(hasCaret('Pinned')).toBe(true);
  });

  it('renders the caret in server HTML', () => {
    document.body.innerHTML = renderToString(<NavStackFixture />);
    expect(hasCaret('Gateway')).toBe(true);
    expect(hasCaret('Connect')).toBe(false);
  });
});
