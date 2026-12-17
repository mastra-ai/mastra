import type { ApiRoute } from '@mastra/core/server';

import { operationRoute } from '../api/http.js';
import { defineOperation, json, revalidated } from '../api/operation.js';
import type { FactoryOperation, OperationContext, OperationInput } from '../api/operation.js';
import { requireProject } from '../api/project.js';

import type { ProjectBoardSource } from '../boards/project-boards.js';
import { sessionActivity, sessionRowsView } from '../session/session-row-view.js';
import type { RowSession, SessionRowIndex, SessionStatusViewer } from '../session/session-rows.js';
import { readSessionRuns } from '../session/session-runs.js';
import type { SessionRunSources } from '../session/session-runs.js';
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

export interface SessionRowRouteDependencies {
  /** The caller and the project in the `:id` param; throws the refusal otherwise. */
  resolveProject(input: OperationInput, ctx: OperationContext): Promise<ViewerScope>;
  auth: RouteAuth;
  /** Its pending decisions say which cards wait on a person, and its run bindings where each card's run sits. */
  workItems: Pick<WorkItemsStorage, 'ensureReady' | 'listDeferredDecisionPage' | 'listRunBindings'>;
  boards: ProjectBoardSource;
  /** The project's cards that name a session. */
  sessionCards(scope: ProjectScope): Promise<readonly Card[]>;
  /** The project's sessions: at least those the reader sees. */
  projectSessions: ProjectSessionsReader<RowSession>;
  /** Where the host's runs are: Factory reads which sessions run and which wait on a person from them. */
  runs: SessionRunSources;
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
  const [sessions, [cards, isolatedSessionIds], boards, { decisions }] = await Promise.all([
    deps.projectSessions({ ...project, viewerUserId: scope.userId }),
    deps.sessionCards(project).then(async cards => [cards, await isolatedSessions(deps, project, cards)] as const),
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
  const live = await readSessionRuns(deps.runs, {
    ...project,
    viewerUserId: scope.userId,
    seen,
    cardSessionIds,
    isolatedSessionIds,
    session: sessionId => sessions.get(sessionId),
  });
  const { parked } = live;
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

/** The cards' sessions whose runs keep their own id as resource (untrusted content), as their bindings record. */
async function isolatedSessions(
  deps: SessionRowRouteDependencies,
  { orgId, factoryProjectId }: ProjectScope,
  cards: readonly Card[],
): Promise<ReadonlySet<string>> {
  const bindings = await deps.workItems.listRunBindings(
    orgId,
    factoryProjectId,
    cards.map(card => card.id),
  );
  return new Set(bindings.flatMap(binding => (binding.resourceId === binding.sessionId ? [binding.sessionId] : [])));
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
  /**
   * Its cards name the sessions, its pending decisions say which cards wait on a person, and its run bindings
   * where each card's run sits.
   */
  workItems: Pick<WorkItemsStorage, 'ensureReady' | 'listDeferredDecisionPage' | 'listRunBindings' | 'listShared'>;
  boards: ProjectBoardSource;
  /** The project's sessions: at least those the reader sees, as `viewerUserId` names them. */
  projectSessions: ProjectSessionsReader<RowSession>;
  /** Where the host's runs are: Factory reads which sessions run and which wait on a person from them. */
  runs: SessionRunSources;
}

/**
 * The sidebar's session rows and the board's session activity, both read from one set of facts so a
 * card's marker always matches its row. A host serves them with its own sessions and where its runs are,
 * and needs no agent controller.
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
