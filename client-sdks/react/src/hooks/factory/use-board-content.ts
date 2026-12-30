import type {
  BoardCatalogResponse,
  BoardPhasesRequest,
  CreateWorkItemInput,
  FactoryDecisionSummary,
  InstalledBoardInfo,
  IntakeRouteInfo,
  RunQueueResponse,
  SessionRowStatus,
  TransitionOutcome,
  WireAuditPage,
  WorkItem,
  WorkItemFilterOptionsResponse,
} from '@mastra/client-js';
import type { UseQueryResult } from '@tanstack/react-query';
import { useQueries } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';

import { useFactory } from './context';
import { useAttentionReasons, useInterruptedPhases } from './use-attention-reasons';
import { useBoardActivity, useCardSessions } from './use-board-activity';
import { useBoardAgents, useBoardCatalog, useIntakeRoutesQuery } from './use-boards';
import { useCanEditBoard, useEditBoardMutation } from './use-edit-board';
import type { BoardLabelEdit } from './use-edit-board';
import { useFactoryDecisionAction, useItemDecisions, useRunQueue } from './use-factory-decisions';
import {
  useBoardPhasesQuery,
  useDeleteWorkItemMutation,
  useTransitionWorkItemMutation,
  useUpdateWorkItemMutation,
  useUpsertWorkItemMutation,
  useWorkItemFilterOptionsQuery,
  workItemRunStateQueryOptions,
} from './use-work-items';
import type { BoardPhasesSnapshot } from './use-work-items';

const NO_BOARDS: readonly InstalledBoardInfo[] = [];

/** The view of a board the screen asks for: playground-ui's `useBoardRequest()`. */
export interface BoardContentRequest {
  /** The phases read for the view on screen. */
  phases: BoardPhasesRequest;
  /** Lists `stage` deeper than the `listed` cards it shows; false when the view asks for no more. */
  deepen: (stage: string, listed: number) => boolean;
}

/** What a board shows around its cards, each read once it answered. Shown while the cards load too. */
export interface BoardChromeValues {
  boards: readonly InstalledBoardInfo[];
  runQueue?: RunQueueResponse;
  filterOptions?: WorkItemFilterOptionsResponse;
  activity?: WireAuditPage;
  agents?: BoardCatalogResponse['agents'];
  intakeRoutes?: readonly IntakeRouteInfo[];
}

/** Every read a board shows with its cards: playground-ui's `BoardContentData`. */
export interface BoardContentValues extends BoardChromeValues {
  snapshot: BoardPhasesSnapshot;
  snapshotCurrent: boolean;
  sessions: { statuses: ReadonlyMap<string, SessionRowStatus>; held: ReadonlySet<string> };
  decisions: {
    proposalByItem: ReadonlyMap<string, FactoryDecisionSummary>;
    effectByItem: ReadonlyMap<string, FactoryDecisionSummary>;
  };
  attentionReasons: ReadonlyMap<string, string>;
  interruptedPhases: ReadonlyMap<string, string>;
  ownersKnown: boolean;
  evaluatingStages: ReadonlyMap<string, string>;
}

/** A card move the board asks for: playground-ui's `CardTransition`. */
export interface BoardCardTransition {
  item: WorkItem;
  board: string;
  stage: string;
  cause?: string;
  reenter?: boolean;
}

/** The writes a person makes from a board: playground-ui's `BoardContentActions`. Each answers once the server did. */
export interface BoardContentWrites {
  transition: (move: BoardCardTransition) => Promise<TransitionOutcome>;
  createItem: (input: { title: string; board: string }) => Promise<WorkItem>;
  updateItem: (id: string, patch: { title: string }) => Promise<WorkItem>;
  removeItem: (id: string) => Promise<unknown>;
  approveDecision: (decisionId: string) => Promise<unknown>;
  dismissDecision: (decisionId: string) => Promise<unknown>;
  retryDecision: (decisionId: string) => Promise<unknown>;
  loadMore: (stage: string, listed: number) => Promise<unknown>;
  /** Renames a phase or gives it another icon; absent for someone who can't edit the board. */
  editPhase?: (phaseId: string, edit: BoardLabelEdit) => Promise<unknown>;
}

export interface BoardContentReads {
  /** The phases read: a host shows its skeleton while it is pending and its error when it failed. */
  phases: UseQueryResult<BoardPhasesSnapshot>;
  /** What the board shows around its cards, for the skeleton as for the board. */
  chrome: BoardChromeValues;
  /** Everything the board shows, once its phases answered. */
  data: BoardContentValues | undefined;
  actions: BoardContentWrites;
}

/**
 * Reads and writes everything a board screen shows: pass `data` and `actions` to playground-ui's
 * `BoardContent`, and `chrome` to `BoardContent.Skeleton` while `phases` loads. Pairs with `prefetchBoardContent`.
 */
export function useBoardContent(
  factoryProjectId: string,
  board: string,
  request: BoardContentRequest,
  viewerId: string | undefined,
): BoardContentReads {
  const phases = useBoardPhasesQuery(factoryProjectId, request.phases);
  const catalog = useBoardCatalog(factoryProjectId);
  const sessions = useCardSessions(factoryProjectId);
  const decisions = useItemDecisions(factoryProjectId);
  const attentionReasons = useAttentionReasons(factoryProjectId, decisions.effectByItem);
  const workingPhases = new Set(
    catalog.data
      ?.find(entry => entry.id === board)
      ?.phases.filter(phase => phase.kind === 'working')
      .map(phase => phase.id),
  );
  // Any card the board gave up on may run its phase again, as the server allows for every phase run it
  // stopped retrying, failed decision or not. Running the phase again works on every such card, also one
  // whose failure the board never retries, and continues a skill phase's work in the card's session.
  const givenUpCandidates =
    decisions.isCurrent && sessions.current && !phases.isPlaceholderData
      ? (phases.data?.workItems ?? []).filter(
          item =>
            item.stages.some(stage => workingPhases.has(stage)) &&
            Object.keys(item.sessions).length > 0 &&
            !sessions.held.has(item.id),
        )
      : [];
  const interruptedPhases = useInterruptedPhases(
    factoryProjectId,
    givenUpCandidates.map(item => item.id),
  );
  const givenUpReasons = useGivenUpReasons(factoryProjectId, givenUpCandidates);
  const runQueue = useRunQueue(factoryProjectId);
  const filterOptions = useWorkItemFilterOptionsQuery(factoryProjectId);
  // Keyed by the people the filters name: read before they answer, the activity would download twice.
  const activity = useBoardActivity(
    factoryProjectId,
    board,
    filterOptions.isPending ? undefined : (filterOptions.data?.actorIds ?? []),
  );
  const intakeRoutes = useIntakeRoutesQuery(factoryProjectId);
  const agents = useBoardAgents(factoryProjectId);

  const transition = useTransitionWorkItemMutation(factoryProjectId, viewerId);
  const create = useUpsertWorkItemMutation(factoryProjectId);
  const update = useUpdateWorkItemMutation(factoryProjectId);
  const remove = useDeleteWorkItemMutation(factoryProjectId);
  const approve = useFactoryDecisionAction(factoryProjectId, 'approve');
  const dismiss = useFactoryDecisionAction(factoryProjectId, 'dismiss');
  const retry = useFactoryDecisionAction(factoryProjectId, 'retry');
  const canEdit = useCanEditBoard(factoryProjectId, board);
  const editBoard = useEditBoardMutation(factoryProjectId, board);
  const evaluatingStages = useMemo(
    () => new Map(transition.pendingTransitions.map(({ itemId, stage }) => [itemId, stage])),
    [transition.pendingTransitions],
  );

  const snapshotCurrent = !phases.isPlaceholderData;
  const nextAnswer = useNextAnswer(snapshotCurrent, phases.data);

  const chrome: BoardChromeValues = {
    boards: catalog.data ?? NO_BOARDS,
    runQueue: runQueue.data,
    filterOptions: filterOptions.data,
    activity: activity.data,
    agents: agents.data,
    intakeRoutes: intakeRoutes.data?.intakeRoutes,
  };

  return {
    phases,
    chrome,
    data: phases.data && {
      ...chrome,
      snapshot: phases.data,
      snapshotCurrent,
      sessions,
      decisions,
      // A failed run's own reason wins over the reason the board gave up for.
      attentionReasons:
        givenUpReasons.size === 0 ? attentionReasons : new Map([...givenUpReasons, ...attentionReasons]),
      interruptedPhases,
      // Only with every read that says who holds a card answered does the board refuse a move itself.
      ownersKnown: snapshotCurrent && decisions.isCurrent && runQueue.isSuccess && sessions.current,
      evaluatingStages,
    },
    actions: {
      transition: transition.mutateAsync,
      createItem: ({ title, board }) =>
        create.mutateAsync({ source: 'manual', sourceKey: null, title, board } satisfies CreateWorkItemInput),
      updateItem: (id, patch) => update.mutateAsync({ id, patch }),
      removeItem: id => remove.mutateAsync(id),
      approveDecision: approve.mutateAsync,
      dismissDecision: dismiss.mutateAsync,
      retryDecision: retry.mutateAsync,
      loadMore: (stage, listed) => {
        // Every phase waits for a changed view's first answer; a phase already listed deeper asks for more.
        const viewAnswering = !snapshotCurrent && Object.keys(request.phases.windows).length === 0;
        if (viewAnswering) return nextAnswer();
        return request.deepen(stage, listed) ? nextAnswer() : Promise.resolve();
      },
      editPhase: canEdit ? (phaseId, edit) => editBoard.mutateAsync({ phase: { id: phaseId, ...edit } }) : undefined,
    },
  };
}

/**
 * A promise for the board's next answer to the view it asks for: resolved once `answered` holds for
 * `data` other than the one on screen when it was asked, so a deeper phase settles once it shows.
 */
function useNextAnswer(answered: boolean, data: unknown): () => Promise<void> {
  const waiting = useRef<(() => void)[]>([]);
  useEffect(() => {
    if (!answered) return;
    const settled = waiting.current;
    waiting.current = [];
    for (const resolve of settled) resolve();
  }, [answered, data]);
  return () => new Promise<void>(resolve => waiting.current.push(resolve));
}

const NO_REASONS: ReadonlyMap<string, string> = new Map();

/** Why the board gave up on each card's run in a phase the card holds, as the board run records it. */
function useGivenUpReasons(factoryProjectId: string, items: readonly WorkItem[]): ReadonlyMap<string, string> {
  const factory = useFactory(factoryProjectId);
  return useQueries({
    queries: items.map(item => workItemRunStateQueryOptions(factory, item.id)),
    combine: results => {
      if (items.length === 0) return NO_REASONS;
      const reasons = new Map<string, string>();
      items.forEach((item, index) => {
        const runState = results[index]?.data;
        if (runState?.state !== 'needs_attention' || !runState.reason) return;
        if (runState.phase === undefined || !item.stages.includes(runState.phase)) return;
        reasons.set(item.id, runState.reason);
      });
      return reasons;
    },
  });
}
