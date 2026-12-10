import { isPullRequestCard, workItemSource } from '@internal/factory-contract';
import type { FactoryPhaseTool } from '@internal/factory-contract';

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
import { resolveFactorySessionAddress } from '../rules/binding-context.js';
import { openingForSelfReview, SELF_REVIEW_TOOL } from '../rules/self-review-tool.js';
import type { IntakeStorage } from '../storage/domains/intake/base.js';
import type { SourceControlStorageHandle } from '../storage/domains/source-control/base.js';
import { WorkItemUpdateConflictError } from '../storage/domains/work-items/base.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { REPOSITORY_CHOICE_KEY, resolveWorkItemRepository } from './work-item-repository.js';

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
 * Why the session's card may not call `tool` for `target`, or `undefined` when it may: the card's
 * current phase grants it and the session works that phase, no phase of its board does, the session works no card, the call
 * targets a repository other than the card's, the card is a pull request's own card, or its change
 * request is already open.
 */
export async function phaseToolRefusal(options: {
  requestContext: RequestContext | undefined;
  workItems: WorkItemsStorage;
  boards: BoardRegistry | ProjectBoardSource;
  tool: FactoryPhaseTool;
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
  const here = board.phases[stage]?.name ?? stage;
  // A phase ending with factory_self_review opens its change request only once that call is
  // approved, whether or not any phase grants the tool.
  const current = board.phases[stage];
  if (current?.kind === 'working' && current.exitTool?.id === SELF_REVIEW_TOOL && !openingForSelfReview()) {
    return `${here} opens its change request through ${SELF_REVIEW_TOOL}: call it with the change request.`;
  }
  // A board that grants the tool in no phase leaves it to every phase.
  const granting = Object.values(board.phases)
    .filter(phase => grantsTool(phase, options.tool))
    .map(phase => phase.name);
  if (granting.length === 0) return undefined;
  if (grantsTool(board.phases[stage], options.tool)) {
    // A session bound while the card was in an earlier phase stays bound after it moves on.
    if (!roleWorksPhase(board, stage, binding.role)) {
      return `${here} grants ${options.tool} only to the session working it; this session works the card in another phase.`;
    }
    return undefined;
  }
  return `${here} does not grant ${options.tool}; only ${granting.join(', ')} may call it. Report this phase's outcome instead.`;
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
