import { BoardDefinitionError, boardRegistryOf } from '@mastra/factory/boards';
import type { InstalledBoard } from '@mastra/factory/boards';
import { compileStoredBoard } from '@mastra/factory/boards/stored-board';
import { FACTORY_ROUTE_CONTRACTS } from '@mastra/factory/routes/contracts';
import {
  CARD_DECISION_PAGE_SIZE,
  CARD_DECISION_STATUSES,
  cardsAwaitingPerson,
} from '@mastra/factory/routes/work-item-starters';
import { sessionActivity, sessionRowsView } from '@mastra/factory/session/session-row-view';
import { SessionRowIndex } from '@mastra/factory/session/session-rows';
import type { RowSession } from '@mastra/factory/session/session-rows';
import { processSessionRuns, readSessionRuns } from '@mastra/factory/session/session-runs';
import { http, HttpResponse } from 'msw';
import { z } from 'zod';

import { AGENT_CONTROLLER_ID } from '../../src/ui/domains/chat/services/constants';
import { queryValues, storedCard, stubbedReads, stubbedUserId } from './board-reads';
import type { StubbedReads } from './board-reads';

const dateSchema = z.coerce.date();

const wireSessionSchema = z
  .object({
    id: z.string().optional(),
    sessionId: z.string(),
    projectRepositoryId: z.string().nullish(),
    userId: z.string().default('user-1'),
    owner: z.object({ id: z.string(), name: z.string(), avatarUrl: z.string().optional() }).optional(),
    visibility: z.enum(['org', 'private']).default('org'),
    title: z.string().nullish(),
    branch: z.string().default(''),
    materializedAt: dateSchema.nullish(),
    createdAt: dateSchema.default(new Date(0)),
    updatedAt: dateSchema.optional(),
    followedWorkItemIds: z.array(z.string()).default([]),
  })
  .transform(
    ({ owner, ...session }): RowSession => ({
      id: session.id ?? session.sessionId,
      sessionId: session.sessionId,
      projectRepositoryId: session.projectRepositoryId ?? null,
      userId: session.userId,
      branch: session.branch,
      title: session.title ?? null,
      visibility: session.visibility,
      materializedAt: session.materializedAt ?? null,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt ?? session.createdAt,
      ...(owner ? { owner } : {}),
      followedWorkItemIds: session.followedWorkItemIds,
    }),
  );
const stubbedSessionsSchema = z.object({ sessions: z.array(wireSessionSchema) });
const stubbedSessionCardsSchema = z.object({
  workItems: z.array(z.unknown()).default([]),
  // A test states parked runs on its card listing; the server reads them from its live sessions.
  parkedSessionIds: z.array(z.string()).default([]),
});
const stubbedRunsSchema = z.object({
  runs: z.array(
    z.object({
      threadId: z.string(),
      resourceId: z
        .string()
        .nullish()
        .transform(id => id ?? undefined),
    }),
  ),
});
const stubbedDecisionsSchema = z.object({
  decisions: z.array(z.object({ workItemId: z.string().nullish(), status: z.string() })),
});
const cardDecisionStatusSchema = z.enum(CARD_DECISION_STATUSES);
const stubbedCatalogSchema = z.object({ boards: z.array(z.unknown()) });
const catalogBoardSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  title: z.string().optional(),
  phases: z.array(
    z.object({
      id: z.string(),
      name: z.string().optional(),
      title: z.string().optional(),
      kind: z.enum(['resting', 'working', 'terminal']),
      nextPhases: z.array(z.string()).optional(),
      context: z.string().optional(),
      role: z.string().optional(),
    }),
  ),
});

function installedBoard(listed: unknown): InstalledBoard[] {
  const board = catalogBoardSchema.safeParse(listed);
  if (!board.success) return [];
  try {
    return [
      compileStoredBoard({
        key: board.data.id,
        name: board.data.name ?? board.data.title ?? board.data.id,
        phases: board.data.phases.map(phase => ({
          key: phase.id,
          name: phase.name ?? phase.title ?? phase.id,
          kind: phase.kind,
          nextPhases: phase.nextPhases,
          runner: phase.kind === 'working' ? { context: phase.context ?? phase.role } : null,
        })),
      }),
    ];
  } catch (error) {
    if (error instanceof BoardDefinitionError) return [];
    throw error;
  }
}

function cardDecisions(page: unknown) {
  return stubbedDecisionsSchema
    .parse(page)
    .decisions.flatMap(({ workItemId, status }) => {
      const cardStatus = cardDecisionStatusSchema.safeParse(status);
      return cardStatus.success ? [{ workItemId: workItemId ?? null, status: cardStatus.data }] : [];
    })
    .slice(0, CARD_DECISION_PAGE_SIZE);
}

async function stubbedSessionFacts(reads: StubbedReads, factoryProjectId: string) {
  const [listed, list, me, active, catalog, decisions] = await Promise.all([
    reads.project('sessions'),
    reads.project('work-items?scope=sessions'),
    reads.origin('auth/me'),
    reads.origin(`api/agent-controller/${AGENT_CONTROLLER_ID}/active-runs`),
    reads.project('boards'),
    reads.project(`decisions?statuses=${CARD_DECISION_STATUSES.join(',')}&limit=${CARD_DECISION_PAGE_SIZE}`),
  ]);
  const failed = [listed, list, active, catalog, decisions].find(read => !read.ok);
  if (failed) return failed;
  const { sessions } = stubbedSessionsSchema.parse(await listed.json());
  const { workItems, parkedSessionIds } = stubbedSessionCardsSchema.parse(await list.json());
  const viewerUserId = await stubbedUserId(me);
  const cards = workItems.map(storedCard);
  const boards = boardRegistryOf(stubbedCatalogSchema.parse(await catalog.json()).boards.flatMap(installedBoard));
  const index = new SessionRowIndex(sessions, cards, boards);
  const { runs } = stubbedRunsSchema.parse(await active.json());
  const byId = new Map(sessions.map(session => [session.sessionId, session]));
  // The server reads the runs its process holds; a test states parked runs on its card listing instead.
  const { running } = await readSessionRuns(
    processSessionRuns({
      activeRuns: () => runs.map(run => ({ ...run, runId: `run-${run.threadId}` })),
      storage: undefined,
    }),
    {
      orgId: 'org-1',
      factoryProjectId,
      viewerUserId,
      seen: { sessions, has: sessionId => byId.has(sessionId) },
      cardSessionIds: index.cardSessionIds,
      session: sessionId => byId.get(sessionId),
    },
  );
  return {
    sessions,
    index,
    viewer: {
      viewerUserId,
      awaitingPerson: cardsAwaitingPerson(cardDecisions(await decisions.json())),
      runningSessionIds: running,
      parkedSessionIds: new Set(parkedSessionIds),
    },
  };
}

export const sessionReadHandlers = [
  http.get('*/web/factory/projects/:id/session-rows', async ({ request, params }) => {
    const url = new URL(request.url);
    const query = FACTORY_ROUTE_CONTRACTS.sessionRows.querySchema.safeParse({
      sort: url.searchParams.get('sort') ?? undefined,
      groupBy: url.searchParams.get('groupBy') ?? undefined,
      owner: url.searchParams.get('owner') ?? undefined,
      status: url.searchParams.get('status') ?? undefined,
      updated: url.searchParams.get('updated') ?? undefined,
      source: url.searchParams.get('source') ?? undefined,
      children: url.searchParams.get('children') ?? undefined,
      pin: queryValues(url, 'pin'),
      open: url.searchParams.get('open') ?? undefined,
      window: queryValues(url, 'window'),
    });
    if (!query.success) return HttpResponse.json({ error: 'invalid_session_rows_query' }, { status: 400 });
    const factoryProjectId = String(params.id);
    const facts = await stubbedSessionFacts(stubbedReads(request, factoryProjectId), factoryProjectId);
    if (facts instanceof Response) return facts;
    const { pin, children, ...view } = query.data;
    const rows = facts.index.rows({ ...facts.viewer, pinnedSessionIds: pin, revealChildSessions: children === 'true' });
    return HttpResponse.json(sessionRowsView(rows, view, facts.viewer.viewerUserId, Date.now()));
  }),
  http.get('*/web/factory/projects/:id/session-activity', async ({ request, params }) => {
    const factoryProjectId = String(params.id);
    const facts = await stubbedSessionFacts(stubbedReads(request, factoryProjectId), factoryProjectId);
    if (facts instanceof Response) return facts;
    const { sessions, index, viewer } = facts;
    return HttpResponse.json(
      sessionActivity({
        sessions,
        cardSessionIds: index.cardSessionIds,
        runningSessionIds: viewer.runningSessionIds,
        parkedSessionIds: viewer.parkedSessionIds,
        cardStatuses: index.cardStatuses(viewer),
        sessionStatuses: index.sessionStatuses(viewer),
      }),
    );
  }),
];
