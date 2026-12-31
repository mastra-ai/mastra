import {
  EMPTY_MODEL_PACK_SET,
  FACTORY_MODEL_SELECTION_SETTING,
  modelRouteModels,
  parseStoredModelSelection,
  resolveModelSelection,
} from '@internal/factory-contract';
import type { ModelPackModel, ModelPackSet, PhaseModel, StoredModelSelection } from '@internal/factory-contract';
import type { ThinkingLevelSetting } from '@mastra/code-sdk/thinking';
import type { AgentControllerRequestContext } from '@mastra/core/agent-controller';
import type { RequestContext } from '@mastra/core/request-context';

import { FACTORY_AGENT_ID } from '../boards/define-board.js';
import { toBoardSource } from '../boards/project-boards.js';
import type { ProjectBoardSource } from '../boards/project-boards.js';
import type { BoardRegistry } from '../boards/registry.js';
import { phaseWorkedBy } from '../boards/semantics.js';
import { DEFAULT_THINKING_LEVEL } from '../default-thinking-level.js';
import { UUID_PATTERN } from '../routes/contracts.js';
import type { ModelDefaultsStorage } from '../storage/domains/model-defaults/base.js';
import { phaseModelPackSet } from '../storage/domains/projects/base.js';
import type { FactoryProject } from '../storage/domains/projects/base.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { resolveFactoryModelPolicy, routedPersonalDefaults } from './credential-policy.js';
import type { FactoryModelPolicyDependencies } from './credential-policy.js';

const FACTORY_PROJECT_ID = new RegExp(UUID_PATTERN);

export interface RoutedModelDefaultsDependencies extends FactoryModelPolicyDependencies {
  modelDefaults: Pick<ModelDefaultsStorage, 'ensureReady' | 'get'>;
  workItems: FactoryModelPolicyDependencies['workItems'] & Pick<WorkItemsStorage, 'findRunBindingBySession' | 'get'>;
  /** Each project's boards, for the pack or model a run's phase names. Omitted, the code boards serve. */
  boards?: BoardRegistry | ProjectBoardSource;
}

export interface RoutedModelDefaults {
  thinkingLevel: ThinkingLevelSetting;
  modelPackSet: ModelPackSet;
  /** The pack or model named by the board phase this thread's run works its card in. */
  phaseModel?: PhaseModel;
}

const UNROUTED_DEFAULTS: RoutedModelDefaults = {
  thinkingLevel: DEFAULT_THINKING_LEVEL,
  modelPackSet: EMPTY_MODEL_PACK_SET,
};
const readPerRequest = new WeakMap<RequestContext, Promise<RoutedModelDefaults>>();

function sessionlessFactoryProjectId(controller: AgentControllerRequestContext): string | undefined {
  const stateProjectId = (controller.getState?.() as { factoryProjectId?: unknown } | undefined)?.factoryProjectId;
  if (typeof stateProjectId === 'string' && stateProjectId) return stateProjectId;
  // Session-less Factory pages address the Factory itself: the resourceId is the project id.
  const { resourceId } = controller;
  return resourceId && FACTORY_PROJECT_ID.test(resourceId) ? resourceId : undefined;
}

async function unsignedFactoryProjectId(
  controller: AgentControllerRequestContext,
  deps: RoutedModelDefaultsDependencies,
): Promise<string | undefined> {
  const sourceSession = controller.sessionId ? await deps.sourceControl.getBySessionId(controller.sessionId) : null;
  return sourceSession?.factoryProjectId ?? sessionlessFactoryProjectId(controller);
}

export async function resolveRoutedModelDefaults(
  requestContext: RequestContext | undefined,
  deps: RoutedModelDefaultsDependencies,
): Promise<RoutedModelDefaults> {
  if (!requestContext) return UNROUTED_DEFAULTS;
  const read = readPerRequest.get(requestContext);
  if (read) return read;
  const reading = readRoutedModelDefaults(requestContext, deps);
  readPerRequest.set(requestContext, reading);
  return reading;
}

async function readRoutedModelDefaults(
  requestContext: RequestContext,
  deps: RoutedModelDefaultsDependencies,
): Promise<RoutedModelDefaults> {
  const controller = requestContext.get('controller') as AgentControllerRequestContext | undefined;
  if (!controller) return UNROUTED_DEFAULTS;
  try {
    const policy = await resolveFactoryModelPolicy(requestContext, deps);
    if (policy && policy.tenant.credentialScope !== 'factory') {
      const personalDefaults = await routedPersonalDefaults(policy.tenant, deps.modelDefaults).catch(error => {
        console.warn('[factory] Could not read the personal model defaults; using medium and no model packs.', error);
        return null;
      });
      return {
        thinkingLevel: personalDefaults?.thinkingLevel ?? DEFAULT_THINKING_LEVEL,
        modelPackSet: personalDefaults
          ? { modelPacks: personalDefaults.modelPacks, defaultModelPackId: personalDefaults.defaultModelPackId }
          : EMPTY_MODEL_PACK_SET,
      };
    }
    const factoryProjectId = policy
      ? (policy.factoryProjectId ?? sessionlessFactoryProjectId(controller))
      : await unsignedFactoryProjectId(controller, deps);
    const project = factoryProjectId ? await deps.projects.getById({ id: factoryProjectId }) : null;
    if (!project) return UNROUTED_DEFAULTS;
    const phaseModel = await runPhaseModel(controller, project, deps);
    return {
      thinkingLevel: project.defaultThinkingLevel,
      modelPackSet: { modelPacks: project.modelPacks, defaultModelPackId: project.defaultModelPackId },
      ...(phaseModel ? { phaseModel } : {}),
    };
  } catch (error) {
    console.warn('[factory] Could not read the model defaults; using medium and no model packs.', error);
    return UNROUTED_DEFAULTS;
  }
}

/**
 * The pack or model named by the phase this thread's run works its card in. Read when a run
 * resolves its route, once per run, so a card that moved to another phase of the same session
 * changes model with its next run. Only a phase Factory's code agent runs counts: another agent runs on its own models.
 */
async function runPhaseModel(
  controller: AgentControllerRequestContext,
  project: FactoryProject,
  deps: RoutedModelDefaultsDependencies,
): Promise<PhaseModel | undefined> {
  const { threadId, resourceId, sessionId } = controller;
  // Where the runs share no packs, the board flags a phase model as ignored, so the run ignores it too.
  if (!phaseModelPackSet(project)?.modelPacks.length || !threadId || !resourceId || !sessionId) return undefined;
  try {
    const binding = await deps.workItems.findRunBindingBySession({
      factoryProjectId: project.id,
      threadId,
      resourceId,
      sessionId,
    });
    // A thread whose run was revoked keeps its billing scope but works no phase.
    if (binding?.status !== 'active' || binding.orgId !== project.orgId) return undefined;
    const item = await deps.workItems.get({ orgId: binding.orgId, id: binding.workItemId });
    if (!item) return undefined;
    const boards = await toBoardSource(deps.boards).load(binding);
    const runner = phaseWorkedBy(boards, item, binding.role)?.runner;
    if (!runner || (runner.agentId ?? FACTORY_AGENT_ID) !== FACTORY_AGENT_ID) return undefined;
    return runner.model;
  } catch (error) {
    console.warn('[factory] Could not read the board phase of this run; using the default model pack.', error);
    return undefined;
  }
}

async function stampModelSelection(
  controller: AgentControllerRequestContext,
  value: StoredModelSelection,
): Promise<void> {
  try {
    await controller.setThreadSetting?.({ key: FACTORY_MODEL_SELECTION_SETTING, value });
  } catch (error) {
    console.warn('[factory] Could not record the session model selection.', error);
  }
}

export async function resolveSessionModelRoute(
  requestContext: RequestContext | undefined,
  deps: RoutedModelDefaultsDependencies,
): Promise<ModelPackModel[]> {
  const controller = requestContext?.get('controller') as AgentControllerRequestContext | undefined;
  if (!controller) return [];
  const stored = parseStoredModelSelection(await controller.getThreadSetting?.(FACTORY_MODEL_SELECTION_SETTING));
  const { modelPackSet, phaseModel } = await resolveRoutedModelDefaults(requestContext, deps);
  const route = resolveModelSelection(modelPackSet, stored, controller.session?.modelId, phaseModel);
  if (!stored && modelPackSet.modelPacks.length > 0) {
    await stampModelSelection(controller, route ? { kind: 'default' } : { kind: 'model' });
  }
  return modelRouteModels(route);
}
