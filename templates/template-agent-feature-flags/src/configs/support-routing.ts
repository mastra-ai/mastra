import { z } from 'zod';
import { agentAnswerSchema, createAgentRouter, type AgentRouteHandler } from '../mastra/core/agent-router.ts';
import { getPostHogCriticalProvider, resolvePostHogFlags } from '../mastra/core/feature-flags/posthog.ts';
import { admitSupportExecution } from '../mastra/core/feature-flags/critical-control.ts';
import {
  createProtectedActionContext,
  protectedStopFor,
  protectedStopSchema,
  protectedWorkflowFor,
} from '../mastra/core/feature-flags/protected-actions.ts';
import { startReleaseTelemetry } from '../mastra/core/observability.ts';
import { featureFlags, isSupportRollout } from './feature-flags.ts';
import { supportAgentIds, supportSettings } from './support-settings.ts';

const { advancedDocumentAnalysis, betaSupportAgent, experimentalModel, workflowV2 } = featureFlags;

export const supportAgentIdSchema = z.enum([supportAgentIds.stable, supportAgentIds.beta]);

export const supportRouteSchema = z.object({
  agentId: supportAgentIdSchema,
  decisions: z.object({
    documentAnalysis: z.boolean(),
    modelVariant: z.enum(experimentalModel.variants),
    workflowVariant: z.enum(['stable', 'beta']),
  }),
});

export const supportResultSchema = supportRouteSchema.extend({ answer: agentAnswerSchema });
export const supportRequestResultSchema = z.union([
  supportResultSchema,
  supportRouteSchema.extend({ stop: protectedStopSchema }),
]);

/**
 * Evaluates the support rollout for a trusted subject and dispatches the effective assignment to its
 * registered agent.
 */
export const supportRouter = createAgentRouter<z.infer<typeof supportRouteSchema>>({
  createRequestContext: createProtectedActionContext,
  getStop: protectedStopFor,
  evaluate: async (subject, abortSignal) =>
    admitSupportExecution(
      await resolvePostHogFlags(
        subject,
        Object.values(featureFlags)
          .filter(isSupportRollout)
          .map(flag => flag.key),
      ),
      getPostHogCriticalProvider(),
      subject,
      undefined,
      abortSignal,
    ),
  select(snapshot) {
    return {
      agentId: betaSupportAgent.read(snapshot) ? supportAgentIds.beta : supportAgentIds.stable,
      decisions: {
        documentAnalysis: advancedDocumentAnalysis.read(snapshot),
        modelVariant: experimentalModel.read(snapshot),
        workflowVariant: workflowV2.read(snapshot) ? 'beta' : 'stable',
      },
    };
  },
  generation({ decisions }) {
    const model = decisions[experimentalModel.key];
    return {
      maxSteps: (model?.source === 'provider' ? model.payload?.maxSteps : undefined) ?? supportSettings.defaultMaxSteps,
      expose: [experimentalModel.key],
    };
  },
  startTelemetry: (mastra, snapshot, agentId, tracingContext, requestContext) =>
    startReleaseTelemetry(mastra, snapshot, agentId, tracingContext, protectedWorkflowFor(requestContext)),
});

/** Returns the verified answer or protected stop in the format consumed by the Studio routing tool. */
export const routeSupportInStudio: AgentRouteHandler = async (
  mastra,
  message,
  subject,
  tracingContext,
  abortSignal,
) => {
  const result = await supportRouter.route(mastra, message, subject, tracingContext, abortSignal);
  const route = { agentId: result.agentId, variant: result.decisions.modelVariant };
  return 'stop' in result ? { ...route, stop: result.stop } : { ...route, answer: result.answer };
};
