import { createHmac } from 'node:crypto';
import { render } from '@react-email/render';
import { Resend, type CreateEmailOptions } from 'resend';

const INVALID_CONFIGURATION = 'Unsafe or invalid approval email configuration';

/** Stable provider payload; the worker supplies exact pre-rendered content. SDK react is also supported. */
export type ApprovalEmailPayload = CreateEmailOptions;
/** Safe provider outcome. Raw responses and errors never cross this boundary. */
export type EmailSendResult =
  | { status: 'accepted'; id: string }
  | { status: 'retry'; category: 'daily-quota' | 'rate-limit'; retryAfterMs?: number }
  | {
      status: 'retry';
      category: 'concurrent-request' | 'provider-unavailable' | 'transport-ambiguous';
    }
  | { status: 'stop'; category: 'configuration' | 'payload-conflict' | 'payload-unavailable' | 'provider-rejected' };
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
    if (!options.apiKey.trim() || /[\r\n\0]/.test(options.apiKey) || process.env.RESEND_DEBUG === 'true')
      throw new Error(INVALID_CONFIGURATION);
    this.identity =
      'resend-v1:' + createHmac('sha256', options.apiKey).update('approval-provider-identity-v1\n').digest('hex');
    try {
      this.client =
        options.createClient?.(options.apiKey) ?? new Resend(options.apiKey, { baseUrl: 'https://api.resend.com' });
    } catch {
      throw new Error(INVALID_CONFIGURATION);
    }
    // The selected SDK snapshots debug at construction. A custom factory must preserve the safe setting.
    if (Reflect.get(this.client, 'debug') === true) throw new Error(INVALID_CONFIGURATION);
  }

  async send(
    payload: ApprovalEmailPayload,
    options: { idempotencyKey: string; signal: AbortSignal },
  ): Promise<EmailSendResult> {
    if (payload.react) {
      try {
        payload = { ...payload, html: await render(payload.react), react: undefined };
      } catch {
        return { status: 'stop', category: 'payload-unavailable' };
      }
    }
    try {
      const result = await this.client.emails.send(payload, options);
      if (result.data && typeof result.data.id === 'string' && result.data.id.length > 0)
        return { status: 'accepted', id: result.data.id };
      const error = result.error;
      const code = error?.statusCode;
      const name = error?.name;
      if (code === 429) {
        if (name === 'monthly_quota_exceeded') return { status: 'stop', category: 'provider-rejected' };
        const retryAfter = result.headers?.['retry-after'];
        const delayMs = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1_000 : undefined;
        return {
          status: 'retry',
          category: name === 'daily_quota_exceeded' ? 'daily-quota' : 'rate-limit',
          retryAfterMs: Number.isSafeInteger(delayMs) ? delayMs : undefined,
        };
      }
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
