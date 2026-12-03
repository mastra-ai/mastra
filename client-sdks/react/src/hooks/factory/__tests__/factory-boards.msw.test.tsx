// @vitest-environment jsdom
import { FactoryRequestError } from '@mastra/client-js';
import { isCancelledError, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';

import { MastraReactProvider } from '../../../mastra-react-provider';
import { server } from '../../../test/msw-server';
import { TEST_BASE_URL } from '../../../test/render';
import { factoryKeys } from '../keys';
import { useBoardCatalog, useBoardQuery, useCanEditBoards, useSaveBoardMutation } from '../use-boards';
import { usePhaseSetup } from '../use-phase-setup';

const FP = 'fp-1';
const API = `${TEST_BASE_URL}/web/factory/projects/${FP}`;

const catalog = (title: string) => ({
  boards: [{ id: 'work', title, source: 'code', editable: true, problems: [], initialPhase: 'backlog', phases: [] }],
  problems: [],
});

const stored = (revision: number) => ({ board: { key: 'work', name: 'Work', phases: [], revision }, canEdit: true });

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MastraReactProvider baseUrl={TEST_BASE_URL}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </MastraReactProvider>
  );
  return { queryClient, wrapper };
}

describe('Factory board definition hooks', () => {
  describe('when a board is saved', () => {
    it('keeps the saved board and reads the catalog again', async () => {
      let title = 'Work';
      server.use(
        http.get(`${API}/boards`, () => HttpResponse.json(catalog(title))),
        http.get(`${API}/boards/work`, () => HttpResponse.json(stored(1))),
        http.patch(`${API}/boards/work`, () => {
          title = 'Renamed';
          return HttpResponse.json(stored(2));
        }),
      );
      const { queryClient, wrapper } = setup();
      const { result } = renderHook(
        () => ({
          boards: useBoardCatalog(FP),
          board: useBoardQuery(FP, 'work'),
          save: useSaveBoardMutation(FP, 'work'),
        }),
        { wrapper },
      );
      await waitFor(() => expect(result.current.boards.data?.[0]?.title).toBe('Work'));
      await act(() => result.current.save.mutateAsync({ name: 'Renamed', phases: [], expectedRevision: 1 }));
      expect(queryClient.getQueryData(factoryKeys.board(FP, 'work'))).toMatchObject({ board: { revision: 2 } });
      await waitFor(() => expect(result.current.boards.data?.[0]?.title).toBe('Renamed'));
    });
  });

  describe('when a read sent before the save answers after it', () => {
    it('keeps the saved revision and cancels the read', async () => {
      let answerRead!: () => void;
      const readHeld = new Promise<void>(resolve => {
        answerRead = resolve;
      });
      server.use(
        http.get(`${API}/boards/work`, async () => {
          await readHeld;
          return HttpResponse.json(stored(1));
        }),
        http.patch(`${API}/boards/work`, () => HttpResponse.json(stored(2))),
      );
      const { queryClient, wrapper } = setup();
      const { result } = renderHook(() => useSaveBoardMutation(FP, 'work'), { wrapper });
      // Its outcome is taken at once: a rejection left for later would be unhandled.
      const read = queryClient
        .fetchQuery({
          queryKey: factoryKeys.board(FP, 'work'),
          queryFn: async () => {
            const response = await fetch(`${API}/boards/work`);
            return response.json();
          },
        })
        .catch((error: unknown) => error);
      await act(() => result.current.mutateAsync({ name: 'Work', phases: [], expectedRevision: 1 }));
      answerRead();
      expect(isCancelledError(await read)).toBe(true);
      expect(queryClient.getQueryData(factoryKeys.board(FP, 'work'))).toMatchObject({ board: { revision: 2 } });
    });
  });

  describe('when someone saved the board first', () => {
    it('refuses with revision_mismatch', async () => {
      server.use(
        http.patch(`${API}/boards/work`, () =>
          HttpResponse.json({ error: 'revision_mismatch', message: 'Board changed' }, { status: 409 }),
        ),
      );
      const { result } = renderHook(() => useSaveBoardMutation(FP, 'work'), { wrapper: setup().wrapper });
      const refused = await result.current
        .mutateAsync({ name: 'Work', phases: [], expectedRevision: 1 })
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(FactoryRequestError);
      expect(refused).toMatchObject({ status: 409, code: 'revision_mismatch' });
    });
  });

  describe('when the intake routes answer', () => {
    it('reads whether the caller may edit boards off them', async () => {
      server.use(http.get(`${API}/intake-routes`, () => HttpResponse.json({ intakeRoutes: [], canEdit: true })));
      const { result } = renderHook(() => useCanEditBoards(FP), { wrapper: setup().wrapper });
      await waitFor(() => expect(result.current).toBe(true));
    });
  });

  describe('when the catalog marks the board read-only', () => {
    it('offers no auto-start switch, even to someone who may edit boards', async () => {
      server.use(
        http.get(`${API}/boards`, () =>
          HttpResponse.json({ ...catalog('Review'), boards: [{ ...catalog('Review').boards[0], editable: false }] }),
        ),
        http.get(`${API}/intake-routes`, () => HttpResponse.json({ intakeRoutes: [], canEdit: true })),
      );
      const { result } = renderHook(() => usePhaseSetup(FP, 'work'), { wrapper: setup().wrapper });
      const phase = { id: 'review', autoStart: false };
      await waitFor(() => {
        expect(result.current.intakeRoutes.data?.canEdit).toBe(true);
        expect(result.current.forPhase(phase).boards).toHaveLength(1);
      });
      expect(result.current.forPhase(phase).autoStart.setAutoStart).toBeUndefined();
    });
  });

  describe('when the catalog does not list the board', () => {
    it('offers no auto-start switch', async () => {
      server.use(
        http.get(`${API}/boards`, () =>
          HttpResponse.json({ ...catalog('Other'), boards: [{ ...catalog('Other').boards[0], id: 'other' }] }),
        ),
        http.get(`${API}/intake-routes`, () => HttpResponse.json({ intakeRoutes: [], canEdit: true })),
      );
      const { result } = renderHook(() => usePhaseSetup(FP, 'work'), { wrapper: setup().wrapper });
      const phase = { id: 'backlog', autoStart: false };
      await waitFor(() => {
        expect(result.current.intakeRoutes.data?.canEdit).toBe(true);
        expect(result.current.forPhase(phase).boards).toHaveLength(1);
      });
      expect(result.current.forPhase(phase).autoStart.setAutoStart).toBeUndefined();
    });
  });

  /** Switches a phase on a board the catalog offers, while the stored board read before saving answers `access`. */
  async function switchAgainst(access: { editable: boolean; canEdit: boolean }) {
    let saves = 0;
    server.use(
      http.get(`${API}/boards`, () => HttpResponse.json(catalog('Work'))),
      http.get(`${API}/intake-routes`, () => HttpResponse.json({ intakeRoutes: [], canEdit: true })),
      http.get(`${API}/boards/work`, () =>
        HttpResponse.json({
          board: { key: 'work', name: 'Work', phases: [], revision: 1, editable: access.editable },
          canEdit: access.canEdit,
        }),
      ),
      http.patch(`${API}/boards/work`, () => {
        saves += 1;
        return HttpResponse.json({ board: { key: 'work', name: 'Work', phases: [], revision: 2 } });
      }),
    );
    const { result } = renderHook(() => usePhaseSetup(FP, 'work'), { wrapper: setup().wrapper });
    const phase = { id: 'backlog', autoStart: false };
    await waitFor(() => expect(result.current.forPhase(phase).autoStart.setAutoStart).toBeDefined());
    let switching!: Promise<unknown>;
    act(() => {
      switching = result.current.forPhase(phase).autoStart.setAutoStart!(true);
    });
    const refusal = await act(() =>
      switching.then(
        () => undefined,
        (error: unknown) => error,
      ),
    );
    return { refusal, saves, shown: result.current.forPhase(phase).autoStart.autoStart };
  }

  describe('when the stored board turns out read-only', () => {
    it('refuses the switch without saving', async () => {
      const { refusal, saves, shown } = await switchAgainst({ editable: false, canEdit: true });
      expect(refusal).toBeInstanceOf(Error);
      expect(saves).toBe(0);
      expect(shown).toBe(false);
    });
  });

  describe('when the stored board says the caller may not edit it', () => {
    it('refuses the switch without saving', async () => {
      const { refusal, saves, shown } = await switchAgainst({ editable: true, canEdit: false });
      expect(refusal).toBeInstanceOf(Error);
      expect(saves).toBe(0);
      expect(shown).toBe(false);
    });
  });

  describe('when a second phase is switched while the first one saves', () => {
    it('saves them in order, each phase showing its switch until its own save settles', async () => {
      const phaseA = { key: 'a', name: 'A', autoStart: false, autoStartWhen: null };
      const phaseB = { key: 'b', name: 'B', autoStart: false, autoStartWhen: null };
      const saved: { expectedRevision: number; phases: (typeof phaseA)[] }[] = [];
      const answers: (() => void)[] = [];
      server.use(
        http.get(`${API}/boards`, () => HttpResponse.json(catalog('Work'))),
        http.get(`${API}/intake-routes`, () => HttpResponse.json({ intakeRoutes: [], canEdit: true })),
        http.get(`${API}/boards/work`, () =>
          HttpResponse.json({
            board: { key: 'work', name: 'Work', phases: [phaseA, phaseB], revision: 1, editable: true },
            canEdit: true,
          }),
        ),
        http.patch(`${API}/boards/work`, async ({ request }) => {
          const body = (await request.json()) as (typeof saved)[number];
          saved.push(body);
          await new Promise<void>(resolve => answers.push(resolve));
          return HttpResponse.json({
            board: {
              key: 'work',
              name: 'Work',
              phases: body.phases,
              revision: body.expectedRevision + 1,
              editable: true,
            },
            canEdit: true,
          });
        }),
      );
      const { result } = renderHook(() => usePhaseSetup(FP, 'work'), { wrapper: setup().wrapper });
      const a = { id: 'a', autoStart: false };
      const b = { id: 'b', autoStart: false };
      await waitFor(() => expect(result.current.forPhase(a).autoStart.setAutoStart).toBeDefined());

      let savingA!: Promise<unknown>;
      let savingB!: Promise<unknown>;
      act(() => {
        savingA = result.current.forPhase(a).autoStart.setAutoStart!(true);
      });
      act(() => {
        savingB = result.current.forPhase(b).autoStart.setAutoStart!(true);
      });
      await waitFor(() => expect(saved).toHaveLength(1));
      expect(saved[0]).toMatchObject({
        expectedRevision: 1,
        phases: [
          { key: 'a', autoStart: true },
          { key: 'b', autoStart: false },
        ],
      });
      expect(result.current.forPhase(a).autoStart.autoStart).toBe(true);
      expect(result.current.forPhase(b).autoStart.autoStart).toBe(true);

      // A's save settles: B is sent against the revision A stored, and still shows its switch.
      await act(async () => {
        answers[0]!();
        await savingA;
      });
      await waitFor(() => expect(saved).toHaveLength(2));
      expect(saved[1]).toMatchObject({
        expectedRevision: 2,
        phases: [
          { key: 'a', autoStart: true },
          { key: 'b', autoStart: true },
        ],
      });
      expect(result.current.forPhase(b).autoStart.autoStart).toBe(true);

      await act(async () => {
        answers[1]!();
        await savingB;
      });
      expect(result.current.forPhase(b).autoStart.autoStart).toBe(false);
    });
  });
});
