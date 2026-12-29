import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { describe, expect, it } from 'vitest';

import { builtinBoardCatalog, releaseBoard } from '../../../e2e/ui/board-catalog';
import { server } from '../../../e2e/ui/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '../../../e2e/ui/render';
import { createAppRoutes } from '../router';
import { FACTORY_ID, stubWorkBoard } from './workBoardStubs';
import {
  closePropertiesMenus,
  openPropertiesMenu,
  openPropertySubmenu,
  togglePropertyOption,
} from '../../../e2e/ui/properties-menu';
import { stageToggle } from './boardLayoutQueries';

describe('Factory board saved views', () => {
  it('switches All cards between list and board and starts a new view with that layout', async () => {
    stubWorkBoard();
    const router = createMemoryRouter(createAppRoutes(), { initialEntries: [`/factories/${FACTORY_ID}/work`] });
    renderWithProviders(<RouterProvider router={router} />);
    const user = userEvent.setup();

    const views = await screen.findByRole('group', { name: 'Board views' });
    expect(within(views).getByRole('button', { name: 'All cards' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('radio', { name: 'List' })).toBeChecked();

    await user.click(screen.getByRole('radio', { name: 'Board' }));
    expect(await screen.findByRole('group', { name: 'Board columns' })).toBeInTheDocument();
    expect(router.state.location.search).toBe('?layout=board');

    await user.click(screen.getByRole('button', { name: 'New view' }));
    expect(await screen.findByRole('radio', { name: 'Board' })).toBeChecked();
  });

  it('saves filters, sort and layout as a view that survives a reload', async () => {
    stubWorkBoard();
    const first = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/work?label=later&sort=created-newest`],
    });
    const firstView = renderWithProviders(<RouterProvider router={first} />);
    const user = userEvent.setup();
    const triageBeforeView = await screen.findByTestId('board-column-triage');
    await within(triageBeforeView).findByText('Created later');

    await user.click(screen.getByRole('button', { name: 'New view' }));
    await screen.findByRole('group', { name: /^Edit view/ });
    await within(triageBeforeView).findByText('Moved recently');
    await togglePropertyOption(user, 'Board properties', 'Label', 'later');
    await waitFor(() => expect(within(triageBeforeView).queryByText('Moved recently')).not.toBeInTheDocument());
    await user.click(screen.getByRole('radio', { name: 'Board' }));
    await user.click(screen.getByRole('button', { name: 'Save view' }));

    await screen.findByRole('button', { name: 'Untitled view', pressed: true });
    expect(screen.queryByRole('group', { name: /^Edit view/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save view' })).not.toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Board columns' })).toBeInTheDocument();
    const viewId = new URLSearchParams(first.state.location.search).get('view');
    expect(viewId).toBeTruthy();
    firstView.unmount();

    const second = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/work?view=${viewId}`],
    });
    renderWithProviders(<RouterProvider router={second} />);
    const triage = await screen.findByTestId('board-column-triage');
    await within(triage).findByText('Created later');
    expect(within(triage).queryByText('Moved recently')).not.toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Board columns' })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: /^Edit view/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'All cards' }));
    await within(await screen.findByTestId('board-column-triage')).findByText('Moved recently');
    expect(screen.queryByRole('group', { name: 'Board columns' })).not.toBeInTheDocument();
  });

  it('resets a saved view to default as an unsaved edit and discards it', async () => {
    stubWorkBoard();
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/work?label=later`],
    });
    renderWithProviders(<RouterProvider router={router} />);
    const user = userEvent.setup();
    const triage = await screen.findByTestId('board-column-triage');
    await within(triage).findByText('Created later');
    await user.click(screen.getByRole('button', { name: 'New view' }));
    await screen.findByRole('group', { name: /^Edit view/ });
    await togglePropertyOption(user, 'Board properties', 'Label', 'later');
    await user.click(screen.getByRole('button', { name: 'Save view' }));
    await screen.findByRole('button', { name: 'Untitled view', pressed: true });
    expect(screen.queryByRole('button', { name: 'Save view' })).not.toBeInTheDocument();
    const selectedView = screen.getByRole('button', { name: 'Untitled view', pressed: true });

    await openPropertiesMenu(user, 'Board properties');
    await user.click(screen.getByRole('menuitem', { name: 'Reset to default' }));
    await closePropertiesMenus(user);
    await within(triage).findByText('Moved recently');
    expect(await screen.findByRole('button', { name: 'Save changes' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Untitled view', pressed: true })).toBe(selectedView);
    await user.click(screen.getByRole('button', { name: 'Reset' }));

    await waitFor(() => expect(within(triage).queryByText('Moved recently')).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument();
    expect(new URLSearchParams(router.state.location.search).get('label')).toBe('later');
  });

  it('saves the board filters and sort in use as a new view', async () => {
    stubWorkBoard();
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/work?label=later&sort=created-newest`],
    });
    renderWithProviders(<RouterProvider router={router} />);
    const user = userEvent.setup();
    await within(await screen.findByTestId('board-column-triage')).findByText('Created later');

    await openPropertiesMenu(user, 'Board properties');
    await user.click(screen.getByRole('menuitem', { name: 'Save as view' }));
    await screen.findByRole('group', { name: /^Edit view/ });
    await openPropertiesMenu(user, 'Board properties');
    expect(screen.getByRole('menuitem', { name: /^Label\s*later$/ })).toBeInTheDocument();
    await closePropertiesMenus(user);
    await user.click(screen.getByRole('button', { name: 'Save view' }));

    await screen.findByRole('button', { name: 'Untitled view', pressed: true });
    await openPropertySubmenu(user, 'Board properties', 'Sort');
    expect(screen.queryByRole('menuitem', { name: 'Save as view' })).not.toBeInTheDocument();
    expect(await screen.findByRole('menuitemradio', { name: 'Newest on board' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await closePropertiesMenus(user);
  });

  it('searches within a saved view without changing its filters or entering the editor', async () => {
    stubWorkBoard();
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/:id/boards`, () =>
        HttpResponse.json({ boards: [...builtinBoardCatalog.boards, releaseBoard] }),
      ),
    );
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/work?label=later`],
    });
    renderWithProviders(<RouterProvider router={router} />);
    const user = userEvent.setup();
    const triage = await screen.findByTestId('board-column-triage');
    await within(triage).findByText('Created later');
    await openPropertiesMenu(user, 'Board properties');
    await user.click(screen.getByRole('menuitem', { name: 'Save as view' }));
    await user.click(screen.getByRole('button', { name: 'Save view' }));
    const selectedView = screen.getByRole('button', { name: 'Untitled view', pressed: true });
    await user.click(screen.getByRole('button', { name: 'Search cards' }));
    const search = screen.getByRole('searchbox', { name: 'Search cards' });

    await user.type(search, 'later');
    expect(within(triage).getByText('Created later')).toBeInTheDocument();
    expect(search).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Untitled view', pressed: true })).toBe(selectedView);
    expect(screen.queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: /^Edit view/ })).not.toBeInTheDocument();

    await user.clear(search);
    await user.type(search, 'Moved');
    // The server searches once typing pauses.
    await waitFor(() => expect(within(triage).queryByText('Created later')).not.toBeInTheDocument());
    expect(within(triage).queryByText('Moved recently')).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(search).toHaveValue('');
    expect(within(triage).getByText('Created later')).toBeInTheDocument();

    await user.type(search, 'Moved');
    const boards = screen.getByRole('region', { name: 'Boards' });
    await user.click(within(boards).getByRole('link', { name: 'Release Preview' }));
    await screen.findByTestId('board-column-queued');
    await user.click(within(boards).getByRole('link', { name: 'Work' }));
    await within(await screen.findByTestId('board-column-triage')).findByText('Created later');
    expect(screen.getByRole('button', { name: 'Search cards' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Untitled view', pressed: true })).toBeInTheDocument();
  });

  it('clears a temporary search when switching views', async () => {
    stubWorkBoard();
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/work`],
    });
    renderWithProviders(<RouterProvider router={router} />);
    const user = userEvent.setup();
    const triage = await screen.findByTestId('board-column-triage');
    await within(triage).findByText('Moved recently');
    await user.click(screen.getByRole('button', { name: 'New view' }));
    await user.click(screen.getByRole('button', { name: 'Save view' }));
    await user.click(screen.getByRole('button', { name: 'Search cards' }));
    await user.type(screen.getByRole('searchbox', { name: 'Search cards' }), 'Created');
    await waitFor(() => expect(within(triage).queryByText('Moved recently')).not.toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: 'All cards' }));
    expect(screen.getByRole('button', { name: 'Search cards' })).toBeInTheDocument();
    expect(within(triage).getByText('Moved recently')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Search cards' }));
    await user.type(screen.getByRole('searchbox', { name: 'Search cards' }), 'missing');
    await waitFor(() => expect(within(triage).queryByText('Created later')).not.toBeInTheDocument());
    await openPropertiesMenu(user, 'Board properties');
    expect(screen.queryByRole('menuitem', { name: 'Save as view' })).not.toBeInTheDocument();
    await closePropertiesMenus(user);
    await user.click(screen.getByRole('button', { name: 'Untitled view' }));
    expect(screen.getByRole('button', { name: 'Search cards' })).toBeInTheDocument();
    expect(within(triage).getByText('Created later')).toBeInTheDocument();
  });
});

function readStage(body: unknown): string {
  if (typeof body === 'object' && body !== null && 'stage' in body && typeof body.stage === 'string') {
    return body.stage;
  }
  throw new Error('Expected a transition body with a stage');
}

function createDataTransfer() {
  const values = new Map<string, string>();
  const types: string[] = [];
  return {
    types,
    effectAllowed: 'uninitialized',
    dropEffect: 'none',
    setData(type: string, value: string) {
      values.set(type, value);
      if (!types.includes(type)) types.push(type);
    },
    getData(type: string) {
      return values.get(type) ?? '';
    },
  };
}

describe('Factory board list layout', () => {
  const openListBoard = async () => {
    stubWorkBoard();
    const transitions: { itemId: string; stage: string }[] = [];
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items/:itemId/session-repository`, () =>
        HttpResponse.json({ status: 'unlinked', hint: 'No repository in this board stub.' }),
      ),
      http.post(
        `${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items/:itemId/transition`,
        async ({ params, request }) => {
          const body: unknown = await request.json();
          const stage = readStage(body);
          transitions.push({ itemId: String(params.itemId), stage });
          return HttpResponse.json({
            result: {
              status: 'accepted',
              transitionId: 'transition-1',
              itemId: params.itemId,
              revision: 2,
              stage,
              decisions: [],
            },
          });
        },
      ),
    );
    const router = createMemoryRouter(createAppRoutes(), { initialEntries: [`/factories/${FACTORY_ID}/work`] });
    renderWithProviders(<RouterProvider router={router} />);
    const triage = await screen.findByTestId('board-column-triage');
    const title = await within(triage).findByText('Moved recently');
    const row = title.closest<HTMLElement>('[data-testid="work-item-card"]');
    if (!row) throw new Error('Expected the title inside its list row');
    return { row, router, transitions };
  };

  it('opens the card from a click anywhere on its row', async () => {
    const { row, router } = await openListBoard();
    const user = userEvent.setup();

    await user.click(row);

    await waitFor(() =>
      expect(router.state.location.pathname).toMatch(
        new RegExp(`^/factories/${FACTORY_ID}/cards/recent-card/new/[0-9a-f-]{36}$`),
      ),
    );
  });

  it('moves a row into another stage when it is dropped on a collapsed group', async () => {
    const { row, transitions } = await openListBoard();
    const user = userEvent.setup();
    const planning = screen.getByTestId('board-column-planning');
    await user.click(stageToggle('Planning', planning));
    expect(stageToggle('Planning', planning)).toHaveAttribute('aria-expanded', 'false');
    const dataTransfer = createDataTransfer();

    fireEvent.dragStart(row, { dataTransfer });
    fireEvent.dragOver(planning, { dataTransfer });
    expect(dataTransfer.dropEffect).toBe('move');
    fireEvent.drop(planning, { dataTransfer });

    await waitFor(() => expect(transitions).toEqual([{ itemId: 'recent-card', stage: 'planning' }]));
  });

  it('offers the card actions on right-click without opening the card', async () => {
    const { row, router, transitions } = await openListBoard();
    const user = userEvent.setup();

    fireEvent.contextMenu(row);
    await user.click(await screen.findByRole('menuitem', { name: 'Mark done' }));

    await waitFor(() => expect(transitions).toEqual([{ itemId: 'recent-card', stage: 'done' }]));
    expect(router.state.location.pathname).toBe(`/factories/${FACTORY_ID}/work`);
  });

  it('starts a new view with the active view layout', async () => {
    await openListBoard();
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: 'New view' }));

    expect(await screen.findByRole('radio', { name: 'List' })).toBeChecked();
    expect(screen.queryByRole('group', { name: 'Board columns' })).not.toBeInTheDocument();
  });
});
