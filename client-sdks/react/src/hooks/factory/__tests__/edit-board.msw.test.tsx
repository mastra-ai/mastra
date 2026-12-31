// @vitest-environment jsdom
import type { BoardCatalogResponse, ReplaceBoardBody, StoredBoardResponse } from '@mastra/client-js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';

import { MastraReactProvider } from '../../../mastra-react-provider';
import { server } from '../../../test/msw-server';
import { TEST_BASE_URL } from '../../../test/render';
import { useBoardCatalog } from '../use-boards';
import { useCanEditBoard, useEditBoardMutation } from '../use-edit-board';
import { usePhaseSetup } from '../use-phase-setup';

const FP = 'fp-1';
const API = `${TEST_BASE_URL}/web/factory/projects/${FP}`;

type StoredBoard = StoredBoardResponse['board'];

const STORED: StoredBoard = {
  key: 'work',
  name: 'Work',
  description: 'Issues to pull requests',
  icon: { name: 'code', hue: 256 },
  phases: [
    { key: 'backlog', name: 'Backlog', kind: 'resting' },
    { key: 'planning', name: 'Planning', kind: 'working', autoStart: false, icon: { name: 'light-bulb', hue: 90 } },
  ],
  revision: 4,
  source: 'stored',
  editable: true,
  problems: [],
};

const BUGS: StoredBoard = { ...STORED, key: 'bugs', name: 'Bugs', icon: null };

const catalogOf = (boards: StoredBoard[]): BoardCatalogResponse => ({
  boards: boards.map(board => ({
    id: board.key,
    name: board.name,
    title: board.name,
    icon: board.icon ?? undefined,
    source: board.source,
    editable: board.editable,
    initialPhase: board.phases[0]!.key,
    phases: board.phases.map(({ key, name, kind, icon, autoStart, autoStartWhen }) => ({
      id: key,
      name,
      title: name,
      kind,
      icon: icon ?? undefined,
      autoStart,
      autoStartWhen: autoStartWhen ?? undefined,
      transitions: [],
    })),
  })),
});

/** A project whose server stores two boards, checks revisions, and holds each save until `answerSave` lets it go. */
function boardServer({ canEdit = true }: { canEdit?: boolean } = {}) {
  const boards = new Map([STORED, BUGS].map(board => [board.key, board]));
  let catalogReads = 0;
  const saves: ReplaceBoardBody[] = [];
  const held: ((answer: 'answer' | 'lose') => void)[] = [];
  server.use(
    http.get(`${API}/boards`, () => {
      catalogReads += 1;
      return HttpResponse.json(catalogOf([...boards.values()]));
    }),
    http.get(`${API}/intake-routes`, () => HttpResponse.json({ intakeRoutes: [], canEdit })),
    http.get<{ key: string }>(`${API}/boards/:key`, ({ params }) =>
      HttpResponse.json({ board: boards.get(params.key)!, canEdit } satisfies StoredBoardResponse),
    ),
    http.patch<{ key: string }, ReplaceBoardBody>(`${API}/boards/:key`, async ({ request, params }) => {
      const body = await request.json();
      saves.push(body);
      const answer = await new Promise<'answer' | 'lose'>(resolve => held.push(resolve));
      const stored = boards.get(params.key)!;
      if (body.expectedRevision !== stored.revision) {
        return HttpResponse.json({ error: 'revision_mismatch', message: 'Board changed' }, { status: 409 });
      }
      const board: StoredBoard = {
        ...stored,
        ...body,
        // An icon left out keeps the stored one, as on the server.
        icon: body.icon === undefined ? stored.icon : body.icon,
        // The wire checks a phase's start rules on the way in, so the sent type is wider than the stored one.
        phases: body.phases as StoredBoard['phases'],
        description: body.description ?? null,
        revision: body.expectedRevision + 1,
      };
      boards.set(params.key, board);
      if (answer === 'lose') return HttpResponse.error();
      return HttpResponse.json({ board, canEdit } satisfies StoredBoardResponse);
    }),
  );
  return {
    saves,
    catalogReads: () => catalogReads,
    answerSave: async () => {
      await waitFor(() => expect(held).not.toHaveLength(0));
      held.shift()!('answer');
    },
    /** Stores the save, but the connection drops before its answer gets back. */
    loseAnswer: async () => {
      await waitFor(() => expect(held).not.toHaveLength(0));
      held.shift()!('lose');
    },
    /** Someone else saves the Work board. */
    changeElsewhere: (change: Partial<StoredBoard>) => {
      const board = boards.get('work')!;
      boards.set('work', { ...board, ...change, revision: board.revision! + 1 });
    },
  };
}

function renderBoard() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MastraReactProvider baseUrl={TEST_BASE_URL}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </MastraReactProvider>
  );
  return renderHook(
    () => ({
      canEdit: useCanEditBoard(FP, 'work'),
      board: useBoardCatalog(FP).data?.[0],
      bugs: useBoardCatalog(FP).data?.[1],
      // The column header and the sidebar each hold their own.
      column: useEditBoardMutation(FP, 'work'),
      sidebar: useEditBoardMutation(FP, 'work'),
      bugsSidebar: useEditBoardMutation(FP, 'bugs'),
      setup: usePhaseSetup(FP, 'work'),
    }),
    { wrapper },
  );
}

const settled = (promise: Promise<unknown>) =>
  promise.then(
    () => 'saved',
    (error: Error) => error.message,
  );

describe('Editing a board outside its settings', () => {
  describe('when a phase is renamed', () => {
    it('shows the name at once and saves the rest of the board as it was', async () => {
      const { saves, answerSave } = boardServer();
      const { result } = renderBoard();
      await waitFor(() => expect(result.current.canEdit).toBe(true));

      let renaming!: Promise<string>;
      act(() => {
        renaming = settled(result.current.column.mutateAsync({ phase: { id: 'planning', name: 'Design' } }));
      });
      await waitFor(() => expect(result.current.board?.phases[1]?.title).toBe('Design'));

      await answerSave();
      expect(await act(() => renaming)).toBe('saved');
      expect(saves).toEqual([
        {
          name: 'Work',
          description: 'Issues to pull requests',
          phases: [STORED.phases[0], { ...STORED.phases[1], name: 'Design' }],
          expectedRevision: 4,
        },
      ]);
      expect(result.current.board).toMatchObject({
        icon: { name: 'code', hue: 256 },
        phases: [{ title: 'Backlog' }, { title: 'Design', icon: { name: 'light-bulb', hue: 90 } }],
      });
    });
  });

  describe('when someone else saved the board first', () => {
    it('puts the old icon back, and the next pick goes through', async () => {
      const { saves, answerSave, changeElsewhere } = boardServer();
      const { result } = renderBoard();
      await waitFor(() => expect(result.current.canEdit).toBe(true));
      const pick = (icon: { name: string; hue?: number }) => {
        let picking!: Promise<string>;
        act(() => {
          picking = settled(result.current.column.mutateAsync({ phase: { id: 'planning', icon } }));
        });
        return picking;
      };

      const first = pick({ name: 'rocket' });
      await waitFor(() => expect(result.current.board?.phases[1]?.icon).toEqual({ name: 'rocket' }));
      changeElsewhere({ name: 'Delivery' });
      await answerSave();
      expect(await act(() => first)).toBe('Board changed');
      await waitFor(() =>
        expect(result.current.board).toMatchObject({
          title: 'Delivery',
          phases: [{}, { icon: { name: 'light-bulb', hue: 90 } }],
        }),
      );

      const second = pick({ name: 'rocket' });
      await answerSave();
      expect(await act(() => second)).toBe('saved');
      // The save starts from the board the other person stored, so their name stays.
      expect(saves[1]).toMatchObject({ name: 'Delivery', expectedRevision: 5 });
    });
  });

  describe("when a save's answer is lost", () => {
    it('saves the next edit from the board the server stored', async () => {
      const { saves, answerSave, loseAnswer } = boardServer();
      const { result } = renderBoard();
      await waitFor(() => expect(result.current.canEdit).toBe(true));

      let edits!: Promise<string>[];
      act(() => {
        edits = [
          settled(result.current.column.mutateAsync({ phase: { id: 'planning', name: 'Design' } })),
          settled(result.current.sidebar.mutateAsync({ name: 'Delivery' })),
        ];
      });
      await loseAnswer();
      expect(await act(() => edits[0]!)).not.toBe('saved');
      await answerSave();
      expect(await act(() => edits[1]!)).toBe('saved');
      expect(saves[1]).toMatchObject({ expectedRevision: 5, phases: [{}, { name: 'Design' }] });
    });
  });

  describe('when automatic start is turned off', () => {
    it('drops its condition at once, as the save does', async () => {
      const { saves, answerSave, changeElsewhere } = boardServer();
      const lowEffort = {
        operator: 'AND' as const,
        conditions: [{ field: 'effort', operator: 'equals' as const, value: 'low' }],
      };
      changeElsewhere({
        phases: [STORED.phases[0]!, { ...STORED.phases[1]!, autoStart: true, autoStartWhen: lowEffort }],
      });
      const { result } = renderBoard();
      await waitFor(() => expect(result.current.canEdit).toBe(true));
      expect(result.current.board?.phases[1]).toMatchObject({ autoStart: true, autoStartWhen: lowEffort });

      let switching!: Promise<string>;
      act(() => {
        switching = settled(result.current.column.mutateAsync({ phase: { id: 'planning', autoStart: false } }));
      });
      await waitFor(() => expect(result.current.board?.phases[1]?.autoStart).toBe(false));
      expect(result.current.board?.phases[1]?.autoStartWhen).toBeUndefined();

      await answerSave();
      expect(await act(() => switching)).toBe('saved');
      expect(saves[0]?.phases[1]).toMatchObject({ autoStart: false, autoStartWhen: null });
    });
  });

  describe('when an edit is refused while another waits behind it', () => {
    it('undoes the refused one only', async () => {
      const { answerSave, changeElsewhere } = boardServer();
      const { result } = renderBoard();
      await waitFor(() => expect(result.current.canEdit).toBe(true));

      let icon!: Promise<string>;
      let name!: Promise<string>;
      act(() => {
        icon = settled(result.current.column.mutateAsync({ phase: { id: 'planning', icon: { name: 'rocket' } } }));
        name = settled(result.current.column.mutateAsync({ phase: { id: 'planning', name: 'Design' } }));
      });
      await waitFor(() =>
        expect(result.current.board?.phases[1]).toMatchObject({ title: 'Design', icon: { name: 'rocket' } }),
      );

      changeElsewhere({});
      await answerSave();
      expect(await act(() => icon)).toBe('Board changed');
      // The rename is still on its way, and still shown.
      await waitFor(() =>
        expect(result.current.board?.phases[1]).toMatchObject({
          title: 'Design',
          icon: { name: 'light-bulb', hue: 90 },
        }),
      );

      await answerSave();
      expect(await act(() => name)).toBe('saved');
      expect(result.current.board?.phases[1]).toMatchObject({
        title: 'Design',
        icon: { name: 'light-bulb', hue: 90 },
      });
    });
  });

  describe('when another board is saved meanwhile', () => {
    it('keeps showing the edit still on its way', async () => {
      const { answerSave, catalogReads } = boardServer();
      const { result } = renderBoard();
      await waitFor(() => expect(result.current.canEdit).toBe(true));

      let work!: Promise<string>;
      let bugs!: Promise<string>;
      act(() => {
        work = settled(result.current.sidebar.mutateAsync({ name: 'Delivery' }));
      });
      await waitFor(() => expect(result.current.board?.title).toBe('Delivery'));
      const reads = catalogReads();
      act(() => {
        bugs = settled(result.current.bugsSidebar.mutateAsync({ name: 'Defects' }));
      });
      await waitFor(() => expect(result.current.bugs?.title).toBe('Defects'));

      await answerSave();
      expect(await act(() => work)).toBe('saved');
      // The catalog is read again, and still has the old name of the other board.
      await waitFor(() => expect(catalogReads()).toBeGreaterThan(reads));
      await act(() => new Promise(resolve => setTimeout(resolve, 50)));
      expect(result.current).toMatchObject({ board: { title: 'Delivery' }, bugs: { title: 'Defects' } });

      await answerSave();
      expect(await act(() => bugs)).toBe('saved');
      expect(result.current).toMatchObject({ board: { title: 'Delivery' }, bugs: { title: 'Defects' } });
    });
  });

  describe('when edits start in several places at once', () => {
    it('saves them one after the other', async () => {
      const { saves, answerSave } = boardServer();
      const { result } = renderBoard();
      await waitFor(() =>
        expect(result.current.setup.forPhase({ id: 'planning' }).autoStart.setAutoStart).toBeDefined(),
      );

      let edits!: Promise<string>[];
      act(() => {
        edits = [
          settled(result.current.setup.forPhase({ id: 'planning' }).autoStart.setAutoStart!(true)),
          settled(result.current.column.mutateAsync({ phase: { id: 'planning', name: 'Design' } })),
          settled(result.current.sidebar.mutateAsync({ name: 'Delivery', icon: null })),
        ];
      });
      await answerSave();
      expect(await act(() => edits[0]!)).toBe('saved');
      // The first save's answer leaves the edits still waiting on screen.
      expect(result.current.board).toMatchObject({
        title: 'Delivery',
        phases: [{}, { title: 'Design', autoStart: true }],
      });
      await answerSave();
      await answerSave();
      expect(await act(() => Promise.all(edits))).toEqual(['saved', 'saved', 'saved']);

      expect(saves.map(save => save.expectedRevision)).toEqual([4, 5, 6]);
      expect(saves[2]).toMatchObject({
        name: 'Delivery',
        icon: null,
        phases: [{}, { key: 'planning', name: 'Design', autoStart: true }],
      });
      expect(result.current.board).toMatchObject({
        title: 'Delivery',
        phases: [{}, { title: 'Design', autoStart: true }],
      });
      expect(result.current.board?.icon).toBeUndefined();
    });
  });

  describe('when the caller may not edit boards', () => {
    it('offers no edit', async () => {
      boardServer({ canEdit: false });
      const { result } = renderBoard();
      await waitFor(() => expect(result.current.setup.intakeRoutes.isSuccess && result.current.board).toBeTruthy());
      expect(result.current.canEdit).toBe(false);
    });
  });
});
