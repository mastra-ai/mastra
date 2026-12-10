import type { ToolSet } from '@internal/ai-sdk-v5';
import type { AgentControllerRequestContext } from '../../../agent-controller/types';
import { isRestoredWorkerControllerContext } from '../../../agent-controller/worker-run-binding';
import { ErrorCategory, ErrorDomain, MastraError } from '../../../error';
import { isMastraGatewayChatModel } from '../../../llm/model/mastra-gateway-provider-tools';
import { resolveModelConfig } from '../../../llm/model/resolve-model';
import type { MastraLanguageModel } from '../../../llm/model/shared.types';
import type { IMastraLogger } from '../../../logger';
import type { StreamInternal } from '../../../loop/types';
import type { Mastra } from '../../../mastra';
import { resolveAgentById } from '../../../mastra/resolve-agent';
import type { MastraMemory } from '../../../memory/memory';
import { executeWithContext, SpanType } from '../../../observability';
import type { AnySpan, SpanTypeMap } from '../../../observability';
import type {
  ProcessorState,
  ErrorProcessorOrWorkflow,
  InputProcessorOrWorkflow,
  LLMRequestProcessorOrWorkflow,
  OutputProcessorOrWorkflow,
} from '../../../processors';
import { MASTRA_AUTH_TOKEN_KEY, RequestContext, withoutLiveRequestKeys } from '../../../request-context';
import { getNeedsApprovalFn, isApprovalExempt } from '../../../tools/toolchecks';
import type { CoreTool, RequireToolApproval, ToolApprovalContext } from '../../../tools/types';
import { refreshStepToolsForCaller } from '../../../utils';
import type { Workspace } from '../../../workspace';
import type { Agent } from '../../agent';
import type { AgentExecutionOptionsBase } from '../../agent.types';
import type { MessageList } from '../../message-list';
import { liveRequestEntries, restoreRequestContext } from '../../request-context-snapshot';
import { SaveQueueManager } from '../../save-queue';
import { readDurableRunScopeGrant } from '../../scopes';
import { formatToolName, rawToolNamesOf } from '../../tool-name';
import type { ToolsInput, ToolsetsInput } from '../../types';
import { isDurableAgentLike } from '../../types';
import { isAbortListenerSeed } from '../abort-transport';
import { recordRunSavedMessages } from '../run-message-refs';
import {
  getRunRegistryEntry,
  getStepSegment,
  globalRunRegistry,
  setRunRegistryEntry,
  shareColdBuild,
} from '../run-registry';
import type {
  RunRegistryEntry,
  SerializableDurableState,
  SerializableDurableOptions,
  SerializableModelConfig,
  SerializableModelListEntry,
  SerializableToolMetadata,
  DurableAgenticWorkflowInput,
  RegistryModelListEntry,
  ToolsModelFields,
} from '../types';
import { leavesOutputProcessorsToCaller } from './call-output-processors';
import { createRunMessageList } from './run-message-list';

/**
 * The agent's default options for a cold rebuild, evaluated once and handed to tool assembly, on the
 * kind of context run start used: the run's own, or a fresh one when the call passed none, so what
 * they write reaches the run only if it did at run start.
 */
async function resolveDefaultOptions(
  agent: { getDefaultOptions?: (options: { requestContext: RequestContext }) => unknown },
  requestContext: RequestContext,
  state: { defaultOptionsOwnContext?: true } | undefined,
): Promise<AgentExecutionOptionsBase<any>> {
  const context = state?.defaultOptionsOwnContext ? new RequestContext() : requestContext;
  return ((await agent.getDefaultOptions?.({ requestContext: context })) ?? {}) as AgentExecutionOptionsBase<any>;
}

async function restoreWorkerToolsets(
  mastra: Mastra,
  context: RequestContext,
  names?: string[],
): Promise<ToolsetsInput | undefined> {
  const controller = context.get('controller') as AgentControllerRequestContext | undefined;
  if (!isRestoredWorkerControllerContext(controller) || !names?.length) return;
  const toolsets = await mastra.getAgentControllerById(controller.controllerId)?.__restoreWorkerToolsets(context);
  if (!toolsets) return;
  const allowed = new Set(names);
  for (const [key, tools] of Object.entries(toolsets)) {
    if (tools) toolsets[key] = Object.fromEntries(Object.entries(tools).filter(([name]) => allowed.has(name)));
  }
  return toolsets;
}

/** What a cold rebuild records on its `agent:restore-runtime` span. */
export interface RestoreRuntimeTrace {
  /**
   * The run's AGENT_RUN span, live or rebuilt from its snapshot. Called only when a rebuild
   * happens, so warm steps rebuild nothing. It is only a parent: never end or update it.
   */
  parent?: () => AnySpan | undefined | Promise<AnySpan | undefined>;
  caller: 'model-step' | 'tool-step' | 'mapping' | 'finalize';
  /** Why the caller rebuilt, when it decides that (the tool step does). */
  reason?: string;
  stepIndex?: number;
  toolCallId?: string;
}

/** The `agent:restore-runtime` span of one cold rebuild. Every method is a no-op without a span. */
interface RestoreSpan {
  /** Parent for `agent:prepare-tools`. */
  span?: AnySpan;
  /**
   * Times one await of the rebuild (repeats of a name add up) and runs it with the span ambient, so
   * spans made from the current context, such as calls a workspace resolver makes, nest under it.
   *
   * The `workspace` and `memory` phases time the rebuild's direct lookups, which run before `tools`
   * and are handed to tool assembly, so on a cold rebuild they are the only resolution of each. The
   * processor phases reuse them through the preparation memo while the request context is
   * unchanged, and resolve again (inside their own phase) when it changed.
   */
  phase<T>(name: string, work: () => Promise<T>): Promise<T>;
  /** The rebuild failed with `error`. Phases that run after this are not blamed for it. */
  fail(error: unknown): void;
  /** The failure passed to `fail` is recovered from: the step goes on without what failed. */
  swallow(): void;
  /** Ends the span, with the failure if one was recorded and `metadata`. Only the first call counts. */
  end(metadata?: Record<string, unknown>): void;
}

/**
 * Opens the span of one cold rebuild under the run's agent span. Call it only on the cold path. Built
 * tools must not keep the span as their tracing context: it ends before they run.
 *
 * Tracing must never fail or change a rebuild, so every call into the span is guarded, and a phase
 * returns or throws exactly what its work did.
 */
async function openRestoreSpan(
  trace: RestoreRuntimeTrace | undefined,
  runId: string,
  attributes: Record<string, unknown>,
): Promise<RestoreSpan> {
  let span: AnySpan | undefined;
  try {
    span = (await trace?.parent?.())?.createChildSpan({
      type: SpanType.GENERIC,
      name: 'agent:restore-runtime',
      // Spans created under this one copy its metadata, so only `runId`, which describes them too, goes
      // there. What describes the rebuild itself is in attributes, which children do not copy.
      metadata: { runId },
      attributes: {
        caller: trace?.caller,
        ...(trace?.reason ? { reason: trace.reason } : {}),
        ...(trace?.stepIndex !== undefined ? { stepIndex: trace.stepIndex } : {}),
        ...(trace?.toolCallId ? { toolCallId: trace.toolCallId } : {}),
        ...attributes,
      } as SpanTypeMap[SpanType.GENERIC],
    });
  } catch {
    // Tracing must never fail the rebuild.
  }
  const phasesMs: Record<string, number> = {};
  let failedPhase: string | undefined;
  let failure: { error: unknown; phase?: string; swallowed?: boolean } | undefined;
  let ended = false;
  return {
    span,
    phase: async <T>(name: string, work: () => Promise<T>): Promise<T> => {
      const startedAt = Date.now();
      // The work runs exactly once, whatever the context bridge does with it, and only the work's own
      // result or error surfaces. If the bridge never ran it, it runs without the span's context.
      let running: Promise<T> | undefined;
      const run = () => (running ??= (async () => work())());
      try {
        try {
          await executeWithContext({ span, fn: run });
        } catch {
          // A failure of the bridge itself; the work's outcome below is what counts.
        }
        return await (running ?? run());
      } catch (error) {
        failedPhase ??= name;
        throw error;
      } finally {
        phasesMs[name] = (phasesMs[name] ?? 0) + Date.now() - startedAt;
      }
    },
    fail: error => {
      failure = { error, phase: failedPhase };
    },
    swallow: () => {
      if (failure) failure.swallowed = true;
    },
    end: (metadata = {}) => {
      if (ended || !span) return;
      ended = true;
      try {
        if (!failure) {
          span.end({ metadata: { phasesMs, ...metadata } });
        } else if (failure.swallowed) {
          // The rebuild did not fail the step: the step goes on with fallbacks (the run's saved model config,
          // no rebuilt tools or processors) and may still fail on them. The span says what failed.
          const { name, message } = failure.error instanceof Error ? failure.error : new Error(String(failure.error));
          span.end({
            metadata: {
              phasesMs,
              ...metadata,
              swallowed: true,
              ...(failure.phase ? { failedPhase: failure.phase } : {}),
              error: { name, message },
            },
          });
        } else {
          span.error({
            error: failure.error instanceof Error ? failure.error : new Error(String(failure.error)),
            endSpan: true,
            metadata: { phasesMs, ...metadata, ...(failure.phase ? { failedPhase: failure.phase } : {}) },
          });
        }
      } catch {
        // Tracing must never fail the rebuild or replace its error.
      }
    },
  };
}

/**
 * The approval policy for a tool step a controller worker runs from a rebuilt
 * session. The serialized workflow input only carries a `true` shadow of the
 * controller's per-call policy, so without this every call would park. Returns
 * `undefined` when the step does not belong to a restored controller. When the
 * controller is restored but its policy can't be rebuilt, asks rather than
 * guessing.
 */
export async function restoreWorkerApprovalPolicy(
  mastra: Mastra | undefined,
  context: RequestContext,
  logger?: IMastraLogger,
): Promise<RequireToolApproval | undefined> {
  const controller = context.get('controller') as AgentControllerRequestContext | undefined;
  if (!isRestoredWorkerControllerContext(controller)) return;
  try {
    const policy = mastra?.getAgentControllerById(controller.controllerId)?.__restoreWorkerApprovalPolicy(context);
    if (policy !== undefined) return policy;
    logger?.warn?.('Could not rebuild the approval policy for a worker tool step; asking for approval', {
      controllerId: controller.controllerId,
    });
  } catch (error) {
    logger?.warn?.('Failed to rebuild the approval policy for a worker tool step; asking for approval', {
      controllerId: controller.controllerId,
      error,
    });
  }
  return true;
}

/**
 * Runtime dependencies that need to be resolved at step execution time.
 * These cannot be serialized and must be recreated from available context.
 */
export interface ResolvedRuntimeDependencies {
  /** Reconstructed _internal object for compatibility with existing code */
  _internal: StreamInternal;
  /** Resolved tools with execute functions */
  tools: Record<string, CoreTool>;
  /** Resolved language model */
  model: MastraLanguageModel;
  /** Resolved model list for fallback support (actual model instances) */
  modelList?: RegistryModelListEntry[];
  /** Deserialized MessageList */
  messageList: MessageList;
  /** Memory instance (if available) */
  memory?: MastraMemory;
  /** SaveQueueManager for message persistence */
  saveQueueManager?: SaveQueueManager;
  /** Workspace for file/sandbox operations */
  workspace?: Workspace;
  /** Resolved input processors (rebuilt from the agent when the registry is empty) */
  inputProcessors?: InputProcessorOrWorkflow[];
  /** Uncombined processors for processLLMRequest: input processors plus error-phase processors */
  llmRequestInputProcessors?: LLMRequestProcessorOrWorkflow[];
  /** Resolved output processors */
  outputProcessors?: OutputProcessorOrWorkflow[];
  /** Resolved error processors */
  errorProcessors?: ErrorProcessorOrWorkflow[];
  /** Processor state map */
  processorStates?: Map<string, ProcessorState>;
}

/**
 * Build a SaveQueueManager for a run's memory, or `undefined` when no memory
 * is configured. Shared by `resolveRuntimeDependencies` and
 * `rebuildRunToolsFromMastra` so the construction lives in one place.
 */
function makeSaveQueueManager(
  memory: MastraMemory | undefined,
  runId: string,
  mastra?: Mastra,
): SaveQueueManager | undefined {
  if (!memory) return undefined;
  return new SaveQueueManager({ logger: mastra?.getLogger?.(), memory, onSaved: recordRunSavedMessages(runId) });
}

/**
 * Options for resolving runtime dependencies
 */
export interface ResolveRuntimeOptions {
  /** Mastra instance for accessing services */
  mastra?: Mastra;
  /** Run identifier */
  runId: string;
  /** Agent identifier */
  agentId: string;
  /** Workflow input containing serialized state */
  input: DurableAgenticWorkflowInput;
  /**
   * The step's run-level RequestContext, used when the step input carries no
   * `requestContextEntries` snapshot. See `restoreRequestContext`.
   */
  requestContext?: RequestContext;
  /**
   * The run segment this step belongs to (see `getStepSegment`). When it differs from the segment
   * the cached tools were built for, they are rebuilt for this segment's caller.
   */
  stepSegment?: string;
  /** Logger for debugging */
  logger?: { debug?: (...args: any[]) => void; error?: (...args: any[]) => void };
  /** Traces a rebuild when one happens. */
  restoreTrace?: RestoreRuntimeTrace;
}

export { restoreRequestContext };

interface SegmentToolsOptions {
  runId: string;
  agentId: string;
  agentVersionId?: string;
  state: Pick<DurableAgenticWorkflowInput['state'], 'threadId' | 'resourceId' | 'memoryConfig'>;
  options?: DurableAgenticWorkflowInput['options'];
  requestContext: RequestContext;
  restoreTrace?: RestoreRuntimeTrace;
  /** The segment now running (see `getStepSegment`). Steps of one segment share one rebuild. */
  stepSegment?: string;
  /** The grant restored into `requestContext`; steps with different grants do not share a rebuild. */
  scopeGrant?: unknown;
  /** The step's own abort signal: the step stops waiting for a rebuild another step started when it fires. */
  abortSignal?: AbortSignal;
}

/**
 * Rebuild an entry's tools for the caller of the segment now running: the suspended step's tools,
 * so an approved call runs with this caller, and the tools later steps start from.
 *
 * The tool calls of a resumed segment can reach a process that holds the run together. They share one
 * rebuild, as the cold tool steps of one segment do.
 */
export async function rebuildToolsForSegment(
  mastra: Mastra,
  entry: RunRegistryEntry,
  options: SegmentToolsOptions,
): Promise<Record<string, CoreTool>> {
  const key = JSON.stringify(['segment', options.stepSegment ?? null, readDurableRunScopeGrant(options.scopeGrant)]);
  const shared = shareColdBuild(
    options.runId,
    mastra,
    key,
    abandoned => valueOrError(buildToolsForSegment(mastra, entry, options, abandoned)),
    options.abortSignal,
  );
  const outcome = await shared.build;
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}

/** A promise's value or its error, as a value, so a shared build never rejects. */
async function valueOrError<T>(work: Promise<T>): Promise<{ value: T } | { error: unknown }> {
  try {
    return { value: await work };
  } catch (error) {
    return { error };
  }
}

async function buildToolsForSegment(
  mastra: Mastra,
  entry: RunRegistryEntry,
  { runId, agentId, agentVersionId, state, options, requestContext, restoreTrace, stepSegment }: SegmentToolsOptions,
  abandoned: () => boolean,
): Promise<Record<string, CoreTool>> {
  const restore = await openRestoreSpan(restoreTrace, runId, { reason: 'segment-changed' });
  let callerTools: Record<string, CoreTool>;
  try {
    const resolved = await restore.phase('agent', () => resolveRunAgent(mastra, agentId, runId, agentVersionId));
    const agent = isDurableAgentLike(resolved) && resolved.agent !== resolved ? resolved.agent : resolved;
    // A controller worker rebuilds its controller's toolsets, as the cold rebuilds below do.
    const toolsets = await restore.phase('toolsets', () =>
      restoreWorkerToolsets(mastra, requestContext, options?.toolsetToolNames),
    );
    callerTools = await restore.phase('tools', () =>
      agent.getToolsForExecution({
        runId,
        threadId: state.threadId,
        resourceId: state.resourceId,
        requestContext,
        memoryConfig: state.memoryConfig,
        autoResumeSuspendedTools: options?.autoResumeSuspendedTools,
        clientTools: options?.clientTools as ToolsInput | undefined,
        toolsets,
        delegation: entry.delegation,
        methodType: entry.methodType ?? 'stream',
        backgroundTaskEnabled: Boolean(entry.backgroundTaskManager),
        backgroundTaskPolicy: options?.backgroundTaskPolicy,
        model: entry.model,
        prepareSpanParent: restore.span,
      }),
    );
  } catch (error) {
    restore.fail(error);
    throw error;
  } finally {
    restore.end();
  }
  // Every step that waited for this rebuild stopped (its run stopped or its claim was lost), so its tools
  // would only replace those of whoever runs the run now.
  if (abandoned()) return callerTools;
  entry.tools = refreshStepToolsForCaller(entry.tools ?? {}, callerTools, requestContext);
  entry.baseTools = callerTools;
  entry.requestTools = callerTools;
  // The rebuilt tools close over this context and write to it (e.g. the delegation bail flag). The
  // label goes with them, so a later segment's step rebuilds even when no step waits for this one.
  entry.toolsRequestContext = requestContext;
  entry.toolsBuild = undefined;
  if (stepSegment !== undefined) entry.toolsSegment = stepSegment;
  return entry.baseTools;
}

/**
 * The run's `requestContextEntries` as handed to scorers (`customContext`), with
 * the signed-in user taken from the live run-level context rather than the
 * snapshot. The bearer token is never included.
 */
export function restoreCustomContext(
  entries?: Record<string, unknown>,
  runLevel?: RequestContext,
): Record<string, unknown> | undefined {
  if (!entries) return undefined;
  return Object.fromEntries([
    ...Object.entries(withoutLiveRequestKeys(entries)),
    ...liveRequestEntries(runLevel, entries).filter(([key]) => key !== MASTRA_AUTH_TOKEN_KEY),
  ]);
}

/**
 * Thrown when the per-request processor pipeline cannot be rebuilt during
 * cross-process rehydration. Propagated (not swallowed) because continuing
 * without the rebuilt processors would silently drop skills / workspace
 * instructions — the exact failure mode this rebuild exists to fix.
 */
export class DurableProcessorRebuildError extends Error {
  constructor(agentId: string, cause: unknown) {
    super(
      `[DurableAgent:${agentId}] Failed to rebuild processor pipeline during cross-process rehydration: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = 'DurableProcessorRebuildError';
    this.cause = cause;
  }
}

/**
 * The process running a step could not find the run's agent in its registry
 * or editor. Running on would execute the step with no tools, memory or
 * processors, so the step fails instead.
 */
export class DurableAgentNotFoundError extends Error {
  constructor(agentId: string, runId: string, cause?: unknown) {
    super(
      `[DurableAgent:${agentId}] Agent "${agentId}" is not registered and the editor could not load it, so run ${runId} cannot run here${cause ? `: ${cause instanceof Error ? cause.message : String(cause)}` : ''}`,
    );
    this.name = 'DurableAgentNotFoundError';
    this.cause = cause;
  }
}

/**
 * The run's agent as this process registers it, pinned to the version the run started on.
 * @throws DurableAgentNotFoundError when this process has no such agent or version
 */
export async function resolveRunAgent(
  mastra: Mastra,
  agentId: string,
  runId: string,
  agentVersionId?: string,
): Promise<Agent<any, any, any, any>> {
  const version = agentVersionId ? { versionId: agentVersionId } : undefined;
  const result = await resolveAgentById(mastra, agentId, version);
  if (result.status !== 'found') {
    throw new DurableAgentNotFoundError(agentId, runId, result.status === 'error' ? result.error : undefined);
  }

  const { agent } = result;
  if (!version || agent.toRawConfig()?.resolvedVersionId === agentVersionId) return agent;

  try {
    // A stored definition replaces the previous one; code-backed versions instead overlay the code agent.
    const pinned =
      agent.source === 'stored'
        ? await mastra.getEditor()?.agent.getById(agentId, version)
        : await mastra.resolveVersionedAgent(agent, version);
    if (pinned && pinned.toRawConfig()?.resolvedVersionId === version.versionId) return pinned;
    throw new Error(`Agent version "${agentVersionId}" was not found`);
  } catch (error) {
    throw new DurableAgentNotFoundError(agentId, runId, error);
  }
}

async function rebuildProcessorPipeline(options: {
  agent: any;
  agentId: string;
  requestContext: RequestContext;
  emptyErrorProcessorOverride?: boolean;
  processorStates?: Map<string, ProcessorState>;
  /** Set for a run whose call replaced the output processors: the agent's own are neither listed nor used. */
  skipOutputProcessors?: boolean;
  logger?: { error?: (...args: any[]) => void };
  /** Times each list on the rebuild's span. */
  phase?: RestoreSpan['phase'];
}) {
  const { agent, agentId, requestContext, emptyErrorProcessorOverride, processorStates, skipOutputProcessors, logger } =
    options;
  const phase = options.phase ?? (<T>(_name: string, work: () => Promise<T>) => work());

  try {
    const inputProcessors: InputProcessorOrWorkflow[] | undefined = await phase('inputProcessors', () =>
      agent.listInputProcessors?.(requestContext),
    );
    const outputProcessors: OutputProcessorOrWorkflow[] | undefined = skipOutputProcessors
      ? undefined
      : await phase('outputProcessors', () => agent.listOutputProcessors?.(requestContext));
    const errorProcessorOverride = emptyErrorProcessorOverride ? [] : undefined;
    const errorProcessors: ErrorProcessorOrWorkflow[] | undefined = (
      await phase<{ errorProcessors?: ErrorProcessorOrWorkflow[] } | undefined>('errorProcessors', () =>
        agent.__resolveRunErrorProcessors?.(requestContext, errorProcessorOverride),
      )
    )?.errorProcessors;
    const llmRequestInputProcessors: LLMRequestProcessorOrWorkflow[] | undefined = await phase(
      'llmRequestProcessors',
      () => agent.__listLLMRequestProcessors?.(requestContext, errorProcessors),
    );

    return {
      inputProcessors,
      llmRequestInputProcessors,
      outputProcessors,
      errorProcessors,
      processorStates: processorStates ?? new Map<string, ProcessorState>(),
    };
  } catch (processorError) {
    logger?.error?.(`[DurableAgent:${agentId}] Failed to rebuild processors from Mastra: ${processorError}`);
    throw new DurableProcessorRebuildError(agentId, processorError);
  }
}

/**
 * The memory of a run on this process: the registry entry's when this process
 * prepared or rebuilt the run, else the agent's, resolved with the request
 * context entries the run carries, as {@link resolveRuntimeDependencies} does.
 */
export async function resolveRunMemory(options: {
  mastra: Mastra;
  runId: string;
  input: Pick<DurableAgenticWorkflowInput, 'agentId' | 'agentVersionId' | 'requestContextEntries'> & {
    state?: Pick<SerializableDurableState, 'scopeGrant'>;
  };
  requestContext?: RequestContext;
}): Promise<MastraMemory | undefined> {
  const { mastra, runId, input } = options;
  const entry = getRunRegistryEntry(runId, mastra);
  if (entry?.memory) return entry.memory;
  const agent = await resolveRunAgent(mastra, input.agentId, runId, input.agentVersionId);
  return agent.getMemory({
    requestContext: restoreRequestContext(
      input.requestContextEntries,
      options.requestContext,
      undefined,
      input.state?.scopeGrant,
    ),
  });
}

/** True when the registry entry was seeded in this process (not a cross-process placeholder). */
function isHydratedRegistryEntry(entry: RunRegistryEntry | undefined): boolean {
  const model = entry?.model as (MastraLanguageModel & { __metadataOnly?: boolean }) | undefined;
  return !!entry && entry.isPlaceholder !== true && !!model && model.__metadataOnly !== true;
}

/** Why {@link isHydratedRegistryEntry} rejected an entry, as recorded on the rebuild's span. */
function coldReason(entry: RunRegistryEntry | undefined): string {
  if (!entry) return 'no-entry';
  if (entry.isPlaceholder === true) return 'placeholder';
  return entry.model ? 'metadata-only-model' : 'no-model';
}

/**
 * Throws when call-time `toolsets` tools named in the durable options are missing
 * after a cross-process rebuild, instead of silently running without them.
 *
 * The persisted names are raw, but the rebuilt tools are keyed by the canonical
 * execution names `Agent.formatTools` produces. Formatting is many-to-one, so a
 * canonical key can belong to a *different* registered tool (`tickets.lookup-ticket`
 * and `tickets/lookup-ticket` both become `tickets_lookup-ticket`). Match on the
 * raw registration keys the worker actually registered, not on the canonical
 * key alone, so recovery never resumes with the wrong tool (#31272).
 *
 * The raw keys ride on the tools map (see `recordRawToolNames`) so they survive a
 * shallow copy. Provenance alone is not proof either: a copied map can keep the
 * symbol while dropping the tool itself, so a matching raw name must *also* still
 * be present under its canonical execution key. When a reformatted persisted name
 * has no raw provenance we cannot prove identity, so we fail closed rather than
 * accept a colliding tool; an already-canonical name is safe to match by key,
 * since its raw form is its own.
 */
function assertToolsetToolsAvailable(
  tools: Record<string, unknown>,
  toolsetToolNames: string[] | undefined,
  agentId: string,
  runId: string,
): void {
  const rawToolNames = rawToolNamesOf(tools);
  const missingToolsetTools = (toolsetToolNames ?? []).filter(name => {
    if (rawToolNames) return !rawToolNames.has(name) || !(formatToolName(name) in tools);
    return formatToolName(name) !== name || !(name in tools);
  });
  if (missingToolsetTools.length > 0) {
    throw new MastraError({
      id: 'DURABLE_AGENT_TOOLSETS_UNAVAILABLE',
      domain: ErrorDomain.AGENT,
      category: ErrorCategory.USER,
      text:
        `Call-time toolsets tool(s) ${missingToolsetTools.map(n => `"${n}"`).join(', ')} are not available ` +
        `to durable agent "${agentId}" in this worker process. Toolset tools contain server-side code that ` +
        `cannot be serialized across processes; register them on the agent (statically or via requestContext) instead.`,
      details: { agentId, runId, missingTools: missingToolsetTools.join(',') },
    });
  }
}

/**
 * The background-task manager and agent config a run dispatches with, resolved
 * the same way as in preparation.ts. Only the process that started the run has
 * them on its registry entry, so a worker rebuilding the run restores them here;
 * without them every background-eligible tool runs inline (#31090).
 *
 * Dispatch stays off when the run's options are unknown: the entry keeps the
 * first manager a rebuild restores, so restoring one ungated could dispatch for
 * a run that disabled background tasks.
 */
function resolveBackgroundTasks(
  mastra: Mastra,
  agent: { getBackgroundTasksConfig?: () => RunRegistryEntry['backgroundTasksConfig'] },
  execOptions: SerializableDurableOptions | undefined,
): Pick<RunRegistryEntry, 'backgroundTaskManager' | 'backgroundTasksConfig'> {
  const dispatchDisabled =
    !execOptions || execOptions.disableBackgroundTasks || execOptions.backgroundTaskPolicy?.allowToolDispatch === false;
  return {
    backgroundTaskManager: dispatchDisabled ? undefined : mastra.backgroundTaskManager,
    backgroundTasksConfig: agent.getBackgroundTasksConfig?.(),
  };
}

/**
 * Called when a cold rebuild failed after the agent resolved. With a model list the step would still
 * resolve a real model and run, but with no output processors, publishing model output a redaction
 * processor exists to hide. So for an agent that has output processors the failure fails the step and
 * the run. An agent without them keeps running without the dependency that failed, as before.
 *
 * @throws DurableProcessorRebuildError when the agent has output processors, or when listing them fails
 */
async function assertNoOutputProcessorsLost(
  agent: Agent<any, any, any, any>,
  agentId: string,
  input: Pick<DurableAgenticWorkflowInput, 'requestContextEntries'>,
  requestContext: RequestContext | undefined,
  cause: unknown,
): Promise<void> {
  let outputProcessors: unknown[] | undefined;
  try {
    outputProcessors = await agent.listOutputProcessors(
      restoreRequestContext(input.requestContextEntries, requestContext),
    );
  } catch {
    // The same lookup the rebuild needs failed again, so the processors are unknown: fail closed.
    throw new DurableProcessorRebuildError(agentId, cause);
  }
  if (outputProcessors?.length) throw new DurableProcessorRebuildError(agentId, cause);
}

/** The agent's model list as the registry holds it, or `undefined` when the agent has none. */
function toRegistryModelList(rawModelList: unknown): RegistryModelListEntry[] | undefined {
  if (!Array.isArray(rawModelList)) return undefined;
  return rawModelList.map((entry: any) => ({
    id: entry.id,
    model: entry.model,
    maxRetries: entry.maxRetries ?? 0,
    enabled: entry.enabled ?? true,
    headers: entry.headers,
  }));
}

type RebuildRunToolsOptions = Parameters<typeof rebuildRunToolsFromMastra>[0];

/** The segment and scope grant a tool rebuild bakes into its tools. */
function toolsBuildOf(options: RebuildRunToolsOptions): { segment?: string; scopes: string[] } {
  return {
    segment: getStepSegment(options.runId, options.requestContext),
    scopes: readDurableRunScopeGrant(options.state?.scopeGrant),
  };
}

/**
 * What decides a tool rebuild's result besides the run: its segment and grant, whether it restores the
 * run's snapshot (the mapping step builds on its own context instead), and its processor variant.
 * Everything else the build reads is fixed for the run: the agent and its version, the run's options and
 * memory settings, and its snapshot. The live token and user are fixed per segment.
 */
function toolsBuildKey(options: RebuildRunToolsOptions): string {
  return JSON.stringify([
    toolsBuildOf(options),
    options.requestContextEntries !== undefined,
    Boolean(options.rehydrateProcessors),
  ]);
}

/**
 * The `toolsBuild` a rebuild records with the tools it installs. A rebuild that did not restore the run's
 * snapshot (the mapping step's) ran on the step's own context, which holds none of the grant's scopes, so
 * a model step restoring the snapshot never takes its tools; it is recorded so the model step knows they
 * are not for it.
 */
function recordedToolsBuild(
  options: RebuildRunToolsOptions,
  toolsModel: ToolsModelFields | undefined,
): RunRegistryEntry['toolsBuild'] {
  return {
    ...toolsBuildOf(options),
    restoredSnapshot: options.requestContextEntries !== undefined,
    ...(toolsModel ? { model: toolsModel } : {}),
  };
}

/**
 * The fields of `model` that tool sources read while they build tools. These must cover every such read,
 * or two models that get different tools would compare equal:
 * - the built-in web search picks its provider tool from `provider`, `modelId` or `id`, `gatewayId` and the
 *   Mastra gateway mark (`tools/builtin/web-search.ts`);
 * - the tool builder's schema layers read `provider`, `modelId` and `supportsStructuredOutputs`
 *   (`tools/tool-builder/builder.ts`, `build`).
 * Other reads of the model (`specificationVersion`) only label logs. Only these values are kept, not the
 * model, which may carry a tenant's credentials.
 */
function toolsModelFields(model: object): ToolsModelFields {
  const read = model as Record<string, unknown>;
  return {
    provider: read.provider,
    modelId: read.modelId,
    id: read.id,
    gatewayId: read.gatewayId,
    mastraGateway: isMastraGatewayChatModel(model),
    supportsStructuredOutputs: 'supportsStructuredOutputs' in read ? (read.supportsStructuredOutputs ?? false) : false,
  };
}

/**
 * Whether tools a tool step built fit the model this model step resolved. Tool sources build some tools for
 * the model they are given (the built-in web search becomes its provider's tool), so tools built for
 * another model must be built again for this one. Tools whose build asked for no model fit any.
 * Otherwise every field the sources read must be equal: a dynamic `model` function can return a new
 * instance of one model on each call, which gets the same tools. A model that does not say its provider
 * and id never fits.
 */
function toolsFitModel(toolsModel: ToolsModelFields | undefined, model: object): boolean {
  if (!toolsModel) return true;
  if (typeof toolsModel.provider !== 'string' || typeof toolsModel.modelId !== 'string') return false;
  const current = toolsModelFields(model);
  return (Object.keys(toolsModel) as Array<keyof ToolsModelFields>).every(
    field => toolsModel[field] === current[field],
  );
}

/**
 * Whether a tool step's tools were built for the caller and scopes this model step restores: the same
 * segment and grant, from the run's request-context snapshot.
 */
function toolStepBuildIsFor(
  build: NonNullable<RunRegistryEntry['toolsBuild']>,
  options: ResolveRuntimeOptions,
): boolean {
  const scopes = readDurableRunScopeGrant(options.input.state?.scopeGrant);
  return (
    build.restoredSnapshot &&
    options.input.requestContextEntries !== undefined &&
    build.segment === options.stepSegment &&
    build.scopes.length === scopes.length &&
    build.scopes.every((scope, index) => scope === scopes[index])
  );
}

/**
 * What a model step made of an entry whose tools a tool step's cold rebuild installed. On anything but
 * `completed` it rebuilds in full; the outcome decides what it starts from if that rebuild fails and the
 * step recovers:
 * - `refused`: the tools are not for this step (another segment, another scope grant, built without the
 *   run's request context, or for another model). It starts from no tools.
 * - `failed`: the tools are for this step's caller and grant, but resolving the rest failed (the model or a
 *   processor list lookup threw). It starts from those tools, as from any entry. When the model lookup
 *   threw, whether they fit the model is unknown; they are kept, since nothing showed they do not.
 * - `no-tool-step-build`: the entry's tools did not come from a tool step. It starts from them, as from any
 *   entry.
 */
type ToolStepBuildCompletion = 'completed' | 'refused' | 'failed' | 'no-tool-step-build';

/** Whether the entry holds every processor list a model step runs with. */
function holdsProcessorPipeline(entry: RunRegistryEntry, skipOutputProcessors: boolean): boolean {
  return (
    entry.inputProcessors !== undefined &&
    entry.llmRequestInputProcessors !== undefined &&
    entry.processorStates !== undefined &&
    (skipOutputProcessors || entry.outputProcessors !== undefined)
  );
}

/**
 * Completes an entry a tool step's cold rebuild filled, so a model step that follows on this process does
 * not build the tools again. That rebuild left the tools, memory, workspace and save queue, but no model,
 * and no processors when the tool steps left output processing to the caller. Only those are resolved.
 *
 * @returns `completed` when the entry is now complete. Otherwise the caller rebuilds in full, under the
 * failure rules of a full rebuild; see {@link ToolStepBuildCompletion} for what it starts from.
 */
async function completeEntryFromToolStepBuild(
  mastra: Mastra | undefined,
  entry: RunRegistryEntry | undefined,
  options: ResolveRuntimeOptions,
): Promise<ToolStepBuildCompletion> {
  if (!mastra || !entry?.toolsBuild) return 'no-tool-step-build';
  if (!toolStepBuildIsFor(entry.toolsBuild, options)) return 'refused';
  const { runId, agentId, input, logger } = options;
  const restore = await openRestoreSpan(options.restoreTrace, runId, {
    reason: coldReason(entry),
    completesToolStepBuild: true,
  });
  let closeScope: (() => void) | undefined;
  let toolsBuiltForAnotherModel = false;
  try {
    const agent = await restore.phase('agent', () => resolveRunAgent(mastra, agentId, runId, input.agentVersionId));
    const requestContext = restoreRequestContext(
      input.requestContextEntries,
      options.requestContext,
      undefined,
      input.state?.scopeGrant,
    );
    closeScope = agent.__openPreparationScope?.(requestContext);
    // The entry already holds the toolsets' tools. They are restored again for what the controller's tools
    // callback writes to the context (a route), which the snapshot cannot carry and which the model, model
    // list and processors resolve on, as in a full rebuild.
    await restore.phase('toolsets', () =>
      restoreWorkerToolsets(mastra, requestContext, input.options?.toolsetToolNames),
    );
    // Evaluated for what a `defaultOptions` function writes to the run's context, as in a full rebuild; the
    // options themselves only feed tool assembly, which completion does not run.
    await restore.phase('defaultOptions', () => resolveDefaultOptions(agent, requestContext, input.state));
    const model: MastraLanguageModel | undefined = await restore.phase('model', () =>
      (agent as any).getModel?.({ requestContext }),
    );
    if (!model) throw new Error(`Agent "${agentId}" resolved no model`);
    // The full rebuild then builds the tools for this model.
    if (!toolsFitModel(entry.toolsBuild?.model, model)) {
      toolsBuiltForAnotherModel = true;
      return 'refused';
    }
    const rawModelList = await restore.phase('modelList', () => (agent as any).getModelList?.(requestContext));

    const skipOutputProcessors = leavesOutputProcessorsToCaller(input.options, entry, options.requestContext, runId);
    let processors: Partial<Awaited<ReturnType<typeof rebuildProcessorPipeline>>> = {};
    if (!holdsProcessorPipeline(entry, skipOutputProcessors)) {
      processors = await rebuildProcessorPipeline({
        agent,
        agentId,
        requestContext,
        emptyErrorProcessorOverride: input.options?.emptyErrorProcessorOverride,
        processorStates: entry.processorStates,
        skipOutputProcessors,
        logger,
        phase: restore.phase,
      });
    }

    Object.assign(entry, processors, {
      model,
      modelList: toRegistryModelList(rawModelList) ?? entry.modelList,
      isPlaceholder: false,
    });
    return 'completed';
  } catch (error) {
    restore.fail(error);
    restore.swallow();
    logger?.debug?.(
      `[DurableAgent:${agentId}] Completing the tool step's rebuild failed, rebuilding in full: ${error}`,
    );
    return 'failed';
  } finally {
    closeScope?.();
    restore.end(toolsBuiltForAnotherModel ? { toolsBuiltForAnotherModel } : {});
  }
}

/**
 * Resolve all runtime dependencies needed for durable step execution.
 *
 * This function reconstructs the non-serializable state needed to execute
 * agent steps from:
 * 1. The Mastra instance (for agent lookup, tools, model)
 * 2. The serialized workflow input (for MessageList, state)
 *
 * Unlike the registry-based approach, this reconstructs tools and model
 * from the agent registered with Mastra, making it truly durable across
 * process restarts.
 */
export async function resolveRuntimeDependencies(options: ResolveRuntimeOptions): Promise<ResolvedRuntimeDependencies> {
  const { mastra, runId, agentId, input, logger } = options;

  // 1. Deserialize MessageList
  // Reuse the existing MessageList from the registry if available so that
  // external consumers (e.g. the stream adapter) that hold a reference to it
  // see the updated state.  Creating a new instance each iteration would
  // orphan those references (their newResponseMessages Set would point at
  // stale objects).
  const globalEntry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
  const messageList = globalEntry?.messageList
    ? globalEntry.messageList.deserialize(input.messageListState)
    : createRunMessageList({
        mastra,
        threadId: input.state.threadId,
        resourceId: input.state.resourceId,
      }).deserialize(input.messageListState);

  // 2. Check global registry first (for local/test execution).
  // This is necessary because workflow steps don't have direct access to
  // DurableAgent's registry.
  //
  // On a cross-process engine (e.g. the @mastra/inngest connect() worker) the
  // durable steps run in a DIFFERENT process than the one that prepared the run,
  // so this process's registry has either no entry or a minimal placeholder
  // (see @mastra/inngest resume(): `{ isPlaceholder: true, tools: {}, model:
  // undefined }`). In that case we MUST rebuild tools / processors / model from
  // the agent registered on the Mastra instance — otherwise per-request closure
  // tools (workspace/skill tools) and per-request processors (SkillsProcessor,
  // WorkspaceInstructions) silently drop cross-process.
  //
  // IMPORTANT: an empty `tools` map is NOT a placeholder signal — agents with
  // zero tools legitimately register `{ tools: {} }` in-process. Placeholders
  // are detected by the explicit `isPlaceholder` flag or by the absence of a
  // real model instance (every in-process seeding site stores the live model;
  // placeholders and metadata-only stubs do not).
  const wasHydrated = isHydratedRegistryEntry(globalEntry);
  // Writes the model, model list and missing processors into the entry when its tools came from tool steps.
  const completion: ToolStepBuildCompletion | undefined = wasHydrated
    ? undefined
    : await completeEntryFromToolStepBuild(mastra, globalEntry, options);
  const completedToolStepBuild = completion === 'completed';
  const hasHydratedEntry = wasHydrated || completedToolStepBuild;
  // Prefer the full toolset over `tools`: after the first step `tools` holds the
  // per-step snapshot the model was shown (possibly narrowed by processors such
  // as ToolSearchProcessor), and seeding from it would drop every tool the
  // processors withheld on the previous step (issue #22933).
  let tools: Record<string, CoreTool> = globalEntry?.baseTools ?? globalEntry?.tools ?? {};
  // Refused tools were built for another caller, grant or model. If the full rebuild below fails and the
  // step recovers, it goes on with what it starts from, so it starts from no tools, as on a server where no
  // tool step built any.
  if (completion === 'refused') tools = {};
  let model: MastraLanguageModel = globalEntry?.model as MastraLanguageModel;
  let modelList: RegistryModelListEntry[] | undefined = globalEntry?.modelList;
  let workspace: Workspace | undefined = globalEntry?.workspace;
  let memory: MastraMemory | undefined = globalEntry?.memory;
  let inputProcessors: InputProcessorOrWorkflow[] | undefined = globalEntry?.inputProcessors;
  let llmRequestInputProcessors: LLMRequestProcessorOrWorkflow[] | undefined = globalEntry?.llmRequestInputProcessors;
  let outputProcessors: OutputProcessorOrWorkflow[] | undefined = globalEntry?.outputProcessors;
  let errorProcessors: ErrorProcessorOrWorkflow[] | undefined = globalEntry?.errorProcessors;
  let processorStates: Map<string, ProcessorState> | undefined = globalEntry?.processorStates;
  let rehydratedFromMastra = false;
  let toolsSegment: string | undefined;
  let rebuiltAgent: Agent<any, any, any, any> | undefined;
  let backgroundTasks: ReturnType<typeof resolveBackgroundTasks> | undefined;
  /** The context a full rebuild's tools were built on, and write to. */
  let toolsRequestContext: RequestContext | undefined;

  // If the registry entry is a real (non-placeholder) in-process entry we
  // trust it wholesale (in-process / same-process resume). Otherwise fall
  // through and rebuild from the Mastra instance.
  if (hasHydratedEntry) {
    logger?.debug?.(`[DurableAgent:${agentId}] Using model and tools from global registry for run ${runId}`);
    const { stepSegment } = options;
    if (!globalEntry || stepSegment === undefined) {
      // No segment to compare against.
    } else if (globalEntry.toolsSegment === undefined) {
      globalEntry.toolsSegment = stepSegment;
    } else if (globalEntry.toolsSegment !== stepSegment && mastra) {
      // The cached tools were built for the caller of an earlier segment, for example when another
      // host resumed the run. Later steps start from this segment's caller's build instead.
      tools = await rebuildToolsForSegment(mastra, globalEntry, {
        runId,
        agentId,
        agentVersionId: input.agentVersionId,
        state: input.state,
        options: input.options,
        requestContext: restoreRequestContext(
          input.requestContextEntries,
          options.requestContext,
          undefined,
          input.state?.scopeGrant,
        ),
        restoreTrace: options.restoreTrace,
        stepSegment,
        scopeGrant: input.state?.scopeGrant,
      });
    }
  } else if (mastra) {
    const restore = await openRestoreSpan(options.restoreTrace, runId, { reason: coldReason(globalEntry) });
    let closeScope: (() => void) | undefined;
    try {
      const agent = await restore.phase('agent', () => resolveRunAgent(mastra, agentId, runId, input.agentVersionId));
      rebuiltAgent = isDurableAgentLike(agent) && agent.agent !== agent ? agent.agent : agent;

      // Restore the caller's request context from the JSON-safe snapshot on
      // the workflow input (mirrors durable-agent.ts resume handling), so
      // request-scoped tools / workspace / memory / processors resolve with
      // the same configuration as the original call site.
      const resolveRequestContext = restoreRequestContext(
        input.requestContextEntries,
        options.requestContext,
        undefined,
        input.state?.scopeGrant,
      );
      toolsRequestContext = resolveRequestContext;
      backgroundTasks = resolveBackgroundTasks(mastra, agent, input.options);
      // As in preparation: the processor pipeline rebuilt below reuses these resolutions while the
      // restored context is unchanged. Closed in `finally`, before the span ends.
      closeScope = agent.__openPreparationScope?.(resolveRequestContext);

      // The controller's toolsets are built before the run's preparation, so a controller tools callback
      // writes the context before anything resolves; restore them first here too.
      const toolsets = await restore.phase('toolsets', () =>
        restoreWorkerToolsets(mastra, resolveRequestContext, input.options?.toolsetToolNames),
      );
      // The agent's default options are evaluated before anything resolves at run start too, so what a
      // `defaultOptions` function writes to the run's context reaches the lookups below.
      const resolvedDefaultOptions = await restore.phase('defaultOptions', () =>
        resolveDefaultOptions(agent, resolveRequestContext, input.state),
      );
      // Resolved before the agent's tools, as preparation resolves them, so the step runs on the model or
      // model list, memory and workspace the run started with. The tools close over the same instances
      // unless the agent's `tools` function writes the context first; then they resolve their own, as they
      // did at run start.
      const resolvedModel: MastraLanguageModel | undefined = await restore.phase('model', () =>
        (agent as any).getModel?.({ requestContext: resolveRequestContext }),
      );
      const rawModelList = await restore.phase('modelList', () => (agent as any).getModelList?.(resolveRequestContext));
      const rebuiltMemory: MastraMemory | undefined = await restore.phase('memory', () =>
        (agent as any).getMemory?.({ requestContext: resolveRequestContext }),
      );
      const rebuiltWorkspace: Workspace | undefined = await restore.phase('workspace', () =>
        (agent as any).getWorkspace?.({ requestContext: resolveRequestContext }),
      );

      tools = await restore.phase('tools', () =>
        agent.getToolsForExecution({
          runId,
          toolsets,
          threadId: input.state.threadId,
          resourceId: input.state.resourceId,
          requestContext: resolveRequestContext,
          memoryConfig: input.state.memoryConfig,
          autoResumeSuspendedTools: input.options?.autoResumeSuspendedTools,
          clientTools: input.options?.clientTools as ToolsInput | undefined,
          backgroundTaskEnabled: Boolean(backgroundTasks!.backgroundTaskManager),
          backgroundTaskPolicy: input.options?.backgroundTaskPolicy,
          resolvedDefaultOptions,
          ...(resolvedModel ? { model: resolvedModel } : {}),
          resolvedRuntime: { memory: rebuiltMemory, workspace: rebuiltWorkspace },
          prepareSpanParent: restore.span,
        }),
      );
      // A second entry of the same phase adds to its time and names it as the failed phase.
      await restore.phase('tools', async () =>
        assertToolsetToolsAvailable(tools, input.options?.toolsetToolNames, agentId, runId),
      );

      // Set only once the tools are built: a rebuild that fails before that leaves the step no model list.
      model = resolvedModel ?? resolveModel(input.modelConfig, mastra);
      modelList = toRegistryModelList(rawModelList) ?? modelList;

      memory = rebuiltMemory;
      workspace = rebuiltWorkspace;

      // Rebuild the per-request processor pipeline. `listInputProcessors` /
      // `listOutputProcessors` already inject the SkillsProcessor and
      // WorkspaceInstructionsProcessor (see Agent.listInputProcessors), so this
      // restores the missing available-skills list + workspace instructions in
      // the cross-process system prompt. Mirrors preparation.ts.
      const rebuiltProcessors = await rebuildProcessorPipeline({
        agent,
        agentId,
        requestContext: resolveRequestContext,
        emptyErrorProcessorOverride: input.options?.emptyErrorProcessorOverride,
        processorStates: globalEntry?.processorStates,
        // A run whose call replaced the output processors runs none here, so a failure to list the
        // agent's own must not fail it (the tool-call step skips them the same way).
        skipOutputProcessors: leavesOutputProcessorsToCaller(input.options, globalEntry, options.requestContext, runId),
        logger,
        phase: restore.phase,
      });
      inputProcessors = rebuiltProcessors.inputProcessors;
      llmRequestInputProcessors = rebuiltProcessors.llmRequestInputProcessors;
      outputProcessors = rebuiltProcessors.outputProcessors;
      errorProcessors = rebuiltProcessors.errorProcessors;
      processorStates = rebuiltProcessors.processorStates;

      rehydratedFromMastra = true;
      toolsSegment = options.stepSegment;
    } catch (error) {
      restore.fail(error);
      if (error instanceof DurableProcessorRebuildError || error instanceof DurableAgentNotFoundError) throw error;
      if ((input.options?.toolsetToolNames?.length ?? 0) > 0) throw error;
      // A run whose call replaced the output processors runs none here, so losing the agent's own costs
      // nothing. An entry an earlier step in this process filled with the processors and their states
      // (the tool-call step's rebuild) still hands them to this step, so its output is still processed.
      // The step goes on with the tools it started from (none when it refused the entry's).
      const processorsKept = !!globalEntry?.outputProcessors && !!globalEntry.processorStates;
      if (
        rebuiltAgent &&
        !processorsKept &&
        !leavesOutputProcessorsToCaller(input.options, globalEntry, options.requestContext, runId)
      )
        await restore.phase('outputProcessorCheck', () =>
          assertNoOutputProcessorsLost(rebuiltAgent!, agentId, input, options.requestContext, error),
        );
      logger?.debug?.(`[DurableAgent:${agentId}] Failed to get agent from Mastra: ${error}`);
      model = resolveModel(input.modelConfig, mastra);
      restore.swallow();
    } finally {
      // The scope closes before the span ends: `end` is guarded and cannot throw, and an exporter it
      // calls synchronously then never sees the context with the rebuild's memo still open.
      closeScope?.();
      restore.end();
    }
  } else {
    logger?.debug?.(`[DurableAgent:${agentId}] No Mastra instance available, using fallback model`);
    model = resolveModel(input.modelConfig);
  }

  if (Object.keys(tools).length === 0) {
    logger?.debug?.(`[DurableAgent:${agentId}] No tools resolved for run ${runId}`);
  }

  // Build this before the registry write-back. On a remote worker that
  // write-back is what makes finish-time persistence available to later steps.
  // After completing a tool step's build, the entry's queue is the one later steps use; it is returned too.
  const keptSaveQueue = completedToolStepBuild ? globalEntry?.saveQueueManager : undefined;
  const saveQueueManager = keptSaveQueue ?? makeSaveQueueManager(memory, runId, mastra);

  // Write the rebuilt state back into the per-process registry so sibling
  // durable steps in THIS process (e.g. the tool-call step that runs after the
  // LLM step on the same worker) reuse it instead of rebuilding per call. Only
  // persist when we actually rehydrated from Mastra — never clobber a fully
  // populated in-process entry.
  if (rehydratedFromMastra) {
    const rebuilt: Partial<RunRegistryEntry> = {
      // The entry now carries real runtime state — drop the placeholder mark
      // so sibling steps in this process trust it instead of rebuilding.
      isPlaceholder: false,
      tools,
      // The tools write to the context they were built on (the delegation bail flag), so later steps read
      // the flag there. They were not built by a tool step, so a model step never completes from them.
      toolsRequestContext,
      toolsBuild: undefined,
      toolsSegment,
      model,
      modelList,
      workspace,
      memory,
      saveQueueManager,
      inputProcessors,
      llmRequestInputProcessors,
      outputProcessors,
      errorProcessors,
      processorStates,
      agent: rebuiltAgent,
      ...backgroundTasks,
    };
    if (globalEntry) {
      Object.assign(globalEntry, rebuilt);
    } else {
      setRunRegistryEntry(runId, rebuilt as RunRegistryEntry, mastra as Mastra | undefined);
    }
  }

  // 3. Reconstruct _internal for compatibility with existing code
  const _internal = resolveInternalState({
    state: input.state,
    memory,
    saveQueueManager,
    tools,
  });

  return {
    _internal,
    tools,
    model,
    modelList,
    messageList,
    memory,
    saveQueueManager,
    workspace,
    inputProcessors,
    llmRequestInputProcessors,
    outputProcessors,
    errorProcessors,
    processorStates,
  };
}

/**
 * Tool + workspace state rebuilt for the durable tool-call step.
 */
export interface RebuiltRunTools {
  tools: Record<string, CoreTool>;
  workspace?: Workspace;
  memory?: MastraMemory;
  saveQueueManager?: SaveQueueManager;
  inputProcessors?: InputProcessorOrWorkflow[];
  llmRequestInputProcessors?: LLMRequestProcessorOrWorkflow[];
  outputProcessors?: OutputProcessorOrWorkflow[];
  errorProcessors?: ErrorProcessorOrWorkflow[];
  processorStates?: Map<string, ProcessorState>;
  /**
   * The restored RequestContext the rebuilt tools were BUILT with (their
   * closures capture this instance, not the step's own). Exposed so the
   * tool-call step can read back by-reference signals a tool wrapper writes
   * to its build-time context — e.g. the delegation bail flag — which would
   * otherwise be invisible cross-process.
   */
  requestContext: RequestContext;
}

/**
 * Rebuild the run's tools (and workspace/memory) from the agent registered on
 * the Mastra instance, then write them back into the per-process run registry.
 *
 * The durable tool-call step runs as a SEPARATE step from the LLM-execution
 * step and, on a cross-process engine (e.g. the @mastra/inngest connect()
 * worker), can execute in a different process than the one that prepared the
 * run. In that process `getRunRegistryEntry(runId, mastra as Mastra | undefined)` is empty (or a minimal
 * placeholder), so per-request closure tools (workspace/skill tools:
 * `skill`, `skill_read`, `skill_search`, `mastra_workspace_*`) are absent and
 * the model's tool call rejects with `ToolNotFoundError`.
 *
 * The LLM step already rebuilds the full toolset via
 * `resolveRuntimeDependencies` → `getToolsForExecution`; this helper gives the
 * tool-call step the same rebuild so tool resolution is symmetric cross-process.
 * The writeback means the first unresolved tool call rebuilds once and later
 * calls in the same process hit the registry.
 *
 * Returns `undefined` when no Mastra instance is available or the agent can't
 * be resolved — callers fall back to their existing `ToolNotFoundError`.
 */
export async function rebuildRunToolsFromMastra(options: {
  mastra?: Mastra;
  runId: string;
  agentId: string;
  agentVersionId?: string;
  state: SerializableDurableState;
  options?: SerializableDurableOptions;
  /** JSON-safe request-context snapshot from the workflow input (see preparation.ts). */
  requestContextEntries?: Record<string, unknown>;
  /**
   * The step's run-level RequestContext, used when `requestContextEntries` is
   * absent. See `restoreRequestContext`.
   */
  requestContext?: RequestContext;
  /** Restore processors for tool execution, not persistence-only rebuilds. */
  rehydrateProcessors?: boolean;
  logger?: { debug?: (...args: any[]) => void; error?: (...args: any[]) => void };
  restoreTrace?: RestoreRuntimeTrace;
  /** The step's own abort signal: the step stops waiting for a build another step started when it fires. */
  abortSignal?: AbortSignal;
}): Promise<RebuiltRunTools | undefined> {
  const { mastra, runId, agentId, logger } = options;
  if (!mastra) return undefined;

  // The tool calls of one model step can reach a process new to the run together. They share one build:
  // the first starts it, the others wait for it and run with its tools and its build context.
  const shared = shareColdBuild(
    runId,
    mastra,
    toolsBuildKey(options),
    abandoned => buildRunTools(mastra, options, abandoned),
    options.abortSignal,
  );
  const { restore, result, failure } = await waitForToolsBuild(shared, options);
  // The step that started the build owns its span; a step that joined it records nothing there.
  const span = shared.started ? restore : undefined;
  try {
    if (!failure) return result;
    span?.fail(failure.error);
    const decision = decideOnToolsBuildFailure(failure, options);
    if (decision.action === 'throw') throw decision.error;
    logger?.debug?.(`[DurableAgent:${agentId}] Failed to rebuild tools from Mastra for run ${runId}: ${failure.error}`);
    span?.swallow();
    return undefined;
  } finally {
    span?.end(joinedStepsOf(shared));
  }
}

/** One cold tool build: its span, which the step that started it ends, and its result or its failure. */
interface RunToolsBuild {
  restore: RestoreSpan;
  result?: RebuiltRunTools;
  failure?: { error: unknown; agentResolved: boolean };
  /** Every step stopped waiting before the build could write to the entry, so it wrote nothing. */
  installedNothing?: true;
}

/**
 * What a tool step does with a failed rebuild: throw `error`, or recover by going on without the rebuilt
 * tools (and fall back to the Mastra-wide tools or `ToolNotFoundError`). Tagged, because a build can
 * reject with `undefined` and must still be thrown.
 */
type ToolsBuildFailureDecision = { action: 'throw'; error: unknown } | { action: 'recover' };

function decideOnToolsBuildFailure(
  { error, agentResolved }: NonNullable<RunToolsBuild['failure']>,
  options: RebuildRunToolsOptions,
): ToolsBuildFailureDecision {
  if (error instanceof DurableProcessorRebuildError) return { action: 'throw', error };
  const entry = getRunRegistryEntry(options.runId, options.mastra);
  // Falling back would silently drop call-time toolsets, so surface the failure.
  if ((options.options?.toolsetToolNames?.length ?? 0) > 0 && !isHydratedRegistryEntry(entry)) {
    return { action: 'throw', error };
  }
  if (agentResolved && options.rehydrateProcessors && (!entry?.outputProcessors || !entry.processorStates)) {
    return { action: 'throw', error: new DurableProcessorRebuildError(options.agentId, error) };
  }
  return { action: 'recover' };
}

function joinedStepsOf(shared: { joiners: () => number }): { joinedSteps?: number } {
  const joinedSteps = shared.joiners();
  return joinedSteps > 0 ? { joinedSteps } : {};
}

/**
 * Waits for a shared tool build. A step aborted while it waits rethrows the abort. If it started the build,
 * the span is ended when the build settles, as the steps still waiting for it see the outcome.
 */
async function waitForToolsBuild(
  shared: ReturnType<typeof shareColdBuild<RunToolsBuild>>,
  options: RebuildRunToolsOptions,
): Promise<RunToolsBuild> {
  try {
    return await shared.build;
  } catch (abortReason) {
    void shared.started?.then(build => endAbandonedBuildSpan(build, shared, options));
    throw abortReason;
  }
}

function endAbandonedBuildSpan(
  { restore, failure, installedNothing }: RunToolsBuild,
  shared: { joiners: () => number },
  options: RebuildRunToolsOptions,
): void {
  if (failure) {
    restore.fail(failure.error);
    if (decideOnToolsBuildFailure(failure, options).action === 'recover') restore.swallow();
  }
  // Joined steps may still have been waiting when it finished, and then it installed its tools.
  const installed = installedNothing ? { installed: false } : {};
  restore.end({ ...joinedStepsOf(shared), starterStoppedWaiting: true, ...installed });
}

/** Builds the run's tools for {@link rebuildRunToolsFromMastra}. Never rejects: a failure is returned. */
async function buildRunTools(
  mastra: Mastra,
  options: RebuildRunToolsOptions,
  abandoned: () => boolean,
): Promise<RunToolsBuild> {
  const { runId, agentId, state, options: execOptions, requestContextEntries, requestContext, logger } = options;

  const restore = await openRestoreSpan(options.restoreTrace, runId, {
    rehydrateProcessors: Boolean(options.rehydrateProcessors),
  });
  let agentResolved = false;
  let closeScope: (() => void) | undefined;
  try {
    const agent = await restore.phase('agent', () => resolveRunAgent(mastra, agentId, runId, options.agentVersionId));
    agentResolved = true;
    const processorAgent = isDurableAgentLike(agent) && agent.agent !== agent ? agent.agent : agent;
    // Restore the caller's request context so request-scoped tools, workspace
    // and memory resolve with the same configuration as the original call.
    const resolveRequestContext = restoreRequestContext(
      requestContextEntries,
      requestContext,
      undefined,
      state.scopeGrant,
    );
    const backgroundTasks = resolveBackgroundTasks(mastra, agent, execOptions);
    // As in preparation: the processor pipeline rebuilt below reuses these resolutions while the
    // restored context is unchanged. Closed in `finally`: the registry write that parks the context
    // runs synchronously before it, so nothing reads the context while the scope is open.
    closeScope = agent.__openPreparationScope?.(resolveRequestContext);

    // The controller's toolsets are built before the run's preparation, so a controller tools callback
    // writes the context before anything resolves; restore them first here too.
    const toolsets = await restore.phase('toolsets', () =>
      restoreWorkerToolsets(mastra, resolveRequestContext, execOptions?.toolsetToolNames),
    );
    // As in resolveRuntimeDependencies: default options before any lookup.
    const resolvedDefaultOptions = await restore.phase('defaultOptions', () =>
      resolveDefaultOptions(agent, resolveRequestContext, state),
    );
    // Resolved before the agent's tools, as preparation resolves them, so tools built for a model (web
    // search) are built for the run's model. Only handed to tool assembly: the entry gets no model, so
    // the model step still completes it. A tool step never needed the model, so a failed lookup is not
    // its failure: assembly then resolves the model itself, as it did before, where a source asks.
    const model: MastraLanguageModel | undefined = await restore.phase('model', async () => {
      try {
        return await (agent as any).getModel?.({ requestContext: resolveRequestContext });
      } catch (error) {
        logger?.debug?.(
          `[DurableAgent:${agentId}] Tool rebuild could not resolve the model for run ${runId}: ${error}`,
        );
        return undefined;
      }
    });
    // The tools close over the same instances unless the agent's `tools` function writes the context
    // first; then they resolve their own.
    const memory: MastraMemory | undefined = await restore.phase('memory', () =>
      (agent as any).getMemory?.({ requestContext: resolveRequestContext }),
    );
    const workspace: Workspace | undefined = await restore.phase('workspace', () =>
      (agent as any).getWorkspace?.({ requestContext: resolveRequestContext }),
    );

    // Recorded with the tools, so a model step reuses them only with a model they fit.
    let toolsModel: ToolsModelFields | undefined;
    const tools = await restore.phase('tools', () =>
      agent.getToolsForExecution({
        runId,
        toolsets,
        threadId: state.threadId,
        resourceId: state.resourceId,
        requestContext: resolveRequestContext,
        memoryConfig: state.memoryConfig,
        autoResumeSuspendedTools: execOptions?.autoResumeSuspendedTools,
        clientTools: execOptions?.clientTools as ToolsInput | undefined,
        backgroundTaskEnabled: Boolean(backgroundTasks.backgroundTaskManager),
        backgroundTaskPolicy: execOptions?.backgroundTaskPolicy,
        resolvedDefaultOptions,
        ...(model ? { model } : {}),
        resolvedRuntime: { memory, workspace },
        prepareSpanParent: restore.span,
        onModelResolved: resolved => {
          toolsModel = toolsModelFields(resolved);
        },
      }),
    );

    // A hydrated entry means the caller's process still holds the toolset tools
    // (e.g. a memoryless run rebuilding only for a save queue), so nothing was lost.
    const toolsetsLocal = isHydratedRegistryEntry(getRunRegistryEntry(runId, mastra as Mastra | undefined));
    if (!toolsetsLocal) {
      await restore.phase('tools', async () =>
        assertToolsetToolsAvailable(tools, execOptions?.toolsetToolNames, agentId, runId),
      );
    }

    const saveQueueManager = makeSaveQueueManager(memory, runId, mastra);
    let existing = getRunRegistryEntry(runId, mastra as Mastra | undefined);
    const rebuiltProcessors: Partial<Awaited<ReturnType<typeof rebuildProcessorPipeline>>> =
      !options.rehydrateProcessors
        ? {}
        : existing?.outputProcessors && existing.processorStates
          ? {
              inputProcessors: existing.inputProcessors,
              llmRequestInputProcessors: existing.llmRequestInputProcessors,
              outputProcessors: existing.outputProcessors,
              errorProcessors: existing.errorProcessors,
              processorStates: existing.processorStates,
            }
          : await rebuildProcessorPipeline({
              agent,
              agentId,
              requestContext: resolveRequestContext,
              emptyErrorProcessorOverride: execOptions?.emptyErrorProcessorOverride,
              processorStates: existing?.processorStates,
              logger,
              phase: restore.phase,
            });

    // Every step that waited for this build stopped (its run stopped or its claim was lost). Its tools
    // carry that segment's caller, so they must not become the tools a later step finds in the entry.
    if (abandoned()) {
      const unused = { tools, workspace, memory, saveQueueManager, ...rebuiltProcessors };
      return { restore, result: { ...unused, requestContext: resolveRequestContext }, installedNothing: true };
    }

    // Write back so sibling steps in this process reuse the rebuilt tools and
    // processor pipeline. Only fill fields the entry is missing — never clobber
    // live per-request instances from a populated in-process entry.
    // The segment label goes with the tools, so a step of a later segment rebuilds them for its caller.
    const toolsSegment = getStepSegment(runId, requestContext);
    const patch: Partial<RunRegistryEntry> = {
      tools,
      toolsRequestContext: resolveRequestContext,
      toolsBuild: recordedToolsBuild(options, toolsModel),
      toolsSegment,
      workspace,
      memory,
      saveQueueManager,
      agent: processorAgent,
      ...backgroundTasks,
      ...rebuiltProcessors,
      ...(options.rehydrateProcessors ? { requestContext: resolveRequestContext, requestContextRebuilt: true } : {}),
    };
    // A sibling may have published during construction. Keep lookup, merge and return synchronous.
    existing = getRunRegistryEntry(runId, mastra as Mastra | undefined);
    if (existing) {
      if (options.rehydrateProcessors && !existing.requestContext) {
        existing.requestContext = resolveRequestContext;
        existing.requestContextRebuilt = true;
      }
      const registryModel = existing.model as { __metadataOnly?: boolean } | undefined;
      const hasAuthoritativeToolSnapshot =
        existing.isPlaceholder !== true &&
        !!registryModel &&
        registryModel.__metadataOnly !== true &&
        (existing.baseTools !== undefined || existing.tools !== undefined);
      if (!hasAuthoritativeToolSnapshot && Object.keys(existing.tools ?? {}).length === 0) {
        // The tools write to the context they were built with (the delegation bail flag), so later steps
        // read the flag from this build's context, never another build's.
        existing.tools = tools;
        existing.toolsRequestContext = resolveRequestContext;
        existing.toolsBuild = recordedToolsBuild(options, toolsModel);
        existing.toolsSegment = toolsSegment;
      }
      // The step seeded this entry only to hear aborts while it waited; without that seed the build would
      // have created the entry, unmarked. Readers of the mark must see the same. It is still not
      // hydrated: that needs a model, which only a model step adds.
      if (isAbortListenerSeed(existing)) existing.isPlaceholder = undefined;
      existing.workspace ??= workspace;
      existing.memory ??= memory;
      existing.saveQueueManager ??= saveQueueManager;
      existing.inputProcessors ??= rebuiltProcessors.inputProcessors;
      existing.llmRequestInputProcessors ??= rebuiltProcessors.llmRequestInputProcessors;
      existing.outputProcessors ??= rebuiltProcessors.outputProcessors;
      existing.errorProcessors ??= rebuiltProcessors.errorProcessors;
      existing.processorStates ??= rebuiltProcessors.processorStates;
      existing.agent ??= processorAgent;
      existing.backgroundTaskManager ??= backgroundTasks.backgroundTaskManager;
      existing.backgroundTasksConfig ??= backgroundTasks.backgroundTasksConfig;
    } else {
      existing = patch as RunRegistryEntry;
      setRunRegistryEntry(runId, existing, mastra as Mastra | undefined);
    }

    const result: RebuiltRunTools = {
      tools,
      workspace,
      memory,
      saveQueueManager,
      inputProcessors: existing.inputProcessors,
      llmRequestInputProcessors: existing.llmRequestInputProcessors,
      outputProcessors: existing.outputProcessors,
      errorProcessors: existing.errorProcessors,
      processorStates: existing.processorStates,
      requestContext: resolveRequestContext,
    };
    return { restore, result };
  } catch (error) {
    return { restore, failure: { error, agentResolved } };
  } finally {
    // Closed when the build settles, before the step that started it ends the span.
    closeScope?.();
  }
}

/**
 * Resolve the language model from serialized config.
 *
 * Note: This is a fallback when the model is not in the run registry.
 * The preferred approach is to store the actual model instance in the
 * run registry during preparation and retrieve it via runRegistry.getModel().
 *
 * This fallback returns a metadata-only stub that will fail the
 * isSupportedLanguageModel check with a descriptive error message.
 */
export function resolveModel(config: SerializableModelConfig, _mastra?: Mastra): MastraLanguageModel {
  const metadataError = () => {
    throw new Error(
      `Model ${config.provider}/${config.modelId} is a metadata-only stub. ` +
        `The actual model instance should be resolved from the run registry.`,
    );
  };

  return {
    provider: config.provider,
    modelId: config.modelId,
    specificationVersion: config.specificationVersion ?? 'v2',
    supportedUrls: {},
    doGenerate: metadataError,
    doStream: metadataError,
    __metadataOnly: true,
  } as MastraLanguageModel;
}

/**
 * Reconstruct the _internal (StreamInternal) object from available state
 */
export function resolveInternalState(options: {
  state: SerializableDurableState;
  memory?: MastraMemory;
  saveQueueManager?: SaveQueueManager;
  tools?: Record<string, CoreTool>;
}): StreamInternal {
  const { state, memory, saveQueueManager, tools } = options;

  return {
    // Functions - create fresh
    now: () => Date.now(),
    generateId: () => crypto.randomUUID(),
    currentDate: () => new Date(),

    // Class instances - from resolved state
    saveQueueManager,
    memory,

    // Serializable state
    memoryConfig: state.memoryConfig,
    threadId: state.threadId,
    resourceId: state.resourceId,
    threadExists: state.threadExists,

    // Tools if provided - cast to ToolSet for compatibility
    // CoreTool and ToolSet are structurally compatible at runtime
    stepTools: tools as ToolSet | undefined,
  };
}

/**
 * Resolve a single tool by name from Mastra's global tool registry
 */
export function resolveTool(toolName: string, mastra?: Mastra): CoreTool | undefined {
  // Get from Mastra's global tool registry
  try {
    return mastra?.getTool?.(toolName as any) as CoreTool | undefined;
  } catch {
    // Tool not found in global registry
    return undefined;
  }
}

/**
 * Check if a tool requires human approval.
 *
 * Mirrors the non-durable precedence:
 *  - Function-form global `requireToolApproval` is evaluated per call with
 *    `(toolName, args, ...)`. Throwing defaults to "require approval" (safe).
 *  - Boolean global / tool-level `requireApproval` seed the decision.
 *  - Approval-exempt tools (skill tools) never require approval.
 *  - A per-tool `needsApprovalFn` is authoritative when
 *    present and overrides the seed. It receives `{ requestContext, workspace }`
 *    as its second argument, exactly like the non-durable loop.
 *
 * In durable execution the function form lives on the run registry, not on
 * the serialized workflow input — pass the resolved value from the caller.
 */
export async function toolRequiresApproval(
  tool: CoreTool,
  globalRequireApproval?: RequireToolApproval,
  args?: Record<string, unknown>,
  approvalContext?: Partial<ToolApprovalContext> & { toolName: string },
): Promise<boolean> {
  if (isApprovalExempt(tool)) return false;

  let globalRequires: boolean;
  if (typeof globalRequireApproval === 'function') {
    try {
      globalRequires = !!(await globalRequireApproval({
        toolName: approvalContext?.toolName ?? '',
        args: args ?? {},
        requestContext: approvalContext?.requestContext,
        workspace: approvalContext?.workspace,
      }));
    } catch {
      // On error, default to requiring approval (safe default).
      globalRequires = true;
    }
  } else {
    globalRequires = !!globalRequireApproval;
  }

  let requires = globalRequires || !!(tool as any).requireApproval;

  // needsApprovalFn overrides all other flags
  const needsApprovalFn = getNeedsApprovalFn(tool);
  if (needsApprovalFn) {
    try {
      requires = !!(await needsApprovalFn(args ?? {}, {
        requestContext: approvalContext?.requestContext,
        workspace: approvalContext?.workspace,
      }));
    } catch {
      // On error, default to requiring approval (safe default)
      requires = true;
    }
  }

  return requires;
}

/**
 * Extract tool metadata needed for LLM from resolved tools
 * This is useful when we need to pass tool info to the model
 */
export function extractToolsForModel(
  tools: Record<string, CoreTool>,
  _toolsMetadata: SerializableToolMetadata[],
): Record<string, CoreTool> {
  // Return the tools as-is since they're already in CoreTool format
  // The metadata is just for reference/serialization
  return tools;
}

/**
 * Resolve a language model from a serialized model config.
 *
 * This is used during durable execution to reconstruct models from
 * serialized configuration. It uses the originalConfig string (e.g., 'openai/gpt-4o')
 * to resolve the model through the standard model resolution pipeline.
 *
 * @param config The serialized model configuration
 * @param mastra Optional Mastra instance for custom gateways
 * @returns Resolved language model
 */
export async function resolveModelFromConfig(
  config: SerializableModelConfig,
  mastra?: Mastra,
): Promise<MastraLanguageModel> {
  const requestContext = new RequestContext();

  // Use originalConfig if available (e.g., 'openai/gpt-4o'), otherwise construct from provider/modelId
  const modelConfigString = config.originalConfig ?? `${config.provider}/${config.modelId}`;

  if (typeof modelConfigString === 'string') {
    return (await resolveModelConfig(modelConfigString, requestContext, mastra)) as MastraLanguageModel;
  }

  // If originalConfig is an object, pass it through
  return (await resolveModelConfig(
    modelConfigString as Parameters<typeof resolveModelConfig>[0],
    requestContext,
    mastra,
  )) as MastraLanguageModel;
}

/**
 * Resolve a model from a model list entry.
 *
 * @param entry The model list entry with config, maxRetries, enabled
 * @param mastra Optional Mastra instance
 * @returns Resolved language model
 */
export async function resolveModelFromListEntry(
  entry: SerializableModelListEntry,
  mastra?: Mastra,
): Promise<MastraLanguageModel> {
  return resolveModelFromConfig(entry.config, mastra);
}
