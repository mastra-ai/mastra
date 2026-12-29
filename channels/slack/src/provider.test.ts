import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { coreFeatures } from '@mastra/core/features';
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import type { ResolveResourceIdContext } from '@mastra/core/channels';
import { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import type { ChannelInstallation, MastraCompositeStore } from '@mastra/core/storage';
import { createMockModel } from '@mastra/core/test-utils/llm-mock';
import { afterEach, describe, it, expect, vi } from 'vitest';

import { SlackManifestClient } from './client';
import { encrypt } from './crypto';
import { DEFAULT_BOT_SCOPES } from './manifest';
import { SlackProvider, stripTrailingSlash, resolveSlackAdapterConfig, hashConfig } from './provider';
import type { SlackConnectOptions, SlackProviderConfig } from './types';

describe('connect object form', () => {
  it('requires a name when connecting without an agent id', async () => {
    const provider = new SlackProvider();
    await expect(
      // @ts-expect-error deliberately omitting the required name to exercise the runtime guard
      provider.connect({ id: 'controller-1' }),
    ).rejects.toThrow(/"name" is required/);
  });
});

describe('stripTrailingSlash', () => {
  it('removes a single trailing slash', () => {
    expect(stripTrailingSlash('https://mastra-demo.calebbarnes.ca/')).toBe('https://mastra-demo.calebbarnes.ca');
  });

  it('removes multiple trailing slashes', () => {
    expect(stripTrailingSlash('https://example.com///')).toBe('https://example.com');
  });

  it('leaves a URL without a trailing slash unchanged', () => {
    expect(stripTrailingSlash('https://example.com')).toBe('https://example.com');
  });

  it('preserves path segments and only strips the trailing slash', () => {
    expect(stripTrailingSlash('https://example.com/base/')).toBe('https://example.com/base');
  });

  it('produces a clean OAuth callback URL when joined', () => {
    const baseUrl = stripTrailingSlash('https://mastra-demo.calebbarnes.ca/');
    expect(`${baseUrl}/slack/oauth/callback`).toBe('https://mastra-demo.calebbarnes.ca/slack/oauth/callback');
  });
});

describe('resolveSlackAdapterConfig', () => {
  it('forwards channel-wide tool approvals from the provider or legacy adapter config', () => {
    expect(resolveSlackAdapterConfig({ toolApprovers: 'anyone' }).toolApprovers).toBe('anyone');
    expect(resolveSlackAdapterConfig({ adapterConfig: { toolApprovers: 'anyone' } }).toolApprovers).toBe('anyone');
    expect(
      resolveSlackAdapterConfig({ toolApprovers: 'requester', adapterConfig: { toolApprovers: 'anyone' } })
        .toolApprovers,
    ).toBe('requester');
    expect('toolApprovers' in resolveSlackAdapterConfig({})).toBe(false);
  });

  it('carries textDisplay through to the resolved adapter config', () => {
    expect(resolveSlackAdapterConfig({ textDisplay: 'hidden' }).textDisplay).toBe('hidden');
    expect(resolveSlackAdapterConfig({ adapterConfig: { textDisplay: 'hidden' } }).textDisplay).toBe('hidden');
  });

  it('omits textDisplay when unset so the core default governs', () => {
    expect('textDisplay' in resolveSlackAdapterConfig({})).toBe(false);
  });

  it('carries generativeUI through to the resolved adapter config', () => {
    expect(resolveSlackAdapterConfig({ generativeUI: true }).generativeUI).toBe(true);
    expect(resolveSlackAdapterConfig({ adapterConfig: { generativeUI: true } }).generativeUI).toBe(true);
    expect(resolveSlackAdapterConfig({ generativeUI: false, adapterConfig: { generativeUI: true } }).generativeUI).toBe(
      false,
    );
  });

  it('carries textFormat through to the resolved adapter config', () => {
    const resolved = resolveSlackAdapterConfig({ textFormat: 'plain' });
    expect(resolved.textFormat).toBe('plain');
  });

  it('omits textFormat when unset so the core default governs', () => {
    const resolved = resolveSlackAdapterConfig({});
    expect('textFormat' in resolved).toBe(false);
  });
});

describe('connect config hash', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('stores a hash that config drift detection reproduces from the stored installation', async () => {
    vi.spyOn(SlackManifestClient.prototype, 'createApp').mockResolvedValue({
      appId: 'A1',
      clientId: 'client-id',
      clientSecret: 'client-secret',
      signingSecret: 'signing-secret',
      oauthAuthorizeUrl: 'https://slack.com/oauth/v2/authorize?client_id=client-id',
    } as Awaited<ReturnType<SlackManifestClient['createApp']>>);

    const store = new InMemoryStore();
    const provider = new SlackProvider({
      baseUrl: 'https://example.com',
      tokenResolver: async () => 'token',
      encryptionKey: 'k'.repeat(32),
    });
    provider.__attach({
      getStorage: () => store,
      getAgentById: () => ({ name: 'Helper', getDescription: () => 'Helps' }),
    } as unknown as Mastra);

    await provider.connect({
      id: 'agent-1',
      name: 'Helper',
      description: 'Helps',
      slashCommands: ['/ask', { command: '/summarize', description: 'Summarize a thread' }],
    });

    const channels = (await store.getStore('channels'))!;
    const [record] = (await channels.listInstallations('slack')) as Array<{
      configHash?: string;
      data: { slashCommands?: SlackConnectOptions['slashCommands'] };
    }>;

    expect(record?.configHash).toBe(
      hashConfig({ slashCommands: record!.data.slashCommands }, 'https://example.com', 'Helper', 'Helps'),
    );
  });

  it('changes the hash when the default scope set changes, triggering a manifest drift update', () => {
    const stored = hashConfig({ slashCommands: undefined }, 'https://example.com', 'Helper', 'Helps');
    // Simulates a future @mastra/slack release adding a scope: an installation
    // whose hash was stored against the old scope set no longer matches, so
    // #checkConfigDrift calls apps.manifest.update with the wider manifest.
    const afterScopeAddition = hashConfig({ slashCommands: undefined }, 'https://example.com', 'Helper', 'Helps', [
      ...DEFAULT_BOT_SCOPES,
      'made-up:scope',
    ]);
    expect(afterScopeAddition).not.toBe(stored);
  });

  it('fingerprints DEFAULT_BOT_SCOPES by default so stored hashes stay reproducible', () => {
    const implicit = hashConfig({ slashCommands: undefined }, 'https://example.com', 'Helper', 'Helps');
    const explicit = hashConfig(
      { slashCommands: undefined },
      'https://example.com',
      'Helper',
      'Helps',
      DEFAULT_BOT_SCOPES,
    );
    expect(explicit).toBe(implicit);
  });
});

describe('getAgentBotToken', () => {
  const encryptionKey = 'k'.repeat(32);

  async function setupProvider() {
    const store = new InMemoryStore();
    await store.init();
    const provider = new SlackProvider({
      baseUrl: 'https://example.com',
      tokenResolver: async () => 'config-token',
      encryptionKey,
    });
    provider.__attach({
      getStorage: () => store,
      getAgentById: () => ({ name: 'Helper', getDescription: () => 'Helps' }),
    } as unknown as Mastra);
    const channels = (await store.getStore('channels'))!;
    return { provider, channels };
  }

  function activeRecord(agentId: string, botTokenEncrypted: string) {
    return {
      id: `install-${agentId}`,
      platform: 'slack',
      agentId,
      status: 'active' as const,
      webhookId: `wh-${agentId}`,
      configHash: 'hash',
      data: {
        appId: 'A1',
        clientId: 'client-id',
        clientSecret: encrypt('client-secret', encryptionKey),
        signingSecret: encrypt('signing-secret', encryptionKey),
        teamId: 'T1',
        botToken: botTokenEncrypted,
        botUserId: 'U1',
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  }

  it('returns the decrypted bot token for an active installation', async () => {
    const { provider, channels } = await setupProvider();
    await channels.saveInstallation(activeRecord('agent-1', encrypt('xoxb-secret-bot-token', encryptionKey)));

    await expect(provider.getAgentBotToken('agent-1')).resolves.toBe('xoxb-secret-bot-token');
  });

  it('returns null when the agent has no installation', async () => {
    const { provider } = await setupProvider();
    await expect(provider.getAgentBotToken('agent-none')).resolves.toBeNull();
  });

  it('returns null when the installation is not active', async () => {
    const { provider, channels } = await setupProvider();
    await channels.saveInstallation({
      ...activeRecord('agent-pending', encrypt('xoxb-not-yet', encryptionKey)),
      status: 'pending' as const,
    });

    await expect(provider.getAgentBotToken('agent-pending')).resolves.toBeNull();
  });
});

describe('base URL resolution', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.MASTRA_SERVER_URL;
  });

  it('mints the app manifest against MASTRA_SERVER_URL when no baseUrl or server override is set', async () => {
    process.env.MASTRA_SERVER_URL = 'https://my-app.server.example.com/';
    const createApp = vi.spyOn(SlackManifestClient.prototype, 'createApp').mockResolvedValue({
      appId: 'A1',
      clientId: 'client-id',
      clientSecret: 'client-secret',
      signingSecret: 'signing-secret',
      oauthAuthorizeUrl: 'https://slack.com/oauth/v2/authorize?client_id=client-id',
    } as Awaited<ReturnType<SlackManifestClient['createApp']>>);

    const store = new InMemoryStore();
    const provider = new SlackProvider({
      tokenResolver: async () => 'token',
      encryptionKey: 'k'.repeat(32),
    });
    provider.__attach({
      getStorage: () => store,
      getAgentById: () => ({ name: 'Helper', getDescription: () => 'Helps' }),
      getServer: () => undefined,
    } as unknown as Mastra);

    await provider.connect({ id: 'agent-1', name: 'Helper' });

    const manifest = createApp.mock.calls[0]![0] as {
      oauth_config: { redirect_urls: string[] };
      settings: { event_subscriptions?: { request_url?: string } };
    };
    expect(manifest.oauth_config.redirect_urls).toEqual(['https://my-app.server.example.com/slack/oauth/callback']);
    expect(manifest.settings.event_subscriptions?.request_url).toMatch(
      /^https:\/\/my-app\.server\.example\.com\/slack\/events\//,
    );
  });

  it('explicit server.studio* config beats MASTRA_SERVER_URL', async () => {
    process.env.MASTRA_SERVER_URL = 'https://env-var.example.com';
    const createApp = vi.spyOn(SlackManifestClient.prototype, 'createApp').mockResolvedValue({
      appId: 'A1',
      clientId: 'client-id',
      clientSecret: 'client-secret',
      signingSecret: 'signing-secret',
      oauthAuthorizeUrl: 'https://slack.com/oauth/v2/authorize?client_id=client-id',
    } as Awaited<ReturnType<SlackManifestClient['createApp']>>);

    const store = new InMemoryStore();
    const provider = new SlackProvider({
      tokenResolver: async () => 'token',
      encryptionKey: 'k'.repeat(32),
    });
    provider.__attach({
      getStorage: () => store,
      getAgentById: () => ({ name: 'Helper', getDescription: () => 'Helps' }),
      getServer: () => ({ studioProtocol: 'https', studioHost: 'config-override.example.com', studioPort: 443 }),
    } as unknown as Mastra);

    await provider.connect({ id: 'agent-1', name: 'Helper' });

    const manifest = createApp.mock.calls[0]![0] as { oauth_config: { redirect_urls: string[] } };
    expect(manifest.oauth_config.redirect_urls).toEqual(['https://config-override.example.com/slack/oauth/callback']);
  });
});

describe('disconnect', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('deletes the minted Slack app when disconnecting a pending installation', async () => {
    vi.spyOn(SlackManifestClient.prototype, 'createApp').mockResolvedValue({
      appId: 'A-PENDING',
      clientId: 'client-id',
      clientSecret: 'client-secret',
      signingSecret: 'signing-secret',
      oauthAuthorizeUrl: 'https://slack.com/oauth/v2/authorize?client_id=client-id',
    } as Awaited<ReturnType<SlackManifestClient['createApp']>>);
    const deleteApp = vi.spyOn(SlackManifestClient.prototype, 'deleteApp').mockResolvedValue(undefined as never);

    const store = new InMemoryStore();
    const provider = new SlackProvider({
      baseUrl: 'https://example.com',
      tokenResolver: async () => 'token',
      encryptionKey: 'k'.repeat(32),
    });
    provider.__attach({
      getStorage: () => store,
      getAgentById: () => ({ name: 'Helper', getDescription: () => 'Helps' }),
    } as unknown as Mastra);

    await provider.connect({ id: 'agent-1', name: 'Helper' });
    expect(await provider.listInstallations()).toHaveLength(1);

    await provider.disconnect('agent-1');

    // The pending installation already minted a real Slack app; disconnect
    // must delete it rather than orphaning it in the workspace.
    expect(deleteApp).toHaveBeenCalledWith('A-PENDING');
    expect(await provider.listInstallations()).toHaveLength(0);
  });

  it.each(['active', 'pending'] as const)(
    'lists and disconnects an %s installation encrypted with another key, even if its app is gone',
    async status => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const deleteApp = vi
        .spyOn(SlackManifestClient.prototype, 'deleteApp')
        .mockRejectedValue(new Error('app_not_found'));
      const oldKey = 'o'.repeat(32);
      const store = new InMemoryStore();
      const channels = (await store.getStore('channels'))!;
      await channels.saveInstallation({
        id: 'inst-1',
        platform: 'slack',
        agentId: 'agent-1',
        status,
        webhookId: 'hook-1',
        data: {
          appId: 'A-OLD',
          clientId: 'client-id',
          clientSecret: encrypt('client-secret', oldKey),
          signingSecret: encrypt('signing-secret', oldKey),
          ...(status === 'active'
            ? { botToken: encrypt('bot-token', oldKey), botUserId: 'U1', teamId: 'T1', teamName: 'Team' }
            : { authorizationUrl: 'https://slack.com/oauth/v2/authorize' }),
        },
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const provider = new SlackProvider({
        baseUrl: 'https://example.com',
        tokenResolver: async () => 'token',
        encryptionKey: 'k'.repeat(32),
      });
      provider.__attach({ getStorage: () => store } as unknown as Mastra);

      expect(await provider.listInstallations()).toMatchObject([{ id: 'inst-1', status }]);
      await provider.disconnect('agent-1');

      expect(deleteApp).toHaveBeenCalledWith('A-OLD');
      expect(await provider.listInstallations()).toHaveLength(0);
    },
  );
});

describe('slash commands across workers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function worker(store: InMemoryStore, modelCalls: unknown[]) {
    const provider = new SlackProvider({
      baseUrl: 'https://example.com',
      tokenResolver: async () => 'token',
      encryptionKey: 'k'.repeat(32),
    });
    const agent = new Agent({
      id: 'agent-1',
      name: 'Helper',
      instructions: 'Helps',
      model: createMockModel({ mockText: 'Answer from the agent', spyGenerate: p => modelCalls.push(p) }),
    });
    const mastra = new Mastra({ storage: store, agents: { agent }, logger: false });
    provider.__attach(mastra);
    return { provider, mastra };
  }

  async function callRoute(provider: SlackProvider, mastra: Mastra, path: string, c: Record<string, unknown>) {
    const route = provider.getRoutes().find(r => r.path === path)!;
    const handler = await route.createHandler!({ mastra });
    // SAFETY: the OAuth and slash command handlers only read the req/json/redirect members this stub provides.
    return handler(c as never);
  }

  it('runs a slash command on a worker that started before another worker finished the install', async () => {
    vi.spyOn(SlackManifestClient.prototype, 'createApp').mockResolvedValue({
      appId: 'A1',
      clientId: 'client-id',
      clientSecret: 'client-secret',
      signingSecret: 'signing-secret',
      oauthAuthorizeUrl: 'https://slack.com/oauth/v2/authorize?client_id=client-id',
    });
    const delayedResponses: Array<{ url: string; body: { text: string } }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/oauth.v2.access')) {
          return Response.json({
            ok: true,
            access_token: 'xoxb-1',
            bot_user_id: 'U1',
            team: { id: 'T1', name: 'Team' },
          });
        }
        if (url.startsWith('https://hooks.slack.com/commands/')) {
          delayedResponses.push({ url, body: JSON.parse(String(init?.body)) });
          return new Response('ok');
        }
        throw new Error(`Unexpected Slack call: ${url}`);
      }),
    );

    const store = new InMemoryStore();
    const modelCalls: unknown[] = [];
    const a = worker(store, modelCalls);
    const b = worker(store, modelCalls);

    // Worker B is already serving traffic before the app is installed.
    await b.provider.initialize();

    const connected = await a.provider.connect('agent-1', { slashCommands: ['/ask'] });
    if (connected.type !== 'oauth') throw new Error(`expected an OAuth connect, got ${connected.type}`);
    const oauth = await callRoute(a.provider, a.mastra, '/slack/oauth/callback', {
      req: { url: `https://example.com/slack/oauth/callback?code=code-1&state=${connected.installationId}` },
      json: (body: Record<string, string>, status?: number) => Response.json(body, { status }),
      redirect: (location: string) => new Response(null, { status: 302, headers: { location } }),
    });
    expect(oauth.status).toBe(302);
    const { webhookId } = (await a.provider.getInstallation('agent-1'))!;

    const body = new URLSearchParams({
      command: '/ask',
      text: 'what is up',
      response_url: 'https://hooks.slack.com/commands/T1/1/abc',
    }).toString();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = `v0=${createHmac('sha256', 'signing-secret').update(`v0:${timestamp}:${body}`).digest('hex')}`;
    const headers: Record<string, string> = { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature };

    const response = await callRoute(b.provider, b.mastra, '/slack/commands/:webhookId', {
      req: { param: () => webhookId, text: async () => body, header: (name: string) => headers[name] },
      json: (payload: Record<string, string>, status?: number) => Response.json(payload, { status }),
    });

    expect(await response.json()).toEqual({ response_type: 'ephemeral', text: 'Processing...' });
    await vi.waitFor(() => expect(delayedResponses).toHaveLength(1));
    expect(delayedResponses[0]!.body).toEqual({ response_type: 'in_channel', text: 'Answer from the agent' });
    expect(modelCalls).toHaveLength(1);
  });
});

describe('setIcon', () => {
  const PNG_ICON = 'data:image/png;base64,iVBORw0KGgo=';
  const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const realFetch = globalThis.fetch;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** Stubs Slack's Web API at the fetch boundary and records each apps.icon.set upload. */
  function stubSlackApi(iconSetResponse: { ok: boolean; error?: string } = { ok: true }) {
    const iconUploads: Array<{ appId: string; image: number[] }> = [];
    const slackFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('data:')) return realFetch(url);
      const method = new URL(url).pathname.split('/').pop();
      if (method === 'oauth.v2.access') {
        return Response.json({ ok: true, access_token: 'xoxb-1', bot_user_id: 'U1', team: { id: 'T1', name: 'Team' } });
      }
      if (method === 'apps.icon.set') {
        const form = await new Request(url, init).formData();
        const image = form.get('file');
        if (!(image instanceof Blob)) throw new Error('apps.icon.set sent no image');
        iconUploads.push({ appId: String(form.get('app_id')), image: [...new Uint8Array(await image.arrayBuffer())] });
        return Response.json(iconSetResponse);
      }
      throw new Error(`Unexpected Slack call: ${url}`);
    });
    vi.stubGlobal('fetch', slackFetch);
    return { iconUploads, slackFetch };
  }

  async function providerWithAgent() {
    vi.spyOn(SlackManifestClient.prototype, 'createApp').mockResolvedValue({
      appId: 'A-ICON',
      clientId: 'client-id',
      clientSecret: 'client-secret',
      signingSecret: 'signing-secret',
      oauthAuthorizeUrl: 'https://slack.com/oauth/v2/authorize?client_id=client-id',
    });
    const provider = new SlackProvider({
      baseUrl: 'https://example.com',
      tokenResolver: async () => 'token',
      encryptionKey: 'k'.repeat(32),
    });
    const agent = new Agent({ id: 'agent-1', name: 'Helper', instructions: 'Helps', model: 'openai/gpt-4o' });
    const mastra = new Mastra({ storage: new InMemoryStore(), agents: { agent } });
    provider.__attach(mastra);
    return { provider, mastra };
  }

  async function completeOAuth(provider: SlackProvider, mastra: Mastra, installationId: string) {
    const route = provider.getRoutes().find(r => r.path === '/slack/oauth/callback')!;
    const handler = await route.createHandler!({ mastra });
    const c = {
      req: { url: `https://example.com/slack/oauth/callback?code=code-1&state=${installationId}` },
      json: (body: Record<string, string>, status?: number) => Response.json(body, { status }),
      redirect: (location: string) => new Response(null, { status: 302, headers: { location } }),
    };
    // SAFETY: the OAuth callback only reads req.url, json and redirect, which this stub provides.
    const response = await handler(c as never);
    expect(response.status).toBe(302);
  }

  it("uploads the image to a pending installation's Slack app", async () => {
    const { iconUploads } = stubSlackApi();
    const { provider } = await providerWithAgent();
    await provider.connect({ id: 'agent-1', name: 'Helper' });

    await provider.setIcon('agent-1', PNG_ICON);

    expect(iconUploads).toEqual([{ appId: 'A-ICON', image: PNG_SIGNATURE }]);
  });

  it("uploads the image to an installed agent's Slack app", async () => {
    const { iconUploads } = stubSlackApi();
    const { provider, mastra } = await providerWithAgent();
    const connected = await provider.connect({ id: 'agent-1', name: 'Helper' });
    if (connected.type !== 'oauth') throw new Error(`expected an OAuth connect, got ${connected.type}`);
    await completeOAuth(provider, mastra, connected.installationId);
    expect((await provider.getInstallation('agent-1'))?.appId).toBe('A-ICON');

    await provider.setIcon('agent-1', PNG_ICON);

    expect(iconUploads).toEqual([{ appId: 'A-ICON', image: PNG_SIGNATURE }]);
  });

  it('rejects when Slack refuses the image', async () => {
    stubSlackApi({ ok: false, error: 'invalid_image' });
    const { provider } = await providerWithAgent();
    await provider.connect({ id: 'agent-1', name: 'Helper' });

    await expect(provider.setIcon('agent-1', PNG_ICON)).rejects.toThrow('invalid_image');
  });

  it('refuses an icon URL the server would have to fetch', async () => {
    const { slackFetch } = stubSlackApi();
    const { provider } = await providerWithAgent();
    await provider.connect({ id: 'agent-1', name: 'Helper' });

    for (const iconUrl of ['http://169.254.169.254/latest/meta-data', 'data:image/svg+xml;base64,PHN2Zz4=']) {
      await expect(provider.setIcon('agent-1', iconUrl)).rejects.toThrow(/data:image\/png or data:image\/jpeg/);
    }
    expect(slackFetch).not.toHaveBeenCalled();
  });

  it('throws when the agent has no Slack app', async () => {
    stubSlackApi();
    const { provider } = await providerWithAgent();
    await expect(provider.setIcon('agent-1', PNG_ICON)).rejects.toThrow(
      /No Slack installation found for agent "agent-1"/,
    );
  });
});

describe('listInstallationsFromStorage', () => {
  const INSTALLED_AT = new Date('2026-01-01T00:00:00Z');

  function installation(overrides: Partial<ChannelInstallation> = {}): ChannelInstallation {
    return {
      id: 'inst-1',
      platform: 'slack',
      agentId: 'agent-1',
      status: 'active',
      webhookId: 'wh-1',
      configHash: 'hash-1',
      data: {
        ownerType: 'agent',
        appId: 'A1',
        clientId: 'client-id',
        clientSecret: 'client-secret',
        signingSecret: 'signing-secret',
        teamId: 'T1',
        teamName: 'Acme HQ',
        botToken: 'xoxb-secret',
        botUserId: 'U1',
      },
      createdAt: INSTALLED_AT,
      updatedAt: INSTALLED_AT,
      ...overrides,
    };
  }

  async function seed(...rows: ChannelInstallation[]): Promise<InMemoryStore> {
    const store = new InMemoryStore();
    const channels = (await store.getStore('channels'))!;
    for (const row of rows) {
      await channels.saveInstallation(row);
    }
    return store;
  }

  it('lists active and pending installations without a Mastra attached', async () => {
    const store = await seed(
      installation(),
      installation({
        id: 'inst-pending',
        agentId: 'agent-2',
        status: 'pending',
        data: {
          appId: 'A2',
          clientId: 'client-2',
          clientSecret: 'cs-2',
          signingSecret: 'ss-2',
          authorizationUrl: 'https://slack.com/oauth/v2/authorize?client_id=client-2',
        },
        createdAt: new Date('2026-01-03T00:00:00Z'),
      }),
    );

    // No Mastra, no initialize(): a listing is a storage read.
    const installations = await new SlackProvider().listInstallationsFromStorage(store);

    expect(installations).toHaveLength(2);
    expect(installations.find(info => info.id === 'inst-1')).toEqual({
      id: 'inst-1',
      platform: 'slack',
      agentId: 'agent-1',
      status: 'active',
      displayName: 'Acme HQ',
      installedAt: INSTALLED_AT,
    });
    expect(installations.find(info => info.id === 'inst-pending')).toEqual({
      id: 'inst-pending',
      platform: 'slack',
      agentId: 'agent-2',
      status: 'pending',
      installedAt: new Date('2026-01-03T00:00:00Z'),
    });
  });

  it('falls back to the team id for the display name and exposes no credentials', async () => {
    const store = await seed(
      installation({
        data: {
          ownerType: 'agent',
          appId: 'A1',
          clientId: 'client-id',
          clientSecret: 'client-secret',
          signingSecret: 'signing-secret',
          teamId: 'T1',
          botToken: 'xoxb-secret',
          botUserId: 'U1',
        },
      }),
    );

    const installations = await new SlackProvider().listInstallationsFromStorage(store);

    expect(installations).toHaveLength(1);
    expect(installations[0]?.displayName).toBe('T1');
    const serialized = JSON.stringify(installations);
    for (const secret of ['client-secret', 'signing-secret', 'xoxb-secret']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('matches the runtime listing over the same storage', async () => {
    const store = await seed(
      installation(),
      installation({ id: 'inst-pending', agentId: 'agent-2', status: 'pending', data: { appId: 'A2' } }),
    );
    const runtime = new SlackProvider();
    runtime.__attach({ getStorage: () => store, getAgentById: () => undefined } as unknown as Mastra);

    const viaRuntime = await runtime.listInstallations();
    const viaStorage = await new SlackProvider().listInstallationsFromStorage(store);

    expect(viaRuntime).toHaveLength(2);
    expect(viaStorage).toEqual(viaRuntime);
  });

  it('lists nothing for an empty store and skips rows that are neither active nor pending', async () => {
    const empty = await new SlackProvider().listInstallationsFromStorage(await seed());
    expect(empty).toEqual([]);

    const store = await seed(
      installation(),
      installation({ id: 'inst-error', agentId: 'agent-3', status: 'error', error: 'app_not_found' }),
    );

    const installations = await new SlackProvider().listInstallationsFromStorage(store);

    expect(installations.map(info => info.id)).toEqual(['inst-1']);
  });

  it('throws the storage guidance error when the store has no channels domain', async () => {
    const storage = {
      init: async () => {},
      getStore: async () => undefined,
    } as unknown as MastraCompositeStore;

    await expect(new SlackProvider().listInstallationsFromStorage(storage)).rejects.toThrow(/No storage available/);
  });
});

describe('memory owner resolvers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  type ResolverOptions = Pick<SlackProviderConfig, 'resolveResourceId' | 'resolveThreadId' | 'dispatchAgent'>;

  async function installedOwner(owner: 'agent' | 'controller', options: ResolverOptions = {}) {
    vi.spyOn(SlackManifestClient.prototype, 'createApp').mockResolvedValue({
      appId: 'A1',
      clientId: 'client-id',
      clientSecret: 'client-secret',
      signingSecret: 'signing-secret',
      oauthAuthorizeUrl: 'https://slack.com/oauth/v2/authorize?client_id=client-id',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/oauth.v2.access')) {
          return Response.json({
            ok: true,
            access_token: 'xoxb-1',
            bot_user_id: 'U1',
            team: { id: 'T1', name: 'Team' },
          });
        }
        throw new Error(`Unexpected Slack call: ${url}`);
      }),
    );

    const store = new InMemoryStore();
    const worker = (config: ResolverOptions = {}) => {
      const provider = new SlackProvider({
        baseUrl: 'https://example.com',
        tokenResolver: async () => 'token',
        encryptionKey: 'k'.repeat(32),
        ...config,
      });
      const agent = new Agent({ id: 'agent-1', name: 'Helper', instructions: 'Helps', model: 'openai/gpt-4o' });
      const mastra =
        owner === 'agent'
          ? new Mastra({ storage: store, agents: { agent }, logger: false })
          : new Mastra({
              storage: store,
              agentControllers: {
                ctrl: new AgentController({
                  id: 'ctrl-1',
                  storage: store,
                  modes: [{ id: 'build', agent, defaultModelId: 'openai/gpt-4o' }],
                  defaultModeId: 'build',
                }),
              },
              logger: false,
            });
      provider.__attach(mastra);
      return { provider, mastra };
    };
    // One worker installs the app; the worker under test restores it on boot.
    const { provider, mastra: installMastra } = worker();

    const connected =
      owner === 'agent' ? await provider.connect('agent-1') : await provider.connect({ id: 'ctrl-1', name: 'Ctrl' });
    if (connected.type !== 'oauth') throw new Error(`expected an OAuth connect, got ${connected.type}`);
    const route = provider.getRoutes().find(r => r.path === '/slack/oauth/callback')!;
    const handler = await route.createHandler!({ mastra: installMastra });
    // SAFETY: the OAuth callback only reads req.url, json and redirect, which this stub provides.
    const oauth = await handler({
      req: { url: `https://example.com/slack/oauth/callback?code=code-1&state=${connected.installationId}` },
      json: (body: Record<string, string>, status?: number) => Response.json(body, { status }),
      redirect: (location: string) => new Response(null, { status: 302, headers: { location } }),
    } as never);
    expect(oauth.status).toBe(302);

    // Restoring the installation is what builds the owner's channels with the Slack adapter.
    const { provider: serving, mastra } = worker(options);
    await serving.initialize();
    const channels =
      owner === 'agent'
        ? mastra.getAgentById('agent-1').getChannels()
        : mastra.getAgentControllerById('ctrl-1').getChannels();
    if (!channels?.adapters.slack) throw new Error(`expected SlackProvider to attach a Slack adapter to the ${owner}`);

    // Slack's Web API is an unrunnable edge: skip the best-effort sender profile lookup.
    vi.spyOn(channels.adapters.slack as { getUser: () => Promise<null> }, 'getUser').mockResolvedValue(null);

    if (owner === 'controller') {
      // The controller session run (and its model) is the unrunnable edge; the thread is stored before dispatch.
      vi.spyOn(channels as any, 'dispatchInboundMessage').mockResolvedValue(undefined);
      return { mastra, channels };
    }
    const agent = mastra.getAgentById('agent-1');
    // The model is the unrunnable edge: accept the message without calling a provider.
    vi.spyOn(agent, 'sendMessage').mockReturnValue({
      accepted: Promise.resolve({ action: 'deliver', runId: 'run-1' }),
    } as never);
    vi.spyOn(agent, 'subscribeToThread').mockResolvedValue({
      stream: (async function* () {})(),
      activeRunId: () => null,
      abort: () => false,
      unsubscribe: vi.fn(),
    } as never);

    return { mastra, channels };
  }

  /** Delivers one Slack DM through the agent's channels, as the webhook handler does. */
  async function receiveSlackMessage(channels: NonNullable<ReturnType<Agent['getChannels']>>, mastra: Mastra) {
    const thread = {
      id: 'slack:D1:1700000000.000100',
      channelId: 'slack:D1',
      isDM: true,
      adapter: channels.adapters.slack,
      isSubscribed: vi.fn().mockResolvedValue(true),
      subscribe: vi.fn().mockResolvedValue(undefined),
      mentionUser: vi.fn((userId: string) => `<@${userId}>`),
      messages: (async function* () {})(),
    };
    const message = {
      id: '1700000000.000100',
      text: 'hi',
      author: { userId: 'U-SLACK-42', userName: 'ada', fullName: 'Ada Lovelace' },
      attachments: [],
    };
    // processChatMessage is the per-message entry the Slack webhook dispatch reaches after the adapter parses the event.
    await (channels as any).processChatMessage(thread, message, mastra, new RequestContext());
    const memory = (await mastra.getStorage()!.getStore('memory'))!;
    const { threads } = await memory.listThreads({ perPage: 10 });
    return threads;
  }

  it('stores new Slack threads under the ids the provider resolvers return', async () => {
    const resolveResourceId = vi.fn(async ({ message }: { message: { author: { userId: string } } }) => {
      return `app-user-for-${message.author.userId}`;
    });
    const resolveThreadId = vi.fn(async ({ resourceId }: { resourceId: string }) => `${resourceId}:slack-dm`);
    const { mastra, channels } = await installedOwner('agent', { resolveResourceId, resolveThreadId });

    const threads = await receiveSlackMessage(channels, mastra);

    expect(resolveResourceId).toHaveBeenCalledWith(
      expect.objectContaining({ platform: 'slack', defaultResourceId: 'slack:U-SLACK-42' }),
    );
    expect(threads).toEqual([
      expect.objectContaining({ id: 'app-user-for-U-SLACK-42:slack-dm', resourceId: 'app-user-for-U-SLACK-42' }),
    ]);
  });

  it('routes inbound messages through the provider dispatchAgent hook', async () => {
    const pinned = new Agent({ id: 'agent-evented', name: 'Helper', instructions: 'Helps', model: 'openai/gpt-4o' });
    const sendMessage = vi.spyOn(pinned, 'sendMessage').mockReturnValue({
      accepted: Promise.resolve({ action: 'deliver', runId: 'run-2' }),
    } as never);
    const dispatchAgent = vi.fn(async () => pinned);
    const { mastra, channels } = await installedOwner('agent', { dispatchAgent });

    const threads = await receiveSlackMessage(channels, mastra);

    expect(dispatchAgent).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: threads[0]!.id, resourceId: 'slack:U-SLACK-42' }),
    );
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(mastra.getAgentById('agent-1').sendMessage).not.toHaveBeenCalled();
  });

  it('keeps the slack:<user id> owner when no resolver is configured', async () => {
    const { mastra, channels } = await installedOwner('agent');

    const threads = await receiveSlackMessage(channels, mastra);

    expect(threads).toEqual([expect.objectContaining({ resourceId: 'slack:U-SLACK-42' })]);
  });

  it('stores new Slack threads for a connected agent controller under the ids the provider resolvers return', async () => {
    const resolveResourceId = vi.fn(async ({ message }: { message: { author: { userId: string } } }) => {
      return `app-user-for-${message.author.userId}`;
    });
    const resolveThreadId = vi.fn(async ({ resourceId }: { resourceId: string }) => `${resourceId}:slack-dm`);
    const { mastra, channels } = await installedOwner('controller', { resolveResourceId, resolveThreadId });

    const threads = await receiveSlackMessage(channels, mastra);

    expect(threads).toEqual([
      expect.objectContaining({ id: 'app-user-for-U-SLACK-42:slack-dm', resourceId: 'app-user-for-U-SLACK-42' }),
    ]);
  });

  it('keeps the channel-thread owner for a connected agent controller when no resolver is configured', async () => {
    const { mastra, channels } = await installedOwner('controller');

    const threads = await receiveSlackMessage(channels, mastra);

    expect(threads).toEqual([expect.objectContaining({ resourceId: 'channel:slack:D1:1700000000.000100' })]);
  });
});

describe('resolveResourceId', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('gives a thread a Slack DM starts the memory owner the hook picks', async () => {
    // The adapter calls the Slack Web API over its own HTTP client: answer every method locally.
    const slackApi = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, ts: '200.1', channel: 'D1', user: { id: 'U_ASKER', name: 'asker' } }));
    });
    await new Promise<void>(resolve => slackApi.listen(0, '127.0.0.1', resolve));
    // SAFETY: a server listening on a TCP port reports an AddressInfo.
    const { port } = slackApi.address() as AddressInfo;
    vi.stubEnv('SLACK_API_URL', `http://127.0.0.1:${port}/api/`);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        throw new Error(`Unexpected fetch: ${String(input)}`);
      }),
    );

    try {
      const store = new InMemoryStore();
      await store.getStore('channels').then(channels =>
        channels!.saveInstallation({
          id: 'inst-1',
          platform: 'slack',
          agentId: 'agent-1',
          status: 'active',
          webhookId: 'hook-1',
          data: {
            appId: 'A1',
            clientId: 'client-id',
            clientSecret: 'client-secret',
            signingSecret: 'signing-secret',
            teamId: 'T1',
            botToken: 'xoxb-1',
            botUserId: 'U_BOT',
          },
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      );
      const resolveResourceId = vi.fn(
        async ({ message }: ResolveResourceIdContext) => `mastra-user-of:${message.author.userId}`,
      );
      const provider = new SlackProvider({ baseUrl: 'https://example.com', resolveResourceId });
      const agent = new Agent({
        id: 'agent-1',
        name: 'Helper',
        instructions: 'Helps',
        model: createMockModel({ mockText: 'Hi' }),
      });
      const mastra = new Mastra({ storage: store, agents: { agent }, logger: false });
      provider.__attach(mastra);

      const body = JSON.stringify({
        type: 'event_callback',
        team_id: 'T1',
        api_app_id: 'A1',
        event_id: 'Ev-1',
        event_time: 1,
        event: { type: 'message', channel_type: 'im', user: 'U_ASKER', text: 'hello', channel: 'D1', ts: '100.1' },
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = `v0=${createHmac('sha256', 'signing-secret').update(`v0:${timestamp}:${body}`).digest('hex')}`;
      const headers = new Headers({
        'content-type': 'application/json',
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': signature,
      });
      const route = provider.getRoutes().find(r => r.path === '/slack/events/:webhookId')!;
      const handler = await route.createHandler!({ mastra });
      // SAFETY: the events handler only reads the req members this stub provides.
      const response = await handler({
        req: {
          url: 'https://example.com/slack/events/hook-1',
          method: 'POST',
          param: () => 'hook-1',
          text: async () => body,
          header: (name: string) => headers.get(name) ?? undefined,
          raw: { headers },
        },
        json: (payload: Record<string, string>, status?: number) => Response.json(payload, { status }),
      } as never);
      expect(response.status).toBe(200);

      const memory = (await store.getStore('memory'))!;
      await vi.waitFor(async () =>
        expect((await memory.listThreads({ perPage: false })).threads.map(t => t.resourceId)).toEqual([
          'mastra-user-of:U_ASKER',
        ]),
      );
      expect(resolveResourceId).toHaveBeenCalledOnce();
      expect(resolveResourceId).toHaveBeenCalledWith(
        expect.objectContaining({ platform: 'slack', defaultResourceId: 'slack:U_ASKER' }),
      );
    } finally {
      await new Promise(resolve => slackApi.close(resolve));
    }
  });
});

describe('SlackProvider — dispatchAgent on a core without support', () => {
  afterEach(() => {
    coreFeatures.add('channel-dispatch-agent');
  });

  it('throws instead of letting the core ignore the hook', () => {
    coreFeatures.delete('channel-dispatch-agent');
    expect(() => new SlackProvider({ dispatchAgent: () => undefined })).toThrow(
      'dispatchAgent requires a newer @mastra/core',
    );
  });

  it('constructs when the core supports the hook, or when the hook is not set', () => {
    expect(() => new SlackProvider({ dispatchAgent: () => undefined })).not.toThrow();
    coreFeatures.delete('channel-dispatch-agent');
    expect(() => new SlackProvider({})).not.toThrow();
  });
});
