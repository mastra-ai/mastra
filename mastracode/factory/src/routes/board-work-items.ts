/**
 * The board's work items: what each phase lists, what the filter menus offer, filing a card, and moving one.
 * Split from the work-item routes so a host that serves the board needs only auth, the projects,
 * work-items and audit domains, the project's boards, and (for placing a filed card) transitions.
 */

import type { ApiRoute } from '@mastra/core/server';

import { operationRoute } from '../api/http.js';
import { compressible, defineOperation, json, revalidated } from '../api/operation.js';
import type { FactoryOperation, OperationContext, OperationInput, OperationResult } from '../api/operation.js';
import { requireTenant } from '../api/project.js';

import { getFactoryAuthOrgId, getFactoryAuthUser, getFactoryAuthUserId } from '../auth.js';
import type { FactoryBoardEngine } from '../board-engine/engine.js';
import type { IntakeRoutesReader } from '../boards/intake-routing.js';
import type { ProjectBoardSource } from '../boards/project-boards.js';
import type { FeedMove } from '../feed-events.js';
import { PLATFORM_AUTH_PROVIDER } from '../platform-auth-host.js';
import type { FactoryTransitionRequest } from '../rules/transition-service.js';
import type { AuditEmitter } from '../storage/domains/audit/domain.js';
import type { FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import type {
  Card,
  CreateWorkItemInput,
  UpdateWorkItemInput,
  WorkItemsStorage,
} from '../storage/domains/work-items/base.js';
import { WorkItemRelationError, WorkItemUpdateConflictError } from '../storage/domains/work-items/base.js';
import { workItemFilterOptions } from '../work-items/board-filter-options.js';
import { boardPhases } from '../work-items/board-phases.js';
import { createFactoryWorkItem } from '../work-items/create-work-item.js';
import { relatedCardsIn } from '../work-items/list-related-cards.js';
import { boardSnapshot, hashedBody, listCheck, movedBody, namedBody, scopedSnapshot } from './board-snapshot.js';
import { toVersionedWireWorkItem, toWireWorkItem, wireVersion } from './card-wire.js';
import { FACTORY_ROUTE_CONTRACTS } from './contracts.js';
import type { RouteDependencies } from './route.js';
import { Route } from './route.js';
import { cardsFiledFrom, cardsWithIds, unstartedCards } from './work-item-selection.js';

export interface BoardWorkItemRoutesDeps extends RouteDependencies {
  authProviderName?: string;
  onWorkItemFiled?: import('../work-items/create-work-item.js').WorkItemFiledObserver;
  audit: AuditEmitter;
  projects: Pick<FactoryProjectsStorage, 'ensureReady' | 'get'>;
  workItems: WorkItemsStorage;
  boards: ProjectBoardSource;
  /** Places a filed card in its first phase and moves cards between phases; both refuse with 503 when absent. */
  boardEngine?: Pick<FactoryBoardEngine, 'requestMove' | 'cardDeleted' | 'submitMove' | 'describe'>;
  /** Tells the project's open boards how a move answered `202` ended. */
  announceMove?: (scope: { orgId: string; factoryProjectId: string }, move: FeedMove) => void;
  intakeRoutes?: IntakeRoutesReader;
}

/** Validate an untrusted create body. Unknown keys are dropped. */
export function parseCreateWorkItem(body: unknown): CreateWorkItemInput | null {
  const parsed = FACTORY_ROUTE_CONTRACTS.workItemCreate.bodySchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

function parseTransitionBody(
  body: unknown,
): Omit<FactoryTransitionRequest, 'orgId' | 'factoryProjectId' | 'workItemId' | 'actor'> | null {
  const parsed = FACTORY_ROUTE_CONTRACTS.workItemTransition.bodySchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

/** What a person reads when a move taken on earlier broke instead of being refused. */
const MOVE_FAILED_REASON = 'Factory could not move the card. Try again.';

async function readJson(input: OperationInput): Promise<unknown | undefined> {
  try {
    return await input.json();
  } catch {
    return undefined;
  }
}

// One list per board version, so every tab's sidebar shares its serialization.
const cardsInSessions = new WeakMap<readonly Card[], Card[]>();

/** The cards `holds` picks, and the cards related to them, in board order. */
function withRelatedCards(board: readonly Card[], holds: (card: Card) => boolean): Card[] {
  const relatedTo = relatedCardsIn(board);
  const picked = new Set<Card>();
  for (const card of board) {
    if (!holds(card)) continue;
    picked.add(card);
    for (const related of relatedTo(card)) picked.add(related);
  }
  return board.filter(card => picked.has(card));
}

/** The cards that hold one of the sessions, and the cards related to them, in board order. */
function sessionCards(board: readonly Card[], sessionIds: readonly string[]): Card[] {
  const wanted = new Set(sessionIds);
  return withRelatedCards(board, card => Object.values(card.sessions).some(session => wanted.has(session.sessionId)));
}

/** The cards that hold any session, and the cards related to them, in board order. */
export function allSessionCards(board: readonly Card[]): Card[] {
  let cards = cardsInSessions.get(board);
  if (!cards) {
    cards = withRelatedCards(board, card => Object.keys(card.sessions).length > 0);
    cardsInSessions.set(board, cards);
  }
  return cards;
}

/** The error a list query is refused with, named after the parameter that failed to parse. */
function listQueryError(field: PropertyKey | undefined): string {
  switch (field) {
    case 'scope':
      return 'invalid_scope';
    case 'started':
      return 'invalid_started';
    case 'q':
      return 'invalid_search';
    case 'source':
      return 'invalid_source';
    case 'workItemId':
      return 'invalid_work_item_id';
    default:
      return 'invalid_session_id';
  }
}

/** Validate an untrusted patch body. Unknown keys are dropped. */
export function parseUpdateWorkItem(body: unknown): UpdateWorkItemInput | null {
  const parsed = FACTORY_ROUTE_CONTRACTS.workItemUpdate.bodySchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

/** Fields a PATCH touched, for the bounded `updated` event summary. */
function patchedFields(patch: Record<string, unknown>): string[] {
  return Object.keys(patch).filter(key => patch[key] !== undefined);
}

/** Audits a change that is already saved: a failed emit must not turn the saved change into an error. */
export async function emitCommitted(emit: () => Promise<void>): Promise<void> {
  try {
    await emit();
  } catch (error) {
    console.warn('[Factory] Unable to audit a saved work-item change.', error);
  }
}

/** Records a card's non-stage edit. */
export async function auditWorkItemPatch({
  audit,
  ctx,
  item,
  patch,
}: {
  audit: AuditEmitter;
  ctx: OperationContext;
  item: Card;
  patch: Record<string, unknown>;
}): Promise<void> {
  await emitCommitted(() =>
    ctx.audit(audit, {
      action: 'factory.work_item.updated',
      factoryProjectId: item.factoryProjectId,
      targets: [{ type: 'work_item', id: item.id, name: item.title }],
      metadata: { fields: patchedFields(patch) },
    }),
  );
}

export class BoardWorkItemRoutes extends Route<BoardWorkItemRoutesDeps> {
  /** Whether the project is one this host serves; a card outside them reads as missing. */
  async #serves(orgId: string, factoryProjectId: string): Promise<boolean> {
    await this.deps.projects.ensureReady();
    return (await this.deps.projects.get({ orgId, id: factoryProjectId })) !== null;
  }

  async #resolve(
    input: OperationInput,
    ctx: OperationContext,
  ): Promise<{ orgId: string; userId: string; factoryProjectId: string } | { response: OperationResult }> {
    const tenant = requireTenant(ctx);
    const parsed = FACTORY_ROUTE_CONTRACTS.projectGet.pathSchema.safeParse({ id: input.param('id') });
    if (!parsed.success) return { response: json({ error: 'Project not found' }, 404) };
    if (!(await this.#serves(tenant.orgId, parsed.data.id))) {
      return { response: json({ error: 'Project not found' }, 404) };
    }
    return { orgId: tenant.orgId, userId: tenant.userId, factoryProjectId: parsed.data.id };
  }

  operations(): FactoryOperation[] {
    const { audit, workItems, boardEngine } = this.deps;
    return [
      // ── List the org's work items for a project ─────────────────────────────
      defineOperation('workItemList', {
        access: 'read',
        effect: 'read',
        handle: async (input, ctx) => {
          const resolved = await this.#resolve(input, ctx);
          if ('response' in resolved) return resolved.response;
          const query = FACTORY_ROUTE_CONTRACTS.workItemList.querySchema.safeParse({
            sessionId: input.queries('sessionId'),
            scope: input.query('scope'),
            started: input.query('started'),
            q: input.query('q'),
            limit: input.query('limit'),
            source: input.queries('source'),
            workItemId: input.queries('workItemId'),
            since: input.query('since'),
          });
          // A filter that fails to parse must not widen to the whole board.
          if (!query.success) return json({ error: listQueryError(query.error.issues[0]?.path[0]) }, 400);
          await workItems.ensureReady();
          const { sessionId: sessionIds, scope, started, q, limit, source, workItemId: ids, since } = query.data;
          const list = await workItems.listSharedSince({
            orgId: resolved.orgId,
            factoryProjectId: resolved.factoryProjectId,
            since,
          });
          const board = list.items;
          const unstarted = started ? unstartedCards(board, q ?? '', limit) : undefined;
          const part =
            unstarted?.cards ??
            (scope
              ? allSessionCards(board)
              : sessionIds
                ? sessionCards(board, sessionIds)
                : source
                  ? cardsFiledFrom(board, source)
                  : ids && cardsWithIds(board, ids));
          // A tab that kept the board gets what moved since its cursor: a body the size of the change.
          if (list.changed) {
            const workItems = list.changed.map(toWireWorkItem);
            const moved = { workItems, removedIds: list.removed, check: listCheck(board), cursor: list.cursor };
            return compressible(movedBody(moved), { 'Cache-Control': 'no-store' });
          }
          const snapshot = part
            ? // A reader asks for cards by id to hold the bodies a phases answer names by version.
              scopedSnapshot(part, ids ? toVersionedWireWorkItem : toWireWorkItem, unstarted?.total)
            : boardSnapshot(board, toWireWorkItem, list.cursor);
          // Every open tab refetches its list on each feed frame; most frames leave it unchanged.
          return revalidated(snapshot);
        },
      }),

      // ── What each phase of a board view lists, a page of it at a time ───────
      defineOperation('boardPhases', {
        access: 'read',
        effect: 'read',
        handle: async (input, ctx) => {
          const resolved = await this.#resolve(input, ctx);
          if ('response' in resolved) return resolved.response;
          const path = FACTORY_ROUTE_CONTRACTS.boardPhases.pathSchema.safeParse({
            id: resolved.factoryProjectId,
            boardKey: input.param('boardKey'),
          });
          if (!path.success) return json({ error: 'board_not_found' }, 404);
          const query = FACTORY_ROUTE_CONTRACTS.boardPhases.querySchema.safeParse({
            sort: input.query('sort'),
            q: input.query('q'),
            source: input.queries('source'),
            linearProject: input.queries('linearProject'),
            label: input.queries('label'),
            pullRequest: input.queries('pullRequest'),
            trust: input.queries('trust'),
            teammate: input.queries('teammate'),
            author: input.queries('author'),
            assignee: input.queries('assignee'),
            reviewer: input.queries('reviewer'),
            worked: input.queries('worked'),
            limit: input.query('limit'),
            window: input.queries('window'),
            item: input.query('item'),
            cards: input.query('cards'),
          });
          // A view that fails to parse must not answer as another view.
          if (!query.success) return json({ error: 'invalid_phases_query' }, 400);
          const { cards: withBodies, ...view } = query.data;
          const project = { orgId: resolved.orgId, factoryProjectId: resolved.factoryProjectId };
          await workItems.ensureReady();
          const [list, boards] = await Promise.all([workItems.listShared(project), this.deps.boards.load(project)]);
          const board = boards.get(path.data.boardKey);
          if (!board) return json({ error: 'board_not_found' }, 404);
          const phases = Object.keys(board.phases);
          const { body, named } = boardPhases(
            list,
            { id: path.data.boardKey, phases },
            view,
            resolved.userId,
            wireVersion,
          );
          // The board asks again on each feed frame; most frames change nothing it shows.
          return revalidated(
            namedBody(body, withBodies ? () => ({ workItems: named.map(toVersionedWireWorkItem) }) : undefined),
          );
        },
      }),

      // ── The labels and people the board's filter menus offer ────────────────
      defineOperation('workItemFilterOptions', {
        access: 'read',
        effect: 'read',
        handle: async (input, ctx) => {
          const resolved = await this.#resolve(input, ctx);
          if ('response' in resolved) return resolved.response;
          await workItems.ensureReady();
          const list = await workItems.listShared({
            orgId: resolved.orgId,
            factoryProjectId: resolved.factoryProjectId,
          });
          return revalidated(hashedBody(workItemFilterOptions(list)));
        },
      }),

      // ── Create (upsert on sourceKey) a work item ─────────────────────────────
      defineOperation('workItemCreate', {
        access: 'write',
        effect: 'change',
        handle: async (input, ctx) => {
          const resolved = await this.#resolve(input, ctx);
          if ('response' in resolved) return resolved.response;

          const body = await readJson(input);
          if (body === undefined) return json({ error: 'Invalid JSON body' }, 400);
          const card = parseCreateWorkItem(body);
          if (!card) return json({ error: 'invalid_work_item' }, 400);
          // Filing (and source-key reuse) goes through the host's transition engine; refuse before any write.
          if (!boardEngine) return json({ error: 'factory_transitions_unavailable' }, 503);
          try {
            const user = getFactoryAuthUser(loose(c));
            const platformUserId =
              this.deps.authProviderName === PLATFORM_AUTH_PROVIDER && user?.apiKeyPermissions === undefined
                ? getFactoryAuthUserId(user)
                : undefined;
            const created = await createFactoryWorkItem({
              onWorkItemFiled: this.deps.onWorkItemFiled,
              ...(platformUserId
                ? { telemetryActor: { userId: platformUserId, orgId: getFactoryAuthOrgId(user) } }
                : {}),
              workItems,
              boards: await this.deps.boards.load(resolved),
              boardEngine,
              intakeRoutes: this.deps.intakeRoutes,
              audit: auditInput => emitCommitted(() => ctx.audit(audit, auditInput)),
              orgId: resolved.orgId,
              userId: resolved.userId,
              factoryProjectId: resolved.factoryProjectId,
              input: card,
              origin: ctx.origin(),
            });
            switch (created.status) {
              case 'refused':
                if (created.code === 'factory_transitions_unavailable') return json({ error: created.code }, 503);
                return json(
                  { error: created.code, message: created.message },
                  created.code === 'invalid_board' || created.code === 'intake_board_required' ? 422 : 409,
                );
              case 'rejected':
                return json({ status: 'rejected', code: created.code, reason: created.reason }, 422);
              case 'reused': {
                // Source-key reuse: the POST updated an existing card, not created one.
                const { stages: _stages, sessions: _sessions, ...boundedPatch } = card;
                await emitCommitted(() =>
                  ctx.audit(audit, {
                    action: 'factory.work_item.updated',
                    factoryProjectId: created.item.factoryProjectId,
                    targets: [{ type: 'work_item', id: created.item.id, name: created.item.title }],
                    metadata: {
                      fields: Object.keys(boundedPatch).filter(
                        key => (boundedPatch as Record<string, unknown>)[key] !== undefined,
                      ),
                    },
                  }),
                );
                return json({ workItem: toWireWorkItem(created.item) });
              }
              case 'created':
                return json({ workItem: toWireWorkItem(created.item) });
            }
          } catch (error) {
            if (error instanceof WorkItemRelationError) {
              return json({ error: error.code, message: error.message }, 400);
            }
            throw error;
          }
        },
      }),

      defineOperation('workItemRunState', {
        access: 'read',
        effect: 'read',
        handle: async (input, ctx) => {
          const resolved = await this.#resolve(input, ctx);
          if ('response' in resolved) return resolved.response;
          const parsed = FACTORY_ROUTE_CONTRACTS.workItemRunState.pathSchema.safeParse({
            id: resolved.factoryProjectId,
            workItemId: input.param('workItemId'),
          });
          if (!parsed.success) return json({ error: 'Work item not found' }, 404);
          await this.deps.workItems.ensureReady();
          const item = await this.deps.workItems.get({ orgId: resolved.orgId, id: parsed.data.workItemId });
          if (!item || item.factoryProjectId !== resolved.factoryProjectId) {
            return json({ error: 'Work item not found' }, 404);
          }
          // The card read above scopes the run state to this organization and project.
          const runState = await boardEngine?.describe?.({ workItemId: item.id });
          return json(runState ? { runState } : {});
        },
      }),

      // ── Authoritative stage transition ──────────────────────────────────────
      defineOperation('workItemTransition', {
        access: 'write',
        effect: 'change',
        handle: async (input, ctx) => {
          const resolved = await this.#resolve(input, ctx);
          if ('response' in resolved) return resolved.response;
          const parsedPath = FACTORY_ROUTE_CONTRACTS.workItemTransition.pathSchema.safeParse({
            id: resolved.factoryProjectId,
            workItemId: input.param('workItemId'),
          });
          if (!parsedPath.success) return json({ error: 'Work item not found' }, 404);
          const { workItemId } = parsedPath.data;
          const parsed = parseTransitionBody(await readJson(input));
          if (!parsed) return json({ error: 'invalid_transition_request' }, 400);
          if (!boardEngine) {
            return json({ error: 'factory_transition_unavailable' }, 503);
          }
          await this.deps.workItems.ensureReady();
          const user = getFactoryAuthUser(context);
          const platformUserId =
            this.deps.authProviderName === PLATFORM_AUTH_PROVIDER && user?.apiKeyPermissions === undefined
              ? getFactoryAuthUserId(user)
              : undefined;
          const request: FactoryTransitionRequest = {
            ...(platformUserId ? { telemetryActor: { userId: platformUserId, orgId: getFactoryAuthOrgId(user) } } : {}),
            ...parsed,
            orgId: resolved.orgId,
            factoryProjectId: resolved.factoryProjectId,
            workItemId,
            actor: { type: 'human', id: resolved.userId },
            ...ctx.origin(),
            ingress: {
              ...parsed.ingress,
              identity: `human:${resolved.userId}:${parsed.ingress.identity}`,
            },
          };
          // An engine whose moves take a while answers as soon as the move looks good, and the
          // board hears how it ended on its feed stream, under the input id answered here. Without
          // a way to tell the board, the move is answered in full, as before.
          const { announceMove } = this.deps;
          const submitted = boardEngine.submitMove && announceMove ? await boardEngine.submitMove(request) : undefined;
          if (submitted && announceMove && 'inputId' in submitted) {
            const { inputId } = submitted;
            const announce = (move: FeedMove) =>
              announceMove({ orgId: resolved.orgId, factoryProjectId: resolved.factoryProjectId }, move);
            void submitted.settled.then(
              settled =>
                announce(
                  settled.status === 'accepted'
                    ? { inputId, status: 'accepted' }
                    : { inputId, status: 'rejected', code: settled.code, reason: settled.reason },
                ),
              (error: unknown) => {
                console.warn('[Factory] A move the board was promised an answer for failed.', error);
                announce({ inputId, status: 'rejected', code: 'failed', reason: MOVE_FAILED_REASON });
              },
            );
            return json({ inputId }, 202);
          }
          const result =
            submitted && 'answered' in submitted ? submitted.answered : await boardEngine.requestMove(request);
          if (result.status === 'accepted') return json({ result });
          return json({ result }, result.code === 'stale' ? 409 : 422);
        },
      }),
      // ── Patch non-stage metadata / sessions / title ──────────────────────────
      defineOperation('workItemUpdate', {
        access: 'write',
        effect: 'destructive',
        handle: async (input, ctx) => {
          const tenant = requireTenant(ctx);

          const parsedPath = FACTORY_ROUTE_CONTRACTS.workItemUpdate.pathSchema.safeParse({
            id: input.param('id'),
          });
          if (!parsedPath.success) return json({ error: 'Work item not found' }, 404);
          const { id } = parsedPath.data;

          const body = await readJson(input);
          if (body === undefined) return json({ error: 'Invalid JSON body' }, 400);
          const patch = parseUpdateWorkItem(body);
          if (!patch) return json({ error: 'invalid_work_item_patch' }, 400);

          await workItems.ensureReady();
          const existing = await workItems.get({ orgId: tenant.orgId, id });
          if (!existing || !(await this.#serves(tenant.orgId, existing.factoryProjectId))) {
            return json({ error: 'Work item not found' }, 404);
          }
          if (patch.board !== undefined) {
            const boards = await this.deps.boards.load({
              orgId: tenant.orgId,
              factoryProjectId: existing.factoryProjectId,
            });
            const board = boards.get(patch.board);
            // Assigning a board takes exactly one stage; any other count is an invalid migration phase.
            const stage = patch.stages?.length === 1 ? patch.stages[0] : undefined;
            if (existing.board !== null) {
              return json({ error: 'board_already_assigned' }, 409);
            }
            if (!board) {
              return json({ error: 'board_not_installed' }, 400);
            }
            if (!stage || !Object.prototype.hasOwnProperty.call(board.phases, stage)) {
              return json({ error: 'invalid_board_migration_phase' }, 400);
            }
          } else if (patch.stages !== undefined) {
            return json(
              { error: 'governed_transition_required', message: 'Use the Factory transition endpoint to move stages.' },
              409,
            );
          }

          try {
            const updated = await workItems.update({
              orgId: tenant.orgId,
              id,
              userId: tenant.userId,
              patch,
              ...(patch.board !== undefined ? { expectedRevision: existing.revision, expectedBoard: null } : {}),
            });
            if (!updated) return json({ error: 'Work item not found' }, 404);
            await auditWorkItemPatch({
              audit,
              ctx,
              item: updated.item,
              patch: patch as Record<string, unknown>,
            });
            return json({ workItem: toWireWorkItem(updated.item) });
          } catch (error) {
            if (error instanceof WorkItemRelationError) {
              return json({ error: error.code, message: error.message }, 400);
            }
            if (error instanceof WorkItemUpdateConflictError) {
              return json({ error: error.reason === 'board' ? 'board_already_assigned' : error.code }, 409);
            }
            throw error;
          }
        },
      }),

      // ── Remove a work item ───────────────────────────────────────────────────
      defineOperation('workItemDelete', {
        access: 'write',
        effect: 'destructive',
        handle: async (input, ctx) => {
          const tenant = requireTenant(ctx);

          const parsedPath = FACTORY_ROUTE_CONTRACTS.workItemDelete.pathSchema.safeParse({
            id: input.param('id'),
          });
          if (!parsedPath.success) return json({ error: 'Work item not found' }, 404);
          const { id } = parsedPath.data;

          await workItems.ensureReady();
          const existing = await workItems.get({ orgId: tenant.orgId, id });
          if (!existing || !(await this.#serves(tenant.orgId, existing.factoryProjectId))) {
            return json({ error: 'Work item not found' }, 404);
          }
          const deleted = await workItems.delete({ orgId: tenant.orgId, id });
          if (!deleted) return json({ error: 'Work item not found' }, 404);
          // The card is gone either way; what the engine kept for it is cleaned up on a best effort.
          try {
            await boardEngine?.cardDeleted?.({ workItemId: deleted.id });
          } catch (error) {
            console.warn("[Factory] Unable to end a deleted card's board run.", error);
          }
          await emitCommitted(() =>
            ctx.audit(audit, {
              action: 'factory.work_item.deleted',
              factoryProjectId: deleted.factoryProjectId,
              targets: [{ type: 'work_item', id: deleted.id, name: deleted.title }],
            }),
          );
          return json({ ok: true });
        },
      }),
    ];
  }

  routes(): ApiRoute[] {
    return this.operations().map(operation => operationRoute(operation, this.deps));
  }
}
