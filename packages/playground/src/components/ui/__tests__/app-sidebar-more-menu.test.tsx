import type { ListWorkspacesResponse, McpServerListResponse } from '@mastra/client-js';
import type { AuthCapabilities } from '@mastra/react/hooks/auth';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { noMcpServers, noWorkspaces, oneMcpServer, oneWorkspace } from './fixtures/nav-more';
import { authHandler, BASE_URL, builderHandler, renderSidebar, systemPackagesHandler } from './render-sidebar';
import { providersResponse } from '@/pages/connections/__tests__/fixtures/user-connect';
import { server } from '@/test/msw-server';

const authDisabledCapabilities = {
  enabled: false,
  login: { type: 'credentials' as const },
} satisfies AuthCapabilities;

function mcpServersHandler(response: McpServerListResponse) {
  return http.get(`${BASE_URL}/api/mcp/v0/servers`, () => HttpResponse.json(response));
}

function workspacesHandler(response: ListWorkspacesResponse) {
  return http.get(`${BASE_URL}/api/workspaces`, () => HttpResponse.json(response));
}

async function choosePlacement(name: string, placement: string) {
  await screen.findByRole('link', { name: 'Agents' });
  fireEvent.click(screen.getByRole('button', { name: 'More' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Customize sidebar' }));
  const dialog = await screen.findByRole('dialog', { name: 'Customize sidebar' });
  fireEvent.click(within(dialog).getByRole('combobox', { name: `${name} placement` }));
  const option = await screen.findByRole('option', { name: placement });
  fireEvent.pointerDown(option, { pointerType: 'mouse' });
  fireEvent.click(option, { detail: 1 });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
}

beforeEach(() => {
  window.MASTRA_CLOUD_API_ENDPOINT = '';
  localStorage.clear();
  server.use(
    authHandler(authDisabledCapabilities),
    builderHandler({ enabled: false }),
    systemPackagesHandler(),
    mcpServersHandler(noMcpServers),
    workspacesHandler(noWorkspaces),
    // Mounted connect surface so the Connections entry participates in the menu.
    http.get(`${BASE_URL}/connect/providers`, () => HttpResponse.json(providersResponse)),
  );
});

afterEach(() => {
  server.resetHandlers();
  cleanup();
});

describe('AppSidebar More menu', () => {
  describe('when optional primitives are unused', () => {
    it('keeps them reachable in a menu without inserting navigation rows', async () => {
      renderSidebar();
      // Wait for the permission-gated rows so the captured row text reflects
      // the settled sidebar (Connections renders once the surface probe lands).
      await screen.findByRole('link', { name: 'Agents' });
      const more = await screen.findByRole('button', { name: 'More' });
      const list = more.closest('ul');
      const rows = list?.textContent;
      fireEvent.click(more);
      for (const name of ['Processors', 'MCP Servers', 'Tools', 'Workspaces', 'Connections']) {
        expect(await screen.findByRole('menuitem', { name })).toBeTruthy();
        expect(screen.queryByRole('link', { name })).toBeNull();
      }
      expect(list?.textContent).toBe(rows);
      expect(screen.getByRole('button', { name: 'More' })).toBe(more);
    });
  });

  describe('when server resources are in use', () => {
    it('shows MCP Servers and Workspaces by default', async () => {
      server.use(mcpServersHandler(oneMcpServer), workspacesHandler(oneWorkspace));
      renderSidebar();
      expect((await screen.findByRole('link', { name: 'MCP Servers' })).getAttribute('href')).toBe('/mcps');
      expect((await screen.findByRole('link', { name: 'Workspaces' })).getAttribute('href')).toBe('/workspaces');
      expect(screen.queryByRole('link', { name: 'Tools' })).toBeNull();
    });

    it('lets a saved hide choice override the server default', async () => {
      server.use(mcpServersHandler(oneMcpServer));
      const first = renderSidebar();
      await screen.findByRole('link', { name: 'MCP Servers' });
      await choosePlacement('MCP Servers', 'Hide in More menu');
      expect(screen.queryByRole('link', { name: 'MCP Servers' })).toBeNull();
      first.unmount();
      renderSidebar();
      await screen.findByRole('link', { name: 'Agents' });
      fireEvent.click(screen.getByRole('button', { name: 'More' }));
      expect(await screen.findByRole('menuitem', { name: 'MCP Servers' })).toBeTruthy();
      expect(screen.queryByRole('link', { name: 'MCP Servers' })).toBeNull();
    });
  });

  describe('when Tools is made visible', () => {
    it('remains visible after a remount', async () => {
      const first = renderSidebar();
      await choosePlacement('Tools', 'Always show');
      await screen.findByRole('link', { name: 'Tools' });
      first.unmount();
      renderSidebar();
      expect((await screen.findByRole('link', { name: 'Tools' })).getAttribute('href')).toBe('/tools');
    });
  });

  describe('when landing on an optional route', () => {
    it('shows the current route without persisting an implicit preference', async () => {
      renderSidebar('/processors');
      expect((await screen.findByRole('link', { name: 'Processors' })).getAttribute('aria-current')).toBe('page');
      expect(localStorage.getItem('mastra:nav-recent:/processors')).toBeNull();
      const savedLayout = JSON.parse(localStorage.getItem('mastra:studio:sidebar-visibility') ?? '{}');
      expect(savedLayout.placements).toEqual({});
    });
  });
});
