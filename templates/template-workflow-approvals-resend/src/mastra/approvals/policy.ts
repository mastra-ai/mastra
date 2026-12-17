import { createHash } from 'node:crypto';
import { z } from 'zod';

const identifier = z.string().min(1).max(200);
/** Validates an exact, opaque host-owned identifier without transforming it. */
export const reviewerIdSchema = identifier.regex(/^[^\p{Cc}\p{Cs}]+$/u).refine(value => value === value.trim());
const correlationId = identifier.refine(isPostgresText, 'Identifier contains text that cannot be stored');
/** Validates the exact native workflow, run and top-level step identifiers. */
export const correlationSchema = z.strictObject({
  workflowId: correlationId,
  runId: correlationId,
  stepId: correlationId,
});

/** Checks whether PostgreSQL can store a string without losing data. */
export function isPostgresText(value: string): boolean {
  return !/[\0\p{Cs}]/u.test(value);
}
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
type CanonicalJsonLimits = {
  depth: number;
  nodes: number;
  size: number;
  requirePostgresStrings?: boolean;
};
const proposalJsonLimits = { depth: 64, nodes: 100_000, size: 1_048_576, requirePostgresStrings: true };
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
    operation: z.transform((operation: z.input<typeof operationSchema>, ctx) => {
      const parsed = operationSchema.safeParse(operation);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) ctx.addIssue({ ...issue });
        return z.NEVER;
      }
      if (canonicalJson(operation) !== canonicalJson(parsed.data)) {
        ctx.addIssue({ code: 'custom', message: 'Lossy JSON proposal' });
        return z.NEVER;
      }
      return parsed.data;
    }),
    policy: policySchema,
  })
  .refine(proposal => Boolean(proposal.policy.requireReviewerIdentity) === (proposal.reviewerId !== undefined), {
    message: 'A reviewer ID is required exactly when the policy requires verified reviewer identity',
    path: ['reviewerId'],
  });

/** Validates the raw proposal for lossless parsing and PostgreSQL JSONB storage, then applies policy defaults. */
export const proposalSchema = z.preprocess((value: z.input<typeof proposalFields>, ctx) => {
  try {
    canonicalJson(value, proposalJsonLimits);
    // A proposal must still fit when it is staged, read from storage or restored with defaults applied.
    const policy = policySchema.safeParse(value?.policy);
    if (policy.success && Object.keys(policy.data).length > Object.keys(value.policy).length)
      canonicalJson({ ...value, policy: policy.data }, proposalJsonLimits);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'Invalid JSON proposal' });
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
 * @param limits Optional bounds on depth, expanded nodes and encoded UTF-16 code units.
 * Set requirePostgresStrings to reject NUL and unpaired surrogates in keys and string values.
 * @returns The canonical JSON text used by persisted proposal comparisons and signed claims.
 */
export function canonicalJson(value: unknown, limits?: CanonicalJsonLimits): string {
  const ancestors = new Set<object>();
  let remainingNodes = limits?.nodes ?? Infinity;
  let remainingSize = limits?.size ?? Infinity;
  function spendSize(size: number): void {
    remainingSize -= size;
    if (remainingSize < 0) throw new Error('Invalid JSON proposal');
  }
  function encodeString(value: string): string {
    if (value.length + 2 > remainingSize) throw new Error('Invalid JSON proposal');
    if (limits?.requirePostgresStrings && !isPostgresText(value)) throw new Error('Invalid JSON proposal');
    const encoded = JSON.stringify(value);
    spendSize(encoded.length);
    return encoded;
  }
  function encode(item: unknown, depth: number): string {
    if (--remainingNodes < 0 || depth > (limits?.depth ?? Infinity)) throw new Error('Invalid JSON proposal');
    if (typeof item === 'string') return encodeString(item);
    if (item === null || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item))) {
      const encoded = JSON.stringify(item);
      spendSize(encoded.length);
      return encoded;
    }
    if (typeof item !== 'object' || item === null || ancestors.has(item)) throw new Error('Invalid JSON proposal');
    const array = Array.isArray(item);
    const proto = Object.getPrototypeOf(item);
    if (!array && proto !== Object.prototype && proto !== null) throw new Error('Invalid JSON proposal');
    if (array && item.length > remainingNodes) throw new Error('Invalid JSON proposal');
    ancestors.add(item);
    try {
      const keys = Reflect.ownKeys(item);
      const entries = keys.length - (array ? 1 : 0);
      if (entries > remainingNodes || keys.some(key => typeof key !== 'string'))
        throw new Error('Invalid JSON proposal');
      spendSize(2 + Math.max(0, entries - 1) + (array ? 0 : entries));
      for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(item, key)!;
        if (!('value' in descriptor) || (!descriptor.enumerable && !(array && key === 'length')))
          throw new Error('Invalid JSON proposal');
      }
      if (array) {
        if (entries !== item.length) throw new Error('Invalid JSON proposal');
        const elements: string[] = [];
        for (let index = 0; index < item.length; index++) {
          const descriptor = Object.getOwnPropertyDescriptor(item, index);
          if (!descriptor?.enumerable || !('value' in descriptor)) throw new Error('Invalid JSON proposal');
          elements.push(encode(descriptor.value, depth + 1));
        }
        return '[' + elements.join(',') + ']';
      }
      return (
        '{' +
        (keys as string[])
          .sort()
          .map(key => encodeString(key) + ':' + encode(Object.getOwnPropertyDescriptor(item, key)!.value, depth + 1))
          .join(',') +
        '}'
      );
    } finally {
      ancestors.delete(item);
    }
  }
  return encode(value, 0);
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
