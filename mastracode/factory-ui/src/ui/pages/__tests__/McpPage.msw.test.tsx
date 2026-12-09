import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { server } from '../../../../e2e/ui/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '../../../../e2e/ui/render';
import { createAppRoutes } from '../../router';

const FACTORY_ID = 'fp-1';
const MCP_URL = 'https://acme.example/api/mcp';
const MCP_PATH = `/factories/${FACTORY_ID}/mcp`;

const tools = [
  { name: 'factory_list_work_items', title: 'List work items', readOnly: true },
  { name: 'search', title: 'Search work items', readOnly: true },
  { name: 'factory_create_work_item', title: 'Create a work item', readOnly: false },
];

function stubFactory({
  features = { knowledge: false, mcp: true },
  access = 'write',
}: { features?: { knowledge: boolean; mcp?: boolean }; access?: string } = {}) {
  server.use(
    http.get(`${TEST_BASE_URL}/auth/me`, () =>
      HttpResponse.json({ authenticated: true, authEnabled: true, user: { userId: 'user-1', access } }),
    ),
    http.get(`${TEST_BASE_URL}/web/config/features`, () => HttpResponse.json(features)),
    http.get(`${TEST_BASE_URL}/web/config/mcp`, () => HttpResponse.json({ url: MCP_URL, tools })),
    http.get(`${TEST_BASE_URL}/web/factory/projects`, () =>
      HttpResponse.json({ projects: [{ id: FACTORY_ID, name: 'Acme Factory', repositories: [] }] }),
    ),
    http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-records`, () =>
      HttpResponse.json({ workRecords: [] }),
    ),
    http.get(`${TEST_BASE_URL}/web/github/subscriptions`, () => HttpResponse.json({ subscriptions: [] })),
    http.get(`${TEST_BASE_URL}/api/agent-controller/code/sessions/:resourceId/permissions`, () =>
      HttpResponse.json({}),
    ),
  );
}

/** The open tab's snippet; highlighting splits its text across tokens. */
async function expectSnippet(code: string) {
  await waitFor(() => expect(screen.getByRole('tabpanel').textContent).toContain(code));
}

function renderRoute(path = MCP_PATH) {
  const router = createMemoryRouter(createAppRoutes(), { initialEntries: [path] });
  return { router, ...renderWithProviders(<RouterProvider router={router} />) };
}

describe('McpPage', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows the endpoint, per-client setup and the tools it offers', async () => {
    stubFactory();
    renderRoute();

    expect(await screen.findByRole('heading', { name: 'Connect the MCP server' })).toBeInTheDocument();
    await expectSnippet(`claude mcp add --transport http factory ${MCP_URL}`);
    expect(screen.getAllByText(MCP_URL, { exact: false }).length).toBeGreaterThan(0);

    await userEvent.click(screen.getByRole('tab', { name: 'Cursor' }));
    const cursor = await screen.findByRole('tabpanel');
    expect(within(cursor).getByText(/~\/\.cursor\/mcp\.json/)).toBeInTheDocument();
    expect(cursor.textContent).toContain(`"url": "${MCP_URL}"`);

    const lookUp = screen.getByRole('list', { name: 'Look up' });
    expect(within(lookUp).getByText('List work items')).toBeInTheDocument();
    expect(within(lookUp).getByText('Search work items')).toBeInTheDocument();
    const changes = screen.getByRole('list', { name: 'Make changes' });
    expect(within(changes).getByText('Create a work item')).toBeInTheDocument();
    expect(screen.queryByText(/read-only, so your client gets the lookup tools only/)).not.toBeInTheDocument();
  });

  it('copies the endpoint URL', async () => {
    stubFactory();
    renderRoute();
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();

    const field = await screen.findByRole('button', { name: /MCP server URL/i });
    await user.click(field);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(MCP_URL));
  });

  it('tells readers they only get the lookup tools', async () => {
    stubFactory({ access: 'read' });
    renderRoute();
    expect(await screen.findByText(/read-only, so your client gets the lookup tools only/)).toBeInTheDocument();
  });

  it('offers a retry when the endpoint cannot be loaded', async () => {
    stubFactory();
    let calls = 0;
    server.use(
      http.get(`${TEST_BASE_URL}/web/config/mcp`, () => {
        calls += 1;
        return calls === 1
          ? HttpResponse.json({ error: 'failed' }, { status: 500 })
          : HttpResponse.json({ url: MCP_URL, tools });
      }),
    );
    renderRoute();

    expect(await screen.findByText(/Couldn.t load this Factory.s MCP server/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await expectSnippet(`claude mcp add --transport http factory ${MCP_URL}`);
  });

  it('redirects to the Factory when the server does not serve MCP', async () => {
    stubFactory({ features: { knowledge: false } });
    const { router } = renderRoute();
    await waitFor(() => expect(router.state.location.pathname).not.toBe(MCP_PATH));
  });

  it('stays on a shared link when the feature lookup fails', async () => {
    stubFactory();
    server.use(http.get(`${TEST_BASE_URL}/web/config/features`, () => HttpResponse.json({}, { status: 500 })));
    const { router } = renderRoute();

    expect(await screen.findByRole('heading', { name: 'Connect the MCP server' })).toBeInTheDocument();
    await expectSnippet(MCP_URL);
    expect(router.state.location.pathname).toBe(MCP_PATH);
  });
});

describe('SidebarMcpLink', () => {
  it('links to the setup page when the server serves MCP', async () => {
    stubFactory();
    renderRoute(`/factories/${FACTORY_ID}/work`);
    const link = await screen.findByRole('link', { name: 'Connect the MCP server' });
    expect(link).toHaveAttribute('href', MCP_PATH);
  });

  it('is absent when the server does not serve MCP', async () => {
    stubFactory({ features: { knowledge: false } });
    renderRoute(`/factories/${FACTORY_ID}/work`);
    expect(await screen.findByRole('navigation', { name: 'Factory' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Connect the MCP server' })).not.toBeInTheDocument();
  });
});
