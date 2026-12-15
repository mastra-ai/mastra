/**
 * What the new session page reads about a project: how many cards wait behind each starter, and when cards
 * came in and shipped for its activity band. Split from the work-item routes so a host that serves the
 * page alone needs only auth, the projects domain, the work-items domain and the project's boards.
 */

import type { ApiRoute } from '@mastra/core/server';

import { operationRoute } from '../api/http.js';
import { defineOperation, empty, json, text } from '../api/operation.js';
import type { FactoryOperation } from '../api/operation.js';
import { requireProject } from '../api/project.js';
import { DEFAULT_BOARD_ID } from '../boards/index.js';
import type { ProjectBoardSource } from '../boards/project-boards.js';
import type { FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { hashedBody, matchesEtag } from './board-snapshot.js';
import { FACTORY_ROUTE_CONTRACTS } from './contracts.js';
import type { RouteDependencies } from './route.js';
import { Route } from './route.js';
import { workItemActivity } from './work-item-activity.js';
import {
  CARD_DECISION_PAGE_SIZE,
  CARD_DECISION_STATUSES,
  cardsWithFailedRun,
  workItemStarters,
} from './work-item-starters.js';

export interface DraftPageRoutesDeps extends RouteDependencies {
  projects: Pick<FactoryProjectsStorage, 'ensureReady' | 'get'>;
  workItems: Pick<WorkItemsStorage, 'ensureReady' | 'listShared' | 'listDeferredDecisionPage'>;
  boards: ProjectBoardSource;
}

export class DraftPageRoutes extends Route<DraftPageRoutesDeps> {
  operations(): FactoryOperation[] {
    const { projects, workItems, boards } = this.deps;
    return [
      // ── What the draft page's starter buttons count on the default board ────
      defineOperation('workItemStarters', {
        access: 'read',
        effect: 'read',
        handle: async (input, ctx) => {
          const resolved = await requireProject(projects, input, ctx);
          const project = { orgId: resolved.orgId, factoryProjectId: resolved.factoryProjectId };
          await workItems.ensureReady();
          const [cards, registry, { decisions }] = await Promise.all([
            workItems.listShared(project),
            boards.load(project),
            workItems.listDeferredDecisionPage({
              ...project,
              statuses: [...CARD_DECISION_STATUSES],
              limit: CARD_DECISION_PAGE_SIZE,
            }),
          ]);
          return json(
            workItemStarters({
              board: registry.get(DEFAULT_BOARD_ID),
              cards,
              failedCardIds: cardsWithFailedRun(decisions),
              now: Date.now(),
            }),
          );
        },
      }),

      // ── When cards were created and completed, for the draft page's band ────
      defineOperation('workItemActivity', {
        access: 'read',
        effect: 'read',
        handle: async (input, ctx) => {
          const resolved = await requireProject(projects, input, ctx);
          const query = FACTORY_ROUTE_CONTRACTS.workItemActivity.querySchema.safeParse({
            since: input.query('since'),
          });
          if (!query.success) return json({ error: 'invalid_activity_since' }, 400);
          const project = { orgId: resolved.orgId, factoryProjectId: resolved.factoryProjectId };
          await workItems.ensureReady();
          const [cards, registry] = await Promise.all([workItems.listShared(project), boards.load(project)]);
          const answer = hashedBody(workItemActivity(cards, registry, query.data.since));
          // A draft tab asks again on each feed frame; most frames change no card of the period.
          const headers = { ETag: answer.etag, 'Cache-Control': 'private, no-cache' };
          if (matchesEtag(ctx.ifNoneMatch, answer.etag)) return empty(304, headers);
          return text(answer.json, 200, { ...headers, 'Content-Type': 'application/json; charset=UTF-8' });
        },
      }),
    ];
  }

  routes(): ApiRoute[] {
    return this.operations().map(operation => operationRoute(operation, this.deps));
  }
}
