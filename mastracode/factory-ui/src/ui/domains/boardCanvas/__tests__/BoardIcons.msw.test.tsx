import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';

import { server } from '../../../../../e2e/ui/msw-server';
import { openPhase, serveProject, serveSaves, storedBoard } from '../../boardConfig/__tests__/fixtures/canvas';
import {
  BOARD_URL,
  FACTORY_ID,
  renderAt,
  serveBoard,
  stubFactory,
} from '../../boardConfig/__tests__/fixtures/factory-app';
import { storedWorkBoard } from '../../boardConfig/__tests__/fixtures/work-board';

const WORK_CONFIG = `/factories/${FACTORY_ID}/work/config`;
const BUGS_CONFIG = `/factories/${FACTORY_ID}/boards/bugs/config`;

/** Opens the picker behind `trigger`, turns its color to `color`, then picks the first icon matching `search`. */
async function pickIcon(trigger: HTMLElement, search: string, color: string, user: UserEvent) {
  await user.click(trigger);
  const picker = within(await screen.findByRole('dialog', { name: 'Choose an icon' }));
  await user.click(picker.getByRole('button', { name: /^Color: / }));
  await user.click(picker.getByRole('radio', { name: color }));
  await user.type(picker.getByRole('searchbox', { name: 'Search icons' }), `${search}{Enter}`);
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Choose an icon' })).not.toBeInTheDocument());
}

/** The glyph a board's link in the Factory nav draws. */
const navGlyph = (board: string) =>
  within(screen.getByRole('navigation', { name: 'Factory' }))
    .getByRole('link', { name: board })
    .querySelector('svg')
    ?.getAttribute('data-central-icon');

describe("A phase's icon", () => {
  it('saves a picked icon and color with the board revision, and shows it again after a reload', async () => {
    const { saved } = serveProject({ stored: [storedBoard('bugs', 'Bugs')] });
    const user = userEvent.setup();
    renderAt(BUGS_CONFIG);

    const reported = await openPhase('Reported', user);
    await pickIcon(reported.getByRole('button', { name: 'Reported icon' }), 'rocket', 'Pink', user);
    expect(reported.getByRole('button', { name: 'Reported icon: Rocket, Pink' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    const [key, body] = saved.mock.calls[0];
    expect(key).toBe('bugs');
    expect(body.expectedRevision).toBe(3);
    expect(body.phases).toEqual([
      {
        key: 'reported',
        name: 'Reported',
        kind: 'resting',
        nextPhases: ['fixed'],
        icon: { name: 'rocket', color: 'pink' },
      },
      { key: 'fixed', name: 'Fixed', kind: 'terminal', nextPhases: [] },
    ]);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument());

    cleanup();
    renderAt(BUGS_CONFIG);
    const reloaded = await openPhase('Reported', userEvent.setup());
    expect(reloaded.getByRole('button', { name: 'Reported icon: Rocket, Pink' })).toBeInTheDocument();
  });

  it("goes back to its kind's default, saving no icon, when Default icon is picked", async () => {
    stubFactory();
    serveBoard(storedWorkBoard());
    const saved = serveSaves(BOARD_URL, body => storedWorkBoard({ ...body, revision: 2 }));
    const user = userEvent.setup();
    renderAt(WORK_CONFIG);

    const planning = await openPhase('Planning', user);
    await user.click(planning.getByRole('button', { name: 'Planning icon: Quarter done, Cyan' }));
    await user.click(await screen.findByRole('button', { name: 'Default icon' }));
    expect(await planning.findByRole('button', { name: 'Planning icon' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    const body = saved.mock.calls[0][0];
    expect(body.phases.find(phase => phase.key === 'planning')).not.toHaveProperty('icon');
    expect(body.phases.filter(phase => phase.key !== 'planning')).toEqual(
      storedWorkBoard().board.phases.filter(phase => phase.key !== 'planning'),
    );
  });

  it('shows Work its code icons again once it is reset', async () => {
    stubFactory();
    const changed = storedWorkBoard().board.phases.map(phase =>
      phase.key === 'planning' ? { ...phase, icon: { name: 'rocket', color: 'pink' } } : phase,
    );
    let current = storedWorkBoard({ phases: changed, revision: 3 });
    serveBoard(() => current);
    server.use(
      http.post(`${BOARD_URL}/reset`, () => {
        current = storedWorkBoard({ revision: 4 });
        return HttpResponse.json(current);
      }),
    );
    const user = userEvent.setup();
    renderAt(WORK_CONFIG);

    const planning = await openPhase('Planning', user);
    expect(planning.getByRole('button', { name: 'Planning icon: Rocket, Pink' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Board actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Reset to default' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Reset' }));

    // The panel redraws from the reset board, so look it up again.
    expect(await screen.findByRole('button', { name: 'Planning icon: Quarter done, Cyan' })).toBeInTheDocument();
  });
});

describe("A board's icon", () => {
  it('saves a picked icon and draws it beside the board in the nav', async () => {
    const { saved } = serveProject({ stored: [storedBoard('bugs', 'Bugs')] });
    const user = userEvent.setup();
    renderAt(BUGS_CONFIG);

    await waitFor(() => expect(navGlyph('Bugs')).toBe('IconKanbanView'));
    await pickIcon(await screen.findByRole('button', { name: 'Board icon' }), 'bug', 'Red', user);
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(saved.mock.calls[0][1].icon).toEqual({ name: 'bug', color: 'red' });
    await waitFor(() => expect(navGlyph('Bugs')).toBe('IconBug'));
    expect(screen.getByRole('button', { name: 'Board icon: Bug, Red' })).toBeInTheDocument();
  });

  it('clears the icon by leaving it out of the save, and the nav goes back to the board glyph', async () => {
    const { saved } = serveProject({
      stored: [storedBoard('bugs', 'Bugs', { icon: { name: 'bug', color: 'red' } })],
    });
    const user = userEvent.setup();
    renderAt(BUGS_CONFIG);

    await waitFor(() => expect(navGlyph('Bugs')).toBe('IconBug'));
    await user.click(await screen.findByRole('button', { name: 'Board icon: Bug, Red' }));
    await user.click(await screen.findByRole('button', { name: 'Default icon' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(saved.mock.calls[0][1]).not.toHaveProperty('icon');
    await waitFor(() => expect(navGlyph('Bugs')).toBe('IconKanbanView'));
  });
});
