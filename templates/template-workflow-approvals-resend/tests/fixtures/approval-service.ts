import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Mastra } from '@mastra/core/mastra';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { z } from 'zod';
import { ApprovalCheckpoints } from '../../src/mastra/approvals/approval-checkpoints.ts';
import { ApprovalRepository } from '../../src/mastra/approvals/repository.ts';
import { ApprovalService, type LinkInput } from '../../src/mastra/approvals/service.ts';
import { ApprovalTokens, type ApprovalAction } from '../../src/mastra/approvals/tokens.ts';
import { RecoveryWorker } from '../../src/mastra/recovery-worker.ts';

export const SIGNING_KEY = Buffer.alloc(32, 42);
export const ORIGIN = 'https://approvals.example.test';
export const WORKFLOW_ID = 'approval-service-proof';
export const STEP_ID = 'review-operation';
export const proposal = {
  reviewerEmail: 'reviewer@example.test',
  title: 'Review the simulated publication',
  description: 'Publish a synthetic draft after review.',
  operation: { kind: 'publication', draftId: 'synthetic-draft', revision: 2 },
  policy: { mode: 'confirmation' as const, allowAutomaticSubmission: false, expiresInMs: 60_000 },
};

export function serviceRuntime(root: string, now: () => number, reconcileApprovals?: () => Promise<void>) {
  const evidenceSchema = z.strictObject({ approvalId: z.string(), operationDigest: z.string() });
  const step = createStep({
    id: STEP_ID,
    inputSchema: evidenceSchema,
    outputSchema: evidenceSchema,
    suspendSchema: evidenceSchema,
    resumeSchema: z.string(),
    execute: async ({ inputData, suspend }) => suspend(inputData),
  });
  const workflow = createWorkflow({ id: WORKFLOW_ID, inputSchema: evidenceSchema, outputSchema: evidenceSchema })
    .then(step)
    .commit();
  const storage = new LibSQLFactoryStorage({ id: 'mastra-storage', url: `file:${join(root, 'mastra.db')}` });
  const recoveryWorker = new RecoveryWorker(60_000, reconcileApprovals);
  const mastra = new Mastra({
    storage: storage.getMastraStorage(),
    workflows: { proof: workflow },
    logger: false,
    workers: [recoveryWorker],
    recovery: { workflows: 'off' },
  });
  const repository = new ApprovalRepository(storage);
  const tokens = new ApprovalTokens(SIGNING_KEY, ORIGIN);
  const checkpoints = new ApprovalCheckpoints(mastra);
  const service = new ApprovalService({ repository, tokens, checkpoints, now });
  return {
    mastra,
    storage,
    repository,
    tokens,
    service,
    workflow,
    checkpoints,
    recoveryWorker,
    stage: (input: unknown = proposal, runId = randomUUID()) =>
      service.stage({ workflowId: WORKFLOW_ID, runId, stepId: STEP_ID }, input),
    suspend: async (request: { id: string; runId: string; operationDigest: string }, changes = {}) => {
      const run = await workflow.createRun({ runId: request.runId });
      return run.start({ inputData: { approvalId: request.id, operationDigest: request.operationDigest, ...changes } });
    },
  };
}

export function linkInput(url: string, action: ApprovalAction): LinkInput {
  const parsed = new URL(url);
  return { requestId: parsed.pathname.split('/')[2], action, token: parsed.searchParams.get('token')! };
}
