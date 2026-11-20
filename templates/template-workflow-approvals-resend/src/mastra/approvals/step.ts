import { createStep } from '@mastra/core/workflows';
import { z } from 'zod';
import { proposalSchema } from './policy.ts';
import type { ApprovalService } from './service.ts';

/** Correlation retained both in native suspension and successful approval output. */
export const approvalEvidenceSchema = z.strictObject({
  approvalId: z.uuid(),
  operationDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
export const approvalOutputSchema = approvalEvidenceSchema.extend({ decision: z.enum(['approved', 'declined']) });

/** Native reusable approval boundary. The host supplies a validated proposal and stable top-level IDs. */
export function createApprovalStep(options: { id: string; workflowId: string; service: () => ApprovalService }) {
  return createStep({
    id: options.id,
    inputSchema: proposalSchema,
    outputSchema: approvalOutputSchema,
    suspendSchema: approvalEvidenceSchema,
    resumeSchema: z.string(),
    execute: async ({ inputData, resumeData, suspendData, suspend, runId }) => {
      const service = options.service();
      const binding = { workflowId: options.workflowId, runId, stepId: options.id };
      if (resumeData === undefined) {
        const request = await service.stage(binding, inputData);
        return suspend({ approvalId: request.id, operationDigest: request.operationDigest });
      }
      const request = await service.authorizeResume(binding, resumeData, inputData, suspendData);
      return {
        approvalId: request.id,
        operationDigest: request.operationDigest,
        decision: request.state,
      };
    },
  });
}
