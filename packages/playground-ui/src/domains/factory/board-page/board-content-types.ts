import type { IconAppearance } from '@internal/icons';
import type {
  BoardCatalogResponse,
  FactoryDecisionSummary,
  InstalledBoardInfo,
  InstalledPhaseInfo,
  IntakeRouteInfo,
  RunQueueResponse,
  SessionRowStatus,
  WorkItemFilterOptionsResponse,
} from '@mastra/client-js';
import type { BoardPhasesSnapshot } from '@mastra/react/hooks/factory';
import type { ReactNode } from 'react';

import type { AuditEventPage } from '../card';
import type { BoardFilterSources } from './board-filter-fields';
import type { BoardComposerWrites } from './use-board-composer';
import type { BoardRequest } from './use-board-request';

/** Whether anything files cards onto the board, so its first column can say how to start. */
export interface BoardIntakeSetup {
  fed: boolean;
  unrouted: boolean;
}

/** What the host app knows that the board can't fetch itself: who is looking, and the project's connections. */
export interface BoardHost {
  viewer?: { userId?: string; name?: string; email?: string; githubLogin?: string | null };
  repository?: string;
  filterSources: BoardFilterSources;
  intake: BoardIntakeSetup;
}

/** What the board knows of each card's decisions: the run proposed on it, and the effect in flight or failed behind it. */
export interface BoardItemDecisions {
  proposalByItem: ReadonlyMap<string, FactoryDecisionSummary>;
  effectByItem: ReadonlyMap<string, FactoryDecisionSummary>;
}

/** What a board shows around its cards, each read once it answered: the skeleton shows it too. */
export interface BoardChromeData {
  /** The project's boards, from the catalog: each card's own, and the ones it can move to. */
  boards: readonly InstalledBoardInfo[];
  /** The run queue, when it answered: the indicator in the toolbar and each waiting card's place. */
  runQueue?: RunQueueResponse;
  /** The people and labels the filters offer, when they answered. */
  filterOptions?: WorkItemFilterOptionsResponse;
  /** The board's recent activity, when it answered: who filed and moved its cards. */
  activity?: AuditEventPage;
  /** The catalog's agents, naming who works each phase. */
  agents?: BoardCatalogResponse['agents'];
  /** The project's intake routes, when they answered: how many rules move cards into each phase. */
  intakeRoutes?: readonly IntakeRouteInfo[];
}

/** The reads a board shows, as the host loaded them (`useBoardContent` from `@mastra/react`). */
export interface BoardContentData extends BoardChromeData {
  /** The phases the server listed for the board's view. */
  snapshot: BoardPhasesSnapshot;
  /** Whether `snapshot` answers the view on screen; false while a changed view's answer is on its way. */
  snapshotCurrent: boolean;
  /** Each card's session marker, and the cards one of whose sessions holds them. */
  sessions: { statuses: ReadonlyMap<string, SessionRowStatus>; held: ReadonlySet<string> };
  decisions: BoardItemDecisions;
  /** Why a card's failed phase run needs a person, as its board run records it. */
  attentionReasons: ReadonlyMap<string, string>;
  interruptedPhases?: ReadonlyMap<string, string>;
  /**
   * Whether every read that says who holds a card answered for the view on screen. When one has not,
   * the board refuses no move up front and the server, which holds the rule too, decides.
   */
  ownersKnown: boolean;
  /** Each card moving now, to the stage it is moving to. */
  evaluatingStages: ReadonlyMap<string, string>;
}

/** The writes a person makes from the board, through the host. Each answers once the server did. */
export interface BoardContentActions extends BoardComposerWrites {
  removeItem: (id: string) => Promise<unknown>;
  approveDecision: (decisionId: string) => Promise<unknown>;
  dismissDecision: (decisionId: string) => Promise<unknown>;
  retryDecision: (decisionId: string) => Promise<unknown>;
  /** Lists `stage` deeper than the `listed` cards it shows; answers once those cards are on the board. */
  loadMore: (stage: string, listed: number) => Promise<unknown>;
  /** Renames a phase or gives it another icon, from its header; absent for someone who can't edit the board. */
  editPhase?: (phaseId: string, edit: { name?: string; icon?: IconAppearance | null }) => Promise<unknown>;
}

/** What `BoardContent.Skeleton` shows while the board's first view loads: everything but the cards. */
export interface BoardContentSkeletonProps {
  factoryProjectId: string;
  definition: InstalledBoardInfo;
  /** The board's request (`useBoardRequest`), which the host reads the board with. */
  request: BoardRequest;
  host: BoardHost;
  data: BoardChromeData;
  /** The card a phase's setup opens on hover: `BoardPhaseSetupCard` with the host's rules and start switch. */
  phaseSetup: (phase: InstalledPhaseInfo) => ReactNode;
}

export interface BoardContentProps extends Omit<BoardContentSkeletonProps, 'data'> {
  data: BoardContentData;
  actions: BoardContentActions;
  /**
   * Shown under the initial phase's cards, and in place of its empty state, while the host cannot tell
   * what files cards onto the board: a skeleton while its intake setup loads, `BoardStageCardsError` when it failed.
   */
  intakePlaceholder?: ReactNode;
}
