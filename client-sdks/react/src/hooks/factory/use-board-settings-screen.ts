import type {
  BoardCatalogResponse,
  BoardPhasesRequest,
  InstalledBoardInfo,
  IntakeDryRunBody,
  IntakeDryRunResponse,
  IntakeNotRoutedResponse,
  IntakeOrderResponse,
  IntakeRerouteApplyResponse,
  IntakeRerouteResponse,
  IntakeRouteAgainResponse,
  IntakeRouteListResponse,
  IntakeSkippedResponse,
  IntakeTestBody,
  IntakeTestResponse,
  ReplaceBoardBody,
  StoredBoardResponse,
} from '@mastra/client-js';
import { FactoryRequestError } from '@mastra/client-js';
import { useCallback, useEffect, useMemo, useRef } from 'react';

import {
  useApplyReroute,
  useDeleteBoardMutation,
  useIntakeDryRunPreview,
  useIntakeDryRunQuery,
  useIntakeOrderQuery,
  useIntakeRouteWriter,
  useIntakeTest,
  useIntakeTestQuery,
  useNotRoutedQuery,
  useResetBoardMutation,
  useReroutePreview,
  useRouteAgain,
  useSaveIntakeOrder,
  useSkippedRulesQuery,
} from './use-board-settings';
import type { IntakeRouteWriteResult, RouteWrite } from './use-board-settings';
import {
  useBoardAgents,
  useBoardCatalog,
  useBoardModelPacks,
  useBoardQuery,
  useIntakeRoutesQuery,
  useSaveBoardMutation,
} from './use-boards';
import { useAvailableModelsQuery } from './use-factory-web';
import type { AvailableModelOption } from './use-factory-web';
import { useBoardPhasesQuery } from './use-work-items';

/**
 * What a screen shows from its reads: nothing yet, why it can't, or what it takes. The host picks the skeleton, the
 * error or the loaded part from `status`.
 */
export type ScreenState<Data, Failure = FactoryRequestError> =
  | { status: 'pending' }
  | { status: 'error'; error: Failure }
  | { status: 'success'; data: Data };

/** The model packs a phase panel offers, as far as they are known. */
export type BoardModelPacksState =
  | { status: 'loading' }
  | { status: 'error'; onRetry: () => void }
  /** `packs` is empty when the project's work-item runs share none. */
  | {
      status: 'ready';
      packs: NonNullable<BoardCatalogResponse['modelPacks']>;
      defaultPackId: string | undefined;
    };

/** What a board's phase panel offers to run a phase on: `BoardCanvas`'s and `PhasePanel`'s `runners`. */
export interface BoardPhaseRunners {
  agents?: BoardCatalogResponse['agents'];
  /** Absent from a project whose catalog lists no packs: it serves no phase models. */
  modelPacks?: BoardModelPacksState;
  models?: AvailableModelOption[];
}

/**
 * The agents, packs and models a board's phase panel offers. The models load only while a phase panel is open in a
 * project that shares packs: a gateway's catalog has thousands, and the panel shows them on a code agent's working
 * phase.
 */
export function useBoardPhaseRunners(
  factoryProjectId: string | undefined,
  { phaseOpen }: { phaseOpen: boolean },
): BoardPhaseRunners {
  const agents = useBoardAgents(factoryProjectId).data;
  const packs = useBoardModelPacks(factoryProjectId);
  // A retry in flight shows as loading, not as the old error.
  const modelPacks: BoardModelPacksState | undefined =
    packs.data && !packs.isError
      ? packs.data.modelPacks && {
          status: 'ready',
          packs: packs.data.modelPacks,
          defaultPackId: packs.data.defaultModelPackId ?? undefined,
        }
      : packs.isError && !packs.isFetching
        ? { status: 'error', onRetry: () => void packs.refetch() }
        : { status: 'loading' };
  const offersModels = phaseOpen && modelPacks?.status === 'ready' && modelPacks.packs.length > 0;
  const models = useAvailableModelsQuery({ factoryProjectId, enabled: offersModels }).data;
  return { agents, modelPacks, models };
}

/** What a board's settings side panel shows: `CanvasFocus` from `@mastra/playground-ui`. */
export type BoardSettingsFocus =
  | { rule: string; test?: string }
  | { newRule: { on?: string; into?: string; board?: string } }
  | { test: string };

/** What a board's settings canvas draws: `BoardCanvas`'s values. */
export interface BoardSettingsData {
  response: StoredBoardResponse;
  boards: InstalledBoardInfo[];
  /** Undefined when the rules couldn't be read. */
  rules: IntakeRouteListResponse | undefined;
  order: IntakeOrderResponse | undefined;
  dryRun: IntakeDryRunResponse | undefined;
  skipped: IntakeSkippedResponse | undefined;
  cards: { phase: string; total: number }[] | undefined;
  tested: IntakeTestResponse | undefined;
  runners: BoardPhaseRunners;
}

/** What a board's settings canvas sends: `BoardCanvas`'s writes. */
export interface BoardSettingsActions {
  onSave: (body: ReplaceBoardBody) => Promise<StoredBoardResponse>;
  onReset: (revision: number) => Promise<StoredBoardResponse>;
  onDelete: (revision: number) => Promise<void>;
  onReload: () => void;
}

export type BoardSettingsScreen = (
  | ScreenState<BoardSettingsData>
  /** The project has no such board installed: `BoardCanvas.Unavailable`. */
  | { status: 'missing' }
) & {
  actions: BoardSettingsActions;
  /** Whether a reload of the board is on its way, for the error's retry. */
  retrying: boolean;
};

/**
 * Everything a board's settings canvas reads and writes. It shows once the board and the rules settle; the catalog
 * fills in the other boards, agents and model packs when it answers. Rules that can't be read leave the canvas without
 * them, and only the board failing is an error.
 */
export function useBoardSettingsScreen(
  factoryProjectId: string | undefined,
  {
    boardId,
    phases,
    phaseKey,
    focus,
    onDeleted,
  }: {
    boardId: string;
    /** The cards view the canvas counts each phase's cards from. */
    phases: BoardPhasesRequest;
    /** The phase whose panel is open, if any. */
    phaseKey: string | undefined;
    /** What the canvas's side panel shows: a rule, a new rule, or an item under test. */
    focus: BoardSettingsFocus | undefined;
    /** Runs once the board is deleted, with the boards as last read: where the page goes next. */
    onDeleted: (boards: InstalledBoardInfo[]) => void;
  },
): BoardSettingsScreen {
  // The canvas lights up where a test's item goes; a rule opened from a test doesn't.
  const test = focus && 'test' in focus && !('rule' in focus) ? focus.test : undefined;
  // A phase's models matter only while its panel shows, not behind a rule or a test.
  const phaseOpen = phaseKey !== undefined && !focus;
  const board = useBoardQuery(factoryProjectId, boardId);
  const catalog = useBoardCatalog(factoryProjectId);
  const routes = useIntakeRoutesQuery(factoryProjectId);
  const order = useIntakeOrderQuery(factoryProjectId).data;
  const skipped = useSkippedRulesQuery(factoryProjectId).data;
  const dryRun = useIntakeDryRunQuery(factoryProjectId).data;
  const cards = useBoardPhasesQuery(factoryProjectId, phases).data;
  const tested = useIntakeTestQuery(factoryProjectId, test).data;
  const runners = useBoardPhaseRunners(factoryProjectId, { phaseOpen });
  const save = useSaveBoardMutation(factoryProjectId, boardId);
  const reset = useResetBoardMutation(factoryProjectId, boardId);
  const remove = useDeleteBoardMutation(factoryProjectId, boardId, () => onDeleted(catalog.data ?? []));

  const actions: BoardSettingsActions = {
    onSave: save.mutateAsync,
    onReset: reset.mutateAsync,
    onDelete: remove.mutateAsync,
    onReload: () => void board.refetch(),
  };
  const common = { actions, retrying: board.isFetching };
  // A failed background refetch keeps the board on screen, and with it any unsaved edits.
  if (board.isError && !board.data) {
    return board.error instanceof FactoryRequestError && board.error.code === 'board_not_found'
      ? { ...common, status: 'missing' }
      : { ...common, status: 'error', error: board.error };
  }
  // The catalog doesn't hold the canvas back: the runners say what is still loading.
  if (!board.data || routes.isPending) return { ...common, status: 'pending' };
  return {
    ...common,
    status: 'success',
    data: {
      response: board.data,
      boards: catalog.data ?? [],
      rules: routes.data,
      order,
      dryRun,
      skipped,
      cards: cards?.phases,
      tested,
      runners,
    },
  };
}

/** What a board's routing page draws: `RoutingPage`'s values. */
export interface BoardRoutingData {
  order: IntakeOrderResponse;
  boards: InstalledBoardInfo[];
  rules: IntakeRouteListResponse | undefined;
  dryRun: IntakeDryRunResponse | undefined;
  skipped: IntakeSkippedResponse | undefined;
  reroute: IntakeRerouteResponse | undefined;
}

/** The items no board took, a page at a time: `RoutingNotRoutedCard`'s values and writes. */
export interface NotRoutedData {
  pages: IntakeNotRoutedResponse[];
  boards: InstalledBoardInfo[];
  hasMore: boolean;
  onLoadMore: () => Promise<unknown>;
  onRouteAgain: (decisionId: string) => Promise<IntakeRouteAgainResponse>;
}

export type BoardRoutingScreen = ScreenState<BoardRoutingData> & {
  notRouted: ScreenState<NotRoutedData>;
  actions: {
    onSaveOrder: (boardKeys: string[]) => Promise<IntakeOrderResponse>;
    onApplyReroute: () => Promise<IntakeRerouteApplyResponse>;
  };
};

/**
 * Everything a board's routing page reads and writes. It shows once the intake order, the rules and the catalog
 * settle; only the order failing is an error. Not routed loads and fails on its own.
 */
export function useBoardRoutingScreen(factoryProjectId: string | undefined): BoardRoutingScreen {
  const order = useIntakeOrderQuery(factoryProjectId);
  const routes = useIntakeRoutesQuery(factoryProjectId);
  const catalog = useBoardCatalog(factoryProjectId);
  const dryRun = useIntakeDryRunQuery(factoryProjectId).data;
  const skipped = useSkippedRulesQuery(factoryProjectId).data;
  const reroute = useReroutePreview(factoryProjectId).data;
  const notRouted = useNotRoutedQuery(factoryProjectId);
  const saveOrder = useSaveIntakeOrder(factoryProjectId);
  const applyReroute = useApplyReroute(factoryProjectId);
  const routeAgain = useRouteAgain(factoryProjectId);
  const boards = catalog.data ?? [];

  const common = {
    notRouted: notRouted.data
      ? {
          status: 'success' as const,
          data: {
            pages: notRouted.data.pages,
            boards,
            hasMore: notRouted.hasNextPage,
            // The card follows the next page's request, so a failed one rejects.
            onLoadMore: () => notRouted.fetchNextPage({ throwOnError: true }),
            onRouteAgain: routeAgain.mutateAsync,
          },
        }
      : notRouted.isError
        ? { status: 'error' as const, error: notRouted.error }
        : { status: 'pending' as const },
    actions: {
      onSaveOrder: saveOrder.mutateAsync,
      onApplyReroute: () => applyReroute.mutateAsync(),
    },
  };
  // A failed background refetch keeps the order on screen, and with it an unsaved reorder.
  if (order.isError && !order.data) return { ...common, status: 'error', error: order.error };
  if (!order.data || routes.isPending || catalog.isPending) return { ...common, status: 'pending' };
  return {
    ...common,
    status: 'success',
    data: { order: order.data, boards, rules: routes.data, dryRun, skipped, reroute },
  };
}

/** What a rule's side panel draws: `RulePanel`'s values. */
export interface IntakeRuleFocusData {
  rules: IntakeRouteListResponse;
  boards: InstalledBoardInfo[];
  surroundings: {
    order: IntakeOrderResponse | undefined;
    skipped: IntakeSkippedResponse | undefined;
    dryRun: IntakeDryRunResponse | undefined;
    retestWas: IntakeTestResponse | undefined;
  };
}

export type IntakeRuleFocus = ScreenState<IntakeRuleFocusData, Error> & {
  actions: {
    onWrite: (writes: RouteWrite[]) => Promise<IntakeRouteWriteResult>;
    onPreview: (body: IntakeDryRunBody) => Promise<IntakeDryRunResponse>;
    onRetest: (body: IntakeTestBody) => Promise<IntakeTestResponse>;
  };
};

/**
 * Everything a rule's side panel reads and writes. `backTo` is the test the rule was opened from: the panel retests
 * it after a save.
 */
export function useIntakeRuleFocus(factoryProjectId: string | undefined, backTo?: string): IntakeRuleFocus {
  const routes = useIntakeRoutesQuery(factoryProjectId);
  const boards = useBoardCatalog(factoryProjectId);
  const order = useIntakeOrderQuery(factoryProjectId).data;
  const skipped = useSkippedRulesQuery(factoryProjectId).data;
  const dryRun = useIntakeDryRunQuery(factoryProjectId).data;
  const retestWas = useIntakeTestQuery(factoryProjectId, backTo).data;
  const onWrite = useIntakeRouteWriter(factoryProjectId);
  const preview = useIntakeDryRunPreview(factoryProjectId);
  const retest = useIntakeTest(factoryProjectId);

  const actions = { onWrite, onPreview: preview.mutateAsync, onRetest: retest.mutateAsync };
  const failed = (!routes.data && routes.error) || (!boards.data && boards.error);
  if (failed) return { actions, status: 'error', error: failed };
  if (!routes.data || !boards.data) return { actions, status: 'pending' };
  return {
    actions,
    status: 'success',
    data: { rules: routes.data, boards: boards.data, surroundings: { order, skipped, dryRun, retestWas } },
  };
}

/** What a test's side panel draws: `TestPanel`'s values. */
export interface IntakeTestFocusData {
  result: IntakeTestResponse;
  boards: InstalledBoardInfo[];
}

/** Where an item lands under the rules, for a test's side panel. */
export function useIntakeTestFocus(
  factoryProjectId: string | undefined,
  subject: string,
): ScreenState<IntakeTestFocusData> {
  const test = useIntakeTestQuery(factoryProjectId, subject);
  const boards = useBoardCatalog(factoryProjectId).data;
  if (test.error && !test.data) return { status: 'error', error: test.error };
  if (!test.data) return { status: 'pending' };
  return { status: 'success', data: { result: test.data, boards: boards ?? [] } };
}

/** Whether a screen holds unsaved edits, as its editor reports them, for the host's navigation guard. */
export interface UnsavedEdits {
  /** Read by the host's navigation blocker when a navigation starts. */
  isDirty: () => boolean;
  /** The editor's report: `BoardCanvas`'s `onDirtyChange`. */
  onDirtyChange: (dirty: boolean) => void;
  /** Lets the next navigation through, as after a delete that leaves nothing to save. */
  release: () => void;
  /**
   * Whether a navigation should wait for the user: only with unsaved edits, and only when it leaves the editor's page.
   * `from` and `to` are the page each location shows (the host's own key, such as the board a settings path names),
   * undefined off it; moving within the page, between its phases, rules and tests, stays.
   */
  blocksLeave: (from: string | undefined, to: string | undefined) => boolean;
}

/**
 * Tracks the unsaved edits an editor reports, and asks before the tab reloads or closes while there are some. The
 * host blocks its own router's navigations with `isDirty`.
 */
export function useUnsavedEdits(): UnsavedEdits {
  const dirty = useRef(false);
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (dirty.current) event.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);
  const onDirtyChange = useCallback((next: boolean) => {
    dirty.current = next;
  }, []);
  return useMemo(
    () => ({
      isDirty: () => dirty.current,
      onDirtyChange,
      release: () => {
        dirty.current = false;
      },
      blocksLeave: (from: string | undefined, to: string | undefined) =>
        dirty.current && (to === undefined || to !== from),
    }),
    [onDirtyChange],
  );
}
