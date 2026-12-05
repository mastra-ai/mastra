import type { Mastra } from '@mastra/core';
import type { TracingContext } from '@mastra/core/observability';
import type { RequestContext } from '@mastra/core/request-context';
import { z } from 'zod';
import { createFlagRequestContext } from './feature-flags/request-context.ts';
import { protectedStopSchema } from './feature-flags/critical-control.ts';
import type { FlagExecution, FlagKey, FlagSnapshot, FlagSubject } from './feature-flags/resolver.ts';

export const agentMessageSchema = z.string().trim().min(1).max(16_000);

const agentRouteSuccessSchema = z.object({
  agentId: z.string().min(1),
  answer: z.string(),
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
) => Promise<z.infer<typeof agentRouteResultSchema>>;

interface AgentRouterOptions<Route> {
  evaluate: (subject: FlagSubject) => Promise<FlagExecution>;
  select: (snapshot: FlagSnapshot) => Route;
  generation?: (snapshot: FlagSnapshot) => { maxSteps?: number; expose?: readonly FlagKey[] };
  createRequestContext?: (snapshot: FlagSnapshot, subject?: FlagSubject) => RequestContext<any>;
  startTelemetry?: (
    mastra: Mastra,
    snapshot: FlagSnapshot,
    agentId: string,
    tracingContext?: TracingContext,
  ) => {
    tracingContext?: TracingContext;
    finish: (outcome: 'success' | 'error') => void;
  };
}

export function createAgentRouter<Route extends { agentId: string }>(options: AgentRouterOptions<Route>) {
  const { evaluate, select, generation, startTelemetry } = options;

  async function generate(
    mastra: Mastra,
    message: string,
    assignment: FlagSnapshot | FlagExecution,
    tracingContext?: TracingContext,
    runtime?: { subject: FlagSubject; abortSignal?: AbortSignal; requestContext?: RequestContext<any> },
  ): Promise<Route & { answer: string }> {
    const execution = 'snapshot' in assignment ? assignment : undefined;
    const snapshot = 'snapshot' in assignment ? assignment.snapshot : assignment;
    const route = select(snapshot);
    const agent = mastra.getAgentById(route.agentId);
    const settings = generation?.(snapshot);
    if (execution) {
      for (const key of settings?.expose ?? []) execution.consume(key);
    }

    const telemetry = startTelemetry?.(mastra, snapshot, route.agentId, tracingContext);
    try {
      const result = await agent.generate(message, {
        requestContext:
          runtime?.requestContext ??
          options.createRequestContext?.(snapshot, runtime?.subject) ??
          createFlagRequestContext(snapshot),
        abortSignal: runtime?.abortSignal,
        ...(settings?.maxSteps === undefined ? {} : { maxSteps: settings.maxSteps }),
        tracingContext: telemetry?.tracingContext ?? tracingContext,
      });
      if (result.error) throw result.error;
      if (result.tripwire || result.finishReason === 'suspended') {
        throw new Error('The selected agent did not produce a completed response.');
      }
      telemetry?.finish('success');
      return { ...route, answer: result.text };
    } catch (error) {
      telemetry?.finish('error');
      throw error;
    }
  }

  async function route(mastra: Mastra, message: string, subject: FlagSubject, tracingContext?: TracingContext) {
    const prompt = agentMessageSchema.parse(message);
    return generate(mastra, prompt, await evaluate(subject), tracingContext, { subject });
  }

  return { evaluate, select, generate, route };
}
