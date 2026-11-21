import { createHmac } from 'node:crypto';
import { Resend, type CreateEmailOptions } from 'resend';

/** Stable provider payload; the worker supplies exact pre-rendered content. SDK react is also supported. */
export type ApprovalEmailPayload = CreateEmailOptions;
/** Safe provider outcome. Raw responses and errors never cross this boundary. */
export type EmailSendResult =
  | { status: 'accepted'; id: string }
  | { status: 'retry'; category: 'daily-quota'; retryAfterMs?: number }
  | {
      status: 'retry';
      category: 'rate-limit' | 'concurrent-request' | 'provider-unavailable' | 'transport-ambiguous';
    }
  | { status: 'stop'; category: 'configuration' | 'payload-conflict' | 'provider-rejected' };
/** Injectable boundary for deterministic provider tests. Identity changes prohibit replay. */
export interface ApprovalEmailAdapter {
  readonly identity: string;
  send(
    payload: ApprovalEmailPayload,
    options: { idempotencyKey: string; signal: AbortSignal },
  ): Promise<EmailSendResult>;
}

/** Official SDK adapter with safe diagnostics and a fixed production endpoint. */
export class ResendApprovalAdapter implements ApprovalEmailAdapter {
  readonly identity: string;
  private readonly client: Resend;

  /** The explicit client factory is a test seam; production always targets api.resend.com. */
  constructor(options: { apiKey: string; createClient?: (apiKey: string) => Resend }) {
    if (!options.apiKey.trim() || process.env.RESEND_DEBUG === 'true') {
      throw new Error('Unsafe or invalid approval email configuration');
    }
    this.identity =
      'resend-v1:' + createHmac('sha256', options.apiKey).update('approval-provider-identity-v1\n').digest('hex');
    this.client =
      options.createClient?.(options.apiKey) ?? new Resend(options.apiKey, { baseUrl: 'https://api.resend.com' });
    // The selected SDK snapshots debug at construction. A custom factory must preserve the safe setting.
    if (Reflect.get(this.client, 'debug') === true) throw new Error('Unsafe or invalid approval email configuration');
  }

  async send(
    payload: ApprovalEmailPayload,
    options: { idempotencyKey: string; signal: AbortSignal },
  ): Promise<EmailSendResult> {
    try {
      const result = await this.client.emails.send(payload, options);
      if (result.data && typeof result.data.id === 'string' && result.data.id.length > 0)
        return { status: 'accepted', id: result.data.id };
      const error = result.error;
      const code = error?.statusCode;
      const name = error?.name;
      if (code === 429 && name === 'daily_quota_exceeded') {
        const retryAfter = result.headers?.['retry-after'];
        const delayMs = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1_000 : undefined;
        return {
          status: 'retry',
          category: 'daily-quota',
          retryAfterMs: Number.isSafeInteger(delayMs) ? delayMs : undefined,
        };
      }
      if (code === 429 && name === 'rate_limit_exceeded') return { status: 'retry', category: 'rate-limit' };
      if (code === 409 && name === 'concurrent_idempotent_requests')
        return { status: 'retry', category: 'concurrent-request' };
      if (code === 409) return { status: 'stop', category: 'payload-conflict' };
      if (typeof code === 'number' && code >= 500) return { status: 'retry', category: 'provider-unavailable' };
      if (code === null || code === undefined) return { status: 'retry', category: 'transport-ambiguous' };
      if (code === 401 || code === 403) return { status: 'stop', category: 'configuration' };
      return { status: 'stop', category: 'provider-rejected' };
    } catch {
      return { status: 'retry', category: 'transport-ambiguous' };
    }
  }
}
