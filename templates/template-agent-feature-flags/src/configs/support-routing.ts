import { z } from 'zod';
import { createAgentRouter, type AgentRouteHandler } from '../mastra/agent-router.ts';
import { getPostHogCriticalProvider, resolvePostHogFlags } from '../mastra/feature-flags/posthog.ts';
import { admitSupportExecution } from '../mastra/feature-flags/critical-control.ts';
import { startReleaseTelemetry } from '../mastra/observability.ts';
import { supportFlags } from './feature-flags.ts';
import { supportAgentIds, supportSettings } from './support.ts';

const supportKeys = Object.values(supportFlags);

export const supportAgentIdSchema = z.enum([supportAgentIds.stable, supportAgentIds.beta]);

export const supportRouteSchema = z.object({
  agentId: supportAgentIdSchema,
  decisions: z.object({
    documentAnalysis: z.boolean(),
    modelVariant: z.enum(['stable', 'beta']),
    workflowVariant: z.enum(['stable', 'beta']),
  }),
});

export const supportResultSchema = supportRouteSchema.extend({ answer: z.string() });

export const supportRouter = createAgentRouter<z.infer<typeof supportRouteSchema>>({
  evaluate: async subject =>
    admitSupportExecution(await resolvePostHogFlags(subject, supportKeys), getPostHogCriticalProvider(), subject),
  select({ decisions }) {
    return {
      agentId: decisions[supportFlags.betaSupportAgent]?.value === true ? supportAgentIds.beta : supportAgentIds.stable,
      decisions: {
        documentAnalysis: decisions[supportFlags.advancedDocumentAnalysis]?.value === true,
        modelVariant: decisions[supportFlags.experimentalModel]?.value ?? 'stable',
        workflowVariant: decisions[supportFlags.workflowV2]?.value === true ? 'beta' : 'stable',
      },
    };
  },
  generation({ decisions }) {
    const model = decisions[supportFlags.experimentalModel];
    return {
      maxSteps: (model?.source === 'provider' ? model.payload?.maxSteps : undefined) ?? supportSettings.defaultMaxSteps,
      expose: [supportFlags.experimentalModel],
    };
  },
  startTelemetry: startReleaseTelemetry,
});

export const routeSupportInStudio: AgentRouteHandler = async (mastra, message, subject, tracingContext) => {
  const { agentId, answer, decisions } = await supportRouter.route(mastra, message, subject, tracingContext);
  return { agentId, answer, variant: decisions.modelVariant };
};
