import type {
  BoardCatalogResponse,
  Factory,
  FactoryRequestError,
  InstalledBoardInfo,
  IntakeRouteListResponse,
  ReplaceBoardBody,
  StoredBoardResponse,
} from '@mastra/client-js';
import { queryOptions, skipToken, useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { UseMutationResult, UseQueryOptions, UseQueryResult } from '@tanstack/react-query';

import { useFactory } from './context';
import { factoryKeys } from './keys';
import { usePendingBoardEdits, withBoardEdits } from './pending-board-edits';
import { FEED_STALE_TIME } from './stale-time';

/** The read behind `useBoardCatalog`, also used to load the catalog ahead of a page. */
export function boardCatalogQueryOptions(
  factory: Factory | undefined,
): UseQueryOptions<BoardCatalogResponse, Error, BoardCatalogResponse, ReturnType<typeof factoryKeys.boardCatalog>> {
  return queryOptions({
    queryKey: factoryKeys.boardCatalog(factory?.factoryProjectId),
    // No abort signal: route loaders send this read, and it must not stop when a loading state unmounts.
    queryFn: factory ? () => factory.boardCatalog() : skipToken,
    // Boards change when someone saves one, which refreshes the catalog.
    staleTime: 60_000,
  });
}

/**
 * The project's boards, each with its phases and the phase that plays each part of the pull request loop. An edit made
 * with `useEditBoardMutation` shows here while it saves.
 */
export function useBoardCatalog(factoryProjectId: string | undefined): UseQueryResult<InstalledBoardInfo[]> {
  const factory = useFactory(factoryProjectId);
  const edits = usePendingBoardEdits(factoryProjectId);
  return useQuery({ ...boardCatalogQueryOptions(factory), select: data => withBoardEdits(data.boards, edits) });
}

/**
 * The agents a phase may name, the default one first, from the catalog `useBoardCatalog` reads.
 * Undefined from a server older than phase agents.
 */
export function useBoardAgents(factoryProjectId: string | undefined): UseQueryResult<BoardCatalogResponse['agents']> {
  const factory = useFactory(factoryProjectId);
  return useQuery({ ...boardCatalogQueryOptions(factory), select: data => data.agents });
}

/**
 * The model packs a phase may name, each with its models, and the default one, from the catalog `useBoardCatalog`
 * reads. `modelPacks` is empty when the project's work-item runs share no pack set, and undefined from a host that
 * serves no phase models or a server older than them.
 */
export function useBoardModelPacks(
  factoryProjectId: string | undefined,
): UseQueryResult<Pick<BoardCatalogResponse, 'modelPacks' | 'defaultModelPackId'>> {
  const factory = useFactory(factoryProjectId);
  return useQuery({
    ...boardCatalogQueryOptions(factory),
    select: ({ modelPacks, defaultModelPackId }) => ({ modelPacks, defaultModelPackId }),
  });
}

/** The read behind `useBoardQuery`, also used to load a board ahead of a page. */
export function storedBoardQueryOptions(
  factory: Factory | undefined,
  boardKey: string,
): UseQueryOptions<
  StoredBoardResponse,
  FactoryRequestError,
  StoredBoardResponse,
  ReturnType<typeof factoryKeys.board>
> {
  return queryOptions({
    queryKey: factoryKeys.board(factory?.factoryProjectId, boardKey),
    // No abort signal: route loaders send this read, and it must not stop when a loading state unmounts.
    queryFn: factory ? () => factory.board(boardKey) : skipToken,
    // A save answers the board it stored, which replaces this.
    staleTime: 60_000,
  });
}

/** One board as stored, with its revision and whether the caller may edit it. */
export function useBoardQuery(
  factoryProjectId: string | undefined,
  boardKey: string,
): UseQueryResult<StoredBoardResponse, FactoryRequestError> {
  return useQuery(storedBoardQueryOptions(useFactory(factoryProjectId), boardKey));
}

/** Whether a save, reset or delete of the board is on its way, wherever on the page it was started. */
export function useBoardWritePending(factoryProjectId: string | undefined, boardKey: string): boolean {
  return useIsMutating({ mutationKey: factoryKeys.boardWrite(factoryProjectId, boardKey) }) > 0;
}

/** Save an edited board; refused with `revision_mismatch` when someone changed it since `expectedRevision`. */
export function useSaveBoardMutation(
  factoryProjectId: string | undefined,
  boardKey: string,
): UseMutationResult<StoredBoardResponse, FactoryRequestError, ReplaceBoardBody> {
  const factory = useFactory(factoryProjectId);
  const queryClient = useQueryClient();
  return useMutation<StoredBoardResponse, FactoryRequestError, ReplaceBoardBody>({
    mutationKey: factoryKeys.boardWrite(factoryProjectId, boardKey),
    mutationFn: body => factory!.replaceBoard(boardKey, body),
    onSuccess: async response => {
      // A read sent before the save would answer the older revision once it lands: drop it.
      await queryClient.cancelQueries({ queryKey: factoryKeys.board(factoryProjectId, boardKey), exact: true });
      queryClient.setQueryData(factoryKeys.board(factoryProjectId, boardKey), response);
      // The catalog serves the edited board to the rest of the app.
      await queryClient.invalidateQueries({ queryKey: factoryKeys.boardCatalog(factoryProjectId), exact: true });
    },
  });
}

/** The read behind `useIntakeRoutesQuery`, also used to load the routes ahead of a page. */
export function intakeRoutesQueryOptions(
  factory: Factory | undefined,
): UseQueryOptions<
  IntakeRouteListResponse,
  FactoryRequestError,
  IntakeRouteListResponse,
  ReturnType<typeof factoryKeys.intakeRoutes>
> {
  return queryOptions({
    queryKey: factoryKeys.intakeRoutes(factory?.factoryProjectId),
    // No abort signal: route loaders send this read, and it must not stop when a loading state unmounts.
    queryFn: factory ? () => factory.intakeRoutes() : skipToken,
    staleTime: FEED_STALE_TIME,
  });
}

/** The project's intake routes: which issues and pull requests land on which board. */
export function useIntakeRoutesQuery(
  factoryProjectId: string | undefined,
): UseQueryResult<IntakeRouteListResponse, FactoryRequestError> {
  return useQuery(intakeRoutesQueryOptions(useFactory(factoryProjectId)));
}

/**
 * Whether the caller may create, edit and delete this project's boards (an organization admin).
 * Read off the intake routes, which answer for the project whatever boards it has. The server enforces it on every write.
 */
export function useCanEditBoards(factoryProjectId: string | undefined): boolean {
  return useIntakeRoutesQuery(factoryProjectId).data?.canEdit ?? false;
}
