import { z } from 'zod';
import { agentMessageSchema, createAgentRouter, type AgentRouteHandler } from '../mastra/core/agent-router.ts';
import { getPostHogCriticalProvider, resolvePostHogFlags } from '../mastra/core/feature-flags/posthog.ts';
import { admitSupportExecution } from '../mastra/core/feature-flags/critical-control.ts';
import {
  createProtectedActionContext,
  protectedStopFor,
  protectedStopSchema,
} from '../mastra/core/feature-flags/protected-actions.ts';
import { rolloutFlagKeys } from '../mastra/core/feature-flags/resolver.ts';
import { startReleaseTelemetry } from '../mastra/core/observability.ts';
import { featureFlags } from './feature-flags.ts';
import { supportAgentIds, supportSettings } from './support.ts';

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

export const supportResultSchema = supportRouteSchema.extend({ answer: z.string() });
export const supportRequestResultSchema = z.union([
  supportResultSchema,
  supportRouteSchema.extend({ stop: protectedStopSchema }),
]);

const configuredSupportRouter = createAgentRouter<z.infer<typeof supportRouteSchema>>({
  createRequestContext: createProtectedActionContext,
  evaluate: async subject =>
    admitSupportExecution(await resolvePostHogFlags(subject, rolloutFlagKeys), getPostHogCriticalProvider(), subject),
  select({ decisions }) {
    return {
      agentId: decisions[betaSupportAgent.key]?.value === true ? supportAgentIds.beta : supportAgentIds.stable,
      decisions: {
        documentAnalysis: decisions[advancedDocumentAnalysis.key]?.value === true,
        modelVariant: decisions[experimentalModel.key]?.value ?? experimentalModel.defaultValue,
        workflowVariant: decisions[workflowV2.key]?.value === true ? 'beta' : 'stable',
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
  startTelemetry: startReleaseTelemetry,
});

async function generateSupport(...args: Parameters<typeof configuredSupportRouter.generate>) {
  const [mastra, message, assignment, tracingContext, runtime] = args;
  const snapshot = 'snapshot' in assignment ? assignment.snapshot : assignment;
  const context = runtime?.requestContext ?? createProtectedActionContext(snapshot, runtime?.subject);
  const stoppedResult = () => {
    const stop = protectedStopFor(context);
    return stop ? { ...configuredSupportRouter.select(snapshot), stop } : undefined;
  };
  try {
    const result = await configuredSupportRouter.generate(
      mastra,
      message,
      assignment,
      tracingContext,
      runtime ? { ...runtime, requestContext: context } : undefined,
    );
    return stoppedResult() ?? result;
  } catch (error) {
    // A verified tool stop remains the outcome even if the model's follow-up fails.
    const stopped = stoppedResult();
    if (stopped) return stopped;
    throw error;
  }
}

export const supportRouter = {
  ...configuredSupportRouter,
  generate: generateSupport,
  async route(...args: Parameters<typeof configuredSupportRouter.route>) {
    const [mastra, message, subject, tracingContext] = args;
    return generateSupport(
      mastra,
      agentMessageSchema.parse(message),
      await configuredSupportRouter.evaluate(subject),
      tracingContext,
      { subject },
    );
  },
};

export const routeSupportInStudio: AgentRouteHandler = async (mastra, message, subject, tracingContext) => {
  const result = await supportRouter.route(mastra, message, subject, tracingContext);
  const route = { agentId: result.agentId, variant: result.decisions.modelVariant };
  return 'stop' in result ? { ...route, stop: result.stop } : { ...route, answer: result.answer };
};
