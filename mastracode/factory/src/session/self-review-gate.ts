import {
  CREATE_CHANGE_REQUEST_TOOL,
  HAND_OFF_CHANGE_REQUEST_TOOL,
  isPullRequestCard,
  workItemSource,
} from '@internal/factory-contract';

import type { RequestContext } from '@mastra/core/request-context';
import { REVIEW_CONTEXT } from '../boards/define-board.js';
import { toBoardSource } from '../boards/project-boards.js';
import type { ProjectBoardSource } from '../boards/project-boards.js';
import type { BoardRegistry } from '../boards/registry.js';
import {
  boardForWorkItem,
  CHANGE_REQUEST_AUTHOR_METADATA_KEY,
  grantsTool,
  roleWorksPhase,
} from '../boards/semantics.js';
import { findSessionRunBinding, resolveFactorySessionAddress } from '../rules/binding-context.js';
import { openingForSelfReview, SELF_REVIEW_TOOL } from '../rules/self-review-tool.js';
import type { IntakeStorage } from '../storage/domains/intake/base.js';
import { isFactoryPrincipalId } from '../storage/domains/projects/base.js';
import type { SourceControlSession, SourceControlStorageHandle } from '../storage/domains/source-control/base.js';
import { WorkItemUpdateConflictError } from '../storage/domains/work-items/base.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { isWorkerSession } from './session-threads.js';
import { REPOSITORY_CHOICE_KEY, resolveWorkItemRepository } from './work-item-repository.js';

/** Unlike ordinary tools, history rewrites require a positive grant for this active authoring run. */
export async function branchRewriteGrant(options: {
  requestContext: RequestContext;
  workItems: Pick<WorkItemsStorage, 'findActiveRunBindingByThread' | 'get' | 'hasRunBindingForSession'>;
  boards?: BoardRegistry | ProjectBoardSource;
  session: SourceControlSession;
  repository: string;
  changeRequestId: string;
}) {
  const { requestContext, workItems, session } = options;
  const binding = await findSessionRunBinding(requestContext, workItems);
  if (!binding && !(await isWorkerSession(session, workItems)) && !isFactoryPrincipalId(session.userId))
    return undefined;
  const denied = new Error(
    'Only an active authoring phase explicitly granting source_control_rewrite_branch may rewrite a worker branch.',
  );
  if (
    !binding ||
    !options.boards ||
    session.originSessionId ||
    binding.orgId !== session.orgId ||
    binding.factoryProjectId !== session.factoryProjectId ||
    binding.sessionId !== session.sessionId ||
    binding.branch !== session.branch ||
    binding.status !== 'active' ||
    binding.role === REVIEW_CONTEXT
  )
    throw denied;
  const item = await workItems.get({ orgId: binding.orgId, id: binding.workItemId });
  if (
    !item ||
    item.factoryProjectId !== binding.factoryProjectId ||
    item.stages.length !== 1 ||
    isPullRequestCard({ source: workItemSource(item.externalSource) }) ||
    (item.metadata?.repository && item.metadata.repository !== options.repository) ||
    (item.metadata?.openPullRequestNumber && String(item.metadata.openPullRequestNumber) !== options.changeRequestId)
  )
    throw denied;
  const board = (await toBoardSource(options.boards).load(binding)).get(boardForWorkItem(item));
  const stage = item.stages[0]!;
  const phase = board?.phases[stage];
  if (
    !board ||
    phase?.kind !== 'working' ||
    phase.runner.context === REVIEW_CONTEXT ||
    phase.exitTool?.id === SELF_REVIEW_TOOL ||
    phase.runner.skill === 'factory-review' ||
    phase.exitTool?.id === 'submit_plan' ||
    phase.runner.skill === 'factory-plan' ||
    !roleWorksPhase(board, stage, binding.role) ||
    !grantsTool(phase, 'source_control_rewrite_branch')
  )
    throw denied;
  return { bindingId: binding.id, workItemId: item.id, board: boardForWorkItem(item), phase: stage };
}

/** The repository a source-control tool call targets. */
export interface ChangeTarget {
  slug: string;
  /** True when the target is the repository the session is filed under. */
  ownRepository: boolean;
}

async function boundCard(requestContext: RequestContext | undefined, workItems: WorkItemsStorage) {
  const resolution = await resolveFactorySessionAddress({ requestContext, storage: workItems });
  if (!resolution) return undefined;
  const binding = resolution.binding ?? (await workItems.findActiveRunBinding(resolution.address));
  if (!binding) return undefined;
  const item = await workItems.get({ orgId: binding.orgId, id: binding.workItemId });
  return item ? { binding, item } : undefined;
}

/**
 * Why the card's phase refuses `tool` to the session bound as `role`, or `undefined` when a board
 * that grants it in no phase leaves it to every phase, or the session works the phase granting it.
 * `elsewhere` marks a tool only other phases grant, as opposed to this phase granting it to another session.
 */
function grantRefusal(
  board: NonNullable<Parameters<typeof roleWorksPhase>[0]>,
  stage: string,
  role: Parameters<typeof roleWorksPhase>[2],
  tool: string,
): { reason: string; elsewhere: boolean } | undefined {
  const here = board.phases[stage]?.name ?? stage;
  const granting = Object.values(board.phases)
    .filter(phase => grantsTool(phase, tool))
    .map(phase => phase.name);
  if (granting.length === 0) return undefined;
  if (grantsTool(board.phases[stage], tool)) {
    // A session bound while the card was in an earlier phase stays bound after it moves on.
    if (!roleWorksPhase(board, stage, role)) {
      return {
        reason: `${here} grants ${tool} only to the session working it; this session works the card in another phase.`,
        elsewhere: false,
      };
    }
    return undefined;
  }
  return { reason: `${here} does not grant ${tool}; only ${granting.join(', ')} may call it.`, elsewhere: true };
}

/** Whether `tool` is the exit tool of the card's phase and this session works that phase: it ends the phase, whatever the grants say. */
function endsPhase(
  board: NonNullable<Parameters<typeof roleWorksPhase>[0]>,
  stage: string,
  role: Parameters<typeof roleWorksPhase>[2],
  tool: string,
): boolean {
  const phase = board.phases[stage];
  return phase?.kind === 'working' && phase.exitTool?.id === tool && roleWorksPhase(board, stage, role);
}

/**
 * Why the session's card may not call `tool`, or `undefined` when it may: the session works no card,
 * the card sits in more than one phase, the tool is the exit tool of the phase the session works, no phase of its board
 * grants the tool, or the session works the phase granting it.
 */
export async function phaseGrantRefusal(options: {
  requestContext: RequestContext | undefined;
  workItems: WorkItemsStorage;
  boards: BoardRegistry | ProjectBoardSource;
  tool: string;
}): Promise<string | undefined> {
  const bound = await boundCard(options.requestContext, options.workItems);
  if (!bound) return undefined;
  const { binding, item } = bound;
  const boards = await toBoardSource(options.boards).load(binding);
  const board = boards.get(boardForWorkItem(item));
  if (!board || item.stages.length !== 1) return undefined;
  const stage = item.stages[0]!;
  if (endsPhase(board, stage, binding.role, options.tool)) return undefined;
  return grantRefusal(board, stage, binding.role, options.tool)?.reason;
}

/**
 * Why the session's card may not call `tool` for `target`, or `undefined` when it may: the call
 * targets a repository other than the card's, the card is a pull request's own card, its change
 * request is already open, or {@link phaseGrantRefusal} lets it through.
 */
export async function phaseToolRefusal(options: {
  requestContext: RequestContext | undefined;
  workItems: WorkItemsStorage;
  boards: BoardRegistry | ProjectBoardSource;
  tool: string;
  target: ChangeTarget;
}): Promise<string | undefined> {
  const bound = await boundCard(options.requestContext, options.workItems);
  if (!bound) return undefined;
  const { binding, item } = bound;
  // The grant covers the card's repository: the one it names, else the session's own.
  const cardRepository = typeof item.metadata?.repository === 'string' ? item.metadata.repository : undefined;
  if (cardRepository !== undefined ? cardRepository !== options.target.slug : !options.target.ownRepository) {
    return undefined;
  }
  if (isPullRequestCard({ source: workItemSource(item.externalSource) })) return undefined;
  if (typeof item.metadata?.openPullRequestNumber === 'number') return undefined;
  const boards = await toBoardSource(options.boards).load(binding);
  const board = boards.get(boardForWorkItem(item));
  if (!board || item.stages.length !== 1) return undefined;
  const stage = item.stages[0]!;
  // A phase ending with factory_self_review opens its change request only once that call is
  // approved, whether or not any phase grants the tool.
  const current = board.phases[stage];
  if (current?.kind === 'working' && current.exitTool?.id === SELF_REVIEW_TOOL && !openingForSelfReview()) {
    const here = current.name ?? stage;
    return `${here} opens its change request through ${SELF_REVIEW_TOOL}: call it with the change request.`;
  }
  if (endsPhase(board, stage, binding.role, options.tool)) return undefined;
  // Opening through the hand-off on a board that grants it nowhere answers to the create tool's grant,
  // so a board restricting who opens change requests keeps that restriction.
  const tool =
    options.tool === HAND_OFF_CHANGE_REQUEST_TOOL &&
    !Object.values(board.phases).some(phase => grantsTool(phase, HAND_OFF_CHANGE_REQUEST_TOOL))
      ? CREATE_CHANGE_REQUEST_TOOL
      : options.tool;
  const refusal = grantRefusal(board, stage, binding.role, tool);
  if (!refusal) return undefined;
  return refusal.elsewhere ? `${refusal.reason} Report this phase's outcome instead.` : refusal.reason;
}

/**
 * Record the repository a run pushed to, or opened a change request in, as its
 * card's repository when the card names none. Its later runs (the review seat,
 * a retry) then start there, and this session may keep working on the card
 * from the repository it is filed under. A card that already resolves to a
 * repository keeps it.
 */
export async function recordRunRepositoryChoice(options: {
  requestContext: RequestContext | undefined;
  workItems: WorkItemsStorage;
  intake?: Pick<IntakeStorage, 'getConfig'>;
  sourceControl: SourceControlStorageHandle;
  target: ChangeTarget;
}): Promise<void> {
  const bound = await boundCard(options.requestContext, options.workItems);
  if (!bound) return;
  const { binding, item } = bound;
  const intakeConfig = await options.intake?.getConfig({ orgId: binding.orgId, integrationIds: ['linear'] });
  const resolution = await resolveWorkItemRepository({
    sourceControl: options.sourceControl,
    orgId: binding.orgId,
    factoryProjectId: binding.factoryProjectId,
    item,
    linearRepositoryMap: intakeConfig?.linear?.repositoryByLinearProject,
  });
  if (resolution.status !== 'ambiguous') return;
  try {
    await options.workItems.update({
      orgId: binding.orgId,
      id: item.id,
      userId: `agent:${binding.id}`,
      expectedRevision: item.revision,
      patch: {
        metadata: {
          repository: options.target.slug,
          [REPOSITORY_CHOICE_KEY]: { slug: options.target.slug },
        },
      },
    });
  } catch (error) {
    // The card moved under the write; the next push records it.
    if (!(error instanceof WorkItemUpdateConflictError)) throw error;
  }
}

/**
 * Record the session context of a run that pushed the card's branch or opened its change request in the
 * card's repository, so
 * feedback on the change request reaches that session. A review run never becomes the author:
 * feedback routed to it would set the reviewer against its own review.
 */
export async function recordChangeRequestAuthor(options: {
  requestContext: RequestContext | undefined;
  workItems: WorkItemsStorage;
  target: ChangeTarget;
}): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const bound = await boundCard(options.requestContext, options.workItems);
    if (!bound) return;
    const { binding, item } = bound;
    if (binding.role === REVIEW_CONTEXT || item.metadata?.[CHANGE_REQUEST_AUTHOR_METADATA_KEY] === binding.role) return;
    // A push to another repository leaves the card's change request, and its author, as they were.
    const cardRepository = typeof item.metadata?.repository === 'string' ? item.metadata.repository : undefined;
    if (cardRepository !== undefined ? cardRepository !== options.target.slug : !options.target.ownRepository) return;
    try {
      await options.workItems.update({
        orgId: binding.orgId,
        id: item.id,
        userId: `agent:${binding.id}`,
        expectedRevision: item.revision,
        patch: { metadata: { [CHANGE_REQUEST_AUTHOR_METADATA_KEY]: binding.role } },
      });
      return;
    } catch (error) {
      if (!(error instanceof WorkItemUpdateConflictError)) throw error;
    }
  }
}
