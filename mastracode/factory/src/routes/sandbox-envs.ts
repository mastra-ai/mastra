import type { ApiRoute } from '@mastra/core/server';

import { operationRoute } from '../api/http.js';
import { defineOperation, json, OperationError } from '../api/operation.js';
import type {
  FactoryOperation,
  OperationAccess,
  OperationContext,
  OperationEffect,
  OperationInput,
  OperationResult,
} from '../api/operation.js';
import { requireTenant } from '../api/project.js';
import type { EnvironmentScope } from '../environment/handlers.js';
import { SandboxEnvHandlers } from '../environment/handlers.js';
import type { AuditEmitter } from '../storage/domains/audit/domain.js';
import type { FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import type { SandboxEnvStore } from '../storage/domains/sandbox-envs/base.js';
import { UUID_PATTERN } from './contracts.js';
import type { FactoryRouteContractKey } from './contracts.js';
import type { RouteDependencies } from './route.js';
import { Route } from './route.js';

const UUID_RE = new RegExp(UUID_PATTERN);

export interface SandboxEnvRoutesDeps extends RouteDependencies {
  projects: Pick<FactoryProjectsStorage, 'get'>;
  sandboxEnvs: SandboxEnvStore;
  /**
   * False when auth is on but no secret encryption is configured: values would
   * be stored as plaintext, so writes are refused and the UI says why.
   */
  writable: boolean;
  audit?: AuditEmitter;
  /** Called after a variable changed; Build variables are part of the environment template. */
  onEnvironmentSaved?: (projectId: string) => void;
}

/** No answer about sandbox variables may be cached, a refusal included. */
function noStore(result: OperationResult): OperationResult {
  if (result.kind !== 'json' && result.kind !== 'empty') return result;
  return { ...result, headers: { ...result.headers, 'Cache-Control': 'no-store' } };
}

/**
 * Factory-wide sandbox environment variables. Values go in through PUT and
 * never come back out: every response carries names and settings only, and
 * none may be cached.
 */
export class SandboxEnvRoutes extends Route<SandboxEnvRoutesDeps> {
  readonly #handlers: SandboxEnvHandlers;

  constructor(deps: SandboxEnvRoutesDeps) {
    super(deps);
    this.#handlers = new SandboxEnvHandlers(deps);
  }

  async #resolve(input: OperationInput, ctx: OperationContext): Promise<EnvironmentScope> {
    const tenant = requireTenant(ctx, 'Factory projects require an organization.');
    const projectId = input.param('id');
    if (!projectId || !UUID_RE.test(projectId)) throw new OperationError(404, { error: 'Project not found' });
    const project = await this.deps.projects.get({ orgId: tenant.orgId, id: projectId });
    if (!project) throw new OperationError(404, { error: 'Project not found' });
    return { orgId: tenant.orgId, userId: tenant.userId, projectId };
  }

  #operation(
    key: FactoryRouteContractKey,
    access: OperationAccess,
    effect: OperationEffect,
    handle: (input: OperationInput, ctx: OperationContext, scope: EnvironmentScope) => Promise<OperationResult>,
  ): FactoryOperation {
    return defineOperation(key, {
      access,
      effect,
      handle: async (input, ctx) => {
        try {
          return noStore(await handle(input, ctx, await this.#resolve(input, ctx)));
        } catch (error) {
          if (error instanceof OperationError) return noStore(json(error.body, error.status));
          throw error;
        }
      },
    });
  }

  operations(): FactoryOperation[] {
    return [
      this.#operation('projectSandboxEnvsList', 'read', 'read', (_input, _ctx, scope) => this.#handlers.list(scope)),
      // Set replaces a secret whose old value is never shown again, so an overwrite can't be undone.
      this.#operation('projectSandboxEnvSet', 'admin', 'destructive', (input, ctx, scope) =>
        this.#handlers.set(input, ctx, scope),
      ),
      this.#operation('projectSandboxEnvUpdate', 'admin', 'destructive', (input, ctx, scope) =>
        this.#handlers.update(input, ctx, scope),
      ),
      this.#operation('projectSandboxEnvDelete', 'admin', 'destructive', (input, ctx, scope) =>
        this.#handlers.delete(input, ctx, scope),
      ),
    ];
  }

  routes(): ApiRoute[] {
    return this.operations().map(operation => operationRoute(operation, this.deps));
  }
}
