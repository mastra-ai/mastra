import type { Mastra } from '@mastra/core';
import type { DurableAgentStreamResult } from '@mastra/core/agent/durable';
import type { TracingContext } from '@mastra/core/observability';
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
const toolCallContextSchema = z.object({ toolCallId: z.string() });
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
type StopCause = Extract<ChunkType, { type: 'finish' }>['payload']['stopCause'];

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
    const requestContext: RequestContext<any> =
      runtime?.requestContext ??
      options.createRequestContext?.(snapshot, runtime?.subject) ??
      createFlagRequestContext(snapshot);
    const telemetry = startTelemetry?.(mastra, snapshot, route.agentId, tracingContext, requestContext);
    let outcome: GenerationOutcome = 'error';
    try {
      const defaults = await agent.getDefaultOptions({ requestContext });
      const configuredHooks = agent.getConfiguredToolHooks();
      const beforeToolCall = defaults.hooks?.beforeToolCall ?? configuredHooks?.beforeToolCall;
      const afterToolCall = defaults.hooks?.afterToolCall ?? configuredHooks?.afterToolCall;
      const observedToolOutcomes = new Map<string, number>();
      const recordToolOutcome = (call: { context: unknown; toolName: string }) => {
        const context = toolCallContextSchema.safeParse(call.context);
        if (context.success) {
          const key = JSON.stringify([context.data.toolCallId, call.toolName]);
          observedToolOutcomes.set(key, (observedToolOutcomes.get(key) ?? 0) + 1);
        }
      };
      const attempt = await agent
        .stream(message, {
          requestContext,
          abortSignal,
          closeOnSuspend: true,
          eagerToolExecution: false,
          hooks: {
            async beforeToolCall(call) {
              const replacement = await beforeToolCall?.(call);
              if (replacement?.proceed === false && replacement.output !== undefined) recordToolOutcome(call);
              return replacement;
            },
            async afterToolCall(call) {
              await afterToolCall?.(call);
              if (call.output !== undefined || call.error !== undefined) recordToolOutcome(call);
            },
          },
          ...(settings?.maxSteps === undefined ? {} : { maxSteps: settings.maxSteps }),
          tracingContext: telemetry?.tracingContext ?? tracingContext,
          onStepFinish:
            execution && exposureKeys?.length
              ? () => {
                  for (const key of exposureKeys) execution.consume(key);
                }
              : undefined,
        })
        .then(async (stream: MastraModelOutput<unknown> | DurableAgentStreamResult<unknown>) => {
          const wrapped = 'output' in stream;
          const output = wrapped ? stream.output : stream;
          const settledTools = new Map<string, string>();
          let stopCause: StopCause;
          let suspended = false;
          try {
            for await (const chunk of output.fullStream) {
              if (chunk.runId !== stream.runId) continue;
              if (chunk.type === 'step-start') settledTools.clear();
              if (chunk.type === 'finish') stopCause = chunk.payload.stopCause;
              if (chunk.type === 'tool-error' || chunk.type === 'tool-output-denied') {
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
            const finalToolCalls = finalStep?.toolCalls ?? result.toolCalls;
            const earlierCalls = result.steps.slice(0, -1).flatMap(step => step.toolCalls);
            const pendingTool = finalToolCalls.some(({ payload: { providerExecuted, toolCallId, toolName } }) => {
              if (providerExecuted || settledTools.get(toolCallId) === toolName) return false;

              // Count outcomes before output processors can filter a result. An earlier
              // outcome with a reused ID does not settle the final call.
              const outcomes = observedToolOutcomes.get(JSON.stringify([toolCallId, toolName])) ?? 0;
              const earlierOccurrences = earlierCalls.filter(
                ({ payload }) => payload.toolCallId === toolCallId && payload.toolName === toolName,
              ).length;
              return outcomes <= earlierOccurrences;
            });
            return { result, stopCause, pendingTool };
          } finally {
            if (wrapped && !suspended) stream.cleanup();
          }
        })
        .catch((error: unknown) => ({ error }));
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
