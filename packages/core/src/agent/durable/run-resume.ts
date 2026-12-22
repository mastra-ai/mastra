import { ErrorCategory, ErrorDomain, MastraError } from '../../error';
import { SpanType, createObservabilityContext, getWorkflowResumeTracingContext } from '../../observability';
import type { TracingOptions } from '../../observability';
import type { RequestContext } from '../../request-context';
import { ChunkFrom } from '../../stream';
import type { ChunkType } from '../../stream';
import type { ToolCallChunk } from '../../stream/types';
import type { CoreTool } from '../../tools/types';
import { refreshStepToolsForCaller } from '../../utils';
import type { WorkflowRunState } from '../../workflows/types';
import type { AgentExecutionOptions, PublicAgentExecutionOptions } from '../agent.types';
import { beginGoalActivity, stopGoalActivity } from '../goal';
import { modelSpanAttributes } from '../model-span-attributes';
import { buildResumeSpanInput } from '../resume-span-input';
import { openAgentRunSpan } from '../run-span';
import { getSuspendedToolCalls } from '../suspended-run-snapshot';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import { setExecutionClaim } from './execution-fence';
import { createRunAbortController } from './run-abort';
import { createRunCleanup } from './run-cleanup';
import { deleteRunRegistryEntry, getRunRegistryEntry } from './run-registry';
import type { ExtendedRunRegistry } from './run-registry';
import type { DurableRunStart } from './run-start';
import {
  carrySegmentAutoResume,
  carrySegmentCallOutputProcessors,
  carrySegmentSpans,
  openedSegment,
} from './segment-spans';
import type { SegmentSpanData } from './segment-spans';
import { durableRunSignalsStore } from './stored-signal-drain';
import { createDurableAgentStream } from './stream-adapter';
import type {
  DurableAgentStreamOptions,
  DurableAgentStreamResult,
  DurableAgenticWorkflowInput,
  RunRegistryEntry,
} from './types';

export type DurableAgentResumeOptions<OUTPUT = undefined> = DurableAgentStreamOptions<OUTPUT> & {
  toolCallId?: string;
};

/** A durable `resume()` call whose options and run the agent resolved, for its run runtime to run. */
export interface DurableResumeRequest<OUTPUT> {
  runId: string;
  resumeData: unknown;
  /** The call's own options. Some choices depend on what the call itself passed. */
  callOptions: DurableAgentResumeOptions<OUTPUT> | undefined;
  /** The call's options merged over the agent's `defaultOptions`. */
  options: DurableAgentResumeOptions<OUTPUT>;
  defaultOptions: PublicAgentExecutionOptions<any>;
  /** The run's local registry entry. */
  entry: RunRegistryEntry;
  /** The run's persisted snapshot when this call rebuilt the run from storage. */
  coldSnapshot: WorkflowRunState | undefined;
  memoryInfo: ReturnType<ExtendedRunRegistry['getMemoryInfo']>;
  /** The request context the resumed segment runs with. */
  requestContext: RequestContext;
  /** The segment's tracing options: the call's over the run's, with the resolved hide and request-context-key settings. */
  tracingOptions: TracingOptions;
  /** The segment's `autoResumeSuspendedTools`. Unset keeps the value in the run's workflow input. */
  autoResumeSuspendedTools: boolean | undefined;
  /** Releases the resumed tool call's in-flight marker. Called once the segment settles. */
  releaseResumeMarker: () => void;
}

/**
 * Runs the next segment of a suspended durable run: claims the run, checks the resume against its snapshot,
 * rebuilds the call's tools, opens the segment's spans and stream, and dispatches the workflow's resume.
 */
export async function resumeDurableRun<OUTPUT>(
  { runtime, host, engine }: DurableRunStart,
  {
    runId,
    resumeData,
    callOptions: options,
    options: resolvedOptions,
    defaultOptions,
    entry,
    coldSnapshot,
    memoryInfo,
    requestContext: resumeRequestContext,
    tracingOptions: resumeTracingOptions,
    autoResumeSuspendedTools: runAutoResume,
    releaseResumeMarker,
  }: DurableResumeRequest<OUTPUT>,
): Promise<DurableAgentStreamResult<OUTPUT>> {
  const { agent, hooks } = host;
  // Settle the prior segment before claiming the run and reading its snapshot
  // and event offset. The suspension chunk can arrive before the suspended
  // snapshot is persisted, and a late suspension event replayed into the new
  // segment would close it early.
  const priorExecution = getRunRegistryEntry(runId, host.getMastra())?.workflowExecution;
  await priorExecution?.catch(() => {
    /* errors already handled by the prior segment */
  });
  // Claimed before the abort controller and timeout are replaced, so a
  // conflicting resume leaves the executing segment's state untouched.
  // Memory is covered only once the run is known to be resumable below, so a
  // resume that lost the race never raises the memory fence past the winner.
  const executionFence = await runtime.claimExecution(runId, 'acquire');
  let requestTools: Record<string, CoreTool> | undefined;
  const rebuiltTools = new Map<RunRegistryEntry, Record<string, CoreTool>>();
  let initialToolCalls: ToolCallChunk[];
  let resumedText: { priorText: string; stepText: string } | undefined;
  let resumeOffset: number | 'latest';
  let persistedInput: DurableAgenticWorkflowInput | undefined;
  let suspendedToolCallIds: string[] = [];
  try {
    // A concurrent resume of the same suspension may have claimed and run it while this one
    // waited for the execution claim. Report that as a lost race, not a generic failure.
    const workflowsStore = await host.getMastra()?.getStorage()?.getStore('workflows');
    const current = await workflowsStore?.loadWorkflowSnapshot({
      workflowName: engine.workflowIds.loop,
      runId,
    });
    // The row is gone once a run finishes (possibly in another process). When
    // this process already ran a segment of the run (settled above), a missing
    // row means there is nothing left to resume; resuming anyway would write a
    // fresh `pending` row. A run that was only prepared has no row yet.
    if (workflowsStore && !current && priorExecution) {
      throw new MastraError({
        id: 'AGENT_RESUME_NO_SNAPSHOT_FOUND',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: `DurableAgent "${agent.name}" resume(${runId}) could not find a suspended run for this runId. The run has already finished (for example, an earlier approval or resume already handled it), never suspended, or the runId is invalid.`,
        details: { agentName: agent.name, runId },
      });
    }
    // Only a settled run counts: a just-suspended run's row can still read `running`
    // briefly, because the suspension chunk is emitted before the row is durable.
    if (current && !['suspended', 'running', 'pending', 'waiting'].includes(current.status)) {
      throw new MastraError({
        id: 'AGENT_RESUME_ALREADY_CLAIMED',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: `DurableAgent "${agent.name}" resume(${runId}) cannot resume the run because another resume of it already ran.`,
        details: { agentName: agent.name, runId },
      });
    }
    // A toolCallId that names none of the suspended calls would otherwise skip resume-data validation, and the
    // engine would resume whichever call is suspended, using up the suspension. Checked before this call's tools
    // are rebuilt, so a rejected resume leaves the run as it was.
    const toolCallId = options?.toolCallId;
    const suspendedCalls = current?.status === 'suspended' ? getSuspendedToolCalls(current) : [];
    if (
      toolCallId !== undefined &&
      suspendedCalls.length > 0 &&
      !suspendedCalls.some(call => call.toolCallId === toolCallId) &&
      !Object.hasOwn(current?.resumeLabels ?? {}, toolCallId)
    ) {
      if (!priorExecution) {
        runtime.registry.cleanup(runId);
        deleteRunRegistryEntry(runId, host.getMastra());
      }
      const suspendedIds = suspendedCalls.map(call => call.toolCallId ?? '').filter(Boolean);
      throw new MastraError({
        id: 'AGENT_RESUME_TOOL_CALL_NOT_SUSPENDED',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: `DurableAgent "${agent.name}" resume(${runId}) cannot resume tool call "${toolCallId}" because it is not suspended. The run is still suspended on: ${suspendedIds.join(', ')}.`,
        details: { agentName: agent.name, runId, toolCallId, suspendedToolCallIds: suspendedIds.join(',') },
      });
    }
    // A warm resume holds tools built for an earlier request, which close over its request context, delegation
    // hooks, and tool hooks (#25960). Rebuild them for this call every time, and fail the resume if that fails, so
    // the suspended call and later steps never run an earlier caller's build. Processor-added tools are rebuilt for
    // this call's request context (#27544). Cold resumes already rebuilt everything in prepare() above.
    if (!coldSnapshot) {
      try {
        requestTools = await hooks.agentForExecution().getToolsForExecution({
          toolsets: resolvedOptions.toolsets,
          clientTools: resolvedOptions.clientTools,
          threadId: memoryInfo?.threadId,
          resourceId: memoryInfo?.resourceId,
          runId,
          requestContext: resumeRequestContext,
          memoryConfig: resolvedOptions.memory?.options,
          autoResumeSuspendedTools: resolvedOptions.autoResumeSuspendedTools,
          // resolvedOptions always carries defaultOptions.delegation, so only a delegation passed
          // to this resume may replace the one the first call parked on the entry.
          delegation: options?.delegation
            ? resolvedOptions.delegation
            : (entry.delegation ?? resolvedOptions.delegation),
          hooks: resolvedOptions.hooks,
          // Build for the method that started the run. `closeOnSuspend` is also a
          // stream() option and resumeStream() always sets it, so it cannot tell (#29436).
          methodType: entry.methodType ?? 'stream',
          backgroundTaskEnabled: Boolean(entry.backgroundTaskManager),
          backgroundTaskPolicy: resolvedOptions.backgroundTaskPolicy,
          model: entry.model,
          resolvedDefaultOptions: defaultOptions,
        });
      } catch (error) {
        host.getMastra()?.getLogger?.()?.error?.(`[DurableAgent] resume(${runId}) tool resolution failed: ${error}`);
        // The run keeps its own context: a later resume without one starts from the run's context, never from
        // this caller's. Marked rebuilt, it is no longer returned as an execution's live context.
        for (const reg of new Set([entry, getRunRegistryEntry(runId, host.getMastra())])) {
          if (reg) reg.requestContextRebuilt = true;
        }
        throw error;
      }
      for (const reg of new Set([entry, getRunRegistryEntry(runId, host.getMastra())])) {
        if (reg) rebuiltTools.set(reg, refreshStepToolsForCaller(reg.tools ?? {}, requestTools, resumeRequestContext));
      }
    }
    // Checked against the tools the suspended call will execute: this call's build for a warm resume, the tools
    // the run registered for a cold one.
    if (current) {
      const registered = getRunRegistryEntry(runId, host.getMastra()) ?? entry;
      const registeredTools = registered.tools ?? entry.tools ?? {};
      try {
        await hooks.validateToolResumeData({
          snapshot: current,
          toolCallId: options?.toolCallId,
          resumeData,
          requestContext: resumeRequestContext,
          executableTools: rebuiltTools.get(registered) ?? registeredTools,
          runId,
          method: 'resume',
        });
      } catch (error) {
        // A rejected resume of a run this process never executed (a cold resume, or the idle
        // loop re-entering one) must not leave behind the entry prepare() registered for it.
        if (!priorExecution) {
          runtime.registry.cleanup(runId);
          deleteRunRegistryEntry(runId, host.getMastra());
        }
        throw error;
      }
    }
    if (resumeRequestContext) await runtime.coverMemory(executionFence, resumeRequestContext);
    ({ toolCalls: initialToolCalls, resumedText } = await runtime.loadSuspendedIteration(runId));
    // Skip events already broadcast by the original run (e.g. the SUSPENDED
    // chunk that paused it). Without this, a resume that closes on suspend
    // (resumeGenerate) would immediately close on the replayed SUSPENDED.
    resumeOffset = await engine.getPubsubOffset(host.streamBus().forRun(agent.__usesSharedRunLog()).pubsub, runId);
    persistedInput = current?.context?.input as DurableAgenticWorkflowInput | undefined;
    suspendedToolCallIds = Object.keys(current?.resumeLabels ?? {});
    // A parked run that lost its thread lease must hold it again before the segment runs. Later
    // registration fails open, so take it here: a successor that now holds the thread refuses this
    // resume instead of running beside it, and the run stays parked.
    // The lease also moves to this resume's claim generation here, before the stream continues and the workflow is
    // dispatched, so the parked renewal is stopped before anything marks the run running again.
    await agentThreadStreamRuntime.reacquireParkedRunLease(runId, agent.getPubSub(), executionFence.generation);

    await runtime.loadRecalledMessages(runId, coldSnapshot, resumeRequestContext);
    // Publish a warm resume's tools only after setup succeeds, so a rejected attempt
    // cannot change the paused step's tool map for the next caller.
    for (const [reg, tools] of rebuiltTools) {
      reg.tools = tools;
      // Later steps start from this caller's build alone; processors run again on each step.
      reg.baseTools = requestTools;
      reg.requestTools = requestTools;
      if (options?.delegation) reg.delegation = resolvedOptions.delegation;
    }
    // A rejected resume must not replace the context of the active segment.
    entry.requestContext = resumeRequestContext;
    entry.requestContextRebuilt = false;
    const globalEntryForContext = getRunRegistryEntry(runId, host.getMastra());
    if (globalEntryForContext) {
      globalEntryForContext.requestContext = resumeRequestContext;
      globalEntryForContext.requestContextRebuilt = false;
    }
    for (const reg of new Set([entry, globalEntryForContext])) {
      if (reg && runAutoResume !== undefined) reg.autoResumeSuspendedTools = runAutoResume;
    }
  } catch (error) {
    // The segment never started: release the run so it can be resumed again.
    await executionFence.settle(async () => {});
    throw error;
  }
  setExecutionClaim(resumeRequestContext, runId, executionFence.claim);
  for (const reg of [entry, getRunRegistryEntry(runId, host.getMastra())]) {
    if (!reg) continue;
    reg.executionFence = executionFence;
    reg.resumeToolCallId = resolvedOptions.toolCallId;
    // This process holds the resume's live request, so its steps adopt the tools built here
    // instead of rebuilding them from the snapshot.
    if (!coldSnapshot) {
      reg.toolsSegment = undefined;
      reg.toolsRequestContext = undefined;
    }
  }

  // Install a fresh abort controller for the resumed segment. The original
  // controller is gone (the stream that owned it has already settled), so
  // we overwrite the registry slot. If the caller passed an external
  // signal, forward it onto the new internal controller.
  const { controller: abortController, detach: detachExternalAbort } = createRunAbortController(
    resolvedOptions.abortSignal,
  );
  if (agentThreadStreamRuntime.isRunAborted(runId, agent.getPubSub())) {
    abortController.abort();
  }
  // Re-arm the run-level execution budget for the resumed session (#21724).
  // Warm resumes read the original budget parked on the registry entry;
  // cold resumes restored it from the persisted workflow input during
  // prepare(). A caller-supplied modelSettings on the resume call wins.
  const resumeTotalMs = (resolvedOptions.modelSettings as { timeout?: { totalMs?: number } } | undefined)?.timeout
    ?.totalMs;
  if (resumeTotalMs !== undefined) {
    entry.timeoutTotalMs = resumeTotalMs;
  }
  // The resumed segment's deadline saves the turn from the run's persisted input, as a first segment does.
  if (persistedInput) runtime.trackRunInput(executionFence, persistedInput);
  runtime.installAbortWithTotalTimeout(entry, abortController, executionFence, detachExternalAbort);
  const globalEntryForAbort = getRunRegistryEntry(runId, host.getMastra());
  if (globalEntryForAbort) {
    globalEntryForAbort.abortController = abortController;
    globalEntryForAbort.abortSignal = entry.abortSignal;
  }

  const segment = runtime.beginSegment(runId);

  // Assigned once the stream is created below so the shared performCleanup()
  // closure can unsubscribe the pubsub reader (via streamCleanup) from both
  // the auto-cleanup timer and the explicit cleanup() path — mirroring observe().
  let streamCleanup: (() => void) | undefined;
  // Set when a concurrent resume ran the run first: the topic is that resume's.
  let lostResumeRace = false;
  // Set when the resume's thread registration failed before anything was dispatched. The run stays parked for its
  // next resume, which reads the same topic.
  let registrationFailure: { error: unknown } | undefined;

  // Single cleanup path for both the auto-cleanup timer and the explicit
  // cleanup(). Revokes continuation before unsubscribing the pubsub reader,
  // then tears down the registry entries and pubsub topic this execution
  // still owns — an execution that recovered the run in this process holds
  // its own. The topic stays when the run's latest execution here (this one
  // or a later resume()) lost the run: whoever took it over, in any process,
  // writes to it. Runs at most once.
  const runCleanup = createRunCleanup({
    scheduleTimer: cleanup => runtime.scheduleReaderCleanup(executionFence, cleanup),
    release: () => {
      hooks.forgetRunRelease(runId, runCleanup.run);
      agentThreadStreamRuntime.closeRunContinuation(output, agent.getPubSub());
      streamCleanup?.();
      if (runtime.releaseSegment(runId, segment, entry)) {
        if (getRunRegistryEntry(runId, host.getMastra()) === globalEntryForAbort) {
          deleteRunRegistryEntry(runId, host.getMastra());
          if (
            !runtime.isReaderUnverified(executionFence) &&
            !lostResumeRace &&
            !registrationFailure &&
            (globalEntryForAbort?.executionFence ?? executionFence).ownsRunTopics()
          ) {
            runtime.clearPubsubTopic(runId, globalEntryForAbort);
          }
        }
      }
    },
  });
  const performCleanup = runCleanup.run;
  const scheduleAutoCleanup = runCleanup.schedule;

  const globalEntry = getRunRegistryEntry(runId, host.getMastra());
  const resumeModel = globalEntry?.model as any;

  // Open a fresh AGENT_RUN + MODEL_GENERATION for the resumed segment on the same
  // traceId — the originals were ended as `suspended` and can't be reopened. Post-resume
  // steps + terminal end() target these via the registry override.
  // Opened before the stream adapter so per-chunk processor spans parent under it.
  const origTraceId = entry.agentSpan?.traceId;
  const origSpanId = entry.agentSpan?.id;
  // Spans this resume opened, ended by it alone if it turns out to have lost the run.
  const ownResumeSpans: Array<{ error: (options: { error: Error; endSpan: boolean }) => void } | undefined> = [];
  // The pair every worker's steps report under for this segment; none when it opened no spans.
  let resumeSegment: SegmentSpanData | null = null;
  if (origTraceId && host.getMastra()?.observability) {
    try {
      const ag = hooks.agentForExecution();
      const agentTracingPolicy = typeof ag.getTracingPolicy === 'function' ? ag.getTracingPolicy() : undefined;
      const suspendedToolCallId = resolvedOptions.toolCallId ?? suspendedToolCallIds[0];
      const resumeAgentSpan = openAgentRunSpan({
        agent: ag,
        entity: ag,
        runId,
        kind: 'resumed',
        tracingPolicy: agentTracingPolicy,
        input: buildResumeSpanInput(resumeData, {
          toolCallId: suspendedToolCallId,
          toolName: initialToolCalls.find(call => call.payload.toolCallId === suspendedToolCallId)?.payload.toolName,
        }),
        attributes: { conversationId: memoryInfo?.threadId, ...modelSpanAttributes(resumeModel) },
        metadata: {
          resourceId: memoryInfo?.resourceId,
          threadId: memoryInfo?.threadId,
          resumed: true,
          ...(origSpanId ? { resumedFromSpanId: origSpanId } : {}),
        },
        resumeFrom: getWorkflowResumeTracingContext(entry.agentSpan),
        tracingOptions: { ...resumeTracingOptions, traceId: origTraceId },
        samplingDecision: entry.agentSpan?.isValid,
        requestContext: resolvedOptions.requestContext,
        mastra: host.getMastra(),
      });
      const resumeModelSpan = resumeAgentSpan?.createChildSpan({
        type: SpanType.MODEL_GENERATION,
        outcome: null,
        name: `llm: '${resumeModel?.modelId ?? ''}'`,
        attributes: { model: resumeModel?.modelId, provider: resumeModel?.provider, streaming: true },
        tracingPolicy: agentTracingPolicy,
        metadata: { runId, resumed: true },
        requestContext: resolvedOptions.requestContext,
      });
      ownResumeSpans.push(resumeModelSpan, resumeAgentSpan);
      if (resumeAgentSpan) {
        resumeSegment = openedSegment(resumeAgentSpan, resumeModelSpan);
      }
      for (const reg of [entry, getRunRegistryEntry(runId, host.getMastra())]) {
        if (!reg) continue;
        reg.resumeAgentSpan = resumeAgentSpan;
        reg.resumeModelSpan = resumeModelSpan;
        // Fresh spans capture their own first-chunk clock, never a prior segment's.
        reg.resumeCompletionStartTime = undefined;
        reg.resumeTimeToFirstTokenMs = undefined;
      }
    } catch (error) {
      // Span bookkeeping must never block resume.
      host.getMastra()?.getLogger?.()?.warn?.(`[DurableAgent] Failed to open resume spans: ${error}`);
    }
  }
  carrySegmentSpans(resumeRequestContext, runId, resumeSegment);
  if (runAutoResume !== undefined) carrySegmentAutoResume(resumeRequestContext, runId, runAutoResume);
  // A cold resume prepared the run again with the resume's options, so this entry says whether this
  // process's reader applies output processors passed with the resume.
  carrySegmentCallOutputProcessors(resumeRequestContext, runId, entry.holdsCallOutputProcessors === true);
  const resumeSegmentSpan = entry.resumeAgentSpan ?? entry.agentSpan;

  // Same default-false semantics as the initial stream() path.
  const closeOnSuspend = (resolvedOptions as DurableAgentStreamOptions<OUTPUT>).closeOnSuspend ?? false;

  const {
    output,
    cleanup: createdStreamCleanup,
    detach: detachResumeStream,
    fail: failResumeStream,
    waitForEventDelivery,
    ready,
  } = createDurableAgentStream<OUTPUT>({
    pubsub: host.streamBus().forRun(agent.__usesSharedRunLog()).pubsub,
    runId,
    minGeneration: executionFence.generation,
    onTerminalEvent: runtime.owningReaderTerminal(runId, executionFence),
    messageId: crypto.randomUUID(),
    initialToolCalls,
    resumedText,
    model: {
      modelId: resumeModel?.modelId,
      provider: resumeModel?.provider,
      version: 'v3',
    },
    threadId: memoryInfo?.threadId,
    resourceId: memoryInfo?.resourceId,
    offset: resumeOffset,
    onChunk: resolvedOptions.onChunk,
    experimentalTransform: resolvedOptions.experimentalTransform,
    hideSignals: resolvedOptions.hideSignals,
    onStepFinish: resolvedOptions.onStepFinish,
    onFinish: resolvedOptions.onFinish,
    onStreamFinished: scheduleAutoCleanup,
    onError: async error => {
      await resolvedOptions.onError?.(error);
      scheduleAutoCleanup();
    },
    onAbort: async data => {
      // The run ended, so this resume is no longer in flight even while its execution unwinds
      // (an abort from another process lands before the execution here settles). A later resume
      // of the same call then learns the run was aborted instead of that it is still running.
      releaseResumeMarker();
      try {
        await resolvedOptions.onAbort?.(data);
      } finally {
        scheduleAutoCleanup();
      }
    },
    onSuspended: resolvedOptions.onSuspended,
    // Resume segments settle at the persisted workflow result below. A sibling
    // that was already suspended may not emit another SUSPENDED event, while
    // evented execution may emit one before its snapshot is safe to resume.
    closeOnSuspend: false,
    structuredOutput: entry.structuredOutput as any,
    outputProcessors: entry.outputProcessors,
    processorStates: entry.processorStates,
    agent: entry.agent,
    requestContext: resolvedOptions.requestContext,
    // Caller option wins, then the flag persisted at prepare time. Only fall
    // back to resolvedOptions (which merges agent defaultOptions) last, so a
    // configured default can't override the original run-level request.
    returnScorerData: options?.returnScorerData ?? entry.returnScorerData ?? resolvedOptions.returnScorerData,
    tracingContext: resumeSegmentSpan ? { currentSpan: resumeSegmentSpan } : undefined,
    messageList: globalEntry?.messageList ?? runtime.registry.getMessageList(runId),
    messageListFollowsStream: () => !engine.executesStepsLocally,
  });
  streamCleanup = createdStreamCleanup;
  // A terminal event during setup can release the segment before it is registered here.
  if (!runCleanup.done) hooks.rememberRunRelease(runId, performCleanup);

  // Wait for subscription to be ready, then resume workflow
  const requestContext = resolvedOptions.requestContext;

  const resumeStreamOptions: AgentExecutionOptions<OUTPUT> = {
    ...resolvedOptions,
    runId,
    autoResumeSuspendedTools: runAutoResume,
  } as AgentExecutionOptions<OUTPUT>;
  // Continue or register the thread stream before the workflow is dispatched, as a first start does: a worker in
  // another process can publish the resumed segment's first event as soon as the resume is dispatched, and the
  // claim has to name the stream that output belongs to. Resolves with that stream's id and mode, or `undefined`
  // when the run has no thread.
  const threadRegistration = (async (): Promise<
    { streamId: string; threadId: string; resourceId?: string; produced: boolean; continued: boolean } | undefined
  > => {
    const continued = agentThreadStreamRuntime.continueRun(agent, output, resumeStreamOptions, agent.getPubSub(), {
      generation: executionFence.generation,
      // An owned deadline is lost but still owns the run. Only a takeover does not.
      ownershipLost: () => !executionFence.ownsRunTopics(),
    });
    if (continued) {
      // A continued stream keeps the mode and thread it was registered with, read right after it continued.
      const streamId = agentThreadStreamRuntime.getThreadRunStreamId(runId, agent.getPubSub());
      const thread = agentThreadStreamRuntime.getThreadRunTarget(runId, agent.getPubSub());
      return streamId === undefined || !thread
        ? undefined
        : {
            streamId,
            threadId: thread.threadId,
            ...(thread.resourceId ? { resourceId: thread.resourceId } : {}),
            produced: agentThreadStreamRuntime.isThreadRunProduced(runId, agent.getPubSub()),
            continued: true,
          };
    }
    // A new stream is a new decision. The run's persisted marker covers a start that passed its own processors.
    const produced = runtime.producesThreadStream(
      persistedInput?.options?.callOutputProcessors === true ||
        entry.holdsCallOutputProcessors === true ||
        (options as { outputProcessors?: unknown } | undefined)?.outputProcessors !== undefined,
    );
    const registered = await agentThreadStreamRuntime.registerRun(
      agent,
      output,
      resumeStreamOptions,
      agent.getPubSub(),
      {
        continuation: closeOnSuspend ? undefined : 'across-suspension',
        generation: executionFence.generation,
        // This resume dispatches nothing without the registration, so a failed one leaves the run parked.
        discardIfUnregistered: true,
        // An owned deadline is lost but still owns the run. Only a takeover does not.
        ownershipLost: () => !executionFence.ownsRunTopics(),
        stepOwner: () => getRunRegistryEntry(runId, host.getMastra()),
        signalsStore: persistedInput?.signalsStored
          ? await durableRunSignalsStore({ mastra: host.getMastra(), runId, input: persistedInput })
          : undefined,
        resolveSignalsStore: persistedInput?.signalsStored
          ? () => durableRunSignalsStore({ mastra: host.getMastra(), runId, input: persistedInput })
          : undefined,
        produced,
        // Local subscribers get the resumed stream's start from the local copy; followers elsewhere get the copy
        // publishProducedStart writes. A relayed stream keeps the relay's own rule.
        ...(produced ? { resumes: true } : {}),
      },
    );
    return registered && { ...registered, produced, continued: false };
  })().catch(error => {
    registrationFailure = { error };
    throw error;
  });

  const workflowExecution = executionFence.run(() =>
    Promise.all([ready, threadRegistration])
      .then(async ([, threadStream]) => {
        // The claim was set before the stream existed; it now names the stream, still ahead of the dispatch.
        runtime.setClaimThreadStream(resumeRequestContext, runId, executionFence, threadStream, threadStream?.produced);
        if (threadStream?.produced) runtime.detachProducedRunOnShutdown(entry, executionFence);
        if (threadStream?.produced && !threadStream.continued) {
          // A resume emits no `start` of its own. The relay opens a resumed stream with a synthetic one so followers
          // see the run running again; a produced stream gets it from here, before any worker writes to it.
          await runtime.publishProducedStart(resumeRequestContext, runId, executionFence, {
            type: 'start',
            runId,
            from: ChunkFrom.AGENT,
            payload: { messageId: output.messageId },
          } as ChunkType<any>);
        }
        if (await runtime.redeliverDeadlineError(entry, executionFence)) return;
        // Looked up inside the chain so a throw settles (releases) the claim.
        const workflow = host.workflow();
        // The prior segment was settled above (before the event-offset
        // capture), so the snapshot is already persisted as 'suspended'.
        await engine.beforeResume(host.logger());
        const run = await workflow.createRun({
          runId,
          resourceId: memoryInfo?.resourceId,
          pubsub: hooks.fenceRunPubSub(executionFence, abortController),
        });
        if (agent.__getGoalConfig()) {
          await beginGoalActivity({
            mastra: host.getMastra(),
            agentId: agent.id,
            threadId: memoryInfo?.threadId,
            runId,
            requestContext,
          });
        }
        // A run that keeps its signals in storage and fails here is closed with the consumed set its state ended
        // with, unless workers in other processes settle it: their settle closes it.
        const closesStoredSignals =
          persistedInput?.signalsStored === true &&
          !engine.prepareExecution(
            host.getMastra()?.pubsub ?? agent.getPubSub(),
            executionFence,
            host.logger(),
            host.guardrailLogger(),
          ).sharedExecution;
        let result;
        try {
          result = await runtime.withSuspensionAfterPersist(runId, () =>
            run.resume({
              resumeData,
              label: resolvedOptions.toolCallId,
              requestContext,
              actor: resolvedOptions.actor,
              ...createObservabilityContext({ currentSpan: entry.resumeAgentSpan ?? entry.agentSpan }),
              ...(closesStoredSignals ? { outputOptions: { includeState: true } } : {}),
            }),
          );
        } catch (error) {
          // This resume saw the run suspended when it claimed it, so the workflow no longer
          // being suspended means a concurrent resume ran it first. The run, its topic and
          // its spans belong to that resume: release the claim without writing run state
          // and report the lost race to this caller only.
          // When the resume claim is persisted (`persistResumeClaim`), the losing CAS reports the
          // race as WORKFLOW_RESUME_ALREADY_CLAIMED instead.
          if (
            error instanceof MastraError &&
            (error.id === 'WORKFLOW_RUN_NOT_SUSPENDED' || error.id === 'WORKFLOW_RESUME_ALREADY_CLAIMED')
          ) {
            const lost = new MastraError({
              id: 'AGENT_RESUME_ALREADY_CLAIMED',
              domain: ErrorDomain.AGENT,
              category: ErrorCategory.USER,
              text: `DurableAgent "${agent.name}" resume(${runId}) cannot resume the run because another resume of it already ran.`,
              details: { agentName: agent.name, runId },
            });
            lostResumeRace = true;
            await executionFence.settle(async () => {});
            for (const span of ownResumeSpans) span?.error({ error: lost, endSpan: true });
            await failResumeStream(lost);
            return;
          }
          throw error;
        } finally {
          await stopGoalActivity({ agentId: agent.id, runId });
          if (result?.status !== 'suspended' && workflow.runs.get(runId) === run) {
            workflow.runs.delete(runId);
          }
        }
        await hooks.settleExecution(runId, executionFence, {
          status: result?.status,
          ran: true,
          error:
            result?.status === 'failed'
              ? engine.workflowFailureError((result as any).error, 'Workflow resume failed')
              : undefined,
          ...(closesStoredSignals ? { state: (result as { state?: unknown } | undefined)?.state } : {}),
        });
        if (result?.status === 'suspended' && closeOnSuspend) {
          // The workflow result is the authoritative persisted suspension boundary.
          // Flush transport buffers, then wait for callbacks already delivered to
          // this observer before closing only the resume segment. This preserves
          // onSuspended delivery without advancing queued resumes against a stale
          // sibling snapshot. Settling first releases the run, so a queued
          // resume can claim it without waiting.
          await host.streamBus().forRun(agent.__usesSharedRunLog()).pubsub.flush();
          await waitForEventDelivery();
          detachResumeStream();
        }
      })
      .catch(async error => {
        // Dispatch runs only once the registration succeeded, so a failure recorded by the registration itself means
        // nothing was dispatched. The marker decides, not the rejection value: a value such as NaN equals nothing.
        if (registrationFailure) {
          // Nothing was dispatched and the run is still parked. Release the claim without writing run state and fail
          // only this caller's stream: a run-level error would tell the run's followers that it failed, although its
          // next resume can still finish it.
          await executionFence.settle(async () => {});
          const failure =
            registrationFailure.error instanceof Error
              ? registrationFailure.error
              : new Error(String(registrationFailure.error));
          for (const span of ownResumeSpans) span?.error({ error: failure, endSpan: true });
          await failResumeStream(failure);
          return;
        }
        return hooks.settleExecution(runId, executionFence, {
          error: engine.workflowExecutionError(error, 'Workflow resume failed'),
        });
      })
      .finally(detachExternalAbort),
  );
  const trackedResumeEntry = getRunRegistryEntry(runId, host.getMastra());
  if (trackedResumeEntry) {
    trackedResumeEntry.workflowExecution = workflowExecution;
  }
  void workflowExecution.then(releaseResumeMarker, releaseResumeMarker);
  // A failed registration also fails the dispatch above; the caller still learns of it here, as before.
  await threadRegistration;

  // Route the explicit cleanup through the shared performCleanup() so it and
  // the auto-cleanup timer release the same resources. As in stream(), a
  // cleanup() that arrives while the resumed run is still going waits for it
  // to settle: releasing the reader first drops the FINISH, so onFinish and
  // title generation are skipped and the registry entry is left behind.
  const cleanup = () => {
    if (runCleanup.done || output.status !== 'running') return performCleanup();
    void Promise.race([workflowExecution, executionFence.whenSettled])
      .then(() => host.streamBus().forRun(agent.__usesSharedRunLog()).pubsub.flush())
      .then(() => waitForEventDelivery())
      .catch(() => {})
      .finally(performCleanup);
  };

  const abort = async (reason?: unknown) => {
    if (!abortController.signal.aborted) {
      abortController.abort(reason);
    }
    // A run parked on a suspension has no steps left to stop; release it so
    // it is no longer listed as suspended. Released before the remote stop is
    // awaited, so a resume made once abort() returns finds the run released.
    if (agentThreadStreamRuntime.isRunParked(runId, agent.getPubSub())) agent.abortRunStream(runId);
    // Also stop the run wherever it is actually executing — see
    // `requestRemoteAbort`. The local controller above only reaches steps
    // running in this process.
    await hooks.requestRemoteAbort(runId);
  };

  return {
    output,
    get fullStream() {
      return output.fullStream as ReadableStream<any>;
    },
    runId,
    threadId: memoryInfo?.threadId,
    resourceId: memoryInfo?.resourceId,
    traceId: output.traceId,
    spanId: output.spanId,
    cleanup,
    abort,
  };
}
