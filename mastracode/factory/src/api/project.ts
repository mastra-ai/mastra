import { FACTORY_ROUTE_CONTRACTS } from '../routes/contracts.js';
import type { EffectiveModelScope, FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import { effectiveModelScope } from '../storage/domains/projects/base.js';
import type { OperationContext, OperationInput } from './operation.js';
import { OperationError } from './operation.js';

export interface Tenant {
  orgId: string;
  userId: string;
}

export interface ProjectScope extends Tenant {
  factoryProjectId: string;
  modelScope: EffectiveModelScope;
  defaultModelId: string | null;
}

/** The signed-in caller and their organization, or the refusal for a caller without one. */
export function requireTenant(
  ctx: OperationContext,
  organizationRequired = 'The Factory board requires an organization.',
): Tenant {
  const { tenant } = ctx;
  if (!tenant) throw new OperationError(401, { error: 'unauthorized' });
  if (!tenant.orgId) {
    throw new OperationError(403, {
      error: 'organization_required',
      message: organizationRequired,
    });
  }
  return { orgId: tenant.orgId, userId: tenant.userId };
}

/** The caller's tenant and the project in the `:id` param, which their organization must own. */
export async function requireProject(
  projects: Pick<FactoryProjectsStorage, 'ensureReady' | 'get'>,
  input: OperationInput,
  ctx: OperationContext,
  organizationRequired?: string,
): Promise<ProjectScope> {
  const tenant = requireTenant(ctx, organizationRequired);
  const parsedPath = FACTORY_ROUTE_CONTRACTS.projectGet.pathSchema.safeParse({ id: input.param('id') });
  if (!parsedPath.success) throw new OperationError(404, { error: 'Project not found' });
  const projectId = parsedPath.data.id;
  await projects.ensureReady();
  const project = await projects.get({ orgId: tenant.orgId, id: projectId });
  if (!project) throw new OperationError(404, { error: 'Project not found' });
  // Work-item starts are runs, so a hybrid Factory resolves the Factory's scope here.
  const modelScope = effectiveModelScope(project.modelScope, 'run');
  return {
    ...tenant,
    factoryProjectId: projectId,
    modelScope,
    defaultModelId: modelScope === 'factory' ? project.defaultModelId : null,
  };
}
