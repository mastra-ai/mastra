import { describe, expect, it } from 'vitest';

import { accountSwitchNoticeText, isAccountSwitchReason, parseAccountSwitchPart } from './account-switch';

const work = { id: 'acc-work', label: 'work@example.com' };
const home = { id: 'acc-home', label: 'home@example.com' };
const at = '2026-11-26T10:00:00.000Z';

describe('a persisted account-switch part', () => {
  it('reads back the two subscriptions and why the call moved', () => {
    const part = parseAccountSwitchPart({ provider: 'openai-codex', from: work, to: home, reason: 'rate-limit', at });

    expect(part).toEqual({ provider: 'openai-codex', from: work, to: home, reason: 'rate-limit', at });
    expect(accountSwitchNoticeText(part!)).toBe(
      'Switched Codex account: work@example.com → home@example.com (rate limit)',
    );
  });

  it('keeps "no account left" apart from a destination it cannot read', () => {
    const exhausted = parseAccountSwitchPart({ provider: 'anthropic', from: home, to: null, reason: 'rate-limit', at });
    const drifted = parseAccountSwitchPart({ provider: 'anthropic', from: home, to: 'acc-work', reason: 'rate-limit' });

    expect(accountSwitchNoticeText(exhausted!)).toBe('All Anthropic accounts unavailable (rate limit)');
    expect(drifted).toMatchObject({ to: { id: 'unknown', label: 'unknown' }, at: '' });
    expect(accountSwitchNoticeText(drifted!)).toBe(
      'Switched Anthropic account: home@example.com → unknown (rate limit)',
    );
  });

  it('says a pinned account failed rather than the whole provider', () => {
    const pinned = parseAccountSwitchPart({
      provider: 'kimi-for-coding',
      from: home,
      to: null,
      reason: 'pool-exhausted',
      at,
      exclusive: true,
    });

    expect(accountSwitchNoticeText(pinned!)).toBe('Pinned Kimi account unavailable (pool exhausted)');
  });

  it('reads a missing origin as unknown and drops what is not a switch', () => {
    const noOrigin = parseAccountSwitchPart({ provider: 'xai', to: home, reason: 'auth-failed', at });

    expect(noOrigin?.from).toBeNull();
    expect(accountSwitchNoticeText(noOrigin!)).toBe('Switched xAI account: unknown → home@example.com (auth failed)');
    expect(parseAccountSwitchPart({ provider: 'xai', to: home, reason: 'toString', at })).toBeNull();
    expect(parseAccountSwitchPart({ to: home, reason: 'rate-limit', at })).toBeNull();
    expect(parseAccountSwitchPart('rate-limit')).toBeNull();
  });

  it('accepts only the reasons it has copy for', () => {
    expect(isAccountSwitchReason('persistent-outage')).toBe(true);
    expect(isAccountSwitchReason('constructor')).toBe(false);
    expect(isAccountSwitchReason(undefined)).toBe(false);
  });
});
