import type { Mastra } from '@mastra/core';
import { RequestContext } from '@mastra/core/request-context';
import { describe, it, expect, beforeEach, vi } from 'vitest';

import { MASTRA_RESOURCE_ID_KEY, MASTRA_USER_KEY, MASTRA_USER_PERMISSIONS_KEY } from '../constants';
import { HTTPException } from '../http-exception';
import type { ServerContext } from '../server-adapter';

import {
  CONNECT_CHANNEL_ROUTE,
  DISCONNECT_CHANNEL_ROUTE,
  LIST_CHANNEL_INSTALLATIONS_ROUTE,
  RECONCILE_CHANNEL_ROUTE,
} from './channels';

// =============================================================================
// Mock helpers
// =============================================================================

interface MockStoredAgent {
  id: string;
  authorId?: string | null;
  visibility?: 'private' | 'public';
}

function createMockAgentsStore(agents: Map<string, MockStoredAgent>) {
  return {
    getById: vi.fn().mockImplementation(async (id: string) => agents.get(id) ?? null),
  };
}

function createMockStorage(agentsStore: ReturnType<typeof createMockAgentsStore> | null) {
  return {
    getStore: vi.fn().mockImplementation(async (name: string) => (name === 'agents' ? agentsStore : null)),
  };
}

interface SlackChannelMock {
  id: 'slack';
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  reconcileInstallation?: ReturnType<typeof vi.fn>;
}

function createSlackChannel(): SlackChannelMock {
  return {
    id: 'slack',
    connect: vi
      .fn()
      .mockResolvedValue({ type: 'oauth', authorizationUrl: 'https://slack.example/auth', installationId: 'inst-1' }),
    disconnect: vi.fn().mockResolvedValue(undefined),
  };
}

function createMockMastra(options: {
  storage?: ReturnType<typeof createMockStorage> | null;
  channels?: Record<string, SlackChannelMock>;
  /** When set, the mock exposes `resolveChannels()` like a resolver-configured Mastra. */
  resolveChannels?: ReturnType<typeof vi.fn>;
  registeredAgentIds?: string[];
  registeredGroupIds?: string[];
}) {
  const registered = new Set(options.registeredAgentIds ?? []);
  const groups = new Set(options.registeredGroupIds ?? []);
  return {
    getStorage: vi.fn().mockReturnValue(options.storage ?? null),
    channels: options.channels ?? {},
    ...(options.resolveChannels ? { resolveChannels: options.resolveChannels } : {}),
    getAgentById: vi.fn().mockImplementation((id: string) => (registered.has(id) ? { id } : undefined)),
    getGroup: vi.fn().mockImplementation((id: string) => {
      if (!groups.has(id)) throw new Error(`Unknown group: ${id}`);
      return { id };
    }),
  };
}

function createContext(mastra: ReturnType<typeof createMockMastra>): ServerContext {
  return {
    mastra: mastra as unknown as Mastra,
    requestContext: new RequestContext(),
    abortSignal: new AbortController().signal,
  };
}

function asAuthenticatedUser(ctx: ServerContext, userId: string, permissions: string[] = []): ServerContext {
  ctx.requestContext.set(MASTRA_USER_KEY, { id: userId });
  ctx.requestContext.set(MASTRA_RESOURCE_ID_KEY, userId);
  if (permissions.length > 0) {
    ctx.requestContext.set(MASTRA_USER_PERMISSIONS_KEY, permissions);
  }
  return ctx;
}

// =============================================================================
// Tests
// =============================================================================

describe('Channel Handlers RBAC', () => {
  let storedAgents: Map<string, MockStoredAgent>;
  let agentsStore: ReturnType<typeof createMockAgentsStore>;
  let storage: ReturnType<typeof createMockStorage>;
  let slackChannel: SlackChannelMock;
  let mastra: ReturnType<typeof createMockMastra>;

  beforeEach(() => {
    storedAgents = new Map();
    storedAgents.set('agent-owned-by-alice', { id: 'agent-owned-by-alice', authorId: 'alice' });
    storedAgents.set('agent-public-by-alice', {
      id: 'agent-public-by-alice',
      authorId: 'alice',
      visibility: 'public',
    });
    storedAgents.set('agent-legacy-unowned', { id: 'agent-legacy-unowned', authorId: null });

    agentsStore = createMockAgentsStore(storedAgents);
    storage = createMockStorage(agentsStore);
    slackChannel = createSlackChannel();
    mastra = createMockMastra({
      storage,
      channels: { slack: slackChannel },
      registeredAgentIds: [
        'agent-owned-by-alice',
        'agent-public-by-alice',
        'agent-legacy-unowned',
        'code-defined-agent',
      ],
      registeredGroupIds: ['launchTeam'],
    });
  });

  describe('CONNECT_CHANNEL_ROUTE', () => {
    it('lets a caller connect a registered group', async () => {
      const ctx = asAuthenticatedUser(createContext(mastra), 'alice');

      await CONNECT_CHANNEL_ROUTE.handler({ ...ctx, platform: 'slack', agentId: 'launchTeam', options: undefined });

      expect(slackChannel.connect).toHaveBeenCalledWith('launchTeam', undefined);
    });

    it('lets the owner connect their agent', async () => {
      const ctx = asAuthenticatedUser(createContext(mastra), 'alice');

      const result = await CONNECT_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId: 'agent-owned-by-alice',
        options: undefined,
      });

      expect(slackChannel.connect).toHaveBeenCalledWith('agent-owned-by-alice', undefined);
      expect(result).toMatchObject({ type: 'oauth', installationId: 'inst-1' });
    });

    it.each([
      ['rejects a non-owner attempting to connect a private agent (404)', 'mallory', 'agent-owned-by-alice'],
      ['returns 404 when the agent does not exist in the runtime registry', 'alice', 'no-such-agent'],
    ] as const)('%s', async (_title, input, agentId) => {
      const ctx = asAuthenticatedUser(createContext(mastra), input);

      const error = await CONNECT_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId,
        options: undefined,
      }).catch(e => e);

      expect(error).toBeInstanceOf(HTTPException);
      expect(error.status).toBe(404);
      expect(slackChannel.connect).not.toHaveBeenCalled();
    });

    it('rejects a non-owner even when the agent is marked public (write requires ownership)', async () => {
      const ctx = asAuthenticatedUser(createContext(mastra), 'mallory');

      await expect(
        CONNECT_CHANNEL_ROUTE.handler({
          ...ctx,
          platform: 'slack',
          agentId: 'agent-public-by-alice',
          options: undefined,
        }),
      ).rejects.toMatchObject({ status: 404 });

      expect(slackChannel.connect).not.toHaveBeenCalled();
    });

    it.each([
      ['allows a caller with agents:* admin bypass to connect any agent', 'admin', 'agents:*'],
      ['allows a caller with a scoped agents:edit:<id> permission', 'mallory', 'agents:edit:agent-owned-by-alice'],
    ] as const)('%s', async (_title, input, value) => {
      const ctx = asAuthenticatedUser(createContext(mastra), input, [value]);

      await CONNECT_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId: 'agent-owned-by-alice',
        options: undefined,
      });

      expect(slackChannel.connect).toHaveBeenCalledWith('agent-owned-by-alice', undefined);
    });

    it.each([
      [
        'treats legacy unowned stored agents as writable by any authenticated caller',
        'mallory',
        'agent-legacy-unowned',
      ],
      [
        'allows connecting a code-defined agent (no stored record) for any authenticated caller',
        'anyone',
        'code-defined-agent',
      ],
    ] as const)('%s', async (_title, input, agentId) => {
      const ctx = asAuthenticatedUser(createContext(mastra), input);

      await CONNECT_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId,
        options: undefined,
      });

      expect(slackChannel.connect).toHaveBeenCalledWith(agentId, undefined);
    });

    it('skips ownership enforcement when auth is not configured (no user on context)', async () => {
      const ctx = createContext(mastra); // no MASTRA_USER_KEY / MASTRA_RESOURCE_ID_KEY

      await CONNECT_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId: 'agent-owned-by-alice',
        options: undefined,
      });

      expect(slackChannel.connect).toHaveBeenCalledWith('agent-owned-by-alice', undefined);
    });

    it('still works when storage is not configured', async () => {
      const mastraNoStorage = createMockMastra({
        storage: null,
        channels: { slack: slackChannel },
        registeredAgentIds: ['agent-owned-by-alice'],
      });
      const ctx = asAuthenticatedUser(createContext(mastraNoStorage), 'mallory');

      await CONNECT_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId: 'agent-owned-by-alice',
        options: undefined,
      });

      expect(slackChannel.connect).toHaveBeenCalledWith('agent-owned-by-alice', undefined);
    });
  });

  describe('RECONCILE_CHANNEL_ROUTE', () => {
    const installation = { id: 'inst-1', platform: 'slack', agentId: 'agent-owned-by-alice', status: 'active' };

    beforeEach(() => {
      slackChannel.reconcileInstallation = vi.fn().mockResolvedValue(installation);
    });

    it('lets the owner reconcile their agent and returns the fresh installation', async () => {
      const ctx = asAuthenticatedUser(createContext(mastra), 'alice');

      const result = await RECONCILE_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId: 'agent-owned-by-alice',
      });

      expect(slackChannel.reconcileInstallation).toHaveBeenCalledWith('agent-owned-by-alice');
      expect(result).toEqual(installation);
    });

    it.each([
      ['rejects a non-owner attempting to reconcile a private agent (404)', 'mallory', 'agent-owned-by-alice'],
      ['returns 404 when the agent does not exist in the runtime registry', 'alice', 'no-such-agent'],
    ] as const)('%s', async (_title, input, agentId) => {
      const ctx = asAuthenticatedUser(createContext(mastra), input);

      const error = await RECONCILE_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId,
      }).catch(e => e);

      expect(error).toBeInstanceOf(HTTPException);
      expect(error.status).toBe(404);
      expect(slackChannel.reconcileInstallation).not.toHaveBeenCalled();
    });

    it('returns null when the platform does not implement reconciliation', async () => {
      delete slackChannel.reconcileInstallation;
      const ctx = asAuthenticatedUser(createContext(mastra), 'alice');

      const result = await RECONCILE_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId: 'agent-owned-by-alice',
      });

      expect(result).toBeNull();
    });

    it('allows a caller with a scoped agents:edit:<id> permission', async () => {
      const ctx = asAuthenticatedUser(createContext(mastra), 'mallory', ['agents:edit:agent-owned-by-alice']);

      await RECONCILE_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId: 'agent-owned-by-alice',
      });

      expect(slackChannel.reconcileInstallation).toHaveBeenCalledWith('agent-owned-by-alice');
    });
  });

  describe('DISCONNECT_CHANNEL_ROUTE', () => {
    it('lets the owner disconnect their agent', async () => {
      const ctx = asAuthenticatedUser(createContext(mastra), 'alice');

      const result = await DISCONNECT_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId: 'agent-owned-by-alice',
      });

      expect(slackChannel.disconnect).toHaveBeenCalledWith('agent-owned-by-alice');
      expect(result).toEqual({ success: true });
    });

    it.each([
      ['rejects a non-owner attempting to disconnect a private agent (404)', 'agent-owned-by-alice'],
      ['rejects a non-owner even when the agent is marked public', 'agent-public-by-alice'],
    ] as const)('%s', async (_title, agentId) => {
      const ctx = asAuthenticatedUser(createContext(mastra), 'mallory');

      await expect(
        DISCONNECT_CHANNEL_ROUTE.handler({
          ...ctx,
          platform: 'slack',
          agentId,
        }),
      ).rejects.toMatchObject({ status: 404 });

      expect(slackChannel.disconnect).not.toHaveBeenCalled();
    });

    it.each([
      ['allows a caller with agents admin bypass to disconnect any agent', 'admin', 'agents:admin'],
      ['allows a caller with a scoped agents:edit:<id> permission', 'mallory', 'agents:edit:agent-owned-by-alice'],
    ] as const)('%s', async (_title, input, value) => {
      const ctx = asAuthenticatedUser(createContext(mastra), input, [value]);

      await DISCONNECT_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId: 'agent-owned-by-alice',
      });

      expect(slackChannel.disconnect).toHaveBeenCalledWith('agent-owned-by-alice');
    });

    it.each([
      [
        'treats legacy unowned stored agents as writable by any authenticated caller',
        'mallory',
        'agent-legacy-unowned',
      ],
      [
        'allows disconnecting a code-defined agent (no stored record) for any authenticated caller',
        'anyone',
        'code-defined-agent',
      ],
    ] as const)('%s', async (_title, input, agentId) => {
      const ctx = asAuthenticatedUser(createContext(mastra), input);

      await DISCONNECT_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId,
      });

      expect(slackChannel.disconnect).toHaveBeenCalledWith(agentId);
    });

    it('skips ownership enforcement when auth is not configured (no user on context)', async () => {
      const ctx = createContext(mastra);

      await DISCONNECT_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId: 'agent-owned-by-alice',
      });

      expect(slackChannel.disconnect).toHaveBeenCalledWith('agent-owned-by-alice');
    });

    it('still works when storage is not configured', async () => {
      const mastraNoStorage = createMockMastra({
        storage: null,
        channels: { slack: slackChannel },
        registeredAgentIds: ['agent-owned-by-alice'],
      });
      const ctx = asAuthenticatedUser(createContext(mastraNoStorage), 'mallory');

      await DISCONNECT_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId: 'agent-owned-by-alice',
      });

      expect(slackChannel.disconnect).toHaveBeenCalledWith('agent-owned-by-alice');
    });

    it.each([
      ['allows orphan disconnect for a caller with channels:write', 'alice', 'channels:write'],
      ['allows orphan disconnect for a caller with channels:* admin bypass', 'admin', 'channels:*'],
    ] as const)('%s', async (_title, input, value) => {
      const ctx = asAuthenticatedUser(createContext(mastra), input, [value]);

      const result = await DISCONNECT_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId: 'no-such-agent',
      });

      expect(result).toEqual({ success: true });
      expect(slackChannel.disconnect).toHaveBeenCalledWith('no-such-agent');
    });

    it('rejects orphan disconnect for a caller without channels:write', async () => {
      const ctx = asAuthenticatedUser(createContext(mastra), 'mallory', ['agents:read']);

      const error = await DISCONNECT_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId: 'no-such-agent',
      }).catch(e => e);

      expect(error).toBeInstanceOf(HTTPException);
      expect(error.status).toBe(404);
      expect(slackChannel.disconnect).not.toHaveBeenCalled();
    });

    it('allows orphan disconnect when auth is not configured', async () => {
      const ctx = createContext(mastra);

      const result = await DISCONNECT_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId: 'no-such-agent',
      });

      expect(result).toEqual({ success: true });
      expect(slackChannel.disconnect).toHaveBeenCalledWith('no-such-agent');
    });

    it('does not call channel.disconnect when ownership check rejects (no leaked side effects)', async () => {
      const ctx = asAuthenticatedUser(createContext(mastra), 'mallory');

      await DISCONNECT_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId: 'agent-owned-by-alice',
      }).catch(() => {});

      expect(slackChannel.disconnect).not.toHaveBeenCalled();
    });
  });

  describe('channels resolver support', () => {
    it('prefers resolveChannels() over the static snapshot, picking up post-boot connections', async () => {
      // Snapshot is empty — the provider exists only via the resolver, as it
      // would when a platform connection was added after boot.
      const resolveChannels = vi.fn().mockResolvedValue({ slack: slackChannel });
      const mastraWithResolver = createMockMastra({
        storage,
        channels: {},
        resolveChannels,
        registeredAgentIds: ['agent-owned-by-alice'],
      });
      const ctx = asAuthenticatedUser(createContext(mastraWithResolver), 'alice');

      const result = await CONNECT_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId: 'agent-owned-by-alice',
        options: undefined,
      });

      expect(resolveChannels).toHaveBeenCalled();
      expect(slackChannel.connect).toHaveBeenCalledWith('agent-owned-by-alice', undefined);
      expect(result).toMatchObject({ type: 'oauth', installationId: 'inst-1' });
    });

    it('404s with the resolver-provided channel list when the platform is unknown', async () => {
      const resolveChannels = vi.fn().mockResolvedValue({ slack: slackChannel });
      const mastraWithResolver = createMockMastra({
        storage,
        channels: {},
        resolveChannels,
        registeredAgentIds: ['agent-owned-by-alice'],
      });
      const ctx = asAuthenticatedUser(createContext(mastraWithResolver), 'alice');

      const error = await CONNECT_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'telegram',
        agentId: 'agent-owned-by-alice',
        options: undefined,
      }).catch(e => e);

      expect(error).toBeInstanceOf(HTTPException);
      expect(error.status).toBe(404);
      expect(error.message).toContain('slack');
    });

    it('falls back to the static snapshot when resolveChannels is absent (older core)', async () => {
      // All other tests in this file exercise the fallback implicitly; this
      // one pins it as intended behavior.
      const ctx = asAuthenticatedUser(createContext(mastra), 'alice');

      await CONNECT_CHANNEL_ROUTE.handler({
        ...ctx,
        platform: 'slack',
        agentId: 'agent-owned-by-alice',
        options: undefined,
      });

      expect(slackChannel.connect).toHaveBeenCalledWith('agent-owned-by-alice', undefined);
    });
  });
});

describe('LIST_CHANNEL_INSTALLATIONS_ROUTE', () => {
  const installations = [
    { id: 'inst-1', platform: 'slack', agentId: 'agent-1', status: 'active' as const, displayName: 'Acme HQ' },
  ];

  function channelWithStorageRead() {
    return {
      ...createSlackChannel(),
      initialize: vi.fn().mockResolvedValue(undefined),
      listInstallations: vi.fn().mockResolvedValue([]),
      listInstallationsFromStorage: vi.fn().mockResolvedValue(installations),
    };
  }

  it('lists through the storage-only read without initializing the provider', async () => {
    const storage = createMockStorage(null);
    const channel = channelWithStorageRead();
    const mastra = createMockMastra({ storage, channels: { slack: channel } });

    const result = await LIST_CHANNEL_INSTALLATIONS_ROUTE.handler({
      ...createContext(mastra),
      platform: 'slack',
    });

    expect(result).toEqual(installations);
    expect(channel.listInstallationsFromStorage).toHaveBeenCalledWith(storage);
    expect(channel.listInstallations).not.toHaveBeenCalled();
    expect(channel.initialize).not.toHaveBeenCalled();
  });

  it('falls back to listInstallations for a provider without the storage read', async () => {
    const storage = createMockStorage(null);
    const channel = { ...createSlackChannel(), listInstallations: vi.fn().mockResolvedValue(installations) };
    const mastra = createMockMastra({ storage, channels: { slack: channel } });

    const result = await LIST_CHANNEL_INSTALLATIONS_ROUTE.handler({ ...createContext(mastra), platform: 'slack' });

    expect(result).toEqual(installations);
    expect(channel.listInstallations).toHaveBeenCalled();
  });

  it('falls back to listInstallations when Mastra has no storage', async () => {
    const channel = channelWithStorageRead();
    const mastra = createMockMastra({ storage: null, channels: { slack: channel } });

    const result = await LIST_CHANNEL_INSTALLATIONS_ROUTE.handler({ ...createContext(mastra), platform: 'slack' });

    expect(result).toEqual([]);
    expect(channel.listInstallations).toHaveBeenCalled();
    expect(channel.listInstallationsFromStorage).not.toHaveBeenCalled();
  });

  it('falls back to listInstallations when the Mastra exposes no getStorage at all', async () => {
    const channel = channelWithStorageRead();
    const mastra = { channels: { slack: channel }, getAgentById: vi.fn() };

    const result = await LIST_CHANNEL_INSTALLATIONS_ROUTE.handler({
      mastra: mastra as unknown as Mastra,
      requestContext: new RequestContext(),
      abortSignal: new AbortController().signal,
      platform: 'slack',
    });

    expect(result).toEqual([]);
    expect(channel.listInstallations).toHaveBeenCalled();
    expect(channel.listInstallationsFromStorage).not.toHaveBeenCalled();
  });
});
