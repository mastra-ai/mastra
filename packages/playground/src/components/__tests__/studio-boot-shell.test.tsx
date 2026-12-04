import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { StudioBootShell } from '../studio-boot-shell';

// jsdom lacks ResizeObserver and Element.getAnimations, which the sidebar's ScrollArea uses.
globalThis.ResizeObserver ??= class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof globalThis.ResizeObserver;
if (typeof Element.prototype.getAnimations !== 'function') {
  Element.prototype.getAnimations = () => [];
}

const SERVER = 'http://localhost:4111';

function renderShell() {
  render(<StudioBootShell />);
  return screen.getByRole('complementary', { name: 'Sidebar' });
}

beforeEach(() => {
  localStorage.clear();
  window.MASTRA_CLOUD_API_ENDPOINT = '';
});

afterEach(() => cleanup());

describe('StudioBootShell', () => {
  it('on a first visit, renders the items that need no permission for real and holds gated ones with placeholders', () => {
    const sidebar = renderShell();

    expect(within(sidebar).getByRole('link', { name: 'Settings' }).getAttribute('href')).toBe('/settings');
    expect(within(sidebar).getByRole('link', { name: 'Resources' }).getAttribute('href')).toBe('/resources');
    expect(within(sidebar).getByText('Evaluation')).toBeTruthy();
    // Permissions aren't known yet: nothing gated shows as a real link.
    expect(within(sidebar).queryByRole('link', { name: 'Agents' })).toBeNull();
    expect(within(sidebar).queryByRole('link', { name: 'Scorers' })).toBeNull();
    expect(within(sidebar).queryByRole('link', { name: 'Logs' })).toBeNull();
    expect(within(sidebar).getAllByRole('status', { name: 'Loading Studio' }).length).toBeGreaterThan(0);
  });

  it('on reload, renders the nav this server showed last time, without the items the user lacked', () => {
    localStorage.setItem(
      `mastra:studio:${SERVER}:nav`,
      JSON.stringify(['/agents', '/workflows', '/datasets', '/settings', '/resources']),
    );
    localStorage.setItem(`mastra:studio:${SERVER}:version`, JSON.stringify('1.2.3'));
    const sidebar = renderShell();

    expect(within(sidebar).getByRole('link', { name: 'Agents' }).getAttribute('href')).toBe('/agents');
    expect(within(sidebar).getByRole('link', { name: 'Workflows' })).toBeTruthy();
    expect(within(sidebar).getByRole('link', { name: 'Datasets' })).toBeTruthy();
    expect(within(sidebar).getByText('Version 1.2.3')).toBeTruthy();
    expect(within(sidebar).queryByRole('link', { name: 'Scorers' })).toBeNull();
    expect(within(sidebar).queryByRole('link', { name: 'Logs' })).toBeNull();
    expect(within(sidebar).queryByRole('link', { name: 'Metrics' })).toBeNull();
    expect(within(sidebar).queryByRole('link', { name: 'Agent Builder' })).toBeNull();
  });
});
