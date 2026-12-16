/**
 * Mastra `apiRoutes` for managing a project's intake routes: the ordered rules that place new
 * cards on a board and phase when they arrive.
 *
 * Reads need a signed-in user of the project's organization; writes need an organization admin in
 * tenant mode. A route's target must be an installed board and a phase new cards can reach when it
 * is written; a target that
 * stops existing later is reported in `problems` and skipped when cards arrive.
 */

import { DEFAULT_ROUTE_EVENTS } from '@internal/factory-contract';
import type { FactoryCommitDecision, RouteEvent } from '@internal/factory-contract';
import type { ApiRoute } from '@mastra/core/server';
import type { z } from 'zod';
import { operationRoute } from '../api/http.js';
import { canAdminister, defineOperation, empty, json, OperationError, requireAdmin } from '../api/operation.js';
import type {
  FactoryOperation,
  OperationAccess,
  OperationContext,
  OperationEffect,
  OperationInput,
  OperationResult,
} from '../api/operation.js';
import { requireTenant } from '../api/project.js';
import type { FactoryBoardEngine } from '../board-engine/engine.js';

import type { IntakeItemLookup } from '../boards/intake-lookup.js';
import { arrivalRuleFacts, intakeTargetProblem, resolveIntake } from '../boards/intake-routing.js';
import type { ProjectBoardCache } from '../boards/project-boards.js';
import type { BoardRegistry } from '../boards/registry.js';
import { applyReroute, planReroute, summarizeReroute } from '../boards/reroute.js';
import type { IntakeRefreshScope, IntakeRefreshSummary } from '../integrations/intake-refresh.js';
import type { AuditEmitter } from '../storage/domains/audit/domain.js';
import { StoredBoardError } from '../storage/domains/boards/base.js';
import type {
  StoredBoardScope,
  StoredBoardsStorage,
  StoredIntakeDecisionRecord,
  StoredIntakeRouteRecord,
} from '../storage/domains/boards/base.js';
import type { FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { FACTORY_ROUTE_CONTRACTS } from './contracts.js';
import { IntakeCheck, IntakeCheckRefusal, isDraft } from './intake-check.js';
import type { RouteDependencies } from './route.js';
import { Route } from './route.js';

export interface IntakeRouteRoutesDeps extends RouteDependencies {
  audit: AuditEmitter;
  projects: Pick<FactoryProjectsStorage, 'ensureReady' | 'get'>;
  storage: StoredBoardsStorage;
  /** Files the cards a route change moves to another board. */
  boardEngine: Pick<FactoryBoardEngine, 'requestPlacement'>;
  /** Cards an intake route change may move to another board. */
  workItems: Pick<
    WorkItemsStorage,
    | 'listShared'
    | 'update'
    | 'supersedeDecisionsForWorkItem'
    | 'get'
    | 'commitRuleEvaluation'
    | 'listDeferredDecisions'
    | 'getTransitionResultByIngress'
  >;
  /** The project's installed boards, to check route targets against. */
  boards: Pick<ProjectBoardCache, 'describe'>;
  /** Providers the tester can read an unseen item from by URL. */
  intakeLookups?: readonly IntakeItemLookup[];
  /** Integrations a board's Refresh asks to reconcile the project's intake sources now. */
  intakeRefreshers?: readonly IntakeRefresher[];
}

export interface IntakeRefresher {
  id: string;
  refreshIntake(scope: IntakeRefreshScope): Promise<IntakeRefreshSummary | null>;
}

type IntakeRefreshResult =
  | { integrationId: string; status: 'refreshed'; summary: Omit<IntakeRefreshSummary, 'errors'> }
  | { integrationId: string; status: 'failed' };

/**
 * How long after a project's refresh finishes before this replica runs another
 * for it. A refresh re-reads every card and lists every source, on rate limits
 * other projects share; the hourly reconcile repairs the rest.
 */
export const INTAKE_REFRESH_MIN_GAP_MS = 60_000;

type LinkedDecision = Extract<FactoryCommitDecision, { type: 'upsertLinkedWorkItem' }>;

function presentDecision(decision: StoredIntakeDecisionRecord) {
  const { boardKey, routeId, reason, sourceKey, title, url, decidedAt, id, outcome, evaluator } = decision;
  return { id, outcome, evaluator, boardKey, routeId, reason, sourceKey, title, url, decidedAt };
}

/** How far back the Rules page counts a card-move rule's skips. */
const SKIPPED_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

type Resolved = StoredBoardScope & { userId: string };

const ADMIN_REQUIRED = {
  error: 'organization_admin_required',
  message: 'Organization administrator access is required to change intake routes.',
};

/** The answer an intake operation gives for a refusal its checks or the store raised, else `undefined`. */
export function intakeRefusal(error: unknown): OperationError | undefined {
  if (error instanceof IntakeCheckRefusal) {
    return new OperationError(error.status, { error: error.code, message: error.message });
  }
  if (error instanceof StoredBoardError) {
    return new OperationError(
      error.code === 'intake_route_not_found' || error.code === 'intake_decision_not_found'
        ? 404
        : error.code === 'invalid_intake_route' ||
            error.code === 'intake_route_limit' ||
            error.code === 'invalid_intake_cursor'
          ? 422
          : 409,
      { error: error.code, message: error.message },
    );
  }
  return undefined;
}

function issueMessage(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .map(issue => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
    .join('; ');
}

function present(route: StoredIntakeRouteRecord, registry: BoardRegistry) {
  const { orgId: _orgId, factoryProjectId: _project, ...fields } = route;
  const problem = intakeTargetProblem(registry, route);
  return { ...fields, problems: problem ? [problem.message] : [] };
}

export class IntakeRouteRoutes extends Route<IntakeRouteRoutesDeps> {
  /** Refreshes running now, by project: a second Refresh while one runs waits for it instead of sweeping again. */
  readonly #refreshing = new Map<string, Promise<IntakeRefreshResult[]>>();
  /** When each project's last refresh on this replica finished. */
  readonly #refreshedAt = new Map<string, number>();

  async #resolve(input: OperationInput, ctx: OperationContext): Promise<Resolved> {
    const { projects } = this.deps;
    const tenant = requireTenant(ctx, 'Intake routes belong to an organization.');
    const parsed = FACTORY_ROUTE_CONTRACTS.intakeRouteList.pathSchema.safeParse({ id: input.param('id') });
    if (!parsed.success) throw new OperationError(404, { error: 'Project not found' });
    await projects.ensureReady();
    if (!(await projects.get({ orgId: tenant.orgId, id: parsed.data.id }))) {
      throw new OperationError(404, { error: 'Project not found' });
    }
    return { orgId: tenant.orgId, userId: tenant.userId, factoryProjectId: parsed.data.id };
  }

  async #requireAdmin(ctx: OperationContext, scope: Resolved): Promise<void> {
    await requireAdmin(ctx, scope.orgId, ADMIN_REQUIRED);
  }

  async #body<T>(input: OperationInput, schema: z.ZodType<T>): Promise<T> {
    let body: unknown;
    try {
      body = await input.json();
    } catch {
      throw new OperationError(400, { error: 'invalid_request', message: 'Invalid JSON body.' });
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      throw new OperationError(422, { error: 'invalid_intake_route', message: issueMessage(parsed.error.issues) });
    }
    return parsed.data;
  }

  #routeId(input: OperationInput): string {
    const parsed = FACTORY_ROUTE_CONTRACTS.intakeRouteGet.pathSchema.safeParse({
      id: input.param('id'),
      routeId: input.param('routeId'),
    });
    if (!parsed.success) throw new OperationError(404, { error: 'intake_route_not_found' });
    return parsed.data.routeId;
  }

  async #registry(scope: Resolved): Promise<BoardRegistry> {
    return (await this.deps.boards.describe(scope)).registry;
  }

  /** Refuses a target that isn't an installed board and phase, or, for a route placing new cards, one they can't land in. */
  async #checkTarget(
    scope: Resolved,
    route: {
      target: { boardKey: string; phaseKey?: string | null; moveToBoardKey?: string | null };
      on: readonly RouteEvent[];
      pullRequestOpenedMovesOnly?: boolean;
    },
  ) {
    const problem = intakeTargetProblem(await this.#registry(scope), route);
    if (problem) throw new OperationError(422, { error: problem.code, message: problem.message });
  }

  async #order(scope: Resolved, registry: BoardRegistry): Promise<string[]> {
    const order = await this.deps.storage.readIntakeOrder(scope, { boards: [...registry.keys()] });
    return order.boardKeys.filter(key => registry.has(key));
  }

  async #planReroute(scope: Resolved) {
    const [registry, routes, items] = await Promise.all([
      this.#registry(scope),
      this.deps.storage.listIntakeRoutes(scope),
      this.deps.workItems.listShared(scope),
    ]);
    return planReroute(routes, items, registry, await this.#order(scope, registry));
  }

  async #canEdit(ctx: OperationContext, scope: Resolved): Promise<boolean> {
    return canAdminister(ctx, scope.orgId);
  }

  async #list(ctx: OperationContext, scope: Resolved, routes?: StoredIntakeRouteRecord[]) {
    const registry = await this.#registry(scope);
    routes ??= await this.deps.storage.listIntakeRoutes(scope);
    return json({
      intakeRoutes: routes.map(route => present(route, registry)),
      canEdit: await this.#canEdit(ctx, scope),
    });
  }

  /** The project's boards in intake order: the stored order, with any board it lacks slotted in as a new one is. */
  async #intakeOrder(ctx: OperationContext, scope: Resolved) {
    const registry = await this.#registry(scope);
    const stored = await this.deps.storage.readIntakeOrder(scope, { boards: [...registry.keys()] });
    const listed = stored.boardKeys.filter(key => registry.has(key));
    const order = [...listed, ...[...registry.keys()].filter(key => !listed.includes(key))];
    return json({
      boards: order.map(boardKey => ({ boardKey, name: registry.get(boardKey)!.name })),
      origin: stored.origin,
      canEdit: await this.#canEdit(ctx, scope),
    });
  }

  #decisionId(input: OperationInput): string {
    const parsed = FACTORY_ROUTE_CONTRACTS.intakeRouteAgain.pathSchema.safeParse({
      id: input.param('id'),
      decisionId: input.param('decisionId'),
    });
    if (!parsed.success) throw new OperationError(404, { error: 'intake_decision_not_found' });
    return parsed.data.decisionId;
  }

  /**
   * Runs intake again for an item no board took. Refuses while no board's rules take it; otherwise
   * commits the item's arrival afresh, so the dispatcher files it as a new arrival would be.
   */
  async #routeAgain(input: OperationInput, ctx: OperationContext, scope: Resolved) {
    const { storage, workItems } = this.deps;
    const decision = await storage.getIntakeDecision(scope, this.#decisionId(input));
    if (!decision || decision.outcome !== 'not_routed' || !decision.arrival) {
      throw new OperationError(404, { error: 'intake_decision_not_found' });
    }
    if (decision.resolvedAt) {
      throw new OperationError(409, { error: 'intake_decision_resolved', message: 'This item has been filed since.' });
    }
    const arrival = decision.arrival as unknown as LinkedDecision;
    const [registry, routes] = await Promise.all([this.#registry(scope), storage.listIntakeRoutes(scope)]);
    const resolution = resolveIntake({
      routes,
      order: await this.#order(scope, registry),
      facts: await arrivalRuleFacts(arrival, {
        factoryProjectId: scope.factoryProjectId,
        registry,
        card: id => workItems.get({ orgId: scope.orgId, id }),
      }),
      registry,
    });
    if (resolution.outcome === 'not_routed') {
      throw new OperationError(422, { error: 'intake_not_routed', message: resolution.reason });
    }
    if (resolution.routeId === null) {
      throw new OperationError(422, { error: 'intake_not_routed', message: "No board's intake rules match it." });
    }
    const attempt = `intake-route-again:${decision.id}:${globalThis.crypto.randomUUID()}`;
    await workItems.commitRuleEvaluation({
      orgId: scope.orgId,
      factoryProjectId: scope.factoryProjectId,
      workItemId: null,
      ingress: { identity: attempt },
      expectedRevision: null,
      actor: { type: 'system', id: 'factory-intake-route-again' },
      outcome: { status: 'accepted' },
      decisions: [{ ...arrival, idempotencyKey: attempt }],
      causalChain: [],
      now: new Date(),
    });
    await ctx.audit(this.deps.audit, {
      action: 'factory.intake.routed_again',
      factoryProjectId: scope.factoryProjectId,
      targets: [{ type: 'intake_decision', id: decision.id, name: decision.title }],
      metadata: { sourceKey: decision.sourceKey, boardKey: resolution.board, routeId: resolution.routeId },
    });
    return json(
      { status: 'queued', boardKey: resolution.board, phaseKey: resolution.phase, routeId: resolution.routeId },
      202,
    );
  }

  async #respond(scope: Resolved, route: StoredIntakeRouteRecord, status: 200 | 201 = 200) {
    return json({ intakeRoute: present(route, await this.#registry(scope)) }, status);
  }

  async #audit(
    ctx: OperationContext,
    scope: Resolved,
    action: 'created' | 'updated' | 'deleted' | 'reordered',
    targets: { id: string; name: string }[],
  ) {
    await ctx.audit(this.deps.audit, {
      action: `factory.intake_route.${action}`,
      factoryProjectId: scope.factoryProjectId,
      targets: targets.map(route => ({ type: 'intake_route', id: route.id, name: route.name })),
    });
  }

  #operation(
    key: Parameters<typeof defineOperation>[0],
    access: OperationAccess,
    effect: OperationEffect,
    handle: (input: OperationInput, ctx: OperationContext) => Promise<OperationResult>,
  ): FactoryOperation {
    return defineOperation(key, {
      access,
      effect,
      ...(access === 'admin' && { adminRefusal: ADMIN_REQUIRED }),
      handle: async (input, ctx) => {
        try {
          return await handle(input, ctx);
        } catch (error) {
          throw intakeRefusal(error) ?? error;
        }
      },
    });
  }

  /** Members read the saved rules; running a draft of them needs the right to edit them. */
  async #check<T extends { boards?: unknown; order?: unknown }>(
    input: OperationInput,
    ctx: OperationContext,
    schema: z.ZodType<T>,
  ) {
    const scope = await this.#resolve(input, ctx);
    const body = await this.#body(input, schema);
    if (isDraft(body)) await this.#requireAdmin(ctx, scope);
    const check = new IntakeCheck({
      storage: this.deps.storage,
      workItems: this.deps.workItems,
      ...(this.deps.intakeLookups && { lookups: this.deps.intakeLookups }),
    });
    return { scope, body, check, registry: await this.#registry(scope) };
  }

  /** The running refresh for the project, a new one, or how many seconds until one may start. */
  #refresh(scope: Resolved): Promise<IntakeRefreshResult[]> | { retryAfterSeconds: number } {
    const key = `${scope.orgId}:${scope.factoryProjectId}`;
    const running = this.#refreshing.get(key);
    if (running) return running;
    const wait = (this.#refreshedAt.get(key) ?? -Infinity) + INTAKE_REFRESH_MIN_GAP_MS - Date.now();
    if (wait > 0) return { retryAfterSeconds: Math.ceil(wait / 1000) };
    this.#refreshedAt.delete(key);
    const target = { orgId: scope.orgId, factoryProjectId: scope.factoryProjectId };
    const refresh = Promise.all(
      (this.deps.intakeRefreshers ?? []).map(async (refresher): Promise<IntakeRefreshResult | null> => {
        try {
          const result = await refresher.refreshIntake(target);
          if (!result) return null;
          const { errors, ...summary } = result;
          // Provider and storage messages stay in the log: the response is for any member of the org.
          if (errors.length > 0)
            console.warn(`[factory] intake refresh of ${key} by ${refresher.id} skipped items:`, errors);
          return { integrationId: refresher.id, status: 'refreshed', summary };
        } catch (error) {
          // One integration failing leaves the others' refreshes standing.
          console.error(`[factory] intake refresh of ${key} by ${refresher.id} failed:`, error);
          return { integrationId: refresher.id, status: 'failed' };
        }
      }),
    )
      .then(results => {
        const ran = results.filter(result => result !== null);
        // Only a refresh that read something holds the next one off: when every integration failed, retrying is the point.
        if (ran.some(result => result.status === 'refreshed')) this.#refreshedAt.set(key, Date.now());
        return ran;
      })
      .finally(() => this.#refreshing.delete(key));
    this.#refreshing.set(key, refresh);
    return refresh;
  }

  operations(): FactoryOperation[] {
    const { storage } = this.deps;
    const contracts = FACTORY_ROUTE_CONTRACTS;
    return [
      this.#operation('intakeDryRun', 'read', 'read', async (input, ctx) => {
        const { scope, body, check, registry } = await this.#check(input, ctx, contracts.intakeDryRun.bodySchema);
        return json({
          ...(await check.dryRun(scope, registry, body)),
          canEdit: await this.#canEdit(ctx, scope),
        });
      }),

      // Files nothing, but the auth gate holds viewers to the dry run.
      this.#operation('intakeTest', 'write', 'read', async (input, ctx) => {
        const { scope, body, check, registry } = await this.#check(input, ctx, contracts.intakeTest.bodySchema);
        return json(await check.test(scope, registry, body));
      }),

      this.#operation('intakeRouteList', 'read', 'read', async (input, ctx) => {
        const scope = await this.#resolve(input, ctx);
        const query = contracts.intakeRouteList.querySchema.safeParse({ boardKey: input.query('boardKey') });
        if (!query.success) {
          throw new OperationError(422, { error: 'invalid_request', message: issueMessage(query.error.issues) });
        }
        const { boardKey } = query.data;
        return this.#list(
          ctx,
          scope,
          boardKey === undefined ? undefined : await storage.listIntakeRoutes(scope, { boardKey }),
        );
      }),

      this.#operation('intakeOrderGet', 'read', 'read', async (input, ctx) =>
        this.#intakeOrder(ctx, await this.#resolve(input, ctx)),
      ),

      this.#operation('intakeOrderUpdate', 'admin', 'destructive', async (input, ctx) => {
        const scope = await this.#resolve(input, ctx);
        await this.#requireAdmin(ctx, scope);
        const { boardKeys } = await this.#body(input, contracts.intakeOrderUpdate.bodySchema);
        const registry = await this.#registry(scope);
        const targets = [{ type: 'factory_project', id: scope.factoryProjectId }];
        const before = await storage.readIntakeOrder(scope, { boards: [...registry.keys()] });
        await storage.setIntakeOrder(scope, boardKeys, { boards: [...registry.keys()] });
        await ctx.audit(this.deps.audit, {
          action: 'factory.intake_order.updated',
          factoryProjectId: scope.factoryProjectId,
          targets,
          metadata: { before: before.boardKeys, after: boardKeys },
        });
        return this.#intakeOrder(ctx, scope);
      }),

      this.#operation('intakeNotRoutedList', 'read', 'read', async (input, ctx) => {
        const scope = await this.#resolve(input, ctx);
        const query = contracts.intakeNotRoutedList.querySchema.safeParse({
          limit: input.query('limit'),
          cursor: input.query('cursor'),
        });
        if (!query.success) {
          throw new OperationError(422, { error: 'invalid_request', message: issueMessage(query.error.issues) });
        }
        const page = await storage.listNotRouted(scope, query.data);
        return json({
          notRouted: page.notRouted.map(presentDecision),
          nextCursor: page.nextCursor,
          canEdit: await this.#canEdit(ctx, scope),
        });
      }),

      // Members can ask: a refresh files only what the project's sources and rules already say.
      this.#operation('intakeRefresh', 'write', 'change', async (input, ctx) => {
        const scope = await this.#resolve(input, ctx);
        const refresh = this.#refresh(scope);
        if ('retryAfterSeconds' in refresh) {
          return json(
            {
              error: 'intake_refresh_too_soon',
              message: 'This project was just refreshed. Try again in a minute.',
              retryAfterSeconds: refresh.retryAfterSeconds,
            },
            429,
            { 'Retry-After': String(refresh.retryAfterSeconds) },
          );
        }
        return json({ integrations: await refresh });
      }),

      this.#operation('intakeSkippedList', 'read', 'read', async (input, ctx) => {
        const scope = await this.#resolve(input, ctx);
        const summary = await storage.summarizeSkippedByRoute(scope, new Date(Date.now() - SKIPPED_WINDOW_MS));
        return json({
          skipped: Object.entries(summary).map(([routeId, { count, latest }]) => ({
            routeId,
            count,
            latest: presentDecision(latest),
          })),
        });
      }),

      this.#operation('intakeRouteAgain', 'admin', 'change', async (input, ctx) => {
        const scope = await this.#resolve(input, ctx);
        await this.#requireAdmin(ctx, scope);
        return this.#routeAgain(input, ctx, scope);
      }),

      this.#operation('intakeRouteReroutePreview', 'read', 'read', async (input, ctx) => {
        const scope = await this.#resolve(input, ctx);
        const moves = await this.#planReroute(scope);
        return json({ total: moves.length, moves: summarizeReroute(moves) });
      }),

      this.#operation('intakeRouteRerouteApply', 'admin', 'destructive', async (input, ctx) => {
        const scope = await this.#resolve(input, ctx);
        await this.#requireAdmin(ctx, scope);
        const moves = await this.#planReroute(scope);
        const result = await applyReroute({
          moves,
          boardEngine: this.deps.boardEngine,
          workItems: this.deps.workItems,
          registry: await this.#registry(scope),
          userId: scope.userId,
        });
        await ctx.audit(this.deps.audit, {
          action: 'factory.intake_route.rerouted',
          factoryProjectId: scope.factoryProjectId,
          targets: [...new Set(moves.map(move => move.routeId))].map(id => ({ type: 'intake_route', id })),
          metadata: { ...result, moves: summarizeReroute(moves) },
        });
        return json(result);
      }),

      this.#operation('intakeRouteReorder', 'admin', 'change', async (input, ctx) => {
        const scope = await this.#resolve(input, ctx);
        await this.#requireAdmin(ctx, scope);
        const { ids, boardKey } = await this.#body(input, contracts.intakeRouteReorder.bodySchema);
        const routes = await storage.reorderIntakeRoutes(
          scope,
          ids,
          scope.userId,
          boardKey === undefined ? {} : { boardKey },
        );
        await this.#audit(ctx, scope, 'reordered', routes);
        return this.#list(ctx, scope, routes);
      }),

      this.#operation('intakeRouteGet', 'read', 'read', async (input, ctx) => {
        const scope = await this.#resolve(input, ctx);
        const route = await storage.getIntakeRoute(scope, this.#routeId(input));
        if (!route) throw new OperationError(404, { error: 'intake_route_not_found' });
        return this.#respond(scope, route);
      }),

      this.#operation('intakeRouteCreate', 'admin', 'change', async (input, ctx) => {
        const scope = await this.#resolve(input, ctx);
        await this.#requireAdmin(ctx, scope);
        const fields = await this.#body(input, contracts.intakeRouteCreate.bodySchema);
        await this.#checkTarget(scope, {
          target: fields.target,
          on: fields.on ?? DEFAULT_ROUTE_EVENTS,
          pullRequestOpenedMovesOnly: fields.pullRequestOpenedMovesOnly,
        });
        const route = await storage.createIntakeRoute(scope, fields, scope.userId);
        await this.#audit(ctx, scope, 'created', [route]);
        return this.#respond(scope, route, 201);
      }),

      this.#operation('intakeRouteUpdate', 'admin', 'destructive', async (input, ctx) => {
        const scope = await this.#resolve(input, ctx);
        await this.#requireAdmin(ctx, scope);
        const id = this.#routeId(input);
        const { expectedRevision, ...patch } = await this.#body(input, contracts.intakeRouteUpdate.bodySchema);
        if (patch.target || patch.on) {
          // Narrowing or widening `on` changes which targets are allowed, so check the route as it will be.
          const current = await storage.getIntakeRoute(scope, id);
          if (!current) throw new OperationError(404, { error: 'intake_route_not_found' });
          // A rule belongs to its board: it moves with it, never to another.
          if (patch.target && patch.target.boardKey !== current.target.boardKey) {
            throw new OperationError(422, {
              error: 'intake_route_board_fixed',
              message: `This rule belongs to board "${current.target.boardKey}"; add a rule on the other board instead.`,
            });
          }
          // A 0.28 `pull_request.opened` route stays a card move through every edit, `on` included.
          await this.#checkTarget(scope, {
            target: patch.target ?? current.target,
            on: patch.on ?? current.on,
            pullRequestOpenedMovesOnly: current.pullRequestOpenedMovesOnly,
          });
        }
        const route = await storage.updateIntakeRoute(scope, id, patch, { expectedRevision, actor: scope.userId });
        await this.#audit(ctx, scope, 'updated', [route]);
        return this.#respond(scope, route);
      }),

      this.#operation('intakeRouteDelete', 'admin', 'destructive', async (input, ctx) => {
        const scope = await this.#resolve(input, ctx);
        await this.#requireAdmin(ctx, scope);
        const id = this.#routeId(input);
        const parsed = contracts.intakeRouteDelete.querySchema.safeParse({
          expectedRevision: input.query('expectedRevision'),
        });
        if (!parsed.success) {
          throw new OperationError(422, { error: 'invalid_request', message: issueMessage(parsed.error.issues) });
        }
        const route = await storage.getIntakeRoute(scope, id);
        if (!route) throw new OperationError(404, { error: 'intake_route_not_found' });
        await storage.deleteIntakeRoute(scope, id, { expectedRevision: parsed.data.expectedRevision });
        await this.#audit(ctx, scope, 'deleted', [route]);
        return empty(204);
      }),
    ];
  }

  routes(): ApiRoute[] {
    return this.operations().map(operation => operationRoute(operation, this.deps));
  }
}
