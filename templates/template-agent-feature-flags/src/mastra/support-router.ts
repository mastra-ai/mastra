import type { Mastra } from '@mastra/core';
import type { TracingContext } from '@mastra/core/observability';
import { z } from 'zod';
import { supportFlags } from '../configs/feature-flags.ts';
import { supportSettings } from '../configs/support.ts';
import { resolvePostHogFlags } from './feature-flags/posthog.ts';
import { createFlagRequestContext } from './feature-flags/request-context.ts';
import type { FlagExecution, FlagSnapshot, FlagSubject } from './feature-flags/resolver.ts';
import { startReleaseTelemetry } from './observability.ts';

const supportKeys = Object.values(supportFlags);

export const supportMessageSchema = z.string().trim().min(1).max(16_000);
export const supportAgentIdSchema = z.enum(['support-agent', 'support-agent-v2']);

export const supportRouteSchema = z.object({
  agentId: supportAgentIdSchema,
  decisions: z.object({
    documentAnalysis: z.boolean(),
    modelVariant: z.enum(['stable', 'beta']),
    workflowVariant: z.enum(['stable', 'beta']),
  }),
});

export const supportResultSchema = supportRouteSchema.extend({ answer: z.string() });

export type SupportResult = z.infer<typeof supportResultSchema>;

export function evaluateSupportFlags(subject: FlagSubject) {
  return resolvePostHogFlags(subject, supportKeys);
}

export function selectSupportRoute(snapshot: FlagSnapshot) {
  const flags = snapshot.decisions;
  return {
    agentId: flags[supportFlags.betaSupportAgent]?.value === true ? 'support-agent-v2' : 'support-agent',
    decisions: {
      documentAnalysis: flags[supportFlags.advancedDocumentAnalysis]?.value === true,
      modelVariant: flags[supportFlags.experimentalModel]?.value ?? 'stable',
      workflowVariant: flags[supportFlags.workflowV2]?.value === true ? 'beta' : 'stable',
    },
  } satisfies Omit<SupportResult, 'answer'>;
}

export async function generateSupportResponse(
  mastra: Mastra,
  message: string,
  assignment: FlagSnapshot | FlagExecution,
  tracingContext?: TracingContext,
): Promise<SupportResult> {
  const execution = 'snapshot' in assignment ? assignment : undefined;
  const snapshot = 'snapshot' in assignment ? assignment.snapshot : assignment;
  const route = selectSupportRoute(snapshot);
  const agent = mastra.getAgentById(route.agentId);
  const requestContext = createFlagRequestContext(snapshot);
  const model = snapshot.decisions[supportFlags.experimentalModel];
  const maxSteps =
    (model?.source === 'provider' ? model.payload?.maxSteps : undefined) ?? supportSettings.defaultMaxSteps;

  execution?.consume(supportFlags.experimentalModel);
  const telemetry = startReleaseTelemetry(mastra, snapshot, route.agentId, tracingContext);
  try {
    const result = await agent.generate(message, {
      requestContext,
      maxSteps,
      tracingContext: telemetry.tracingContext,
    });
    if (result.error) throw result.error;
    telemetry.finish('success');
    return { ...route, answer: result.text };
  } catch (error) {
    telemetry.finish('error');
    throw error;
  }
}

export async function routeSupport(mastra: Mastra, message: string, subject: FlagSubject) {
  const prompt = supportMessageSchema.parse(message);
  const execution = await evaluateSupportFlags(subject);
  return generateSupportResponse(mastra, prompt, execution);
}
