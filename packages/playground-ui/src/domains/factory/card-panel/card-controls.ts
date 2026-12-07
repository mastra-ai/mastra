import type {
  FactoryDecisionSummary,
  InstalledBoardInfo,
  RunQueueResponse,
  TransitionOutcome,
} from '@mastra/client-js';

import type { CardTransition } from '../board-page/use-card-moves';

/** What a card's stage bar and draft actions show beyond the card itself: `useCardControls(…).data` from `@mastra/react`. */
export interface CardControlsData {
  /** The catalog's boards: a card's board decides where it may go. */
  boards: readonly InstalledBoardInfo[];
  /** Per card: the run proposed on it, and the effect already in flight or failed behind it. */
  decisions: {
    proposalByItem: ReadonlyMap<string, FactoryDecisionSummary>;
    effectByItem: ReadonlyMap<string, FactoryDecisionSummary>;
  };
  /** The cards one of whose sessions holds them; empty until the session activity answered. */
  sessionHeld: ReadonlySet<string>;
  /** Per card: the stage its in-flight move goes to. */
  evaluatingStages: ReadonlyMap<string, string>;
  /** The automated runs waiting for a run slot; absent where the host doesn't read them. */
  runQueue?: RunQueueResponse;
}

/** The writes a card's stage bar and draft actions make: `useCardControls(…).actions`. Each answers once the server did. */
export interface CardControlsActions {
  transition: (move: CardTransition) => Promise<TransitionOutcome>;
  approveDecision: (decisionId: string) => Promise<unknown>;
  retryDecision: (decisionId: string) => Promise<unknown>;
}

/** The values and writes behind a card's moves, from the host's `useCardControls`. */
export interface CardControls {
  data: CardControlsData;
  actions: CardControlsActions;
}
