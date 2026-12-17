import type { ApiRoute } from '@mastra/core/server';

import { operationRoute } from '../api/http.js';
import { defineOperation, json, revalidated } from '../api/operation.js';
import type { FactoryOperation, OperationContext, OperationInput } from '../api/operation.js';
import { requireProject } from '../api/project.js';

import type { ProjectBoardSource } from '../boards/project-boards.js';
import { sessionActivity, sessionRowsView } from '../session/session-row-view.js';
import type { RowSession, SessionRowIndex, SessionStatusViewer } from '../session/session-rows.js';
import type { FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import type { Card, WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { hashedBody } from './board-snapshot.js';
import { allSessionCards } from './board-work-items.js';
import { FACTORY_ROUTE_CONTRACTS } from './contracts.js';
import type { ProjectSessionsReader, SeenSessions } from './project-sessions.js';
import { Route } from './route.js';
import type { RouteAuth, RouteDependencies } from './route.js';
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

/** Which of a project's sessions have a run going, and which wait on a person's answer, by the id their rows go by. */
export interface SessionLivenessFacts {
  running: ReadonlySet<string>;
  /** Absent on a host whose runs never wait on a person. */
  parked?: ReadonlySet<string>;
}

/** Tells the session routes which sessions run now and which wait on a person, read once per request. */
export interface SessionLiveness {
  /** Answer for the sessions in `seen` and `cardSessionIds`; other ids are ignored. */
  read(query: SessionRunsQuery): SessionLivenessFacts | Promise<SessionLivenessFacts>;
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
  /** The project's sessions: at least those the reader sees. */
  projectSessions: ProjectSessionsReader<RowSession>;
  liveness: SessionLiveness;
}

const NONE_PARKED: ReadonlySet<string> = new Set();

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
    deps.projectSessions({ ...project, viewerUserId: scope.userId }),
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
  const live = await deps.liveness.read({ ...project, viewerUserId: scope.userId, seen, cardSessionIds });
  const parked = live.parked ?? NONE_PARKED;
  return {
    seen,
    cards,
    index,
    viewer: {
      viewerUserId: scope.userId,
      awaitingPerson: cardsAwaitingPerson(decisions),
      runningSessionIds: live.running,
      // A run parks on its own session's owner, so only a card's session reaches its other readers.
      parkedSessionIds: new Set([
        ...[...cardSessionIds].filter(sessionId => parked.has(sessionId)),
        ...seen.sessions.flatMap(({ sessionId, userId }) =>
          userId === scope.userId && parked.has(sessionId) ? [sessionId] : [],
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

export interface SessionRowRoutesDeps extends RouteDependencies {
  projects: Pick<FactoryProjectsStorage, 'ensureReady' | 'get'>;
  /** Its cards name the sessions, and its pending decisions say which cards wait on a person. */
  workItems: Pick<WorkItemsStorage, 'ensureReady' | 'listDeferredDecisionPage' | 'listShared'>;
  boards: ProjectBoardSource;
  /** The project's sessions: at least those the reader sees, as `viewerUserId` names them. */
  projectSessions: ProjectSessionsReader<RowSession>;
  liveness: SessionLiveness;
}

/**
 * The sidebar's session rows and the board's session activity, both read from one set of facts so a
 * card's marker always matches its row. A host serves them with its own sessions and liveness, and needs
 * no agent controller.
 */
export class SessionRowRoutes extends Route<SessionRowRoutesDeps> {
  operations(): FactoryOperation[] {
    const { projects, workItems } = this.deps;
    return sessionRowOperations({
      ...this.deps,
      resolveProject: (input, ctx) => requireProject(projects, input, ctx),
      sessionCards: async scope => allSessionCards(await workItems.listShared(scope)),
    });
  }

  routes(): ApiRoute[] {
    return this.operations().map(operation => operationRoute(operation, this.deps));
  }
}
