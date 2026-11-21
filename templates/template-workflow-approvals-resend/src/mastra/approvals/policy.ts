import { createHash } from 'node:crypto';
import { z } from 'zod';

const identifier = z.string().min(1).max(200);
/** Validates an exact, opaque host-owned identifier without transforming it. */
export const reviewerIdSchema = identifier.regex(/^[^\p{Cc}\p{Cs}]+$/u).refine(value => value === value.trim());
/** Validates the exact native workflow, run and top-level step identifiers. */
export const correlationSchema = z.strictObject({ workflowId: identifier, runId: identifier, stepId: identifier });
/** Correlation retained both in native suspension and successful approval output. */
export const approvalEvidenceSchema = z.strictObject({
  approvalId: z.uuid(),
  operationDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
/** Validates interaction behavior. Automatic submission requires explicit permission from the trusted workflow. */
export const policySchema = z
  .strictObject({
    mode: z.enum(['confirmation', 'one-click-demo']).default('confirmation'),
    allowAutomaticSubmission: z.boolean().default(false),
    requireReviewerIdentity: z.boolean().optional(),
    expiresInMs: z
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER)
      .default(60 * 60 * 1000),
  })
  .refine(policy => policy.mode !== 'one-click-demo' || policy.allowAutomaticSubmission, {
    message: 'One-click mode requires explicit automatic submission permission',
  })
  .refine(
    policy => !policy.requireReviewerIdentity || (policy.mode === 'confirmation' && !policy.allowAutomaticSubmission),
    {
      message: 'Verified reviewer identity requires explicit confirmation',
    },
  );

const operationSchema = z.json();
const proposalFields = z
  .strictObject({
    reviewerEmail: z.email(),
    reviewerId: reviewerIdSchema.optional(),
    title: z.string().min(1).max(200),
    description: z.string().max(4000),
    proposedContent: z.string().min(1).max(16000).optional(),
    details: z
      .array(z.strictObject({ label: z.string().min(1).max(100), value: z.string().max(1000) }))
      .max(20)
      .optional(),
    operation: operationSchema,
    policy: policySchema,
  })
  .refine(proposal => Boolean(proposal.policy.requireReviewerIdentity) === (proposal.reviewerId !== undefined), {
    message: 'A reviewer ID is required exactly when the policy requires verified reviewer identity',
    path: ['reviewerId'],
  });

/** Validates the raw proposal before Zod can discard values and then applies the policy defaults. */
export const proposalSchema = z.preprocess((value: z.input<typeof proposalFields>, ctx) => {
  try {
    canonicalJson(value);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'Invalid JSON proposal' });
    return z.NEVER;
  }
  const operation = value?.operation;
  const parsed = operationSchema.safeParse(operation);
  if (parsed.success && canonicalJson(operation) !== canonicalJson(parsed.data)) {
    ctx.addIssue({ code: 'custom', path: ['operation'], message: 'Lossy JSON proposal' });
    return z.NEVER;
  }
  return value;
}, proposalFields);
/**
 * Immutable interaction settings supplied by the trusted workflow composition.
 * @property mode Explicit confirmation by default. The one-click-demo mode is for example compositions only.
 * @property allowAutomaticSubmission Explicit permission for automatic browser submission. Defaults to false.
 * @property requireReviewerIdentity Requires a matching verified session and explicit confirmation when true.
 * @property expiresInMs Positive lifetime in milliseconds, fixed when staged. Defaults to one hour.
 */
export type ApprovalPolicy = z.output<typeof policySchema>;

/**
 * Domain-independent proposal frozen when staged.
 * @property reviewerEmail Destination for action links. A bearer link does not verify reviewer identity.
 * @property reviewerId Opaque stable ID of the intended reviewer for identity-required confirmation.
 * @property title Short reviewer-facing operation title.
 * @property description Reviewer-facing explanation of the proposed operation.
 * @property proposedContent Optional bounded text projection of the exact proposed content for review.
 * @property operation JSON parameters or stable references describing the exact operation to authorize.
 * @property policy Validated settings included in proposal and signed policy digests.
 */
export type ApprovalProposal = z.output<typeof proposalSchema>;

/**
 * Exact native workflow checkpoint owning one approval.
 * @property workflowId Registered Mastra workflow ID.
 * @property runId Persisted native run ID.
 * @property stepId Plain top-level approval step ID within that run.
 */
export type ApprovalCorrelation = z.output<typeof correlationSchema>;

/**
 * Serializes JSON deterministically so object insertion order cannot change signatures or digests.
 * Version 1 sorts object keys by UTF-16 code units, preserves array order and uses JSON string and number
 * encoding (-0 becomes 0). Unicode is preserved without normalization.
 * @param value JSON primitives, dense arrays or plain objects. Cycles, accessors and lossy values throw.
 * @returns The canonical JSON text used by persisted proposal comparisons and signed claims.
 */
export function canonicalJson(value: unknown): string {
  const ancestors = new Set<object>();
  function encode(item: unknown): string {
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return JSON.stringify(item);
    if (typeof item === 'number' && Number.isFinite(item)) return JSON.stringify(item);
    if (typeof item !== 'object' || item === null || ancestors.has(item)) throw new Error('Invalid JSON proposal');
    const proto = Object.getPrototypeOf(item);
    if (!Array.isArray(item) && proto !== Object.prototype && proto !== null) throw new Error('Invalid JSON proposal');
    ancestors.add(item);
    try {
      const keys = Reflect.ownKeys(item);
      if (keys.some(key => typeof key !== 'string')) throw new Error('Invalid JSON proposal');
      for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(item, key)!;
        if (!('value' in descriptor) || (!descriptor.enumerable && !(Array.isArray(item) && key === 'length')))
          throw new Error('Invalid JSON proposal');
      }
      if (Array.isArray(item)) {
        if (keys.length !== item.length + 1) throw new Error('Invalid JSON proposal');
        const elements: string[] = [];
        for (let index = 0; index < item.length; index++) {
          const descriptor = Object.getOwnPropertyDescriptor(item, index);
          if (!descriptor?.enumerable || !('value' in descriptor)) throw new Error('Invalid JSON proposal');
          elements.push(encode(descriptor.value));
        }
        return '[' + elements.join(',') + ']';
      }
      return (
        '{' +
        (keys as string[])
          .sort()
          .map(key => JSON.stringify(key) + ':' + encode((item as Record<string, unknown>)[key]))
          .join(',') +
        '}'
      );
    } finally {
      ancestors.delete(item);
    }
  }
  return encode(value);
}

/**
 * Computes SHA-256 over the UTF-8 prefix `approval-json-v1\n` followed by canonicalJson(value).
 * Object key order is ignored. Array order and JSON content remain significant.
 * The token HMAC authenticates the digest. Encoding changes require a versioned migration.
 * @param value JSON operation, proposal or policy to bind immutably.
 * @returns A lowercase 64-character hexadecimal digest.
 */
export function digest(value: unknown): string {
  return createHash('sha256').update('approval-json-v1\n').update(canonicalJson(value)).digest('hex');
}

/**
 * Validates a proposal, applies policy defaults and rejects JSON that validation would silently lose.
 * @param value Untrusted proposal. The workflow validates business-specific operation requirements.
 * @returns A validated proposal ready to freeze and digest.
 */
export function parseProposal(value: unknown): ApprovalProposal {
  return proposalSchema.parse(value);
}
