/**
 * Mastra `apiRoutes` for Factory work items (the kanban board).
 *
 * Registered alongside the other `/web/*` routes behind the host auth gate.
 * The board is org-wide: every route re-resolves the caller's `(orgId, userId)`
 * tenant and scopes reads/writes by `orgId`, so any org member sees and moves
 * the same cards while `created_by` / stage history record who acted.
 */

import { workItemSource } from '@internal/factory-contract';
import type { ApiRoute } from '@mastra/core/server';

import { registerApiRoute } from '@mastra/core/server';
import type { Context } from 'hono';
import type { FactoryBoardEngine } from '../board-engine/engine.js';
import {
  boardPhaseOutcomes,
  DEFAULT_BOARD_ID,
  isPullRequestCard,
  isOpenPullRequestSource,
  pullRequestSourceNumber,
  pullRequestSources,
} from '../boards/index.js';
import type { BoardRegistry } from '../boards/index.js';
import type { IntakeRoutesReader } from '../boards/intake-routing.js';
import { toBoardSource } from '../boards/project-boards.js';
import type { ProjectBoardSource } from '../boards/project-boards.js';
import type { FeedMove } from '../feed-events.js';
import type {
  FactoryStartCoordinator,
  FactoryStartPreparedResult,
  FactoryStartRequest,
} from '../rules/start-coordinator.js';
import { FactoryStartTransitionError, WorkItemRepositoryError } from '../rules/start-coordinator.js';
import type { LiveSessions } from '../session/live-sessions.js';
import type { RunRepositoryResolution } from '../session/work-item-repository.js';
import type { AuditEmitter } from '../storage/domains/audit/domain.js';
import type { IntakeEvaluator } from '../storage/domains/boards/base.js';
import { effectiveModelScope } from '../storage/domains/projects/base.js';
import type { EffectiveModelScope, FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import type { QueueHealthStorage } from '../storage/domains/queue-health/base.js';
import { thresholdsOrDefault } from '../storage/domains/queue-health/base.js';
import type { Card, WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { WorkItemUpdateConflictError } from '../storage/domains/work-items/base.js';
import { computeFactoryMetrics, parseMetricsRange } from '../storage/domains/work-items/metrics.js';
import { buildAttentionRoutes } from './attention.js';
import { BoardCatalogRoutes } from './board-catalog.js';
import { BoardLiveStateRoutes } from './board-live-state.js';
import { hashedBody, matchesEtag } from './board-snapshot.js';
import { BoardWorkItemRoutes, allSessionCards, auditWorkItemPatch } from './board-work-items.js';
export { parseCreateWorkItem, parseUpdateWorkItem } from './board-work-items.js';
import { toWireWorkItem } from './card-wire.js';
import { FACTORY_ROUTE_CONTRACTS } from './contracts.js';
import { decisionSummary } from './decision-wire.js';
import type { ProjectSessionsReader } from './project-sessions.js';
import type { RouteDependencies } from './route.js';
import { loose, Route } from './route.js';
import { buildSessionRowRoutes } from './session-rows.js';
import { workItemActivity } from './work-item-activity.js';
import {
  CARD_DECISION_PAGE_SIZE,
  CARD_DECISION_STATUSES,
  cardsWithFailedRun,
  workItemStarters,
} from './work-item-starters.js';

export interface WorkItemRoutesDeps extends RouteDependencies {
  audit: AuditEmitter;
  /** Factory projects domain — validates the `:id` project belongs to the caller's org. */
  projects: FactoryProjectsStorage;
  /** Work-items domain backing the kanban board. */
  workItems: WorkItemsStorage;
  /** Boards installed for this Factory instance. */
  /** A fixed registry, or the per-project boards. Defaults to the built-in boards. */
  boardRegistry?: BoardRegistry | ProjectBoardSource;
  /** The project's intake routes, which place a card filed without a board. */
  intakeRoutes?: IntakeRoutesReader;
  /** Which evaluator places a filed card; the old `route-list` by default. */
  intakeEvaluator?: IntakeEvaluator;
  /** Per-project queue-health threshold config. */
  queueHealth: QueueHealthStorage;
  /** The board engine every stage move goes through. Stage moves 503 when absent. */
  boardEngine?: Pick<FactoryBoardEngine, 'requestMove' | 'cardDeleted' | 'submitMove' | 'describe'>;
  /** Tells the project's open boards how a move answered `202` ended. */
  announceMove?: (scope: { orgId: string; factoryProjectId: string }, move: FeedMove) => void;
  /** Coordinator that binds a Factory run before dispatching its kickoff. */
  startCoordinator?: Pick<FactoryStartCoordinator, 'prepare'>;
  sessionRepository?: (input: {
    orgId: string;
    factoryProjectId: string;
    item: Card;
  }) => Promise<RunRepositoryResolution>;
  /** Materialized sessions, read to report which sessions wait on someone and which session a run's thread is on. */
  liveSessions: Pick<LiveSessions, 'parked' | 'parkedIn' | 'sessionOnThread'>;
  /** This process's dispatcher run slots; absent or `undefined` while it runs no dispatcher. */
  runSlots?: () => { inUse: number; cap: number; interactive: { inUse: number; cap: number } } | undefined;
  projectSessions?: ProjectSessionsReader;
  activeRuns?: () => readonly { threadId: string; resourceId?: string }[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function readJson(c: Context): Promise<unknown | undefined> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

function parseStartBody(
  body: unknown,
  tenant: { orgId: string; userId: string },
  factoryProjectId: string,
  modelScope: EffectiveModelScope,
): FactoryStartRequest | null {
  const parsed = FACTORY_ROUTE_CONTRACTS.workItemStart.bodySchema.safeParse(body);
  return parsed.success ? { ...tenant, factoryProjectId, modelScope, ...parsed.data } : null;
}

/** The pull request a person picked closed before the pick was written. */
class PullRequestClosedError extends Error {}

export class WorkItemRoutes extends Route<WorkItemRoutesDeps> {
  #source: ProjectBoardSource | undefined;

  get #boards(): ProjectBoardSource {
    return (this.#source ??= toBoardSource(this.deps.boardRegistry));
  }

  /** Resolve the `(orgId, userId)` tenant or a ready-to-return error response. */
  async #resolveTenant(c: Context): Promise<{ orgId: string; userId: string } | { response: Response }> {
    await this.deps.auth.ensureUser(c);
    const tenant = this.deps.auth.tenant(c);
    if (!tenant) return { response: c.json({ error: 'unauthorized' }, 401) };
    if (!tenant.orgId) {
      return {
        response: c.json(
          { error: 'organization_required', message: 'The Factory board requires an organization.' },
          403,
        ),
      };
    }
    return { orgId: tenant.orgId, userId: tenant.userId };
  }

  /**
   * Resolve the tenant AND the org-owned project from the `:id` param. Work
   * items hang off a project, so listing/creating requires the project to
   * exist in the caller's org.
   */
  async #resolveProject(c: Context): Promise<
    | {
        orgId: string;
        userId: string;
        factoryProjectId: string;
        modelScope: EffectiveModelScope;
        defaultModelId: string | null;
      }
    | { response: Response }
  > {
    const tenant = await this.#resolveTenant(c);
    if ('response' in tenant) return tenant;

    const parsedPath = FACTORY_ROUTE_CONTRACTS.projectGet.pathSchema.safeParse({ id: c.req.param('id') });
    if (!parsedPath.success) {
      return { response: c.json({ error: 'Project not found' }, 404) };
    }
    const projectId = parsedPath.data.id;
    const { projects } = this.deps;
    await projects.ensureReady();
    const project = await projects.get({ orgId: tenant.orgId, id: projectId });
    if (!project) {
      return { response: c.json({ error: 'Project not found' }, 404) };
    }
    // Work-item starts are runs, so a hybrid Factory resolves the Factory's scope here.
    const modelScope = effectiveModelScope(project.modelScope, 'run');
    return {
      ...tenant,
      factoryProjectId: projectId,
      modelScope,
      defaultModelId: modelScope === 'factory' ? project.defaultModelId : null,
    };
  }

  /** Build the Factory work-item routes as Mastra `apiRoutes`. */
  routes(): ApiRoute[] {
    const { audit, workItems, queueHealth, boardEngine, startCoordinator, liveSessions, projectSessions, activeRuns } =
      this.deps;
    return [
      ...new BoardCatalogRoutes({ auth: this.deps.auth, projects: this.deps.projects, boards: this.#boards }).routes(),
      ...new BoardWorkItemRoutes({
        auth: this.deps.auth,
        audit,
        projects: this.deps.projects,
        workItems,
        boards: this.#boards,
        boardEngine,
        announceMove: this.deps.announceMove,
        intakeRoutes: this.deps.intakeRoutes,
        intakeEvaluator: this.deps.intakeEvaluator,
      }).routes(),
      ...new BoardLiveStateRoutes({
        auth: this.deps.auth,
        projects: this.deps.projects,
        workItems,
        audit,
        boards: this.#boards,
        runSlots: this.deps.runSlots,
      }).routes(),
      // ── Flow metrics aggregated over the project's work items ───────────────
      registerApiRoute(FACTORY_ROUTE_CONTRACTS.metricsGet.path, {
        method: FACTORY_ROUTE_CONTRACTS.metricsGet.method,
        requiresAuth: false,
        handler: async c => {
          const context = loose(c);
          const resolved = await this.#resolveProject(context);
          if ('response' in resolved) return resolved.response;
          const query = FACTORY_ROUTE_CONTRACTS.metricsGet.querySchema.safeParse({
            from: context.req.query('from'),
            to: context.req.query('to'),
          });
          if (!query.success) return c.json({ error: 'invalid_metrics_range' }, 400);
          const { windowStart, windowEnd } = parseMetricsRange(query.data.from, query.data.to, new Date());
          await workItems.ensureReady();
          const items = await workItems.listShared({
            orgId: resolved.orgId,
            factoryProjectId: resolved.factoryProjectId,
          });
          const boards = await this.#boards.load({
            orgId: resolved.orgId,
            factoryProjectId: resolved.factoryProjectId,
          });
          return c.json({
            metrics: computeFactoryMetrics(items, { windowStart, windowEnd }, boardPhaseOutcomes(boards)),
          });
        },
      }),

      // ── What the draft page's starter buttons count on the default board ────
      registerApiRoute(FACTORY_ROUTE_CONTRACTS.workItemStarters.path, {
        method: FACTORY_ROUTE_CONTRACTS.workItemStarters.method,
        requiresAuth: false,
        handler: async c => {
          const resolved = await this.#resolveProject(loose(c));
          if ('response' in resolved) return resolved.response;
          const project = { orgId: resolved.orgId, factoryProjectId: resolved.factoryProjectId };
          await workItems.ensureReady();
          const [cards, boards, { decisions }] = await Promise.all([
            workItems.listShared(project),
            this.#boards.load(project),
            workItems.listDeferredDecisionPage({
              ...project,
              statuses: [...CARD_DECISION_STATUSES],
              limit: CARD_DECISION_PAGE_SIZE,
            }),
          ]);
          return c.json(
            workItemStarters({
              board: boards.get(DEFAULT_BOARD_ID),
              cards,
              failedCardIds: cardsWithFailedRun(decisions),
              now: Date.now(),
            }),
          );
        },
      }),

      // ── What a card's board run records it doing ─────────────────────────────
      registerApiRoute(FACTORY_ROUTE_CONTRACTS.workItemRunState.path, {
        method: FACTORY_ROUTE_CONTRACTS.workItemRunState.method,
        requiresAuth: false,
        handler: async c => {
          const resolved = await this.#resolveProject(loose(c));
          if ('response' in resolved) return resolved.response;
          const parsedPath = FACTORY_ROUTE_CONTRACTS.workItemRunState.pathSchema.safeParse({
            id: resolved.factoryProjectId,
            workItemId: loose(c).req.param('workItemId'),
          });
          if (!parsedPath.success) return c.json({ error: 'Work item not found' }, 404);
          await workItems.ensureReady();
          const item = await workItems.get({ orgId: resolved.orgId, id: parsedPath.data.workItemId });
          if (!item || item.factoryProjectId !== resolved.factoryProjectId) {
            return c.json({ error: 'Work item not found' }, 404);
          }
          // The card's run names no organization; the card read above is what scopes the answer.
          const runState = await boardEngine?.describe?.({ workItemId: item.id });
          return c.json(runState ? { runState } : {});
        },
      }),

      // ── When cards were created and completed, for the draft page's band ────
      registerApiRoute(FACTORY_ROUTE_CONTRACTS.workItemActivity.path, {
        method: FACTORY_ROUTE_CONTRACTS.workItemActivity.method,
        requiresAuth: false,
        handler: async c => {
          const context = loose(c);
          const resolved = await this.#resolveProject(context);
          if ('response' in resolved) return resolved.response;
          const query = FACTORY_ROUTE_CONTRACTS.workItemActivity.querySchema.safeParse({
            since: context.req.query('since'),
          });
          if (!query.success) return c.json({ error: 'invalid_activity_since' }, 400);
          const project = { orgId: resolved.orgId, factoryProjectId: resolved.factoryProjectId };
          await workItems.ensureReady();
          const [cards, boards] = await Promise.all([workItems.listShared(project), this.#boards.load(project)]);
          const answer = hashedBody(workItemActivity(cards, boards, query.data.since));
          // A draft tab asks again on each feed frame; most frames change no card of the period.
          const headers = { ETag: answer.etag, 'Cache-Control': 'private, no-cache' };
          if (matchesEtag(c.req.header('if-none-match'), answer.etag)) return c.body(null, 304, headers);
          return c.body(answer.json, 200, { ...headers, 'Content-Type': 'application/json; charset=UTF-8' });
        },
      }),

      // ── Per-project queue-health age-threshold config (seconds) ─────────────
      registerApiRoute(FACTORY_ROUTE_CONTRACTS.healthThresholdsGet.path, {
        method: FACTORY_ROUTE_CONTRACTS.healthThresholdsGet.method,
        requiresAuth: false,
        handler: async c => {
          const resolved = await this.#resolveProject(loose(c));
          if ('response' in resolved) return resolved.response;
          await queueHealth.ensureReady();
          const stored = await queueHealth.getConfig(resolved.orgId, resolved.factoryProjectId);
          // Validate at the read choke point: `getConfig` round-trips a stored
          // JSONB row, and only `saveConfig` validates on write — a corrupted or
          // hand-edited row (empty / non-ascending) would otherwise flow to the
          // chart and invert bucket colors. Fall back to the default on invalid.
          return c.json({ thresholds: thresholdsOrDefault(stored) });
        },
      }),

      ...buildAttentionRoutes({
        workItems,
        boards: this.#boards,
        liveSessions,
        resolveProject: context => this.#resolveProject(loose(context)),
      }),

      ...(projectSessions && activeRuns
        ? buildSessionRowRoutes({
            workItems,
            boards: this.#boards,
            liveSessions,
            resolveProject: context => this.#resolveProject(loose(context)),
            sessionCards: async scope => allSessionCards(await workItems.listShared(scope)),
            projectSessions,
            activeRuns,
            authEnabled: () => this.deps.auth.enabled(),
          })
        : []),

      registerApiRoute(FACTORY_ROUTE_CONTRACTS.workItemSessionRepository.path, {
        method: FACTORY_ROUTE_CONTRACTS.workItemSessionRepository.method,
        requiresAuth: false,
        handler: async c => {
          const context = loose(c);
          const resolved = await this.#resolveProject(context);
          if ('response' in resolved) return resolved.response;
          const parsedPath = FACTORY_ROUTE_CONTRACTS.workItemSessionRepository.pathSchema.safeParse({
            id: resolved.factoryProjectId,
            workItemId: context.req.param('workItemId'),
          });
          if (!parsedPath.success) return c.json({ error: 'Work item not found' }, 404);
          await workItems.ensureReady();
          const item = await workItems.get({ orgId: resolved.orgId, id: parsedPath.data.workItemId });
          if (!item || item.factoryProjectId !== resolved.factoryProjectId) {
            return c.json({ error: 'Work item not found' }, 404);
          }
          const { sessionRepository } = this.deps;
          if (!sessionRepository) return c.json({ error: 'factory_session_repository_unavailable' }, 503);
          const resolution = await sessionRepository({
            orgId: resolved.orgId,
            factoryProjectId: resolved.factoryProjectId,
            item,
          });
          return c.json(
            resolution.status === 'resolved'
              ? {
                  status: resolution.status,
                  projectRepositoryId: resolution.projectRepositoryId,
                  slug: resolution.slug,
                }
              : { status: resolution.status, hint: resolution.hint },
          );
        },
      }),

      // ── Pick the pull request a card's sessions work on ──────────────────────
      registerApiRoute(FACTORY_ROUTE_CONTRACTS.workItemWorkingPullRequest.path, {
        method: FACTORY_ROUTE_CONTRACTS.workItemWorkingPullRequest.method,
        requiresAuth: false,
        handler: async c => {
          const context = loose(c);
          const resolved = await this.#resolveProject(context);
          if ('response' in resolved) return resolved.response;
          const contract = FACTORY_ROUTE_CONTRACTS.workItemWorkingPullRequest;
          const parsedPath = contract.pathSchema.safeParse({
            id: resolved.factoryProjectId,
            workItemId: context.req.param('workItemId'),
          });
          if (!parsedPath.success) return c.json({ error: 'Work item not found' }, 404);
          const body = contract.bodySchema.safeParse(await readJson(context));
          if (!body.success) return c.json({ error: 'invalid_working_pull_request' }, 400);
          await workItems.ensureReady();
          const existing = await workItems.get({ orgId: resolved.orgId, id: parsedPath.data.workItemId });
          if (!existing || existing.factoryProjectId !== resolved.factoryProjectId) {
            return c.json({ error: 'Work item not found' }, 404);
          }
          const source = pullRequestSources(existing).find(
            candidate => pullRequestSourceNumber(candidate) === body.data.pullRequest,
          );
          if (!source || isPullRequestCard({ source: workItemSource(existing.externalSource) })) {
            return c.json(
              { error: 'pull_request_not_linked', message: 'That pull request is not linked to this card.' },
              422,
            );
          }
          const closed = () => c.json({ error: 'pull_request_not_open', message: 'That pull request is closed.' }, 422);
          if (!isOpenPullRequestSource(source)) return closed();
          // The recorded head belongs to the pull request being replaced; the next push records this one's.
          const patch = {
            metadata: {
              openPullRequestNumber: body.data.pullRequest,
              pullRequestHeadSha: null,
              pullRequestHeadAt: null,
              pullRequestHeadDeliveryId: null,
            },
          };
          try {
            const updated = await workItems.update({
              orgId: resolved.orgId,
              id: existing.id,
              userId: resolved.userId,
              patch,
              expectedRevision: body.data.expectedRevision,
              // It may have closed since the read above without moving the card's revision.
              check: current => {
                const now = pullRequestSources(current).find(
                  candidate => pullRequestSourceNumber(candidate) === body.data.pullRequest,
                );
                if (!now || !isOpenPullRequestSource(now)) throw new PullRequestClosedError();
              },
            });
            if (!updated) return c.json({ error: 'Work item not found' }, 404);
            await auditWorkItemPatch({ audit, context, item: updated.item, patch });
            return c.json({ workItem: toWireWorkItem(updated.item) });
          } catch (error) {
            if (error instanceof PullRequestClosedError) return closed();
            if (error instanceof WorkItemUpdateConflictError) return c.json({ error: 'stale' }, 409);
            throw error;
          }
        },
      }),

      // ── Bind a Factory run before dispatching its kickoff ────────────────────
      registerApiRoute(FACTORY_ROUTE_CONTRACTS.workItemStart.path, {
        method: FACTORY_ROUTE_CONTRACTS.workItemStart.method,
        requiresAuth: false,
        handler: async c => {
          const resolved = await this.#resolveProject(loose(c));
          if ('response' in resolved) return resolved.response;
          if (!startCoordinator) {
            return c.json({ error: 'factory_start_unavailable' }, 503);
          }
          const input = parseStartBody(
            await readJson(loose(c)),
            resolved,
            resolved.factoryProjectId,
            resolved.modelScope,
          );
          if (!input) return c.json({ error: 'invalid_factory_start' }, 400);
          input.requestContext = loose(c).get('requestContext');
          input.defaultModelId = resolved.defaultModelId ?? undefined;
          await workItems.ensureReady();
          let prepared: FactoryStartPreparedResult;
          try {
            prepared = await startCoordinator.prepare(input);
          } catch (error) {
            if (error instanceof FactoryStartTransitionError) {
              return c.json({ result: error.result }, error.result.code === 'stale' ? 409 : 422);
            }
            if (error instanceof WorkItemRepositoryError) {
              return c.json({ error: error.code, message: error.message }, 409);
            }
            throw error;
          }
          return c.json({ prepared }, 202);
        },
      }),
    ];
  }
}
