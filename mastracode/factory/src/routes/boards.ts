/**
 * Mastra `apiRoutes` for managing a project's stored boards.
 *
 * Reads need project membership; writes need an organization admin in tenant mode. Factory stores
 * the built-in Work board and app boards in each project once, and they are edited under their own
 * key; their code behaviour stays attached, so an edit it can't honour is refused
 * (`code_behaviour`), and reset rewrites Factory's current definition at the next revision. They
 * can't be created over, and Work can't be deleted. The writes themselves are `BoardWrites`.
 */

import type { ApiRoute } from '@mastra/core/server';

import { operationRoute } from '../api/http.js';
import { defineOperation, json, empty, OperationError, requireAdmin, canAdminister } from '../api/operation.js';
import type { FactoryOperation, OperationContext, OperationInput, OperationResult } from '../api/operation.js';
import { requireProject } from '../api/project.js';
import { BoardWriteError, BoardWrites, issueMessage } from '../boards/board-writes.js';
import type { BoardWriter, BoardWritesDeps } from '../boards/board-writes.js';
import { codeBehaviourOf, grantedTools } from '../boards/stored-board.js';
import type { AuditEmitter } from '../storage/domains/audit/domain.js';
import type { StoredBoardScope, StoredBoardsStorage } from '../storage/domains/boards/base.js';
import type { FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { FACTORY_ROUTE_CONTRACTS } from './contracts.js';
import type { RouteDependencies } from './route.js';
import { Route } from './route.js';

export interface BoardRoutesDeps extends RouteDependencies {
  audit: AuditEmitter;
  projects: Pick<FactoryProjectsStorage, 'ensureReady' | 'get'>;
  /** Read to refuse edits that would strand cards. */
  workItems: Pick<WorkItemsStorage, 'listShared' | 'releaseReviewCards'>;
  storage: StoredBoardsStorage;
  /** The per-project boards: the code boards and their seeds, skills, agents, and the cache to invalidate. */
  boards: BoardWritesDeps['boards'];
}

type Resolved = StoredBoardScope & { userId: string };

const ADMIN_REQUIRED = {
  error: 'organization_admin_required',
  message: 'Organization administrator access is required to change boards.',
};

export class BoardRoutes extends Route<BoardRoutesDeps> {
  readonly #writes = new BoardWrites(this.deps);

  async #resolve(input: OperationInput, ctx: OperationContext): Promise<Resolved> {
    const { orgId, userId, factoryProjectId } = await requireProject(
      this.deps.projects,
      input,
      ctx,
      'Boards belong to an organization.',
    );
    return { orgId, userId, factoryProjectId };
  }

  async #body(input: OperationInput): Promise<unknown> {
    try {
      return await input.json();
    } catch {
      throw new OperationError(400, { error: 'invalid_request', message: 'Invalid JSON body.' });
    }
  }

  #boardKey(input: OperationInput): string {
    const parsed = FACTORY_ROUTE_CONTRACTS.boardGet.pathSchema.safeParse({
      id: input.param('id'),
      boardKey: input.param('boardKey'),
    });
    if (!parsed.success) throw new OperationError(404, { error: 'board_not_found' });
    return parsed.data.boardKey;
  }

  async #respond(ctx: OperationContext, scope: Resolved, key: string, status: 200 | 201 = 200) {
    const canEdit = await canAdminister(ctx, scope.orgId);
    const project = await this.deps.boards.describe(scope);
    const details = project.details.get(key);
    const code = this.deps.boards.codeRegistry.get(key);
    const row = await this.deps.storage.get(scope, key);
    if (!row) return json({ error: 'board_not_found', message: `Board "${key}" does not exist.` }, 404);
    // A board that failed to load, or a stored row its code board hides, is a project problem.
    const rowProblems = project.problems.filter(
      problem =>
        problem.startsWith(`Board '${key}' could not be loaded:`) || problem.startsWith(`Stored board "${key}" `),
    );
    return json(
      {
        board: {
          key: row.key,
          name: row.name,
          description: row.description,
          icon: row.icon,
          // Retired phase tools stay on the stored row for board migrations only.
          phases: row.phases.map(({ position: _position, tools, ...phase }) => {
            const granted = grantedTools(tools);
            return granted ? { ...phase, tools: granted } : phase;
          }),
          revision: row.revision,
          source: details?.source ?? 'stored',
          editable: true,
          codeBehaviour: code ? codeBehaviourOf(code) : null,
          problems: [...(details?.problems ?? []), ...rowProblems.filter(p => !details?.problems.includes(p))],
        },
        canEdit,
      },
      status,
    );
  }

  /** The caller, as the board's author and the audit event's actor. */
  #writer(ctx: OperationContext, scope: Resolved): BoardWriter {
    return { id: scope.userId, audit: input => ctx.audit(this.deps.audit, input) };
  }

  operations(): FactoryOperation[] {
    const contracts = FACTORY_ROUTE_CONTRACTS;
    const writes = this.#writes;
    // A refused board write answers as the route always has.
    const writing =
      (handle: (input: OperationInput, ctx: OperationContext) => Promise<OperationResult>) =>
      async (input: OperationInput, ctx: OperationContext) => {
        try {
          return await handle(input, ctx);
        } catch (error) {
          if (error instanceof BoardWriteError) throw new OperationError(error.status, error.body);
          throw error;
        }
      };
    return [
      defineOperation('boardGet', {
        access: 'read',
        effect: 'read',
        handle: async (input, ctx) => {
          const scope = await this.#resolve(input, ctx);
          return this.#respond(ctx, scope, this.#boardKey(input));
        },
      }),

      defineOperation('boardCreate', {
        access: 'admin',
        effect: 'change',
        adminRefusal: ADMIN_REQUIRED,
        handle: writing(async (input, ctx) => {
          const scope = await this.#resolve(input, ctx);
          await requireAdmin(ctx, scope.orgId, ADMIN_REQUIRED);
          const row = await writes.create(scope, await this.#body(input), this.#writer(ctx, scope));
          return this.#respond(ctx, scope, row.key, 201);
        }),
      }),

      defineOperation('boardReplace', {
        access: 'admin',
        // A replace can drop phases along with their agent and skill settings.
        effect: 'destructive',
        adminRefusal: ADMIN_REQUIRED,
        handle: writing(async (input, ctx) => {
          const scope = await this.#resolve(input, ctx);
          const key = this.#boardKey(input);
          await requireAdmin(ctx, scope.orgId, ADMIN_REQUIRED);
          writes.refuseCodeBoard(key, 'edit');
          const parsed = contracts.boardReplace.bodySchema.safeParse(await this.#body(input));
          if (!parsed.success) {
            throw new OperationError(422, { error: 'invalid_board', message: issueMessage(parsed.error.issues) });
          }
          const { expectedRevision, ...definition } = parsed.data;
          await writes.replace(scope, key, definition, { expectedRevision, writer: this.#writer(ctx, scope) });
          return this.#respond(ctx, scope, key);
        }),
      }),

      defineOperation('boardDelete', {
        access: 'admin',
        effect: 'destructive',
        adminRefusal: ADMIN_REQUIRED,
        handle: writing(async (input, ctx) => {
          const scope = await this.#resolve(input, ctx);
          const key = this.#boardKey(input);
          await requireAdmin(ctx, scope.orgId, ADMIN_REQUIRED);
          writes.refuseCodeBoard(key, 'delete');
          const parsed = contracts.boardDelete.querySchema.safeParse({
            expectedRevision: input.query('expectedRevision'),
          });
          if (!parsed.success) {
            throw new OperationError(422, { error: 'invalid_request', message: issueMessage(parsed.error.issues) });
          }
          await writes.remove(scope, key, {
            expectedRevision: parsed.data.expectedRevision,
            writer: this.#writer(ctx, scope),
          });
          return empty(204);
        }),
      }),

      defineOperation('boardReset', {
        access: 'admin',
        effect: 'destructive',
        adminRefusal: ADMIN_REQUIRED,
        handle: writing(async (input, ctx) => {
          const scope = await this.#resolve(input, ctx);
          const key = this.#boardKey(input);
          await requireAdmin(ctx, scope.orgId, ADMIN_REQUIRED);
          const parsed = contracts.boardReset.bodySchema.safeParse(await this.#body(input));
          if (!parsed.success) {
            throw new OperationError(422, { error: 'invalid_request', message: issueMessage(parsed.error.issues) });
          }
          await writes.reset(scope, key, {
            expectedRevision: parsed.data.expectedRevision,
            writer: this.#writer(ctx, scope),
          });
          return this.#respond(ctx, scope, key);
        }),
      }),
    ];
  }

  routes(): ApiRoute[] {
    return this.operations().map(operation => operationRoute(operation, this.deps));
  }
}
