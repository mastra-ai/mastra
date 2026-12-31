import { createStep } from '@mastra/core/workflows';
import { z } from 'zod';
import { approvalEvidenceSchema, proposalSchema } from './policy.ts';
import type { ApprovalService } from './service.ts';

export { approvalEvidenceSchema } from './policy.ts';
export const approvalOutputSchema = approvalEvidenceSchema.extend({ decision: z.enum(['approved', 'declined']) });

/**
 * Native reusable approval boundary for workflows with stable top-level IDs.
 * Keep workflow input validation enabled so the proposal schema applies policy defaults.
 */
export function createApprovalStep(options: { id: string; workflowId: string; service: () => ApprovalService }) {
  return createStep({
    id: options.id,
    inputSchema: proposalSchema,
    outputSchema: approvalOutputSchema,
    suspendSchema: approvalEvidenceSchema,
    resumeSchema: z.uuid(),
    execute: async ({ inputData, resumeData, suspendData, suspend, runId }) => {
      const service = options.service();
      const binding = { workflowId: options.workflowId, runId, stepId: options.id };
      if (resumeData === undefined) {
        const request = await service.stageValidated(binding, inputData);
        return suspend({ approvalId: request.id, operationDigest: request.operationDigest });
      }
      const request = await service.authorizeValidatedResume(binding, resumeData, inputData, suspendData);
      return {
        approvalId: request.id,
        operationDigest: request.operationDigest,
        decision: request.state,
      };
    },
  });
}
