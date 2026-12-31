// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SettingsNavGroup } from './settings-navigation';
import { SettingsNavigation } from './settings-navigation';
import { SettingsSections } from './settings-sections';
import { SidebarProvider } from '@/ds/components/Sidebar';
import { IconBook } from '@/ds/icons/central/IconBook';
import { IconRobot } from '@/ds/icons/central/IconRobot';

const GROUPS: SettingsNavGroup[] = [
  {
    id: 'agent',
    label: 'Agent',
    items: [
      { id: 'models', label: 'Models', icon: IconRobot, href: '/settings/models', searchText: 'models' },
      { id: 'connections', label: 'Connections', icon: IconBook, href: '/connect', searchText: 'connections' },
    ],
  },
];

afterEach(cleanup);

function renderNav(onBack = vi.fn()) {
  render(
    <SidebarProvider storageKey="settings-pages-test" mobileBreakpoint={0}>
      <SettingsNavigation groups={GROUPS} activeId="models" onBack={onBack} />
    </SidebarProvider>,
  );
  return onBack;
}

describe('SettingsNavigation (shared)', () => {
  it('lists only the sections the host supplies', () => {
    renderNav();
    expect(screen.getAllByRole('link').map(link => link.getAttribute('aria-label'))).toEqual(['Models', 'Connections']);
    expect(screen.getByRole('link', { name: 'Models' }).getAttribute('aria-current')).toBe('page');
  });

  it('links out to a host page for a non-section item', () => {
    renderNav();
    const connections = screen.getByRole('link', { name: 'Connections' });
    expect(connections.getAttribute('href')).toBe('/connect');
    expect(connections.getAttribute('aria-current')).toBeNull();
  });

  it('filters by search and goes back', async () => {
    const onBack = renderNav();
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search settings' }), 'conn');
    expect(screen.queryByRole('link', { name: 'Models' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Back to app' }));
    expect(onBack).toHaveBeenCalled();
  });

  it('renders only the open section', () => {
    render(<SettingsSections active="tools" sections={{ tools: <p>Tools view</p>, models: <p>Models view</p> }} />);
    expect(screen.getByText('Tools view')).toBeTruthy();
    expect(screen.queryByText('Models view')).toBeNull();
  });
});
