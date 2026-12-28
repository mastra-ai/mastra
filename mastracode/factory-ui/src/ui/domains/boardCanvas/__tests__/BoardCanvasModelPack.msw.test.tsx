import { FACTORY_ROUTE_CONTRACTS } from '@mastra/factory/routes/contracts';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { BoundFunctions, queries } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';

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

type PhaseRunner = NonNullable<SavedBoard['phases'][number]['runner']>;
type PhaseModel = NonNullable<PhaseRunner['model']>;

const SONNET = 'anthropic/claude-sonnet-4-6';
const MINI = 'openai/gpt-4o-mini';
const STRONG: Pack = { id: 'strong', name: 'Strong', models: [{ modelId: SONNET, thinkingLevel: 'high' }] };
const CHEAP: Pack = { id: 'cheap', name: 'Cheap', models: [{ modelId: MINI, thinkingLevel: 'low' }] };
const AGENTS: BoardCatalogResponse['agents'] = [
  { id: 'code-agent', name: 'Code agent' },
  { id: 'support-agent', name: 'Support agent' },
];
const CHEAP_PACK: PhaseModel = { kind: 'pack', packId: 'cheap' };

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

function serveModels() {
  server.use(
    http.get('*/web/config/models', () =>
      HttpResponse.json({
        models: [
          { id: SONNET, provider: 'anthropic', modelName: 'claude-sonnet-4-6' },
          { id: MINI, provider: 'openai', modelName: 'gpt-4o-mini' },
        ],
      }),
    ),
  );
}

/** Work, with Planning's runner carrying `runner` on top of its own. */
function workWithPlanning(runner: Partial<PhaseRunner>, canEdit = true) {
  return storedWorkBoard(
    {
      phases: storedWorkBoard().board.phases.map(phase =>
        phase.key === 'planning' ? { ...phase, runner: { ...phase.runner, ...runner } } : phase,
      ),
    },
    canEdit,
  );
}
const workWithPlanningOn = (model: PhaseModel, canEdit = true) => workWithPlanning({ model }, canEdit);

const saveWork = () => serveSaves(BOARD_URL, body => storedWorkBoard({ ...body, revision: 2 }));
const planningRunner = (body: SavedBoard) => body.phases.find(phase => phase.key === 'planning')?.runner;
/** The "Agent runs" section of a phase's panel. */
const agentRuns = (panel: BoundFunctions<typeof queries>) => within(panel.getByRole('region', { name: 'Agent runs' }));

/** Planning's model picker, once it reads `summary`. */
function planningModel(runs: BoundFunctions<typeof queries>, summary: string) {
  return runs.findByRole('button', { name: `Planning model: ${summary}` });
}
const noModelPicker = (runs: BoundFunctions<typeof queries>) =>
  expect(runs.queryByRole('button', { name: /^Planning model:/ })).not.toBeInTheDocument();

/** A promise the test settles itself, so a handler can wait on it from before the request arrives. */
function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>(settle => (resolve = settle));
  return { promise, resolve };
}

describe('The model a phase runs on, in the board editor', () => {
  it("lets an admin put Planning on one of the Factory's packs, keeping the rest of what it runs", async () => {
    stubFactory();
    serveCatalog(sharing([STRONG, CHEAP]));
    serveBoard(storedWorkBoard());
    const saved = saveWork();
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    await user.click(await planningModel(runs, 'Strong (default)'));
    const packs = within(await screen.findByRole('region', { name: 'Packs' }));
    await user.click(packs.getByRole('button', { name: 'Cheap' }));
    await user.keyboard('{Escape}');
    await planningModel(runs, 'Cheap');

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(planningRunner(saved.mock.calls[0][0])).toStrictEqual({
      skill: 'factory-plan',
      context: 'work',
      model: CHEAP_PACK,
    });
  });

  it('lets an admin put Planning on a single model and set how hard it thinks', async () => {
    stubFactory();
    serveModels();
    serveCatalog(sharing([STRONG, CHEAP]));
    serveBoard(storedWorkBoard());
    const saved = saveWork();
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    await user.click(await planningModel(runs, 'Strong (default)'));
    await user.click(await screen.findByRole('button', { name: /^Provider/ }));
    await user.click(await screen.findByRole('menuitem', { name: /OpenAI/ }));
    await user.click(await within(await screen.findByRole('listbox')).findByRole('option', { name: /GPT-4o Mini/i }));
    await user.click(await planningModel(runs, 'GPT-4o Mini, thinking: Medium'));
    // jsdom moves no range input on arrow keys, so move it as the browser would; the level lands on key release.
    const thinking = await screen.findByRole('slider', { name: 'Thinking' });
    fireEvent.change(thinking, { target: { value: '3' } });
    fireEvent.keyUp(thinking, { key: 'ArrowRight' });
    await user.keyboard('{Escape}');
    await planningModel(runs, 'GPT-4o Mini, thinking: High');

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(planningRunner(saved.mock.calls[0][0])).toStrictEqual({
      skill: 'factory-plan',
      context: 'work',
      model: { kind: 'model', modelId: MINI, thinkingLevel: 'high' },
    });
  });

  it('puts a phase back on the default pack by storing no model on it', async () => {
    stubFactory();
    serveCatalog(sharing([STRONG, CHEAP]));
    serveBoard(workWithPlanningOn(CHEAP_PACK));
    const saved = saveWork();
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    await user.click(await planningModel(runs, 'Cheap'));
    await user.click(await screen.findByRole('option', { name: 'Use the default pack' }));
    await planningModel(runs, 'Strong (default)');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(planningRunner(saved.mock.calls[0][0])).toStrictEqual({ skill: 'factory-plan', context: 'work' });
  });

  it('shows a viewer who cannot change the board what the phase runs on', async () => {
    stubFactory();
    serveCatalog(sharing([STRONG, CHEAP]));
    serveBoard(workWithPlanningOn(CHEAP_PACK, false));
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    expect(await planningModel(runs, 'Cheap')).toBeDisabled();
  });

  it('has no model row on a phase another agent works, since that agent runs on its own models', async () => {
    stubFactory();
    serveCatalog(sharing([STRONG, CHEAP]));
    serveBoard(workWithPlanning({ agentId: 'support-agent' }));
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    expect(await runs.findByRole('combobox', { name: 'Planning agent' })).toHaveTextContent('Support agent');
    noModelPicker(runs);
  });
});

describe('A phase on a pack the Factory does not share', () => {
  it('shows the pack as not found, says why a save is refused, and saves once the admin picks another', async () => {
    stubFactory();
    serveCatalog(sharing([STRONG, CHEAP]));
    serveBoard(workWithPlanningOn({ kind: 'pack', packId: 'deleted-pack' }));
    const refusal =
      "Board 'work' phase 'planning' names model pack 'deleted-pack', which this project doesn't have: its runs use the default pack.";
    // As the boards API does: a save still naming the deleted pack is refused.
    const saved = vi.fn<(body: SavedBoard) => void>();
    server.use(
      http.patch(BOARD_URL, async ({ request }) => {
        const body = FACTORY_ROUTE_CONTRACTS.boardReplace.bodySchema.parse(await request.json());
        saved(body);
        const model = planningRunner(body)?.model;
        return model?.kind === 'pack' && model.packId === 'deleted-pack'
          ? HttpResponse.json({ error: 'unknown_model_pack', message: refusal }, { status: 422 })
          : HttpResponse.json(storedWorkBoard({ ...body, revision: 2 }));
      }),
    );
    const user = userEvent.setup();
    renderAt(CONFIG);

    const planning = await openPhase('Planning', user);
    const runs = agentRuns(planning);
    await user.click(planning.getByRole('switch', { name: 'Planning: start automatically' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(`The board was not saved. ${refusal}`)).toBeInTheDocument();

    await user.click(await planningModel(runs, 'deleted-pack, not found'));
    await user.click(await screen.findByRole('option', { name: 'Use the default pack' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(saved).toHaveBeenCalledTimes(2));
    expect(planningRunner(saved.mock.calls[1][0])).toStrictEqual({
      skill: 'factory-plan',
      context: 'work',
    });
  });

  it("lets the admin clear the pack once the Factory's runs use each person's own packs", async () => {
    stubFactory();
    serveCatalog(PERSONAL);
    serveBoard(workWithPlanningOn(CHEAP_PACK));
    const saved = saveWork();
    const user = userEvent.setup();
    renderAt(CONFIG);

    // The API refuses a phase model here, so the row offers only to remove the ignored one.
    const runs = agentRuns(await openPhase('Planning', user));
    expect(await runs.findByText('Ignored, no shared packs')).toBeInTheDocument();
    noModelPicker(runs);
    await user.click(runs.getByRole('button', { name: 'Remove' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(planningRunner(saved.mock.calls[0][0])).toStrictEqual({ skill: 'factory-plan', context: 'work' });
  });
});

describe('The model of a phase in a Factory with no pack to offer', () => {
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
    noModelPicker(runs);
  });

  it('shows no model row on a host that serves no phase models, rather than claim the Factory has none', async () => {
    stubFactory();
    serveCatalog(NO_PHASE_PACKS);
    serveBoard(storedWorkBoard());
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    expect(await runs.findByRole('combobox', { name: 'Planning agent' })).toBeInTheDocument();
    await waitFor(() => expect(runs.queryByText('Model')).not.toBeInTheDocument());
    expect(runs.queryByText('No shared packs')).not.toBeInTheDocument();
  });
});

describe("A phase's model while the Factory's packs are not known", () => {
  it('claims nothing until the packs arrive, then names the default', async () => {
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
    expect(runs.getByText('Model')).toBeInTheDocument();
    noModelPicker(runs);
    expect(runs.queryByText('No shared packs')).not.toBeInTheDocument();

    listing.resolve();
    expect(await planningModel(runs, 'Strong (default)')).toBeEnabled();
  });

  it('says the packs failed to load and lets the admin try again', async () => {
    stubFactory();
    server.use(http.get(`${PROJECT_URL}/boards`, () => HttpResponse.json({ error: 'unavailable' }, { status: 500 })));
    serveBoard(workWithPlanningOn(CHEAP_PACK));
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    expect(await runs.findByText("Couldn't load")).toBeInTheDocument();
    noModelPicker(runs);

    serveCatalog(sharing([STRONG, CHEAP]));
    await user.click(runs.getByRole('button', { name: 'Retry' }));
    expect(await planningModel(runs, 'Cheap')).toBeEnabled();
    expect(runs.queryByText("Couldn't load")).not.toBeInTheDocument();
  });
});
