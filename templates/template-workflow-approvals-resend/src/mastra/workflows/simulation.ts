import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { createApprovalStep, approvalOutputSchema } from '../approvals/step.ts';
import { isPostgresText, proposalSchema } from '../approvals/policy.ts';
import type { ApprovalService } from '../approvals/service.ts';

export const SIMULATION_WORKFLOW_ID = 'simulated-publication';
export const SIMULATION_APPROVAL_STEP_ID = 'review-publication';
/** Synthetic input uses the same registered entry point in Studio and deterministic tests. */
export const simulationInputSchema = z.strictObject({
  reviewerEmail: z.email(),
  draftId: z.string().min(1).max(100).refine(isPostgresText, 'Draft ID contains text that cannot be stored'),
  revision: z.number().int().positive(),
});
const outcomeSchema = z.strictObject({
  approvalId: z.uuid(),
  operationDigest: z.string(),
  decision: z.enum(['approved', 'declined']),
  protectedEffect: z.boolean(),
});

/** A local simulated publication, with no external publication or AI/provider work. */
export function createSimulationWorkflow(service: () => ApprovalService) {
  const prepare = createStep({
    id: 'prepare-publication',
    inputSchema: simulationInputSchema,
    outputSchema: proposalSchema,
    execute: async ({ inputData }) => ({
      reviewerEmail: inputData.reviewerEmail,
      title: 'Review the simulated publication',
      description: 'Approve or decline this local simulated draft publication.',
      details: [
        { label: 'Draft', value: inputData.draftId },
        { label: 'Revision', value: String(inputData.revision) },
      ],
      operation: { kind: 'simulated-publication', draftId: inputData.draftId, revision: inputData.revision },
      policy: { mode: 'one-click-demo' as const, allowAutomaticSubmission: true, expiresInMs: 60 * 60 * 1000 },
    }),
  });
  const approval = createApprovalStep({ id: SIMULATION_APPROVAL_STEP_ID, workflowId: SIMULATION_WORKFLOW_ID, service });
  const effect = createStep({
    id: 'record-simulated-publication',
    inputSchema: approvalOutputSchema,
    outputSchema: outcomeSchema,
    execute: async ({ inputData, runId }) => {
      const result = await service().simulate(
        { workflowId: SIMULATION_WORKFLOW_ID, runId, stepId: SIMULATION_APPROVAL_STEP_ID },
        inputData.approvalId,
        inputData.operationDigest,
      );
      return {
        approvalId: result.approvalId,
        operationDigest: result.operationDigest,
        decision: result.decision,
        protectedEffect: result.protectedEffect,
      };
    },
  });
  return createWorkflow({ id: SIMULATION_WORKFLOW_ID, inputSchema: simulationInputSchema, outputSchema: outcomeSchema })
    .then(prepare)
    .then(approval)
    .then(effect)
    .commit();
}
