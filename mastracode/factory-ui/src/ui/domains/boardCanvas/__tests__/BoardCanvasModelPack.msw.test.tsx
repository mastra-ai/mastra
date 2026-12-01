import { screen, waitFor, within } from '@testing-library/react';
import type { BoundFunctions, queries } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';

import { workBoardInfo } from '../../../../../e2e/ui/board-catalog';
import { server } from '../../../../../e2e/ui/msw-server';
import type { BoardCatalogResponse } from '../../../../api/types';
import { openPhase, serveSaves } from '../../boardConfig/__tests__/fixtures/canvas';
import type { SavedBoard } from '../../boardConfig/__tests__/fixtures/canvas';
import {
  BOARD_URL,
  FACTORY_ID,
  PROJECT_URL,
  renderAt,
  serveBoard,
  stubFactory,
} from '../../boardConfig/__tests__/fixtures/factory-app';
import { storedWorkBoard } from '../../boardConfig/__tests__/fixtures/work-board';

const CONFIG = `/factories/${FACTORY_ID}/work/config`;

type Pack = NonNullable<BoardCatalogResponse['modelPacks']>[number];

const STRONG: Pack = { id: 'strong', name: 'Strong' };
const CHEAP: Pack = { id: 'cheap', name: 'Cheap' };
const AGENTS: BoardCatalogResponse['agents'] = [{ id: 'code-agent', name: 'Code agent' }];

/** The catalog of a Factory whose work-item runs share `modelPacks`, Strong the default. */
const sharing = (modelPacks: Pack[]): BoardCatalogResponse => ({
  boards: [workBoardInfo],
  agents: AGENTS,
  modelPacks,
  defaultModelPackId: modelPacks.some(pack => pack.id === STRONG.id) ? STRONG.id : null,
});
/** The catalog of a Factory whose runs use each person's own packs, so phases can name none. */
const PERSONAL: BoardCatalogResponse = sharing([]);
/** The catalog of a host that serves no phase packs. */
const NO_PHASE_PACKS: BoardCatalogResponse = { boards: [workBoardInfo], agents: AGENTS };

function serveCatalog(catalog: BoardCatalogResponse) {
  server.use(http.get(`${PROJECT_URL}/boards`, () => HttpResponse.json(catalog)));
}

/** Work, with Planning stored on `modelPackId`. */
function workWithPlanningOn(modelPackId: string, canEdit = true) {
  return storedWorkBoard(
    {
      phases: storedWorkBoard().board.phases.map(phase =>
        phase.key === 'planning' ? { ...phase, runner: { ...phase.runner, modelPackId } } : phase,
      ),
    },
    canEdit,
  );
}

const saveWork = () => serveSaves(BOARD_URL, body => storedWorkBoard({ ...body, revision: 2 }));
const planningRunner = (body: SavedBoard) => body.phases.find(phase => phase.key === 'planning')?.runner;
/** The "Agent runs" section of a phase's panel. */
const agentRuns = (panel: BoundFunctions<typeof queries>) => within(panel.getByRole('region', { name: 'Agent runs' }));

/** Planning's pack picker, once it shows `label`. */
async function planningPack(runs: BoundFunctions<typeof queries>, label: string) {
  const pack = await runs.findByRole('combobox', { name: 'Planning model pack' });
  await waitFor(() => expect(pack).toHaveTextContent(label));
  return pack;
}

/** A promise the test settles itself, so a handler can wait on it from before the request arrives. */
function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>(settle => (resolve = settle));
  return { promise, resolve };
}

describe('The model pack a phase runs on, in the board editor', () => {
  it("lets an admin put Planning on one of the Factory's packs, keeping the rest of what it runs", async () => {
    stubFactory();
    serveCatalog(sharing([STRONG, CHEAP]));
    serveBoard(storedWorkBoard());
    const saved = saveWork();
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    const pack = await planningPack(runs, 'Default (Strong)');

    await user.click(pack);
    // The default pack is offered on its own too, so a phase can keep it when the default changes.
    const offered = await screen.findAllByRole('option');
    expect(offered.map(option => option.textContent)).toStrictEqual(['Default (Strong)', 'Strong', 'Cheap']);
    await user.click(screen.getByRole('option', { name: 'Cheap' }));
    expect(pack).toHaveTextContent('Cheap');

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(planningRunner(saved.mock.calls[0][0])).toStrictEqual({
      skill: 'factory-plan',
      context: 'work',
      modelPackId: 'cheap',
    });
  });

  it('puts a phase back on the default pack by storing no pack on it', async () => {
    stubFactory();
    serveCatalog(sharing([STRONG, CHEAP]));
    serveBoard(workWithPlanningOn('cheap'));
    const saved = saveWork();
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    await user.click(await planningPack(runs, 'Cheap'));
    await user.click(await screen.findByRole('option', { name: 'Default (Strong)' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(planningRunner(saved.mock.calls[0][0])).toStrictEqual({ skill: 'factory-plan', context: 'work' });
  });

  it('shows a viewer who cannot change the board which pack the phase runs on', async () => {
    stubFactory();
    serveCatalog(sharing([STRONG, CHEAP]));
    serveBoard(workWithPlanningOn('cheap', false));
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    expect(await planningPack(runs, 'Cheap')).toBeDisabled();
  });
});

describe('A phase on a pack the Factory does not share', () => {
  it('shows the pack as not found and keeps it on saves, until the admin picks another', async () => {
    stubFactory();
    serveCatalog(sharing([STRONG, CHEAP]));
    serveBoard(workWithPlanningOn('deleted-pack'));
    const saved = saveWork();
    const user = userEvent.setup();
    renderAt(CONFIG);

    const planning = await openPhase('Planning', user);
    const pack = await planningPack(agentRuns(planning), 'deleted-pack');
    await waitFor(() => expect(pack).toHaveAccessibleDescription('Not found'));

    await user.click(planning.getByRole('switch', { name: 'Planning: start automatically' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(planningRunner(saved.mock.calls[0][0])).toStrictEqual({
      skill: 'factory-plan',
      context: 'work',
      modelPackId: 'deleted-pack',
    });
  });

  it("lets the admin clear the pack once the Factory's runs use each person's own packs", async () => {
    stubFactory();
    serveCatalog(PERSONAL);
    serveBoard(workWithPlanningOn('cheap'));
    const saved = saveWork();
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    const pack = await planningPack(runs, 'cheap');
    await waitFor(() => expect(pack).toHaveAccessibleDescription('Not found'));

    await user.click(pack);
    const offered = await screen.findAllByRole('option');
    expect(offered.map(option => option.textContent)).toStrictEqual(['Default', 'cheap']);
    await user.click(screen.getByRole('option', { name: 'Default' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(planningRunner(saved.mock.calls[0][0])).toStrictEqual({ skill: 'factory-plan', context: 'work' });
  });
});

describe('The pack of a phase in a Factory with no pack to offer', () => {
  it('says so and links to the model settings', async () => {
    stubFactory();
    serveCatalog(PERSONAL);
    serveBoard(storedWorkBoard());
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    expect(await runs.findByText('No shared packs')).toBeInTheDocument();
    expect(runs.getByRole('link', { name: 'Model settings' })).toHaveAttribute(
      'href',
      `/factories/${FACTORY_ID}/settings/models#factory-defaults`,
    );
    expect(runs.queryByRole('combobox', { name: 'Planning model pack' })).not.toBeInTheDocument();
  });

  it('shows no pack row on a host that serves no phase packs, rather than claim the Factory has none', async () => {
    stubFactory();
    serveCatalog(NO_PHASE_PACKS);
    serveBoard(storedWorkBoard());
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    expect(await runs.findByRole('combobox', { name: 'Planning agent' })).toBeInTheDocument();
    await waitFor(() => expect(runs.queryByText('Model pack')).not.toBeInTheDocument());
    expect(runs.queryByText('No shared packs')).not.toBeInTheDocument();
  });
});

describe("A phase's pack while the Factory's packs are not known", () => {
  it('claims no pack until the packs arrive, then names the default', async () => {
    stubFactory();
    const listing = deferred();
    server.use(
      http.get(`${PROJECT_URL}/boards`, async () => {
        await listing.promise;
        return HttpResponse.json(sharing([STRONG, CHEAP]));
      }),
    );
    serveBoard(storedWorkBoard());
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    expect(runs.getByText('Model pack')).toBeInTheDocument();
    expect(runs.queryByRole('combobox', { name: 'Planning model pack' })).not.toBeInTheDocument();
    expect(runs.queryByText('No shared packs')).not.toBeInTheDocument();

    listing.resolve();
    expect(await planningPack(runs, 'Default (Strong)')).toBeEnabled();
  });

  it('says the packs failed to load and lets the admin try again', async () => {
    stubFactory();
    server.use(http.get(`${PROJECT_URL}/boards`, () => HttpResponse.json({ error: 'unavailable' }, { status: 500 })));
    serveBoard(workWithPlanningOn('cheap'));
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    expect(await runs.findByText("Couldn't load")).toBeInTheDocument();
    expect(runs.queryByRole('combobox', { name: 'Planning model pack' })).not.toBeInTheDocument();

    serveCatalog(sharing([STRONG, CHEAP]));
    await user.click(runs.getByRole('button', { name: 'Retry' }));
    expect(await planningPack(runs, 'Cheap')).toBeEnabled();
    expect(runs.queryByText("Couldn't load")).not.toBeInTheDocument();
  });
});
