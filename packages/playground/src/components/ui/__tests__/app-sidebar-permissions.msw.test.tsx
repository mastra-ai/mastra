import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { noMcpServers, noWorkspaces } from './fixtures/nav-more';
import {
  adminSidebarCapabilities,
  memberSidebarCapabilities,
  rbacDisabledSidebarCapabilities,
  viewerSidebarCapabilities,
} from './fixtures/sidebar-permissions';
import { authHandler, BASE_URL, builderHandler, renderSidebar, systemPackagesHandler } from './render-sidebar';
import { providersResponse } from '@/pages/connections/__tests__/fixtures/user-connect';
import { server } from '@/test/msw-server';

const NAV_KEY = 'mastra:studio::nav';

beforeEach(() => {
  window.MASTRA_CLOUD_API_ENDPOINT = '';
  localStorage.clear();
  server.use(
    builderHandler({ enabled: false }),
    systemPackagesHandler(),
    http.get(`${BASE_URL}/api/mcp/v0/servers`, () => HttpResponse.json(noMcpServers)),
    http.get(`${BASE_URL}/api/workspaces`, () => HttpResponse.json(noWorkspaces)),
    // Mounted connect surface, so the Connections entry is available and these
    // tests exercise RBAC gating alone.
    http.get(`${BASE_URL}/connect/providers`, () => HttpResponse.json(providersResponse)),
  );
});

afterEach(() => cleanup());

describe('AppSidebar permissions', () => {
  describe('when an admin has wildcard permissions', () => {
    it('provides the main links and optional destinations', async () => {
      server.use(authHandler(adminSidebarCapabilities));
      renderSidebar();

      expect((await screen.findByRole('link', { name: 'Agents' })).getAttribute('href')).toBe('/agents');
      expect(screen.getByRole('link', { name: 'Workflows' }).getAttribute('href')).toBe('/workflows');
      fireEvent.click(await screen.findByRole('button', { name: 'More' }));
      expect((await screen.findByRole('menuitem', { name: 'Tools' })).getAttribute('href')).toBe('/tools');
      expect(screen.getByRole('menuitem', { name: 'MCP Servers' }).getAttribute('href')).toBe('/mcps');
    });
  });

  describe('when a member can read agents and tools and use workflows', () => {
    it('provides permitted destinations and excludes MCP Servers', async () => {
      server.use(authHandler(memberSidebarCapabilities));
      renderSidebar();

      expect((await screen.findByRole('link', { name: 'Agents' })).getAttribute('href')).toBe('/agents');
      expect(screen.getByRole('link', { name: 'Workflows' }).getAttribute('href')).toBe('/workflows');
      fireEvent.click(await screen.findByRole('button', { name: 'More' }));
      expect((await screen.findByRole('menuitem', { name: 'Tools' })).getAttribute('href')).toBe('/tools');
      expect(screen.queryByRole('link', { name: 'MCP Servers' })).toBeNull();
      expect(screen.queryByRole('menuitem', { name: 'MCP Servers' })).toBeNull();
    });
  });

  describe('when a viewer can only read agents and workflows', () => {
    it('excludes Tools and MCP Servers from navigation', async () => {
      server.use(authHandler(viewerSidebarCapabilities));
      renderSidebar();

      await screen.findByRole('link', { name: 'Agents' });
      expect(screen.queryByRole('link', { name: 'Tools' })).toBeNull();
      expect(screen.queryByRole('link', { name: 'MCP Servers' })).toBeNull();
      // Connections is not RBAC-gated (the connect surface gates on the
      // caller's own identity), so the More menu holds only that entry.
      fireEvent.click(await screen.findByRole('button', { name: 'More' }));
      expect((await screen.findByRole('menuitem', { name: 'Connections' })).getAttribute('href')).toBe('/connections');
      expect(screen.queryByRole('menuitem', { name: 'Tools' })).toBeNull();
      expect(screen.queryByRole('menuitem', { name: 'MCP Servers' })).toBeNull();
    });
  });

  describe('when RBAC is disabled for a viewer', () => {
    it('provides optional destinations that RBAC would otherwise hide', async () => {
      server.use(authHandler(rbacDisabledSidebarCapabilities));
      renderSidebar();

      expect((await screen.findByRole('link', { name: 'Agents' })).getAttribute('href')).toBe('/agents');
      fireEvent.click(await screen.findByRole('button', { name: 'More' }));
      expect((await screen.findByRole('menuitem', { name: 'Tools' })).getAttribute('href')).toBe('/tools');
      expect(screen.getByRole('menuitem', { name: 'MCP Servers' }).getAttribute('href')).toBe('/mcps');
    });
  });

  describe('while the permissions load', () => {
    it('renders the items this server showed last time at once, and never flashes one the user lacks', async () => {
      // Keyed by the configured server; these tests render without a Studio config, so it is empty.
      localStorage.setItem(NAV_KEY, JSON.stringify(['/agents', '/settings', '/resources']));
      let release = () => {};
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      server.use(authHandler(viewerSidebarCapabilities, { gate }));
      renderSidebar();

      const sidebar = screen.getByRole('complementary', { name: 'Sidebar' });
      expect(within(sidebar).getByRole('link', { name: 'Agents' }).getAttribute('href')).toBe('/agents');
      expect(within(sidebar).queryByRole('link', { name: 'Workflows' })).toBeNull();
      expect(within(sidebar).queryByRole('link', { name: 'Scorers' })).toBeNull();

      release();
      expect(await within(sidebar).findByRole('link', { name: 'Workflows' })).toBeTruthy();
      expect(within(sidebar).getByRole('link', { name: 'Agents' })).toBeTruthy();
      expect(within(sidebar).queryByRole('link', { name: 'Scorers' })).toBeNull();
      // The settled nav is remembered for the next load.
      await waitFor(() => expect(JSON.parse(localStorage.getItem(NAV_KEY) ?? '[]')).toContain('/workflows'));
    });

    it('on a first visit, renders only the items that need no permission until the permissions answer', async () => {
      let release = () => {};
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      server.use(authHandler(viewerSidebarCapabilities, { gate }));
      renderSidebar();

      const sidebar = screen.getByRole('complementary', { name: 'Sidebar' });
      expect(within(sidebar).getByRole('link', { name: 'Settings' })).toBeTruthy();
      expect(within(sidebar).queryByRole('link', { name: 'Agents' })).toBeNull();
      expect(within(sidebar).queryByRole('link', { name: 'Tools' })).toBeNull();

      release();
      expect(await within(sidebar).findByRole('link', { name: 'Agents' })).toBeTruthy();
      expect(within(sidebar).queryByRole('link', { name: 'Tools' })).toBeNull();
    });
  });
});
