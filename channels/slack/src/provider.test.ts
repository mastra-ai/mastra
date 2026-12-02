import crypto from 'node:crypto';
import { Agent } from '@mastra/core/agent';
import type { AgentChannels } from '@mastra/core/channels';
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

describe('agentView opt-in', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const legacyHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        name: 'Helper',
        description: 'Helps',
        slashCommands: undefined,
        baseUrl: 'https://example.com',
      }),
    )
    .digest('hex')
    .slice(0, 16);

  const customizedLegacyManifest = {
    display_information: { name: 'Helper', description: 'Helps', background_color: '#123456' },
    features: {
      app_home: { home_tab_enabled: true, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      bot_user: { display_name: 'Helper', always_online: true },
      assistant_view: {
        assistant_description: 'Helps',
        suggested_prompts: [{ title: 'Status', message: 'What is the status?' }],
      },
    },
    oauth_config: {
      redirect_urls: ['https://old.example.com/slack/oauth/callback'],
      scopes: { bot: ['chat:write', 'channels:join'] },
    },
    settings: {
      event_subscriptions: {
        request_url: 'https://old.example.com/slack/events/hook-1',
        bot_events: ['app_mention', 'reaction_added'],
      },
      interactivity: { is_enabled: true, request_url: 'https://old.example.com/slack/events/hook-1' },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  };

  async function bootInstalledProvider({
    agentView,
    configHash = legacyHash,
    exportError,
  }: {
    agentView?: boolean;
    configHash?: string;
    exportError?: Error;
  } = {}) {
    const updateApp = vi.spyOn(SlackManifestClient.prototype, 'updateApp').mockResolvedValue(undefined as never);
    const exportManifest = vi.spyOn(SlackManifestClient.prototype, 'exportManifest');
    if (exportError) exportManifest.mockRejectedValue(exportError);
    else exportManifest.mockResolvedValue(structuredClone(customizedLegacyManifest) as never);

    let capturedChannels: AgentChannels | undefined;
    const store = new InMemoryStore();
    const channels = (await store.getStore('channels'))!;
    const provider = new SlackProvider({
      baseUrl: 'https://example.com',
      token: 'xoxe-config',
      refreshToken: 'xoxe-refresh',
      ...(agentView !== undefined ? { agentView } : {}),
    });

    await channels.saveInstallation({
      id: 'install-1',
      platform: 'slack',
      agentId: 'agent-1',
      status: 'active',
      webhookId: 'hook-1',
      configHash,
      data: {
        appId: 'A1',
        clientId: 'client-id',
        clientSecret: 'client-secret',
        signingSecret: 'signing-secret',
        teamId: 'T1',
        botToken: 'xoxb-test',
        botUserId: 'U-bot',
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    provider.__attach({
      getStorage: () => store,
      getLogger: () => undefined,
      getPubSub: () => undefined,
      getAgentById: () => ({
        name: 'Helper',
        getDescription: () => 'Helps',
        getChannels: () => capturedChannels,
        setChannels: (ch: AgentChannels) => {
          capturedChannels = ch;
        },
      }),
      getServer: () => undefined,
    } as unknown as Mastra);

    await provider.initialize();
    const adapterEntry = capturedChannels?.channelConfig?.adapters?.slack as
      | {
          adapter: {
            supportsTurnCancellation?: boolean;
            handleWebhook: (req: Request, opts?: unknown) => Promise<Response>;
          };
        }
      | { supportsTurnCancellation?: boolean; handleWebhook: (req: Request, opts?: unknown) => Promise<Response> }
      | undefined;
    const adapter = adapterEntry && 'adapter' in adapterEntry ? adapterEntry.adapter : adapterEntry;
    return { updateApp, exportManifest, channels, adapter };
  }

  it('keeps assistant_view as default without migrating existing apps on startup', async () => {
    const { updateApp, exportManifest, adapter } = await bootInstalledProvider();

    expect(exportManifest).not.toHaveBeenCalled();
    expect(updateApp).not.toHaveBeenCalled();
    expect(adapter?.supportsTurnCancellation).toBe(false);
  });

  it('mints agent_view manifests on connect when agentView is true', async () => {
    const createApp = vi.spyOn(SlackManifestClient.prototype, 'createApp').mockResolvedValue({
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
      agentView: true,
    });
    provider.__attach({
      getStorage: () => store,
      getAgentById: () => ({ name: 'Helper', getDescription: () => 'Helps' }),
    } as unknown as Mastra);

    await provider.connect({ id: 'agent-1', name: 'Helper', description: 'Helps' });

    const manifest = createApp.mock.calls[0]![0] as {
      features?: { agent_view?: { agent_description: string }; assistant_view?: unknown };
    };
    expect(manifest.features?.agent_view).toEqual({ agent_description: 'Helps' });
    expect(manifest.features?.assistant_view).toBeUndefined();
  });

  it('keeps only the overridden view feature when connect({ manifest }) adds the other view', async () => {
    const createApp = vi.spyOn(SlackManifestClient.prototype, 'createApp').mockResolvedValue({
      appId: 'A1',
      clientId: 'C1',
      clientSecret: 'CS1',
      signingSecret: 'SS1',
      verificationToken: 'VT1',
    });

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
      manifest: m => ({
        ...m,
        features: {
          ...m.features,
          agent_view: { agent_description: 'Custom agent' },
        },
      }),
    });

    const manifest = createApp.mock.calls[0]![0] as {
      features?: { agent_view?: { agent_description: string }; assistant_view?: unknown };
    };
    expect(manifest.features?.agent_view).toEqual({ agent_description: 'Custom agent' });
    expect(manifest.features?.assistant_view).toBeUndefined();
  });

  it('migrates an existing assistant_view app to agent_view when agentView is enabled while preserving customizations', async () => {
    const { updateApp, channels, adapter } = await bootInstalledProvider({ agentView: true });

    expect(adapter?.supportsTurnCancellation).toBe(true);
    expect(updateApp).toHaveBeenCalledTimes(1);
    const [appId, manifest] = updateApp.mock.calls[0]!;
    expect(appId).toBe('A1');
    expect(manifest.features?.agent_view).toEqual({
      agent_description: 'Helps',
      suggested_prompts: [{ title: 'Status', message: 'What is the status?' }],
    });
    expect(manifest.features?.assistant_view).toBeUndefined();
    expect(manifest.display_information.background_color).toBe('#123456');
    expect(manifest.features?.app_home?.home_tab_enabled).toBe(true);
    expect(manifest.oauth_config?.scopes?.bot).toContain('channels:join');
    expect(manifest.settings?.event_subscriptions?.bot_events).toContain('reaction_added');

    const [stored] = (await channels.listInstallations('slack')) as Array<{ configHash?: string }>;
    expect(stored?.configHash).toBe(
      hashConfig({ slashCommands: undefined, agentView: true }, 'https://example.com', 'Helper', 'Helps'),
    );
  });

  it('keeps the installation when manifest export fails with no_permission', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { updateApp, channels } = await bootInstalledProvider({
      agentView: true,
      exportError: new Error('App manifest export failed: no_permission'),
    });

    expect(updateApp).not.toHaveBeenCalled();
    expect(await channels.listInstallations('slack')).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalled();
  });

  it('removes the stale installation when manifest export fails with invalid_app_id', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { updateApp, channels } = await bootInstalledProvider({
      agentView: true,
      exportError: new Error('App manifest export failed: invalid_app_id'),
    });

    expect(updateApp).not.toHaveBeenCalled();
    expect(await channels.listInstallations('slack')).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalled();
  });

  it('routes top-level DM messages with per-message threadTs when agentView is enabled', async () => {
    const { adapter } = await bootInstalledProvider({
      agentView: true,
      configHash: hashConfig({ slashCommands: undefined, agentView: true }, 'https://example.com', 'Helper', 'Helps'),
    });
    expect(adapter).toBeDefined();

    const receivedThreadIds: string[] = [];
    const slackAdapter = adapter as unknown as {
      chat: {
        getState: () => { isSubscribed: (id: string) => Promise<boolean> };
        processMessage: (_adapter: unknown, threadId: string) => Promise<void>;
      };
      applyConfiguredSessionTitle: () => Promise<void>;
      handleWebhook: (req: Request, opts?: { waitUntil?: (p: Promise<unknown>) => void }) => Promise<Response>;
    };
    slackAdapter.chat = {
      getState: () => ({ isSubscribed: async () => false }),
      processMessage: async (_a, threadId) => {
        receivedThreadIds.push(threadId);
      },
    };
    slackAdapter.applyConfiguredSessionTitle = async () => {};

    const body = JSON.stringify({
      type: 'event_callback',
      event: {
        type: 'message',
        channel: 'D12345',
        channel_type: 'im',
        user: 'U999',
        text: 'hello',
        ts: '1700000001.000100',
      },
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const sig = `v0=${crypto.createHmac('sha256', 'signing-secret').update(`v0:${timestamp}:${body}`).digest('hex')}`;

    const pending: Promise<unknown>[] = [];
    const res = await slackAdapter.handleWebhook(
      new Request('https://example.com/slack/events/hook-1', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-slack-request-timestamp': timestamp,
          'x-slack-signature': sig,
        },
        body,
      }),
      { waitUntil: p => pending.push(p) },
    );

    expect(res.status).toBe(200);
    await Promise.all(pending);
    expect(receivedThreadIds).toEqual(['slack:D12345:1700000001.000100']);
  });
});
