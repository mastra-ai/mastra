import { z } from 'zod/v4';
import { pendingModelFallbackSchema } from './model-fallback';

export const ACCOUNT_SWITCH_PART_TYPE = 'data-mastracode-account-switch' as const;

const accountSwitchReasonSchema = z.enum([
  'rate-limit',
  'quota-exhausted',
  'auth-failed',
  ...pendingModelFallbackSchema.shape.reason.options,
  'preferred-routing',
]);

export type AccountSwitchReason = z.infer<typeof accountSwitchReasonSchema>;

const REASON_TEXT: Record<AccountSwitchReason, string> = {
  'rate-limit': 'rate limit',
  'quota-exhausted': 'quota exhausted',
  'auth-failed': 'auth failed',
  'pool-exhausted': 'pool exhausted',
  'persistent-outage': 'persistent outage',
  'preferred-routing': 'subscription routing',
};

/** Friendly names for the notice copy (display only, never auth data). */
export const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  anthropic: 'Anthropic',
  'kimi-for-coding': 'Kimi',
  'openai-codex': 'Codex',
  'github-copilot': 'GitHub Copilot',
  xai: 'xAI',
};

const accountEndpointSchema = z.object({ id: z.string(), label: z.string() });

const accountSwitchPartSchema = z.object({
  provider: z.string(),
  from: accountEndpointSchema.nullable().catch(null),
  // `null` is the persisted marker for "no usable account". A destination that
  // does not parse is schema drift and must not collapse to it: that would
  // report a rotation as every account being spent.
  to: accountEndpointSchema
    .nullish()
    .transform(account => account ?? null)
    .catch({ id: 'unknown', label: 'unknown' }),
  reason: accountSwitchReasonSchema,
  at: z.string().catch(''),
  /**
   * Set on a `to: null` part when a route pinned to a single account reported
   * that account unusable. The provider's other subscriptions were never
   * consulted, so "all accounts unavailable" would misreport what happened.
   */
  exclusive: z.boolean().optional().catch(undefined),
});

/** Labels and instance ids only, never token material. */
export type AccountSwitchPartData = z.infer<typeof accountSwitchPartSchema>;

/** Validates untrusted `reason` values (e.g. persisted message parts). */
export function isAccountSwitchReason(value: unknown): value is AccountSwitchReason {
  return accountSwitchReasonSchema.safeParse(value).success;
}

/** Reads a persisted switch part; `null` when it is not one. */
export function parseAccountSwitchPart(data: unknown): AccountSwitchPartData | null {
  return accountSwitchPartSchema.safeParse(data).data ?? null;
}

/** One-line transcript copy for a switch part, the same in every surface that shows it. */
export function accountSwitchNoticeText(data: AccountSwitchPartData): string {
  const provider = PROVIDER_DISPLAY_NAMES[data.provider] ?? data.provider;
  const reason = REASON_TEXT[data.reason];
  if (data.to === null) {
    return data.exclusive
      ? `Pinned ${provider} account unavailable (${reason})`
      : `All ${provider} accounts unavailable (${reason})`;
  }
  const from = data.from?.label ?? 'unknown';
  return `Switched ${provider} account: ${from} → ${data.to.label} (${reason})`;
}
