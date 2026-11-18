import type {
  BoardCatalogResponse,
  CreateBoardBody,
  Factory,
  FactoryRequestError,
  IntakeDryRunBody,
  IntakeDryRunResponse,
  IntakeNotRoutedResponse,
  IntakeOrderResponse,
  IntakeRerouteApplyResponse,
  IntakeRerouteResponse,
  IntakeRefreshResponse,
  IntakeRouteAgainResponse,
  IntakeRouteInfo,
  IntakeRouteInput,
  IntakeRoutePatch,
  IntakeSkippedResponse,
  IntakeTestBody,
  IntakeTestResponse,
  StoredBoardResponse,
} from '@mastra/client-js';
import {
  infiniteQueryOptions,
  queryOptions,
  skipToken,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type {
  InfiniteData,
  QueryKey,
  UseInfiniteQueryOptions,
  UseInfiniteQueryResult,
  UseMutationResult,
  UseQueryOptions,
  UseQueryResult,
} from '@tanstack/react-query';

import { useFactory } from './context';
import { factoryKeys } from './keys';
import { intakeRoutesQueryOptions } from './use-boards';

const NOT_ROUTED_PAGE = 20;

/** Reset a built-in or app board to its code definition; refused with `revision_mismatch` when someone saved it first. */
export function useResetBoardMutation(
  factoryProjectId: string | undefined,
  boardKey: string,
): UseMutationResult<StoredBoardResponse, FactoryRequestError, number> {
  const factory = useFactory(factoryProjectId);
  const queryClient = useQueryClient();
  return useMutation<StoredBoardResponse, FactoryRequestError, number>({
    mutationKey: factoryKeys.boardWrite(factoryProjectId, boardKey),
    mutationFn: expectedRevision => factory!.resetBoard(boardKey, expectedRevision),
    onSuccess: async response => {
      queryClient.setQueryData(factoryKeys.board(factoryProjectId, boardKey), response);
      await queryClient.invalidateQueries({ queryKey: factoryKeys.boardCatalog(factoryProjectId), exact: true });
    },
  });
}

/**
 * Create a board of the project's own. Refused with a 409 when the key is taken: `code_board` for a key
 * Factory keeps, and `board_exists` for one the project already uses.
 */
export function useCreateBoardMutation(
  factoryProjectId: string | undefined,
): UseMutationResult<StoredBoardResponse, FactoryRequestError, CreateBoardBody> {
  const factory = useFactory(factoryProjectId);
  const queryClient = useQueryClient();
  return useMutation<StoredBoardResponse, FactoryRequestError, CreateBoardBody>({
    mutationFn: body => factory!.createBoard(body),
    onSuccess: async response => {
      queryClient.setQueryData(factoryKeys.board(factoryProjectId, response.board.key), response);
      await queryClient.invalidateQueries({ queryKey: factoryKeys.boardCatalog(factoryProjectId), exact: true });
    },
  });
}

/**
 * Delete a board no card sits on; refused with `revision_mismatch` when someone changed it since
 * `expectedRevision`. `onDeleted` runs before the board leaves the cache, so the caller can leave
 * the board while whatever shows it is still mounted.
 */
export function useDeleteBoardMutation(
  factoryProjectId: string | undefined,
  boardKey: string,
  onDeleted: () => void,
): UseMutationResult<void, FactoryRequestError, number> {
  const factory = useFactory(factoryProjectId);
  const queryClient = useQueryClient();
  return useMutation<void, FactoryRequestError, number>({
    mutationKey: factoryKeys.boardWrite(factoryProjectId, boardKey),
    mutationFn: expectedRevision => factory!.deleteBoard(boardKey, expectedRevision),
    onSuccess: async () => {
      // The list still names the board until it is read again, and what shows next is picked from it.
      queryClient.setQueryData<BoardCatalogResponse>(
        factoryKeys.boardCatalog(factoryProjectId),
        catalog => catalog && { ...catalog, boards: catalog.boards.filter(board => board.id !== boardKey) },
      );
      onDeleted();
      queryClient.removeQueries({ queryKey: factoryKeys.board(factoryProjectId, boardKey), exact: true });
      await queryClient.invalidateQueries({ queryKey: factoryKeys.boardCatalog(factoryProjectId), exact: true });
    },
  });
}

export type RouteWrite =
  | { kind: 'create'; route: IntakeRouteInput }
  | { kind: 'update'; id: string; patch: IntakeRoutePatch }
  | { kind: 'delete'; id: string; expectedRevision: number }
  /** With `boardKey`, `ids` name every rule of that board and only they trade places. */
  | { kind: 'reorder'; ids: string[]; boardKey?: string };

/**
 * Changes the project's intake routes, one request after another, then reloads them. A change
 * someone else made first refuses with `revision_mismatch` (or, for a reorder, `intake_route_set_mismatch`).
 */
export function useIntakeRouteWrites(
  factoryProjectId: string | undefined,
): UseMutationResult<IntakeRouteInfo[], FactoryRequestError, RouteWrite[]> {
  const factory = useFactory(factoryProjectId);
  const queryClient = useQueryClient();
  return useMutation<IntakeRouteInfo[], FactoryRequestError, RouteWrite[]>({
    mutationFn: async writes => {
      const created: IntakeRouteInfo[] = [];
      for (const write of writes) {
        if (write.kind === 'create') created.push((await factory!.createIntakeRoute(write.route)).intakeRoute);
        else if (write.kind === 'update') await factory!.updateIntakeRoute(write.id, write.patch);
        else if (write.kind === 'delete') await factory!.deleteIntakeRoute(write.id, write.expectedRevision);
        else
          await factory!.reorderIntakeRoutes(
            write.boardKey === undefined ? { ids: write.ids } : { ids: write.ids, boardKey: write.boardKey },
          );
      }
      return created;
    },
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: factoryKeys.intakeRoutes(factoryProjectId) }),
        // The intake order lists each board's rule count.
        queryClient.invalidateQueries({ queryKey: factoryKeys.intakeOrder(factoryProjectId) }),
      ]),
  });
}

/** What a batch of rule writes left: the rules it created, and the project's rules as they are now. */
export interface IntakeRouteWriteResult {
  created: IntakeRouteInfo[];
  /**
   * The project's rules, read again once the writes went through. Undefined when that read failed: the writes still
   * went through, so a caller must not send them again.
   */
  rules: IntakeRouteInfo[] | undefined;
}

/**
 * Sends a batch of rule writes with `useIntakeRouteWrites` and answers with the rules as they are once read again,
 * whether or not a screen shows them. A failed batch rejects with the server's error; a failed read after it resolves
 * without the rules.
 */
export function useIntakeRouteWriter(
  factoryProjectId: string | undefined,
): (writes: RouteWrite[]) => Promise<IntakeRouteWriteResult> {
  const factory = useFactory(factoryProjectId);
  const { mutateAsync } = useIntakeRouteWrites(factoryProjectId);
  const queryClient = useQueryClient();
  return async writes => {
    const created = await mutateAsync(writes);
    // The writes marked the rules stale: this reads them unless a screen's reload already did.
    const rules = await queryClient.fetchQuery(intakeRoutesQueryOptions(factory)).then(
      response => response.intakeRoutes,
      () => undefined,
    );
    return { created, rules };
  };
}

/** The read behind `useReroutePreview`, also used to load it ahead of a page. */
export function reroutePreviewQueryOptions(
  factory: Factory | undefined,
): UseQueryOptions<IntakeRerouteResponse, FactoryRequestError, IntakeRerouteResponse, QueryKey> {
  return queryOptions<IntakeRerouteResponse, FactoryRequestError>({
    queryKey: factoryKeys.intakeReroute(factory?.factoryProjectId),
    // Without the abort signal: a route loader's read outlives the page that started it.
    queryFn: factory ? () => factory.reroutePreview() : skipToken,
    staleTime: 15_000,
  });
}

/** Untouched cards the current rules would now file on a different board. */
export function useReroutePreview(
  factoryProjectId: string | undefined,
): UseQueryResult<IntakeRerouteResponse, FactoryRequestError> {
  return useQuery(reroutePreviewQueryOptions(useFactory(factoryProjectId)));
}

/** Moves the untouched cards `useReroutePreview` lists to the start of the board they now belong on. */
export function useApplyReroute(
  factoryProjectId: string | undefined,
): UseMutationResult<IntakeRerouteApplyResponse, FactoryRequestError, void> {
  const factory = useFactory(factoryProjectId);
  const queryClient = useQueryClient();
  return useMutation<IntakeRerouteApplyResponse, FactoryRequestError, void>({
    mutationFn: () => factory!.applyReroute(),
    onSettled: () => queryClient.invalidateQueries({ queryKey: factoryKeys.intakeReroute(factoryProjectId) }),
  });
}

/** The read behind `useIntakeOrderQuery`, also used to load it ahead of a page. */
export function intakeOrderQueryOptions(
  factory: Factory | undefined,
): UseQueryOptions<IntakeOrderResponse, FactoryRequestError, IntakeOrderResponse, QueryKey> {
  return queryOptions<IntakeOrderResponse, FactoryRequestError>({
    queryKey: factoryKeys.intakeOrder(factory?.factoryProjectId),
    // Without the abort signal: a route loader's read outlives the page that started it.
    queryFn: factory ? () => factory.intakeOrder() : skipToken,
    staleTime: 30_000,
  });
}

/** The order intake asks the project's boards to take a new item. */
export function useIntakeOrderQuery(
  factoryProjectId: string | undefined,
): UseQueryResult<IntakeOrderResponse, FactoryRequestError> {
  return useQuery(intakeOrderQueryOptions(useFactory(factoryProjectId)));
}

/** Sets the intake order: every board of the project, once each. */
export function useSaveIntakeOrder(
  factoryProjectId: string | undefined,
): UseMutationResult<IntakeOrderResponse, FactoryRequestError, string[]> {
  const factory = useFactory(factoryProjectId);
  const queryClient = useQueryClient();
  return useMutation<IntakeOrderResponse, FactoryRequestError, string[]>({
    mutationFn: boardKeys => factory!.setIntakeOrder({ boardKeys }),
    onSuccess: order => queryClient.setQueryData(factoryKeys.intakeOrder(factoryProjectId), order),
  });
}

/** The read behind `useNotRoutedQuery`, also used to load its first page ahead of a page. */
export function notRoutedQueryOptions(
  factory: Factory | undefined,
): UseInfiniteQueryOptions<
  IntakeNotRoutedResponse,
  FactoryRequestError,
  InfiniteData<IntakeNotRoutedResponse, string | undefined>,
  QueryKey,
  string | undefined
> {
  return infiniteQueryOptions<
    IntakeNotRoutedResponse,
    FactoryRequestError,
    InfiniteData<IntakeNotRoutedResponse, string | undefined>,
    QueryKey,
    string | undefined
  >({
    queryKey: factoryKeys.intakeNotRouted(factory?.factoryProjectId),
    // Without the abort signal: a route loader's read outlives the page that started it.
    queryFn: factory ? ({ pageParam }) => factory.notRouted({ limit: NOT_ROUTED_PAGE, cursor: pageParam }) : skipToken,
    initialPageParam: undefined,
    getNextPageParam: page => page.nextCursor ?? undefined,
    staleTime: 15_000,
  });
}

/** Items no board's intake rules took, a page at a time. */
export function useNotRoutedQuery(
  factoryProjectId: string | undefined,
): UseInfiniteQueryResult<InfiniteData<IntakeNotRoutedResponse, string | undefined>, FactoryRequestError> {
  return useInfiniteQuery(notRoutedQueryOptions(useFactory(factoryProjectId)));
}

/**
 * Reconciles the project's intake sources now. Cards the refresh updated or closed are re-read once it answers, as are
 * the items it found no rule for.
 */
export function useRefreshIntake(
  factoryProjectId: string | undefined,
): UseMutationResult<IntakeRefreshResponse, FactoryRequestError, void> {
  const factory = useFactory(factoryProjectId);
  const queryClient = useQueryClient();
  return useMutation<IntakeRefreshResponse, FactoryRequestError, void>({
    mutationFn: () => factory!.refreshIntake(),
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: factoryKeys.workItems(factoryProjectId) }),
        queryClient.invalidateQueries({ queryKey: factoryKeys.intakeNotRouted(factoryProjectId) }),
      ]),
  });
}

/** Runs intake again for a Not routed item; it is filed once the dispatcher picks it up. */
export function useRouteAgain(
  factoryProjectId: string | undefined,
): UseMutationResult<IntakeRouteAgainResponse, FactoryRequestError, string> {
  const factory = useFactory(factoryProjectId);
  const queryClient = useQueryClient();
  return useMutation<IntakeRouteAgainResponse, FactoryRequestError, string>({
    mutationFn: decisionId => factory!.routeAgain(decisionId),
    // The item stays Not routed on the server until the dispatcher files it, so a refetch now would bring it back:
    // take it off the list instead. A failure refetches, keeping whatever is still Not routed.
    onSuccess: (_, decisionId) =>
      queryClient.setQueryData<InfiniteData<IntakeNotRoutedResponse>>(
        factoryKeys.intakeNotRouted(factoryProjectId),
        data =>
          data && {
            ...data,
            pages: data.pages.map(page => ({
              ...page,
              notRouted: page.notRouted.filter(item => item.id !== decisionId),
            })),
          },
      ),
    onError: () => queryClient.invalidateQueries({ queryKey: factoryKeys.intakeNotRouted(factoryProjectId) }),
  });
}

/** The read behind `useSkippedRulesQuery`, also used to load it ahead of a page. */
export function skippedRulesQueryOptions(
  factory: Factory | undefined,
): UseQueryOptions<IntakeSkippedResponse, FactoryRequestError, IntakeSkippedResponse, QueryKey> {
  return queryOptions<IntakeSkippedResponse, FactoryRequestError>({
    queryKey: factoryKeys.intakeSkipped(factory?.factoryProjectId),
    // Without the abort signal: a route loader's read outlives the page that started it.
    queryFn: factory ? () => factory.skipped() : skipToken,
    staleTime: 30_000,
  });
}

/** How often each card-move rule was skipped in the last 30 days, because its target couldn't take the card. */
export function useSkippedRulesQuery(
  factoryProjectId: string | undefined,
): UseQueryResult<IntakeSkippedResponse, FactoryRequestError> {
  return useQuery(skippedRulesQueryOptions(useFactory(factoryProjectId)));
}

/** What to test: a pasted issue or pull request URL, or a card's or Not routed decision's id. */
export function intakeTestBody(subject: string): { url: string } | { itemId: string } {
  return subject.startsWith('http') ? { url: subject } : { itemId: subject };
}

/** The read behind `useIntakeDryRunQuery`, also used to load it ahead of a page. */
export function intakeDryRunQueryOptions(
  factory: Factory | undefined,
): UseQueryOptions<IntakeDryRunResponse, FactoryRequestError, IntakeDryRunResponse, QueryKey> {
  return queryOptions<IntakeDryRunResponse, FactoryRequestError>({
    queryKey: factoryKeys.intakeDryRun(factory?.factoryProjectId),
    // Without the abort signal: a route loader's read outlives the page that started it.
    queryFn: factory ? () => factory.intakeDryRun({}) : skipToken,
    staleTime: 30_000,
  });
}

/** The saved intake rules run over the project's newest items. Nothing is filed. */
export function useIntakeDryRunQuery(
  factoryProjectId: string | undefined,
): UseQueryResult<IntakeDryRunResponse, FactoryRequestError> {
  return useQuery(intakeDryRunQueryOptions(useFactory(factoryProjectId)));
}

/** Runs unsaved rules or an unsaved intake order over the same items, against the saved ones. Admins only. */
export function useIntakeDryRunPreview(
  factoryProjectId: string | undefined,
): UseMutationResult<IntakeDryRunResponse, FactoryRequestError, IntakeDryRunBody> {
  const factory = useFactory(factoryProjectId);
  return useMutation<IntakeDryRunResponse, FactoryRequestError, IntakeDryRunBody>({
    mutationFn: body => factory!.intakeDryRun(body),
  });
}

/** The read behind `useIntakeTestQuery`, also used to load a test ahead of a page; a blank subject tests nothing. */
export function intakeTestQueryOptions(
  factory: Factory | undefined,
  subject: string | undefined,
): UseQueryOptions<IntakeTestResponse, FactoryRequestError, IntakeTestResponse, QueryKey> {
  const trimmed = subject?.trim() || undefined;
  return queryOptions<IntakeTestResponse, FactoryRequestError>({
    queryKey: factoryKeys.intakeTest(factory?.factoryProjectId, trimmed ?? ''),
    // Without the abort signal: a route loader's read outlives the page that started it.
    queryFn: factory && trimmed ? () => factory.intakeTest(intakeTestBody(trimmed)) : skipToken,
    staleTime: 30_000,
  });
}

/** "Where would this go?" for one item against the saved rules; a blank subject tests nothing. */
export function useIntakeTestQuery(
  factoryProjectId: string | undefined,
  subject: string | undefined,
): UseQueryResult<IntakeTestResponse, FactoryRequestError> {
  return useQuery(intakeTestQueryOptions(useFactory(factoryProjectId), subject));
}

/** "Where would this go?": one item by URL or id, with what every rule answered. Nothing is filed. */
export function useIntakeTest(
  factoryProjectId: string | undefined,
): UseMutationResult<IntakeTestResponse, FactoryRequestError, IntakeTestBody> {
  const factory = useFactory(factoryProjectId);
  return useMutation<IntakeTestResponse, FactoryRequestError, IntakeTestBody>({
    mutationFn: body => factory!.intakeTest(body),
  });
}
