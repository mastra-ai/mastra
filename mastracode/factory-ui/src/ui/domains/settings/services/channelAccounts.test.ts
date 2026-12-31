import { describe, expect, it } from 'vitest';

import { connectChatUrl } from './channelAccounts';

describe('connectChatUrl', () => {
  it('includes the initiating Factory in the Slack OIDC entry URL', () => {
    expect(connectChatUrl('http://localhost:4111', 'slack', 'factory/one')).toBe(
      'http://localhost:4111/connect/slack/oidc/start?factoryId=factory%2Fone',
    );
  });

  it('keeps the Factory context optional for server-built entry points', () => {
    expect(connectChatUrl('http://localhost:4111', 'slack')).toBe('http://localhost:4111/connect/slack/oidc/start');
  });

  it('starts the Discord sign-in for Discord', () => {
    expect(connectChatUrl('http://localhost:4111', 'discord')).toBe('http://localhost:4111/connect/discord/oidc/start');
  });
});
