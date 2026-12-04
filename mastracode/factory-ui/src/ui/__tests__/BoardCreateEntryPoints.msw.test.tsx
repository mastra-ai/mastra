import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { describe, expect, it } from 'vitest';

import { listedRepository } from '../../../e2e/ui/factory-projects';
import { server } from '../../../e2e/ui/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '../../../e2e/ui/render';
import { storedWorkBoard } from '../domains/boardConfig/__tests__/fixtures/work-board';
import { createAppRoutes } from '../router';

const FACTORY_ID = 'fp-1';
const REPO_ID = 'repo-1';

function stubFactory({ admin }: { admin: boolean }) {
  server.use(
    http.get(`${TEST_BASE_URL}/auth/me`, () =>
      HttpResponse.json({ authenticated: true, authEnabled: true, user: { userId: 'user-1' } }),
    ),
    http.get(`${TEST_BASE_URL}/web/factory/projects`, () =>
      HttpResponse.json({
        projects: [
          {
            id: FACTORY_ID,
            name: 'Acme Factory',
            autoRunEnabled: false,
            repositories: [listedRepository(REPO_ID, 'acme/app', { branch: 'main' })],
          },
        ],
      }),
    ),
    // The server says who may change boards: organization admins.
    http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/intake-routes`, () =>
      HttpResponse.json({ intakeRoutes: [], canEdit: admin }),
    ),
    http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/boards/work`, () =>
      HttpResponse.json(storedWorkBoard({}, admin)),
    ),
    http.get(`${TEST_BASE_URL}/web/factory/skills`, () => HttpResponse.json({ skills: [], canEdit: admin })),
    http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items`, () =>
      HttpResponse.json({ workItems: [] }),
    ),
    http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/metrics`, () =>
      HttpResponse.json({ error: 'Metrics unavailable in this scenario' }, { status: 500 }),
    ),
    http.get(`${TEST_BASE_URL}/web/intake/config`, () =>
      HttpResponse.json({
        config: { github: { enabled: true, sourceIds: ['acme/app'] }, linear: { enabled: false, sourceIds: null } },
      }),
    ),
    http.get(`${TEST_BASE_URL}/web/intake/bindings`, () => HttpResponse.json({ bindings: [] })),
    http.get(`${TEST_BASE_URL}/web/linear/status`, () =>
      HttpResponse.json({ enabled: false, connected: false, workspace: null }),
    ),
    http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/sessions`, () => HttpResponse.json({ sessions: [] })),
    http.post(`${TEST_BASE_URL}/web/github/projects/${REPO_ID}/ensure`, () => HttpResponse.json({ ok: true })),
    // Settings reads the Factory's session, which this Factory has not started.
    http.get(`${TEST_BASE_URL}/api/agent-controller/code/sessions/:resourceId`, () =>
      HttpResponse.json({ error: 'not_found' }, { status: 404 }),
    ),
    http.get(`${TEST_BASE_URL}/api/agent-controller/code/sessions/:resourceId/permissions`, () =>
      HttpResponse.json({ categories: {}, tools: {} }),
    ),
  );
}

function renderWorkBoard() {
  const router = createMemoryRouter(createAppRoutes(), { initialEntries: [`/factories/${FACTORY_ID}/work`] });
  renderWithProviders(<RouterProvider router={router} />);
  return router;
}

// The app's sidebar, not the boot shell's, which draws the same Boards section while the app starts.
const boardsNav = async () =>
  within(
    within(await screen.findByRole('complementary', { name: 'Main sidebar' })).getByRole('region', { name: 'Boards' }),
  );

describe('Board entry points', () => {
  it('takes an admin from the sidebar to the new-board form', async () => {
    stubFactory({ admin: true });
    const user = userEvent.setup();
    const router = renderWorkBoard();

    await user.click(await (await boardsNav()).findByRole('link', { name: 'New board' }));

    expect(await screen.findByRole('form', { name: 'New board' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(`/factories/${FACTORY_ID}/new-board`);
  });

  it("takes an admin from a board to that board's settings", async () => {
    stubFactory({ admin: true });
    const user = userEvent.setup();
    const router = renderWorkBoard();

    await user.click(await screen.findByRole('link', { name: 'Configure board' }));

    expect(await screen.findByRole('textbox', { name: 'Board name' })).toHaveValue('Work');
    expect(router.state.location.pathname).toBe(`/factories/${FACTORY_ID}/work/config`);
  });

  it('sends old Settings › Boards links to the new-board form and to the board they named', async () => {
    stubFactory({ admin: true });
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/settings/board?new=1`],
    });
    renderWithProviders(<RouterProvider router={router} />);

    expect(await screen.findByRole('form', { name: 'New board' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(`/factories/${FACTORY_ID}/new-board`);

    await router.navigate(`/factories/${FACTORY_ID}/settings/board?board=work`);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/factories/${FACTORY_ID}/work/config`));
    expect(await screen.findByRole('textbox', { name: 'Board name' })).toHaveValue('Work');
  });

  it('offers a member who is not an admin no new board, and shows them the board settings read-only', async () => {
    stubFactory({ admin: false });
    const user = userEvent.setup();
    renderWorkBoard();

    const nav = await boardsNav();
    expect(await nav.findByRole('link', { name: 'Work' })).toBeInTheDocument();
    await user.click(await screen.findByRole('link', { name: 'Configure board' }));
    expect(await screen.findByText('Only organization admins can change this board.')).toBeInTheDocument();
    expect(nav.queryByRole('link', { name: 'New board' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add phase' })).not.toBeInTheDocument();
  });

  it('shows New board at once on a reload, as the last visit saw it, while the permission check runs', async () => {
    stubFactory({ admin: true });
    // The permission check never answers here.
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/intake-routes`, () => new Promise(() => {})),
    );
    localStorage.setItem(`factory:${FACTORY_ID}:nav:canCreateBoard`, 'true');
    renderWorkBoard();

    const nav = await boardsNav();
    expect(await nav.findByRole('link', { name: 'New board' })).toBeInTheDocument();
    expect(nav.queryByRole('status', { name: 'Loading board actions' })).not.toBeInTheDocument();
  });

  it('holds the place of New board with a skeleton row on a first visit until the permission check answers', async () => {
    stubFactory({ admin: true });
    let answer = () => {};
    const answered = new Promise<void>(resolve => {
      answer = resolve;
    });
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/intake-routes`, async () => {
        await answered;
        return HttpResponse.json({ intakeRoutes: [], canEdit: true });
      }),
    );
    renderWorkBoard();

    const nav = await boardsNav();
    expect(await nav.findByRole('status', { name: 'Loading board actions' })).toBeInTheDocument();
    expect(nav.queryByRole('link', { name: 'New board' })).not.toBeInTheDocument();

    answer();
    expect(await nav.findByRole('link', { name: 'New board' })).toBeInTheDocument();
    expect(nav.queryByRole('status', { name: 'Loading board actions' })).not.toBeInTheDocument();
    expect(localStorage.getItem(`factory:${FACTORY_ID}:nav:canCreateBoard`)).toBe('true');
  });
});
