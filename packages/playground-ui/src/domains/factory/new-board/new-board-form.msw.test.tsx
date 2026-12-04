// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import type {
  BoardCatalogResponse,
  CreateBoardBody,
  InstalledBoardInfo,
  IntakeRouteListResponse,
  StoredBoardResponse,
} from '@mastra/client-js';
import { useNewBoard } from '@mastra/react/hooks/factory';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';

import { NewBoardAdminOnlyNotice, NewBoardForm } from './new-board-form';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const FP = 'fp-1';
const API = `${TEST_BASE_URL}/web/factory/projects/${FP}`;

const bugs: InstalledBoardInfo = {
  id: 'bugs',
  name: 'Bugs',
  title: 'Bugs',
  initialPhase: 'triage',
  phases: [{ id: 'triage', name: 'Triage', title: 'Triage', kind: 'resting', nextPhases: [], transitions: [] }],
};

const storedBugs: StoredBoardResponse = {
  board: {
    key: 'bugs',
    name: 'Bugs',
    description: 'Reported bugs',
    phases: [{ key: 'triage', name: 'Triage', kind: 'resting', nextPhases: [] }],
    revision: 1,
    source: 'stored',
    editable: true,
    problems: [],
  },
  canEdit: true,
};

/** Serves Factory with one board to copy; returns the create bodies it saw. */
function serveFactory({
  canEdit = true,
  create = 201,
  copy = 200,
  createAnswered,
}: {
  canEdit?: boolean | 'error';
  create?: number;
  copy?: number;
  /** Holds the create's answer until it settles. */
  createAnswered?: Promise<void>;
} = {}) {
  const created = vi.fn<(body: CreateBoardBody) => void>();
  server.use(
    http.get(`${API}/intake-routes`, () =>
      canEdit === 'error'
        ? HttpResponse.json({ message: 'Storage is down.' }, { status: 500 })
        : HttpResponse.json({ intakeRoutes: [], canEdit } satisfies IntakeRouteListResponse),
    ),
    http.get(`${API}/boards`, () => HttpResponse.json({ boards: [bugs] } satisfies BoardCatalogResponse)),
    http.get(`${API}/boards/bugs`, () =>
      copy === 200
        ? HttpResponse.json(storedBugs)
        : HttpResponse.json({ message: 'Storage is down.' }, { status: copy }),
    ),
    http.post(`${API}/boards`, async ({ request }) => {
      const body = (await request.json()) as CreateBoardBody;
      created(body);
      await createAnswered;
      if (create === 409) {
        return HttpResponse.json(
          { error: 'board_exists', message: `Board "${body.key}" already exists in this project.` },
          { status: 409 },
        );
      }
      if (create !== 201) {
        return HttpResponse.json(
          { error: 'unknown_skill', conflicts: ['Phase "triage" runs skill "missing", which is not installed.'] },
          { status: create },
        );
      }
      return HttpResponse.json(
        { ...storedBugs, board: { ...storedBugs.board, key: body.key, name: body.name } },
        { status: 201 },
      );
    }),
  );
  return created;
}

/** A host that, like Platform, shows the form when it could not read whether this person may create boards. */
function Host({ onCreated }: { onCreated: (key: string) => void }) {
  const { access, ...data } = useNewBoard(FP);
  if (access.isPending) return null;
  if (access.data?.canEdit === false) return <NewBoardAdminOnlyNotice />;
  return <NewBoardForm {...data} onCreated={onCreated} cancelHref="/factory" LinkComponent="a" />;
}

function renderForm() {
  const onCreated = vi.fn();
  const view = renderWithProviders(<Host onCreated={onCreated} />);
  return { ...view, onCreated, user: userEvent.setup() };
}

describe('NewBoardForm', () => {
  it('creates a board from the starter phases under a key that follows its name', async () => {
    const created = serveFactory();
    const { onCreated, user } = renderForm();

    await user.type(await screen.findByLabelText('Board name'), 'Bug Triage');
    expect((screen.getByLabelText('Board key') as HTMLInputElement).value).toBe('bug-triage');
    await user.click(screen.getByRole('button', { name: 'Create board' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('bug-triage'));
    expect(created.mock.calls[0]?.[0]).toMatchObject({ key: 'bug-triage', name: 'Bug Triage', description: null });
    expect(created.mock.calls[0]?.[0].phases.map(phase => phase.key)).toEqual(['backlog', 'doing', 'done']);
  });

  it("starts from a copy of an existing board's description and phases", async () => {
    const created = serveFactory();
    const { user } = renderForm();

    await user.type(await screen.findByLabelText('Board name'), 'Incidents');
    await user.click(screen.getByRole('combobox', { name: 'Start from' }));
    await user.click(await screen.findByRole('option', { name: 'Copy of Bugs' }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Start from' }).textContent).toContain('Bugs'));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Create board' }).hasAttribute('disabled')).toBe(false),
    );
    await user.click(screen.getByRole('button', { name: 'Create board' }));

    await waitFor(() => expect(created).toHaveBeenCalled());
    expect(created).toHaveBeenCalledWith({
      key: 'incidents',
      name: 'Incidents',
      description: 'Reported bugs',
      phases: storedBugs.board.phases,
    });
  });

  it('goes back to what it started from when a copy cannot be read', async () => {
    serveFactory({ copy: 500 });
    const { user } = renderForm();

    await user.click(await screen.findByRole('combobox', { name: 'Start from' }));
    await user.click(await screen.findByRole('option', { name: 'Copy of Bugs' }));

    expect((await screen.findByRole('alert')).textContent).toContain('The board was not copied');
    expect(screen.getByRole('combobox', { name: 'Start from' }).textContent).toContain('Backlog, Doing, Done');
  });

  it('keeps the created board but stays put when the form was left before the create answered', async () => {
    let answer!: () => void;
    const created = serveFactory({ createAnswered: new Promise<void>(resolve => (answer = resolve)) });
    const { onCreated, user, rerender, queryClient } = renderForm();

    await user.type(await screen.findByLabelText('Board name'), 'Ops');
    await user.click(screen.getByRole('button', { name: 'Create board' }));
    await waitFor(() => expect(created).toHaveBeenCalled());
    rerender(<p>Elsewhere</p>);
    answer();

    await waitFor(() =>
      expect(queryClient.getQueriesData<StoredBoardResponse>({}).some(([, data]) => data?.board?.key === 'ops')).toBe(
        true,
      ),
    );
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('shows a key conflict on the key field and keeps the form', async () => {
    serveFactory({ create: 409 });
    const { onCreated, user } = renderForm();

    await user.type(await screen.findByLabelText('Board name'), 'Ops');
    await user.click(screen.getByRole('button', { name: 'Create board' }));

    expect(await screen.findByText('Board "ops" already exists in this project.')).toBeTruthy();
    expect(screen.queryByText('The board was not created')).toBeNull();
    expect((screen.getByLabelText('Board name') as HTMLInputElement).value).toBe('Ops');
    expect(onCreated).not.toHaveBeenCalled();
  });

  it("shows the server's reasons when the board was not created, and keeps the form", async () => {
    serveFactory({ create: 422 });
    const { onCreated, user } = renderForm();

    await user.type(await screen.findByLabelText('Board name'), 'Ops');
    await user.click(screen.getByRole('button', { name: 'Create board' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The board was not created');
    expect(alert.textContent).toContain('which is not installed');
    expect((screen.getByLabelText('Board name') as HTMLInputElement).value).toBe('Ops');
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('tells someone who may not create boards, instead of the form', async () => {
    serveFactory({ canEdit: false });
    renderForm();

    expect(await screen.findByText('Only organization admins can create boards.')).toBeTruthy();
    expect(screen.queryByRole('form', { name: 'New board' })).toBeNull();
  });

  it('leaves an unread permission to the host, which may show the form', async () => {
    serveFactory({ canEdit: 'error' });
    renderForm();

    expect(await screen.findByRole('form', { name: 'New board' })).toBeTruthy();
    expect(screen.queryByText('Only organization admins can create boards.')).toBeNull();
  });
});
