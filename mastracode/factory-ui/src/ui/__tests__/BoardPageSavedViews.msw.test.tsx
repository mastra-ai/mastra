import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { builtinBoardCatalog, releaseBoard } from '../../../e2e/ui/board-catalog';
import { server } from '../../../e2e/ui/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '../../../e2e/ui/render';
import { createAppRoutes } from '../router';
import { FACTORY_ID, stubWorkBoard } from './workBoardStubs';
import { openPropertiesMenu, pickPropertyOption, togglePropertyOption } from '../../../e2e/ui/properties-menu';
import {
  nameView,
  openView,
  pickLayout,
  pickViewAction,
  saveKanbanView,
  stageToggle,
  viewTrigger,
} from './boardLayoutQueries';

describe('Factory board saved views', () => {
  it('switches All cards between list and board and saves a new view with that layout', async () => {
    stubWorkBoard();
    const router = createMemoryRouter(createAppRoutes(), { initialEntries: [`/factories/${FACTORY_ID}/work`] });
    renderWithProviders(<RouterProvider router={router} />);
    const user = userEvent.setup();

    expect(await screen.findByRole('button', { name: 'View: All cards' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Layout: List' })).toBeInTheDocument();

    await pickLayout(user, 'Board');
    expect(await screen.findByRole('group', { name: 'Board columns' })).toBeInTheDocument();
    expect(router.state.location.search).toBe('?layout=board');

    await user.click(viewTrigger('All cards'));
    await user.click(await screen.findByRole('menuitem', { name: /^New view/ }));
    await nameView(user, 'Columns');
    expect(await screen.findByRole('button', { name: 'View: Columns' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Layout: Board' })).toBeInTheDocument();
  });

  it('saves filters, sort and layout as a view that survives a reload, and leaves All cards unfiltered', async () => {
    stubWorkBoard();
    const first = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/work?label=later&sort=created-newest&layout=board`],
    });
    const firstView = renderWithProviders(<RouterProvider router={first} />);
    const user = userEvent.setup();
    await within(await screen.findByTestId('board-column-triage')).findByText('Created later');

    await user.click(screen.getByRole('button', { name: 'Save' }));
    const field = await screen.findByRole('textbox', { name: 'View name' });
    expect(field).toHaveValue('later');
    await nameView(user);

    expect(await screen.findByRole('button', { name: 'View: later' })).toBeInTheDocument();
    // The view's own filter and sort are not repeated as chips.
    expect(screen.getByRole('button', { name: 'Filter, 1 in this view' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Remove / })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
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

    await openView(user, 'All cards');
    await within(await screen.findByTestId('board-column-triage')).findByText('Moved recently');
    expect(screen.queryByRole('group', { name: 'Board columns' })).not.toBeInTheDocument();
  });

  it('shows All cards with the layout it goes back to while a saved view is open', async () => {
    stubWorkBoard();
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/work?layout=board`],
    });
    renderWithProviders(<RouterProvider router={router} />);
    const user = userEvent.setup();
    await screen.findByRole('group', { name: 'Board columns' });
    await saveKanbanView(user);

    await user.click(viewTrigger('Kanban'));
    const icon = async (view: RegExp) =>
      (await screen.findByRole('menuitemradio', { name: view }))
        .querySelector('svg')
        ?.innerHTML.replaceAll(/_r_\w+_/g, '');
    expect(await icon(/^All cards/)).toBe(await icon(/^Kanban/));
    await user.click(screen.getByRole('menuitemradio', { name: 'All cards' }));
    expect(await screen.findByRole('button', { name: 'Layout: Board' })).toBeInTheDocument();
  });

  it('hints at what each view shows, and only counts the filters of a view with many', async () => {
    stubWorkBoard();
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/work?label=later&label=bug&sort=created-newest`],
    });
    renderWithProviders(<RouterProvider router={router} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Save' }));
    await nameView(user, 'Small');
    await user.click(await screen.findByRole('button', { name: 'View: Small' }));
    expect(await screen.findByRole('menuitemradio', { name: /^Small/ })).toHaveTextContent(
      /^Smalllater \+1Newest on board$/,
    );
    await user.keyboard('{Escape}');

    await togglePropertyOption(user, 'Filter, 1 in this view', 'Trust', 'From outside');
    await togglePropertyOption(user, 'Filter, 1 in this view', 'Pull request', 'Has a pull request');
    await user.click(await screen.findByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('menuitem', { name: /^Save as a new view/ }));
    await nameView(user, 'Big');
    await user.click(await screen.findByRole('button', { name: 'View: Big' }));
    expect(await screen.findByRole('menuitemradio', { name: /^Big/ })).toHaveTextContent(
      /^Big3 filtersNewest on board$/,
    );
  });

  it('goes back to every card after saving the filters of All cards', async () => {
    stubWorkBoard();
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/work?label=later`],
    });
    renderWithProviders(<RouterProvider router={router} />);
    const user = userEvent.setup();
    const triage = await screen.findByTestId('board-column-triage');
    await within(triage).findByText('Created later');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await nameView(user, 'Later');
    await screen.findByRole('button', { name: 'View: Later' });

    await openView(user, 'All cards');

    expect(await within(triage).findByText('Moved recently')).toBeInTheDocument();
    expect(router.state.location.search).toBe('');
  });

  it('drops a view that is not named, keeping the filters', async () => {
    stubWorkBoard();
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/work?label=later`],
    });
    renderWithProviders(<RouterProvider router={router} />);
    const user = userEvent.setup();
    await within(await screen.findByTestId('board-column-triage')).findByText('Created later');

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByRole('textbox', { name: 'View name' });
    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'View name' })).not.toBeInTheDocument());
    expect(viewTrigger('All cards')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove Label: later' })).toBeInTheDocument();
    expect(router.state.location.search).toBe('?label=later');
  });

  it('says so and keeps the name when the browser cannot store a view', async () => {
    stubWorkBoard();
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/work?label=later`],
    });
    renderWithProviders(<RouterProvider router={router} />);
    const user = userEvent.setup();
    await within(await screen.findByTestId('board-column-triage')).findByText('Created later');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage full', 'QuotaExceededError');
    });
    onTestFinished(() => write.mockRestore());
    await nameView(user, 'Later');

    expect(await screen.findByRole('alert')).toHaveTextContent('couldn’t save the view');
    expect(screen.getByRole('textbox', { name: 'View name' })).toHaveValue('Later');
    expect(viewTrigger('All cards')).toBeInTheDocument();

    write.mockRestore();
    await user.type(screen.getByRole('textbox', { name: 'View name' }), '{Enter}');
    expect(await screen.findByRole('button', { name: 'View: Later' })).toBeInTheDocument();
  });

  describe('when an open view is changed', () => {
    const openChangedView = async () => {
      stubWorkBoard();
      const router = createMemoryRouter(createAppRoutes(), {
        initialEntries: [`/factories/${FACTORY_ID}/work?label=later`],
      });
      renderWithProviders(<RouterProvider router={router} />);
      const user = userEvent.setup();
      const triage = await screen.findByTestId('board-column-triage');
      await within(triage).findByText('Created later');
      await user.click(screen.getByRole('button', { name: 'Save' }));
      await nameView(user, 'Later');
      await screen.findByRole('button', { name: 'View: Later' });
      await pickPropertyOption(user, 'Layout', 'Sort', 'Newest on board');
      return { user, triage };
    };

    it('shows only what was added to it, and undoes it', async () => {
      const { user } = await openChangedView();
      expect(screen.getByRole('button', { name: 'Filter, 1 in this view' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Remove Sort: Newest on board' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Remove Label/ })).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Save' }));
      await user.click(await screen.findByRole('menuitem', { name: /^Undo changes/ }));

      await waitFor(() => expect(screen.queryByRole('button', { name: /^Remove / })).not.toBeInTheDocument());
      expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
      expect(viewTrigger('Later')).toBeInTheDocument();
    });

    it('updates it in place', async () => {
      const { user } = await openChangedView();
      await user.click(screen.getByRole('button', { name: 'Save' }));
      await user.click(await screen.findByRole('menuitem', { name: /^Update this view/ }));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument());

      await openView(user, 'All cards');
      await user.click(viewTrigger('All cards'));
      expect(
        await screen.findByRole('menuitemradio', { name: /^Later\s*later\s*Newest on board$/ }),
      ).toBeInTheDocument();
    });

    it('saves a copy and leaves the first one as it was', async () => {
      const { user } = await openChangedView();
      await user.click(screen.getByRole('button', { name: 'Save' }));
      await user.click(await screen.findByRole('menuitem', { name: /^Save as a new view/ }));
      await nameView(user, 'Newest later');
      await screen.findByRole('button', { name: 'View: Newest later' });

      await user.click(viewTrigger('Newest later'));
      expect(await screen.findByRole('menuitemradio', { name: /^Later\s*later$/ })).toBeInTheDocument();
      expect(screen.getByRole('menuitemradio', { name: /^Newest later\s*later\s*Newest on board$/ })).toBeChecked();
    });

    it('keeps the changes when the copy is not named after all', async () => {
      const { user } = await openChangedView();
      await user.click(screen.getByRole('button', { name: 'Save' }));
      await user.click(await screen.findByRole('menuitem', { name: /^Save as a new view/ }));
      await screen.findByRole('textbox', { name: 'View name' });
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('textbox', { name: 'View name' })).not.toBeInTheDocument());
      expect(viewTrigger('Later')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Remove Sort: Newest on board' })).toBeInTheDocument();
    });

    it('offers to save once its own filter is taken off', async () => {
      const { user, triage } = await openChangedView();
      await user.click(screen.getByRole('button', { name: 'Remove Sort: Newest on board' }));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument());

      await openPropertiesMenu(user, 'Filter');
      await user.click(screen.getByRole('menuitem', { name: 'Clear filters' }));

      expect(await within(triage).findByText('Moved recently')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Filter' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
    });
  });

  it('renames, duplicates and deletes a view from the menu without opening it', async () => {
    stubWorkBoard();
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/work?label=later`],
    });
    renderWithProviders(<RouterProvider router={router} />);
    const user = userEvent.setup();
    await within(await screen.findByTestId('board-column-triage')).findByText('Created later');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await nameView(user, 'Later');
    await screen.findByRole('button', { name: 'View: Later' });
    await openView(user, 'All cards');
    await screen.findByRole('button', { name: 'View: All cards' });

    await pickViewAction(user, 'Later', 'Rename');
    await nameView(user, 'After');
    expect(viewTrigger('All cards')).toBeInTheDocument();

    await pickViewAction(user, 'After', 'Duplicate');
    expect(await screen.findByRole('button', { name: 'View: After copy' })).toBeInTheDocument();

    await pickViewAction(user, 'After copy', 'Delete');
    expect(await screen.findByRole('button', { name: 'View: All cards' })).toBeInTheDocument();
    await user.click(viewTrigger('All cards'));
    expect((await screen.findAllByRole('menuitemradio')).map(item => item.textContent)).toEqual([
      'All cards',
      'Afterlater',
    ]);
  });

  it('stops renaming a view that another tab deletes, without saving a new one', async () => {
    stubWorkBoard();
    const router = createMemoryRouter(createAppRoutes(), {
      initialEntries: [`/factories/${FACTORY_ID}/work?layout=board`],
    });
    renderWithProviders(<RouterProvider router={router} />);
    const user = userEvent.setup();
    await screen.findByRole('group', { name: 'Board columns' });
    await saveKanbanView(user);
    await pickViewAction(user, 'Kanban', 'Rename');
    const field = await screen.findByRole('textbox', { name: 'View name' });
    await user.clear(field);
    await user.type(field, 'Triage');

    const [storageKey] = Object.keys(localStorage).filter(key => localStorage.getItem(key)?.includes('Kanban'));
    act(() => {
      localStorage.removeItem(storageKey);
      window.dispatchEvent(new StorageEvent('storage', { key: storageKey }));
    });
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'View name' })).not.toBeInTheDocument());
    expect(await screen.findByRole('button', { name: 'View: All cards' })).toBeInTheDocument();
    expect(localStorage.getItem(storageKey)).toBeNull();
  });

  it('searches within a saved view without changing it', async () => {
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
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await nameView(user, 'Later');
    await screen.findByRole('button', { name: 'View: Later' });
    await user.click(screen.getByRole('button', { name: 'Search cards' }));
    const search = screen.getByRole('searchbox', { name: 'Search cards' });

    await user.type(search, 'later');
    expect(within(triage).getByText('Created later')).toBeInTheDocument();
    expect(search).toHaveFocus();
    expect(viewTrigger('Later')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();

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
    expect(viewTrigger('Later')).toBeInTheDocument();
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
    await user.click(viewTrigger('All cards'));
    await user.click(await screen.findByRole('menuitem', { name: /^New view/ }));
    await nameView(user, 'Mine');
    await screen.findByRole('button', { name: 'View: Mine' });
    await user.click(screen.getByRole('button', { name: 'Search cards' }));
    await user.type(screen.getByRole('searchbox', { name: 'Search cards' }), 'Created');
    await waitFor(() => expect(within(triage).queryByText('Moved recently')).not.toBeInTheDocument());

    await openView(user, 'All cards');
    expect(screen.getByRole('button', { name: 'Search cards' })).toBeInTheDocument();
    expect(within(triage).getByText('Moved recently')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Search cards' }));
    await user.type(screen.getByRole('searchbox', { name: 'Search cards' }), 'missing');
    await waitFor(() => expect(within(triage).queryByText('Created later')).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    await openView(user, 'Mine');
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
});
