import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { isPostgresText, policySchema, proposalSchema, type ApprovalPolicy } from '../approvals/policy.ts';
import { approvalOutputSchema, createApprovalStep } from '../approvals/step.ts';
import type { ApprovalService, SimulatedApprovalProfile } from '../approvals/service.ts';
import { proposalContentSchema, type ProposalProfile, type ProposalProvider } from './proposals.ts';

export const DEPLOYMENT_WORKFLOW_ID = 'ai-deployment';
export const DEPLOYMENT_APPROVAL_STEP_ID = 'review-deployment';
export const PUBLISHING_WORKFLOW_ID = 'ai-content-publishing';
export const PUBLISHING_APPROVAL_STEP_ID = 'review-content';
export const USE_CASE_SIMULATED_PROFILES: readonly SimulatedApprovalProfile[] = [
  { workflowId: DEPLOYMENT_WORKFLOW_ID, stepId: DEPLOYMENT_APPROVAL_STEP_ID },
  { workflowId: PUBLISHING_WORKFLOW_ID, stepId: PUBLISHING_APPROVAL_STEP_ID },
];

/** Local callers supply source material only. Reviewer, lifetime and browser behavior come from local policy. */
export const useCaseInputSchema = z.strictObject({
  request: z.string().trim().min(1).max(4000).refine(isPostgresText, 'Request contains text that cannot be stored'),
});
export const useCaseConfigurationSchema = z.strictObject({
  reviewerEmail: z.email(),
  policy: policySchema.refine(policy => !policy.requireReviewerIdentity, {
    message: 'Simulated use cases do not support verified reviewer identity',
    path: ['requireReviewerIdentity'],
  }),
});
export interface UseCaseConfiguration {
  reviewerEmail: string;
  policy: ApprovalPolicy;
}
export const useCaseOutcomeSchema = approvalOutputSchema.extend({ protectedEffect: z.boolean() });

/** Reads local configuration only when a use case starts; confirmation and a one-hour deadline are defaults. */
export function useCaseConfiguration(): UseCaseConfiguration {
  const minutes = process.env.APPROVAL_LIFETIME_MINUTES ?? '60';
  if (!/^[1-9]\d*$/.test(minutes)) throw new Error('Invalid approval use case configuration');
  const parsed = useCaseConfigurationSchema.safeParse({
    reviewerEmail: process.env.DEMO_APPROVER_EMAIL,
    policy: {
      mode: process.env.APPROVAL_MODE ?? 'confirmation',
      allowAutomaticSubmission: process.env.APPROVAL_MODE === 'one-click-demo',
      expiresInMs: Number(minutes) * 60_000,
    },
  });
  if (!parsed.success) throw new Error('Invalid approval use case configuration');
  return parsed.data;
}

/** Both profiles reuse the native approval step and the same durable simulated-effect boundary. */
export function createUseCaseWorkflows(options: {
  service: () => ApprovalService;
  provider: ProposalProvider;
  configuration: () => UseCaseConfiguration;
}) {
  const create = (profile: ProposalProfile, workflowId: string, approvalStepId: string) => {
    const prepare = createStep({
      id: `prepare-${profile}`,
      inputSchema: useCaseInputSchema,
      outputSchema: proposalSchema,
      execute: async ({ inputData }) => {
        const configured = useCaseConfigurationSchema.safeParse(options.configuration());
        if (!configured.success) throw new Error('Invalid approval use case configuration');
        // Parse after the provider boundary, even when an adapter promises structured output.
        const generated = proposalContentSchema.safeParse(
          await options.provider.generate({ profile, request: inputData.request }),
        );
        if (!generated.success) throw new Error('Invalid generated proposal content');
        const { title, description, content } = generated.data;
        return {
          reviewerEmail: configured.data.reviewerEmail,
          title,
          description,
          proposedContent: content,
          details: [
            { label: 'Use case', value: profile === 'deployment' ? 'Simulated deployment' : 'Simulated publication' },
          ],
          operation: { kind: `simulated-${profile}`, request: inputData.request, content },
          policy: configured.data.policy,
        };
      },
    });
    const approval = createApprovalStep({ id: approvalStepId, workflowId, service: options.service });
    const effect = createStep({
      id: `record-simulated-${profile}`,
      inputSchema: approvalOutputSchema,
      outputSchema: useCaseOutcomeSchema,
      execute: async ({ inputData, runId }) =>
        options
          .service()
          .simulate({ workflowId, runId, stepId: approvalStepId }, inputData.approvalId, inputData.operationDigest),
    });
    return createWorkflow({ id: workflowId, inputSchema: useCaseInputSchema, outputSchema: useCaseOutcomeSchema })
      .then(prepare)
      .then(approval)
      .then(effect)
      .commit();
  };
  return {
    deployment: create('deployment', DEPLOYMENT_WORKFLOW_ID, DEPLOYMENT_APPROVAL_STEP_ID),
    publishing: create('publishing', PUBLISHING_WORKFLOW_ID, PUBLISHING_APPROVAL_STEP_ID),
  };
}
