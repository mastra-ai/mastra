/**
 * What the board shows about rule decisions and queued runs, and what a new session's starters and
 * activity band count, read from storage. Split from the work-item routes so a host that serves the
 * board needs only auth, audit, the projects and work-items domains, the project's boards, and (when it
 * runs Factory work) its run slots. Also settles decisions from the board: approve or dismiss a proposed
 * run, retry a failed one.
 */

import type { ApiRoute } from '@mastra/core/server';

import { operationRoute } from '../api/http.js';
import { defineOperation, empty, json, text } from '../api/operation.js';
import type { FactoryOperation, OperationContext, OperationInput } from '../api/operation.js';
import { requireProject } from '../api/project.js';

import { DEFAULT_BOARD_ID } from '../boards/index.js';
import type { ProjectBoardSource } from '../boards/project-boards.js';
import { overtakenDecisionIds } from '../rules/decision-applicability.js';
import type { AuditEmitter } from '../storage/domains/audit/domain.js';
import type { FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { resolveFactoryProposal, retryFactoryDecision } from '../work-items/decision-actions.js';
import { hashedBody, matchesEtag } from './board-snapshot.js';
import { emitCommitted } from './board-work-items.js';
import { FACTORY_ROUTE_CONTRACTS } from './contracts.js';
import { decisionSummary, encodeDecisionCursor } from './decision-wire.js';
import type { RouteDependencies } from './route.js';
import { Route } from './route.js';
import { readRunQueue } from './run-queue.js';
import type { ReadBoardRunState, ReadHostedRunStates } from './run-queue.js';
import { workItemActivity } from './work-item-activity.js';
import {
  CARD_DECISION_PAGE_SIZE,
  CARD_DECISION_STATUSES,
  cardsWithFailedRun,
  workItemStarters,
} from './work-item-starters.js';

export interface BoardLiveStateRoutesDeps extends RouteDependencies {
  projects: Pick<FactoryProjectsStorage, 'ensureReady' | 'get'>;
  workItems: WorkItemsStorage;
  audit: AuditEmitter;
  boards: ProjectBoardSource;
  /**
   * This server's dispatcher slot usage, shown as detail beside the queue's counts. The counts come
   * from storage and need no slots. Leave it out when slots do not bound the host's runs: with no
   * dispatcher, or one whose `executePhaseKickoff` hands each run to the host, which frees the slot
   * as soon as the run starts. The queue then reports no slots.
   */
  runSlots?: () => Parameters<typeof readRunQueue>[0]['slots'];
  /**
   * For a host whose `executePhaseKickoff` runs each phase itself: the board engine's `describe`.
   * A kickoff handed to the host counts as running while its card's board run is going. Without
   * it, the queue shows a handed-off run as neither going nor waiting.
   */
  boardRunState?: ReadBoardRunState;
  /**
   * The host's queue state by binding id, read once for the project's going handed-off kickoffs,
   * to tell a run waiting on the host's queue from one running. Omit paused or ended runs from
   * the map. Read only with `boardRunState`. This read never settles or cancels a run.
   */
  hostedRunStates?: ReadHostedRunStates;
}

export class BoardLiveStateRoutes extends Route<BoardLiveStateRoutesDeps> {
  async #resolve(input: OperationInput, ctx: OperationContext) {
    const { orgId, userId, factoryProjectId } = await requireProject(this.deps.projects, input, ctx);
    return { orgId, userId, factoryProjectId };
  }

  /** Releasing a parked run and dropping it: same request, opposite outcomes, both audited as consent. */
  #proposalOperation(verb: 'approve' | 'dismiss'): FactoryOperation {
    const { audit, workItems, boards } = this.deps;
    const key = verb === 'approve' ? 'decisionApprove' : 'decisionDismiss';
    const contract = FACTORY_ROUTE_CONTRACTS[key];
    return defineOperation(key, {
      access: 'write',
      effect: 'change',
      handle: async (input, ctx) => {
        const resolved = await this.#resolve(input, ctx);
        const parsedPath = contract.pathSchema.safeParse({
          id: resolved.factoryProjectId,
          decisionId: input.param('decisionId'),
        });
        if (!parsedPath.success) return json({ error: 'invalid_decision_id' }, 422);
        await workItems.ensureReady();
        // Load the registry first: a failed load must leave the proposal open for a retry, not settled.
        const registry = await boards.load(resolved);
        const settled = await resolveFactoryProposal({
          workItems,
          // The decision is saved before its audit; a failed audit is logged, not the request's error.
          audit: auditInput => emitCommitted(() => ctx.audit(audit, auditInput)),
          orgId: resolved.orgId,
          factoryProjectId: resolved.factoryProjectId,
          userId: resolved.userId,
          decisionId: parsedPath.data.decisionId,
          action: verb,
        });
        if (!settled.ok) return json({ error: settled.code }, 409);
        return json({ decision: decisionSummary(registry, settled.decision) });
      },
    });
  }

  operations(): FactoryOperation[] {
    const { workItems, boards } = this.deps;
    return [
      this.#proposalOperation('approve'),
      this.#proposalOperation('dismiss'),

      defineOperation('decisionRetry', {
        access: 'write',
        effect: 'change',
        handle: async (input, ctx) => {
          const resolved = await this.#resolve(input, ctx);
          const parsedPath = FACTORY_ROUTE_CONTRACTS.decisionRetry.pathSchema.safeParse({
            id: resolved.factoryProjectId,
            decisionId: input.param('decisionId'),
          });
          if (!parsedPath.success) return json({ error: 'invalid_decision_id' }, 422);
          await workItems.ensureReady();
          const registry = await boards.load(resolved);
          const retried = await retryFactoryDecision({
            workItems,
            boards: registry,
            orgId: resolved.orgId,
            factoryProjectId: resolved.factoryProjectId,
            decisionId: parsedPath.data.decisionId,
          });
          if (!retried.ok) return json({ error: retried.code }, 409);
          return json({ decision: decisionSummary(registry, retried.decision) });
        },
      }),

      // ── Bounded durable rule-decision status ────────────────────────────────
      defineOperation('decisionList', {
        access: 'read',
        effect: 'read',
        handle: async (input, ctx) => {
          const resolved = await this.#resolve(input, ctx);

          const query = FACTORY_ROUTE_CONTRACTS.decisionList.querySchema.safeParse({
            statuses: input.query('statuses'),
            before: input.query('before'),
            limit: input.query('limit'),
          });
          if (!query.success) {
            const field = query.error.issues[0]?.path[0];
            return json({ error: field === 'before' ? 'invalid_cursor' : 'invalid_decision_query' }, 400);
          }
          await workItems.ensureReady();
          const page = await workItems.listDeferredDecisionPage({
            orgId: resolved.orgId,
            factoryProjectId: resolved.factoryProjectId,
            statuses: query.data.statuses,
            before: query.data.before,
            limit: query.data.limit,
          });
          const last = page.decisions.at(-1);
          const registry = await boards.load(resolved);
          const overtaken = await overtakenDecisionIds(
            workItems,
            registry,
            resolved,
            page.decisions.filter(decision => decision.status === 'failed'),
          );
          return json({
            decisions: page.decisions.map(decision => decisionSummary(registry, decision, overtaken.has(decision.id))),
            ...(page.hasMore && last ? { nextCursor: encodeDecisionCursor(last) } : {}),
          });
        },
      }),

      // ── What a new session's starters count on the default board ─────────────
      defineOperation('workItemStarters', {
        access: 'read',
        effect: 'read',
        handle: async (input, ctx) => {
          const resolved = await this.#resolve(input, ctx);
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

      // ── When cards were created and completed, for a new session's band ─────
      defineOperation('workItemActivity', {
        access: 'read',
        effect: 'read',
        handle: async (input, ctx) => {
          const resolved = await this.#resolve(input, ctx);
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

      // ── Automated runs waiting for a run slot ───────────────────────────────
      defineOperation('runQueue', {
        access: 'read',
        effect: 'read',
        handle: async (input, ctx) => {
          const resolved = await this.#resolve(input, ctx);
          await workItems.ensureReady();
          return json(
            await readRunQueue({
              workItems,
              orgId: resolved.orgId,
              factoryProjectId: resolved.factoryProjectId,
              slots: this.deps.runSlots?.(),
              boardRunState: this.deps.boardRunState,
              hostedRunStates: this.deps.hostedRunStates,
              now: new Date(),
            }),
          );
        },
      }),
    ];
  }

  routes(): ApiRoute[] {
    return this.operations().map(operation => operationRoute(operation, this.deps));
  }
}
