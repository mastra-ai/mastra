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

type Agents = NonNullable<BoardCatalogResponse['agents']>;

/** Factory's own agent, which the catalog lists first and names by its id. */
const CODE_AGENT: Agents[number] = { id: 'code-agent', name: 'Code agent' };
const SUPPORT_AGENT: Agents[number] = { id: 'support-agent', name: 'Support agent' };

/** Lists the agents the project's phases may name. */
function serveAgents(agents: Agents) {
  server.use(
    http.get(`${PROJECT_URL}/boards`, () =>
      HttpResponse.json({ boards: [workBoardInfo], agents } satisfies BoardCatalogResponse),
    ),
  );
}

/** Work, with Planning stored on `agentId`. */
function workWithPlanningOn(agentId: string, canEdit = true) {
  return storedWorkBoard(
    {
      phases: storedWorkBoard().board.phases.map(phase =>
        phase.key === 'planning' ? { ...phase, runner: { ...phase.runner, agentId } } : phase,
      ),
    },
    canEdit,
  );
}

/** Work, with Planning a working phase nothing runs yet. */
function workWithPlanningUnset() {
  return storedWorkBoard({
    phases: storedWorkBoard().board.phases.map(phase =>
      phase.key === 'planning' ? { ...phase, runner: null } : phase,
    ),
  });
}

const saveWork = () => serveSaves(BOARD_URL, body => storedWorkBoard({ ...body, revision: 2 }));
const planningRunner = (body: SavedBoard) => body.phases.find(phase => phase.key === 'planning')?.runner;
/** The "Agent runs" section of a phase's panel. */
const agentRuns = (panel: BoundFunctions<typeof queries>) => within(panel.getByRole('region', { name: 'Agent runs' }));

/** Planning's agent, once the select calls it `label`: it names the agent from the project's list when that arrives. */
async function planningAgent(runs: BoundFunctions<typeof queries>, label: string) {
  const agent = await runs.findByRole('combobox', { name: 'Planning agent' });
  await waitFor(() => expect(agent).toHaveTextContent(label));
  return agent;
}

/** A promise the test settles itself, so a handler can wait on it from before the request arrives. */
function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>(settle => (resolve = settle));
  return { promise, resolve };
}

describe('The agent that works a phase, in the board editor', () => {
  it('lets an admin put Planning on another agent the project lists, keeping the rest of what it runs', async () => {
    stubFactory();
    serveAgents([CODE_AGENT, SUPPORT_AGENT]);
    serveBoard(storedWorkBoard());
    const saved = saveWork();
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    const agent = await planningAgent(runs, 'Code agent');

    await user.click(agent);
    await user.click(await screen.findByRole('option', { name: 'Support agent' }));
    expect(agent).toHaveTextContent('Support agent');

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(planningRunner(saved.mock.calls[0][0])).toStrictEqual({
      skill: 'factory-plan',
      context: 'work',
      agentId: 'support-agent',
    });
  });

  it('puts a phase back on the default agent by storing no agent on it', async () => {
    stubFactory();
    serveAgents([CODE_AGENT, SUPPORT_AGENT]);
    serveBoard(workWithPlanningOn('support-agent'));
    const saved = saveWork();
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    const agent = await planningAgent(runs, 'Support agent');

    await user.click(agent);
    await user.click(await screen.findByRole('option', { name: 'Code agent' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(planningRunner(saved.mock.calls[0][0])).toStrictEqual({ skill: 'factory-plan', context: 'work' });
  });

  it('lets an admin put a phase that runs no skill on another agent', async () => {
    stubFactory();
    serveAgents([CODE_AGENT, SUPPORT_AGENT]);
    serveBoard(workWithPlanningUnset());
    const saved = saveWork();
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    await user.click(await planningAgent(runs, 'Code agent'));
    await user.click(await screen.findByRole('option', { name: 'Support agent' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(planningRunner(saved.mock.calls[0][0])).toStrictEqual({ agentId: 'support-agent' });
  });

  it("shows Factory's own agent on a phase when the project lists no other", async () => {
    stubFactory();
    serveAgents([CODE_AGENT]);
    serveBoard(storedWorkBoard());
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    await user.click(await planningAgent(runs, 'Code agent'));

    const offered = await screen.findAllByRole('option');
    expect(offered.map(option => option.textContent)).toStrictEqual(['Code agent']);
  });

  it('offers the agent only on a phase an agent works', async () => {
    stubFactory();
    serveAgents([CODE_AGENT, SUPPORT_AGENT]);
    serveBoard(storedWorkBoard());
    const user = userEvent.setup();
    renderAt(CONFIG);

    const planning = await openPhase('Planning', user);
    expect(await planningAgent(planning, 'Code agent')).toBeInTheDocument();

    const intake = await openPhase('Intake', user);
    expect(intake.queryByRole('combobox', { name: /agent$/ })).not.toBeInTheDocument();
  });
});

describe('A phase on an agent the project no longer lists', () => {
  it('keeps showing that agent as not found, and saves the phase on it until the admin picks another', async () => {
    stubFactory();
    serveAgents([CODE_AGENT, SUPPORT_AGENT]);
    serveBoard(workWithPlanningOn('retired-agent'));
    const saved = saveWork();
    const user = userEvent.setup();
    renderAt(CONFIG);

    const planning = await openPhase('Planning', user);
    const runs = agentRuns(planning);
    const agent = await planningAgent(runs, 'retired-agent');
    // Tied to the agent, so it is not read as the skill's.
    await waitFor(() => expect(agent).toHaveAccessibleDescription('Not found'));

    await user.click(planning.getByRole('switch', { name: 'Planning: start automatically' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(planningRunner(saved.mock.calls[0][0])).toStrictEqual({
      skill: 'factory-plan',
      context: 'work',
      agentId: 'retired-agent',
    });
  });

  it("lets the admin move the phase to Factory's own agent once the project lists no other", async () => {
    stubFactory();
    serveAgents([CODE_AGENT]);
    serveBoard(workWithPlanningOn('retired-agent'));
    const saved = saveWork();
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    const agent = await planningAgent(runs, 'retired-agent');
    expect(await runs.findByText('Not found')).toBeInTheDocument();

    await user.click(agent);
    await user.click(await screen.findByRole('option', { name: 'Code agent' }));
    expect(runs.queryByText('Not found')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(planningRunner(saved.mock.calls[0][0])).toStrictEqual({ skill: 'factory-plan', context: 'work' });
  });
});

describe('Saving a phase on an agent the project dropped since the page loaded', () => {
  it('says which phase runs on which agent, and keeps the pick so the admin can change it', async () => {
    stubFactory();
    serveAgents([CODE_AGENT, SUPPORT_AGENT]);
    serveBoard(storedWorkBoard());
    server.use(
      http.patch(BOARD_URL, () =>
        HttpResponse.json(
          {
            error: 'unknown_agent',
            message: "Board 'work' phase 'planning' runs on agent 'support-agent', but this project has no such agent.",
          },
          { status: 422 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    const agent = await planningAgent(runs, 'Code agent');
    await user.click(agent);
    await user.click(await screen.findByRole('option', { name: 'Support agent' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(
      await screen.findByText(
        "The board was not saved. Board 'work' phase 'planning' runs on agent 'support-agent', but this project has no such agent.",
      ),
    ).toBeInTheDocument();
    expect(agent).toHaveTextContent('Support agent');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });
});

describe('The agent of a phase on a board the viewer cannot change', () => {
  it('shows which agent works the phase without letting them pick another', async () => {
    stubFactory();
    serveAgents([CODE_AGENT, SUPPORT_AGENT]);
    serveBoard(workWithPlanningOn('support-agent', false));
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    const agent = await planningAgent(runs, 'Support agent');
    expect(agent).toBeDisabled();
  });
});

describe("A phase's agent while the project's agents are not known", () => {
  it('says the phase is on the default agent until the agents arrive, then names it', async () => {
    stubFactory();
    const listing = deferred();
    server.use(
      http.get(`${PROJECT_URL}/boards`, async () => {
        await listing.promise;
        return HttpResponse.json({
          boards: [workBoardInfo],
          agents: [CODE_AGENT, SUPPORT_AGENT],
        } satisfies BoardCatalogResponse);
      }),
    );
    serveBoard(storedWorkBoard());
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    const agent = await planningAgent(runs, 'Default agent');

    listing.resolve();
    await waitFor(() => expect(agent).toHaveTextContent('Code agent'));
  });

  it('keeps the agent a phase names when the agents fail to load, and lets the admin go back to the default', async () => {
    stubFactory();
    server.use(http.get(`${PROJECT_URL}/boards`, () => HttpResponse.json({ error: 'unavailable' }, { status: 500 })));
    serveBoard(workWithPlanningOn('support-agent'));
    const saved = saveWork();
    const user = userEvent.setup();
    renderAt(CONFIG);

    const runs = agentRuns(await openPhase('Planning', user));
    const agent = await planningAgent(runs, 'support-agent');
    // Nothing says the project dropped it: the list never came.
    expect(runs.queryByText('Not found')).not.toBeInTheDocument();

    await user.click(agent);
    await user.click(await screen.findByRole('option', { name: 'Default agent' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(planningRunner(saved.mock.calls[0][0])).toStrictEqual({ skill: 'factory-plan', context: 'work' });
  });
});
