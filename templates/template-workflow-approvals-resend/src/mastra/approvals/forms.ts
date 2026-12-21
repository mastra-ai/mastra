import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson, digest } from './policy.ts';
import type { LinkInput } from './service.ts';

const proofSchema = z.strictObject({ binding: z.string(), expiresAt: z.number().int().nonnegative() });
/** Stateless, short-lived GET-to-POST proof, separate from bearer token signing. */
export class ApprovalForms {
  private readonly secret: Buffer;
  readonly origin: string;
  private readonly now: () => number;
  constructor(secret: Uint8Array, origin: string, now: () => number = Date.now) {
    this.origin = origin;
    this.now = now;
    this.secret = Buffer.from(secret);
    if (this.secret.length < 32) throw new Error('Invalid form configuration');
  }
  private binding(input: LinkInput, reviewerBinding?: string): string {
    return digest({ ...input, origin: this.origin, ...(reviewerBinding === undefined ? {} : { reviewerBinding }) });
  }
  private signature(payload: string): Buffer {
    return createHmac('sha256', this.secret).update('approval-form-v1\n').update(payload).digest();
  }
  /** Binds the token, action, request, origin and any verified reviewer for at most five minutes. */
  mint(input: LinkInput, reviewerBinding?: string): string {
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid approval clock');
    const payload = Buffer.from(
      canonicalJson({ binding: this.binding(input, reviewerBinding), expiresAt: now + 300_000 }),
    ).toString('base64url');
    return payload + '.' + this.signature(payload).toString('base64url');
  }
  /** Verifies before request-specific durable state is exposed. */
  verify(input: LinkInput, proof: unknown, reviewerBinding?: string): boolean {
    if (typeof proof !== 'string' || proof.length > 1024) return false;
    const parts = proof.split('.');
    if (parts.length !== 2 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) return false;
    const [payload, signature] = parts;
    const supplied = Buffer.from(signature, 'base64url');
    const expected = this.signature(payload);
    if (
      supplied.toString('base64url') !== signature ||
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    )
      return false;
    try {
      const decoded = Buffer.from(payload, 'base64url');
      if (decoded.toString('base64url') !== payload) return false;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(decoded);
      const parsed = proofSchema.parse(JSON.parse(text));
      const now = this.now();
      return (
        canonicalJson(parsed) === text &&
        parsed.binding === this.binding(input, reviewerBinding) &&
        Number.isSafeInteger(now) &&
        now >= 0 &&
        now < parsed.expiresAt &&
        parsed.expiresAt <= now + 300_000
      );
    } catch {
      return false;
    }
  }
}
