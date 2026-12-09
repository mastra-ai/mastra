import { externallyAuthoredWorkItem, isHumanActorId } from '@internal/factory-contract';
import type { FactoryRuleActor, FactoryRuleStage, FactoryTransitionResult } from '@internal/factory-contract';
import type { MastraCodeState } from '@mastra/code-sdk/schema';

import type { AgentController } from '@mastra/core/agent-controller';
import { RequestContext } from '@mastra/core/request-context';
import type { FactorySandbox } from '@mastra/core/workspace';

import type { FactoryBoardEngine } from '../board-engine/engine.js';
import { boardForWorkItem, hasPullRequest, isPullRequestReviewPhase, REVIEW_CONTEXT } from '../boards/index.js';
import type { BoardRegistry } from '../boards/index.js';
import { toBoardSource } from '../boards/project-boards.js';
import type { ProjectBoardSource } from '../boards/project-boards.js';
import { primeTenantCredentialsForTenant } from '../routes/tenant-credentials.js';
import { sandboxHostMayUseCredentialVault } from '../sandbox/vault-host.js';
import { sessionSandboxCredentialMode } from '../sandbox/vault.js';
import { hydrateFactorySession, resolveFactorySessionModel } from '../session/factory-session.js';
import {
  isRunRepositoryInstruction,
  repositoryChosenByRun,
  resolveRunRepositoryFromIntake,
  runRepositoryInstruction,
} from '../session/work-item-repository.js';
import type { IntakeStorage } from '../storage/domains/intake/base.js';
import type { ModelDefaultsStorage } from '../storage/domains/model-defaults/base.js';
import { isFactoryPrincipalId } from '../storage/domains/projects/base.js';
import type { EffectiveModelScope, FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import type { SourceControlSession, SourceControlStorageHandle } from '../storage/domains/source-control/base.js';
import type { CreateWorkItemInput, WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { FactoryDispatchError } from './dispatch-errors.js';
import { SELF_REVIEW_TOOL } from './self-review-tool.js';

export interface FactoryStartRequest {
  orgId: string;
  userId: string;
  factoryProjectId: string;
  /**
   * Who started the work, where that is not the session's owner: the Factory owns the
   * sessions it runs, and the move a start makes is still the mover's.
   */
  startedBy?: FactoryRuleActor;
  sessionId: string;
  expectedBindingId?: string;
  threadTitle: string;
  kickoffKey: string;
  /** Where the arrival path lands the card; a session opened on an existing card names none. */
  destinationStage?: FactoryRuleStage;
  /** The run's effective scope; a hybrid Factory's runs use the Factory's model and credentials. */
  modelScope: EffectiveModelScope;
  defaultModelId?: string;
  workItem: {
    id?: string;
    role: string;
    input: CreateWorkItemInput;
  };
  requestContext?: RequestContext;
}

export class UntrustedSharedSessionError extends Error {
  constructor(readonly sessionId: string) {
    super(
      `Session ${sessionId} already shares memory with this Factory, so it cannot run untrusted content. Start the run in a new session.`,
    );
    this.name = 'UntrustedSharedSessionError';
  }
}

/**
 * The memory resource a run works on. Trusted runs share the Factory's resource.
 * A run that reads attacker-controllable content (a pull request checkout, or a
 * card written outside the write-access circle) keeps its own resource, so it can
 * neither plant observations that trusted runs read nor read what they observed.
 * A session that was isolated stays isolated; one already sharing memory refuses
 * untrusted work instead of carrying that memory into it.
 */
async function runMemoryResource(
  controller: Pick<FactoryController, 'queryThreadById'>,
  input: { sessionId: string; factoryProjectId: string; untrusted: boolean },
): Promise<string> {
  const existing = await controller.queryThreadById({ threadId: input.sessionId });
  if (existing?.resourceId === input.sessionId) return input.sessionId;
  if (!input.untrusted) return existing?.resourceId ?? input.factoryProjectId;
  if (existing) throw new UntrustedSharedSessionError(input.sessionId);
  return input.sessionId;
}

export class WorkItemRepositoryError extends Error {
  constructor(
    readonly code: 'repository_mismatch' | 'repository_unlinked',
    message: string,
  ) {
    super(message);
    this.name = 'WorkItemRepositoryError';
  }
}

export class FactoryStartTransitionError extends Error {
  readonly result: Extract<FactoryTransitionResult, { status: 'rejected' }>;

  constructor(result: Extract<FactoryTransitionResult, { status: 'rejected' }>) {
    super(result.reason);
    this.name = 'FactoryStartTransitionError';
    this.result = result;
  }
}

export interface FactoryStartPreparedResult {
  workItemId: string;
  bindingId: string;
  threadId: string;
  resourceId: string;
  sessionId: string;
  branch: string;
  revision: number;
  kickoffStatus: 'pending' | 'leased' | 'retry' | 'sent' | 'failed';
  replayed: boolean;
}

type FactoryController = AgentController<MastraCodeState>;
type FactorySession = Awaited<ReturnType<FactoryController['createSession']>>;

async function resolveSourceSession(
  storage: SourceControlStorageHandle,
  request: FactoryStartRequest,
): Promise<SourceControlSession & { projectRepositoryId: string }> {
  const session = await storage.sessions.getBySessionId(request.sessionId);
  if (!session || session.orgId !== request.orgId || session.userId !== request.userId) {
    throw new Error('Factory session not found');
  }
  const projectRepositoryId = session.projectRepositoryId;
  if (!projectRepositoryId) throw new Error('Factory session repository not found');
  const projectRepository = await storage.projectRepositories.get({ orgId: request.orgId, id: projectRepositoryId });
  if (!projectRepository) throw new Error('Factory session repository not found');
  const connection = await storage.connections.get({ orgId: request.orgId, id: projectRepository.connectionId });
  if (!connection || connection.factoryProjectId !== request.factoryProjectId) {
    throw new Error('Factory session does not belong to this project');
  }
  return { ...session, projectRepositoryId };
}

async function sessionRepositorySlug(
  storage: SourceControlStorageHandle,
  orgId: string,
  projectRepositoryId: string,
): Promise<string> {
  const link = await storage.projectRepositories.get({ orgId, id: projectRepositoryId });
  const repository = link && (await storage.repositories.get({ orgId, id: link.repositoryId }));
  if (!repository) throw new Error('Factory session repository not found');
  return repository.slug;
}

async function configureThread(session: FactorySession, request: FactoryStartRequest): Promise<string> {
  const threadId = session.thread.requireId();
  // Derived from the work item, not a user rename, so leave the title
  // unpinned and let auto-naming keep refining it.
  await session.thread.rename({ title: request.threadTitle, pin: false });
  await session.thread.setSetting({ key: 'factorySessionId', value: request.sessionId });
  return threadId;
}

export class FactoryStartCoordinator {
  readonly #controller: FactoryController;
  readonly #storage: WorkItemsStorage;
  readonly #boardEngine?: Pick<FactoryBoardEngine, 'requestMove'>;
  readonly #sourceControl?:
    | SourceControlStorageHandle
    | ((
        request: FactoryStartRequest,
      ) => SourceControlStorageHandle | undefined | Promise<SourceControlStorageHandle | undefined>);
  readonly #intake?: IntakeStorage;
  readonly #projects?: FactoryProjectsStorage;
  readonly #modelDefaults?: ModelDefaultsStorage;
  readonly #boards?: ProjectBoardSource;
  readonly #vaultSandboxes: boolean;

  constructor(
    controller: FactoryController,
    storage: WorkItemsStorage,
    boardEngine?: Pick<FactoryBoardEngine, 'requestMove'>,
    sourceControl?:
      | SourceControlStorageHandle
      | ((
          request: FactoryStartRequest,
        ) => SourceControlStorageHandle | undefined | Promise<SourceControlStorageHandle | undefined>),
    intake?: IntakeStorage,
    sessionModel?: { projects: FactoryProjectsStorage; modelDefaults: ModelDefaultsStorage },
    /** Tells a pull request review run from the card's other review runs; without it every review run with a pull request is untrusted. */
    boards?: BoardRegistry | ProjectBoardSource,
    sandboxProvider?: string,
    private readonly sandbox?: FactorySandbox,
  ) {
    this.#vaultSandboxes = sandboxHostMayUseCredentialVault(sandboxProvider);
    this.#controller = controller;
    this.#storage = storage;
    this.#boardEngine = boardEngine;
    this.#sourceControl = sourceControl;
    this.#intake = intake;
    this.#projects = sessionModel?.projects;
    this.#modelDefaults = sessionModel?.modelDefaults;
    this.#boards = boards ? toBoardSource(boards) : undefined;
  }

  async prepare(request: FactoryStartRequest): Promise<FactoryStartPreparedResult> {
    const storage = this.#storage;
    const sourceControl =
      typeof this.#sourceControl === 'function' ? await this.#sourceControl(request) : this.#sourceControl;
    if (!sourceControl) throw new Error('Factory source control storage is unavailable');
    const sourceSession = await resolveSourceSession(sourceControl, request);
    const starter = request.startedBy;
    const sandboxUserId = starter?.type === 'human' && isHumanActorId(starter.id) ? starter.id : null;
    const hasSandbox = Boolean(sourceSession.sandboxId || sourceSession.materializedAt);
    const existingActor =
      sourceSession.sandboxUserId !== undefined ? sourceSession.sandboxUserId : hasSandbox ? null : undefined;
    const vaultSandbox =
      this.#vaultSandboxes && (await sessionSandboxCredentialMode(sourceSession, this.sandbox)) === 'vault';
    if (
      vaultSandbox &&
      (hasSandbox || existingActor != null) &&
      (existingActor == null || existingActor !== sandboxUserId)
    ) {
      throw new FactoryDispatchError(
        'sandbox_vault_owner_required',
        `Credential vault refusal: this card's sandbox acts as ${existingActor ?? 'no authenticated human'}; only that original human starter may reuse it.`,
      );
    }
    // Token-only starts keep the original grant metadata without constraining who starts the run.
    if (
      (!hasSandbox && sourceSession.sandboxUserId === undefined) ||
      (vaultSandbox && existingActor !== sandboxUserId)
    ) {
      await sourceControl.sessions.setSandboxUser({ sessionId: sourceSession.sessionId, userId: sandboxUserId });
    }
    const sessionModel =
      this.#projects && this.#modelDefaults
        ? await resolveFactorySessionModel({
            projects: this.#projects,
            modelDefaults: this.#modelDefaults,
            factoryProjectId: request.factoryProjectId,
            orgId: request.orgId,
            ownerUserId: sourceSession.userId,
            context: 'run',
          })
        : { modelScope: request.modelScope, modelId: request.defaultModelId };
    const storedItem = request.workItem.id
      ? await storage.get({ orgId: request.orgId, id: request.workItem.id })
      : null;
    const runItem = storedItem ?? {
      metadata: request.workItem.input.metadata ?? null,
      workItem: { metadata: request.workItem.input.metadata ?? null },
    };
    // A card that names no repository runs in the session's own repository,
    // and its agent determines from the card which repository to work in.
    const repository = await resolveRunRepositoryFromIntake(this.#intake, {
      sourceControl,
      orgId: request.orgId,
      factoryProjectId: request.factoryProjectId,
      item: runItem,
      boundProjectRepositoryId: sourceSession.projectRepositoryId,
    });
    if (repository.status === 'unlinked') {
      throw new WorkItemRepositoryError('repository_unlinked', repository.hint);
    }
    if (
      repository.projectRepositoryId !== sourceSession.projectRepositoryId &&
      !repositoryChosenByRun(runItem, repository.slug)
    ) {
      throw new WorkItemRepositoryError(
        'repository_mismatch',
        `This run session is bound to a different repository than ${repository.slug}.`,
      );
    }
    const ownSlug =
      repository.projectRepositoryId === sourceSession.projectRepositoryId
        ? repository.slug
        : await sessionRepositorySlug(sourceControl, request.orgId, sourceSession.projectRepositoryId);
    const requestContext = request.requestContext ?? new RequestContext();
    // Preserve an authenticated caller when present. Autonomous starts still
    // need a principal so deployed credential resolution can authenticate the
    // request before selecting the stamped session owner's exclusive scope.
    const existingUser = requestContext.get('user');
    if (!existingUser || typeof existingUser !== 'object') {
      requestContext.set('user', {
        workosId: request.userId,
        organizationId: request.orgId,
      });
    }
    // Sessions kicked off against third-party content (a PR under review, or
    // any pull-request-sourced work item) get `untrustedCheckout` so the SDK
    // never ingests the checkout's AGENTS.md/CLAUDE.md into the system prompt
    // or reminders — those files are attacker-writable in a PR branch.
    // An issue card's PR review checks out the attached pull request's head, so it counts too.
    // The run's stage is where the card is going: a card started from its resting phase into
    // its board's pull request review is moved only after the session is ready.
    const runStage = request.destinationStage ?? storedItem?.stages[0];
    const reviewsAttachedPullRequest =
      request.workItem.role === REVIEW_CONTEXT &&
      storedItem != null &&
      hasPullRequest({ workItem: storedItem.workItem }) &&
      (!this.#boards ||
        isPullRequestReviewPhase((await this.#boards.load(request)).get(boardForWorkItem(storedItem)), runStage));
    const untrustedCheckout =
      request.workItem.input.externalSource?.type === 'pull-request' || reviewsAttachedPullRequest;
    // The trusted ref the SDK may serve project instruction files from on an
    // untrusted checkout (the PR's base branch). Prefer the session record's
    // base branch; fall back to the intake metadata captured from the PR.
    const metadataBaseBranch = storedItem
      ? storedItem.workItem.metadata?.baseBranch
      : request.workItem.input.metadata?.baseBranch;
    const baseRef =
      (sourceSession.baseBranch || undefined) ??
      (typeof metadataBaseBranch === 'string' && metadataBaseBranch ? metadataBaseBranch : undefined);
    const memoryResourceId = await runMemoryResource(this.#controller, {
      sessionId: sourceSession.sessionId,
      factoryProjectId: request.factoryProjectId,
      untrusted:
        untrustedCheckout ||
        externallyAuthoredWorkItem(
          storedItem ?? {
            externalSource: request.workItem.input.externalSource ?? null,
            metadata: request.workItem.input.metadata ?? null,
          },
        ),
    });
    const sessionTags = {
      factoryProjectId: request.factoryProjectId,
      projectRepositoryId: sourceSession.projectRepositoryId,
    };
    // The run is addressed by its session id; its threads and memory belong to
    // the Factory, so concurrent runs share one memory resource.
    const session = await this.#controller.createSession({
      id: sourceSession.sessionId,
      ownerId: request.userId,
      resourceId: memoryResourceId,
      threadId: sourceSession.sessionId,
      requestContext,
      tags: sessionTags,
    });
    // Bound-agent authority gates (the transition tool, the factory-phase
    // processor, workspace token selection) resolve the session address from
    // controller state. Seed it server-side — `tags` covers fresh creation,
    // the explicit setState covers get-or-create returning a session another
    // caller created without them — so autonomous runs never depend on a
    // browser connecting to populate the state. `untrustedCheckout` is a
    // boolean so it rides only on state (tags are string-valued).
    const targetRepositoryInstruction = runRepositoryInstruction(repository, ownSlug);
    const existingPluginInstructions = session.state.get()?.pluginInstructions ?? [];
    await session.state.set({
      ...sessionTags,
      // The authoritative org id for every downstream identity read (the
      // memory seam's organizationId): the session owner is a USER id, not an
      // org, so it must never be improvised from ownerId.
      factoryOrgId: request.orgId,
      factoryModelScope: sessionModel.modelScope,
      factoryOwnerUserId: sourceSession.userId,
      pluginInstructions: [
        ...existingPluginInstructions.filter(instruction => !isRunRepositoryInstruction(instruction)),
        targetRepositoryInstruction,
      ],
      ...(untrustedCheckout ? { untrustedCheckout: true, ...(baseRef ? { baseRef } : {}) } : {}),
    });
    await primeTenantCredentialsForTenant({
      orgId: request.orgId,
      userId: sourceSession.userId,
      credentialScope: sessionModel.modelScope,
    });
    // Apply the factory's main model before any model-dependent run work.
    // Observational-memory settings are loaded per invocation by the input processor.
    await hydrateFactorySession(session, {
      orgId: request.orgId,
      modelScope: sessionModel.modelScope,
      ownerUserId: sourceSession.userId,
      defaultModelId: sessionModel.modelId,
    });
    // Factory tools ask by default, and that prompt would park the run whether or not
    // someone pressed Start. Reporting an outcome moves nothing until the board engine
    // accepts the move, so the session reports without asking.
    await session.permissions.setForTool({ toolName: 'factory_report_outcome', policy: 'allow' });
    // Self-review's verdict asks for approval itself, by suspending, when the board wants a person.
    await session.permissions.setForTool({ toolName: SELF_REVIEW_TOOL, policy: 'allow' });
    const threadId = await configureThread(session, request);
    const prepared = await storage.prepareRunStart({
      orgId: request.orgId,
      userId: request.userId,
      factoryProjectId: request.factoryProjectId,
      workItem: { id: request.workItem.id, input: request.workItem.input },
      role: request.workItem.role,
      expectedBindingId: request.expectedBindingId,
      session: { sessionId: sourceSession.sessionId, branch: sourceSession.branch, threadId },
      resourceId: memoryResourceId,
      kickoffKey: request.kickoffKey,
      kickoffMessage: null,
    });
    await session.thread.setSetting({ key: 'factoryWorkItemId', value: prepared.item.id });

    let revision = prepared.item.revision;
    const destinationStage = request.destinationStage;
    if (destinationStage && (prepared.item.stages.length !== 1 || prepared.item.stages[0] !== destinationStage)) {
      if (!this.#boardEngine) throw new Error('Factory board engine is unavailable.');
      const transition = await this.#boardEngine.requestMove({
        orgId: request.orgId,
        factoryProjectId: request.factoryProjectId,
        workItemId: prepared.item.id,
        board: boardForWorkItem(prepared.item),
        stage: destinationStage,
        expectedRevision: prepared.item.revision,
        actor:
          request.startedBy ??
          (isFactoryPrincipalId(request.userId)
            ? { type: 'system', id: request.userId }
            : { type: 'human', id: request.userId }),
        ingress: { type: 'human', identity: `start:${request.kickoffKey}:transition` },
        cause: 'run_start',
      });
      if (transition.status === 'rejected') {
        await storage.markPendingStart(prepared.binding.id, 'failed');
        throw new FactoryStartTransitionError(transition);
      }
      revision = transition.revision;
    }

    await storage.markPendingStart(prepared.binding.id, 'sent');
    prepared.pendingStart.status = 'sent';

    return {
      workItemId: prepared.item.id,
      bindingId: prepared.binding.id,
      threadId,
      resourceId: memoryResourceId,
      sessionId: sourceSession.sessionId,
      branch: sourceSession.branch,
      revision,
      kickoffStatus: prepared.pendingStart.status,
      replayed: prepared.replayed,
    };
  }
}
