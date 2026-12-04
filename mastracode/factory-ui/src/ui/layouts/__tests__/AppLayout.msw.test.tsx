import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { focusManager } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { createMemoryRouter, Link, MemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { listedRepository } from '../../../../e2e/ui/factory-projects';
import { server } from '../../../../e2e/ui/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '../../../../e2e/ui/render';
import { useSidebarHeaderSlots } from '../../domains/chat/components/useSidebarHeaderSlots';
import { captureInstallPrompt, takeCapturedInstallPrompt } from '../../lib/pwa/installPromptCapture';
import { AppLayout } from '../AppLayout';
import { AppPageLoader } from '../AppPageLoader';
import { FactoryBootShell } from '../FactoryBootShell';
import { lazyPage } from '../PageSuspense';
import { createAppRoutes } from '../../router';
import type { BoardCatalogResponse } from '../../../api/types';

const FACTORY_ID = 'fp-1';

const roadmapCatalog: BoardCatalogResponse = {
  boards: [
    {
      id: 'board-1',
      name: 'Roadmap',
      title: 'Roadmap',
      initialPhase: 'queued',
      phases: [
        {
          id: 'queued',
          name: 'Queued',
          title: 'Queued',
          kind: 'resting',
          nextPhases: [],
          transitions: [],
        },
      ],
    },
  ],
};

function stubFactory() {
  server.use(
    http.get(`${TEST_BASE_URL}/auth/me`, () =>
      HttpResponse.json({ authenticated: true, authEnabled: true, user: { userId: 'user-1' } }),
    ),
    http.get(`${TEST_BASE_URL}/web/factory/projects`, () =>
      HttpResponse.json({ projects: [{ id: FACTORY_ID, name: 'Acme Factory', repositories: [] }] }),
    ),
    http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}`, () =>
      HttpResponse.json({ project: { id: FACTORY_ID, name: 'Acme Factory' } }),
    ),
    http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items`, () =>
      HttpResponse.json({ workItems: [] }),
    ),
    http.get(`${TEST_BASE_URL}/web/github/subscriptions`, () => HttpResponse.json({ subscriptions: [] })),
    http.get(`${TEST_BASE_URL}/web/user-sessions`, () => HttpResponse.json({ sessions: [] })),
    http.get(`${TEST_BASE_URL}/api/agent-controller/code/sessions/:resourceId/permissions`, () =>
      HttpResponse.json({}),
    ),
  );
}

function stubRepository() {
  server.use(
    http.get(`${TEST_BASE_URL}/web/factory/projects`, () =>
      HttpResponse.json({
        projects: [
          {
            id: FACTORY_ID,
            name: 'Acme Factory',
            repositories: [listedRepository('repo-1', 'acme/app', { branch: 'main' })],
          },
        ],
      }),
    ),
  );
}

function sidebarIsCollapsed() {
  return screen.getByRole('separator', { name: /^Resize sidebar/ }).getAttribute('aria-valuetext') === 'collapsed';
}

function mockMobileViewport() {
  vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
    matches: true,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

function PageA() {
  return (
    <main>
      <h1>Page A</h1>
      <Link to={`/factories/${FACTORY_ID}/b`}>go-b</Link>
      <Link to={`/factories/${FACTORY_ID}/user/new/draft-1`}>go-draft-1</Link>
    </main>
  );
}

function DraftPage() {
  return (
    <main>
      <h1>Draft</h1>
      <Link to={`/factories/${FACTORY_ID}/user/new/draft-2`}>go-draft-2</Link>
    </main>
  );
}

function PageB() {
  return (
    <main>
      <h1>Page B</h1>
    </main>
  );
}

function SlotsPage() {
  const slots = useSidebarHeaderSlots();
  return (
    <PageLayout variant="page" {...slots}>
      <h1>Slots page</h1>
    </PageLayout>
  );
}

// Its code never arrives, so the route stays on its loader.
const LoadingPage = lazyPage(() => new Promise(() => {}), <AppPageLoader />);

function renderApp(initialPath = `/factories/${FACTORY_ID}/a`) {
  const router = createMemoryRouter(
    [
      {
        path: '/factories/:factoryId',
        element: <AppLayout />,
        children: [
          { path: 'a', element: <PageA /> },
          { path: 'b', element: <PageB /> },
          { path: 'slots', element: <SlotsPage /> },
          { path: 'loading', element: <LoadingPage /> },
          { path: 'user/new/:draftSessionId', element: <DraftPage /> },
        ],
      },
    ],
    { initialEntries: [initialPath] },
  );
  return { router, ...renderWithProviders(<RouterProvider router={router} />) };
}

describe('AppLayout', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    takeCapturedInstallPrompt();
  });

  it('renders the sidebar once and swaps only the outlet between routes', async () => {
    stubFactory();
    renderApp();

    const sidebarBeforeNavigation = await screen.findByRole('complementary', { name: 'Main sidebar' });
    expect(screen.getByRole('heading', { name: 'Page A' })).toBeInTheDocument();
    expect(screen.getAllByRole('complementary', { name: 'Main sidebar' })).toHaveLength(1);

    await userEvent.click(screen.getByRole('link', { name: 'go-b' }));

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Page B' })).toBeInTheDocument());
    expect(screen.queryByRole('heading', { name: 'Page A' })).not.toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: 'Main sidebar' })).toBe(sidebarBeforeNavigation);
  });

  it('shows a startup problem as a banner above every page', async () => {
    stubFactory();
    server.use(
      http.get(`${TEST_BASE_URL}/web/status`, () =>
        HttpResponse.json({
          problems: [
            {
              code: 'secret_key_mismatch',
              title: 'Factory needs its encryption key',
              message: 'This deployment is using a different one than before.',
              fix: 'Set `FACTORY_CREDENTIAL_ENCRYPTION_KEY` and redeploy.',
              docsUrl: 'https://factory.mastra.ai/troubleshooting#stored-credentials-stop-working',
            },
          ],
        }),
      ),
    );
    renderApp();

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByRole('heading', { name: 'Factory needs its encryption key.' })).toBeInTheDocument();
    expect(within(alert).getByText('This deployment is using a different one than before.')).toBeInTheDocument();
    expect(within(alert).getByText('FACTORY_CREDENTIAL_ENCRYPTION_KEY').tagName).toBe('CODE');
    expect(within(alert).getByRole('button', { name: 'Copy FACTORY_CREDENTIAL_ENCRYPTION_KEY' })).toBeInTheDocument();
    expect(within(alert).getByRole('link', { name: 'Read the docs' })).toHaveAttribute(
      'href',
      'https://factory.mastra.ai/troubleshooting#stored-credentials-stop-working',
    );
    // Nothing to retry: only a redeploy fixes it, so the copy button is the only control.
    expect(within(alert).getAllByRole('button')).toHaveLength(1);
    // Pages and the sidebar still render under the banner, so settings stay reachable.
    expect(screen.getByRole('heading', { name: 'Page A' })).toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: 'Main sidebar' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('link', { name: 'go-b' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Page B' })).toBeInTheDocument());
    expect(screen.getByRole('alert')).toBe(alert);
  });

  it('still shows the startup problem when the first status check fails', async () => {
    stubFactory();
    let calls = 0;
    server.use(
      http.get(`${TEST_BASE_URL}/web/status`, () => {
        calls += 1;
        if (calls === 1) return HttpResponse.json({ error: 'internal' }, { status: 500 });
        return HttpResponse.json({
          problems: [{ code: 'secret_key_mismatch', title: 'Factory needs its encryption key', message: 'm' }],
        });
      }),
    );
    renderApp();

    expect(
      await screen.findByRole('heading', { name: 'Factory needs its encryption key.' }, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(calls).toBe(2);
  });

  it('shows the page as usual when the server has no status endpoint', async () => {
    stubFactory();
    server.use(
      http.get(`${TEST_BASE_URL}/web/status`, () => HttpResponse.json({ error: 'not_found' }, { status: 404 })),
    );
    renderApp();

    expect(await screen.findByRole('heading', { name: 'Page A' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows the startup problem once the tab regains focus after a redeploy with a bad key', async () => {
    stubFactory();
    let problems: unknown[] = [];
    server.use(http.get(`${TEST_BASE_URL}/web/status`, () => HttpResponse.json({ problems })));
    renderApp();
    expect(await screen.findByRole('heading', { name: 'Page A' })).toBeInTheDocument();

    problems = [
      {
        code: 'secret_key_mismatch',
        title: 'Factory needs its encryption key',
        message: 'This deployment is using a different one than before.',
      },
    ];
    try {
      focusManager.setFocused(false);
      focusManager.setFocused(true);

      expect(await screen.findByRole('heading', { name: 'Factory needs its encryption key.' })).toBeInTheDocument();
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it('shows one sidebar toggle: in the sidebar header while open, in the page header once collapsed', async () => {
    stubFactory();
    renderApp(`/factories/${FACTORY_ID}/slots`);

    const sidebar = await screen.findByRole('complementary', { name: 'Main sidebar' });
    await screen.findByRole('heading', { name: 'Slots page' });
    const [openToggle, ...extraWhileOpen] = screen.getAllByRole('button', { name: 'Toggle sidebar' });
    expect(extraWhileOpen).toHaveLength(0);
    expect(sidebar).toContainElement(openToggle);
    expect(openToggle).toHaveAttribute('aria-expanded', 'true');

    await userEvent.click(openToggle);

    await waitFor(() => expect(within(sidebar).queryByRole('button', { name: 'Toggle sidebar' })).toBeNull());
    const [collapsedToggle, ...extraWhileCollapsed] = screen.getAllByRole('button', { name: 'Toggle sidebar' });
    expect(extraWhileCollapsed).toHaveLength(0);
    expect(collapsedToggle).toHaveAttribute('aria-expanded', 'false');
  });

  it('opens a fresh draft from the sidebar New session button on every click', async () => {
    stubFactory();
    stubRepository();
    const { router } = renderApp();
    const draftPath = new RegExp(`^/factories/${FACTORY_ID}/user/new/[0-9a-f-]{36}$`);

    const sidebar = await screen.findByRole('complementary', { name: 'Main sidebar' });
    await userEvent.click(await within(sidebar).findByRole('button', { name: 'New session' }));

    await screen.findByRole('heading', { name: 'Draft' });
    const firstDraftPath = router.state.location.pathname;
    expect(firstDraftPath).toMatch(draftPath);

    await userEvent.click(within(sidebar).getByRole('button', { name: 'New session' }));

    await waitFor(() => expect(router.state.location.pathname).not.toBe(firstDraftPath));
    expect(router.state.location.pathname).toMatch(draftPath);
  });

  it('closes the mobile drawer once New session opens a draft', async () => {
    mockMobileViewport();
    stubFactory();
    stubRepository();
    const { router } = renderApp(`/factories/${FACTORY_ID}/slots`);

    await userEvent.click(await screen.findByRole('button', { name: 'Open navigation menu' }));
    const drawer = await screen.findByRole('dialog', { name: 'Navigation' });
    await userEvent.click(await within(drawer).findByRole('button', { name: 'New session' }));

    await waitFor(() => expect(router.state.location.pathname).toMatch(`/factories/${FACTORY_ID}/user/new/`));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Navigation' })).not.toBeInTheDocument());
  });

  it('keeps the mobile drawer trigger in the header while a page is still loading', async () => {
    mockMobileViewport();
    stubFactory();
    renderApp(`/factories/${FACTORY_ID}/loading`);

    expect(await screen.findByLabelText('Loading page')).toBeInTheDocument();
    const header = screen.getByRole('banner');
    await userEvent.click(within(header).getByRole('button', { name: 'Open navigation menu' }));
    expect(await screen.findByRole('dialog', { name: 'Navigation' })).toBeInTheDocument();
  });

  it('toggles the sidebar with [ but not on key repeat or while typing in a field', async () => {
    stubFactory();
    renderApp(`/factories/${FACTORY_ID}/slots`);

    await screen.findByRole('heading', { name: 'Slots page' });
    expect(sidebarIsCollapsed()).toBe(false);

    await userEvent.keyboard('[[');
    await waitFor(() => expect(sidebarIsCollapsed()).toBe(true));

    fireEvent.keyDown(document.body, { key: '[', repeat: true });
    expect(sidebarIsCollapsed()).toBe(true);

    await userEvent.keyboard('[[');
    await waitFor(() => expect(sidebarIsCollapsed()).toBe(false));

    const field = document.createElement('input');
    document.body.append(field);
    await userEvent.type(field, '[[');
    expect(field).toHaveValue('[');
    expect(sidebarIsCollapsed()).toBe(false);
    field.remove();
  });

  it('gives the page the whole window while the sidebar is collapsed', async () => {
    stubFactory();
    renderApp(`/factories/${FACTORY_ID}/slots`);
    const mainCard = () => document.querySelector('[data-slot="main-card"]');
    const shellBody = () => document.querySelector('[data-slot="app-shell-body"]');

    await screen.findByRole('heading', { name: 'Slots page' });
    expect(mainCard()).toHaveClass('lg:rounded-studio-frame');
    expect(shellBody()).toHaveClass('lg:py-2');

    await userEvent.keyboard('[[');
    await waitFor(() => expect(mainCard()).not.toHaveClass('lg:rounded-studio-frame'));
    expect(shellBody()).not.toHaveClass('lg:py-2');

    await userEvent.keyboard('[[');
    await waitFor(() => expect(mainCard()).toHaveClass('lg:rounded-studio-frame'));
    expect(shellBody()).toHaveClass('lg:py-2');
  });

  it('keeps the shell mounted when switching between draft sessions', async () => {
    stubFactory();
    renderApp();

    const sidebar = await screen.findByRole('complementary', { name: 'Main sidebar' });
    await userEvent.click(screen.getByRole('link', { name: 'go-draft-1' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Draft' })).toBeInTheDocument());
    await userEvent.click(screen.getByRole('link', { name: 'go-draft-2' }));

    await waitFor(() => expect(screen.getByRole('link', { name: 'go-draft-2' })).toBeInTheDocument());
    expect(screen.getByRole('complementary', { name: 'Main sidebar' })).toBe(sidebar);
  });

  it('puts the PWA install banner in its own row above the shell instead of over the page', async () => {
    stubFactory();
    const { container } = renderApp();
    await screen.findByRole('heading', { name: 'Page A' });

    const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      prompt: vi.fn(() => Promise.resolve()),
      userChoice: Promise.resolve({ outcome: 'accepted', platform: 'web' }),
    });
    act(() => void window.dispatchEvent(event));

    const banner = await screen.findByRole('region', { name: 'Install app' });
    expect(banner).not.toHaveClass('fixed');
    expect(banner).not.toHaveClass('absolute');
    const shell = container.querySelector('[data-slot="app-shell"]')!;
    expect(banner.compareDocumentPosition(shell) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(banner).getByRole('button', { name: 'Install' })).toHaveAttribute('data-variant', 'primary');
  });

  it('keeps an install prompt that fired before the shell mounted', async () => {
    // main.tsx starts capturing at app start; Chromium may fire the prompt
    // during sign-in, onboarding or route loaders, before AppLayout renders.
    captureInstallPrompt();
    const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      prompt: vi.fn(() => Promise.resolve()),
      userChoice: Promise.resolve({ outcome: 'accepted', platform: 'web' }),
    });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);

    stubFactory();
    renderApp();
    await screen.findByRole('heading', { name: 'Page A' });

    const banner = await screen.findByRole('region', { name: 'Install app' });
    await userEvent.click(within(banner).getByRole('button', { name: 'Install' }));
    expect(event.prompt).toHaveBeenCalledTimes(1);
  });

  it('boots into the shell, not a full-screen loader: sidebar frame and nav skeletons while sign-in is checked', async () => {
    stubFactory();
    let answer = () => {};
    const answered = new Promise<void>(resolve => {
      answer = resolve;
    });
    server.use(
      http.get(`${TEST_BASE_URL}/auth/me`, async () => {
        await answered;
        return HttpResponse.json({ authenticated: true, authEnabled: true, user: { userId: 'user-1' } });
      }),
    );
    const router = createMemoryRouter(createAppRoutes(), { initialEntries: [`/factories/${FACTORY_ID}/slots`] });
    renderWithProviders(<RouterProvider router={router} />);

    const bootSidebar = await screen.findByRole('complementary', { name: 'Sidebar' });
    expect(within(bootSidebar).getByRole('status', { name: 'Loading Factory' })).toBeInTheDocument();
    expect(within(bootSidebar).getByText('Boards')).toBeInTheDocument();
    expect(document.querySelector('[data-slot="main-card"]')).toBeInTheDocument();

    answer();
    expect(await screen.findByRole('complementary', { name: 'Main sidebar' })).toBeInTheDocument();
    expect(screen.queryByRole('complementary', { name: 'Sidebar' })).not.toBeInTheDocument();
  });

  it('boots with the sidebar the app will open with, so a collapsed sidebar stays collapsed', () => {
    window.localStorage.setItem('mastracode-web:sidebar:state', 'collapsed');
    renderWithProviders(
      <MemoryRouter initialEntries={[`/factories/${FACTORY_ID}/work`]}>
        <FactoryBootShell />
      </MemoryRouter>,
    );

    expect(sidebarIsCollapsed()).toBe(true);
  });

  it('boots a settings route into the settings nav, not the main nav it would swap out', () => {
    renderWithProviders(
      <MemoryRouter initialEntries={[`/factories/${FACTORY_ID}/settings/models`]}>
        <FactoryBootShell />
      </MemoryRouter>,
    );

    const sidebar = screen.getByRole('complementary', { name: 'Sidebar' });
    expect(within(sidebar).getByRole('button', { name: 'Back to app' })).toBeInTheDocument();
    expect(within(sidebar).getByRole('link', { name: 'Models' })).toHaveAttribute('aria-current', 'page');
    expect(within(sidebar).queryByText('Boards')).not.toBeInTheDocument();
  });

  it('boots the main nav as the Factory last showed it: its name, boards by name, New session, New board and account', () => {
    window.localStorage.setItem(`factory:${FACTORY_ID}:nav:name`, JSON.stringify('Acme Factory'));
    window.localStorage.setItem(
      `factory:${FACTORY_ID}:nav:boards`,
      JSON.stringify([
        { id: 'board-1', title: 'Roadmap' },
        { id: 'board-2', title: 'Bugs' },
      ]),
    );
    window.localStorage.setItem(`factory:${FACTORY_ID}:nav:canCreateBoard`, 'true');
    window.localStorage.setItem(`factory:${FACTORY_ID}:nav:hasRepositories`, 'true');
    window.localStorage.setItem('factory:nav:account', JSON.stringify({ name: 'Ada Lovelace' }));
    renderWithProviders(
      <MemoryRouter initialEntries={[`/factories/${FACTORY_ID}/work`]}>
        <FactoryBootShell />
      </MemoryRouter>,
    );

    const sidebar = screen.getByRole('complementary', { name: 'Sidebar' });
    expect(within(sidebar).getByText('Acme Factory')).toBeInTheDocument();
    expect(within(sidebar).getByRole('button', { name: 'New session' })).toBeInTheDocument();
    expect(within(sidebar).getByRole('link', { name: 'Roadmap' })).toBeInTheDocument();
    expect(within(sidebar).getByRole('link', { name: 'Bugs' })).toBeInTheDocument();
    expect(within(sidebar).getByRole('link', { name: 'New board' })).toBeInTheDocument();
    expect(within(sidebar).getByRole('link', { name: 'Board settings' })).toBeInTheDocument();
    expect(within(sidebar).getByRole('link', { name: 'Settings for Ada Lovelace' })).toBeInTheDocument();
    // Everything was remembered, so nothing waits behind a skeleton.
    expect(within(sidebar).queryByRole('status', { name: 'Loading boards' })).not.toBeInTheDocument();
    expect(within(sidebar).queryByRole('status', { name: 'Loading board actions' })).not.toBeInTheDocument();
    expect(within(sidebar).queryByRole('status', { name: 'Checking sign-in' })).not.toBeInTheDocument();
  });

  it('boots a first visit with the static nav for real and skeleton rows only where data goes', () => {
    renderWithProviders(
      <MemoryRouter initialEntries={[`/factories/${FACTORY_ID}/work`]}>
        <FactoryBootShell />
      </MemoryRouter>,
    );

    const sidebar = screen.getByRole('complementary', { name: 'Sidebar' });
    expect(within(sidebar).getByText('Boards')).toBeInTheDocument();
    expect(within(sidebar).getByRole('status', { name: 'Loading boards' })).toBeInTheDocument();
    expect(within(sidebar).getByRole('status', { name: 'Loading board actions' })).toBeInTheDocument();
    expect(within(sidebar).getByRole('status', { name: 'Checking sign-in' })).toBeInTheDocument();
    expect(within(sidebar).queryByRole('button', { name: 'New session' })).not.toBeInTheDocument();
  });

  it('remembers the board names the sidebar listed, so the next boot lists them at once', async () => {
    stubFactory();
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/boards`, () => HttpResponse.json(roadmapCatalog)),
    );
    renderApp();

    await waitFor(() =>
      expect(JSON.parse(window.localStorage.getItem(`factory:${FACTORY_ID}:nav:boards`) ?? 'null')).toEqual([
        { id: 'board-1', title: 'Roadmap' },
      ]),
    );
  });
});
