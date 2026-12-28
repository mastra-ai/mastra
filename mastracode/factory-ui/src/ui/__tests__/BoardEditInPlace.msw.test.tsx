/**
 * Someone who may edit a board renames it and its phases, and picks their icons, right where they are shown: on a
 * column or a list group, and on the board's sidebar row. Each change saves the board at once.
 */
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { describe, expect, it } from 'vitest';

import { workBoardInfo } from '../../../e2e/ui/board-catalog';
import { listedRepository } from '../../../e2e/ui/factory-projects';
import { server } from '../../../e2e/ui/msw-server';
import { renderWithProviders, TEST_BASE_URL, waitForMutationsIdle } from '../../../e2e/ui/render';
import type { BoardCatalogResponse, ReplaceBoardBody, StoredBoardResponse } from '../../api/types';
import { createQueryClient } from '../../query-client';
import { storedWorkBoard } from '../domains/boardConfig/__tests__/fixtures/work-board';
import { createAppRoutes } from '../router';

const FACTORY_ID = 'fp-1';
const PROJECT = `${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}`;

/** The catalog, with the Work board as stored. */
function catalogOf({ board }: StoredBoardResponse): BoardCatalogResponse {
  return {
    boards: [
      {
        ...workBoardInfo,
        name: board.name,
        title: board.name,
        icon: board.icon ?? undefined,
        phases: workBoardInfo.phases.map(phase => {
          const stored = board.phases.find(candidate => candidate.key === phase.id);
          return stored ? { ...phase, name: stored.name, title: stored.name, icon: stored.icon ?? undefined } : phase;
        }),
      },
    ],
  };
}

/** A project whose server stores what is saved to its Work board, or refuses it with `refusal`. */
function stubProject({ canEdit = true }: { canEdit?: boolean } = {}) {
  let stored = storedWorkBoard({}, canEdit);
  const state: { saves: ReplaceBoardBody[]; refusal?: string } = { saves: [] };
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
            repositories: [listedRepository('repo-1', 'acme/app', { branch: 'main' })],
          },
        ],
      }),
    ),
    http.get(`${PROJECT}/boards`, () => HttpResponse.json(catalogOf(stored))),
    http.get(`${PROJECT}/intake-routes`, () => HttpResponse.json({ intakeRoutes: [], canEdit })),
    http.get(`${PROJECT}/boards/work`, () => HttpResponse.json(stored)),
    http.patch<never, ReplaceBoardBody>(`${PROJECT}/boards/work`, async ({ request }) => {
      const body = await request.json();
      state.saves.push(body);
      if (state.refusal) {
        return HttpResponse.json({ error: 'board_refused', message: state.refusal }, { status: 422 });
      }
      stored = storedWorkBoard({
        name: body.name,
        icon: body.icon === undefined ? stored.board.icon : body.icon,
        phases: stored.board.phases.map(phase => {
          const sent = body.phases.find(candidate => candidate.key === phase.key);
          return sent ? { ...phase, name: sent.name, icon: sent.icon } : phase;
        }),
        revision: body.expectedRevision + 1,
      });
      return HttpResponse.json(stored);
    }),
    http.get(`${PROJECT}/work-items`, () => HttpResponse.json({ workItems: [] })),
    http.get(`${PROJECT}/sessions`, () => HttpResponse.json({ sessions: [] })),
    http.get(`${TEST_BASE_URL}/web/intake/config`, () =>
      HttpResponse.json({
        config: { github: { enabled: true, sourceIds: ['acme/app'] }, linear: { enabled: false, sourceIds: null } },
      }),
    ),
    http.get(`${TEST_BASE_URL}/web/linear/status`, () =>
      HttpResponse.json({ enabled: false, connected: false, workspace: null }),
    ),
  );
  return state;
}

function renderWorkBoard(layout: string) {
  const router = createMemoryRouter(createAppRoutes(), {
    initialEntries: [`/factories/${FACTORY_ID}/work?layout=${layout}`],
  });
  return renderWithProviders(<RouterProvider router={router} />, createQueryClient());
}

const phaseHeading = (name: string) => screen.findByRole('heading', { name, level: 2 });

/** The phase's name, which renames it, once the board knows the viewer may edit it. */
const phaseName = async (name: string) => {
  await screen.findByRole('button', { name: /^Intake icon/ });
  // While its popover is open, the heading's name takes in the popover's.
  const heading = screen.getByRole('heading', { name: new RegExp(`^${name}`), level: 2 });
  return within(heading).getByRole('button', { name });
};

describe('Editing a board in place', () => {
  // With no card, Intake stays open in the board layout, and Planning folds to its name.
  it.each([
    ['board', 'intake', 'Intake'],
    ['board', 'planning', 'Planning'],
    ['list', 'planning', 'Planning'],
  ])('renames a phase from its header in the %s layout (%s)', async (layout, key, name) => {
    const state = stubProject();
    const user = userEvent.setup();
    const { client } = renderWorkBoard(layout);

    await user.click(await phaseName(name));
    expect(await screen.findByRole('textbox', { name: 'Phase name' })).toHaveValue(name);
    await user.keyboard('Design{Enter}');

    expect(await phaseHeading('Design')).toBeInTheDocument();
    await waitForMutationsIdle(client);
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Phase name' })).not.toBeInTheDocument());
    expect(state.saves).toHaveLength(1);
    const { board } = storedWorkBoard();
    expect(state.saves[0]).toEqual({
      name: board.name,
      description: board.description,
      phases: board.phases.map(phase => (phase.key === key ? { ...phase, name: 'Design' } : phase)),
      expectedRevision: 1,
    });
    // What the server answered, once read back.
    expect(await phaseHeading('Design')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name, level: 2 })).not.toBeInTheDocument();
  });

  it.each(['board', 'list'])('changes a phase icon from its header in the %s layout', async layout => {
    const state = stubProject();
    const user = userEvent.setup();
    const { client } = renderWorkBoard(layout);

    await user.click(await screen.findByRole('button', { name: /^Intake icon/ }));
    await user.type(await screen.findByRole('searchbox', { name: 'Search icons' }), 'rocket{Enter}');

    expect(await screen.findByRole('button', { name: /^Intake icon: Rocket/ })).toBeInTheDocument();
    await waitForMutationsIdle(client);
    expect(state.saves[0].phases.find(phase => phase.key === 'intake')?.icon).toMatchObject({ name: 'rocket' });
    expect(screen.getByRole('button', { name: /^Intake icon: Rocket/ })).toBeInTheDocument();
  });

  it('puts the phase back and says why when the server refuses the name', async () => {
    const state = stubProject();
    state.refusal = 'Another phase is called Design.';
    const user = userEvent.setup();
    const { client } = renderWorkBoard('board');

    await user.click(await phaseName('Intake'));
    await screen.findByRole('textbox', { name: 'Phase name' });
    await user.keyboard('Design{Enter}');
    await waitForMutationsIdle(client);

    expect(await screen.findByRole('alert')).toHaveTextContent('Another phase is called Design.');
    expect(screen.getByRole('textbox', { name: 'Phase name' })).toHaveValue('Design');
    expect(await phaseName('Intake')).toBeVisible();
  });

  it('drops the notice of a refused icon once a phase is renamed', async () => {
    const state = stubProject();
    state.refusal = 'The board is locked.';
    const user = userEvent.setup();
    const { client } = renderWorkBoard('board');

    await user.click(await screen.findByRole('button', { name: /^Intake icon/ }));
    await user.type(await screen.findByRole('searchbox', { name: 'Search icons' }), 'rocket{Enter}');
    expect(await screen.findByText('The board is locked.')).toBeInTheDocument();
    await waitForMutationsIdle(client);

    state.refusal = undefined;
    await user.click(await phaseName('Intake'));
    await screen.findByRole('textbox', { name: 'Phase name' });
    await user.keyboard('Design{Enter}');
    expect(await phaseHeading('Design')).toBeInTheDocument();
    await waitForMutationsIdle(client);
    expect(screen.queryByText('The board is locked.')).not.toBeInTheDocument();
  });

  it('keeps an empty column folded while its name is edited', async () => {
    stubProject();
    const user = userEvent.setup();
    renderWorkBoard('board');

    await user.click(await phaseName('Planning'));
    expect(await screen.findByRole('textbox', { name: 'Phase name' })).toHaveValue('Planning');
    expect(screen.getByRole('region', { name: 'Planning, empty' })).toBeInTheDocument();
  });

  it('still folds a list group from the rest of its header', async () => {
    stubProject();
    const user = userEvent.setup();
    renderWorkBoard('list');

    expect(await phaseName('Intake')).toBeVisible();
    const toggle = screen.getByRole('button', { name: /^Intake, / });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  it('renames a board and changes its icon from its sidebar row', async () => {
    const state = stubProject();
    const user = userEvent.setup();
    const { client } = renderWorkBoard('board');
    const nav = within(await screen.findByRole('region', { name: 'Boards' }));

    await user.click(await nav.findByRole('button', { name: 'Board actions for Work' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    const popover = within(await screen.findByRole('dialog', { name: 'Board name' }));
    await user.click(popover.getByRole('button', { name: /^Board icon/ }));
    await user.type(await screen.findByRole('searchbox', { name: 'Search icons' }), 'rocket{Enter}');
    await waitForMutationsIdle(client);

    // The icon saved on its own; the popover stays for the name.
    const input = popover.getByRole('textbox', { name: 'Board name' });
    await user.clear(input);
    await user.type(input, 'Delivery');
    await user.click(popover.getByRole('button', { name: 'Done' }));

    expect(await nav.findByRole('link', { name: 'Delivery' })).toBeInTheDocument();
    await waitForMutationsIdle(client);
    expect(state.saves).toMatchObject([
      { name: 'Work', icon: { name: 'rocket' }, expectedRevision: 1 },
      { name: 'Delivery', expectedRevision: 2 },
    ]);
  });

  it("offers none of it to someone who can't edit the board", async () => {
    stubProject({ canEdit: false });
    renderWorkBoard('board');

    const nav = within(await screen.findByRole('region', { name: 'Boards' }));
    // The settings still open, read-only.
    expect(await nav.findByRole('link', { name: 'Configure Work' })).toBeInTheDocument();
    expect(within(await phaseHeading('Intake')).queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Intake icon/ })).not.toBeInTheDocument();
    expect(nav.queryByRole('button', { name: 'Board actions for Work' })).not.toBeInTheDocument();
  });
});
