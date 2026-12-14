import { boardIdOf } from '@internal/factory-contract';
import type {
  BoardPhasesRequest,
  BoardSnapshot,
  CreateWorkItemInput,
  Factory,
  FactoryBoard,
  FactoryRuleStage,
  TransitionOutcome,
  UpdateWorkItemInput,
  WorkItem,
  WorkItemActivityResponse,
  WorkItemFilterOptionsResponse,
  WorkItemRunStateResponse,
  WorkItemSessionRepositoryResponse,
  WorkItemStageEntry,
  WorkItemStartersResponse,
} from '@mastra/client-js';
import type { QueryClient, QueryKey, UseQueryOptions } from '@tanstack/react-query';
import {
  keepPreviousData,
  queryOptions,
  replaceEqualDeep,
  skipToken,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useFactory } from './context';
import { factoryKeys, isUnnarrowedBoardView } from './keys';
import { FEED_STALE_TIME } from './stale-time';
import { awaitMoveAnswer, moveAnswerStream } from './submitted-moves';

/**
 * How long a submitted move waits for its answer. The server may hold a move for two minutes
 * while the run it stops ends; past this the server that took it on is taken to be gone.
 */
const SUBMITTED_MOVE_WAIT_MS = 150_000;

function requireFactory(factory: Factory | undefined): Factory {
  if (!factory) throw new Error('No Factory selected');
  return factory;
}

/**
 * Rewrite the cached cards of the board and of every session read under `listKey`, keeping the
 * session activity read alongside them.
 */
function patchCards(queryClient: QueryClient, listKey: QueryKey, patch: (cards: WorkItem[]) => WorkItem[]) {
  // Returning undefined skips the write: never seed a partial board before the list query loads.
  queryClient.setQueriesData<BoardSnapshot>({ queryKey: listKey }, board =>
    board ? { ...board, workItems: patch(board.workItems) } : undefined,
  );
}

/** Drop every card ref to a deleted session so the board stops advertising it before the next poll. */
export function stripCachedSessionRefs(queryClient: QueryClient, factoryProjectId: string, sessionId: string) {
  // an in-flight list fetch still carries the stale refs and would clobber the edit below
  void queryClient.cancelQueries({ queryKey: factoryKeys.workItems(factoryProjectId) });
  patchCards(queryClient, factoryKeys.workItems(factoryProjectId), cards =>
    cards.map(card => {
      const kept = Object.entries(card.sessions).filter(([, ref]) => ref.sessionId !== sessionId);
      return kept.length === Object.keys(card.sessions).length ? card : { ...card, sessions: Object.fromEntries(kept) };
    }),
  );
}

// Module-level so React Query can cache the derived value instead of rebuilding it per render.
const selectCards = (board: BoardSnapshot) => board.workItems;

/** The cards holding a session, with the cards related to them, and the sessions parked on them. */
export function sessionCardsQueryOptions(
  factory: Factory | undefined,
): UseQueryOptions<BoardSnapshot, Error, BoardSnapshot, ReturnType<typeof factoryKeys.workItemsWithSessions>> {
  return queryOptions({
    queryKey: factoryKeys.workItemsWithSessions(factory?.factoryProjectId),
    queryFn: factory ? ({ signal }) => factory.listWorkItems({ scope: 'sessions' }, { signal }) : skipToken,
    // The feed provider refreshes this. A hidden tab holds no stream and polls nothing, so refresh immediately on return.
    refetchOnWindowFocus: true,
  });
}

/** A phase of a board view: the cards it lists, in the view's order, of the `total` that match. */
export interface ListedPhase {
  phase: string;
  total: number;
  ids: string[];
}

/**
 * One view of a board as of one read: which cards each phase lists, how many match, and in
 * `workItems` the body of every listed card, of the asked card and of the cards related to them.
 */
export interface BoardPhasesSnapshot extends BoardSnapshot {
  phases: ListedPhase[];
  /**
   * The card the read asked for, and the phases of the view that hold it, listed there or deeper.
   * Absent when the board does not hold the card; in no phase when the view leaves it out.
   */
  asked?: { id: string; phases: string[] };
  /** How many of the board's cards match the view's search and filters. */
  matchingTotal: number;
  /** How many cards the board holds, whatever the view. */
  boardTotal: number;
}

/** The most ids one `workItemId` read may name. */
const CARDS_PER_READ = 100;

/** The cards among `ids` the server still holds, read by id. */
async function readCards(factory: Factory, ids: string[]) {
  const reads: Promise<BoardSnapshot>[] = [];
  for (let start = 0; start < ids.length; start += CARDS_PER_READ) {
    const workItemId = ids.slice(start, start + CARDS_PER_READ);
    reads.push(factory.listWorkItems({ workItemId }));
  }
  return (await Promise.all(reads)).flatMap(read => read.workItems);
}

/**
 * The card the tab holds for each id of `versions`, from whichever read cached it. Where several
 * reads hold a card, the one whose body is the version named wins.
 */
function heldCards(client: QueryClient, factoryProjectId: string, versions: ReadonlyMap<string, string>) {
  const held = new Map<string, WorkItem>();
  const snapshots = client.getQueriesData<BoardSnapshot>({ queryKey: factoryKeys.workItems(factoryProjectId) });
  for (const [, snapshot] of snapshots) {
    for (const card of snapshot?.workItems ?? []) {
      const version = versions.get(card.id);
      if (version === undefined) continue;
      const holder = held.get(card.id);
      if (!holder || (card.version === version && holder.version !== version)) held.set(card.id, card);
    }
  }
  return held;
}

/**
 * Reads one view of a board. The server names the cards of each phase with the version of the
 * body it would send for each; only the cards the tab does not hold at that version are
 * downloaded, by id. The first read of a board holds none, so it asks for the bodies with the
 * listing. A card the read leaves equal stays the object held, so nothing showing it renders
 * again, and a read that changes nothing answers the snapshot held.
 */
async function readBoardPhases(
  factory: Factory,
  request: BoardPhasesRequest,
  client: QueryClient,
): Promise<BoardPhasesSnapshot> {
  const { factoryProjectId } = factory;
  const boardHeld = client
    .getQueriesData<BoardPhasesSnapshot>({ queryKey: factoryKeys.boardPhases(factoryProjectId, request.board) })
    .some(([, snapshot]) => snapshot !== undefined);
  const answer = await factory.boardPhases(request, { cards: !boardHeld });
  const named = [
    ...answer.phases.flatMap(phase => phase.cards),
    ...(answer.item ? [answer.item] : []),
    ...answer.related,
  ];
  const versions = new Map(named.map(card => [card.id, card.version]));
  const read = new Map(answer.workItems?.map(card => [card.id, card]));
  const heldAtAnswer = heldCards(client, factoryProjectId, versions);
  const stale = [...versions].flatMap(([id, version]) =>
    read.has(id) || heldAtAnswer.get(id)?.version === version ? [] : [id],
  );
  if (stale.length > 0) {
    for (const card of await readCards(factory, stale)) {
      if (versions.has(card.id)) read.set(card.id, card);
    }
  }
  // Read again: the cards held carry the changes made here while the server answered.
  const held = heldCards(client, factoryProjectId, versions);
  const cards = new Map<string, WorkItem>();
  // A card the server holds no body of was deleted since the listing: no phase shows it, and the
  // older body the tab holds is not it.
  const deleted = new Set(stale.filter(id => !read.has(id)));
  for (const id of versions.keys()) {
    if (deleted.has(id)) continue;
    const body = read.get(id);
    const card = body ? replaceEqualDeep(held.get(id), body) : held.get(id);
    if (card) cards.set(id, card);
  }
  const answered = answer.item;
  const listing = {
    phases: answer.phases.map(listed => ({
      phase: listed.phase,
      total: listed.total,
      ids: listed.cards.flatMap(({ id }) => (cards.has(id) ? [id] : [])),
    })),
    ...(answered && cards.has(answered.id)
      ? { asked: { id: answered.id, phases: answered.places.map(place => place.phase) } }
      : {}),
    matchingTotal: answer.matchingTotal,
    boardTotal: answer.boardTotal,
  };
  const workItems = [...cards.values()];
  const previous = client.getQueryData<BoardPhasesSnapshot>(factoryKeys.boardPhasesView(factoryProjectId, request));
  if (!previous) return { ...listing, workItems };
  const { workItems: previousCards, ...previousListing } = previous;
  const sameCards =
    workItems.length === previousCards.length && workItems.every((card, i) => card === previousCards[i]);
  const sharedListing = replaceEqualDeep(previousListing, listing);
  if (sameCards && sharedListing === previousListing) return previous;
  return { ...sharedListing, workItems: sameCards ? previousCards : workItems };
}

/** One view of a board: its phases, and the cards they list. */
export function boardPhasesQueryOptions(
  factory: Factory | undefined,
  request: BoardPhasesRequest,
): UseQueryOptions<BoardPhasesSnapshot, Error, BoardPhasesSnapshot, ReturnType<typeof factoryKeys.boardPhasesView>> {
  return queryOptions({
    queryKey: factoryKeys.boardPhasesView(factory?.factoryProjectId, request),
    // No abort signal: route loaders send this read, and it must not stop when a loading state unmounts.
    queryFn: factory ? ({ client }) => readBoardPhases(factory, request, client) : skipToken,
    staleTime: FEED_STALE_TIME,
    // The feed provider refreshes this. A hidden tab holds no stream and polls nothing, so refresh immediately on return.
    refetchOnWindowFocus: true,
    // `readBoardPhases` shares cards by id. React Query shares by index, which would rebuild
    // every card after an added or removed one.
    structuralSharing: false,
  });
}

/** The labels and people the project's cards can be filtered by. */
export function workItemFilterOptionsQueryOptions(
  factory: Factory | undefined,
): UseQueryOptions<
  WorkItemFilterOptionsResponse,
  Error,
  WorkItemFilterOptionsResponse,
  ReturnType<typeof factoryKeys.workItemFilterOptions>
> {
  return queryOptions({
    queryKey: factoryKeys.workItemFilterOptions(factory?.factoryProjectId),
    // No abort signal: route loaders send this read, and it must not stop when a loading state unmounts.
    queryFn: factory ? () => factory.filterOptions() : skipToken,
    staleTime: FEED_STALE_TIME,
    // Refreshed with the board, by the feed provider and on return to a hidden tab.
    refetchOnWindowFocus: true,
  });
}

/** What the draft page's starter buttons count: the server counts, so the page never loads the board for them. */
export function workItemStartersQueryOptions(
  factory: Factory,
): UseQueryOptions<
  WorkItemStartersResponse,
  Error,
  WorkItemStartersResponse,
  ReturnType<typeof factoryKeys.workItemStarters>
> {
  return queryOptions({
    queryKey: factoryKeys.workItemStarters(factory.factoryProjectId),
    // No abort signal: route loaders send this read, and it must not stop when a loading state unmounts.
    queryFn: () => factory.starters(),
    staleTime: FEED_STALE_TIME,
    // Refreshed with the board, by the feed provider and on return to a hidden tab.
    refetchOnWindowFocus: true,
  });
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** How far back an activity read goes: a week serves the day and week views, a month the month view. */
export type WorkItemActivityDepth = 'week' | 'month';
const ACTIVITY_DAYS: Record<WorkItemActivityDepth, number> = { week: 7, month: 30 };

/** When cards were created and completed over the last `depth`, for the activity band. */
export function workItemActivityQueryOptions(
  factory: Factory,
  depth: WorkItemActivityDepth,
): UseQueryOptions<
  WorkItemActivityResponse,
  Error,
  WorkItemActivityResponse,
  ReturnType<typeof factoryKeys.workItemActivity>
> {
  return queryOptions({
    queryKey: factoryKeys.workItemActivity(factory.factoryProjectId, depth),
    // No abort signal: route loaders send this read, and it must not stop when a loading state unmounts.
    queryFn: () => {
      // From the hour, so the address repeats and the browser can revalidate it; the band drops what falls before its own start.
      const since = Math.floor((Date.now() - ACTIVITY_DAYS[depth] * DAY_MS) / HOUR_MS) * HOUR_MS;
      return factory.activity(since);
    },
    // Refreshed with the board, by the feed provider and on return to a hidden tab.
    refetchOnWindowFocus: true,
  });
}

/**
 * The cards holding one session, with the cards related to them: what a session page reads
 * instead of the board.
 */
export function sessionWorkItemsQueryOptions(
  factory: Factory | undefined,
  sessionId: string | undefined,
): UseQueryOptions<BoardSnapshot, Error, WorkItem[], ReturnType<typeof factoryKeys.sessionWorkItems>> {
  return queryOptions({
    queryKey: factoryKeys.sessionWorkItems(factory?.factoryProjectId, sessionId),
    // No abort signal: route loaders send this read, and it must not stop when a loading state unmounts.
    queryFn: factory && sessionId ? () => factory.listWorkItems({ sessionId }) : skipToken,
    staleTime: FEED_STALE_TIME,
    // Refreshed with the board, by the feed provider and on return to a hidden tab.
    refetchOnWindowFocus: true,
    select: selectCards,
  });
}

export function useSessionWorkItemsQuery(factoryProjectId: string | undefined, sessionId: string | undefined) {
  return useQuery(sessionWorkItemsQueryOptions(useFactory(factoryProjectId), sessionId));
}

/** The card `workItemId` in a read that asked for it; null once the card was deleted. */
export function workItemInSnapshot(board: BoardSnapshot, workItemId: string | undefined): WorkItem | null {
  return board.workItems.find(card => card.id === workItemId) ?? null;
}

/** A card as a read the tab holds has it, and when that read answered. */
interface HeldCardRead {
  snapshot: BoardSnapshot;
  updatedAt: number;
}

/**
 * The card `workItemId` from the read of this project's cards that holds it and answered last:
 * a board view, a session's cards, a search. Every read under `workItems` holds a board snapshot.
 * A read marked changed (a feed event on a board not on screen) still shows the card, as stale.
 */
function cardFromHeldReads(client: QueryClient, factoryProjectId: string, workItemId: string) {
  let held: HeldCardRead | undefined;
  const reads = client.getQueryCache().findAll({ queryKey: factoryKeys.workItems(factoryProjectId) });
  for (const { queryKey, state } of reads) {
    const updatedAt = state.isInvalidated ? 0 : state.dataUpdatedAt;
    if (held && updatedAt <= held.updatedAt) continue;
    const card = client.getQueryData<BoardSnapshot>(queryKey)?.workItems.find(({ id }) => id === workItemId);
    if (card) held = { snapshot: { workItems: [card] }, updatedAt };
  }
  return held;
}

/**
 * One card by id, for a page that shows it off the board. Given the tab's `queryClient`, a card
 * another read already holds (the board it was clicked on, a session's cards) shows at once, as
 * fresh as that read: it is read again only once that read would be.
 */
export function workItemQueryOptions(
  factory: Factory | undefined,
  workItemId: string | undefined,
  queryClient?: QueryClient,
): UseQueryOptions<BoardSnapshot, Error, WorkItem | null, ReturnType<typeof factoryKeys.workItem>> {
  let held: HeldCardRead | undefined;
  // Lazy: React Query asks only when it creates the card's query, or holds no data for it.
  const heldRead =
    factory && workItemId && queryClient
      ? () => (held ??= cardFromHeldReads(queryClient, factory.factoryProjectId, workItemId))
      : undefined;
  return queryOptions({
    queryKey: factoryKeys.workItem(factory?.factoryProjectId, workItemId),
    queryFn:
      factory && workItemId
        ? // No abort signal: route loaders send this read, and it must not stop when a loading state unmounts.
          () => factory.listWorkItems({ workItemId: [workItemId] })
        : skipToken,
    staleTime: FEED_STALE_TIME,
    // Refreshed with the board, by the feed provider and on return to a hidden tab.
    refetchOnWindowFocus: true,
    select: (board: BoardSnapshot) => workItemInSnapshot(board, workItemId),
    initialData: heldRead && (() => heldRead()?.snapshot),
    initialDataUpdatedAt: heldRead && (() => heldRead()?.updatedAt),
  });
}

export function useWorkItemQuery(factoryProjectId: string | undefined, workItemId: string | undefined) {
  return useQuery(workItemQueryOptions(useFactory(factoryProjectId), workItemId, useQueryClient()));
}

export function useSessionCardsQuery(factoryProjectId: string | undefined) {
  return useQuery(sessionCardsQueryOptions(useFactory(factoryProjectId)));
}

/** One view of a board. Changing the view keeps the phases shown until the new ones answer. */
export function useBoardPhasesQuery(factoryProjectId: string | undefined, request: BoardPhasesRequest) {
  return useQuery({
    ...boardPhasesQueryOptions(useFactory(factoryProjectId), request),
    placeholderData: keepPreviousData,
  });
}

/** What the card's board engine recorded it doing; `enabled: false` reads nothing. */
export function workItemRunStateQueryOptions(
  factory: Factory | undefined,
  workItemId: string | undefined,
  enabled = true,
): UseQueryOptions<
  WorkItemRunStateResponse,
  Error,
  WorkItemRunStateResponse['runState'],
  ReturnType<typeof factoryKeys.workItemRunState>
> {
  return queryOptions({
    queryKey: factoryKeys.workItemRunState(factory?.factoryProjectId, workItemId),
    // No abort signal: route loaders send this read, and it must not stop when a loading state unmounts.
    queryFn: factory && workItemId && enabled ? () => factory.runState(workItemId) : skipToken,
    staleTime: FEED_STALE_TIME,
    select: answer => answer.runState,
    // Refreshed with the board, by the feed provider and on return to a hidden tab.
    refetchOnWindowFocus: true,
  });
}

export function useWorkItemRunStateQuery(
  factoryProjectId: string | undefined,
  workItemId: string | undefined,
  enabled = true,
) {
  return useQuery(workItemRunStateQueryOptions(useFactory(factoryProjectId), workItemId, enabled));
}

/** The repository a session started from `card` works in, or the hint why it has none. */
export function workItemSessionRepositoryQueryOptions(
  factory: Factory | undefined,
  card: Pick<WorkItem, 'id' | 'updatedAt'> | undefined,
): UseQueryOptions<
  WorkItemSessionRepositoryResponse,
  Error,
  WorkItemSessionRepositoryResponse,
  ReturnType<typeof factoryKeys.workItemSessionRepository>
> {
  return queryOptions({
    queryKey: factoryKeys.workItemSessionRepository(factory?.factoryProjectId, card?.id, card?.updatedAt),
    // No abort signal: route loaders send this read, and it must not stop when a loading state unmounts.
    queryFn: factory && card ? () => factory.sessionRepository(card.id) : skipToken,
    // Keyed by the card's revision, so a card refresh shows the last answer until the new one lands.
    placeholderData: keepPreviousData,
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
}

/** `card` undefined reads nothing. */
export function useWorkItemSessionRepositoryQuery(
  factoryProjectId: string | undefined,
  card: Pick<WorkItem, 'id' | 'updatedAt'> | undefined,
) {
  return useQuery(workItemSessionRepositoryQueryOptions(useFactory(factoryProjectId), card));
}

/** The labels and people the board's filter menus offer. */
export function useWorkItemFilterOptionsQuery(factoryProjectId: string | undefined) {
  return useQuery(workItemFilterOptionsQueryOptions(useFactory(factoryProjectId)));
}

/** The snapshot listing `item` on top of the phases it sits in, where it does not list it yet. */
function withCardOnTop(snapshot: BoardPhasesSnapshot, item: WorkItem): BoardPhasesSnapshot {
  if (snapshot.phases.some(listed => listed.ids.includes(item.id))) return snapshot;
  const sitsInAPhase = snapshot.phases.some(listed => item.stages.includes(listed.phase));
  return {
    ...snapshot,
    workItems: [item, ...snapshot.workItems.filter(card => card.id !== item.id)],
    // A card in no phase of its board shows in the first one, where cards start.
    phases: snapshot.phases.map((listed, index) =>
      (sitsInAPhase ? item.stages.includes(listed.phase) : index === 0)
        ? { ...listed, ids: [item.id, ...listed.ids], total: listed.total + 1 }
        : listed,
    ),
    matchingTotal: snapshot.matchingTotal + 1,
    boardTotal: snapshot.boardTotal + 1,
  };
}

/** The cached cards without the card `id`, which the phases that listed it no longer count. */
function withoutCard(cached: BoardSnapshot | BoardPhasesSnapshot, id: string): BoardSnapshot | BoardPhasesSnapshot {
  const workItems = cached.workItems.filter(card => card.id !== id);
  if (!('phases' in cached) || !cached.phases.some(listed => listed.ids.includes(id))) {
    return { ...cached, workItems };
  }
  return {
    ...cached,
    workItems,
    phases: cached.phases.map(listed =>
      listed.ids.includes(id)
        ? { ...listed, ids: listed.ids.filter(other => other !== id), total: listed.total - 1 }
        : listed,
    ),
    matchingTotal: cached.matchingTotal - 1,
    boardTotal: cached.boardTotal - 1,
  };
}

/**
 * Materialize a work item (the server upserts on `sourceKey`, so acting twice
 * on the same issue reuses the card). The cached cards are patched in place.
 */
export function useUpsertWorkItemMutation(factoryProjectId: string | undefined) {
  const factory = useFactory(factoryProjectId);
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: factoryKeys.cardWrite(factoryProjectId),
    mutationFn: (input: CreateWorkItemInput) => requireFactory(factory).createWorkItem(input),
    onSuccess: item => {
      // A session's cards take the saved card only where they hold it; a new card joins its board alone.
      patchCards(queryClient, factoryKeys.workItems(factoryProjectId), cards =>
        cards.map(card => (card.id === item.id ? item : card)),
      );
      // Only the server knows whether a card matches a search or a filter: the view with neither
      // takes the card, and the server is asked for the others again.
      const boardKey = factoryKeys.boardPhases(factoryProjectId, boardIdOf(item));
      queryClient.setQueriesData<BoardPhasesSnapshot>(
        { queryKey: boardKey, predicate: query => isUnnarrowedBoardView(query.queryKey) },
        snapshot => snapshot && withCardOnTop(snapshot, item),
      );
      void queryClient.invalidateQueries({
        queryKey: boardKey,
        predicate: query => !isUnnarrowedBoardView(query.queryKey),
      });
    },
  });
}

/** Patch non-stage work-item fields. Stage movement uses the transition authority below. */
export function useUpdateWorkItemMutation(factoryProjectId: string | undefined) {
  const factory = useFactory(factoryProjectId);
  const queryClient = useQueryClient();
  const listKey = factoryKeys.workItems(factoryProjectId);
  return useMutation({
    mutationKey: factoryKeys.cardWrite(factoryProjectId),
    mutationFn: ({ id, patch }: { id: string; patch: UpdateWorkItemInput }) =>
      requireFactory(factory).updateWorkItem(id, patch),
    onMutate: async ({ id, patch }) => {
      await queryClient.cancelQueries({ queryKey: listKey });
      const previous = queryClient.getQueriesData<BoardSnapshot>({ queryKey: listKey });
      if (patch.parentWorkItemId !== undefined) {
        patchCards(queryClient, listKey, cards =>
          cards.map(item => (item.id === id ? { ...item, parentWorkItemId: patch.parentWorkItemId ?? null } : item)),
        );
      }
      return { previous };
    },
    onError: (_err, _vars, context) => {
      for (const [key, snapshot] of context?.previous ?? []) queryClient.setQueryData(key, snapshot);
    },
    onSuccess: (item, { patch }) => {
      patchCards(queryClient, listKey, cards => cards.map(i => (i.id === item.id ? item : i)));
      // An edit can change whether the card matches a search or filter; only the server knows.
      void queryClient.invalidateQueries({
        queryKey: factoryKeys.boardPhases(factoryProjectId, boardIdOf(item)),
        predicate: query => !isUnnarrowedBoardView(query.queryKey),
      });
      void queryClient.invalidateQueries({ queryKey: factoryKeys.sessionRowsRoot(factoryProjectId) });
      // A session the card was just bound to does not list it yet, and its list also holds cards related to it,
      // which this card alone cannot supply; read the list again so the session's page shows its card.
      for (const { sessionId } of Object.values(patch.sessions ?? {})) {
        void queryClient.invalidateQueries({ queryKey: factoryKeys.sessionWorkItems(factoryProjectId, sessionId) });
      }
    },
  });
}

type TransitionWorkItemVariables = {
  item: WorkItem;
  board: FactoryBoard;
  stage: FactoryRuleStage;
  cause?: string;
  reenter?: boolean;
};

function optimisticStageHistory(
  item: WorkItem,
  stage: string,
  enteredAt: string,
  by: string,
  reenter: boolean,
): WorkItemStageEntry[] {
  if (reenter) return item.stageHistory;
  const next = item.stageHistory.map(entry => ({ ...entry }));
  for (const oldStage of item.stages) {
    if (oldStage === stage) continue;
    for (let index = next.length - 1; index >= 0; index -= 1) {
      const entry = next[index];
      if (entry?.stage === oldStage && entry.exitedAt === undefined) {
        next[index] = { ...entry, exitedAt: enteredAt, exitedBy: by };
        break;
      }
    }
  }
  if (!item.stages.includes(stage)) next.push({ stage, enteredAt, by });
  return next;
}

/**
 * Puts a refused move's card back in the phase it left. The card the move was asked of may be an
 * older read than the one held now, so only its phase comes back, and the card loses its version
 * so the settle's re-read downloads it whatever the server names.
 */
function moveUndone(asked: WorkItem) {
  return (item: WorkItem): WorkItem => {
    if (item.id !== asked.id) return item;
    if (item.revision !== asked.revision) return { ...item, version: undefined };
    return { ...item, stages: asked.stages, stageHistory: asked.stageHistory, version: undefined };
  };
}

export function useTransitionWorkItemMutation(factoryProjectId: string | undefined, currentUserId?: string) {
  const factory = useFactory(factoryProjectId);
  const queryClient = useQueryClient();
  const listKey = factoryKeys.workItems(factoryProjectId);
  const mutationKey = factoryKeys.cardMove(factoryProjectId);
  const mutation = useMutation({
    mutationKey,
    mutationFn: async ({
      item,
      board,
      stage,
      cause = 'board_drag',
      reenter,
    }: TransitionWorkItemVariables): Promise<TransitionOutcome> => {
      const askedUnder = moveAnswerStream();
      const answer = await requireFactory(factory).transitionWorkItem(item.id, {
        board,
        stage,
        expectedRevision: item.revision,
        requestId: crypto.randomUUID(),
        cause,
        ...(reenter ? { reenter } : {}),
      });
      if (answer.status !== 'submitted') return answer;
      // The move stays pending, and its card "moving…", until the feed stream tells how it ended.
      const { inputId } = answer;
      const ended = await awaitMoveAnswer(inputId, SUBMITTED_MOVE_WAIT_MS, askedUnder);
      if (!ended) return { status: 'unanswered', inputId };
      return ended.status === 'accepted' ? { status: 'landed', inputId } : ended;
    },
    onMutate: async ({ item, stage, reenter = false }) => {
      await queryClient.cancelQueries({ queryKey: listKey });
      const enteredAt = new Date().toISOString();
      const actor = currentUserId ?? 'factory:optimistic';
      patchCards(queryClient, listKey, cards =>
        cards.map(candidate =>
          candidate.id === item.id
            ? {
                ...candidate,
                stages: [stage],
                stageHistory: optimisticStageHistory(candidate, stage, enteredAt, actor, reenter),
              }
            : candidate,
        ),
      );
      return { enteredAt, actor };
    },
    onError: (_error, variables) => patchCards(queryClient, listKey, cards => cards.map(moveUndone(variables.item))),
    onSuccess: async (result, variables, context) => {
      patchCards(queryClient, listKey, cards =>
        cards.map(item => {
          if (result.status === 'rejected') return moveUndone(variables.item)(item);
          if (item.id !== variables.item.id || item.revision !== variables.item.revision) return item;
          // A move answered later names no revision: the card stays where it was dragged, and the
          // settle's re-read downloads it whatever version the server names.
          if (result.status !== 'accepted') return { ...item, version: undefined };
          if (result.revision <= item.revision) return item;
          const previousItem = variables.item;
          return {
            ...item,
            stages: [result.stage],
            stageHistory: optimisticStageHistory(
              previousItem,
              result.stage,
              context?.enteredAt ?? new Date().toISOString(),
              context?.actor ?? currentUserId ?? 'factory:optimistic',
              variables.reenter ?? false,
            ),
            revision: result.revision,
            // The server changed more of the card than its stage: the next read downloads it whatever version it names.
            version: undefined,
          };
        }),
      );
    },
    // Landed or not, the board skipped its card reads while this was in flight, so it re-reads here.
    // The lane's rule queues its run inside this commit. Awaiting both refetches keeps the
    // move pending until the card shows that run, so its button never reappears in between.
    onSettled: async () => {
      void queryClient.invalidateQueries({ queryKey: factoryKeys.sessionRowsRoot(factoryProjectId) });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: listKey }),
        queryClient.invalidateQueries({ queryKey: factoryKeys.decisionsRoot(factoryProjectId) }),
      ]);
    },
  });
  const pendingTransitions = useMutationState({
    filters: { mutationKey, status: 'pending' },
    select: pending => {
      const variables = pending.state.variables;
      return isPendingTransitionVariables(variables)
        ? { itemId: variables.item.id, stage: variables.stage }
        : undefined;
    },
  }).filter(transition => transition !== undefined);
  return { ...mutation, pendingTransitions };
}

interface PendingTransitionVariables {
  item: { id: string };
  stage: string;
}

function isPendingTransitionVariables(value: unknown): value is PendingTransitionVariables {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  if (!('stage' in value) || typeof value.stage !== 'string') return false;
  if (!('item' in value) || typeof value.item !== 'object' || value.item === null || !('id' in value.item))
    return false;
  return typeof value.item.id === 'string';
}

/** Remove a work item from the board, dropping it from the cache optimistically. */
export function useDeleteWorkItemMutation(factoryProjectId: string | undefined) {
  const factory = useFactory(factoryProjectId);
  const queryClient = useQueryClient();
  const listKey = factoryKeys.workItems(factoryProjectId);
  return useMutation({
    mutationKey: factoryKeys.cardWrite(factoryProjectId),
    mutationFn: (id: string) => requireFactory(factory).deleteWorkItem(id),
    onMutate: async id => {
      await queryClient.cancelQueries({ queryKey: listKey });
      const previous = queryClient.getQueriesData<BoardSnapshot>({ queryKey: listKey });
      queryClient.setQueriesData<BoardSnapshot | BoardPhasesSnapshot>(
        { queryKey: listKey },
        cached => cached && withoutCard(cached, id),
      );
      return { previous };
    },
    onError: (_err, _id, context) => {
      for (const [key, snapshot] of context?.previous ?? []) queryClient.setQueryData(key, snapshot);
    },
    onSuccess: () => {
      // patchCards keeps the snapshot's session markers, so refetch to drop the deleted card's with it.
      void queryClient.invalidateQueries({ queryKey: listKey });
      void queryClient.invalidateQueries({ queryKey: factoryKeys.sessionRowsRoot(factoryProjectId) });
    },
  });
}
