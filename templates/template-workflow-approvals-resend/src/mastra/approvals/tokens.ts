import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson, correlationSchema } from './policy.ts';

/** Supported public reviewer actions. Each has a distinct signed credential. */
export const actionSchema = z.enum(['approve', 'decline']);
/** Reviewer action selected in the signed link and independently bound by the route. */
export type ApprovalAction = z.infer<typeof actionSchema>;
const encodedHash = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** Strict, bounded version-one claims. Unknown fields and malformed digests are rejected. */
export const claimsSchema = correlationSchema.extend({
  version: z.literal(1),
  requestId: z.uuid(),
  action: actionSchema,
  operationDigest: z.string().regex(/^[a-f0-9]{64}$/),
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  tokenId: encodedHash,
  reviewerBinding: encodedHash.optional(),
});
/**
 * Immutable authenticated claims whose eligibility is rechecked against storage.
 * @property version Encoding and signature contract version, currently 1.
 * @property requestId Approval request UUID.
 * @property action Only action allowed by this credential.
 * @property workflowId Original registered Mastra workflow ID.
 * @property runId Original persisted run ID.
 * @property stepId Original top-level approval step ID.
 * @property operationDigest Versioned canonical digest of the operation to authorize.
 * @property policyDigest Versioned canonical digest of the complete validated interaction policy.
 * @property expiresAt Exclusive deadline in epoch milliseconds.
 * @property tokenId Deterministic action-specific identifier whose hash is persisted with the request.
 * @property reviewerBinding Request-specific keyed digest of the intended reviewer when identity is required.
 */
export type ActionClaims = z.infer<typeof claimsSchema>;

function decode(segment: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  const bytes = Buffer.from(segment, 'base64url');
  return bytes.toString('base64url') === segment ? bytes : null;
}

/**
 * Hashes an action identifier for persisted token binding.
 * @param tokenId Deterministic identifier returned by ApprovalTokens.identifier.
 */
export function tokenIdHash(tokenId: string): string {
  return createHash('sha256').update(tokenId).digest('hex');
}

/** Signs and verifies canonical bearer credentials. The service owns expiry and single-use eligibility. */
export class ApprovalTokens {
  private readonly secret: Buffer;
  /** Normalized public HTTPS origin used to reproduce action URLs. */
  readonly origin: string;

  /**
   * @param secret At least 32 cryptographically random bytes. A private copy is retained.
   * @param origin Public HTTPS origin without credentials, path, query or fragment.
   */
  constructor(secret: Uint8Array, origin: string) {
    if (!(secret instanceof Uint8Array)) throw new TypeError('Approval signing requires a Uint8Array key');
    this.secret = Buffer.from(secret);
    if (this.secret.length < 32) throw new Error('Approval signing requires at least 32 random bytes');
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('Approval links require an HTTPS origin');
    }
    this.origin = url.origin;
  }

  /**
   * Derives a stable action-specific ID using the signing secret and a domain-separated HMAC.
   * @param nonce Persisted per-request random seed.
   * @param action Action whose distinct identifier should be reconstructed.
   */
  identifier(nonce: string, action: ApprovalAction): string {
    return createHmac('sha256', this.secret)
      .update('approval-action-id-v1\n')
      .update(nonce)
      .update('\n')
      .update(action)
      .digest('base64url');
  }

  /** Binds an approval to an opaque reviewer without putting the ID in the action URL. */
  reviewerBinding(requestId: string, reviewerId: string): string {
    return createHmac('sha256', this.secret)
      .update('approval-reviewer-v1\n')
      .update(canonicalJson([requestId, reviewerId]))
      .digest('base64url');
  }

  /**
   * Signs strictly validated canonical claims with a versioned HMAC-SHA256 contract.
   * @param claims Immutable request, action, checkpoint, digest and deadline bindings.
   */
  sign(claims: ActionClaims): string {
    const payload = Buffer.from(canonicalJson(claimsSchema.parse(claims))).toString('base64url');
    const signature = createHmac('sha256', this.secret)
      .update('approval-token-v1\n')
      .update(payload)
      .digest('base64url');
    return payload + '.' + signature;
  }

  /**
   * Checks signature and canonical claim encoding without consulting lifecycle state or the clock.
   * @param token Untrusted bearer credential. Malformed or unverifiable inputs return null.
   */
  verify(token: unknown): ActionClaims | null {
    if (typeof token !== 'string' || token.length > 16384) return null;
    const segments = token.split('.');
    if (segments.length !== 2) return null;
    const [payload, signature] = segments;
    const bytes = decode(payload);
    const supplied = decode(signature);
    if (!bytes || !supplied) return null;
    const expected = createHmac('sha256', this.secret).update('approval-token-v1\n').update(payload).digest();
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      const parsed = claimsSchema.safeParse(JSON.parse(text));
      if (!parsed.success || canonicalJson(parsed.data) !== text) return null;
      return parsed.data;
    } catch {
      return null;
    }
  }

  /**
   * Builds the action-specific public URL containing its signed bearer credential.
   * @param claims Immutable bindings to sign. Never log the returned URL.
   */
  url(claims: ActionClaims): string {
    const url = new URL(`/approvals/${claims.requestId}/${claims.action}`, this.origin);
    url.searchParams.set('token', this.sign(claims));
    return url.href;
  }
}
