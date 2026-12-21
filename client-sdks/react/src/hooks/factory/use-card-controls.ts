import type {
  BoardCatalogResponse,
  FactoryDecisionSummary,
  InstalledBoardInfo,
  RunQueueResponse,
  TransitionOutcome,
} from '@mastra/client-js';
import { useMemo } from 'react';

import { useCardSessions } from './use-board-activity';
import type { BoardCardTransition } from './use-board-content';
import { useBoardAgents, useBoardCatalog } from './use-boards';
import { useFactoryDecisionAction, useItemDecisions, useRunQueue } from './use-factory-decisions';
import { useTransitionWorkItemMutation } from './use-work-items';

const NO_BOARDS: readonly InstalledBoardInfo[] = [];
const NO_HELD: ReadonlySet<string> = new Set();

/** What a card's stage bar and draft actions show beyond the card: playground-ui's `CardControlsData`. */
export interface CardControlValues {
  boards: readonly InstalledBoardInfo[];
  /** The agents a phase may name, the default first; undefined from a server older than phase agents. */
  agents: BoardCatalogResponse['agents'];
  decisions: {
    proposalByItem: ReadonlyMap<string, FactoryDecisionSummary>;
    effectByItem: ReadonlyMap<string, FactoryDecisionSummary>;
  };
  /** The cards one of whose sessions holds them; empty until the session activity answered. */
  sessionHeld: ReadonlySet<string>;
  /** Per card: the stage its in-flight move goes to. */
  evaluatingStages: ReadonlyMap<string, string>;
  /** The automated runs waiting for a run slot; read only with `runQueue`. */
  runQueue?: RunQueueResponse;
}

/** The writes a card's stage bar and draft actions make: playground-ui's `CardControlsActions`. Each answers once the server did. */
export interface CardControlWrites {
  transition: (move: BoardCardTransition) => Promise<TransitionOutcome>;
  approveDecision: (decisionId: string) => Promise<unknown>;
  retryDecision: (decisionId: string) => Promise<unknown>;
}

/** playground-ui's `CardControls`: pass it as `controls` to `CardSessionFrame` and `CardDraftView`. */
export interface CardControlReads {
  data: CardControlValues;
  actions: CardControlWrites;
}

export interface CardControlOptions {
  /** Also read the run queue, for a card's draft that says where its run waits. */
  runQueue?: boolean;
}

/**
 * Reads who holds a project's cards and returns the moves and decisions a card's stage bar and draft
 * actions make. Pass an undefined project to read nothing, e.g. while no card shows. A route loader
 * can prefetch it with `boardCatalogQueryOptions`, `boardDecisionsQueryOptions`,
 * `sessionActivityQueryOptions` and `runQueueQueryOptions`.
 */
export function useCardControls(
  factoryProjectId: string | undefined,
  viewerId: string | undefined,
  { runQueue = false }: CardControlOptions = {},
): CardControlReads {
  const catalog = useBoardCatalog(factoryProjectId);
  const agents = useBoardAgents(factoryProjectId);
  const { proposalByItem, effectByItem } = useItemDecisions(factoryProjectId);
  const sessions = useCardSessions(factoryProjectId);
  const queue = useRunQueue(runQueue ? factoryProjectId : undefined);
  const transition = useTransitionWorkItemMutation(factoryProjectId, viewerId);
  const approve = useFactoryDecisionAction(factoryProjectId, 'approve');
  const retry = useFactoryDecisionAction(factoryProjectId, 'retry');
  const evaluatingStages = useMemo(
    () => new Map(transition.pendingTransitions.map(({ itemId, stage }) => [itemId, stage])),
    [transition.pendingTransitions],
  );

  return {
    data: {
      boards: catalog.data ?? NO_BOARDS,
      agents: agents.data,
      decisions: { proposalByItem, effectByItem },
      // Until the activity answers, a card missing from it may still be held: hold none rather than guess.
      sessionHeld: sessions.current ? sessions.held : NO_HELD,
      evaluatingStages,
      runQueue: queue.data,
    },
    actions: {
      transition: transition.mutateAsync,
      approveDecision: approve.mutateAsync,
      retryDecision: retry.mutateAsync,
    },
  };
}
