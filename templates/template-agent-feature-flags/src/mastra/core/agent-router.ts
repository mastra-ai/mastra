import type { Mastra } from '@mastra/core';
import type { TracingContext } from '@mastra/core/observability';
import type { RequestContext } from '@mastra/core/request-context';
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
      const attempt = await agent
        .generate(message, {
          requestContext,
          abortSignal,
          ...(settings?.maxSteps === undefined ? {} : { maxSteps: settings.maxSteps }),
          tracingContext: telemetry?.tracingContext ?? tracingContext,
          onStepFinish:
            execution && exposureKeys?.length
              ? () => {
                  for (const key of exposureKeys) execution.consume(key);
                }
              : undefined,
        })
        .then(
          result => ({ result }),
          (error: unknown) => ({ error }),
        );
      const stop = options.getStop?.(requestContext);
      if (stop) {
        outcome = 'blocked';
        return { ...route, stop };
      }
      abortSignal?.throwIfAborted();
      if ('error' in attempt) throw attempt.error;
      const { result } = attempt;
      if (result.error) throw result.error;
      if (
        result.tripwire ||
        result.finishReason === 'suspended' ||
        result.finishReason === 'tool-calls' ||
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
