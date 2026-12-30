import { z } from 'zod';
import { criticalReasons } from '../core/feature-flags/critical-control.ts';
import { supportWorkflowIdSchema, supportWorkflowIds } from '../core/feature-flags/protected-actions.ts';
import type { FlagSubject } from '../core/feature-flags/resolver.ts';

const modelVariantSchema = z.enum(['stable', 'beta']);
const agentIdSchema = z.enum(['support-agent', 'support-agent-v2']);

// These values belong to the persisted format and survive edits to the live flag catalog.
const fallbackReasonSchema = z.enum([
  'timeout',
  'provider-error',
  'provider-unavailable',
  'missing',
  'inactive',
  'invalid-value',
  'invalid-payload',
]);
const providerDecision = z.strictObject({ source: z.literal('provider') });
const defaultDecision = z.strictObject({ source: z.literal('default'), reason: fallbackReasonSchema });
const booleanDecision = z.discriminatedUnion('source', [
  providerDecision.extend({ value: z.boolean() }),
  defaultDecision.extend({ value: z.literal(false) }),
]);
const modelDecision = z.discriminatedUnion('source', [
  providerDecision.extend({
    value: modelVariantSchema,
    payload: z.strictObject({ maxSteps: z.number().int().min(1).max(10) }).optional(),
  }),
  defaultDecision.extend({ value: z.literal('stable') }),
]);
const originalDecisions = z.strictObject({
  'advanced-document-analysis': booleanDecision,
  'beta-support-agent': booleanDecision,
  'experimental-model': modelDecision,
  'workflow-v2': booleanDecision,
});
const extensionValue = z.union([z.boolean(), z.string()]);
const extensionDecision = z.discriminatedUnion('source', [
  providerDecision.extend({ value: extensionValue, payload: z.json().optional() }),
  defaultDecision.extend({ value: extensionValue }),
]);

const snapshotV1 = z.strictObject({ evaluatedAt: z.iso.datetime(), decisions: originalDecisions });
const snapshotV2 = snapshotV1.extend({ decisions: originalDecisions.catchall(extensionDecision) });
const checkpointOwner = z.strictObject({
  userId: z.string().min(1),
  organizationId: z.string().min(1).optional(),
  agentId: agentIdSchema,
});
const checkpointV1 = checkpointOwner.extend({ version: z.literal(1), snapshot: snapshotV1 }).superRefine(validateRoute);
const checkpointV2 = checkpointOwner
  .extend({ version: z.literal(2), snapshot: snapshotV2, workflowId: supportWorkflowIdSchema })
  .superRefine(validateRoute);

export type SupportCheckpoint = z.infer<typeof checkpointV2>;
const auditSchema = z.strictObject({
  workflowId: supportWorkflowIdSchema,
  checkpoint: z.enum(['workflow-response', 'document-analysis']),
  action: z.enum(['completed', 'blocked']),
  reason: z.enum(criticalReasons),
});
export const supportStateSchema = z.strictObject({
  checkpoint: z.union([checkpointV1, checkpointV2]).optional(),
  audit: auditSchema.optional(),
});

/** Reads the route encoded by the v1 and v2 decision formats. */
export function supportCheckpointRoute({ decisions }: z.infer<typeof snapshotV1>) {
  return {
    agentId: decisions['beta-support-agent'].value ? ('support-agent-v2' as const) : ('support-agent' as const),
    decisions: {
      documentAnalysis: decisions['advanced-document-analysis'].value,
      modelVariant: decisions['experimental-model'].value,
      workflowVariant: decisions['workflow-v2'].value ? ('beta' as const) : ('stable' as const),
    },
  };
}

function validateRoute(
  checkpoint: z.infer<typeof checkpointOwner> & {
    snapshot: z.infer<typeof snapshotV1>;
    workflowId?: SupportCheckpoint['workflowId'];
  },
  ctx: z.RefinementCtx,
) {
  const route = supportCheckpointRoute(checkpoint.snapshot);
  if (route.agentId !== checkpoint.agentId) {
    ctx.addIssue({ code: 'custom', path: ['agentId'], message: 'Agent does not match the support flag decisions.' });
  }
  if (checkpoint.workflowId && supportWorkflowIds[route.decisions.workflowVariant] !== checkpoint.workflowId) {
    ctx.addIssue({
      code: 'custom',
      path: ['workflowId'],
      message: 'Workflow does not match the support flag decisions.',
    });
  }
}

/** Verifies ownership and upgrades v1 using the workflow choice recorded in its snapshot. */
export function restoreSupportCheckpoint(state: unknown, subject: FlagSubject): SupportCheckpoint {
  const checkpoint = supportStateSchema.safeParse(state).data?.checkpoint;
  if (!checkpoint || checkpoint.userId !== subject.userId || checkpoint.organizationId !== subject.organizationId) {
    throw new Error('The stored support assignment is invalid for this run.');
  }
  if (checkpoint.version === 2) return checkpoint;
  const { workflowVariant } = supportCheckpointRoute(checkpoint.snapshot).decisions;
  return { ...checkpoint, version: 2, workflowId: supportWorkflowIds[workflowVariant] };
}
