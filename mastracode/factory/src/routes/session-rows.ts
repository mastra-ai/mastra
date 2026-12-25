import type { ApiRoute } from '@mastra/core/server';

import { operationRoute } from '../api/http.js';
import { defineOperation, json, revalidated } from '../api/operation.js';
import type { FactoryOperation, OperationContext, OperationInput } from '../api/operation.js';

import type { ProjectBoardSource } from '../boards/project-boards.js';
import type { LiveSessions } from '../session/live-sessions.js';
import { sessionActivity, sessionRowsView } from '../session/session-row-view.js';
import { runningSessionIds } from '../session/session-rows.js';
import type { SessionRowIndex, SessionStatusViewer } from '../session/session-rows.js';
import type { StoredSessionRun, StoredSessionRunReader } from '../session/stored-session-runs.js';
import type { Card, WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { hashedBody, sessionIdsWhere } from './board-snapshot.js';
import { FACTORY_ROUTE_CONTRACTS } from './contracts.js';
import type { ProjectSessions, ProjectSessionsReader, SeenSessions } from './project-sessions.js';
import type { RouteAuth } from './route.js';
import { CARD_DECISION_PAGE_SIZE, CARD_DECISION_STATUSES, cardsAwaitingPerson } from './work-item-starters.js';

interface ProjectScope {
  orgId: string;
  factoryProjectId: string;
}

type ViewerScope = ProjectScope & { userId: string };

interface SessionRowRouteDependencies {
  /** The caller and the project in the `:id` param; throws the refusal otherwise. */
  resolveProject(input: OperationInput, ctx: OperationContext): Promise<ViewerScope>;
  auth: RouteAuth;
  workItems: Pick<WorkItemsStorage, 'ensureReady' | 'listDeferredDecisionPage'>;
  boards: ProjectBoardSource;
  liveSessions: Pick<LiveSessions, 'parked' | 'sessionOnThread'>;
  sessionCards(scope: ProjectScope): Promise<readonly Card[]>;
  projectSessions: ProjectSessionsReader;
  activeRuns: () => readonly { threadId: string; resourceId?: string }[];
  /**
   * The runs storage holds on sessions' own threads, which any process sharing the storage reads alike.
   * Absent, a session's status comes from this process's runs alone.
   */
  storedRuns?: StoredSessionRunReader;
  authEnabled: () => boolean;
}

interface SessionFacts {
  seen: SeenSessions;
  cards: readonly Card[];
  index: SessionRowIndex;
  viewer: SessionStatusViewer;
}

async function sessionFacts(deps: SessionRowRouteDependencies, scope: ViewerScope): Promise<SessionFacts> {
  const project = { orgId: scope.orgId, factoryProjectId: scope.factoryProjectId };
  await deps.workItems.ensureReady();
  const [sessions, cards, boards, { decisions }] = await Promise.all([
    deps.projectSessions(project),
    deps.sessionCards(project),
    deps.boards.load(project),
    deps.workItems.listDeferredDecisionPage({
      ...project,
      statuses: [...CARD_DECISION_STATUSES],
      limit: CARD_DECISION_PAGE_SIZE,
    }),
  ]);
  const seen = sessions.seenBy(scope.userId);
  const cardSessionIds = new Set(sessionIdsWhere(cards, () => true));
  const stored = await readStoredRuns(
    deps.storedRuns,
    new Set([...seen.sessions.map(s => s.sessionId), ...cardSessionIds]),
  );
  const isParked = (sessionId: string) => deps.liveSessions.parked(sessionId) !== undefined;
  const activeRuns = deps.activeRuns();
  // A run this process holds is told here as it changes, ahead of storage: a resumed approval still reads
  // suspended for a moment. Storage tells the rest: runs other processes hold and runs no process holds.
  const heldHere = new Set(activeRuns.map(run => run.threadId));
  const storedElsewhere = stored.filter(run => !heldHere.has(run.threadId) && !isParked(run.threadId));
  const ownSessionIds = new Set(seen.sessions.flatMap(s => (s.userId === scope.userId ? [s.sessionId] : [])));
  // The same reach as a parked run held here: a card's session, or one of the reader's own.
  const parkedInReach = (sessionId: string) => cardSessionIds.has(sessionId) || ownSessionIds.has(sessionId);
  return {
    seen,
    cards,
    index: sessions.rowIndex(cards, boards),
    viewer: {
      viewerUserId: scope.userId,
      awaitingPerson: cardsAwaitingPerson(decisions),
      // A run held elsewhere counts as one held here does, a run waiting on a person included.
      runningSessionIds: runningSessionIds([...activeRuns, ...storedElsewhere], {
        authEnabled: deps.authEnabled(),
        viewerUserId: scope.userId,
        factoryProjectId: scope.factoryProjectId,
        visibleSessionIds: seen,
        sessionOnThread: threadId => deps.liveSessions.sessionOnThread(threadId),
      }),
      parkedSessionIds: new Set([
        ...sessionIdsWhere(cards, isParked),
        ...[...ownSessionIds].filter(isParked),
        ...storedElsewhere.flatMap(run => (run.parked && parkedInReach(run.threadId) ? [run.threadId] : [])),
      ]),
    },
  };
}

const NO_STORED_RUNS: readonly StoredSessionRun[] = [];

/** The stored runs of `sessionIds`. A failed read leaves statuses to this process's runs rather than fail the read. */
async function readStoredRuns(
  read: StoredSessionRunReader | undefined,
  sessionIds: ReadonlySet<string>,
): Promise<readonly StoredSessionRun[]> {
  if (!read || sessionIds.size === 0) return NO_STORED_RUNS;
  try {
    return await read(sessionIds);
  } catch (error) {
    console.warn("[Factory Sessions] Reading stored session runs failed; showing this process's runs alone", {
      error: error instanceof Error ? error.message : String(error),
    });
    return NO_STORED_RUNS;
  }
}

export function sessionRowOperations(deps: SessionRowRouteDependencies): FactoryOperation[] {
  return [
    defineOperation('sessionRows', {
      access: 'read',
      effect: 'read',
      handle: async (input, ctx) => {
        const resolved = await deps.resolveProject(input, ctx);
        const query = FACTORY_ROUTE_CONTRACTS.sessionRows.querySchema.safeParse({
          sort: input.query('sort'),
          groupBy: input.query('groupBy'),
          owner: input.query('owner'),
          status: input.query('status'),
          updated: input.query('updated'),
          source: input.query('source'),
          children: input.query('children'),
          pin: input.queries('pin'),
          open: input.query('open'),
          window: input.queries('window'),
        });
        if (!query.success) return json({ error: 'invalid_session_rows_query' }, 400);
        const { pin, children, ...view } = query.data;
        const facts = await sessionFacts(deps, resolved);
        const rows = facts.index.rows({
          ...facts.viewer,
          pinnedSessionIds: pin,
          revealChildSessions: children === 'true',
        });
        return revalidated(hashedBody(sessionRowsView(rows, view, resolved.userId, Date.now())));
      },
    }),

    defineOperation('sessionActivity', {
      access: 'read',
      effect: 'read',
      handle: async (input, ctx) => {
        const resolved = await deps.resolveProject(input, ctx);
        const { seen, cards, index, viewer } = await sessionFacts(deps, resolved);
        return revalidated(
          hashedBody(
            sessionActivity({
              sessions: seen.sessions,
              cards,
              runningSessionIds: viewer.runningSessionIds,
              parkedSessionIds: viewer.parkedSessionIds,
              cardStatuses: index.cardStatuses(viewer),
              sessionStatuses: index.sessionStatuses(viewer),
            }),
          ),
        );
      },
    }),
  ];
}

export function buildSessionRowRoutes(deps: SessionRowRouteDependencies): ApiRoute[] {
  return sessionRowOperations(deps).map(operation => operationRoute(operation, deps));
}
