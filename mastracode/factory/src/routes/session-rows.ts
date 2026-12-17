import type { ApiRoute } from '@mastra/core/server';

import { operationRoute } from '../api/http.js';
import { defineOperation, json, revalidated } from '../api/operation.js';
import type { FactoryOperation, OperationContext, OperationInput } from '../api/operation.js';

import type { ProjectBoardSource } from '../boards/project-boards.js';
import { sessionActivity, sessionRowsView } from '../session/session-row-view.js';
import type { RowSession, SessionRowIndex, SessionStatusViewer } from '../session/session-rows.js';
import type { Card, WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { hashedBody } from './board-snapshot.js';
import { FACTORY_ROUTE_CONTRACTS } from './contracts.js';
import type { ProjectSessionsReader, SeenSessions } from './project-sessions.js';
import type { RouteAuth } from './route.js';
import { CARD_DECISION_PAGE_SIZE, CARD_DECISION_STATUSES, cardsAwaitingPerson } from './work-item-starters.js';

interface ProjectScope {
  orgId: string;
  factoryProjectId: string;
}

type ViewerScope = ProjectScope & { userId: string };

/** Whose runs a host is asked about: the sessions one reader may hear of in one project. */
export interface SessionRunsQuery extends ProjectScope {
  viewerUserId: string;
  /** The project's sessions the reader may see. */
  seen: SeenSessions<RowSession>;
  /** Every session the project's cards name, whoever may see it, by the id its row goes by. */
  cardSessionIds: ReadonlySet<string>;
}

/** Which of a project's sessions have a run going, and which wait on a person's answer. */
export interface SessionLiveness {
  /**
   * The sessions with a run going now, by the id their rows go by. Answer for the sessions in
   * `seen` and `cardSessionIds`; other ids are ignored.
   */
  running(query: SessionRunsQuery): ReadonlySet<string> | Promise<ReadonlySet<string>>;
  /** Whether the session's run waits on a person's answer. Leave it out on a host whose runs never park. */
  parked?(sessionId: string): boolean;
}

export interface SessionRowRouteDependencies {
  /** The caller and the project in the `:id` param; throws the refusal otherwise. */
  resolveProject(input: OperationInput, ctx: OperationContext): Promise<ViewerScope>;
  auth: RouteAuth;
  /** Its pending decisions say which cards wait on a person. */
  workItems: Pick<WorkItemsStorage, 'ensureReady' | 'listDeferredDecisionPage'>;
  boards: ProjectBoardSource;
  /** The project's cards that name a session. */
  sessionCards(scope: ProjectScope): Promise<readonly Card[]>;
  /** The project's sessions, whoever may see them. */
  projectSessions: ProjectSessionsReader<RowSession>;
  liveness: SessionLiveness;
}

interface SessionFacts {
  seen: SeenSessions<RowSession>;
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
  const index = sessions.rowIndex(cards, boards);
  const { cardSessionIds } = index;
  const isParked = (sessionId: string) => deps.liveness.parked?.(sessionId) === true;
  return {
    seen,
    cards,
    index,
    viewer: {
      viewerUserId: scope.userId,
      awaitingPerson: cardsAwaitingPerson(decisions),
      runningSessionIds: await deps.liveness.running({ ...project, viewerUserId: scope.userId, seen, cardSessionIds }),
      parkedSessionIds: new Set([
        ...[...cardSessionIds].filter(isParked),
        ...seen.sessions.flatMap(({ sessionId, userId }) =>
          userId === scope.userId && isParked(sessionId) ? [sessionId] : [],
        ),
      ]),
    },
  };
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
              cardSessionIds: index.cardSessionIds,
              runningSessionIds: viewer.runningSessionIds,
              parkedSessionIds: viewer.parkedSessionIds,
              cardStatuses: index.cardStatuses(viewer),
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
