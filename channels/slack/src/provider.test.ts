import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { afterEach, describe, it, expect, vi } from 'vitest';

import { SlackManifestClient } from './client';
import { SlackProvider, stripTrailingSlash, resolveSlackAdapterConfig, hashConfig } from './provider';
import type { SlackConnectOptions } from './types';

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
        const image = form.get('image');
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
