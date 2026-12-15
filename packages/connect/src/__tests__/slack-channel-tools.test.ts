import { describe, expect, it, vi } from 'vitest';

import { SLACK_CHANNEL_TOOLS_EXCLUDED, slackChannelTools } from '../slack-channel-tools.js';

/**
 * These tests drive the real generated factories and the real direct executor
 * against a mocked `fetch` — nothing of the system under test is mocked. Only
 * the boundaries are faked: Slack's HTTP responses, and the Mastra/channel
 * objects a ToolExecutionContext carries.
 */

const slackOk = (body: Record<string, unknown>) => Response.json({ ok: true, ...body });

/** `applyToolFilter` widens to ToolsInput; every tool here is a real Tool with execute. */
function exec(tools: Record<string, unknown>, id: string) {
  const tool = tools[id] as { execute: (input: unknown, context?: unknown) => Promise<unknown> } | undefined;
  if (!tool) throw new Error(`missing tool ${id}`);
  return tool.execute.bind(tool);
}

function fetchMock(handler: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    return handler(url, init ?? {});
  }) as unknown as typeof fetch;
}

/** A ToolExecutionContext whose mastra has a registered Slack channel provider. */
function providerContext(options: {
  agentId?: string;
  token?: string | null;
  getAgentBotToken?: (agentId: string) => Promise<string | null>;
}) {
  const getAgentBotToken = options.getAgentBotToken ?? (async () => options.token ?? null);
  const provider = { id: 'slack', getAgentBotToken: vi.fn(getAgentBotToken) };
  const context = {
    requestContext: undefined,
    agent: options.agentId === undefined ? undefined : { agentId: options.agentId },
    mastra: { getChannelProviders: () => ({ 'slack-channels': provider }) },
  };
  return { context: context as never, provider };
}

/** A ToolExecutionContext inside a Slack conversation: agent channels resolve a slack scope. */
function conversationContext(options: { token?: string; platform?: string }) {
  const scope = {
    platform: options.platform ?? 'slack',
    adapter: { webClient: { token: options.token } },
    threadId: 'slack:C1:1712345678.000100',
    channelId: 'slack:C1',
  };
  const context = {
    requestContext: undefined,
    agent: { agentId: 'channel-agent' },
    mastra: {
      getAgentById: () => ({ getChannels: () => ({ __resolveToolScope: async () => scope }) }),
      getChannelProviders: () => ({}),
    },
  };
  return context as never;
}

describe('slackChannelTools', () => {
  describe('toolset composition', () => {
    it('excludes every user-token-only tool', () => {
      const tools = slackChannelTools();
      for (const excluded of SLACK_CHANNEL_TOOLS_EXCLUDED) {
        expect(tools).not.toHaveProperty(excluded);
      }
    });

    it('keeps the 48 bot-capable tools of the generated 52', () => {
      const tools = slackChannelTools();
      expect(Object.keys(tools)).toHaveLength(48);
      // Spot-check representatives across the Web API surface.
      for (const id of [
        'slack_add_reaction',
        'slack_create_channel',
        'slack_get_conversation_history',
        'slack_get_team_info',
        'slack_invite_shared',
        'slack_list_users',
        'slack_post_message',
        'slack_set_user_presence',
      ]) {
        expect(tools).toHaveProperty(id);
      }
    });

    it('applies allowTools and disallowTools filters', () => {
      expect(Object.keys(slackChannelTools({ allowTools: ['slack_post_message'] }))).toEqual(['slack_post_message']);
      const without = slackChannelTools({ disallowTools: ['slack_post_message'] });
      expect(without).not.toHaveProperty('slack_post_message');
      expect(Object.keys(without)).toHaveLength(47);
    });
  });

  describe('agent-installation token path (outside a conversation)', () => {
    it("executes against slack.com with the agent's bot token from the registered provider", async () => {
      const fetch = fetchMock(url => {
        expect(url.origin).toBe('https://slack.com');
        expect(url.pathname).toBe('/api/team.info');
        return slackOk({ team: { id: 'T1', name: 'Acme', domain: 'acme' } });
      });
      const { context, provider } = providerContext({ agentId: 'agent-1', token: 'xoxb-agent-install' });
      const tools = slackChannelTools({ fetch });

      const result = await exec(tools, 'slack_get_team_info')({}, context);

      expect(provider.getAgentBotToken).toHaveBeenCalledWith('agent-1');
      expect(result).toMatchObject({ team: { id: 'T1', name: 'Acme' } });
      const [, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
      expect((init as RequestInit).headers).toMatchObject({ authorization: 'Bearer xoxb-agent-install' });
    });

    it('sends POST tool input as a JSON body authenticated with the resolved token', async () => {
      let body: unknown;
      const fetch = fetchMock(async (url, init) => {
        expect(url.href).toBe('https://slack.com/api/reactions.add');
        body = JSON.parse(String(init.body));
        return slackOk({});
      });
      const { context } = providerContext({ agentId: 'agent-1', token: 'xoxb-agent-install' });
      const tools = slackChannelTools({ fetch });

      await exec(tools, 'slack_add_reaction')(
        { channel_id: 'C1', timestamp: '1712345678.000100', emoji_name: 'tada' },
        context,
      );

      expect(body).toEqual({ channel: 'C1', timestamp: '1712345678.000100', name: 'tada' });
    });

    it('resolves the token per call, so one toolset serves different agents', async () => {
      const seen: string[] = [];
      const fetch = fetchMock(async (_url, init) => {
        seen.push((init.headers as Record<string, string>).authorization);
        return slackOk({ team: { id: 'T1', name: 'Acme', domain: 'acme' } });
      });
      const tools = slackChannelTools({ fetch });
      const first = providerContext({ agentId: 'a', getAgentBotToken: async id => `xoxb-${id}` });
      const second = providerContext({ agentId: 'b', getAgentBotToken: async id => `xoxb-${id}` });

      await exec(tools, 'slack_get_team_info')({}, first.context);
      await exec(tools, 'slack_get_team_info')({}, second.context);

      expect(seen).toEqual(['Bearer xoxb-a', 'Bearer xoxb-b']);
    });

    it('resolves providers via resolveChannels() when the snapshot is not populated yet (cold start)', async () => {
      const fetch = fetchMock(async (_url, init) => {
        expect((init.headers as Record<string, string>).authorization).toBe('Bearer xoxb-resolved');
        return slackOk({ team: { id: 'T1', name: 'Acme', domain: 'acme' } });
      });
      const provider = { id: 'slack', getAgentBotToken: async () => 'xoxb-resolved' };
      const context = {
        requestContext: undefined,
        agent: { agentId: 'agent-1' },
        mastra: {
          // ChannelsResolver setup before the first resolution: snapshot is undefined.
          getChannelProviders: () => undefined,
          resolveChannels: async () => ({ 'slack-channels': provider }),
        },
      } as never;
      const tools = slackChannelTools({ fetch });

      const result = await exec(tools, 'slack_get_team_info')({}, context);

      expect(result).toMatchObject({ team: { id: 'T1' } });
    });

    it('falls back to the snapshot when resolveChannels() rejects', async () => {
      const fetch = fetchMock(async () => slackOk({ team: { id: 'T1', name: 'Acme', domain: 'acme' } }));
      const provider = { id: 'slack', getAgentBotToken: async () => 'xoxb-snapshot' };
      const context = {
        requestContext: undefined,
        agent: { agentId: 'agent-1' },
        mastra: {
          getChannelProviders: () => ({ 'slack-channels': provider }),
          resolveChannels: async () => {
            throw new Error('platform unreachable');
          },
        },
      } as never;
      const tools = slackChannelTools({ fetch });

      await exec(tools, 'slack_get_team_info')({}, context);

      const [, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
      expect((init as RequestInit).headers).toMatchObject({ authorization: 'Bearer xoxb-snapshot' });
    });
  });

  describe('conversation token path', () => {
    it("uses the conversation adapter's web client token when the run is in a Slack thread", async () => {
      const fetch = fetchMock(async (_url, init) => {
        expect((init.headers as Record<string, string>).authorization).toBe('Bearer xoxb-conversation');
        return slackOk({ team: { id: 'T1', name: 'Acme', domain: 'acme' } });
      });
      const tools = slackChannelTools({ fetch });

      const result = await exec(tools, 'slack_get_team_info')({}, conversationContext({ token: 'xoxb-conversation' }));

      expect(result).toMatchObject({ team: { id: 'T1' } });
    });

    it('falls back to the registered provider when the conversation is not on Slack', async () => {
      const fetch = fetchMock(async () => slackOk({ team: { id: 'T1', name: 'Acme', domain: 'acme' } }));
      const scopeContext = conversationContext({ token: 'xoxb-telegram-should-not-be-used', platform: 'telegram' });
      // Graft a Slack provider onto the same mastra so the fallback path can win.
      const { provider } = providerContext({ token: 'xoxb-fallback' });
      (scopeContext as { mastra: { getChannelProviders: () => unknown } }).mastra.getChannelProviders = () => ({
        'slack-channels': provider,
      });
      const tools = slackChannelTools({ fetch });

      await exec(tools, 'slack_get_team_info')({}, scopeContext);

      const [, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
      expect((init as RequestInit).headers).toMatchObject({ authorization: 'Bearer xoxb-fallback' });
    });
  });

  describe('no-token failure', () => {
    it('names both failed resolution paths without leaking anything', async () => {
      const fetch = fetchMock(() => {
        throw new Error('must not reach the network without a token');
      });
      const tools = slackChannelTools({ fetch });
      const { context } = providerContext({ agentId: 'agent-1', token: null });

      await expect(exec(tools, 'slack_get_team_info')({}, context)).rejects.toThrow(
        /not linked to a Slack conversation.*no registered Slack channel provider has an active installation/s,
      );
      expect(fetch).not.toHaveBeenCalled();
    });

    it('throws the same error when the context has no mastra at all', async () => {
      const tools = slackChannelTools({ fetch: fetchMock(() => slackOk({})) });

      await expect(exec(tools, 'slack_get_team_info')({}, { requestContext: undefined } as never)).rejects.toThrow(
        /Connect the agent through the slack-channels channel first/,
      );
    });
  });
});
