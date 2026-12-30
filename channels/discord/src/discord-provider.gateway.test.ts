import { DiscordAdapter } from '@chat-adapter/discord';
import { Mastra } from '@mastra/core';
import { Agent } from '@mastra/core/agent';
import { coreFeatures } from '@mastra/core/features';
import { InMemoryChannelsStorage } from '@mastra/core/storage';
import { createMockModel } from '@mastra/core/test-utils/llm-mock';
import { MockAgent, setGlobalDispatcher } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DiscordProvider } from './index';

/**
 * Which Gateway sessions a real provider and core keep open. Only the WebSocket
 * session is fake: like the adapter's own, it stays open until its signal aborts.
 * Backoff and reconnects are covered by core's `gateway-loop.test.ts`.
 */
const API_ORIGIN = 'https://discord.com';
const APP = {
  botToken: 'bot-token-abcdef',
  publicKey: '0123456789abcdef',
  applicationId: '111111111111111111',
};
const GUILD = '222222222222222222';

let mockAgent: MockAgent;
/** The adapter of every open session. */
let open: DiscordAdapter[];
let sessions: number;

beforeEach(() => {
  open = [];
  sessions = 0;
  vi.spyOn(DiscordAdapter.prototype, 'startGatewayListener').mockImplementation(
    async function (this: DiscordAdapter, options, _durationMs, signal) {
      sessions++;
      open.push(this);
      options.waitUntil?.(
        new Promise<void>(resolve => {
          const end = () => {
            open.splice(open.indexOf(this), 1);
            resolve();
          };
          if (signal?.aborted) end();
          else signal?.addEventListener('abort', end, { once: true });
        }),
      );
      return new Response('listening');
    },
  );
  mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  for (const name of ['DISCORD_BOT_TOKEN', 'DISCORD_PUBLIC_KEY', 'DISCORD_APPLICATION_ID', 'MASTRA_ENCRYPTION_KEY']) {
    vi.stubEnv(name, undefined);
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await mockAgent.close();
});

function stubDiscord() {
  const discord = mockAgent.get(API_ORIGIN);
  discord
    .intercept({ path: '/api/v10/applications/@me', method: 'GET' })
    .reply(200, { id: APP.applicationId, name: 'Test App', verify_key: APP.publicKey })
    .persist();
  discord
    .intercept({ path: `/api/v10/guilds/${GUILD}`, method: 'GET' })
    .reply(200, { id: GUILD, name: 'Test Guild' })
    .persist();
  discord
    .intercept({ path: `/api/v10/applications/${APP.applicationId}/guilds/${GUILD}/commands`, method: 'PUT' })
    .reply(200, [])
    .persist();
}

/** An agent connected to a guild the bot is already in. */
async function connectedProvider(config: Partial<ConstructorParameters<typeof DiscordProvider>[0]> = {}) {
  stubDiscord();
  const agent = new Agent({
    id: 'agent-1',
    name: 'agent-1',
    instructions: 'x',
    model: createMockModel({ mockText: 'x' }),
  });
  const provider = new DiscordProvider({ storage: new InMemoryChannelsStorage(), app: APP, ...config });
  const mastra = new Mastra({ logger: false, agents: { 'agent-1': agent }, channels: { discord: provider } });
  await provider.connect('agent-1', { guildId: GUILD });
  await new Promise(resolve => setTimeout(resolve, 20));
  return { agent, provider, mastra };
}

async function currentAdapter(provider: DiscordProvider) {
  const installation = await provider.getInstallation('agent-1');
  return provider.getAdapter(installation!.id)!;
}

describe('DiscordProvider: Gateway connection', () => {
  it('opens one connection for a connected agent', async () => {
    const { provider } = await connectedProvider();
    expect(open).toEqual([await currentAdapter(provider)]);
    expect(sessions).toBe(1);
  });

  it('opens none with gateway: false', async () => {
    await connectedProvider({ gateway: false });
    expect(sessions).toBe(0);
  });

  it('closes it when the agent is disconnected, and forgets the platform', async () => {
    const { agent, provider } = await connectedProvider();
    await provider.disconnect('agent-1');
    expect(open).toEqual([]);
    expect(agent.getChannels()!.channelConfig.adapters).toEqual({});
  });

  it('closes it when Mastra shuts down', async () => {
    const { mastra } = await connectedProvider();
    await mastra.shutdown({ drainTimeout: 0 });
    expect(open).toEqual([]);
  });

  it('moves it to the new credentials on every rotation', async () => {
    const { provider } = await connectedProvider();
    for (const publicKey of ['fedcba9876543210', '00112233445566778899aabbccddeeff']) {
      const previous = await currentAdapter(provider);
      await provider.configure({ publicKey });
      const current = await currentAdapter(provider);
      expect(current).not.toBe(previous);
      expect(open).toEqual([current]);
    }
  });

  it('closes it when the credentials are cleared', async () => {
    const { agent, provider } = await connectedProvider();
    await provider.configure(null);
    expect(open).toEqual([]);
    expect(agent.getChannels()!.channelConfig.adapters).toEqual({});
  });

  it('closes it when the provider moves to another Mastra instance', async () => {
    const { agent, provider } = await connectedProvider();
    const [superseded] = open;
    const next = new Mastra({ logger: false, agents: { 'agent-1': agent }, channels: { discord: provider } });

    await vi.waitFor(() => expect(sessions).toBe(2));
    expect(open).toHaveLength(1);
    expect(open[0]).not.toBe(superseded);
    await next.shutdown({ drainTimeout: 0 });
    expect(open).toEqual([]);
  });
});

describe('DiscordProvider: Gateway on a core that cannot close it', () => {
  afterEach(() => {
    coreFeatures.add('channel-connection-lifecycle');
  });

  it('throws unless the Gateway is off', () => {
    coreFeatures.delete('channel-connection-lifecycle');
    expect(() => new DiscordProvider({ app: APP })).toThrow('The Discord Gateway requires a newer @mastra/core');
    expect(() => new DiscordProvider({ app: APP, gateway: false })).not.toThrow();
  });
});
