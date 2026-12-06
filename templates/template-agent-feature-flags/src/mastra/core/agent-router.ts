import type { Mastra } from '@mastra/core';
import { isDurableAgentLike, type AgentExecutionOptionsBase } from '@mastra/core/agent';
import type { DurableAgentStreamResult } from '@mastra/core/agent/durable';
import type { TracingContext } from '@mastra/core/observability';
import { ProcessorRunner } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import type { ChunkType, MastraModelOutput } from '@mastra/core/stream';
import { z } from 'zod';
import { createFlagRequestContext } from './feature-flags/request-context.ts';
import { protectedStopSchema, type ProtectedStop } from './feature-flags/critical-control.ts';
import type { FlagExecution, FlagKey, FlagSnapshot, FlagSubject } from './feature-flags/resolver.ts';

export const agentMessageSchema = z.string().trim().min(1).max(16_000);
export const agentAnswerSchema = z.string().refine(answer => Boolean(answer.trim()));

const agentRouteSuccessSchema = z.object({
  agentId: z.string().min(1),
  answer: agentAnswerSchema,
  variant: z.string().optional(),
});
export const agentRouteResultSchema = z.union([
  agentRouteSuccessSchema,
  agentRouteSuccessSchema.omit({ answer: true }).extend({ stop: protectedStopSchema }),
]);

export type AgentRouteHandler = (
  mastra: Mastra,
  message: string,
  subject: FlagSubject,
  tracingContext?: TracingContext,
  abortSignal?: AbortSignal,
) => Promise<z.infer<typeof agentRouteResultSchema>>;

type GenerationOutcome = 'success' | 'error' | 'blocked';
type FinishPayload = Extract<ChunkType, { type: 'finish' }>['payload'];

const toolCallSchema = z.object({
  toolCallId: z.string(),
  toolName: z.string(),
  providerExecuted: z.boolean().optional(),
});
const toolCallsSchema = z.array(toolCallSchema);
const durableToolStepSchema = z.object({
  toolCalls: toolCallsSchema,
  toolResults: z.array(
    toolCallSchema.extend({
      result: z.unknown().optional(),
      error: z.unknown().optional(),
      aborted: z.boolean().optional(),
      resultBlocked: z.boolean().optional(),
      approval: z.object({ approved: z.boolean().optional() }).optional(),
    }),
  ),
});

function durableStepHasPendingTools(finish: FinishPayload | undefined) {
  const step = durableToolStepSchema.safeParse(finish?.output?.steps?.at(-1));
  if (!step.success) return undefined;
  return step.data.toolCalls.some(
    call =>
      !call.providerExecuted &&
      !step.data.toolResults.some(
        outcome =>
          outcome.toolCallId === call.toolCallId &&
          outcome.toolName === call.toolName &&
          (outcome.providerExecuted ||
            outcome.result !== undefined ||
            outcome.error !== undefined ||
            outcome.aborted ||
            outcome.resultBlocked ||
            outcome.approval?.approved === false),
      ),
  );
}

type ToolOutcomes = Map<string, string>;
type StreamObservation = { runId?: string; outcomes: Map<string, ToolOutcomes> };
type ToolOutcomePart<Output> = Extract<
  ChunkType<Output>,
  { type: 'tool-result' | 'tool-error' | 'tool-output-denied' }
>;

const observedStreams = new Map<object, Set<StreamObservation>>();
let restoreProcessPart: (() => void) | undefined;

function isTerminalToolPart<Output>(part: ChunkType<Output>): part is ToolOutcomePart<Output> {
  return (
    (part.type === 'tool-result' && !part.payload.preliminary) ||
    part.type === 'tool-error' ||
    part.type === 'tool-output-denied'
  );
}

async function observeStream<T>(agent: object, run: (observation: StreamObservation) => Promise<T>) {
  if (!restoreProcessPart) {
    const processPart = ProcessorRunner.prototype.processPart;
    // Observe the SDK's chunks before output processors alter them. Correlate by native
    // run ID so the registered agent, caller context, and processor pipeline stay intact.
    const observe = function <Output>(this: ProcessorRunner, ...args: Parameters<typeof processPart<Output>>) {
      const [part] = args;
      // Held chunks can re-enter the pipeline at a later processor.
      const startIndex = args[8] ?? 0;
      const owner = (this as unknown as { agent?: object }).agent;
      const streams = owner && observedStreams.get(owner);
      if (streams && startIndex === 0 && (part.type === 'step-start' || isTerminalToolPart(part))) {
        for (const stream of streams) {
          if (stream.runId !== undefined && stream.runId !== part.runId) continue;
          if (part.type === 'step-start') stream.outcomes.set(part.runId, new Map());
          else stream.outcomes.get(part.runId)?.set(part.payload.toolCallId, part.payload.toolName);
        }
      }
      return (processPart<Output>).apply(this, args);
    };
    ProcessorRunner.prototype.processPart = observe;
    restoreProcessPart = () => {
      if (ProcessorRunner.prototype.processPart === observe) ProcessorRunner.prototype.processPart = processPart;
    };
  }

  const streams = observedStreams.get(agent) ?? new Set<StreamObservation>();
  const observation: StreamObservation = { outcomes: new Map() };
  streams.add(observation);
  observedStreams.set(agent, streams);
  try {
    return await run(observation);
  } finally {
    streams.delete(observation);
    if (streams.size === 0) observedStreams.delete(agent);
    if (observedStreams.size === 0) {
      restoreProcessPart();
      restoreProcessPart = undefined;
    }
  }
}

interface AgentRouterOptions<Route> {
  evaluate: (subject: FlagSubject, abortSignal?: AbortSignal) => Promise<FlagExecution>;
  select: (snapshot: FlagSnapshot) => Route;
  generation?: (snapshot: FlagSnapshot) => { maxSteps?: number; expose?: readonly FlagKey[] };
  createRequestContext?: (snapshot: FlagSnapshot, subject?: FlagSubject) => RequestContext<any>;
  getStop?: (requestContext: RequestContext<any>) => ProtectedStop | undefined;
  startTelemetry?: (
    mastra: Mastra,
    snapshot: FlagSnapshot,
    agentId: string,
    tracingContext: TracingContext | undefined,
    requestContext: RequestContext<any>,
  ) => {
    tracingContext?: TracingContext;
    finish: (outcome: GenerationOutcome) => void;
  };
}

type RouteAnswer<Route> = Route & { answer: string };
type RouteResult<Route> = RouteAnswer<Route> | (Route & { stop: ProtectedStop });

interface AgentRouter<Route, Result = RouteResult<Route>> {
  evaluate: AgentRouterOptions<Route>['evaluate'];
  select: AgentRouterOptions<Route>['select'];
  generate(
    mastra: Mastra,
    message: string,
    assignment: FlagSnapshot | FlagExecution,
    tracingContext?: TracingContext,
    runtime?: { subject: FlagSubject; abortSignal?: AbortSignal; requestContext?: RequestContext<any> },
  ): Promise<Result>;
  route(
    mastra: Mastra,
    message: string,
    subject: FlagSubject,
    tracingContext?: TracingContext,
    abortSignal?: AbortSignal,
  ): Promise<Result>;
}

export function createAgentRouter<Route extends { agentId: string }>(
  options: AgentRouterOptions<Route> & { getStop?: undefined },
): AgentRouter<Route, RouteAnswer<Route>>;
export function createAgentRouter<Route extends { agentId: string }>(
  options: AgentRouterOptions<Route>,
): AgentRouter<Route>;
export function createAgentRouter<Route extends { agentId: string }>(
  options: AgentRouterOptions<Route>,
): AgentRouter<Route> {
  const { evaluate, select, generation, startTelemetry } = options;

  const generate: AgentRouter<Route>['generate'] = async (mastra, message, assignment, tracingContext, runtime) => {
    const abortSignal = runtime?.abortSignal;
    abortSignal?.throwIfAborted();
    const execution = 'snapshot' in assignment ? assignment : undefined;
    const snapshot = 'snapshot' in assignment ? assignment.snapshot : assignment;
    const route = select(snapshot);
    const agent = mastra.getAgentById(route.agentId);
    const settings = generation?.(snapshot);
    const exposureKeys = settings?.expose;
    const requestContext =
      runtime?.requestContext ??
      options.createRequestContext?.(snapshot, runtime?.subject) ??
      createFlagRequestContext(snapshot);
    const telemetry = startTelemetry?.(mastra, snapshot, route.agentId, tracingContext, requestContext);
    let outcome: GenerationOutcome = 'error';
    try {
      const streamAgent: (
        message: string,
        options: AgentExecutionOptionsBase<unknown> & { structuredOutput?: never },
      ) => Promise<MastraModelOutput<unknown> | DurableAgentStreamResult<unknown>> = agent.stream;
      const run = async (observation?: StreamObservation) => {
        const stream = await streamAgent.call(agent, message, {
          requestContext,
          abortSignal,
          closeOnSuspend: true,
          eagerToolExecution: false,
          ...(settings?.maxSteps === undefined ? {} : { maxSteps: settings.maxSteps }),
          tracingContext: telemetry?.tracingContext ?? tracingContext,
          onStepFinish:
            execution && exposureKeys?.length
              ? () => {
                  for (const key of exposureKeys) execution.consume(key);
                }
              : undefined,
        });
        if (observation) {
          observation.runId = stream.runId;
          // Opening can start processing before the SDK returns the stream and its run ID.
          for (const runId of observation.outcomes.keys()) {
            if (runId !== stream.runId) observation.outcomes.delete(runId);
          }
        }
        const wrapped = 'output' in stream;
        const output = wrapped ? stream.output : stream;
        const settledTools = new Map<string, string>();
        let finish: FinishPayload | undefined;
        let suspended = false;
        try {
          for await (const chunk of output.fullStream) {
            if (chunk.runId !== stream.runId) continue;
            if (chunk.type === 'step-start') settledTools.clear();
            if (chunk.type === 'finish') finish = chunk.payload;
            if (isTerminalToolPart(chunk)) {
              settledTools.set(chunk.payload.toolCallId, chunk.payload.toolName);
            }
          }
          const result = await output.getFullOutput();
          suspended = result.finishReason === 'suspended';
          const finalStep = result.steps.at(-1);
          for (const { payload } of finalStep?.toolResults ?? result.toolResults) {
            settledTools.set(payload.toolCallId, payload.toolName);
          }
          // The step's model content also includes results that output processors omitted from the stream.
          for (const part of finalStep?.content ?? []) {
            if (part.type === 'tool-result') settledTools.set(part.toolCallId, part.toolName);
          }
          // Use the calls the SDK actually dispatched, including any edits by processors.
          const nativeOutput = finish?.output;
          const nativeCalls = toolCallsSchema.safeParse(
            nativeOutput && 'toolCalls' in nativeOutput ? nativeOutput.toolCalls : undefined,
          );
          const finalCalls = nativeCalls.success
            ? nativeCalls.data
            : (finalStep?.toolCalls ?? result.toolCalls).map(({ payload }) => payload);
          const outcomes = observation?.outcomes.get(stream.runId) ?? settledTools;
          const pendingTool =
            (wrapped ? durableStepHasPendingTools(finish) : undefined) ??
            finalCalls.some(call => !call.providerExecuted && outcomes.get(call.toolCallId) !== call.toolName);
          return { result, stopCause: finish?.stopCause, pendingTool };
        } finally {
          if (wrapped && !suspended) stream.cleanup();
        }
      };
      const attempt = await (isDurableAgentLike(agent) ? run() : observeStream(agent, run)).catch((error: unknown) => ({
        error,
      }));
      const stop = options.getStop?.(requestContext);
      if (stop) {
        outcome = 'blocked';
        return { ...route, stop };
      }
      abortSignal?.throwIfAborted();
      if ('error' in attempt) throw attempt.error;
      const { result, stopCause, pendingTool } = attempt;
      if (result.error) throw result.error;
      if (
        result.tripwire ||
        result.finishReason === 'suspended' ||
        (pendingTool && (result.finishReason === 'tool-calls' || stopCause === 'stop_condition')) ||
        (result.finishReason === 'tool-calls' && (stopCause === 'max_steps' || stopCause === undefined)) ||
        !agentAnswerSchema.safeParse(result.text).success
      ) {
        throw new Error('The selected agent did not produce a completed response.');
      }
      outcome = 'success';
      return { ...route, answer: result.text };
    } finally {
      telemetry?.finish(outcome);
    }
  };

  const route: AgentRouter<Route>['route'] = async (mastra, message, subject, tracingContext, abortSignal) => {
    const prompt = agentMessageSchema.parse(message);
    abortSignal?.throwIfAborted();
    return generate(mastra, prompt, await evaluate(subject, abortSignal), tracingContext, { subject, abortSignal });
  };

  return { evaluate, select, generate, route };
}
