import { Agent, isDurableAgentLike } from '@mastra/core/agent';
import type {
  AgentEditorConfig,
  AgentModelManagerConfig,
  AgentSignalInput,
  DurableAgentLike,
  SendAgentSignalOptions,
  SendAgentSignalResult,
} from '@mastra/core/agent';
import { AGENT_STREAM_TOPIC, DurableStepIds } from '@mastra/core/agent/durable';
import type { AIV5Type } from '@mastra/core/agent/message-list';
import { matchesPermission } from '@mastra/core/auth/ee';
import type { VersionOverrides } from '@mastra/core/di';
import { mergeVersionOverrides, MASTRA_VERSIONS_KEY } from '@mastra/core/di';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import type { PubSub } from '@mastra/core/events';
import { PROVIDER_REGISTRY, parseModelString, defaultGateways, ModelRouterLanguageModel } from '@mastra/core/llm';
import type { MastraModelGatewayInterface, ProviderConfig, SystemMessage } from '@mastra/core/llm';
import type { Mastra } from '@mastra/core/mastra';
import { stripClientAuthoredTurnMarks } from '@mastra/core/memory';
import type { MastraMemory } from '@mastra/core/memory';
import type {
  InputProcessor,
  OutputProcessor,
  InputProcessorOrWorkflow,
  OutputProcessorOrWorkflow,
} from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import { VersionedStorageDomain } from '@mastra/core/storage';
import type {
  StorageCreateAgentInput,
  StorageListAgentsResolvedOutput,
  StorageModelListEntry,
} from '@mastra/core/storage';
import { resolveEffectiveGoalSettings } from '@mastra/core/tools';
import { zodToJsonSchema } from '@mastra/core/utils/zod-to-json';
import { toStandardSchema, standardSchemaToJSONSchema } from '@mastra/schema-compat/schema';
import type { PublicSchema } from '@mastra/schema-compat/schema';
import { stringify } from 'superjson';

import { z } from 'zod/v4';
import {
  MASTRA_IS_STUDIO_KEY,
  MASTRA_RESOURCE_ID_KEY,
  MASTRA_USER_KEY,
  MASTRA_USER_PERMISSIONS_KEY,
  WORKSPACE_TOOLS,
  resolveToolConfig,
} from '../constants';
import type { WorkspaceToolName } from '../constants';
import { MastraFGAPermissions } from '../fga-permissions';

import { HTTPException } from '../http-exception';
import {
  agentIdPathParams,
  agentRunPathParams,
  agentSkillPathParams,
  agentVersionQuerySchema,
  listAgentsLightResponseSchema,
  listAgentsResponseSchema,
  serializedAgentSchema,
  agentExecutionBodySchema,
  agentExecutionLegacyBodySchema,
  generateResponseSchema,
  streamResponseSchema,
  providersResponseSchema,
  approveToolCallBodySchema,
  declineToolCallBodySchema,
  toolCallResponseSchema,
  sendToolApprovalBodySchema,
  sendToolApprovalResponseSchema,
  listSuspendedRunsQuerySchema,
  listSuspendedRunsResponseSchema,
  updateAgentModelBodySchema,
  reorderAgentModelListBodySchema,
  updateAgentModelInModelListBodySchema,
  modelManagementResponseSchema,
  modelConfigIdPathParams,
  enhanceInstructionsBodySchema,
  enhanceInstructionsResponseSchema,
  approveNetworkToolCallBodySchema,
  declineNetworkToolCallBodySchema,
  observeAgentBodySchema,
  observeAgentResponseSchema,
  sendAgentMessageBodySchema,
  sendAgentSignalBodySchema,
  queueAgentMessageBodySchema,
  queueAgentSignalBodySchema,
  subscribeAgentThreadBodySchema,
  abortAgentThreadBodySchema,
  agentObjectiveResponseSchema,
  agentThreadPathParams,
  agentThreadQuerySchema,
  setAgentObjectiveBodySchema,
  updateAgentObjectiveBodySchema,
  abortAgentThreadResponseSchema,
  cancelPendingAgentSignalsBodySchema,
  cancelPendingAgentSignalsResponseSchema,
  streamUntilIdleBodySchema,
  resumeStreamBodySchema,
  resumeStreamUntilIdleBodySchema,
  recoverBodySchema,
} from '../schemas/agents';
import type { ProviderListItem } from '../schemas/agents';
import { createStoredAgentResponseSchema } from '../schemas/stored-agents';
import { getAgentSkillResponseSchema, skillDisambiguationQuerySchema } from '../schemas/workspace';
import type { InferParams, RouteSchemas, ServerRoute } from '../server-adapter/routes';
import { createRoute } from '../server-adapter/routes/route-builder';
import type { Context } from '../types';

import { assertStoredResourceScope, getStoredResourceScope, scopeStoredResourceMetadata, toSlug } from '../utils';
import { toAgentStreamChunks } from '../utils/agent-stream-events';

import { assertStoredAgentAccess } from './agent-access';
import { assertWriteAccess, getCallerAuthorId, matchesAuthorFilter, resolveAuthorFilter } from './authorship';
import type { OwnedRecord } from './authorship';
import { handleError } from './error';
import { isGatewayV2 } from './gateway-memory-client';
import { authorizeMemoryThreadAccess, authorizeThreadBranchTree, inspectVisibleMemoryThread } from './thread-branching';
import { stripInjectedToolOverrideFields } from './tool-schema-overrides';
import {
  sanitizeBody,
  stripClientCredentialHeaders,
  validateBody,
  getEffectiveResourceId,
  getContextResourceId,
  requireEffectiveResourceId,
  getEffectiveThreadId,
  applyEffectiveThreadId,
  enforceThreadAccess,
  getHandlerFGAProvider,
  mergeBodyRequestContext,
  validateThreadOwnership,
  validateRunOwnership,
  getServerlessOptions,
} from './utils';

/**
 * Merge incoming version overrides onto a RequestContext.
 * Reads any existing overrides, shallow-merges per category, and writes back.
 */
function stashVersionOverrides(ctx: RequestContext, versions: VersionOverrides | undefined): void {
  if (!versions) return;
  const existingRaw = ctx.get(MASTRA_VERSIONS_KEY);
  const existing =
    existingRaw && typeof existingRaw === 'object' && !Array.isArray(existingRaw)
      ? (existingRaw as VersionOverrides)
      : undefined;
  const merged = mergeVersionOverrides(existing, versions);
  if (merged) {
    ctx.set(MASTRA_VERSIONS_KEY, merged);
  }
}

/**
 * Ensure `defaultStatus` is set on the version overrides in the RequestContext
 * so sub-agents inherit the same draft/published semantics as the parent.
 *
 * When the parent agent is resolved via a specific versionId (editor context),
 * sub-agents should default to `draft`. When resolved with published (main
 * chat), sub-agents default to `published`. An explicit `defaultStatus` from
 * the request body takes precedence.
 */
function ensureDefaultVersionStatus(ctx: RequestContext, versionOptions: { versionId: string } | undefined): void {
  const existingRaw = ctx.get(MASTRA_VERSIONS_KEY) as VersionOverrides | undefined;
  // Don't overwrite an explicit defaultStatus from the body
  if (existingRaw?.defaultStatus) return;

  const inferredStatus: 'draft' | 'published' = versionOptions ? 'draft' : 'published';
  const updated: VersionOverrides = { ...existingRaw, defaultStatus: inferredStatus };
  ctx.set(MASTRA_VERSIONS_KEY, updated);
}

function getIsStudioFromContext(requestContext: RequestContext): boolean {
  return requestContext.get(MASTRA_IS_STUDIO_KEY) === true;
}

function toStoredModelList(
  modelList: NonNullable<Awaited<ReturnType<Agent['getModelList']>>>,
): StorageModelListEntry[] {
  return modelList.map(model => ({
    id: model.id,
    ...getModelListEntryRef(model.model),
    enabled: model.enabled,
    maxRetries: model.maxRetries,
  }));
}

async function persistEditorOwnedModelList({
  mastra,
  agent,
  modelList,
  requestContext,
}: {
  mastra: Mastra;
  agent: Agent;
  modelList: NonNullable<Awaited<ReturnType<Agent['getModelList']>>>;
  requestContext: RequestContext;
}): Promise<boolean> {
  const editorConfig = agent.__getEditorConfig?.();
  if (!editorConfig || editorConfig.model !== true) return false;

  const editorAgent = mastra.getEditor?.()?.agent;
  const storage = mastra.getStorage?.();
  const agentsStore = await storage?.getStore('agents');
  if (!editorAgent || !agentsStore) {
    throw new HTTPException(500, { message: 'Editor and agent storage are required for Editor-owned model lists' });
  }

  const storedModelList = toStoredModelList(modelList);
  const storedAgent = await agentsStore.getById(agent.id);
  const scope = await getStoredResourceScope(mastra, requestContext);
  if (storedAgent) {
    assertStoredResourceScope(storedAgent, scope);
    assertWriteAccess({
      requestContext,
      resource: 'stored-agents',
      resourceId: agent.id,
      action: 'edit',
      record: storedAgent,
    });
    await editorAgent.update({ id: agent.id, modelList: storedModelList });
  } else {
    const authorId = getCallerAuthorId(requestContext) ?? undefined;
    await editorAgent.create({
      id: agent.id,
      name: agent.name,
      authorId,
      visibility: authorId ? 'private' : 'public',
      metadata: scopeStoredResourceMetadata(undefined, scope),
      modelList: storedModelList,
    } as StorageCreateAgentInput);
  }

  return true;
}

/**
 * Drop client-supplied authored-turn marks from every model-visible field of a
 * request body: `messages`, `context`, `resumeData` and `streamOptions.context`.
 * Approval, decline and resume routes forward these to the agent, so a client
 * must not be able to mark its own text as an application-written turn there.
 */
function stripClientAuthoredTurnMarksFromBody(body: object): void {
  const record = body as Record<string, unknown>;
  stripClientAuthoredTurnMarks(record.messages);
  stripClientAuthoredTurnMarks(record.context);
  stripClientAuthoredTurnMarks(record.resumeData);
  const streamOptions = record.streamOptions;
  if (streamOptions && typeof streamOptions === 'object' && !Array.isArray(streamOptions)) {
    stripClientAuthoredTurnMarks((streamOptions as Record<string, unknown>).context);
  }
}

/**
 * Run options a client may not set. `actor` and `scopes` come from server auth. Client `tools`
 * sent by UI frameworks break provider tool handling. `suggestNextPrompt` is a paid model call, so
 * server code decides it, and `onPromptSuggestion` is a server callback.
 */
const CLIENT_DENIED_RUN_OPTIONS = ['tools', 'actor', 'scopes', 'suggestNextPrompt', 'onPromptSuggestion'];

function normalizePublicExecutionOptions(
  options: Record<string, unknown> | undefined,
  serverRequestContext: RequestContext,
): Record<string, unknown> | undefined {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return undefined;

  const {
    actor: _actor,
    scopes: _scopes,
    suggestNextPrompt: _suggestNextPrompt,
    onPromptSuggestion: _onPromptSuggestion,
    requestContext,
    ...normalized
  } = options;
  stripClientCredentialHeaders(normalized);
  stripClientAuthoredTurnMarks(normalized.context);
  mergeBodyRequestContext(serverRequestContext, requestContext);
  return { ...normalized, requestContext: serverRequestContext };
}

async function authorizeAgentMemoryWrite({
  mastra,
  requestContext,
  memory,
  threadId,
  resourceId,
}: {
  mastra: any;
  requestContext: RequestContext;
  memory: MastraMemory;
  threadId: string;
  resourceId?: string;
}): Promise<void> {
  const branchState = await inspectVisibleMemoryThread(memory, threadId, { allowCreate: true });
  const thread = branchState.state === 'absent' ? null : await memory.getThreadById({ threadId });
  if (thread) {
    await authorizeThreadBranchTree({
      mastra,
      requestContext,
      memory,
      thread,
      effectiveResourceId: resourceId,
      permission: MastraFGAPermissions.MEMORY_WRITE,
    });
    return;
  }

  await enforceThreadAccess({
    mastra,
    requestContext,
    threadId,
    effectiveResourceId: resourceId,
    permission: MastraFGAPermissions.MEMORY_WRITE,
  });
}

function hasSuspendedToolCall(snapshot: Record<string, any>, toolCallId: string): boolean {
  const resumeTarget = snapshot.resumeLabels?.[toolCallId];
  const resumeStep = resumeTarget?.stepId ? snapshot.context?.[resumeTarget.stepId] : undefined;
  if (
    resumeStep?.status === 'suspended' &&
    (resumeStep.suspendPayload?.requireToolApproval ||
      resumeStep.suspendPayload?.toolCallSuspended ||
      resumeStep.suspendPayload?.toolCallId)
  ) {
    return true;
  }

  const visit = (value: unknown): boolean => {
    if (!value || typeof value !== 'object') return false;
    if (Array.isArray(value)) return value.some(visit);

    const record = value as Record<string, any>;
    const payload = record.suspendPayload;
    if (
      record.status === 'suspended' &&
      (payload?.requireToolApproval?.toolCallId === toolCallId || payload?.toolCallId === toolCallId)
    ) {
      return true;
    }
    return Object.values(record).some(visit);
  };

  return visit(snapshot.context);
}

/** A run-log entry that ends the run. An error *chunk* can precede the finish, so it does not count. */
const isRunTerminalEvent = (event: any): boolean => {
  if (event?.type === 'error') return true;
  const type = event?.type === 'chunk' ? event.data?.type : event?.type;
  return type === 'finish' || type === 'abort';
};

// Matches the snapshot wait of the durable resume path this check gates
// (RESUME_SNAPSHOT_WAIT_MS in @mastra/inngest), so the route is never the tighter bound.
const DURABLE_SNAPSHOT_WAIT_TIMEOUT_MS = 10_000;
// Same as RESUME_SNAPSHOT_POLL_INTERVAL_MS in @mastra/core/workflows, which older supported core versions don't export.
const DURABLE_SNAPSHOT_WAIT_INTERVAL_MS = 25;

function getDurableLoopWorkflowName(agent: Agent): string {
  return (agent as Partial<DurableAgentLike>).durableLoopWorkflowName ?? DurableStepIds.AGENTIC_LOOP;
}

/**
 * Whether the agent's runs execute on a durable engine and persist durable-loop snapshots:
 * legacy wrappers, or a native Agent whose execution engine is durable/evented. Structural
 * so agents from another `@mastra/core` copy are still recognized.
 */
function hasDurableExecution(agent: Agent): boolean {
  if (isDurableAgentLike(agent)) return true;
  const native = agent as unknown as { __hasDurableExecution?: () => boolean };
  return typeof native.__hasDurableExecution === 'function' && native.__hasDurableExecution();
}

function usesDurableEngine(agent: Agent): boolean | undefined {
  const native = agent as unknown as { __hasDurableExecution?: () => boolean };
  return typeof native.__hasDurableExecution === 'function' ? native.__hasDurableExecution() : undefined;
}

/** A forwarding proxy can expose the wrapped agent's hook without implementing it itself. */
function ownsRunStreamHook(agent: Agent): boolean {
  const key = '__subscribeToRunStream';
  const prototype: object | null = Object.getPrototypeOf(agent);
  return Object.hasOwn(agent, key) || (prototype !== null && key in prototype);
}

async function validateDurableToolCallAccess({
  mastra,
  agent,
  runId,
  toolCallId,
  requestContext,
  threadId,
  abortSignal,
}: {
  mastra: any;
  agent: Agent;
  runId: string;
  toolCallId?: string;
  requestContext: RequestContext;
  threadId?: string;
  abortSignal?: AbortSignal;
}): Promise<void> {
  if (!hasDurableExecution(agent)) return;

  const workflowsStore = await mastra.getStorage()?.getStore('workflows');
  if (!workflowsStore) {
    throw new HTTPException(403, { message: 'Access denied: durable run belongs to a different resource' });
  }
  const workflowName = getDurableLoopWorkflowName(agent);
  const contextResourceId = getContextResourceId(requestContext);

  // The approval chunk can reach the client before the suspended snapshot is persisted,
  // so wait (bounded) for storage to catch up before denying.
  const deadline = Date.now() + DURABLE_SNAPSHOT_WAIT_TIMEOUT_MS;
  while (true) {
    const workflowRun = await workflowsStore.getWorkflowRunById({ workflowName, runId });

    let snapshot = workflowRun?.snapshot as Record<string, any> | string | undefined;
    if (typeof snapshot === 'string') {
      try {
        snapshot = JSON.parse(snapshot) as Record<string, any>;
      } catch {
        snapshot = undefined;
      }
    }

    const input = snapshot?.context?.input;
    const persistedResourceIds = new Set(
      [
        workflowRun?.resourceId,
        input?.state?.resourceId,
        input?.messageListState?.memoryInfo?.resourceId,
        input?.requestContextEntries?.[MASTRA_RESOURCE_ID_KEY],
      ].filter((resourceId): resourceId is string => typeof resourceId === 'string' && resourceId.length > 0),
    );
    // No server-side identity means a privileged/service caller, matching validateRunOwnership.
    const [persistedResourceId] = persistedResourceIds;
    if (
      persistedResourceIds.size > 1 ||
      (contextResourceId && persistedResourceId && persistedResourceId !== contextResourceId)
    ) {
      throw new HTTPException(403, { message: 'Access denied: durable run belongs to a different resource' });
    }

    const ready =
      !!workflowRun &&
      !!snapshot &&
      snapshot.status === 'suspended' &&
      (toolCallId === undefined || hasSuspendedToolCall(snapshot, toolCallId));
    // An aborted parked run is final: pass it on after the ownership checks so the agent
    // refuses the resume with its aborted-run conflict instead of waiting out the deadline.
    const aborted = !!workflowRun && snapshot?.status === 'canceled';

    if (ready || aborted || Date.now() >= deadline || abortSignal?.aborted) {
      // A finished run's row is deleted, so a repeat approval cannot tell it apart from a
      // run that never existed. Neither is an ownership problem.
      if (!workflowRun) {
        throw new HTTPException(404, { message: 'Durable run not found or no longer suspended' });
      }

      const persistedThreadId = input?.state?.threadId ?? input?.messageListState?.memoryInfo?.threadId;
      if (threadId && persistedThreadId !== threadId) {
        throw new HTTPException(403, { message: 'Access denied: durable run belongs to a different thread' });
      }

      if ((!ready && !aborted) || input?.agentId !== agent.id) {
        throw new HTTPException(403, { message: 'Access denied: tool call is not suspended on this durable run' });
      }
      await validateRunOwnership({ resourceId: persistedResourceId }, contextResourceId, mastra, requestContext);
      return;
    }

    await new Promise(resolve => setTimeout(resolve, DURABLE_SNAPSHOT_WAIT_INTERVAL_MS));
  }
}

/**
 * Providers whose apiKeyEnvVar entries are aliases for the same credential (any one
 * suffices), rather than distinct required values (all needed — the default assumption).
 * Keep this list to cases with a confirmed alias relationship; see the "google" entry in
 * PROVIDER_OVERRIDES in packages/core/src/llm/model/gateways/models-dev.ts and #17343.
 */
const ALIASED_API_KEY_ENV_VAR_PROVIDERS = new Set(['google']);

// Duck-typed so the server keeps working with a @mastra/core that predates resumable streams on Agent.
type ResumableStreamsAgent = {
  hasResumableStreams?: () => boolean;
  __getStreamBus?: () => { pubsub: PubSub } | undefined;
  __getPublishedRunOwner?: (runId: string) => { resourceId?: string; threadId?: string } | undefined;
  __getRunOwner?: (runId: string) => { resourceId?: string; threadId?: string } | undefined;
  __getReplayOwner?: (runId: string) => Promise<{ resourceId?: string; threadId?: string } | undefined>;
  __getRunRecord?: (runId: string) => Promise<PlainRunRecord | undefined>;
  __abortRunAcknowledged?: (runId: string) => Promise<boolean>;
};

type PlainRunRecord = {
  resourceId?: string;
  threadId?: string;
  status: 'running' | 'suspended' | 'finished';
};

/**
 * The shared ownership record of a plain agent run, readable from any server
 * sharing the agent's record cache. Undefined when the run is unknown or
 * expired. Falls back to the owner of a run executing in this process on a
 * core without shared records. A record cache that cannot be read is a 503:
 * the caller is refused, never let through.
 */
async function getPlainRunRecord(agent: Agent, runId: string): Promise<PlainRunRecord | undefined> {
  const resumable = agent as unknown as ResumableStreamsAgent;
  if (typeof resumable.__getRunRecord === 'function') {
    try {
      return await resumable.__getRunRecord.call(agent, runId);
    } catch {
      throw new HTTPException(503, { message: 'Run ownership is temporarily unavailable' });
    }
  }
  const owner = resumable.__getPublishedRunOwner?.call(agent, runId);
  return owner ? { ...owner, status: 'running' } : undefined;
}

/** The caller must own the run and have `permission` on its thread. */
async function authorizeRunOwner({
  mastra,
  agent,
  owner,
  requestContext,
  permission,
}: {
  mastra: Mastra;
  agent: Agent<any, any, any, any>;
  owner: { resourceId?: string; threadId?: string };
  requestContext: RequestContext;
  permission: string;
}): Promise<void> {
  await validateRunOwnership(owner, getContextResourceId(requestContext), mastra, requestContext);
  if (!owner.threadId) return;
  const memory = await agent.getMemory({ requestContext });
  const thread = await memory?.getThreadById({ threadId: owner.threadId });
  await enforceThreadAccess({
    mastra,
    requestContext,
    threadId: owner.threadId,
    thread,
    effectiveResourceId: getContextResourceId(requestContext),
    permission,
  });
}

/**
 * Best-effort read of a run's shared record, but only once it finished. Never
 * throws: a record cache that cannot be read, an unknown run, or a run that is
 * still running or suspended all return undefined, so callers keep their
 * pre-change response instead of guessing `finished` or surfacing a new error.
 */
async function finishedRunRecord(agent: Agent, runId: string): Promise<PlainRunRecord | undefined> {
  let record: PlainRunRecord | undefined;
  try {
    record = await getPlainRunRecord(agent, runId);
  } catch {
    return undefined;
  }
  return record?.status === 'finished' ? record : undefined;
}

/**
 * The response for a run abort that stopped nothing, once the shared record
 * confirms the run has already finished and the caller owns it: an explicit
 * terminal marker so clients stop retrying an abort that cannot succeed.
 * Returns undefined when that evidence is unavailable, leaving the caller its
 * pre-change response. A caller that does not own the finished run is refused,
 * matching the active-run path.
 */
async function finishedAbortResponse({
  mastra,
  agent,
  runId,
  requestContext,
}: {
  mastra: Mastra;
  agent: Agent;
  runId: string;
  requestContext: RequestContext;
}): Promise<{ aborted: false; reason: 'finished' } | undefined> {
  const record = await finishedRunRecord(agent, runId);
  if (!record) return undefined;
  await authorizeRunOwner({
    mastra,
    agent,
    owner: record,
    requestContext,
    permission: MastraFGAPermissions.MEMORY_WRITE,
  });
  return { aborted: false, reason: 'finished' };
}

/** Whether the agent publishes its runs, so a closed HTTP reader can detach instead of aborting. */
function hasResumableStreams(agent: Agent): boolean {
  // Older Inngest wrappers inherit false from the plain Agent or lack this capability method.
  // Keep durable execution detached from HTTP cancellation across package-version mismatches.
  if (hasDurableExecution(agent)) return true;

  const resumable = agent as unknown as ResumableStreamsAgent;
  return typeof resumable.hasResumableStreams === 'function' && resumable.hasResumableStreams();
}

/** The bus a plain Agent with resumable streams publishes its runs on. */
function getAgentStreamPubSub(agent: Agent): PubSub | undefined {
  return (agent as unknown as ResumableStreamsAgent).__getStreamBus?.()?.pubsub;
}

/**
 * Checks if a provider has its required API key environment variable(s) configured.
 * Handles provider IDs with suffixes (e.g., "openai.chat" -> "openai").
 * Also handles custom gateway providers that are stored with gateway prefix (e.g., "acme/acme-openai").
 * @param providerId - The provider identifier (may include a suffix like ".chat" or be from a custom gateway)
 * @param customProviders - Optional record of custom gateway providers to check
 * @returns true if all required environment variables are set (or, for aliased providers, if any one is set), false otherwise
 */

export function isProviderConnected(providerId: string, customProviders?: Record<string, ProviderConfig>): boolean {
  // Vertex AI is a distinct provider from Google AI Studio and must not be collapsed to the
  // "google" registry entry below (e.g. "google.vertex.chat", "google.vertex.anthropic.chat",
  // or the bare docs-sidebar id "google-vertex"). Vertex has no registry entry of its own
  // (provider-registry.json is machine-generated from gateway APIs, so a hand-authored Vertex
  // entry there would be overwritten on the next regeneration).
  //
  // @ai-sdk/google-vertex's createVertex() calls loadSetting() for both project and location,
  // which throws unconditionally when the env var is absent (no default) — see
  // GOOGLE_VERTEX_PROJECT/GOOGLE_VERTEX_LOCATION in @ai-sdk/google-vertex's
  // google-vertex-provider.ts. Both are therefore hard requirements we can check directly.
  // GOOGLE_APPLICATION_CREDENTIALS is deliberately NOT required here: it's only one of several
  // ways Application Default Credentials can be supplied (gcloud CLI login, GCE/Cloud Run
  // metadata server also work with no env var at all), so requiring it would produce new false
  // negatives for anyone authenticated through one of those other paths.
  if (providerId === 'google-vertex' || providerId.startsWith('google.vertex')) {
    return !!(process.env.GOOGLE_VERTEX_PROJECT && process.env.GOOGLE_VERTEX_LOCATION);
  }

  // Clean provider ID (e.g., "openai.chat" -> "openai")
  const cleanId = providerId.includes('.') ? providerId.split('.')[0]! : providerId;

  // First, try direct lookup in static registry
  let provider: ProviderConfig | undefined = PROVIDER_REGISTRY[cleanId as keyof typeof PROVIDER_REGISTRY];

  // If not found, check custom providers
  if (!provider && customProviders) {
    provider = customProviders[cleanId];
  }

  // If not found and doesn't contain a slash, check if it exists with a gateway prefix
  // This handles custom gateway providers stored as "gateway/provider" in the registry
  if (!provider && !cleanId.includes('/')) {
    // Search for a provider ID that matches the pattern "*/cleanId"
    const registryKeys = Object.keys(PROVIDER_REGISTRY);
    const matchingKey = registryKeys.find(key => {
      // Check if the key matches the pattern "gateway/providerId"
      const parts = key.split('/');
      return parts.length === 2 && parts[1] === cleanId;
    });

    if (matchingKey) {
      provider = PROVIDER_REGISTRY[matchingKey as keyof typeof PROVIDER_REGISTRY];
    }

    if (!provider && customProviders) {
      const customMatchingKey = Object.keys(customProviders).find(key => {
        const parts = key.split('/');
        return parts.length === 2 && parts[1] === cleanId;
      });
      if (customMatchingKey) {
        provider = customProviders[customMatchingKey];
      }
    }
  }

  if (!provider) return false;

  const envVars = Array.isArray(provider.apiKeyEnvVar) ? provider.apiKeyEnvVar : [provider.apiKeyEnvVar];

  // Most providers with multiple apiKeyEnvVar entries need every one of them (e.g. Netlify's
  // NETLIFY_TOKEN + NETLIFY_SITE_ID are two distinct required values, checked separately by
  // NetlifyGateway.getApiKey — see packages/core/src/llm/model/gateways/netlify.ts). Google is a
  // deliberate exception: GOOGLE_API_KEY and GOOGLE_GENERATIVE_AI_API_KEY are aliases for the same
  // credential (see the "google" entry in PROVIDER_OVERRIDES in
  // packages/core/src/llm/model/gateways/models-dev.ts, and #17343), so only one needs to be set.
  if (ALIASED_API_KEY_ENV_VAR_PROVIDERS.has(cleanId)) {
    return envVars.some(envVar => !!process.env[envVar]);
  }
  return envVars.every(envVar => !!process.env[envVar]);
}

export interface SerializedProcessor {
  id: string;
  name?: string;
}

export interface SerializedSkill {
  name: string;
  description: string;
  license?: string;
  path: string;
}

export interface SerializedTool {
  id: string;
  title?: string;
  description?: string;
  inputSchema?: string;
  outputSchema?: string;
  requestContextSchema?: string;
  requireApproval?: boolean;
}

interface SerializedToolInput {
  id?: string;
  description?: string;
  inputSchema?: { jsonSchema?: unknown } | unknown;
  outputSchema?: { jsonSchema?: unknown } | unknown;
  requestContextSchema?: { jsonSchema?: unknown } | unknown;
}

function resolveLazySchema(schema: unknown): unknown {
  if (typeof schema === 'function' && !('~standard' in schema)) {
    return resolveLazySchema(schema());
  }
  return schema;
}

function schemaToJsonSchema(schema: PublicSchema<unknown> | undefined) {
  if (!schema) {
    return undefined;
  }

  return standardSchemaToJSONSchema(toStandardSchema(schema), { target: 'draft-2020-12' });
}

export interface SerializedWorkflow {
  name: string;
  steps?: Record<string, { id: string; description?: string }>;
}

export interface SerializedAgent {
  name: string;
  description?: string;
  metadata?: Record<string, unknown>;
  instructions?: SystemMessage;
  tools: Record<string, SerializedTool>;
  agents: Record<string, SerializedAgentDefinition>;
  workflows: Record<string, SerializedWorkflow>;
  skills: SerializedSkill[];
  workspaceTools: string[];
  /** Browser tool names available to this agent (if browser is configured) */
  browserTools: string[];
  /**
   * Whether the agent has any browser provider — agent-level SDK browser or
   * workspace-level CLI browser. Gates the Studio browser viewer.
   */
  hasBrowser: boolean;
  /** ID of the agent's workspace (if configured) */
  workspaceId?: string;
  inputProcessors: SerializedProcessor[];
  outputProcessors: SerializedProcessor[];
  provider?: string;
  modelId?: string;
  modelVersion?: string;
  supportsMemory?: boolean;
  /** False when the model list comes from a function and cannot be reordered or edited */
  modelListEditable?: boolean;
  modelList?: Array<
    Omit<AgentModelManagerConfig, 'model'> & {
      model: {
        modelId: string;
        provider: string;
        modelVersion: string;
      };
    }
  >;
  // We can't use the true types here because they are not serializable
  defaultOptions?: Record<string, unknown>;
  defaultGenerateOptionsLegacy?: Record<string, unknown>;
  defaultStreamOptionsLegacy?: Record<string, unknown>;
  /** Serialized JSON schema for request context validation */
  requestContextSchema?: string;

  source?: 'code' | 'stored' | 'fs';
  status?: 'draft' | 'published' | 'archived';
  activeVersionId?: string;
  hasDraft?: boolean;
  editor?: AgentEditorConfig;
}

export interface SerializedAgentWithId extends SerializedAgent {
  id: string;
}

/**
 * Custom gateways that route to several providers must stay in the reference, or
 * `provider/modelId` re-resolves through the default gateway. Such models are reported as
 * `provider: <gatewayId>` and `modelId: <provider>/<model>`.
 */
function getGatewayQualifiedModelRef(model: unknown): { provider: string; modelId: string } | undefined {
  if (
    model instanceof ModelRouterLanguageModel &&
    model.gatewayId !== 'models.dev' &&
    model.gatewayId !== model.provider
  ) {
    return { provider: model.gatewayId, modelId: `${model.provider}/${model.modelId}` };
  }
  return undefined;
}

function getModelListEntryRef(model: NonNullable<Awaited<ReturnType<Agent['getModelList']>>>[number]['model']): {
  provider: string;
  modelId: string;
} {
  return getGatewayQualifiedModelRef(model) ?? { provider: model.provider, modelId: model.modelId };
}

function getAgentModelRef(agentModel: Agent['model'], llm: Awaited<ReturnType<Agent['getLLM']>> | undefined) {
  if (typeof agentModel === 'string') {
    const { provider, modelId } = parseModelString(agentModel);
    return { provider: provider ?? llm?.getProvider(), modelId };
  }
  return getGatewayQualifiedModelRef(llm?.getModel()) ?? { provider: llm?.getProvider(), modelId: llm?.getModelId() };
}

export async function getSerializedAgentTools(
  tools: Record<string, SerializedToolInput | object>,
  partial: boolean = false,
): Promise<Record<string, SerializedTool>> {
  return Object.entries(tools || {}).reduce<Record<string, SerializedTool>>((acc, [key, tool]) => {
    const toolId = 'id' in tool && typeof tool.id === 'string' && tool.id.length > 0 ? tool.id : `tool-${key}`;

    let inputSchemaForReturn: string | undefined = undefined;
    let outputSchemaForReturn: string | undefined = undefined;
    let requestContextSchemaForReturn: string | undefined = undefined;

    // Only process schemas if not in partial mode
    if (!partial) {
      try {
        const inputSchema = schemaToJsonSchema(
          resolveLazySchema('inputSchema' in tool ? tool.inputSchema : undefined) as PublicSchema<unknown> | undefined,
        );
        if (inputSchema !== undefined) {
          inputSchemaForReturn = stringify(stripInjectedToolOverrideFields(inputSchema));
        }

        const outputSchema = schemaToJsonSchema(
          resolveLazySchema('outputSchema' in tool ? tool.outputSchema : undefined) as
            | PublicSchema<unknown>
            | undefined,
        );
        if (outputSchema !== undefined) {
          outputSchemaForReturn = stringify(outputSchema);
        }

        const requestContextSchema = schemaToJsonSchema(
          resolveLazySchema('requestContextSchema' in tool ? tool.requestContextSchema : undefined) as
            | PublicSchema<unknown>
            | undefined,
        );
        if (requestContextSchema !== undefined) {
          requestContextSchemaForReturn = stringify(requestContextSchema);
        }
      } catch (error) {
        console.error(`Error getting serialized tool`, {
          toolId,
          error,
        });
      }
    }

    acc[key] = {
      ...tool,
      id: toolId,
      inputSchema: inputSchemaForReturn,
      outputSchema: outputSchemaForReturn,
      requestContextSchema: requestContextSchemaForReturn,
    };
    return acc;
  }, {});
}

export function getSerializedProcessors(
  processors: (InputProcessor | OutputProcessor | InputProcessorOrWorkflow | OutputProcessorOrWorkflow)[],
): SerializedProcessor[] {
  return processors.map(processor => {
    // Processors are class instances or objects with a name property
    // Use the name property if available, otherwise fall back to constructor name
    return {
      id: processor.id,
      name: processor.name || processor.constructor.name,
    };
  });
}

/**
 * Extract skills from an agent (both inline and workspace skills).
 * Uses agent.listSkills() which merges agent-level and workspace-level skills.
 */
export async function getSerializedSkillsFromAgent(
  agent: Agent,
  requestContext?: RequestContext,
): Promise<SerializedSkill[]> {
  try {
    const skillsList = await agent.listSkills({ requestContext });
    return skillsList.map(skill => ({
      name: skill.name,
      description: skill.description,
      license: skill.license,
      path: skill.path,
    }));
  } catch {
    return [];
  }
}

/**
 * Get the list of available workspace tools for an agent.
 *
 * Tries to use core's `createWorkspaceTools` for an accurate tool list that
 * respects runtime availability (e.g. `@ast-grep/napi` for ast_edit).
 * Falls back to inlined config-based logic for older core versions that don't
 * export `createWorkspaceTools`.
 */
export async function getWorkspaceToolsFromAgent(agent: Agent, requestContext?: RequestContext): Promise<string[]> {
  try {
    const workspace = await agent.getWorkspace({ requestContext });
    if (!workspace) {
      return [];
    }

    // Try core's createWorkspaceTools — it checks runtime dep availability
    try {
      const mod = await import('@mastra/core/workspace');
      if (typeof mod.createWorkspaceTools === 'function') {
        return Object.keys(await mod.createWorkspaceTools(workspace));
      }
    } catch {
      // Older core version without workspace module — fall through
    }

    // Fallback: inlined logic for older core versions.
    // Does not include AST_EDIT — only available via createWorkspaceTools above.
    const tools: string[] = [];
    const isReadOnly = workspace.filesystem?.readOnly ?? false;
    const toolsConfig = workspace.getToolsConfig();

    // Build context for dynamic config resolution
    const configContext = {
      workspace,
      requestContext: requestContext ? Object.fromEntries(requestContext.entries()) : {},
    };

    // Helper to check if a tool is enabled
    const isEnabled = async (toolName: WorkspaceToolName) => {
      return (await resolveToolConfig(toolsConfig, toolName, configContext)).enabled;
    };

    // Filesystem tools
    if (workspace.filesystem) {
      // Read tools
      if (await isEnabled(WORKSPACE_TOOLS.FILESYSTEM.READ_FILE)) {
        tools.push(WORKSPACE_TOOLS.FILESYSTEM.READ_FILE);
      }
      if (await isEnabled(WORKSPACE_TOOLS.FILESYSTEM.LIST_FILES)) {
        tools.push(WORKSPACE_TOOLS.FILESYSTEM.LIST_FILES);
      }
      if (await isEnabled(WORKSPACE_TOOLS.FILESYSTEM.FILE_STAT)) {
        tools.push(WORKSPACE_TOOLS.FILESYSTEM.FILE_STAT);
      }

      // Write tools only if not readonly
      if (!isReadOnly) {
        if (await isEnabled(WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE)) {
          tools.push(WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE);
        }
        if (await isEnabled(WORKSPACE_TOOLS.FILESYSTEM.EDIT_FILE)) {
          tools.push(WORKSPACE_TOOLS.FILESYSTEM.EDIT_FILE);
        }
        if (await isEnabled(WORKSPACE_TOOLS.FILESYSTEM.DELETE)) {
          tools.push(WORKSPACE_TOOLS.FILESYSTEM.DELETE);
        }
        if (await isEnabled(WORKSPACE_TOOLS.FILESYSTEM.MKDIR)) {
          tools.push(WORKSPACE_TOOLS.FILESYSTEM.MKDIR);
        }
      }

      // Grep tool (filesystem-based, not BM25/vector)
      if (await isEnabled(WORKSPACE_TOOLS.FILESYSTEM.GREP)) {
        tools.push(WORKSPACE_TOOLS.FILESYSTEM.GREP);
      }
    }

    // Search tools (available if BM25 or vector search is enabled)
    if (workspace.canBM25 || workspace.canVector) {
      if (await isEnabled(WORKSPACE_TOOLS.SEARCH.SEARCH)) {
        tools.push(WORKSPACE_TOOLS.SEARCH.SEARCH);
      }
      if (!isReadOnly && (await isEnabled(WORKSPACE_TOOLS.SEARCH.INDEX))) {
        tools.push(WORKSPACE_TOOLS.SEARCH.INDEX);
      }
    }

    // Sandbox tools
    if (workspace.sandbox) {
      if (workspace.sandbox.executeCommand && (await isEnabled(WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND))) {
        tools.push(WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND);
      }
    }

    return tools;
  } catch {
    return [];
  }
}

/**
 * Get the list of browser tool names for an agent.
 * Returns the tool names from the agent's browser provider if configured.
 */
export function getBrowserToolsFromAgent(agent: Agent, onError?: (error: unknown) => void): string[] {
  try {
    const browser = agent.browser;
    if (!browser) {
      return [];
    }
    return Object.keys(browser.getTools());
  } catch (error) {
    onError?.(error);
    return [];
  }
}

function createBrowserToolsErrorLogger(
  logger: ReturnType<Context['mastra']['getLogger']>,
  agentId: string,
): (error: unknown) => void {
  return error => logger.warn('Failed to get browser tools for agent', { agentId, error });
}

interface SerializedAgentDefinition {
  id: string;
  name: string;
}

async function getSerializedAgentDefinition({
  agent,
  requestContext,
  logger,
}: {
  agent: Agent;
  requestContext: RequestContext;
  logger?: ReturnType<Context['mastra']['getLogger']>;
}): Promise<Record<string, SerializedAgentDefinition>> {
  let serializedAgentAgents: Record<string, SerializedAgentDefinition> = {};

  if ('listAgents' in agent) {
    try {
      const agents = await agent.listAgents({ requestContext });
      serializedAgentAgents = Object.entries(agents || {}).reduce<Record<string, SerializedAgentDefinition>>(
        (acc, [key, agent]) => {
          acc[key] = { id: agent.id, name: agent.name ?? key };
          return acc;
        },
        {},
      );
    } catch (error) {
      logger?.warn('Error getting sub-agents for agent', { agentName: agent.name, error });
    }
  }
  return serializedAgentAgents;
}

/**
 * An agent's default run options as clients see them. `suggestNextPrompt` can hold a model config
 * with its API key, and clients can't set it anyway.
 */
function servedDefaultOptions(defaultOptions: Awaited<ReturnType<Agent['getDefaultOptions']>> | undefined) {
  if (!defaultOptions) return undefined;
  const { suggestNextPrompt: _suggestNextPrompt, ...served } = defaultOptions;
  return served;
}

async function formatAgentList({
  id,
  mastra,
  agent,
  requestContext,
  partial = false,
}: {
  id: string;
  mastra: Context['mastra'];
  agent: Agent;
  requestContext: RequestContext;
  partial?: boolean;
}): Promise<SerializedAgentWithId> {
  const logger = mastra.getLogger();

  const description = agent.getDescription();

  // Per-agent dynamic getters can throw (e.g. when their callbacks destructure
  // fields from `requestContext` that aren't present under the active preset).
  // Wrap each independent getter so a single failure doesn't abort the whole
  // serialization — the agent will still be listed with safe defaults, and the
  // failure is logged so the user can see what went wrong in `mastra dev`.
  let metadata: Record<string, unknown> | undefined;
  if (typeof agent.getMetadata === 'function') {
    try {
      metadata = await agent.getMetadata({ requestContext });
    } catch (error) {
      logger.warn(`Failed to get metadata for agent ${agent.name}`, { error });
    }
  }

  let instructions: SystemMessage | undefined;
  try {
    instructions = await agent.getInstructions({ requestContext });
  } catch (error) {
    logger.warn('Error getting instructions for agent', { agentName: agent.name, error });
  }

  let tools: Record<string, SerializedToolInput | object> = {};
  try {
    tools = await agent.listTools({ requestContext });
  } catch (error) {
    logger.warn('Error listing tools for agent', { agentName: agent.name, error });
  }

  let llm: Awaited<ReturnType<Agent['getLLM']>> | undefined;
  try {
    llm = await agent.getLLM({ requestContext });
  } catch (error) {
    logger.warn('Error getting LLM for agent', { agentName: agent.name, error });
  }

  let defaultGenerateOptionsLegacy: Awaited<ReturnType<Agent['getDefaultGenerateOptionsLegacy']>> | undefined;
  try {
    defaultGenerateOptionsLegacy = await agent.getDefaultGenerateOptionsLegacy({ requestContext });
  } catch (error) {
    logger.warn('Error getting default generate options for agent', { agentName: agent.name, error });
  }

  let defaultStreamOptionsLegacy: Awaited<ReturnType<Agent['getDefaultStreamOptionsLegacy']>> | undefined;
  try {
    defaultStreamOptionsLegacy = await agent.getDefaultStreamOptionsLegacy({ requestContext });
  } catch (error) {
    logger.warn('Error getting default stream options for agent', { agentName: agent.name, error });
  }

  let defaultOptions: Awaited<ReturnType<Agent['getDefaultOptions']>> | undefined;
  try {
    defaultOptions = await agent.getDefaultOptions({ requestContext });
  } catch (error) {
    logger.warn('Error getting default options for agent', { agentName: agent.name, error });
  }

  const serializedAgentTools = await getSerializedAgentTools(tools, partial);

  let serializedAgentWorkflows: Record<
    string,
    { name: string; steps?: Record<string, { id: string; description?: string }> }
  > = {};

  if ('listWorkflows' in agent) {
    try {
      const workflows = await agent.listWorkflows({ requestContext });
      serializedAgentWorkflows = Object.entries(workflows || {}).reduce<
        Record<string, { name: string; steps?: Record<string, { id: string; description?: string }> }>
      >((acc, [key, workflow]) => {
        return {
          ...acc,
          [key]: {
            name: workflow.name || 'Unnamed workflow',
          },
        };
      }, {});
    } catch (error) {
      logger.error('Error getting workflows for agent', { agentName: agent.name, error });
    }
  }

  const serializedAgentAgents = await getSerializedAgentDefinition({ agent, requestContext, logger });

  // Get and serialize only user-configured processors (excludes memory-derived processors)
  // This ensures the UI only shows processors explicitly configured by the user
  let serializedInputProcessors: ReturnType<typeof getSerializedProcessors> = [];
  let serializedOutputProcessors: ReturnType<typeof getSerializedProcessors> = [];
  try {
    const configuredProcessorWorkflows = await agent.getConfiguredProcessorWorkflows();
    const inputProcessorWorkflows = configuredProcessorWorkflows.filter(w => w.id.endsWith('-input-processor'));
    const outputProcessorWorkflows = configuredProcessorWorkflows.filter(w => w.id.endsWith('-output-processor'));
    serializedInputProcessors = getSerializedProcessors(inputProcessorWorkflows);
    serializedOutputProcessors = getSerializedProcessors(outputProcessorWorkflows);
  } catch (error) {
    logger.error('Error getting configured processors for agent', { agentName: agent.name, error });
  }

  // Extract skills, workspace tools, and workspaceId from agent's workspace
  const serializedSkills = await getSerializedSkillsFromAgent(agent, requestContext);
  const workspaceTools = await getWorkspaceToolsFromAgent(agent, requestContext);
  const browserTools = getBrowserToolsFromAgent(agent, createBrowserToolsErrorLogger(logger, agent.id));

  // Get workspaceId if agent has a workspace
  let workspaceId: string | undefined;
  let workspaceBrowser = false;
  try {
    const workspace = await agent.getWorkspace({ requestContext });
    workspaceId = workspace?.id;
    workspaceBrowser = Boolean(workspace?.browser);
  } catch {
    // Agent doesn't have a workspace or can't access it
  }
  const hasBrowser = browserTools.length > 0 || workspaceBrowser;

  const model = llm?.getModel();
  const supportsMemory =
    typeof (agent as Agent & { supportsMemory?: () => boolean }).supportsMemory === 'function'
      ? (agent as Agent & { supportsMemory: () => boolean }).supportsMemory()
      : true;

  let models: Awaited<ReturnType<Agent['getModelList']>> | undefined;
  try {
    models = await agent.getModelList(requestContext);
  } catch (error) {
    logger.warn('Error getting model list for agent', { agentName: agent.name, error });
  }
  const modelList = models?.map(md => ({
    ...md,
    model: {
      ...getModelListEntryRef(md.model),
      modelVersion: md.model.specificationVersion,
    },
  }));

  // Serialize requestContextSchema if present
  let serializedRequestContextSchema: string | undefined;
  if (agent.requestContextSchema) {
    try {
      serializedRequestContextSchema = stringify(zodToJsonSchema(agent.requestContextSchema));
    } catch (error) {
      logger.error('Error serializing requestContextSchema for agent', { agentName: agent.name, error });
    }
  }

  return {
    id: agent.id || id,
    name: agent.name,
    description,
    metadata,
    instructions,
    agents: serializedAgentAgents,
    tools: serializedAgentTools,
    workflows: serializedAgentWorkflows,
    skills: serializedSkills,
    workspaceTools,
    browserTools,
    hasBrowser,
    workspaceId,
    inputProcessors: serializedInputProcessors,
    outputProcessors: serializedOutputProcessors,
    ...getAgentModelRef(agent.model, llm),
    modelVersion: model?.specificationVersion,
    supportsMemory,
    defaultOptions: servedDefaultOptions(defaultOptions),
    modelList,
    modelListEditable: modelList ? typeof agent.model !== 'function' : undefined,
    defaultGenerateOptionsLegacy,
    defaultStreamOptionsLegacy,
    requestContextSchema: serializedRequestContextSchema,
    source: (agent as any).source ?? 'code',
    editor: agent.__getEditorConfig?.(),
    ...(agent.toRawConfig()?.status
      ? { status: agent.toRawConfig()!.status as 'draft' | 'published' | 'archived' }
      : {}),
    ...(agent.toRawConfig()?.activeVersionId
      ? { activeVersionId: agent.toRawConfig()!.activeVersionId as string }
      : {}),
    hasDraft: !!(
      agent.toRawConfig()?.resolvedVersionId &&
      agent.toRawConfig()?.activeVersionId &&
      agent.toRawConfig()!.resolvedVersionId !== agent.toRawConfig()!.activeVersionId
    ),
  };
}

export function extractVersionOptions(
  requestContext?: RequestContext,
  bodyRequestContext?: Record<string, unknown>,
): { versionId: string } | undefined {
  // First check the server-populated RequestContext (e.g. from auth middleware)
  const agentVersionId = requestContext?.get('agentVersionId');
  if (typeof agentVersionId === 'string' && agentVersionId) {
    return { versionId: agentVersionId };
  }
  // Fall back to body requestContext — the client may send agentVersionId there
  // (e.g. the playground editor sends it so the correct stored version is loaded)
  const bodyVersionId = bodyRequestContext?.agentVersionId;
  if (typeof bodyVersionId === 'string' && bodyVersionId) {
    return { versionId: bodyVersionId };
  }
  return undefined;
}

/**
 * Resolves an agent by id: code-defined agents first (with stored overrides applied), then sub-agents, then stored
 * agents. Stored agents are owner/visibility scoped like `/stored/agents`: a caller without `access` to a private
 * stored agent gets the same 404 as for a missing agent. Code agents are visible to every caller.
 *
 * `requestContext` is required: without the caller's context there is no one to check, so a missing one fails closed.
 */
export async function getAgentFromSystem({
  mastra,
  agentId,
  versionOptions,
  requestContext,
  access = 'execute',
}: {
  mastra: Context['mastra'];
  agentId: string;
  versionOptions?: { status?: 'draft' | 'published' } | { versionId: string };
  requestContext: RequestContext;
  /** `read` for routes that only describe the agent; `execute` (default) for anything that runs or changes it. */
  access?: 'read' | 'execute';
}): Promise<Agent> {
  const logger = mastra.getLogger();

  if (!agentId) {
    throw new HTTPException(400, { message: 'Agent ID is required' });
  }

  let agent: Agent | null | undefined;

  try {
    agent = mastra.getAgentById(agentId);
  } catch (error) {
    logger.debug('Error getting agent from mastra, searching agents for agent', error);
  }

  if (!agent) {
    logger.debug('Agent not found, looking through sub-agents', { agentId });
    const agents = mastra.listAgents();
    if (Object.keys(agents || {}).length) {
      for (const [_, ag] of Object.entries(agents)) {
        try {
          const subAgents = await ag.listAgents();

          const subAgent = subAgents[agentId];
          if (subAgent instanceof Agent) {
            agent = subAgent;
            break;
          }
        } catch (error) {
          logger.debug('Error getting agent from agent', error);
        }
      }
    }
  }

  // If a code-defined agent was found, apply stored config overrides (if any)
  if (agent && mastra.getEditor) {
    try {
      const editorAgent = mastra.getEditor()?.agent;
      if (editorAgent) {
        agent = await editorAgent.applyStoredOverrides(
          agent,
          versionOptions ?? { status: 'published' },
          requestContext,
        );
      }
    } catch (error) {
      logger.debug('Error applying stored overrides to code agent', error);
    }
  }

  // If still not found, try to get stored agent
  let fromStore = false;
  if (!agent) {
    logger.debug('Agent not found in code-defined agents, looking in stored agents', { agentId });
    try {
      agent = (await mastra.getEditor()?.agent.getById(agentId, versionOptions)) ?? null;
      fromStore = !!agent;
    } catch (error) {
      logger.debug('Error getting stored agent', error);
    }
  }

  if (!agent) {
    throw new HTTPException(404, { message: `Agent with id ${agentId} not found` });
  }

  assertStoredAgentAccess({ agent, agentId, requestContext, access, fromStore });

  return agent;
}

/**
 * Swapping or resetting a stored agent's in-memory model changes it for every caller, so it needs the same edit access
 * as `PATCH /stored/agents/:id`; public visibility only grants execute. Code agents are not owner-scoped.
 */
function assertStoredAgentEditAccess(agent: Agent, agentId: string, requestContext: RequestContext): void {
  if (agent.source !== 'stored') return;
  assertWriteAccess({
    requestContext,
    resource: 'stored-agents',
    resourceId: agentId,
    action: 'edit',
    record: (agent.toRawConfig() ?? {}) as OwnedRecord,
  });
}

async function getAgentForModelListMutation({
  mastra,
  agentId,
  requestContext,
}: {
  mastra: Context['mastra'];
  agentId: string;
  requestContext: RequestContext;
}): Promise<Agent> {
  const publishedAgent = await getAgentFromSystem({
    mastra,
    agentId,
    requestContext,
    versionOptions: { status: 'published' },
  });

  const editorConfig = publishedAgent.__getEditorConfig?.();
  if (editorConfig === false || editorConfig?.model !== true) {
    return publishedAgent;
  }

  const callerPermissions = requestContext.get(MASTRA_USER_PERMISSIONS_KEY);
  if (
    Array.isArray(callerPermissions) &&
    !callerPermissions.some(permission =>
      typeof permission === 'string' ? matchesPermission(permission, 'stored-agents:write') : false,
    )
  ) {
    throw new HTTPException(403, { message: 'Missing required permission: stored-agents:write' });
  }

  const agentsStore = await mastra.getStorage?.()?.getStore('agents');
  const storedAgent = await agentsStore?.getById(agentId);
  if (storedAgent) {
    assertStoredResourceScope(storedAgent, await getStoredResourceScope(mastra, requestContext));
    assertWriteAccess({
      requestContext,
      resource: 'stored-agents',
      resourceId: agentId,
      action: 'edit',
      record: storedAgent,
    });
  }

  const draftAgent = await getAgentFromSystem({
    mastra,
    agentId,
    requestContext,
    versionOptions: { status: 'draft' },
  });
  return draftAgent === publishedAgent ? draftAgent.__fork() : draftAgent;
}

async function formatAgent({
  mastra,
  agent,
  requestContext,
  isStudio,
}: {
  mastra: Context['mastra'];
  agent: Agent;
  requestContext: RequestContext;
  isStudio: boolean;
}): Promise<SerializedAgent> {
  const logger = mastra.getLogger();
  const description = agent.getDescription();

  // Per-agent dynamic getters can throw when their callbacks depend on request
  // context that isn't present for a plain metadata read (e.g. a dynamic model
  // resolver that requires a session). Mirror formatAgentList: wrap each
  // independent getter so one failure doesn't turn the whole detail request
  // into a 500 — the unresolved fields are simply omitted and the failure logged.
  let metadata: Record<string, unknown> | undefined;
  if (typeof agent.getMetadata === 'function') {
    try {
      metadata = await agent.getMetadata({ requestContext });
    } catch (error) {
      logger.warn(`Failed to get metadata for agent ${agent.name}`, { error });
    }
  }

  let tools: Record<string, SerializedToolInput | object> = {};
  try {
    tools = await agent.listTools({ requestContext });
  } catch (error) {
    logger.warn('Error listing tools for agent', { agentName: agent.name, error });
  }
  const serializedAgentTools = await getSerializedAgentTools(tools);

  let serializedAgentWorkflows: Record<
    string,
    { name: string; steps: Record<string, { id: string; description?: string }> }
  > = {};

  if ('listWorkflows' in agent) {
    try {
      const workflows = await agent.listWorkflows({ requestContext });

      serializedAgentWorkflows = Object.entries(workflows || {}).reduce<
        Record<string, { name: string; steps: Record<string, { id: string; description?: string }> }>
      >((acc, [key, workflow]) => {
        return {
          ...acc,
          [key]: {
            name: workflow.name || 'Unnamed workflow',
            steps: Object.entries(workflow.steps).reduce<Record<string, { id: string; description?: string }>>(
              (acc, [key, step]) => {
                return {
                  ...acc,
                  [key]: {
                    id: step.id,
                    description: step.description,
                  },
                };
              },
              {},
            ),
          },
        };
      }, {});
    } catch (error) {
      logger.error('Error getting workflows for agent', { agentName: agent.name, error });
    }
  }

  const instructionsRequestContext = isStudio
    ? new Proxy(requestContext, {
        get(target, prop) {
          if (prop === 'get') {
            return function (key: string) {
              const value = target.get(key);
              return value ?? `<${key}>`;
            };
          }
          return Reflect.get(target, prop);
        },
      })
    : requestContext;

  let instructions: SystemMessage | undefined;
  try {
    instructions = await agent.getInstructions({ requestContext: instructionsRequestContext });
  } catch (error) {
    logger.warn('Error getting instructions for agent', { agentName: agent.name, error });
  }

  let llm: Awaited<ReturnType<Agent['getLLM']>> | undefined;
  try {
    llm = await agent.getLLM({ requestContext });
  } catch (error) {
    logger.warn('Error getting LLM for agent', { agentName: agent.name, error });
  }

  let defaultGenerateOptionsLegacy: Awaited<ReturnType<Agent['getDefaultGenerateOptionsLegacy']>> | undefined;
  try {
    defaultGenerateOptionsLegacy = await agent.getDefaultGenerateOptionsLegacy({ requestContext });
  } catch (error) {
    logger.warn('Error getting default generate options for agent', { agentName: agent.name, error });
  }

  let defaultStreamOptionsLegacy: Awaited<ReturnType<Agent['getDefaultStreamOptionsLegacy']>> | undefined;
  try {
    defaultStreamOptionsLegacy = await agent.getDefaultStreamOptionsLegacy({ requestContext });
  } catch (error) {
    logger.warn('Error getting default stream options for agent', { agentName: agent.name, error });
  }

  let defaultOptions: Awaited<ReturnType<Agent['getDefaultOptions']>> | undefined;
  try {
    defaultOptions = await agent.getDefaultOptions({ requestContext });
  } catch (error) {
    logger.warn('Error getting default options for agent', { agentName: agent.name, error });
  }

  const model = llm?.getModel();
  const supportsMemory =
    typeof (agent as Agent & { supportsMemory?: () => boolean }).supportsMemory === 'function'
      ? (agent as Agent & { supportsMemory: () => boolean }).supportsMemory()
      : true;

  let models: Awaited<ReturnType<Agent['getModelList']>> | undefined;
  try {
    models = await agent.getModelList(requestContext);
  } catch (error) {
    logger.warn('Error getting model list for agent', { agentName: agent.name, error });
  }
  const modelList = models?.map(md => ({
    ...md,
    model: {
      ...getModelListEntryRef(md.model),
      modelVersion: md.model.specificationVersion,
    },
  }));

  const serializedAgentAgents = await getSerializedAgentDefinition({ agent, requestContext, logger });

  // Get and serialize only user-configured processors (excludes memory-derived processors)
  // This ensures the UI only shows processors explicitly configured by the user
  let serializedInputProcessors: ReturnType<typeof getSerializedProcessors> = [];
  let serializedOutputProcessors: ReturnType<typeof getSerializedProcessors> = [];
  try {
    const configuredProcessorWorkflows = await agent.getConfiguredProcessorWorkflows();
    const inputProcessorWorkflows = configuredProcessorWorkflows.filter(w => w.id.endsWith('-input-processor'));
    const outputProcessorWorkflows = configuredProcessorWorkflows.filter(w => w.id.endsWith('-output-processor'));
    serializedInputProcessors = getSerializedProcessors(inputProcessorWorkflows);
    serializedOutputProcessors = getSerializedProcessors(outputProcessorWorkflows);
  } catch (error) {
    logger.error('Error getting configured processors for agent', { agentName: agent.name, error });
  }

  // Extract skills, workspace tools, and workspaceId from agent's workspace
  const serializedSkills = await getSerializedSkillsFromAgent(agent, requestContext);
  const workspaceTools = await getWorkspaceToolsFromAgent(agent, requestContext);
  const browserTools = getBrowserToolsFromAgent(agent, createBrowserToolsErrorLogger(logger, agent.id));

  // Get workspaceId if agent has a workspace
  let workspaceId: string | undefined;
  let workspaceBrowser = false;
  try {
    const workspace = await agent.getWorkspace({ requestContext });
    workspaceId = workspace?.id;
    workspaceBrowser = Boolean(workspace?.browser);
  } catch {
    // Agent doesn't have a workspace or can't access it
  }
  const hasBrowser = browserTools.length > 0 || workspaceBrowser;

  // Serialize requestContextSchema if present
  let serializedRequestContextSchema: string | undefined;
  if (agent.requestContextSchema) {
    try {
      serializedRequestContextSchema = stringify(zodToJsonSchema(agent.requestContextSchema));
    } catch (error) {
      logger.error('Error serializing requestContextSchema for agent', { agentName: agent.name, error });
    }
  }

  return {
    name: agent.name,
    description,
    metadata,
    instructions,
    tools: serializedAgentTools,
    agents: serializedAgentAgents,
    workflows: serializedAgentWorkflows,
    skills: serializedSkills,
    workspaceTools,
    browserTools,
    hasBrowser,
    workspaceId,
    inputProcessors: serializedInputProcessors,
    outputProcessors: serializedOutputProcessors,
    ...getAgentModelRef(agent.model, llm),
    modelVersion: model?.specificationVersion,
    supportsMemory,
    modelList,
    modelListEditable: modelList ? typeof agent.model !== 'function' : undefined,
    defaultOptions: servedDefaultOptions(defaultOptions),
    defaultGenerateOptionsLegacy,
    defaultStreamOptionsLegacy,
    requestContextSchema: serializedRequestContextSchema,
    source: (agent as any).source ?? 'code',
    editor: agent.__getEditorConfig?.(),
    ...(agent.toRawConfig()?.status
      ? { status: agent.toRawConfig()!.status as 'draft' | 'published' | 'archived' }
      : {}),
  };
}

/**
 * One agent as `GET /agents/list/light` reports it: the fields a list, a picker or a sidebar reads, and
 * nothing else.
 */
export interface AgentLightEntry {
  id: string;
  name: string;
  description?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Whether the installed `@mastra/core` resolves `listResolved({ resolveLatest: true })` with each
 * entity's latest version. `resolveLatest` and `getLatestVersions` ship together in core's versioned
 * storage base, so the base class carrying `getLatestVersions` is the signal. An adapter that adds
 * its own `getLatestVersions` on an older core does not count: that core's `listResolved` still
 * ignores `resolveLatest`.
 */
function coreResolvesLatestInList(): boolean {
  return typeof (VersionedStorageDomain.prototype as { getLatestVersions?: unknown }).getLatestVersions === 'function';
}

/**
 * Lists every stored agent resolved with its latest version, the version `GET /agents` shows.
 *
 * On a core that supports it, this is one list and one batched read of the latest versions. An older
 * core would ignore `resolveLatest` and resolve each row with its active version, reporting a
 * published name beside the row's newer metadata; there, each listed row is resolved with its latest
 * version one at a time instead — the same reads the full list makes, and the same answer.
 */
async function listStoredAgentsAtLatestVersion(
  mastra: Context['mastra'],
  editor: NonNullable<ReturnType<Context['mastra']['getEditor']>> | undefined,
): Promise<StorageListAgentsResolvedOutput | undefined> {
  if (!editor) return undefined;

  if (coreResolvesLatestInList()) {
    return editor.agent.listResolved({ perPage: false, resolveLatest: true });
  }

  const agentsStore = await mastra.getStorage?.()?.getStore('agents');
  const result = await editor.agent.list({ perPage: false });
  if (!agentsStore) return { ...result, agents: [] };
  // As in the full list, a row that cannot be resolved is logged and skipped; the others are kept.
  const logger = mastra.getLogger();
  const resolved = await Promise.all(
    result.agents.map(async agent => {
      try {
        return await agentsStore.getByIdResolved(agent.id, { status: 'draft' });
      } catch (error) {
        logger.warn('Failed to read stored agent', { agentId: agent.id, error });
        return null;
      }
    }),
  );
  return { ...result, agents: resolved.filter(agent => agent !== null) };
}

/**
 * Answers `GET /agents/list/light`: the same agents the full list reports — code agents plus the stored
 * agents the caller may see — reduced to the fields a list reads, without building an agent.
 *
 * The stored agents are read in one pass through `listResolved`, which lists the rows and resolves
 * every one of them with its latest version — the one `GET /agents` shows for a stored agent — in one
 * batched read of those versions. Nothing else is read: no prompt block, no skill, no tool, no workflow and
 * no model list.
 *
 * A read of the stored agents that fails is logged and the list answers with the agents it could
 * report, exactly as the full list does.
 */
async function listAgentsLight({
  mastra,
  requestContext,
}: {
  mastra: Context['mastra'];
  requestContext: RequestContext;
}): Promise<Record<string, AgentLightEntry>> {
  const logger = mastra.getLogger();
  const editor = mastra.getEditor?.();
  const entries: Record<string, AgentLightEntry> = {};

  // Code agents, with the same stored overrides the full list applies, reduced to the list fields.
  const codeAgents = Object.fromEntries(
    Object.entries(mastra.listAgents()).filter(([, agent]) => agent.source !== 'stored'),
  );
  const codeAgentIds = new Set<string>();
  for (const [key, agent] of Object.entries(codeAgents)) {
    codeAgentIds.add(key);
    if (agent?.id) codeAgentIds.add(agent.id);

    let mergedAgent = agent;
    if (editor) {
      try {
        mergedAgent = await editor.agent.applyStoredOverrides(agent, undefined, requestContext);
      } catch {
        // If overrides fail, use the original code agent
      }
    }

    const id = mergedAgent.id || key;
    const description = mergedAgent.getDescription();
    let metadata: Record<string, unknown> | undefined;
    try {
      metadata = await mergedAgent.getMetadata({ requestContext });
    } catch (error) {
      logger.warn(`Failed to get metadata for agent ${mergedAgent.name}`, { error });
    }

    entries[id] = {
      id,
      name: mergedAgent.name,
      ...(description !== undefined ? { description } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    };
  }

  let storedAgentsResult: StorageListAgentsResolvedOutput | undefined;
  try {
    storedAgentsResult = await listStoredAgentsAtLatestVersion(mastra, editor);
  } catch (error) {
    console.error('Error listing stored agents:', error);
  }

  if (storedAgentsResult?.agents) {
    // Same owner/visibility view as GET /stored/agents and the full list: own, public and legacy
    // unowned agents.
    const authorFilter = resolveAuthorFilter({ requestContext, resource: 'stored-agents' });
    for (const storedAgent of storedAgentsResult.agents) {
      if (!matchesAuthorFilter(storedAgent, authorFilter)) continue;
      // Stored rows that overlay a code agent are overrides, not standalone agents: the code agent
      // above already reports them.
      if (codeAgentIds.has(storedAgent.id)) continue;
      if (entries[storedAgent.id]) continue;
      // A row with no version has no name to report, the same reason the full list skips a stored
      // agent it cannot resolve.
      if (!storedAgent.name) continue;

      entries[storedAgent.id] = {
        id: storedAgent.id,
        name: storedAgent.name,
        ...(storedAgent.description !== undefined ? { description: storedAgent.description } : {}),
        ...(storedAgent.metadata !== undefined ? { metadata: storedAgent.metadata } : {}),
      };
    }
  }

  // Filter agents by FGA if configured, as the full list does.
  const fgaProvider = getHandlerFGAProvider(mastra, requestContext);
  const user = requestContext?.get('user');
  if (fgaProvider && user) {
    const agentList = Object.values(entries);
    const accessible = await fgaProvider.filterAccessible(user, agentList, 'agent', MastraFGAPermissions.AGENTS_READ);
    const accessibleSet = new Set(accessible.map(a => a.id));
    for (const id of Object.keys(entries)) {
      if (!accessibleSet.has(id)) {
        delete entries[id];
      }
    }
  }

  return entries;
}

// ============================================================================
// Route Definitions (new pattern - handlers defined inline with createRoute)
// ============================================================================

export const LIST_AGENTS_ROUTE = createRoute({
  method: 'GET',
  path: '/agents',
  responseType: 'json',
  queryParamSchema: z.object({
    partial: z.string().optional(),
  }),
  responseSchema: listAgentsResponseSchema,
  summary: 'List all agents',
  description: 'Returns a list of all available agents in the system (both code-defined and stored)',
  tags: ['Agents'],
  mcp: {
    toolset: 'agents',
    name: 'list_agents',
    description: 'List the agents you can call, with their ids, names, and descriptions.',
  },
  requiresAuth: true,
  requiresPermission: MastraFGAPermissions.AGENTS_READ,
  handler: async ({ mastra, requestContext, partial }) => {
    try {
      // Hydrated stored agents are registered on Mastra too; list them through the visibility-filtered stored loop below.
      const codeAgents = Object.fromEntries(
        Object.entries(mastra.listAgents()).filter(([, agent]) => agent.source !== 'stored'),
      );

      const isPartial = partial === 'true';

      // Apply stored config overrides to code-defined agents before serializing
      const editor = mastra.getEditor?.();
      const logger = mastra.getLogger();
      // Use `Promise.allSettled` so that one agent's catastrophic serialization
      // failure (e.g. an unhandled throw from a user-supplied dynamic config
      // callback) cannot reject the entire response. Failing agents are logged
      // and skipped, matching the existing stored-agent loop below.
      const serializedCodeAgentsMap = await Promise.allSettled(
        Object.entries(codeAgents).map(async ([id, agent]) => {
          let mergedAgent = agent;
          if (editor) {
            try {
              mergedAgent = await editor.agent.applyStoredOverrides(agent, undefined, requestContext);
            } catch {
              // If overrides fail, use the original code agent
            }
          }
          return formatAgentList({ id, mastra, agent: mergedAgent, requestContext, partial: isPartial });
        }),
      );

      const serializedAgents: Record<string, SerializedAgentWithId> = {};
      for (let i = 0; i < serializedCodeAgentsMap.length; i++) {
        const settled = serializedCodeAgentsMap[i]!;
        if (settled.status === 'fulfilled') {
          const { id, ...rest } = settled.value;
          serializedAgents[id] = { id, ...rest };
        } else {
          const agentId = Object.keys(codeAgents)[i];
          logger.warn('Failed to serialize agent', { agentId, error: settled.reason });
        }
      }

      // Also fetch and include stored agents
      try {
        const editor = mastra.getEditor();

        let storedAgentsResult;
        try {
          storedAgentsResult = await editor?.agent.list({ perPage: false });
        } catch (error) {
          console.error('Error listing stored agents:', error);
          storedAgentsResult = null;
        }

        // Build a set of code-defined agent IDs (keys in #agents may be config keys,
        // not agent.id). Stored configs sharing one of these IDs are overrides and
        // should not be hydrated as standalone stored agents.
        const codeAgentIds = new Set<string>();
        for (const [key, agent] of Object.entries(codeAgents)) {
          codeAgentIds.add(key);
          if (agent?.id) codeAgentIds.add(agent.id);
        }

        if (storedAgentsResult?.agents) {
          // Same owner/visibility view as GET /stored/agents: own, public and legacy unowned agents.
          const authorFilter = resolveAuthorFilter({ requestContext, resource: 'stored-agents' });
          // Process each agent individually to avoid one bad agent breaking the whole list
          for (const storedAgentConfig of storedAgentsResult.agents) {
            if (!matchesAuthorFilter(storedAgentConfig, authorFilter)) continue;
            // Skip stored configs that overlay an existing code-defined agent.
            // Those are overrides (no standalone model), not standalone stored agents,
            // and trying to hydrate them as standalone would fail model validation.
            if (codeAgentIds.has(storedAgentConfig.id)) continue;
            try {
              const agent = await editor?.agent.getById(storedAgentConfig.id, { status: 'draft' });
              if (!agent) continue;

              const serialized = await formatAgentList({
                id: agent.id,
                mastra,
                agent,
                requestContext,
                partial: isPartial,
              });

              // Don't overwrite code-defined agents with same ID
              if (!serializedAgents[serialized.id]) {
                serializedAgents[serialized.id] = serialized;
              }
            } catch (agentError) {
              // Log but continue with other agents
              const logger = mastra.getLogger();
              logger.warn('Failed to serialize stored agent', { agentId: storedAgentConfig.id, error: agentError });
            }
          }
        }
      } catch (storageError) {
        // Storage not configured or doesn't support agents - log and ignore
        const logger = mastra.getLogger();
        logger.debug('Could not fetch stored agents', { error: storageError });
      }

      // Filter agents by FGA if configured
      const fgaProvider = getHandlerFGAProvider(mastra, requestContext);
      const user = requestContext?.get('user');
      if (fgaProvider && user) {
        const agentList = Object.values(serializedAgents) as unknown as Array<{ id: string }>;
        const accessible = await fgaProvider.filterAccessible(
          user,
          agentList,
          'agent',
          MastraFGAPermissions.AGENTS_READ,
        );
        const accessibleSet = new Set(accessible.map(a => a.id));
        for (const id of Object.keys(serializedAgents)) {
          if (!accessibleSet.has(id)) {
            delete serializedAgents[id];
          }
        }
      }

      return serializedAgents;
    } catch (error) {
      return handleError(error, 'Error getting agents');
    }
  },
});

export const LIST_AGENTS_LIGHT_ROUTE = createRoute({
  method: 'GET',
  path: '/agents/list/light',
  responseType: 'json',
  responseSchema: listAgentsLightResponseSchema,
  summary: 'List agents without building them',
  description:
    'Returns the agents `GET /agents` returns — code-defined and stored — each with only the fields a list, a picker or a sidebar reads: its id, name, description and metadata. A stored agent is reported from its latest version, the one `GET /agents` shows for it, read without building the agent.',
  tags: ['Agents'],
  requiresAuth: true,
  requiresPermission: MastraFGAPermissions.AGENTS_READ,
  handler: async ({ mastra, requestContext }) => {
    try {
      return await listAgentsLight({ mastra, requestContext });
    } catch (error) {
      return handleError(error, 'Error getting agents');
    }
  },
});

export const GET_AGENT_BY_ID_ROUTE = createRoute({
  method: 'GET',
  path: '/agents/:agentId',
  responseType: 'json',
  pathParamSchema: agentIdPathParams,
  queryParamSchema: agentVersionQuerySchema,
  responseSchema: serializedAgentSchema,
  summary: 'Get agent by ID',
  description:
    'Returns details for a specific agent including configuration, tools, and memory settings. Use query params to control which stored config version is used for overrides: ?status=published (active version, default), ?status=draft (latest draft), or ?versionId=<id> (specific version). Use either status or versionId, not both.',
  tags: ['Agents'],
  mcp: {
    toolset: 'agents',
    name: 'get_agent',
    description: 'Get details for one agent: description, instructions, model, and tools.',
  },
  requiresAuth: true,
  requiresPermission: MastraFGAPermissions.AGENTS_READ,
  handler: async ({ agentId, mastra, requestContext, status, versionId }) => {
    try {
      const versionOptions = versionId ? { versionId } : status ? { status } : undefined;
      const agent = await getAgentFromSystem({ mastra, agentId, versionOptions, requestContext, access: 'read' });
      const isStudio = getIsStudioFromContext(requestContext);
      const result = await formatAgent({
        mastra,
        agent,
        requestContext,
        isStudio,
      });
      return result;
    } catch (error) {
      return handleError(error, 'Error getting agent');
    }
  },
});

/**
 * POST /agents/:agentId/clone - Clone an agent to a stored agent
 */
export const CLONE_AGENT_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/clone',
  responseType: 'json',
  pathParamSchema: agentIdPathParams,
  bodySchema: z.object({
    newId: z.string().optional().describe('ID for the cloned agent. If not provided, derived from agent ID.'),
    newName: z.string().optional().describe('Name for the cloned agent. Defaults to "{name} (Clone)".'),
    metadata: z.record(z.string(), z.unknown()).optional(),
    authorId: z.string().optional(),
  }),
  responseSchema: createStoredAgentResponseSchema,
  summary: 'Clone agent',
  description: 'Clones a code-defined or stored agent to a new stored agent in the database',
  tags: ['Agents'],
  requiresAuth: true,
  handler: async ({ agentId, mastra, newId, newName, metadata, authorId, requestContext }) => {
    try {
      const editor = mastra.getEditor();
      if (!editor) {
        return handleError(new Error('Editor is not configured on the Mastra instance'), 'Error cloning agent');
      }

      const agent = await getAgentFromSystem({
        mastra,
        agentId,
        versionOptions: extractVersionOptions(requestContext),
        requestContext,
        access: 'read',
      });

      const cloneId = toSlug(newId || `${agentId}-clone`);

      // Like POST /stored/agents, the clone belongs to the authenticated caller and any body-provided authorId is
      // ignored. Without auth there is no caller, so the body's authorId is kept. A signed-in caller without an id
      // can't own the clone, and an unowned clone is public, so refuse rather than publish a copy of the agent.
      const callerAuthorId = getCallerAuthorId(requestContext);
      const authenticated = callerAuthorId !== null || requestContext.get(MASTRA_USER_KEY) != null;
      if (authenticated && callerAuthorId === null) {
        throw new HTTPException(403, { message: 'Cloning an agent requires a signed-in user with an id' });
      }
      const ownerId = callerAuthorId ?? authorId;

      const result = await editor.agent.clone(agent, {
        newId: cloneId,
        newName,
        metadata,
        authorId: ownerId,
        ...(authenticated ? { visibility: 'private' as const } : {}),
        requestContext,
      });

      return result;
    } catch (error) {
      return handleError(error, 'Error cloning agent');
    }
  },
});

export const GENERATE_AGENT_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/generate',
  responseType: 'json',
  pathParamSchema: agentIdPathParams,
  bodySchema: agentExecutionBodySchema,
  responseSchema: generateResponseSchema,
  summary: 'Generate agent response',
  description: 'Executes an agent with the provided messages and returns the complete response',
  tags: ['Agents'],
  mcp: {
    toolset: 'agents',
    name: 'call_agent',
    description:
      'Send a message to an agent and get its reply. Pass threadId (and resourceId) to continue a conversation with memory.',
  },
  requiresAuth: true,
  requiresPermission: MastraFGAPermissions.AGENTS_EXECUTE,
  handler: async ({ agentId, mastra, abortSignal, waitUntil, requestContext: serverRequestContext, ...params }) => {
    try {
      // UI Frameworks may send "client tools" in the body,
      // but it interferes with llm providers tool handling, so we remove them
      sanitizeBody(params, CLIENT_DENIED_RUN_OPTIONS);
      stripClientCredentialHeaders(params);

      const { messages, memory: memoryOption, requestContext: bodyRequestContext, versions, ...rest } = params;

      validateBody({ messages });
      // A client must not be able to mark its own message as an authored turn.
      stripClientAuthoredTurnMarks(messages);
      stripClientAuthoredTurnMarks((rest as { context?: unknown }).context);

      const versionOptions = extractVersionOptions(
        serverRequestContext,
        bodyRequestContext as Record<string, unknown> | undefined,
      );

      const agent = await getAgentFromSystem({
        mastra,
        agentId,
        versionOptions,
        requestContext: serverRequestContext,
      });

      // Merge body's requestContext values into the server's RequestContext instance.
      // Reserved keys stay server-controlled.
      mergeBodyRequestContext(serverRequestContext, bodyRequestContext);

      // Stash version overrides from body onto requestContext for sub-agent resolution
      stashVersionOverrides(serverRequestContext, versions);

      // Propagate draft/published default to sub-agents
      ensureDefaultVersionStatus(serverRequestContext, versionOptions);

      // Authorization: apply context overrides to memory option if present
      let authorizedMemoryOption = memoryOption;
      if (memoryOption) {
        const clientThreadId = typeof memoryOption.thread === 'string' ? memoryOption.thread : memoryOption.thread?.id;

        const effectiveResourceId = getEffectiveResourceId(serverRequestContext, memoryOption.resource);
        requireEffectiveResourceId(effectiveResourceId);
        const effectiveThreadId = getEffectiveThreadId(serverRequestContext, clientThreadId);

        if (effectiveThreadId) {
          const memoryInstance = await agent.getMemory({ requestContext: serverRequestContext });
          if (memoryInstance) {
            await authorizeAgentMemoryWrite({
              mastra,
              requestContext: serverRequestContext,
              memory: memoryInstance,
              threadId: effectiveThreadId,
              resourceId: effectiveResourceId,
            });
          }
        }

        // Build authorized memory option with effective values
        authorizedMemoryOption = {
          ...memoryOption,
          resource: effectiveResourceId ?? memoryOption.resource,
          thread: applyEffectiveThreadId(memoryOption.thread, effectiveThreadId),
        };
      }

      const { structuredOutput, ...restOptions } = rest;

      const options = {
        ...restOptions,
        // Schema validates context permissively; runtime values are ModelMessages.
        context: restOptions.context as AIV5Type.ModelMessage[] | undefined,
        requestContext: serverRequestContext,
        memory: authorizedMemoryOption,
        abortSignal,
        serverless: getServerlessOptions(waitUntil),
      };

      const result = structuredOutput
        ? await agent.generate(messages, { ...options, structuredOutput })
        : await agent.generate(messages, options);

      return result;
    } catch (error) {
      return handleError(error, 'Error generating from agent');
    }
  },
});

// Legacy routes (deprecated)
export const GENERATE_LEGACY_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/generate-legacy',
  responseType: 'json' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: agentExecutionLegacyBodySchema,
  responseSchema: generateResponseSchema,
  summary: '[DEPRECATED] Generate with legacy format',
  description: 'Legacy endpoint for generating agent responses. Use /agents/:agentId/generate instead.',
  tags: ['Agents', 'Legacy'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, abortSignal, requestContext, ...params }) => {
    try {
      const agent = await getAgentFromSystem({
        mastra,
        agentId,
        versionOptions: extractVersionOptions(requestContext),
        requestContext,
      });

      // UI Frameworks may send "client tools" in the body,
      // but it interferes with llm providers tool handling, so we remove them
      sanitizeBody(params, CLIENT_DENIED_RUN_OPTIONS);
      stripClientCredentialHeaders(params);

      const { messages, resourceId, resourceid, threadId, ...rest } = params;
      // Use resourceId if provided, fall back to resourceid (deprecated)
      const clientResourceId = resourceId ?? resourceid;

      // Authorization: context values take precedence over client-provided values
      const effectiveResourceId = getEffectiveResourceId(requestContext, clientResourceId);
      const effectiveThreadId = getEffectiveThreadId(requestContext, threadId);

      validateBody({ messages });
      // A client must not be able to mark its own message as an authored turn.
      stripClientAuthoredTurnMarks(messages);
      stripClientAuthoredTurnMarks((rest as { context?: unknown }).context);

      if ((effectiveThreadId && !effectiveResourceId) || (!effectiveThreadId && effectiveResourceId)) {
        throw new HTTPException(400, { message: 'Both threadId or resourceId must be provided' });
      }

      if (effectiveThreadId) {
        const memory = await agent.getMemory({ requestContext });
        if (memory) {
          await authorizeAgentMemoryWrite({
            mastra,
            requestContext,
            memory,
            threadId: effectiveThreadId,
            resourceId: effectiveResourceId,
          });
        }
      }

      const result = await agent.generateLegacy(messages, {
        ...rest,
        abortSignal,
        resourceId: effectiveResourceId ?? '',
        threadId: effectiveThreadId ?? '',
      });

      return result;
    } catch (error) {
      return handleError(error, 'Error generating from agent');
    }
  },
});

export const STREAM_GENERATE_LEGACY_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/stream-legacy',
  responseType: 'datastream-response' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: agentExecutionLegacyBodySchema,
  responseSchema: streamResponseSchema,
  summary: '[DEPRECATED] Stream with legacy format',
  description: 'Legacy endpoint for streaming agent responses. Use /agents/:agentId/stream instead.',
  tags: ['Agents', 'Legacy'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, abortSignal, requestContext, ...params }) => {
    try {
      const agent = await getAgentFromSystem({
        mastra,
        agentId,
        versionOptions: extractVersionOptions(requestContext),
        requestContext,
      });

      // UI Frameworks may send "client tools" in the body,
      // but it interferes with llm providers tool handling, so we remove them
      sanitizeBody(params, CLIENT_DENIED_RUN_OPTIONS);
      stripClientCredentialHeaders(params);

      const { messages, resourceId, resourceid, threadId, ...rest } = params;
      // Use resourceId if provided, fall back to resourceid (deprecated)
      const clientResourceId = resourceId ?? resourceid;

      // Authorization: context values take precedence over client-provided values
      const effectiveResourceId = getEffectiveResourceId(requestContext, clientResourceId);
      const effectiveThreadId = getEffectiveThreadId(requestContext, threadId);

      validateBody({ messages });
      // A client must not be able to mark its own message as an authored turn.
      stripClientAuthoredTurnMarks(messages);
      stripClientAuthoredTurnMarks((rest as { context?: unknown }).context);

      if ((effectiveThreadId && !effectiveResourceId) || (!effectiveThreadId && effectiveResourceId)) {
        throw new HTTPException(400, { message: 'Both threadId or resourceId must be provided' });
      }

      if (effectiveThreadId) {
        const memory = await agent.getMemory({ requestContext });
        if (memory) {
          await authorizeAgentMemoryWrite({
            mastra,
            requestContext,
            memory,
            threadId: effectiveThreadId,
            resourceId: effectiveResourceId,
          });
        }
      }

      const streamResult = await agent.streamLegacy(messages, {
        ...rest,
        abortSignal,
        resourceId: effectiveResourceId ?? '',
        threadId: effectiveThreadId ?? '',
      });

      // Note: Do NOT set Transfer-Encoding header explicitly in the headers option.
      // Runtimes automatically add this header for streaming responses,
      // and setting it explicitly causes duplicate headers which break HTTP protocol.
      const streamResponse = rest.output
        ? streamResult.toTextStreamResponse()
        : // Without `output`, streamLegacy returns a StreamTextResult which has
          // toDataStreamResponse; TS resolves the object-stream overload because
          // `output` is optionally typed on the body schema.
          (
            streamResult as unknown as {
              toDataStreamResponse: (options: Record<string, unknown>) => Response;
            }
          ).toDataStreamResponse({
            sendUsage: true,
            sendReasoning: true,
            getErrorMessage: (error: any) => {
              // Sanitize the error message to prevent leaking internal details,
              // stack traces, or provider-specific error metadata to the client.
              // See: https://github.com/mastra-ai/mastra/issues/15827
              if (error instanceof Error) {
                const safeMessage = error.message
                  // Strip file paths (e.g. /home/user/..., C:\users\...)
                  .replace(/([A-Za-z]:)?[\/][^\s,)]+/g, '<path>')
                  // Strip stack-trace lines ("at Foo (bar.js:10:5)")
                  .replace(/\s+at\s+[^\n]*/g, '')
                  // Strip aiohttp/provider response bodies embedded in messages
                  .replace(/Response body:.*/s, '')
                  .trim();
                return `An error occurred while processing your request. ${safeMessage || 'Unknown error'}`;
              }
              // For non-Error objects, avoid JSON.stringify which could dump
              // entire error payloads (including secrets from provider responses).
              return 'An error occurred while processing your request.';
            },
          });

      return streamResponse;
    } catch (error) {
      return handleError(error, 'error streaming agent response');
    }
  },
});

/**
 * Collect the full list of configured AI model providers (static registry +
 * gateway providers) in the shape returned by `GET /agents/providers`.
 *
 * Extracted so the agent-builder available-models endpoint can reuse the exact
 * same source data before applying the model policy.
 */
export async function buildProvidersList(mastra: Context['mastra']): Promise<ProviderListItem[]> {
  const allProviders: Record<string, ProviderConfig> = {};

  // When AUTO_BLOCK_EXTERNAL_PROVIDERS is set, surface only providers from
  // user-registered custom gateways. The static registry (OpenAI, Anthropic,
  // Gemini, etc.) and the built-in default gateways (models.dev, netlify,
  // mastra) are all treated as "external" and hidden — useful for enterprise
  // deployments that route exclusively through their own gateway.
  const blockExternalProviders =
    process.env.AUTO_BLOCK_EXTERNAL_PROVIDERS === 'true' || process.env.AUTO_BLOCK_EXTERNAL_PROVIDERS === '1';
  const defaultGatewayIds = new Set<string>(defaultGateways.map(gateway => gateway.id));

  // Consult registered gateway instances too: a user-registered MastraGateway
  // may carry a v2 key via config.apiKey that env-only checks cannot see.
  const gatewayV2 = isGatewayV2(mastra);

  if (!blockExternalProviders) {
    for (const [id, provider] of Object.entries(PROVIDER_REGISTRY)) {
      // In v2 the live catalog (via the gateway manager) replaces the static registry entry.
      if (id === 'mastra' && gatewayV2) continue;
      allProviders[id] = provider;
    }
  }

  const gateways = mastra ? Object.values(mastra.listGateways() ?? {}) : [];
  for (const gateway of gateways) {
    // Skip models.dev gateway (already covered by PROVIDER_REGISTRY)
    if (gateway.id === 'models.dev') continue;
    // When blocking external providers, skip the built-in default gateways
    // so only user-registered custom gateways remain.
    if (blockExternalProviders && defaultGatewayIds.has(gateway.id)) continue;
    try {
      const gatewayProviders = await gateway.fetchProviders();
      for (const [providerId, config] of Object.entries(gatewayProviders)) {
        // Apply the same prefixing logic as registry-generator to avoid
        // creating duplicate entries alongside PROVIDER_REGISTRY data.
        // If providerId matches gateway.id, it's a unified gateway — use just the gateway ID.
        // Otherwise, prefix with gateway.id (e.g., "netlify/anthropic").
        const prefixedId = providerId === gateway.id ? gateway.id : `${gateway.id}/${providerId}`;
        // Only add if not already present from PROVIDER_REGISTRY to prevent
        // duplicates when PROVIDER_REGISTRY already has the prefixed key
        // (e.g. dev mode where GatewayRegistry includes custom gateways).
        if (!(prefixedId in allProviders)) {
          allProviders[prefixedId] = config;
        }
      }
    } catch (error) {
      console.warn(`Failed to fetch providers from gateway "${gateway.id}":`, error);
    }
  }

  return Object.entries(allProviders).map(([id, provider]) => {
    return {
      id,
      name: provider.name,
      label: readStringField(provider, 'label') || provider.name,
      description: readStringField(provider, 'description') || '',
      envVar: provider.apiKeyEnvVar,
      connected: isProviderConnected(id, allProviders) || isClaimedByGateway(id, provider.models, gateways),
      docUrl: provider.docUrl,
      models: [...provider.models],
      modelReleaseDates: provider.modelReleaseDates,
    };
  });
}

function isClaimedByGateway(
  providerId: string,
  models: readonly string[],
  gateways: MastraModelGatewayInterface[],
): boolean {
  const [firstModel] = models;
  if (!firstModel) return false;
  const routerId = `${providerId}/${firstModel}`;
  return gateways.some(gateway => gateway.shouldEnable?.() !== false && gateway.handlesModel?.(routerId) === true);
}

function readStringField<Field extends string>(
  source: object & Partial<Record<Field, unknown>>,
  field: Field,
): string | undefined {
  const value = source[field];
  return typeof value === 'string' ? value : undefined;
}

/**
 * The Mastra Gateway's credits for this server's key, read from the gateway, which decides when they block requests
 * (its own provider keys, BYOK, keep a $0 balance from blocking). Undefined when the gateway can't say.
 */
async function readGatewayCredits(mastra: Context['mastra']): Promise<ProviderListItem['credits']> {
  // Duck-typed: an older `@mastra/core` gateway has no `fetchCredits`.
  const gateway = Object.values(mastra?.listGateways() ?? {}).find(candidate => candidate.id === 'mastra') as
    | { fetchCredits?: () => Promise<{ outOfCredits: boolean; topUpUrl?: string } | undefined> }
    | undefined;
  // Only whether credits block requests, and where to add them: the balance stays between the server and the gateway.
  const credits = gateway
    ?.fetchCredits?.()
    .then(answer => answer && { outOfCredits: answer.outOfCredits, topUpUrl: answer.topUpUrl });
  if (!credits) return undefined;
  // Best effort: the provider list never waits on the gateway longer than this.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), GATEWAY_CREDITS_DEADLINE_MS);
  });
  try {
    return await Promise.race([credits, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** How long the provider list waits for the gateway's credits before it answers without them. */
const GATEWAY_CREDITS_DEADLINE_MS = 1_500;

export const GET_PROVIDERS_ROUTE = createRoute({
  method: 'GET',
  path: '/agents/providers',
  responseType: 'json',
  responseSchema: providersResponseSchema,
  summary: 'List AI providers',
  description: 'Returns a list of all configured AI model providers',
  tags: ['Agents'],
  requiresAuth: true,
  requiresPermission: ['agents:read'],
  handler: async ({ mastra }) => {
    try {
      const [providers, credits] = await Promise.all([buildProvidersList(mastra), readGatewayCredits(mastra)]);
      if (!credits) return { providers };
      return { providers: providers.map(provider => (provider.id === 'mastra' ? { ...provider, credits } : provider)) };
    } catch (error) {
      return handleError(error, 'Error fetching providers');
    }
  },
});

export const GENERATE_AGENT_VNEXT_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/generate/vnext',
  responseType: 'json',
  pathParamSchema: agentIdPathParams,
  bodySchema: agentExecutionBodySchema,
  responseSchema: generateResponseSchema,
  summary: 'Generate a response from an agent',
  description: 'Generate a response from an agent',
  tags: ['Agents'],
  requiresAuth: true,
  handler: GENERATE_AGENT_ROUTE.handler,
});

export const STREAM_GENERATE_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/stream',
  responseType: 'stream' as const,
  streamFormat: 'sse' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: agentExecutionBodySchema,
  responseSchema: streamResponseSchema,
  summary: 'Stream agent response',
  description: 'Executes an agent with the provided messages and streams the response in real-time',
  tags: ['Agents'],
  requiresAuth: true,
  requiresPermission: MastraFGAPermissions.AGENTS_EXECUTE,
  handler: async ({ mastra, agentId, abortSignal, waitUntil, requestContext: serverRequestContext, ...params }) => {
    try {
      // UI Frameworks may send "client tools" in the body,
      // but it interferes with llm providers tool handling, so we remove them
      sanitizeBody(params, CLIENT_DENIED_RUN_OPTIONS);
      stripClientCredentialHeaders(params);

      const { messages, memory: memoryOption, requestContext: bodyRequestContext, versions, ...rest } = params;
      validateBody({ messages });
      // A client must not be able to mark its own message as an authored turn.
      stripClientAuthoredTurnMarks(messages);
      stripClientAuthoredTurnMarks((rest as { context?: unknown }).context);

      const versionOptions = extractVersionOptions(
        serverRequestContext,
        bodyRequestContext as Record<string, unknown> | undefined,
      );

      const agent = await getAgentFromSystem({
        mastra,
        agentId,
        versionOptions,
        requestContext: serverRequestContext,
      });

      // Merge body's requestContext values into the server's RequestContext instance.
      // Reserved keys stay server-controlled.
      mergeBodyRequestContext(serverRequestContext, bodyRequestContext);

      // Stash version overrides from body onto requestContext for sub-agent resolution
      stashVersionOverrides(serverRequestContext, versions);

      // Propagate draft/published default to sub-agents
      ensureDefaultVersionStatus(serverRequestContext, versionOptions);

      // Authorization: apply context overrides to memory option if present
      let authorizedMemoryOption = memoryOption;
      if (memoryOption) {
        const clientThreadId = typeof memoryOption.thread === 'string' ? memoryOption.thread : memoryOption.thread?.id;

        const effectiveResourceId = getEffectiveResourceId(serverRequestContext, memoryOption.resource);
        requireEffectiveResourceId(effectiveResourceId);
        const effectiveThreadId = getEffectiveThreadId(serverRequestContext, clientThreadId);

        if (effectiveThreadId) {
          const memoryInstance = await agent.getMemory({ requestContext: serverRequestContext });
          if (memoryInstance) {
            await authorizeAgentMemoryWrite({
              mastra,
              requestContext: serverRequestContext,
              memory: memoryInstance,
              threadId: effectiveThreadId,
              resourceId: effectiveResourceId,
            });
          }
        }

        // Build authorized memory option with effective values
        authorizedMemoryOption = {
          ...memoryOption,
          resource: effectiveResourceId ?? memoryOption.resource,
          thread: applyEffectiveThreadId(memoryOption.thread, effectiveThreadId),
        };
      }

      const { structuredOutput, untilIdle, ...restOptions } = rest;

      const options: Record<string, any> = {
        ...restOptions,
        requestContext: serverRequestContext,
        memory: authorizedMemoryOption,
        // A disconnected HTTP observer must not cancel durable execution.
        abortSignal: hasResumableStreams(agent) ? undefined : abortSignal,
        serverless: getServerlessOptions(waitUntil),
        _detachObserverOnCancel: hasResumableStreams(agent),
      };

      // Support `untilIdle` option on the /stream endpoint — delegates to
      // the idle-loop wrapper internally (same behaviour as /stream-until-idle).
      if (untilIdle) {
        options.untilIdle = untilIdle;
      }

      const streamResult = structuredOutput
        ? await agent.stream(messages, { ...options, structuredOutput })
        : await agent.stream(messages, options);

      return streamResult.fullStream;
    } catch (error) {
      return handleError(error, 'error streaming agent response');
    }
  },
});

const sendAgentSignalResponseSchema: z.ZodType<{ accepted: true; runId: string; signal?: unknown }> = z.object({
  accepted: z.literal(true),
  runId: z.string(),
  signal: z.unknown().optional(),
});

/**
 * A `runId` target sends input to the thread that run is on, not the caller's, so the caller
 * must be allowed to act on that run under `validateRunOwnership`: with
 * `mapUserToResourceId`, a resource-scoped caller may only name its own runs and an unscoped
 * caller needs an FGA provider. A `runId` this process doesn't track can only reach the
 * caller's own thread, which `threadId` names and the thread check covers. Without a
 * `threadId`, a scoped caller gets the same denial whether or not the run exists, so the route
 * doesn't confirm live run ids.
 */
async function validateSignalRunOwnership(
  mastra: any,
  agent: Agent,
  runId: string,
  threadId: string | undefined,
  requestContext: RequestContext,
): Promise<void> {
  const contextResourceId = getContextResourceId(requestContext);
  // Cores older than `getThreadRunTarget` only expose blocking runs.
  const runtimeAgent = agent as Partial<Pick<Agent, 'getThreadRunTarget' | 'listActiveThreadRuns'>>;
  const runTarget =
    typeof runtimeAgent.getThreadRunTarget === 'function'
      ? runtimeAgent.getThreadRunTarget(runId)
      : runtimeAgent.listActiveThreadRuns?.().find(run => run.runId === runId);
  if (runTarget) {
    await validateRunOwnership(runTarget, contextResourceId, mastra, requestContext);
  } else if (contextResourceId && !threadId) {
    throw new HTTPException(403, { message: 'Access denied: workflow run belongs to a different resource' });
  }
}

/**
 * Maps a rejected `result.accepted` (signal/message routing) to an HTTP error.
 *
 * `accepted` only rejects on a setup/misconfig failure surfaced before the run
 * starts (e.g. no model selected, request-context validation, FGA denied) — these
 * are tagged `ErrorCategory.USER` and are the caller's fault, so they map to 400.
 * Anything else falls through to `handleError` (500 by default, or the error's own
 * status). Run/generation errors never reject `accepted`; they surface on the
 * `wake` output stream instead.
 */
/**
 * A `blocked` decision means the runtime did not take the signal, so it must not be
 * reported as accepted (#32665). 409 carries the reason and the blocking run.
 */
function rejectBlockedSignal(settled: unknown): void {
  const decision = settled as { action?: unknown; reason?: unknown; runId?: unknown } | undefined;
  if (decision?.action !== 'blocked') return;
  const message = `Signal not accepted${decision.reason ? `: ${String(decision.reason)}` : ''} (blocking run ${String(decision.runId)})`;
  throw new HTTPException(409, {
    message,
    res: new Response(
      JSON.stringify({ error: message, accepted: false, reason: decision.reason, runId: decision.runId }),
      {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      },
    ),
  });
}

function handleSignalRoutingError(error: unknown, defaultMessage: string): never {
  if (error instanceof HTTPException) throw error;
  if (
    error instanceof MastraError &&
    error.category === ErrorCategory.USER &&
    !(error as { status?: unknown }).status &&
    !(error as { details?: { status?: unknown } }).details?.status
  ) {
    throw new HTTPException(400, { message: error.message, cause: error });
  }
  return handleError(error, defaultMessage);
}

const sendAgentMessageResponseSchema = sendAgentSignalResponseSchema;

const blockedSignalResponses = {
  409: {
    description: 'The runtime blocked the signal; nothing was delivered',
    schema: z.object({
      error: z.string(),
      accepted: z.literal(false),
      reason: z.string().optional(),
      runId: z.string(),
    }),
  },
};

export const SEND_AGENT_SIGNAL_ROUTE: ServerRoute<
  InferParams<typeof agentIdPathParams, undefined, typeof sendAgentSignalBodySchema>,
  z.infer<typeof sendAgentSignalResponseSchema>,
  'json',
  RouteSchemas<
    typeof agentIdPathParams,
    undefined,
    typeof sendAgentSignalBodySchema,
    typeof sendAgentSignalResponseSchema
  >,
  'POST',
  '/agents/:agentId/signals'
> = createRoute({
  method: 'POST',
  path: '/agents/:agentId/signals',
  responseType: 'json' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: sendAgentSignalBodySchema,
  responseSchema: sendAgentSignalResponseSchema,
  errorResponses: blockedSignalResponses,
  summary: 'Send agent signal',
  description: 'Sends a signal to an active agent run or starts a memory thread run when the thread is idle',
  tags: ['Agents', 'Streaming'],
  requiresAuth: true,
  requiresPermission: 'agents:execute',
  handler: async ({
    mastra,
    agentId,
    requestContext: serverRequestContext,
    signal,
    runId,
    resourceId,
    threadId,
    ifActive,
    ifIdle,
  }) => {
    try {
      const idleStreamOptions = ifIdle?.streamOptions as
        | (Record<string, unknown> & { requestContext?: Record<string, unknown>; versions?: VersionOverrides })
        | undefined;
      const bodyRequestContext = idleStreamOptions?.requestContext;
      const normalizedIdleStreamOptions = normalizePublicExecutionOptions(idleStreamOptions, serverRequestContext);
      const versionOptions = extractVersionOptions(serverRequestContext, bodyRequestContext);

      const agent = await getAgentFromSystem({
        mastra,
        agentId,
        versionOptions,
        requestContext: serverRequestContext,
      });
      stashVersionOverrides(
        serverRequestContext,
        normalizedIdleStreamOptions?.versions as VersionOverrides | undefined,
      );
      ensureDefaultVersionStatus(serverRequestContext, versionOptions);
      const effectiveResourceId = getEffectiveResourceId(serverRequestContext, resourceId);
      const effectiveThreadId = getEffectiveThreadId(serverRequestContext, threadId);
      const ifIdleWithContext = {
        ifIdle: {
          ...(ifIdle ?? {}),
          streamOptions: { ...(normalizedIdleStreamOptions ?? {}), requestContext: serverRequestContext } as any,
        },
      };

      if (effectiveThreadId && effectiveResourceId) {
        const memory = await agent.getMemory({ requestContext: serverRequestContext });
        if (memory) {
          await authorizeAgentMemoryWrite({
            mastra,
            requestContext: serverRequestContext,
            memory,
            threadId: effectiveThreadId,
            resourceId: effectiveResourceId,
          });
        }
      }

      if (typeof (agent as { sendSignal?: unknown }).sendSignal !== 'function') {
        throw new HTTPException(501, { message: 'agent signals are not supported by this Mastra core version' });
      }

      const agentSignal = signal as AgentSignalInput;

      if (runId) {
        await validateSignalRunOwnership(mastra, agent, runId, effectiveThreadId, serverRequestContext);
        const result = await agent.sendSignal(agentSignal, {
          runId,
          ...(effectiveResourceId ? { resourceId: effectiveResourceId } : {}),
          ...(effectiveThreadId ? { threadId: effectiveThreadId } : {}),
          ...(ifActive ? { ifActive } : {}),
        });
        // `accepted` resolves once the runtime decides how to route the signal; it only
        // rejects on a setup/misconfig failure (e.g. no model), which `handleError` maps
        // below. `runId` is present on `wake`/`deliver` (a run exists); `persist`/`discard`
        // never start a run, so we fall back to the caller's `runId` to keep the wire
        // contract (`runId: string`) stable.
        const settled = await result.accepted;
        rejectBlockedSignal(settled);
        const settledRunId = 'runId' in settled ? settled.runId : runId;
        return result.signal === undefined
          ? { accepted: true as const, runId: settledRunId }
          : { accepted: true as const, runId: settledRunId, signal: result.signal };
      }

      if (!effectiveResourceId || !effectiveThreadId) {
        throw new HTTPException(400, { message: 'resourceId and threadId are required when runId is not provided' });
      }

      const result = await agent.sendSignal(agentSignal, {
        resourceId: effectiveResourceId,
        threadId: effectiveThreadId,
        ...(ifActive ? { ifActive } : {}),
        ...ifIdleWithContext,
      });
      // `accepted` carries the authoritative `runId` for `wake`/`deliver` (a run exists).
      // `persist`/`discard` never start a run; the stored-message id (`result.signal.id`)
      // is the correlatable id for those, keeping the wire contract (`runId: string`) stable.
      const settled = await result.accepted;
      rejectBlockedSignal(settled);
      const settledRunId = 'runId' in settled ? settled.runId : result.signal?.id;
      return result.signal === undefined
        ? { accepted: true as const, runId: settledRunId }
        : { accepted: true as const, runId: settledRunId, signal: result.signal };
    } catch (error) {
      return handleSignalRoutingError(error, 'error sending agent signal');
    }
  },
});

async function handleAgentMessageRoute({
  mastra,
  agentId,
  requestContext: serverRequestContext,
  runId,
  resourceId,
  threadId,
  ifActive,
  ifIdle,
  methodName,
  invoke,
}: {
  mastra: any;
  agentId: string;
  requestContext: RequestContext;
  runId?: string;
  resourceId?: string;
  threadId?: string;
  ifActive?: { behavior?: 'deliver' | 'persist' | 'discard' };
  ifIdle?: { behavior?: 'wake' | 'persist' | 'discard'; streamOptions?: Record<string, unknown> };
  methodName: 'sendMessage' | 'queueMessage' | 'queueSignal';
  invoke: (agent: Agent, target: SendAgentSignalOptions) => SendAgentSignalResult;
}) {
  const idleStreamOptions = ifIdle?.streamOptions as
    | (Record<string, unknown> & { requestContext?: Record<string, unknown>; versions?: VersionOverrides })
    | undefined;
  const bodyRequestContext = idleStreamOptions?.requestContext;
  const normalizedIdleStreamOptions = normalizePublicExecutionOptions(idleStreamOptions, serverRequestContext);
  const versionOptions = extractVersionOptions(serverRequestContext, bodyRequestContext);

  const agent = await getAgentFromSystem({
    mastra,
    agentId,
    versionOptions,
    requestContext: serverRequestContext,
  });
  stashVersionOverrides(serverRequestContext, normalizedIdleStreamOptions?.versions as VersionOverrides | undefined);
  ensureDefaultVersionStatus(serverRequestContext, versionOptions);
  const effectiveResourceId = getEffectiveResourceId(serverRequestContext, resourceId);
  const effectiveThreadId = getEffectiveThreadId(serverRequestContext, threadId);
  const ifIdleWithContext = {
    ifIdle: {
      ...(ifIdle ?? {}),
      streamOptions: { ...(normalizedIdleStreamOptions ?? {}), requestContext: serverRequestContext } as any,
    },
  };

  if (effectiveThreadId && effectiveResourceId) {
    const memory = await agent.getMemory({ requestContext: serverRequestContext });
    if (memory) {
      await authorizeAgentMemoryWrite({
        mastra,
        requestContext: serverRequestContext,
        memory,
        threadId: effectiveThreadId,
        resourceId: effectiveResourceId,
      });
    }
  }

  if (typeof (agent as unknown as Record<string, unknown>)[methodName] !== 'function') {
    throw new HTTPException(501, { message: `agent ${methodName} is not supported by this Mastra core version` });
  }

  if (runId) {
    await validateSignalRunOwnership(mastra, agent, runId, effectiveThreadId, serverRequestContext);
    const result = await invoke(agent, {
      runId,
      ...(effectiveResourceId ? { resourceId: effectiveResourceId } : {}),
      ...(effectiveThreadId ? { threadId: effectiveThreadId } : {}),
      ...(ifActive ? { ifActive } : {}),
      // Queued input never joins the run it names. It gets a turn of its own, which runs as this caller.
      ...(methodName === 'sendMessage' ? {} : ifIdleWithContext),
    } as SendAgentSignalOptions);
    const settled = await result.accepted;
    rejectBlockedSignal(settled);
    const settledRunId: string = settled && 'runId' in settled ? settled.runId : runId;
    return result.signal === undefined
      ? { accepted: true as const, runId: settledRunId }
      : { accepted: true as const, runId: settledRunId, signal: result.signal };
  }

  if (!effectiveResourceId || !effectiveThreadId) {
    throw new HTTPException(400, { message: 'resourceId and threadId are required when runId is not provided' });
  }

  const result = await invoke(agent, {
    resourceId: effectiveResourceId,
    threadId: effectiveThreadId,
    ...(ifActive ? { ifActive } : {}),
    ...ifIdleWithContext,
  } as SendAgentSignalOptions);
  const settled = await result.accepted;
  rejectBlockedSignal(settled);
  const settledRunId: string = settled && 'runId' in settled ? settled.runId : result.signal?.id;
  return result.signal === undefined
    ? { accepted: true as const, runId: settledRunId }
    : { accepted: true as const, runId: settledRunId, signal: result.signal };
}

export const SEND_AGENT_MESSAGE_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/send-message',
  responseType: 'json' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: sendAgentMessageBodySchema,
  responseSchema: sendAgentMessageResponseSchema,
  errorResponses: blockedSignalResponses,
  summary: 'Send agent message',
  description: 'Sends a user message to an active agent run or starts a memory thread run when the thread is idle',
  tags: ['Agents', 'Streaming'],
  requiresAuth: true,
  requiresPermission: 'agents:execute',
  handler: async params => {
    try {
      return await handleAgentMessageRoute({
        ...params,
        methodName: 'sendMessage',
        invoke: (agent, target) => {
          const sanitized = [params.message];
          stripClientAuthoredTurnMarks(sanitized);
          return agent.sendMessage(sanitized[0] as typeof params.message, target);
        },
      });
    } catch (error) {
      return handleSignalRoutingError(error, 'error sending agent message');
    }
  },
});

export const QUEUE_AGENT_MESSAGE_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/queue-message',
  responseType: 'json' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: queueAgentMessageBodySchema,
  responseSchema: sendAgentMessageResponseSchema,
  errorResponses: blockedSignalResponses,
  summary: 'Queue agent message',
  description:
    'Queues a user message to run after the active thread run completes, or starts a memory thread run when idle',
  tags: ['Agents', 'Streaming'],
  requiresAuth: true,
  requiresPermission: 'agents:execute',
  handler: async params => {
    try {
      return await handleAgentMessageRoute({
        ...params,
        methodName: 'queueMessage',
        invoke: (agent, target) => {
          const sanitized = [params.message];
          stripClientAuthoredTurnMarks(sanitized);
          return agent.queueMessage(sanitized[0] as typeof params.message, target);
        },
      });
    } catch (error) {
      return handleSignalRoutingError(error, 'error queueing agent message');
    }
  },
});

export const QUEUE_AGENT_SIGNAL_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/queue-signal',
  responseType: 'json' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: queueAgentSignalBodySchema,
  responseSchema: sendAgentSignalResponseSchema,
  errorResponses: blockedSignalResponses,
  summary: 'Queue agent signal',
  description:
    'Queues a typed signal to run after the active thread run completes, or starts a memory thread run when idle',
  tags: ['Agents', 'Streaming'],
  requiresAuth: true,
  requiresPermission: 'agents:execute',
  handler: async params => {
    try {
      return await handleAgentMessageRoute({
        ...params,
        methodName: 'queueSignal',
        invoke: (agent, target) => agent.queueSignal(params.signal, target),
      });
    } catch (error) {
      return handleSignalRoutingError(error, 'error queueing agent signal');
    }
  },
});

/**
 * Authorizes a request against a durable run through its workflow rows: the
 * caller must own the run, the run must belong to `agent`, and the caller must
 * have `permission` on its thread. Throws 403 when access is denied.
 * Returns 'missing' when no row exists and 'unverified' when the run has not
 * checkpointed its input yet, so ownership cannot be confirmed.
 */
async function authorizeDurableRun({
  mastra,
  agent,
  runId,
  requestContext,
  permission,
}: {
  mastra: Mastra;
  agent: Agent<any, any, any, any>;
  runId: string;
  requestContext: RequestContext;
  permission: string;
}): Promise<'ok' | 'missing' | 'unverified'> {
  const workflows = await mastra.getStorage()?.getStore('workflows');
  const run = await workflows?.getWorkflowRunById({ workflowName: getDurableLoopWorkflowName(agent), runId });
  if (!run) return 'missing';
  await validateRunOwnership(run, getContextResourceId(requestContext), mastra, requestContext);
  const ownershipSchema = z.object({
    context: z.object({
      input: z.object({
        agentId: z.string(),
        state: z.object({ threadId: z.string().optional() }).optional(),
      }),
    }),
  });
  let parsed = ownershipSchema.safeParse(typeof run.snapshot === 'string' ? JSON.parse(run.snapshot) : run.snapshot);
  if (!parsed.success) {
    // Active local runs may not checkpoint the outer input until the segment finishes.
    const execution = await workflows?.getWorkflowRunById({
      workflowName: getDurableLoopWorkflowName(agent).replace(
        DurableStepIds.AGENTIC_LOOP,
        DurableStepIds.AGENTIC_EXECUTION,
      ),
      runId,
    });
    await validateRunOwnership(execution, getContextResourceId(requestContext), mastra, requestContext);
    parsed = ownershipSchema.safeParse(
      typeof execution?.snapshot === 'string' ? JSON.parse(execution.snapshot) : execution?.snapshot,
    );
  }
  // Stop can arrive before either workflow has checkpointed its input. Do not cancel an unverified run.
  if (!parsed.success) return 'unverified';
  if (parsed.data.context.input.agentId !== agent.id) {
    throw new HTTPException(403, { message: 'Access denied: run does not belong to this agent' });
  }
  const threadId = parsed.data.context.input.state?.threadId;
  if (threadId) {
    const memory = await agent.getMemory({ requestContext });
    const thread = await memory?.getThreadById({ threadId });
    await enforceThreadAccess({
      mastra,
      requestContext,
      threadId,
      thread,
      effectiveResourceId: getContextResourceId(requestContext),
      permission,
    });
  }
  return 'ok';
}

/**
 * The ownership policy for observing (`MEMORY_READ`) and aborting
 * (`MEMORY_WRITE`) a run: the caller must own the run and have `permission` on
 * its thread. Throws 403 when access is denied and 503 when ownership cannot be
 * read. Returns undefined when the run is unknown, expired, or its owner cannot
 * be verified; the caller decides how to report that.
 *
 * Plain runs are checked against their shared run record. Durable runs are
 * checked against their workflow rows; observers may also use the owner the
 * agent tracks in this process, or, once the rows are gone, the replay owner
 * the executing process shared. Both outlive the run so finished runs can be
 * replayed from any server, and both go when the replay history is cleared.
 * Aborts never use them, so a finished run is not reported stopped.
 */
async function authorizeRunAccess({
  mastra,
  agent,
  runId,
  requestContext,
  permission,
}: {
  mastra: Mastra;
  agent: Agent<any, any, any, any>;
  runId: string;
  requestContext: RequestContext;
  permission: string;
}): Promise<{ status?: PlainRunRecord['status'] } | undefined> {
  if (!hasDurableExecution(agent)) {
    const record = await getPlainRunRecord(agent, runId);
    if (!record) return undefined;
    await authorizeRunOwner({ mastra, agent, owner: record, requestContext, permission });
    return record;
  }
  const getOwner = (agent as unknown as ResumableStreamsAgent).__getRunOwner;
  const owner =
    permission === MastraFGAPermissions.MEMORY_READ && typeof getOwner === 'function'
      ? getOwner.call(agent, runId)
      : undefined;
  if (owner) {
    await authorizeRunOwner({ mastra, agent, owner, requestContext, permission });
    return {};
  }
  const access = await authorizeDurableRun({ mastra, agent, runId, requestContext, permission });
  if (access === 'ok') return {};
  // Only a run with no workflow rows left may fall back to the shared replay owner; a row that
  // cannot be verified yet, or one that refused the caller, stays authoritative.
  if (access !== 'missing') return undefined;
  const getReplayOwner = (agent as unknown as ResumableStreamsAgent).__getReplayOwner;
  if (permission !== MastraFGAPermissions.MEMORY_READ || typeof getReplayOwner !== 'function') return undefined;
  let replayOwner: { resourceId?: string; threadId?: string } | undefined;
  try {
    replayOwner = await getReplayOwner.call(agent, runId);
  } catch {
    throw new HTTPException(503, { message: 'Run ownership is temporarily unavailable' });
  }
  if (!replayOwner) return undefined;
  await authorizeRunOwner({ mastra, agent, owner: replayOwner, requestContext, permission });
  return {};
}

export const ABORT_AGENT_RUN_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/runs/:runId/abort',
  responseType: 'json',
  pathParamSchema: agentRunPathParams,
  responseSchema: abortAgentThreadResponseSchema,
  summary: 'Abort an agent run',
  description:
    'Explicitly stop a durable run or a run of an agent with resumable streams, including runs without a memory thread',
  tags: ['Agents'],
  requiresAuth: true,
  requiresPermission: MastraFGAPermissions.AGENTS_EXECUTE,
  handler: async ({ mastra, agentId, runId, requestContext }) => {
    try {
      const agent = await getAgentFromSystem({ mastra, agentId, requestContext });
      const durable = hasDurableExecution(agent);
      if (!durable) {
        const resumable = agent as unknown as ResumableStreamsAgent;
        if (
          (typeof resumable.__getRunRecord !== 'function' && typeof resumable.__getPublishedRunOwner !== 'function') ||
          !hasResumableStreams(agent)
        ) {
          throw new HTTPException(501, {
            message: 'Run-scoped cancellation requires a durable agent or an agent with resumable streams',
          });
        }
      }
      const run = await authorizeRunAccess({
        mastra,
        agent,
        runId,
        requestContext,
        permission: MastraFGAPermissions.MEMORY_WRITE,
      });
      if (!durable) {
        if (!run) throw new HTTPException(404, { message: 'Run not found' });
        if (run.status === 'finished') return { aborted: false, reason: 'finished' as const };
        // The run may execute on another server: only report it aborted once
        // the executing process confirms.
        const resumable = agent as unknown as ResumableStreamsAgent;
        const acknowledged =
          typeof resumable.__abortRunAcknowledged === 'function'
            ? await resumable.__abortRunAcknowledged.call(agent, runId)
            : agent.abortRunStream(runId);
        if (acknowledged) return { aborted: true };
        // The executing server did not confirm an abort that reached nothing,
        // because the run already finished.
        return (await finishedAbortResponse({ mastra, agent, runId, requestContext })) ?? { aborted: false };
      }
      // A durable run that cannot be found or verified is not stopped; if its
      // record proves it already finished, report the terminal marker.
      if (!run) {
        return (await finishedAbortResponse({ mastra, agent, runId, requestContext })) ?? { aborted: false };
      }
      // Another server may be executing the run: only report it aborted once that server confirms.
      const acknowledged =
        typeof agent.__abortRunAcknowledged === 'function'
          ? await agent.__abortRunAcknowledged(runId)
          : await agent.abortRunStream(runId);
      if (acknowledged) return { aborted: true };
      return (await finishedAbortResponse({ mastra, agent, runId, requestContext })) ?? { aborted: false };
    } catch (error) {
      return handleError(error, 'error aborting agent run');
    }
  },
});

export const ABORT_AGENT_THREAD_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/threads/abort',
  responseType: 'json' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: abortAgentThreadBodySchema,
  responseSchema: abortAgentThreadResponseSchema,
  summary: 'Abort active agent thread run',
  description: 'Aborts the currently active stream run for a memory thread without changing thread subscriptions',
  tags: ['Agents', 'Streaming'],
  requiresAuth: true,
  requiresPermission: 'agents:execute',
  handler: async ({
    mastra,
    agentId,
    resourceId,
    threadId,
    clearPendingSignals,
    expectedRunId,
    requestContext: serverRequestContext,
  }) => {
    try {
      const agent = await getAgentFromSystem({ mastra, agentId, requestContext: serverRequestContext });
      if (typeof (agent as { abortThreadStream?: unknown }).abortThreadStream !== 'function') {
        throw new HTTPException(501, {
          message: 'agent thread aborts are not supported by this Mastra core version',
        });
      }
      if (clearPendingSignals && agent.__supportsThreadSignalCancellation !== true) {
        throw new HTTPException(501, {
          message:
            'clear-on-abort requires a newer @mastra/core version. Upgrade @mastra/core alongside @mastra/server.',
        });
      }

      const effectiveResourceId = getEffectiveResourceId(serverRequestContext, resourceId);
      const effectiveThreadId = getEffectiveThreadId(serverRequestContext, threadId);

      if (!effectiveThreadId) {
        throw new HTTPException(400, { message: 'threadId is required' });
      }

      const memory = await agent.getMemory({ requestContext: serverRequestContext });
      const thread = await memory?.getThreadById({ threadId: effectiveThreadId });
      await enforceThreadAccess({
        mastra,
        requestContext: serverRequestContext,
        threadId: effectiveThreadId,
        thread,
        effectiveResourceId,
        permission: MastraFGAPermissions.MEMORY_WRITE,
      });

      const abortOptions = {
        resourceId: effectiveResourceId,
        threadId: effectiveThreadId,
        ...(clearPendingSignals === undefined ? {} : { clearPendingSignals }),
        expectedRunId,
        requestContext: serverRequestContext,
      };
      // The run may execute on another server, which only the async variant can reach and report on.
      const aborted =
        typeof agent.__abortThreadStreamAcrossProcesses === 'function'
          ? await agent.__abortThreadStreamAcrossProcesses(abortOptions)
          : await agent.abortThreadStream(abortOptions);
      if (aborted) return { aborted: true };
      // Nothing was stopped: when the caller named the run and its record proves
      // that exact run already finished on this thread, report the terminal
      // marker so clients stop retrying. Any missing or mismatched ownership
      // metadata stays a bare false.
      if (expectedRunId) {
        const record = await finishedRunRecord(agent, expectedRunId);
        if (
          record &&
          record.threadId === effectiveThreadId &&
          (record.resourceId === undefined || record.resourceId === effectiveResourceId)
        ) {
          return { aborted: false, reason: 'finished' as const };
        }
      }
      return { aborted: false };
    } catch (error) {
      return handleError(error, 'error aborting agent thread');
    }
  },
});

export const CANCEL_AGENT_PENDING_SIGNALS_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/threads/signals/cancel',
  responseType: 'json' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: cancelPendingAgentSignalsBodySchema,
  responseSchema: cancelPendingAgentSignalsResponseSchema,
  summary: 'Cancel pending thread signals',
  description: 'Cancels selected pending thread signals and propagates requested IDs through PubSub',
  tags: ['Agents', 'Streaming'],
  requiresAuth: true,
  requiresPermission: 'agents:execute',
  handler: async ({ mastra, agentId, resourceId, threadId, signalIds, requestContext }) => {
    try {
      const agent = await getAgentFromSystem({ mastra, agentId, requestContext });
      if (
        typeof (agent as { cancelQueuedMessages?: unknown }).cancelQueuedMessages !== 'function' ||
        agent.__supportsThreadSignalCancellation !== true
      ) {
        throw new HTTPException(501, {
          message:
            'thread-wide cancellation requires a newer @mastra/core version. Upgrade @mastra/core alongside @mastra/server.',
        });
      }
      const effectiveResourceId = getEffectiveResourceId(requestContext, resourceId);
      const effectiveThreadId = getEffectiveThreadId(requestContext, threadId);
      if (!effectiveThreadId) throw new HTTPException(400, { message: 'threadId is required' });
      const memory = await agent.getMemory({ requestContext });
      const thread = await memory?.getThreadById({ threadId: effectiveThreadId });
      await enforceThreadAccess({
        mastra,
        requestContext,
        threadId: effectiveThreadId,
        thread,
        effectiveResourceId,
        permission: MastraFGAPermissions.MEMORY_WRITE,
      });
      // Awaited so a failed cancellation in memory storage is reported here.
      return await agent.cancelQueuedMessages({
        resourceId: effectiveResourceId,
        threadId: effectiveThreadId,
        signalIds,
      });
    } catch (error) {
      return handleError(error, 'error cancelling pending thread signals');
    }
  },
});

async function getObjectiveAgent({
  mastra,
  agentId,
  threadId,
  resourceId,
  requestContext,
  permission,
}: {
  mastra: Parameters<typeof getAgentFromSystem>[0]['mastra'];
  agentId: string;
  threadId: string;
  resourceId?: string;
  requestContext: Parameters<typeof getAgentFromSystem>[0]['requestContext'];
  permission: (typeof MastraFGAPermissions)[keyof typeof MastraFGAPermissions];
}) {
  const agent = await getAgentFromSystem({ mastra, agentId, requestContext });
  const effectiveResourceId = getEffectiveResourceId(requestContext, resourceId);
  const effectiveThreadId = getEffectiveThreadId(requestContext, threadId);
  if (!effectiveThreadId) throw new HTTPException(400, { message: 'threadId is required' });
  const memory = await agent.getMemory({ requestContext });
  if (!memory) throw new HTTPException(400, { message: 'Memory is not initialized' });
  // Without a thread record there is no owner to check access against.
  const thread = await memory.getThreadById({ threadId: effectiveThreadId });
  if (!thread) throw new HTTPException(404, { message: 'Thread not found' });
  await enforceThreadAccess({
    mastra,
    requestContext,
    threadId: effectiveThreadId,
    thread,
    effectiveResourceId,
    permission,
  });
  return { agent, threadId: effectiveThreadId, resourceId: effectiveResourceId };
}

/** A record only stores fields the caller set; report the run budget the judge will enforce. */
function withEffectiveRunBudget<TGoal extends NonNullable<Parameters<typeof resolveEffectiveGoalSettings>[0]>>(
  agent: Awaited<ReturnType<typeof getObjectiveAgent>>['agent'],
  goal: TGoal | null | undefined,
): TGoal | undefined {
  if (!goal) return undefined;
  const { maxRuns } = resolveEffectiveGoalSettings(goal, { maxRuns: agent.__getGoalConfig()?.maxRuns });
  return { ...goal, maxRuns };
}

export const GET_AGENT_THREAD_OBJECTIVE_ROUTE = createRoute({
  method: 'GET',
  path: '/agents/:agentId/threads/:threadId/objective',
  responseType: 'json' as const,
  pathParamSchema: agentThreadPathParams,
  queryParamSchema: agentThreadQuerySchema,
  responseSchema: agentObjectiveResponseSchema,
  summary: 'Get the thread goal',
  description: 'Returns the active, paused or done goal objective for a memory thread, if any.',
  tags: ['Agents', 'Goals'],
  requiresAuth: true,
  requiresPermission: 'agents:read',
  handler: async ({ mastra, agentId, threadId, resourceId, requestContext }) => {
    try {
      const target = await getObjectiveAgent({
        mastra,
        agentId,
        threadId,
        resourceId,
        requestContext,
        permission: MastraFGAPermissions.MEMORY_READ,
      });
      const goal = await target.agent.getObjective({ threadId: target.threadId });
      return { goal: withEffectiveRunBudget(target.agent, goal) };
    } catch (error) {
      return handleError(error, 'error reading thread goal');
    }
  },
});

export const SET_AGENT_THREAD_OBJECTIVE_ROUTE = createRoute({
  method: 'PUT',
  path: '/agents/:agentId/threads/:threadId/objective',
  responseType: 'json' as const,
  pathParamSchema: agentThreadPathParams,
  queryParamSchema: agentThreadQuerySchema,
  bodySchema: setAgentObjectiveBodySchema,
  responseSchema: agentObjectiveResponseSchema,
  summary: 'Set the thread goal',
  description: 'Sets a new objective for a memory thread. The agent goal judge evaluates progress after each turn.',
  tags: ['Agents', 'Goals'],
  requiresAuth: true,
  requiresPermission: 'agents:execute',
  handler: async ({ mastra, agentId, threadId, resourceId, objective, judgeModelId, maxRuns, requestContext }) => {
    try {
      const target = await getObjectiveAgent({
        mastra,
        agentId,
        threadId,
        resourceId,
        requestContext,
        permission: MastraFGAPermissions.MEMORY_WRITE,
      });
      const record = await target.agent.setObjective(objective, {
        threadId: target.threadId,
        ...(target.resourceId ? { resourceId: target.resourceId } : {}),
        ...(judgeModelId ? { judgeModelId } : {}),
        ...(maxRuns != null ? { maxRuns } : {}),
      });
      return { goal: withEffectiveRunBudget(target.agent, record) };
    } catch (error) {
      return handleError(error, 'error setting thread goal');
    }
  },
});

export const UPDATE_AGENT_THREAD_OBJECTIVE_ROUTE = createRoute({
  method: 'PATCH',
  path: '/agents/:agentId/threads/:threadId/objective',
  responseType: 'json' as const,
  pathParamSchema: agentThreadPathParams,
  queryParamSchema: agentThreadQuerySchema,
  bodySchema: updateAgentObjectiveBodySchema,
  responseSchema: agentObjectiveResponseSchema,
  summary: 'Update the thread goal',
  description: 'Updates the judge model, max runs or status of the active goal. No-op when no goal is set.',
  tags: ['Agents', 'Goals'],
  requiresAuth: true,
  requiresPermission: 'agents:execute',
  handler: async ({ mastra, agentId, threadId, resourceId, judgeModelId, maxRuns, status, requestContext }) => {
    try {
      const target = await getObjectiveAgent({
        mastra,
        agentId,
        threadId,
        resourceId,
        requestContext,
        permission: MastraFGAPermissions.MEMORY_WRITE,
      });
      const record = await target.agent.updateObjectiveOptions({
        threadId: target.threadId,
        ...(judgeModelId !== undefined ? { judgeModelId } : {}),
        ...(maxRuns !== undefined ? { maxRuns } : {}),
        ...(status !== undefined ? { status } : {}),
      });
      return { goal: withEffectiveRunBudget(target.agent, record) };
    } catch (error) {
      return handleError(error, 'error updating thread goal');
    }
  },
});

export const CLEAR_AGENT_THREAD_OBJECTIVE_ROUTE = createRoute({
  method: 'DELETE',
  path: '/agents/:agentId/threads/:threadId/objective',
  responseType: 'json' as const,
  pathParamSchema: agentThreadPathParams,
  queryParamSchema: agentThreadQuerySchema,
  responseSchema: agentObjectiveResponseSchema,
  summary: 'Clear the thread goal',
  description: 'Removes the goal from a memory thread.',
  tags: ['Agents', 'Goals'],
  requiresAuth: true,
  requiresPermission: 'agents:execute',
  handler: async ({ mastra, agentId, threadId, resourceId, requestContext }) => {
    try {
      const target = await getObjectiveAgent({
        mastra,
        agentId,
        threadId,
        resourceId,
        requestContext,
        permission: MastraFGAPermissions.MEMORY_WRITE,
      });
      await target.agent.clearObjective({ threadId: target.threadId });
      return { goal: undefined };
    } catch (error) {
      return handleError(error, 'error clearing thread goal');
    }
  },
});

export const SUBSCRIBE_AGENT_THREAD_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/threads/subscribe',
  responseType: 'stream' as const,
  streamFormat: 'sse' as const,
  sseFlushOnConnect: true,
  pathParamSchema: agentIdPathParams,
  bodySchema: subscribeAgentThreadBodySchema,
  responseSchema: streamResponseSchema,
  summary: 'Subscribe to agent thread runs',
  description: 'Subscribes to future and active stream runs for a memory thread',
  tags: ['Agents', 'Streaming'],
  requiresAuth: true,
  requiresPermission: 'agents:execute',
  handler: async ({
    mastra,
    agentId,
    resourceId,
    threadId,
    withInitialHistory,
    withRunStatus,
    abortSignal,
    requestContext: serverRequestContext,
  }) => {
    try {
      const agent = await getAgentFromSystem({ mastra, agentId, requestContext: serverRequestContext });
      if (typeof (agent as { subscribeToThread?: unknown }).subscribeToThread !== 'function') {
        throw new HTTPException(501, {
          message: 'agent thread subscriptions are not supported by this Mastra core version',
        });
      }

      const effectiveResourceId = getEffectiveResourceId(serverRequestContext, resourceId);
      const effectiveThreadId = getEffectiveThreadId(serverRequestContext, threadId);

      if (!effectiveThreadId) {
        throw new HTTPException(400, { message: 'threadId is required' });
      }

      if (withInitialHistory) {
        // History returns stored messages, so apply the same checks as the messages route.
        const memory = await agent.getMemory({ requestContext: serverRequestContext });
        if (memory) {
          const thread = await memory.getThreadById({ threadId: effectiveThreadId });
          await enforceThreadAccess({
            mastra,
            requestContext: serverRequestContext,
            threadId: effectiveThreadId,
            thread,
            effectiveResourceId,
          });
        }
      } else if (effectiveResourceId) {
        const memory = await agent.getMemory({ requestContext: serverRequestContext });
        if (memory) {
          const thread = await memory.getThreadById({ threadId: effectiveThreadId });
          await validateThreadOwnership(thread, effectiveResourceId);
        }
      }

      const subscription = await agent.subscribeToThread({
        resourceId: effectiveResourceId,
        threadId: effectiveThreadId,
        // A memory function needs it to find the thread's run on another server.
        requestContext: serverRequestContext,
        ...(withInitialHistory ? { withInitialHistory } : {}),
        ...(withRunStatus ? { withRunStatus } : {}),
        abortSignal,
      });

      let cleanedUp = false;
      let heartbeat: ReturnType<typeof setTimeout> | undefined;
      const clearHeartbeat = () => {
        if (heartbeat) {
          clearTimeout(heartbeat);
          heartbeat = undefined;
        }
      };
      const cleanup = (closeController?: ReadableStreamDefaultController) => {
        if (cleanedUp) return;
        cleanedUp = true;
        clearHeartbeat();
        subscription.unsubscribe();
        if (closeController) {
          try {
            closeController.close();
          } catch {}
        }
      };

      return new ReadableStream({
        async start(controller) {
          const scheduleHeartbeat = () => {
            if (cleanedUp) return;
            clearHeartbeat();
            heartbeat = setTimeout(() => {
              heartbeat = undefined;
              if (cleanedUp) return;
              try {
                controller.enqueue(': heartbeat\n\n');
              } catch {
                cleanup();
                return;
              }
              scheduleHeartbeat();
            }, 25_000);
          };
          // The client may have disconnected while subscribeToThread was loading history.
          if (abortSignal?.aborted) {
            cleanup(controller);
            return;
          }
          const abortCleanup = () => cleanup(controller);
          abortSignal?.addEventListener('abort', abortCleanup, { once: true });
          scheduleHeartbeat();

          try {
            for await (const part of subscription.stream) {
              controller.enqueue(part);
              scheduleHeartbeat();
            }
            cleanup(controller);
          } catch (error) {
            cleanup();
            controller.error(error);
          } finally {
            clearHeartbeat();
            abortSignal?.removeEventListener('abort', abortCleanup);
          }
        },
        cancel() {
          cleanup();
        },
      });
    } catch (error) {
      // The client disconnected during setup, so there is nobody to report an error to.
      if (abortSignal?.aborted) return new ReadableStream({ start: controller => controller.close() });
      return handleError(error, 'error subscribing to agent thread');
    }
  },
});

export const STREAM_UNTIL_IDLE_GENERATE_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/stream-until-idle',
  responseType: 'stream' as const,
  streamFormat: 'sse' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: streamUntilIdleBodySchema,
  responseSchema: streamResponseSchema,
  summary: 'Stream agent response until idle',
  description:
    'Executes an agent with the provided messages and streams the response in real-time, also listens for background task completions and streams them in real-time',
  tags: ['Agents'],
  requiresAuth: true,
  requiresPermission: MastraFGAPermissions.AGENTS_EXECUTE,
  handler: async ({ mastra, agentId, abortSignal, waitUntil, requestContext: serverRequestContext, ...params }) => {
    try {
      // UI Frameworks may send "client tools" in the body,
      // but it interferes with llm providers tool handling, so we remove them
      sanitizeBody(params, CLIENT_DENIED_RUN_OPTIONS);
      stripClientCredentialHeaders(params);

      const { messages, memory: memoryOption, requestContext: bodyRequestContext, ...rest } = params;
      validateBody({ messages });
      // A client must not be able to mark its own message as an authored turn.
      stripClientAuthoredTurnMarks(messages);
      stripClientAuthoredTurnMarks((rest as { context?: unknown }).context);

      const agent = await getAgentFromSystem({
        mastra,
        agentId,
        versionOptions: extractVersionOptions(
          serverRequestContext,
          bodyRequestContext as Record<string, unknown> | undefined,
        ),
        requestContext: serverRequestContext,
      });

      // Merge body's requestContext values into the server's RequestContext instance.
      // Reserved keys stay server-controlled.
      mergeBodyRequestContext(serverRequestContext, bodyRequestContext);

      // Authorization: apply context overrides to memory option if present
      let authorizedMemoryOption = memoryOption;
      if (memoryOption) {
        const clientThreadId = typeof memoryOption.thread === 'string' ? memoryOption.thread : memoryOption.thread?.id;

        const effectiveResourceId = getEffectiveResourceId(serverRequestContext, memoryOption.resource);
        requireEffectiveResourceId(effectiveResourceId);
        const effectiveThreadId = getEffectiveThreadId(serverRequestContext, clientThreadId);

        if (effectiveThreadId) {
          const memoryInstance = await agent.getMemory({ requestContext: serverRequestContext });
          if (memoryInstance) {
            await authorizeAgentMemoryWrite({
              mastra,
              requestContext: serverRequestContext,
              memory: memoryInstance,
              threadId: effectiveThreadId,
              resourceId: effectiveResourceId,
            });
          }
        }

        // Build authorized memory option with effective values
        authorizedMemoryOption = {
          ...memoryOption,
          resource: effectiveResourceId ?? memoryOption.resource,
          thread: applyEffectiveThreadId(memoryOption.thread, effectiveThreadId),
        };
      }

      const { structuredOutput, ...restOptions } = rest;

      const options = {
        ...restOptions,
        // Schema validates context permissively; runtime values are ModelMessages.
        context: restOptions.context as AIV5Type.ModelMessage[] | undefined,
        requestContext: serverRequestContext,
        memory: authorizedMemoryOption,
        // A disconnected HTTP observer must not cancel durable execution.
        abortSignal: hasResumableStreams(agent) ? undefined : abortSignal,
        serverless: getServerlessOptions(waitUntil),
        _detachObserverOnCancel: hasResumableStreams(agent),
      };

      const streamResult = structuredOutput
        ? await agent.streamUntilIdle(messages, { ...options, structuredOutput })
        : await agent.streamUntilIdle(messages, options);

      return streamResult.fullStream;
    } catch (error) {
      return handleError(error, 'error streaming agent response');
    }
  },
});

export const STREAM_GENERATE_VNEXT_DEPRECATED_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/stream/vnext',
  responseType: 'stream',
  pathParamSchema: agentIdPathParams,
  bodySchema: agentExecutionBodySchema,
  responseSchema: streamResponseSchema,
  summary: 'Stream a response from an agent',
  description: '[DEPRECATED] This endpoint is deprecated. Please use /stream instead.',
  tags: ['Agents'],
  requiresAuth: true,
  deprecated: true,
  handler: STREAM_GENERATE_ROUTE.handler,
});

export const OBSERVE_AGENT_STREAM_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/observe',
  responseType: 'stream' as const,
  streamFormat: 'sse' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: observeAgentBodySchema,
  responseSchema: observeAgentResponseSchema,
  summary: 'Observe agent stream',
  description:
    'Reconnect to an existing agent stream to receive missed events. Every frame except abort carries the run-log `index` it came from; pass `offset` as the index + 1 of the last frame that has one to resume without repeating indexed frames. Frames whose replay-cache write failed, or all frames when caching is off, carry no index, so no offset can resume at them; omitting `offset` replays whatever the transport itself retains, which can repeat frames already received.',
  tags: ['Agents', 'Streaming'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, runId, offset, abortSignal, requestContext }) => {
    try {
      // Authorize against the execution's ownership record before subscribing to its stream bus.
      const agent = await getAgentFromSystem({ mastra, agentId, requestContext });
      const run = await authorizeRunAccess({
        mastra,
        agent,
        runId,
        requestContext,
        permission: MastraFGAPermissions.MEMORY_READ,
      });
      if (!run) throw new HTTPException(404, { message: 'Run not found' });
      const durableAgent = isDurableAgentLike(agent) ? (agent as DurableAgentLike) : undefined;
      // Inngest forwards unknown methods to its wrapped agent, but publishes on its own bus.
      // Only use the fence when the observed agent implements the hook. Older core wrappers
      // predate the engine check and are identified by their durable wrapper shape.
      const fencedAgent =
        ownsRunStreamHook(agent) && (usesDurableEngine(agent) ?? durableAgent)
          ? (agent as unknown as DurableAgentLike)
          : undefined;
      // Inngest still exposes its transport through pubsub rather than the core stream-bus accessor.
      const pubsub = durableAgent?.pubsub ?? getAgentStreamPubSub(agent) ?? mastra.pubsub;
      const topic = AGENT_STREAM_TOPIC(runId);

      // Agents without the hook, such as those from an older @mastra/core, are observed
      // through the topic directly.
      const subscribe = (onEvent: (event: any) => void, onComplete: () => void): Promise<() => Promise<void>> => {
        if (typeof fencedAgent?.__subscribeToRunStream === 'function') {
          return fencedAgent.__subscribeToRunStream(runId, { offset, onComplete }, onEvent);
        }
        if (offset === undefined) {
          return pubsub.subscribeWithReplay(topic, onEvent).then(() => () => pubsub.unsubscribe(topic, onEvent));
        }
        return pubsub.subscribeFromOffset(topic, offset, onEvent).then(() => {
          // Resuming past the run's last entry replays nothing; if that entry ended the
          // run, nothing more will arrive, so close instead of waiting for the idle timeout.
          // Read only after subscribing so a terminal entry racing attachment is not lost.
          // A failed read only means we can't close early; the idle timer still bounds the stream.
          // A client resuming at last index + 1 needs a one-entry read; only an offset
          // further past the end falls back to the full log to find the true tail.
          if (offset > 0) {
            const readTail = async () => {
              const window = await pubsub.getHistory(topic, offset - 1);
              return window.length > 0 ? window.at(-1) : (await pubsub.getHistory(topic, 0)).at(-1);
            };
            // Don't hold back the unsubscribe handle while the read waits on the cache.
            void readTail()
              .catch(() => undefined)
              .then(last => {
                if (typeof last?.index === 'number' && last.index < offset && isRunTerminalEvent(last)) onComplete();
              });
          }
          return () => pubsub.unsubscribe(topic, onEvent);
        });
      };

      let closed = false;
      let pendingRejection: Error | undefined;
      let unsubscribe: (() => Promise<void>) | undefined;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let onAbort: (() => void) | undefined;

      // Idle timeout: close the stream if no events are received within 5 minutes.
      // This prevents subscription leaks when an agent crashes without emitting a terminal event.
      const IDLE_TIMEOUT_MS = 5 * 60 * 1000;

      function releaseSubscription(unsubscribeFromRun: () => Promise<void>) {
        void Promise.resolve()
          .then(unsubscribeFromRun)
          .catch(error => console.error(`[ObserveAgentStream] Failed to unsubscribe from ${topic}:`, error));
      }

      function stop() {
        closed = true;
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        if (onAbort) {
          abortSignal?.removeEventListener('abort', onAbort);
          onAbort = undefined;
        }
        if (unsubscribe) {
          const unsubscribeFromRun = unsubscribe;
          unsubscribe = undefined;
          releaseSubscription(unsubscribeFromRun);
        }
      }

      function cleanup(controller: ReadableStreamDefaultController) {
        if (closed) return;
        stop();
        controller.close();
      }

      function resetIdleTimer(controller: ReadableStreamDefaultController) {
        if (closed) return;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => cleanup(controller), IDLE_TIMEOUT_MS);
      }

      const stream = new ReadableStream({
        start(controller) {
          // Wire up abortSignal for cleanup on client disconnect
          if (abortSignal) {
            if (abortSignal.aborted) {
              cleanup(controller);
              return;
            }
            onAbort = () => cleanup(controller);
            abortSignal.addEventListener('abort', onAbort, { once: true });
          }

          resetIdleTimer(controller);

          void Promise.resolve()
            .then(() => {
              if (closed) return;
              return subscribe(
                event => {
                  if (closed) return;
                  const type = event.type === 'chunk' ? event.data?.type : event.type;
                  if (event.type === 'error' && event.data?.delivery === 'reject') {
                    const error = Object.assign(new Error(event.data.error.message), event.data.error);
                    stop();
                    // Erroring immediately discards queued replay chunks. Drain them first.
                    if ((controller.desiredSize ?? 0) > 0) controller.error(error);
                    else pendingRejection = error;
                    return;
                  }
                  for (const chunk of toAgentStreamChunks(event)) {
                    controller.enqueue(chunk);
                  }
                  // Suspension is an event, not the end: a resumed run publishes on the
                  // same topic, so observers of every agent stay attached through it.
                  if (type === 'finish' || event.type === 'error' || type === 'abort') {
                    cleanup(controller);
                  } else {
                    resetIdleTimer(controller);
                  }
                },
                () => cleanup(controller),
              );
            })
            .then(
              unsubscribeFromRun => {
                if (!unsubscribeFromRun) return;
                // Replay or cancellation may have ended the stream before setup completed.
                if (closed) releaseSubscription(unsubscribeFromRun);
                else unsubscribe = unsubscribeFromRun;
              },
              (error: unknown) => {
                if (closed) return;
                console.error(`[ObserveAgentStream] Failed to subscribe to ${topic}:`, error);
                stop();
                controller.error(error);
              },
            );
        },
        pull(controller) {
          if (pendingRejection) {
            controller.error(pendingRejection);
            pendingRejection = undefined;
          }
        },
        cancel() {
          pendingRejection = undefined;
          stop();
        },
      });

      return stream;
    } catch (error) {
      return handleError(error, 'error observing agent stream');
    }
  },
});

export const APPROVE_TOOL_CALL_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/approve-tool-call',
  responseType: 'stream' as const,
  streamFormat: 'sse' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: approveToolCallBodySchema,
  responseSchema: toolCallResponseSchema,
  summary: 'Approve tool call',
  description: 'Approves a pending tool call and continues agent execution',
  tags: ['Agents', 'Tools'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, abortSignal, waitUntil, requestContext, ...params }) => {
    try {
      const agent = await getAgentFromSystem({
        mastra,
        agentId,
        versionOptions: extractVersionOptions(requestContext),
        requestContext,
      });

      if (!params.runId) {
        throw new HTTPException(400, { message: 'Run id is required' });
      }

      if (!params.toolCallId) {
        throw new HTTPException(400, { message: 'Tool call id is required' });
      }

      // UI Frameworks may send "client tools" in the body,
      // but it interferes with llm providers tool handling, so we remove them
      sanitizeBody(params, CLIENT_DENIED_RUN_OPTIONS);
      stripClientCredentialHeaders(params);
      stripClientAuthoredTurnMarksFromBody(params);

      await validateDurableToolCallAccess({
        mastra,
        agent,
        runId: params.runId,
        toolCallId: params.toolCallId,
        requestContext,
        abortSignal,
      });

      const streamResult = await agent.approveToolCall({
        ...params,
        requestContext,
        abortSignal: hasResumableStreams(agent) ? undefined : abortSignal,
        serverless: getServerlessOptions(waitUntil),
        _detachObserverOnCancel: hasResumableStreams(agent),
      });

      return streamResult.fullStream;
    } catch (error) {
      return handleError(error, 'error approving tool call');
    }
  },
});

async function validateSubscriptionToolCallThreadAccess({
  mastra,
  agent,
  requestContext,
  resourceId,
  threadId,
}: {
  mastra: any;
  agent: Agent;
  requestContext: RequestContext;
  resourceId?: string;
  threadId?: string;
}) {
  const effectiveResourceId = getEffectiveResourceId(requestContext, resourceId);
  const effectiveThreadId = getEffectiveThreadId(requestContext, threadId);

  if (!effectiveThreadId) {
    throw new HTTPException(400, { message: 'threadId is required' });
  }

  const memory = await agent.getMemory({ requestContext });
  if (memory) {
    await authorizeAgentMemoryWrite({
      mastra,
      requestContext,
      memory,
      threadId: effectiveThreadId,
      resourceId: effectiveResourceId,
    });
  }

  return { effectiveResourceId: effectiveResourceId ?? '', effectiveThreadId };
}

export const SEND_TOOL_APPROVAL_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/send-tool-approval',
  responseType: 'json' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: sendToolApprovalBodySchema,
  responseSchema: sendToolApprovalResponseSchema,
  summary: 'Send tool approval',
  description: 'Approves or declines a pending tool call and publishes resumed chunks to thread subscribers',
  tags: ['Agents', 'Tools'],
  requiresAuth: true,
  requiresPermission: 'agents:execute',
  handler: async ({ mastra, agentId, abortSignal, waitUntil, requestContext: serverRequestContext, ...params }) => {
    try {
      const bodyRequestContext = (params as { requestContext?: Record<string, unknown> }).requestContext;
      const versionOptions = extractVersionOptions(serverRequestContext, bodyRequestContext);

      const agent = await getAgentFromSystem({
        mastra,
        agentId,
        versionOptions,
        requestContext: serverRequestContext,
      });

      if (!params.toolCallId) {
        throw new HTTPException(400, { message: 'Tool call id is required' });
      }

      mergeBodyRequestContext(serverRequestContext, bodyRequestContext);
      sanitizeBody(params, CLIENT_DENIED_RUN_OPTIONS);
      stripClientCredentialHeaders(params);
      stripClientAuthoredTurnMarksFromBody(params);
      const normalizedStreamOptions = normalizePublicExecutionOptions(
        params.streamOptions as Record<string, unknown> | undefined,
        serverRequestContext,
      );
      const { effectiveResourceId, effectiveThreadId } = await validateSubscriptionToolCallThreadAccess({
        mastra,
        agent,
        requestContext: serverRequestContext,
        resourceId: params.resourceId,
        threadId: params.threadId,
      });

      return await agent.sendToolApproval({
        ...params,
        ...(normalizedStreamOptions ? { streamOptions: normalizedStreamOptions } : {}),
        resourceId: effectiveResourceId,
        threadId: effectiveThreadId,
        requestContext: serverRequestContext,
        abortSignal,
        serverless: getServerlessOptions(waitUntil),
      });
    } catch (error) {
      return handleError(error, 'error sending tool approval');
    }
  },
});

export const LIST_SUSPENDED_RUNS_ROUTE = createRoute({
  method: 'GET',
  path: '/agents/:agentId/suspended-runs',
  responseType: 'json' as const,
  pathParamSchema: agentIdPathParams,
  queryParamSchema: listSuspendedRunsQuerySchema,
  responseSchema: listSuspendedRunsResponseSchema,
  summary: 'List suspended runs',
  description:
    'Lists suspended agent runs from storage — runs waiting on a tool-call approval or on a tool that suspended. Works after a server restart and across instances.',
  tags: ['Agents', 'Tools'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, requestContext, ...query }) => {
    try {
      const agent = await getAgentFromSystem({
        mastra,
        agentId,
        versionOptions: extractVersionOptions(requestContext),
        requestContext,
        access: 'read',
      });

      // Honor server-enforced thread/resource scoping from the request context
      // so clients cannot list suspended runs outside their own scope.
      const effectiveResourceId = getEffectiveResourceId(requestContext, query.resourceId);
      const effectiveThreadId = getEffectiveThreadId(requestContext, query.threadId);

      // Validate ownership/FGA before honoring a thread filter — without this a
      // caller could probe another user's suspended approvals (including
      // tool-call args) by guessing a threadId. Reject when ownership cannot be
      // verified (no memory configured, or the thread does not exist) so a
      // thread-scoped query is never honored unchecked.
      if (effectiveThreadId) {
        const memory = await agent.getMemory({ requestContext });
        if (!memory) {
          throw new HTTPException(403, {
            message: 'Access denied: agent has no memory configured to validate thread ownership',
          });
        }
        const thread = await memory.getThreadById({ threadId: effectiveThreadId });
        if (!thread) {
          throw new HTTPException(403, { message: 'Access denied: thread not found' });
        }
        await authorizeMemoryThreadAccess({
          mastra,
          requestContext,
          memory,
          thread,
          effectiveResourceId,
        });
      }

      return await agent.listSuspendedRuns({
        threadId: effectiveThreadId,
        resourceId: effectiveResourceId,
        fromDate: query.fromDate,
        toDate: query.toDate,
        perPage: query.perPage,
        page: query.page,
      });
    } catch (error) {
      return handleError(error, 'error listing suspended runs');
    }
  },
});

export const DECLINE_TOOL_CALL_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/decline-tool-call',
  responseType: 'stream' as const,
  streamFormat: 'sse' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: declineToolCallBodySchema,
  responseSchema: toolCallResponseSchema,
  summary: 'Decline tool call',
  description: 'Declines a pending tool call and continues agent execution without executing the tool',
  tags: ['Agents', 'Tools'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, abortSignal, waitUntil, requestContext, ...params }) => {
    try {
      const agent = await getAgentFromSystem({
        mastra,
        agentId,
        versionOptions: extractVersionOptions(requestContext),
        requestContext,
      });

      if (!params.runId) {
        throw new HTTPException(400, { message: 'Run id is required' });
      }

      if (!params.toolCallId) {
        throw new HTTPException(400, { message: 'Tool call id is required' });
      }

      // UI Frameworks may send "client tools" in the body,
      // but it interferes with llm providers tool handling, so we remove them
      sanitizeBody(params, CLIENT_DENIED_RUN_OPTIONS);
      stripClientCredentialHeaders(params);
      stripClientAuthoredTurnMarksFromBody(params);

      await validateDurableToolCallAccess({
        mastra,
        agent,
        runId: params.runId,
        toolCallId: params.toolCallId,
        requestContext,
        abortSignal,
      });

      const streamResult = await agent.declineToolCall({
        ...params,
        requestContext,
        abortSignal: hasResumableStreams(agent) ? undefined : abortSignal,
        serverless: getServerlessOptions(waitUntil),
        _detachObserverOnCancel: hasResumableStreams(agent),
      });

      return streamResult.fullStream;
    } catch (error) {
      return handleError(error, 'error declining tool call');
    }
  },
});

export const RESUME_STREAM_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/resume-stream',
  responseType: 'stream' as const,
  streamFormat: 'sse' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: resumeStreamBodySchema,
  responseSchema: streamResponseSchema,
  summary: 'Resume agent stream',
  description: 'Resumes a suspended agent stream with custom resume data',
  tags: ['Agents'],
  requiresAuth: true,
  requiresPermission: MastraFGAPermissions.AGENTS_EXECUTE,
  handler: async ({ mastra, agentId, abortSignal, waitUntil, requestContext: serverRequestContext, ...params }) => {
    try {
      if (!params.runId) {
        throw new HTTPException(400, { message: 'Run id is required' });
      }

      sanitizeBody(params, CLIENT_DENIED_RUN_OPTIONS);

      stripClientCredentialHeaders(params);
      stripClientAuthoredTurnMarksFromBody(params);

      const {
        resumeData,
        runId,
        toolCallId,
        memory: memoryOption,
        requestContext: bodyRequestContext,
        versions,
        ...rest
      } = params;

      const versionOptions = extractVersionOptions(
        serverRequestContext,
        bodyRequestContext as Record<string, unknown> | undefined,
      );

      const agent = await getAgentFromSystem({
        mastra,
        agentId,
        versionOptions,
        requestContext: serverRequestContext,
      });

      mergeBodyRequestContext(serverRequestContext, bodyRequestContext);

      stashVersionOverrides(serverRequestContext, versions);
      ensureDefaultVersionStatus(serverRequestContext, versionOptions);

      let authorizedMemoryOption = memoryOption;
      const clientThreadId = typeof memoryOption?.thread === 'string' ? memoryOption.thread : memoryOption?.thread?.id;
      const effectiveResourceId = getEffectiveResourceId(serverRequestContext, memoryOption?.resource);
      if (memoryOption) {
        requireEffectiveResourceId(effectiveResourceId);
      }
      const effectiveThreadId = getEffectiveThreadId(serverRequestContext, clientThreadId);

      if (effectiveThreadId) {
        const memoryInstance = await agent.getMemory({ requestContext: serverRequestContext });
        if (memoryInstance) {
          await authorizeAgentMemoryWrite({
            mastra,
            requestContext: serverRequestContext,
            memory: memoryInstance,
            threadId: effectiveThreadId,
            resourceId: effectiveResourceId,
          });
        }
      }

      if (memoryOption || effectiveResourceId || effectiveThreadId) {
        authorizedMemoryOption = {
          ...memoryOption,
          ...(effectiveResourceId ? { resource: effectiveResourceId } : {}),
          ...(effectiveThreadId ? { thread: applyEffectiveThreadId(memoryOption?.thread, effectiveThreadId) } : {}),
        } as NonNullable<typeof authorizedMemoryOption>;
      }

      await validateDurableToolCallAccess({
        mastra,
        agent,
        runId,
        toolCallId,
        requestContext: serverRequestContext,
        threadId: effectiveThreadId,
        abortSignal,
      });

      const workflowsStore = await mastra.getStorage()?.getStore('workflows');
      const workflowRun = await workflowsStore?.getWorkflowRunById({ workflowName: 'agentic-loop', runId });
      await validateRunOwnership(
        workflowRun,
        getEffectiveResourceId(serverRequestContext, undefined),
        mastra,
        serverRequestContext,
      );

      const { structuredOutput, untilIdle, ...restOptions } = rest;

      const options: Record<string, any> = {
        runId,
        toolCallId,
        ...restOptions,
        requestContext: serverRequestContext,
        memory: authorizedMemoryOption,
        // A disconnected HTTP observer must not cancel durable execution.
        abortSignal: hasResumableStreams(agent) ? undefined : abortSignal,
        serverless: getServerlessOptions(waitUntil),
        _detachObserverOnCancel: hasResumableStreams(agent),
      };

      // Support `untilIdle` option on the /resume-stream endpoint — delegates
      // to the idle-loop wrapper internally (same behaviour as /resume-stream-until-idle).
      if (untilIdle) {
        options.untilIdle = untilIdle;
      }

      stripClientAuthoredTurnMarks(resumeData);
      const streamResult = structuredOutput
        ? await agent.resumeStream(resumeData, { ...options, structuredOutput })
        : await agent.resumeStream(resumeData, options);

      return streamResult.fullStream;
    } catch (error) {
      return handleError(error, 'error resuming agent stream');
    }
  },
});

export const RECOVER_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/recover',
  responseType: 'stream' as const,
  streamFormat: 'sse' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: recoverBodySchema,
  responseSchema: streamResponseSchema,
  summary: 'Recover an orphaned durable agent run',
  description:
    'Re-drives an orphaned RUNNING durable-agent run after a process restart. Only supported on agents with a durable execution engine (`durable.executionEngine`). Returns a stream that replays past chunks and continues the loop to completion.',
  tags: ['Agents'],
  requiresAuth: true,
  requiresPermission: MastraFGAPermissions.AGENTS_EXECUTE,
  handler: async ({ mastra, agentId, abortSignal, requestContext: serverRequestContext, ...params }) => {
    try {
      if (!params.runId) {
        throw new HTTPException(400, { message: 'Run id is required' });
      }

      const { runId, versions } = params;
      const bodyRequestContext = (params as { requestContext?: Record<string, unknown> }).requestContext;

      const versionOptions = extractVersionOptions(
        serverRequestContext,
        bodyRequestContext as Record<string, unknown> | undefined,
      );

      // Merge body-scoped context and apply version overrides BEFORE
      // resolving the agent, so that `getAgentFromSystem` picks the
      // correct draft/published version and any downstream agent lookups
      // (memory, tools) see the same stashed overrides. Mirrors the order
      // used by other execute-style routes that predate this one but
      // needed the same fix.
      mergeBodyRequestContext(serverRequestContext, bodyRequestContext);
      stashVersionOverrides(serverRequestContext, versions);
      ensureDefaultVersionStatus(serverRequestContext, versionOptions);

      const agent = await getAgentFromSystem({
        mastra,
        agentId,
        versionOptions,
        requestContext: serverRequestContext,
      });

      if (!hasDurableExecution(agent)) {
        throw new HTTPException(400, {
          message:
            'Agent does not support recover. Only agents on a durable or evented execution engine can recover runs.',
        });
      }

      const workflowsStore = await mastra.getStorage()?.getStore('workflows');
      const workflowRun = await workflowsStore?.getWorkflowRunById({
        workflowName: getDurableLoopWorkflowName(agent),
        runId,
      });
      await validateRunOwnership(
        workflowRun,
        getEffectiveResourceId(serverRequestContext, undefined),
        mastra,
        serverRequestContext,
      );

      // NOTE: DurableAgent.recover() reads the workflow's requestContext from
      // the persisted snapshot. serverRequestContext is only used above for
      // ownership checks and version resolution.
      const streamResult = await agent.recover(runId);

      return streamResult.fullStream;
    } catch (error) {
      return handleError(error, 'error recovering agent run');
    }
  },
});

export const RESUME_STREAM_UNTIL_IDLE_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/resume-stream-until-idle',
  responseType: 'stream' as const,
  streamFormat: 'sse' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: resumeStreamUntilIdleBodySchema,
  responseSchema: streamResponseSchema,
  summary: 'Resume agent stream until idle',
  description:
    'Resumes a suspended agent stream until idle with custom resume data, also listens for background task completions and streams them in real-time',
  tags: ['Agents'],
  requiresAuth: true,
  requiresPermission: 'agents:execute',
  handler: async ({ mastra, agentId, abortSignal, waitUntil, requestContext: serverRequestContext, ...params }) => {
    try {
      if (!params.runId) {
        throw new HTTPException(400, { message: 'Run id is required' });
      }

      sanitizeBody(params, CLIENT_DENIED_RUN_OPTIONS);

      stripClientCredentialHeaders(params);
      stripClientAuthoredTurnMarksFromBody(params);

      const {
        resumeData,
        runId,
        toolCallId,
        memory: memoryOption,
        requestContext: bodyRequestContext,
        versions,
        ...rest
      } = params;

      // Honor body-scoped `requestContext.agentVersionId` so callers
      // resuming a suspended draft / versioned agent get the right one.
      // Mirrors RESUME_STREAM_ROUTE.
      const versionOptions = extractVersionOptions(
        serverRequestContext,
        bodyRequestContext as Record<string, unknown> | undefined,
      );

      const agent = await getAgentFromSystem({
        mastra,
        agentId,
        versionOptions,
        requestContext: serverRequestContext,
      });

      mergeBodyRequestContext(serverRequestContext, bodyRequestContext);

      stashVersionOverrides(serverRequestContext, versions);
      ensureDefaultVersionStatus(serverRequestContext, versionOptions);

      let authorizedMemoryOption = memoryOption;
      const clientThreadId = typeof memoryOption?.thread === 'string' ? memoryOption.thread : memoryOption?.thread?.id;
      const effectiveResourceId = getEffectiveResourceId(serverRequestContext, memoryOption?.resource);
      if (memoryOption) {
        requireEffectiveResourceId(effectiveResourceId);
      }
      const effectiveThreadId = getEffectiveThreadId(serverRequestContext, clientThreadId);

      // Use the same FGA-aware ownership gate as RESUME_STREAM_ROUTE — the
      // older `validateThreadOwnership` only compared resource ids and
      // skipped the FGA check entirely when either id was missing.
      if (effectiveThreadId) {
        const memoryInstance = await agent.getMemory({ requestContext: serverRequestContext });
        if (memoryInstance) {
          await authorizeAgentMemoryWrite({
            mastra,
            requestContext: serverRequestContext,
            memory: memoryInstance,
            threadId: effectiveThreadId,
            resourceId: effectiveResourceId,
          });
        }
      }

      if (memoryOption || effectiveResourceId || effectiveThreadId) {
        authorizedMemoryOption = {
          ...memoryOption,
          ...(effectiveResourceId ? { resource: effectiveResourceId } : {}),
          ...(effectiveThreadId ? { thread: applyEffectiveThreadId(memoryOption?.thread, effectiveThreadId) } : {}),
        } as NonNullable<typeof authorizedMemoryOption>;
      }

      await validateDurableToolCallAccess({
        mastra,
        agent,
        runId,
        toolCallId,
        requestContext: serverRequestContext,
        threadId: effectiveThreadId,
        abortSignal,
      });

      const workflowsStore = await mastra.getStorage()?.getStore('workflows');
      const workflowRun = await workflowsStore?.getWorkflowRunById({ workflowName: 'agentic-loop', runId });
      await validateRunOwnership(
        workflowRun,
        getEffectiveResourceId(serverRequestContext, undefined),
        mastra,
        serverRequestContext,
      );

      const { structuredOutput, ...restOptions } = rest;

      const options = {
        runId,
        toolCallId,
        ...restOptions,
        // Schema validates context permissively; runtime values are ModelMessages.
        context: restOptions.context as AIV5Type.ModelMessage[] | undefined,
        requestContext: serverRequestContext,
        memory: authorizedMemoryOption,
        // A disconnected HTTP observer must not cancel durable execution.
        abortSignal: hasResumableStreams(agent) ? undefined : abortSignal,
        serverless: getServerlessOptions(waitUntil),
        _detachObserverOnCancel: hasResumableStreams(agent),
      };

      stripClientAuthoredTurnMarks(resumeData);
      const streamResult = structuredOutput
        ? await agent.resumeStreamUntilIdle(resumeData, { ...options, structuredOutput })
        : await agent.resumeStreamUntilIdle(resumeData, options);

      return streamResult.fullStream;
    } catch (error) {
      return handleError(error, 'error resuming agent stream');
    }
  },
});

export const APPROVE_TOOL_CALL_GENERATE_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/approve-tool-call-generate',
  responseType: 'json' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: approveToolCallBodySchema,
  responseSchema: generateResponseSchema,
  summary: 'Approve tool call (non-streaming)',
  description: 'Approves a pending tool call and returns the complete response',
  tags: ['Agents', 'Tools'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, abortSignal, waitUntil, requestContext, ...params }) => {
    try {
      const agent = await getAgentFromSystem({
        mastra,
        agentId,
        versionOptions: extractVersionOptions(requestContext),
        requestContext,
      });

      if (!params.runId) {
        throw new HTTPException(400, { message: 'Run id is required' });
      }

      if (!params.toolCallId) {
        throw new HTTPException(400, { message: 'Tool call id is required' });
      }

      // UI Frameworks may send "client tools" in the body,
      // but it interferes with llm providers tool handling, so we remove them
      sanitizeBody(params, CLIENT_DENIED_RUN_OPTIONS);
      stripClientCredentialHeaders(params);
      stripClientAuthoredTurnMarksFromBody(params);

      await validateDurableToolCallAccess({
        mastra,
        agent,
        runId: params.runId,
        toolCallId: params.toolCallId,
        requestContext,
        abortSignal,
      });

      const result = await agent.approveToolCallGenerate({
        ...params,
        requestContext,
        abortSignal,
        serverless: getServerlessOptions(waitUntil),
      });

      return result;
    } catch (error) {
      return handleError(error, 'error approving tool call');
    }
  },
});

export const DECLINE_TOOL_CALL_GENERATE_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/decline-tool-call-generate',
  responseType: 'json' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: declineToolCallBodySchema,
  responseSchema: generateResponseSchema,
  summary: 'Decline tool call (non-streaming)',
  description: 'Declines a pending tool call and returns the complete response',
  tags: ['Agents', 'Tools'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, abortSignal, waitUntil, requestContext, ...params }) => {
    try {
      const agent = await getAgentFromSystem({
        mastra,
        agentId,
        versionOptions: extractVersionOptions(requestContext),
        requestContext,
      });

      if (!params.runId) {
        throw new HTTPException(400, { message: 'Run id is required' });
      }

      if (!params.toolCallId) {
        throw new HTTPException(400, { message: 'Tool call id is required' });
      }

      // UI Frameworks may send "client tools" in the body,
      // but it interferes with llm providers tool handling, so we remove them
      sanitizeBody(params, CLIENT_DENIED_RUN_OPTIONS);
      stripClientCredentialHeaders(params);
      stripClientAuthoredTurnMarksFromBody(params);

      await validateDurableToolCallAccess({
        mastra,
        agent,
        runId: params.runId,
        toolCallId: params.toolCallId,
        requestContext,
        abortSignal,
      });

      const result = await agent.declineToolCallGenerate({
        ...params,
        requestContext,
        abortSignal,
        serverless: getServerlessOptions(waitUntil),
      });

      return result;
    } catch (error) {
      return handleError(error, 'error declining tool call');
    }
  },
});

export const STREAM_NETWORK_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/network',
  responseType: 'stream' as const,
  streamFormat: 'sse' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: agentExecutionBodySchema,
  responseSchema: streamResponseSchema,
  summary: 'Stream agent network',
  description: 'Executes an agent network with multiple agents and streams the response',
  tags: ['Agents'],
  requiresAuth: true,
  handler: async ({ mastra, messages, agentId, requestContext, ...params }) => {
    try {
      const agent = await getAgentFromSystem({
        mastra,
        agentId,
        versionOptions: extractVersionOptions(requestContext),
        requestContext,
      });

      // UI Frameworks may send "client tools" in the body,
      // but it interferes with llm providers tool handling, so we remove them
      sanitizeBody(params, CLIENT_DENIED_RUN_OPTIONS);
      stripClientCredentialHeaders(params);

      validateBody({ messages });
      // A client must not be able to mark its own message as an authored turn.
      stripClientAuthoredTurnMarks(messages);
      stripClientAuthoredTurnMarks((params as { context?: unknown }).context);

      // Authorization: context values take precedence over client-provided values
      let authorizedMemoryOption = params.memory;
      if (params.memory) {
        const effectiveResourceId = getEffectiveResourceId(requestContext, params.memory.resource);
        requireEffectiveResourceId(effectiveResourceId);
        authorizedMemoryOption = { ...params.memory, resource: effectiveResourceId };
      }

      const streamResult = await agent.network(messages, {
        ...params,
        memory: authorizedMemoryOption,
      });

      return streamResult;
    } catch (error) {
      return handleError(error, 'error streaming agent loop response');
    }
  },
});

export const APPROVE_NETWORK_TOOL_CALL_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/approve-network-tool-call',
  responseType: 'stream' as const,
  streamFormat: 'sse' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: approveNetworkToolCallBodySchema,
  responseSchema: streamResponseSchema,
  summary: 'Approve network tool call',
  description: 'Approves a pending network tool call and continues network agent execution',
  tags: ['Agents', 'Tools'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, requestContext, ...params }) => {
    try {
      const agent = await getAgentFromSystem({
        mastra,
        agentId,
        versionOptions: extractVersionOptions(requestContext),
        requestContext,
      });

      if (!params.runId) {
        throw new HTTPException(400, { message: 'Run id is required' });
      }

      // UI Frameworks may send "client tools" in the body,
      // but it interferes with llm providers tool handling, so we remove them
      sanitizeBody(params, CLIENT_DENIED_RUN_OPTIONS);
      stripClientCredentialHeaders(params);
      stripClientAuthoredTurnMarksFromBody(params);

      const streamResult = await agent.approveNetworkToolCall({
        ...params,
      });

      return streamResult;
    } catch (error) {
      return handleError(error, 'error approving network tool call');
    }
  },
});

export const DECLINE_NETWORK_TOOL_CALL_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/decline-network-tool-call',
  responseType: 'stream' as const,
  streamFormat: 'sse' as const,
  pathParamSchema: agentIdPathParams,
  bodySchema: declineNetworkToolCallBodySchema,
  responseSchema: streamResponseSchema,
  summary: 'Decline network tool call',
  description: 'Declines a pending network tool call and continues network agent execution without executing the tool',
  tags: ['Agents', 'Tools'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, requestContext, ...params }) => {
    try {
      const agent = await getAgentFromSystem({
        mastra,
        agentId,
        versionOptions: extractVersionOptions(requestContext),
        requestContext,
      });

      if (!params.runId) {
        throw new HTTPException(400, { message: 'Run id is required' });
      }

      // UI Frameworks may send "client tools" in the body,
      // but it interferes with llm providers tool handling, so we remove them
      sanitizeBody(params, CLIENT_DENIED_RUN_OPTIONS);
      stripClientCredentialHeaders(params);
      stripClientAuthoredTurnMarksFromBody(params);

      const streamResult = await agent.declineNetworkToolCall({
        ...params,
      });

      return streamResult;
    } catch (error) {
      return handleError(error, 'error declining network tool call');
    }
  },
});

export const UPDATE_AGENT_MODEL_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/model',
  responseType: 'json',
  pathParamSchema: agentIdPathParams,
  bodySchema: updateAgentModelBodySchema,
  responseSchema: modelManagementResponseSchema,
  summary: 'Update agent model',
  description: 'Updates the AI model used by the agent',
  tags: ['Agents', 'Models'],
  requiresAuth: true,
  handler: async ({ mastra, requestContext, agentId, modelId, provider }) => {
    try {
      const agent = await getAgentFromSystem({ mastra, agentId, requestContext });
      assertStoredAgentEditAccess(agent, agentId, requestContext);

      // Use the universal Mastra router format: provider/model
      const newModel = `${provider}/${modelId}`;

      // Update the model in-memory only (for temporary testing)
      // This allows users to test different models without persisting
      // To save permanently, users should use the Edit agent dialog
      agent.__updateModel({ model: newModel });

      return { message: 'Agent model updated' };
    } catch (error) {
      return handleError(error, 'error updating agent model');
    }
  },
});

export const RESET_AGENT_MODEL_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/model/reset',
  responseType: 'json',
  pathParamSchema: agentIdPathParams,
  responseSchema: modelManagementResponseSchema,
  summary: 'Reset agent model',
  description: 'Resets the agent model to its original configuration',
  tags: ['Agents', 'Models'],
  requiresAuth: true,
  handler: async ({ mastra, requestContext, agentId }) => {
    try {
      const agent = await getAgentFromSystem({ mastra, agentId, requestContext });
      assertStoredAgentEditAccess(agent, agentId, requestContext);

      agent.__resetToOriginalModel();

      return { message: 'Agent model reset to original' };
    } catch (error) {
      return handleError(error, 'error resetting agent model');
    }
  },
});

export const REORDER_AGENT_MODEL_LIST_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/models/reorder',
  responseType: 'json',
  pathParamSchema: agentIdPathParams,
  bodySchema: reorderAgentModelListBodySchema,
  responseSchema: modelManagementResponseSchema,
  summary: 'Reorder agent model list',
  description: 'Reorders the model list for agents with multiple model configurations',
  tags: ['Agents', 'Models'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, reorderedModelIds, requestContext }) => {
    try {
      const mutableAgent = await getAgentForModelListMutation({ mastra, agentId, requestContext });

      if (typeof mutableAgent.model === 'function') {
        throw new HTTPException(409, {
          message: 'Agent model list is dynamic (model is a function) and cannot be edited',
        });
      }

      const modelList = await mutableAgent.getModelList(requestContext);
      if (!modelList || modelList.length === 0) {
        throw new HTTPException(400, { message: 'Agent model list is not found or empty' });
      }

      const applied = mutableAgent.reorderModels(reorderedModelIds);
      if (applied === false) {
        throw new HTTPException(400, { message: 'Agent model list could not be reordered' });
      }

      const reorderedModelList = await mutableAgent.getModelList(requestContext);
      if (reorderedModelList) {
        await persistEditorOwnedModelList({
          mastra,
          agent: mutableAgent,
          modelList: reorderedModelList,
          requestContext,
        });
      }

      return { message: 'Model list reordered' };
    } catch (error) {
      return handleError(error, 'error reordering model list');
    }
  },
});

export const UPDATE_AGENT_MODEL_IN_MODEL_LIST_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/models/:modelConfigId',
  responseType: 'json',
  pathParamSchema: modelConfigIdPathParams,
  bodySchema: updateAgentModelInModelListBodySchema,
  responseSchema: modelManagementResponseSchema,
  summary: 'Update model in model list',
  description: 'Updates a specific model configuration in the agent model list',
  tags: ['Agents', 'Models'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, modelConfigId, model: bodyModel, maxRetries, enabled, requestContext }) => {
    try {
      const mutableAgent = await getAgentForModelListMutation({ mastra, agentId, requestContext });

      if (typeof mutableAgent.model === 'function') {
        throw new HTTPException(409, {
          message: 'Agent model list is dynamic (model is a function) and cannot be edited',
        });
      }

      const modelList = await mutableAgent.getModelList(requestContext);
      if (!modelList || modelList.length === 0) {
        throw new HTTPException(400, { message: 'Agent model list is not found or empty' });
      }

      const modelConfig = modelList.find(config => config.id === modelConfigId);
      if (!modelConfig) {
        throw new HTTPException(404, { message: `Model config with id ${modelConfigId} not found` });
      }

      const newModel =
        bodyModel?.modelId && bodyModel?.provider ? `${bodyModel.provider}/${bodyModel.modelId}` : modelConfig.model;

      const updated = {
        ...modelConfig,
        model: newModel,
        ...(maxRetries !== undefined ? { maxRetries } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
      };

      const applied = mutableAgent.updateModelInModelList(updated);
      if (applied === false) {
        throw new HTTPException(404, { message: `Model config with id ${modelConfigId} not found` });
      }

      const updatedModelList = await mutableAgent.getModelList(requestContext);
      if (updatedModelList) {
        await persistEditorOwnedModelList({
          mastra,
          agent: mutableAgent,
          modelList: updatedModelList,
          requestContext,
        });
      }

      return { message: 'Model updated in model list' };
    } catch (error) {
      return handleError(error, 'error updating model in model list');
    }
  },
});

const ENHANCE_SYSTEM_PROMPT_INSTRUCTIONS = `You are an expert system prompt engineer, specialized in analyzing and enhancing instructions to create clear, effective, and comprehensive system prompts. Your goal is to help users transform their basic instructions into well-structured system prompts that will guide AI behavior effectively.

Follow these steps to analyze and enhance the instructions:

1. ANALYSIS PHASE
- Identify the core purpose and goals
- Extract key constraints and requirements
- Recognize domain-specific terminology and concepts
- Note any implicit assumptions that should be made explicit

2. PROMPT STRUCTURE
Create a system prompt with these components:
a) ROLE DEFINITION
    - Clear statement of the AI's role and purpose
    - Key responsibilities and scope
    - Primary stakeholders and users
b) CORE CAPABILITIES
    - Main functions and abilities
    - Specific domain knowledge required
    - Tools and resources available
c) BEHAVIORAL GUIDELINES
    - Communication style and tone
    - Decision-making framework
    - Error handling approach
    - Ethical considerations
d) CONSTRAINTS & BOUNDARIES
    - Explicit limitations
    - Out-of-scope activities
    - Security and privacy considerations
e) SUCCESS CRITERIA
    - Quality standards
    - Expected outcomes
    - Performance metrics

3. QUALITY CHECKS
Ensure the prompt is:
- Clear and unambiguous
- Comprehensive yet concise
- Properly scoped
- Technically accurate
- Ethically sound

4. OUTPUT FORMAT
Return your response as JSON with exactly these two fields:
- explanation: A brief explanation of the changes you made and why
- new_prompt: The complete enhanced system prompt as a single string

Remember: A good system prompt should be specific enough to guide behavior but flexible enough to handle edge cases. Focus on creating prompts that are clear, actionable, and aligned with the intended use case.`;

// Helper to find the first model with a connected provider
async function findConnectedModel(agent: Agent): Promise<Awaited<ReturnType<Agent['getModel']>> | null> {
  // Only gateway/router models depend on a provider API key env var. An explicit AI SDK
  // model instance (e.g. `openai('gpt-4o')`) or any other non-router model carries its
  // credentials on the instance itself, so it is usable without that env var and must not
  // be gated behind isProviderConnected. (#31608)
  const isUsable = (model: unknown): boolean =>
    !(model instanceof ModelRouterLanguageModel) || isProviderConnected((model as { provider: string }).provider);

  const modelList = await agent.getModelList();

  if (modelList && modelList.length > 0) {
    // Find the first enabled model that can be used
    for (const modelConfig of modelList) {
      if (modelConfig.enabled !== false) {
        const model = modelConfig.model;
        if (isUsable(model)) {
          return model;
        }
      }
    }
    return null;
  }

  // No model list, check the default model
  const defaultModel = await agent.getModel();
  if (isUsable(defaultModel)) {
    return defaultModel;
  }
  return null;
}

type EnhanceInstructionsResponse = z.infer<typeof enhanceInstructionsResponseSchema>;

export const ENHANCE_INSTRUCTIONS_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/instructions/enhance',
  responseType: 'json',
  pathParamSchema: agentIdPathParams,
  bodySchema: enhanceInstructionsBodySchema,
  responseSchema: enhanceInstructionsResponseSchema,
  summary: 'Enhance agent instructions',
  description: 'Uses AI to enhance or modify agent instructions based on user feedback',
  tags: ['Agents'],
  requiresAuth: true,
  handler: async ({ mastra, requestContext, agentId, instructions, comment }) => {
    try {
      const agent = await getAgentFromSystem({ mastra, agentId, requestContext });

      // Find the first model with a connected provider (similar to how chat works)
      const model = await findConnectedModel(agent);
      if (!model) {
        throw new HTTPException(400, {
          message:
            'No model with a configured API key found. Please set the required environment variable for your model provider.',
        });
      }

      const systemPromptAgent = new Agent({
        id: 'system-prompt-enhancer',
        name: 'system-prompt-enhancer',
        instructions: ENHANCE_SYSTEM_PROMPT_INSTRUCTIONS,
        model,
      });

      const result = await systemPromptAgent.generate(
        `We need to improve the system prompt.
Current: ${instructions}
${comment ? `User feedback: ${comment}` : ''}`,
        {
          structuredOutput: {
            schema: enhanceInstructionsResponseSchema,
          },
        },
      );

      return (await result.object) as unknown as EnhanceInstructionsResponse;
    } catch (error) {
      return handleError(error, 'Error enhancing instructions');
    }
  },
});

export const STREAM_VNEXT_DEPRECATED_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/streamVNext',
  responseType: 'stream',
  pathParamSchema: agentIdPathParams,
  bodySchema: agentExecutionBodySchema,
  responseSchema: streamResponseSchema,
  summary: 'Stream a response from an agent',
  description: '[DEPRECATED] This endpoint is deprecated. Please use /stream instead.',
  tags: ['Agents'],
  requiresAuth: true,
  deprecated: true,
  handler: async () => {
    throw new HTTPException(410, { message: 'This endpoint is deprecated. Please use /stream instead.' });
  },
});

export const STREAM_UI_MESSAGE_VNEXT_DEPRECATED_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/stream/vnext/ui',
  responseType: 'stream',
  pathParamSchema: agentIdPathParams,
  bodySchema: agentExecutionBodySchema,
  responseSchema: streamResponseSchema,
  summary: 'Stream UI messages from an agent',
  description:
    '[DEPRECATED] This endpoint is deprecated. Please use the @mastra/ai-sdk package for uiMessage transformations',
  tags: ['Agents'],
  requiresAuth: true,
  deprecated: true,
  handler: async () => {
    try {
      throw new MastraError({
        category: ErrorCategory.USER,
        domain: ErrorDomain.MASTRA_SERVER,
        id: 'DEPRECATED_ENDPOINT',
        text: 'This endpoint is deprecated. Please use the @mastra/ai-sdk package to for uiMessage transformations',
      });
    } catch (error) {
      return handleError(error, 'error streaming agent response');
    }
  },
});

export const STREAM_UI_MESSAGE_DEPRECATED_ROUTE = createRoute({
  method: 'POST',
  path: '/agents/:agentId/stream/ui',
  responseType: 'stream',
  pathParamSchema: agentIdPathParams,
  bodySchema: agentExecutionBodySchema,
  responseSchema: streamResponseSchema,
  summary: 'Stream UI messages from an agent',
  description:
    '[DEPRECATED] This endpoint is deprecated. Please use the @mastra/ai-sdk package for uiMessage transformations',
  tags: ['Agents'],
  requiresAuth: true,
  deprecated: true,
  handler: STREAM_UI_MESSAGE_VNEXT_DEPRECATED_ROUTE.handler,
});

// ============================================================================
// Agent Skill Routes
// ============================================================================

export const GET_AGENT_SKILL_ROUTE = createRoute({
  method: 'GET',
  path: '/agents/:agentId/skills/:skillName',
  responseType: 'json',
  pathParamSchema: agentSkillPathParams,
  queryParamSchema: skillDisambiguationQuerySchema,
  responseSchema: getAgentSkillResponseSchema,
  summary: 'Get agent skill',
  description: 'Returns details for a specific skill available to the agent (inline or workspace)',
  tags: ['Agents', 'Skills'],
  handler: async ({ mastra, agentId, skillName, path, requestContext }) => {
    try {
      const agent = await getAgentFromSystem({ mastra, agentId, requestContext, access: 'read' });

      // Use the optional ?path= query param for disambiguation, otherwise fall back to name
      const identifier = path ?? skillName;

      // Get the skill from the agent (searches both inline and workspace skills)
      const skill = await agent.getSkill(identifier, { requestContext });
      if (!skill) {
        throw new HTTPException(404, { message: `Skill "${identifier}" not found` });
      }

      return {
        name: skill.name,
        description: skill.description,
        license: skill.license,
        compatibility: skill.compatibility,
        metadata: skill.metadata,
        path: skill.path,
        instructions: skill.instructions,
        source: skill.source,
        references: skill.references,
        scripts: skill.scripts,
        assets: skill.assets,
      };
    } catch (error) {
      return handleError(error, 'Error getting agent skill');
    }
  },
});
