import type { ExternalWorkItemSource } from '@internal/factory-contract';
import { AgentChannels, ChannelSessionRejectedError, NEW_CHANNEL_THREAD_KEY } from '@mastra/core/channels';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { Message } from 'chat';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { FACTORY_INTERACTIVE_KEY } from '../../../auth.js';
import { factoryProjectSettingsUserId } from '../../../storage/domains/projects/base.js';
import { createFactoryStorageForTests } from '../../../storage/test-utils.js';
import { FACTORY_SLACK_SENDER_KEY } from '../../../tools/scope.js';
import { ALERT_THREAD_CONTEXT_KEY } from '../../alerts/mention.js';

// Captures the tenant each prime saw: the stamp can be overwritten later in
// the gate, so asserting on the final request context alone isn't enough.
const primedUsers: unknown[] = [];
const prime = vi.fn(async (context: RequestContext) => {
  primedUsers.push(context.get('user'));
});
const primeTenant = vi.fn(async (_tenant: unknown) => undefined);
const providerDefault = vi.fn(
  async (_tenant: unknown, _current: string | undefined): Promise<string | undefined> => undefined,
);
const canUseModel = vi.fn(async () => true);
vi.mock('../../../routes/tenant-credentials.js', () => ({
  primeTenantCredentialsForRequestContext: (context: RequestContext) => prime(context),
  primeTenantCredentialsForTenant: (tenant: unknown) => primeTenant(tenant),
  resolveTenantProviderDefaultModel: (tenant: unknown, current: string | undefined) => providerDefault(tenant, current),
  tenantCanUseModel: () => canUseModel(),
}));

import type { IntegrationContext } from '../../base.js';
import * as gate from '../gate.js';
import { createChannelHandlers } from '../handlers.js';
import * as sessions from '../sessions.js';
import type { StartedSessions } from '../sessions.js';
import { REPLAY_MAX_AGE_MS, replayTurnedAwayMention, slackPlatform } from './slack.js';

const { createChannelThreadIdResolver } = sessions;

type StorageDep =
  'projects' | 'sourceControls' | 'modelDefaults' | 'modelCredentials' | 'voiceSettings' | 'memorySettings';
type SlackDep =
  | (StorageDep & keyof IntegrationContext['storage'])
  | 'accountLinks'
  | 'sourceControl'
  | 'workItems'
  | 'alertThreads'
  | 'adapterOptions';
/** The dependencies a test names, as mocks of any shape. A name the setup doesn't know fails to compile. */
type SlackDeps<T> = T & Record<Exclude<keyof T, SlackDep>, never>;

/** The shared channel code as Slack uses it, on just the storage a test names. */
function slackSetup<T extends object>(deps: SlackDeps<T>) {
  const { accountLinks, sourceControl, workItems, alertThreads, adapterOptions, ...storage } = deps as {
    [K in SlackDep]?: any;
  };
  const ctx = {
    storage: { ...storage, channelIdentity: accountLinks, sourceControlOwner: sourceControl },
    runtime: { workItems },
  } as unknown as IntegrationContext;
  return { ctx, platform: slackPlatform(ctx, alertThreads), adapter: adapterOptions ?? {} };
}

function createHandlers<T extends object>(deps: SlackDeps<T>) {
  const { ctx, platform, adapter } = slackSetup(deps);
  return createChannelHandlers(ctx, platform, adapter);
}
function createChannelResourceIdResolver<T extends object>(deps: SlackDeps<T>, started: StartedSessions) {
  const { ctx, platform } = slackSetup(deps);
  return sessions.createChannelResourceIdResolver(ctx, platform, started);
}
function createChannelSessionResolver<T extends object>(deps: SlackDeps<T>) {
  const { ctx, platform } = slackSetup(deps);
  return sessions.createChannelSessionResolver(ctx, platform);
}
function createChannelSessionStartHook<T extends object>(deps: SlackDeps<T>) {
  const { ctx, platform } = slackSetup(deps);
  return sessions.createChannelSessionStartHook(ctx, platform);
}
const resolveLinkedSender = ({
  accountLinks,
  ...sender
}: Parameters<typeof gate.resolveLinkedSender>[2] & { accountLinks?: unknown }) => {
  const { ctx, platform } = slackSetup({ accountLinks });
  return gate.resolveLinkedSender(ctx, platform, sender);
};
const resolveFactoryForLink = ({
  accountLinks,
  projects,
  ...link
}: Parameters<typeof gate.resolveFactoryForLink>[2] & { accountLinks: unknown; projects?: unknown }) => {
  const { ctx, platform } = slackSetup({ accountLinks, projects });
  return gate.resolveFactoryForLink(ctx, platform, link);
};

/**
 * The 4th argument core hands every channel handler. The handlers write the
 * resolved tenant onto `requestContext`, so tests that drive them must pass a
 * real one — a bare `{}` throws once the sender resolves as linked.
 */
function handlerCtx(mastra?: unknown) {
  return { mastra: mastra as any, requestContext: new RequestContext(), skipped: [] };
}

function chatOnlyMastra() {
  return {
    getStorage: () => ({
      getStore: vi.fn().mockResolvedValue({
        listThreads: vi.fn().mockResolvedValue({ threads: [{ id: 'thread-1', resourceId: 'channel:slack-thread-1' }] }),
      }),
    }),
  };
}

function makeThread({ isDM = false } = {}) {
  return {
    adapter: { name: 'slack', fetchMessage: vi.fn(), postEphemeral: vi.fn() },
    channelId: 'C-1',
    isDM,
    post: vi.fn().mockResolvedValue({ id: 'msg-1' }),
    postEphemeral: vi.fn().mockResolvedValue({ id: 'eph-1' }),
    startTyping: vi.fn().mockResolvedValue(undefined),
    mentionUser: (userId: string) => `<@${userId}>`,
  } as any;
}

function makeMessage(teamId?: string) {
  return {
    author: { userId: 'U-sender', userName: 'caleb' },
    text: 'hello bot',
    attachments: [],
    raw: teamId ? { team_id: teamId } : {},
  } as any;
}

function makeStore(link: { orgId?: string; userId: string } | null) {
  return { getAccountLink: vi.fn().mockResolvedValue(link) } as any;
}

const OLD_ENV = { ...process.env };
afterEach(() => {
  process.env = { ...OLD_ENV };
  vi.restoreAllMocks();
  prime.mockClear();
  primedUsers.length = 0;
});

describe('resolveLinkedSender', () => {
  it('is ungated (dispatch) when no account-link store is configured', async () => {
    const thread = makeThread();
    const result = await resolveLinkedSender({ thread, message: makeMessage('T-1') });
    expect(result).toEqual({ status: 'ungated' });
    expect(thread.post).not.toHaveBeenCalled();
  });

  it('resolves the tenant for a linked sender, no card posted', async () => {
    const thread = makeThread();
    const accountLinks = makeStore({ orgId: 'org-1', userId: 'user-1' });
    const result = await resolveLinkedSender({ thread, message: makeMessage('T-1'), accountLinks });
    expect(result.status).toBe('linked');
    // The resolved link is what the handler stamps onto the request context.
    expect(result).toMatchObject({ link: { orgId: 'org-1', userId: 'user-1' } });
    expect(accountLinks.getAccountLink).toHaveBeenCalledWith({
      platform: 'slack',
      externalTeamId: 'T-1',
      externalUserId: 'U-sender',
    });
    expect(thread.post).not.toHaveBeenCalled();
  });

  it('blocks the run and replies in the thread with a Connect card mentioning an unlinked sender', async () => {
    process.env.MASTRACODE_CHANNELS_PUBLIC_URL = 'https://mc.example.com';
    const thread = makeThread();
    const accountLinks = makeStore(null);

    const result = await resolveLinkedSender({ thread, message: makeMessage('T-1'), accountLinks });

    expect(result).toEqual({ status: 'blocked' });
    // A public thread reply, so the sender is notified and the rest of the
    // thread can see why the agent didn't answer.
    expect(thread.postEphemeral).not.toHaveBeenCalled();
    expect(thread.post).toHaveBeenCalledTimes(1);

    // The link carries NO identity: Slack proves the account during OIDC, so
    // a forwarded card can't bind the original sender to whoever clicks it.
    const card = thread.post.mock.calls[0][0];
    expect(JSON.stringify(card)).toContain('<@U-sender> Connect your Slack account');
    expect(JSON.stringify(card)).toContain('then mention me again.');
    const actions = card.children.find((c: any) => c.type === 'actions');
    const linkButton = actions.children.find((c: any) => c.type === 'link-button');
    expect(linkButton.url).toBe('https://mc.example.com/connect/slack');
  });

  it('tells an unlinked sender in a DM to message the bot again', async () => {
    process.env.MASTRACODE_CHANNELS_PUBLIC_URL = 'https://mc.example.com';
    const thread = makeThread({ isDM: true });

    await resolveLinkedSender({ thread, message: makeMessage('T-1'), accountLinks: makeStore(null) });

    const card = thread.post.mock.calls[0][0];
    expect(JSON.stringify(card)).toContain('then message me again.');
    // No mention needed in a DM.
    expect(JSON.stringify(card)).not.toContain('<@U-sender>');
  });

  it('treats a missing team id as unlinked and blocks the run, still offering the card', async () => {
    process.env.MASTRACODE_CHANNELS_PUBLIC_URL = 'https://mc.example.com';
    const thread = makeThread();
    const accountLinks = makeStore({ orgId: 'org-1', userId: 'user-1' });

    const result = await resolveLinkedSender({ thread, message: makeMessage(undefined), accountLinks });

    // No team id → never even looks up the (workspace-scoped) link, blocks run.
    expect(result).toEqual({ status: 'blocked' });
    expect(accountLinks.getAccountLink).not.toHaveBeenCalled();
    // The card needs no team id now, and connecting is still the way out.
    expect(thread.post).toHaveBeenCalledTimes(1);
  });

  it('blocks the run without a card when no public URL is configured', async () => {
    delete process.env.MASTRACODE_CHANNELS_PUBLIC_URL;
    delete process.env.MASTRACODE_PUBLIC_URL;
    const thread = makeThread();
    const accountLinks = makeStore(null);

    const result = await resolveLinkedSender({ thread, message: makeMessage('T-1'), accountLinks });

    expect(result).toEqual({ status: 'blocked' });
    expect(thread.post).not.toHaveBeenCalled();
  });

  it('links the Connect card to the turned-away message and says it will run once they connect', async () => {
    process.env.MASTRACODE_CHANNELS_PUBLIC_URL = 'https://mc.example.com';
    const thread = { ...makeThread(), id: 'slack:C-1:1797.1' };
    const message = { ...makeMessage('T-1'), id: '1797.2' };

    const result = await resolveLinkedSender({ thread, message, accountLinks: makeStore(null) });

    expect(result).toEqual({ status: 'blocked' });
    const card = JSON.stringify(thread.post.mock.calls[0][0]);
    expect(card).toContain("I'll pick up this message once you connect with this button.");
    expect(card).toContain('https://mc.example.com/connect/slack?thread=slack%3AC-1%3A1797.1&message=1797.2');
  });
});

function fetchedMessage(overrides: { userId?: string; teamId?: string; dateSent?: Date } = {}) {
  return new Message({
    id: '1797.2',
    threadId: 'slack:C-1:1797.1',
    text: '<@bot> review this PR',
    formatted: { type: 'root', children: [] },
    raw: { team: overrides.teamId ?? 'T-1' },
    author: { userId: overrides.userId ?? 'U-sender', userName: 'ryan', fullName: 'Ryan', isBot: false, isMe: false },
    metadata: { dateSent: overrides.dateSent ?? new Date(), edited: false },
    attachments: [],
  });
}

describe('replayTurnedAwayMention', () => {
  const replay = { threadId: 'slack:C-1:1797.1', messageId: '1797.2' };
  const setup = (message: Message | null) => {
    const adapter = { name: 'slack', fetchMessage: vi.fn().mockResolvedValue(message) };
    const processMessage = vi.fn().mockResolvedValue(undefined);
    return { adapter, processMessage, chat: { getAdapter: vi.fn(() => adapter), processMessage } as any };
  };

  it('re-reads the message from Slack and runs it without deduplication', async () => {
    const message = fetchedMessage();
    const { adapter, processMessage, chat } = setup(message);

    expect(await replayTurnedAwayMention({ chat, key: linkKey, replay })).toBe(true);

    expect(adapter.fetchMessage).toHaveBeenCalledWith(replay.threadId, replay.messageId);
    expect(processMessage).toHaveBeenCalledWith(adapter, replay.threadId, message, { deduplicate: false });
  });

  it.each([
    ['another person wrote it', fetchedMessage({ userId: 'U-other' })],
    ['it came from another workspace', fetchedMessage({ teamId: 'T-other' })],
    ['it is older than a day', fetchedMessage({ dateSent: new Date(Date.now() - REPLAY_MAX_AGE_MS - 1000) })],
    ['Slack no longer has it', null],
  ])('does not run the message when %s', async (_label, message) => {
    const { processMessage, chat } = setup(message);

    expect(await replayTurnedAwayMention({ chat, key: linkKey, replay })).toBe(false);
    expect(processMessage).not.toHaveBeenCalled();
  });
});

const linkKey = { platform: 'slack', externalTeamId: 'T-1', externalUserId: 'U-sender' };

function makeProjects(factories: Array<{ id: string; name?: string }>) {
  const projects = factories.map(factory => ({ ...factory }));
  return {
    get: vi.fn(async ({ id }: { id: string }) => projects.find(f => f.id === id) ?? null),
    list: vi.fn(async () => projects),
  } as any;
}

function makeLinkStore() {
  return { setDefaultFactory: vi.fn().mockResolvedValue(true) } as any;
}

describe('resolveFactoryForLink', () => {
  it('is ungated when no projects domain is configured', async () => {
    const thread = makeThread();
    const result = await resolveFactoryForLink({
      thread,
      link: { orgId: 'org-1', userId: 'user-1', linkedAt: new Date() },
      key: linkKey,
      accountLinks: makeLinkStore(),
    });
    expect(result).toEqual({ status: 'ungated' });
    expect(thread.postEphemeral).not.toHaveBeenCalled();
  });

  it('uses the link default when the factory still exists', async () => {
    const thread = makeThread();
    const projects = makeProjects([{ id: 'fp-1' }, { id: 'fp-2' }]);
    const accountLinks = makeLinkStore();

    const result = await resolveFactoryForLink({
      thread,
      link: { orgId: 'org-1', userId: 'user-1', defaultFactoryProjectId: 'fp-2', linkedAt: new Date() },
      key: linkKey,
      accountLinks,
      projects,
    });

    expect(result).toEqual({ status: 'resolved', factoryProjectId: 'fp-2' });
    expect(projects.get).toHaveBeenCalledWith({ orgId: 'org-1', id: 'fp-2' });
    // Existing default: nothing re-stamped, no card.
    expect(accountLinks.setDefaultFactory).not.toHaveBeenCalled();
    expect(thread.postEphemeral).not.toHaveBeenCalled();
  });

  it('auto-resolves and stamps the tenant only factory', async () => {
    const thread = makeThread();
    const projects = makeProjects([{ id: 'fp-only' }]);
    const accountLinks = makeLinkStore();

    const result = await resolveFactoryForLink({
      thread,
      link: { orgId: 'org-1', userId: 'user-1', linkedAt: new Date() },
      key: linkKey,
      accountLinks,
      projects,
    });

    expect(result).toEqual({ status: 'resolved', factoryProjectId: 'fp-only' });
    expect(accountLinks.setDefaultFactory).toHaveBeenCalledWith({
      ...linkKey,
      userId: 'user-1',
      factoryProjectId: 'fp-only',
    });
    expect(thread.postEphemeral).not.toHaveBeenCalled();
  });

  it('a stale default (deleted factory) falls through to the multi-factory prompt', async () => {
    process.env.MASTRACODE_PUBLIC_URL = 'https://mc.example.com';
    const thread = makeThread();
    const projects = makeProjects([{ id: 'fp-1' }, { id: 'fp-2' }]);
    const accountLinks = makeLinkStore();

    const result = await resolveFactoryForLink({
      thread,
      link: { orgId: 'org-1', userId: 'user-1', defaultFactoryProjectId: 'fp-gone', linkedAt: new Date() },
      key: linkKey,
      accountLinks,
      projects,
    });

    expect(result).toEqual({ status: 'blocked' });
    // Public thread prompt deep-links to Connected Accounts settings.
    expect(thread.post).toHaveBeenCalledTimes(1);
    expect(thread.postEphemeral).not.toHaveBeenCalled();
    const card = thread.post.mock.calls[0][0];
    const actions = card.children.find((c: any) => c.type === 'actions');
    const linkButton = actions.children.find((c: any) => c.type === 'link-button');
    expect(linkButton.url).toBe('https://mc.example.com/settings/connections');
    expect(accountLinks.setDefaultFactory).not.toHaveBeenCalled();
  });

  it('multiple factories with no default prompts and blocks the run', async () => {
    process.env.MASTRACODE_PUBLIC_URL = 'https://mc.example.com';
    const thread = makeThread();
    const projects = makeProjects([{ id: 'fp-1' }, { id: 'fp-2' }]);

    const result = await resolveFactoryForLink({
      thread,
      link: { orgId: 'org-1', userId: 'user-1', linkedAt: new Date() },
      key: linkKey,
      accountLinks: makeLinkStore(),
      projects,
    });

    expect(result).toEqual({ status: 'blocked' });
    expect(thread.post).toHaveBeenCalledTimes(1);
    expect(thread.postEphemeral).not.toHaveBeenCalled();
    expect(JSON.stringify(thread.post.mock.calls[0][0])).toContain('then mention me again.');
  });

  it('tells a sender in a DM to message the bot again after picking a factory', async () => {
    process.env.MASTRACODE_PUBLIC_URL = 'https://mc.example.com';
    const thread = makeThread({ isDM: true });

    await resolveFactoryForLink({
      thread,
      link: { orgId: 'org-1', userId: 'user-1', linkedAt: new Date() },
      key: linkKey,
      accountLinks: makeLinkStore(),
      projects: makeProjects([{ id: 'fp-1' }, { id: 'fp-2' }]),
    });

    expect(JSON.stringify(thread.post.mock.calls[0][0])).toContain('then message me again.');
  });

  it('a personal account (no org) has no factories and is prompted', async () => {
    process.env.MASTRACODE_PUBLIC_URL = 'https://mc.example.com';
    const thread = makeThread();
    const projects = makeProjects([{ id: 'fp-1' }]);

    const result = await resolveFactoryForLink({
      thread,
      link: { userId: 'user-1', linkedAt: new Date() },
      key: linkKey,
      accountLinks: makeLinkStore(),
      projects,
    });

    expect(result).toEqual({ status: 'blocked' });
    // Org-less: never lists factories (they're org-scoped).
    expect(projects.list).not.toHaveBeenCalled();
    expect(thread.post).toHaveBeenCalledTimes(1);
    expect(thread.postEphemeral).not.toHaveBeenCalled();
  });

  it('blocks without a card when no public URL is configured', async () => {
    delete process.env.MASTRACODE_CHANNELS_PUBLIC_URL;
    delete process.env.MASTRACODE_PUBLIC_URL;
    const thread = makeThread();
    const projects = makeProjects([{ id: 'fp-1' }, { id: 'fp-2' }]);

    const result = await resolveFactoryForLink({
      thread,
      link: { orgId: 'org-1', userId: 'user-1', linkedAt: new Date() },
      key: linkKey,
      accountLinks: makeLinkStore(),
      projects,
    });

    expect(result).toEqual({ status: 'blocked' });
    expect(thread.post).not.toHaveBeenCalled();
    expect(thread.postEphemeral).not.toHaveBeenCalled();
  });
});

describe('handler dispatch gating', () => {
  function makeSubscribedThread() {
    const thread = makeThread();
    thread.isSubscribed = vi.fn().mockResolvedValue(true);
    return thread;
  }

  function fullStore(link: { orgId?: string; userId: string; defaultFactoryProjectId?: string } | null) {
    return {
      getAccountLink: vi.fn().mockResolvedValue(link),
      setDefaultFactory: vi.fn().mockResolvedValue(true),
    } as any;
  }

  it('dispatches a linked sender whose default factory resolves, under their tenant', async () => {
    const thread = makeSubscribedThread();
    const accountLinks = fullStore({ orgId: 'org-1', userId: 'user-1', defaultFactoryProjectId: 'fp-1' });
    const projects = makeProjects([{ id: 'fp-1' }]);
    const defaultHandler = vi.fn();
    const handlers = createHandlers({ accountLinks, projects });

    const ctx = handlerCtx(chatOnlyMastra());
    await handlers.onSubscribedMessage!(thread, makeMessage('T-1'), defaultHandler, ctx);

    expect(defaultHandler).toHaveBeenCalledTimes(1);
    expect(thread.postEphemeral).not.toHaveBeenCalled();
    // The run must carry the linked tenant, or it resolves default credentials.
    expect(ctx.requestContext.get('user')).toEqual({ id: 'user-1', organizationId: 'org-1' });
    expect(ctx.requestContext.get(FACTORY_INTERACTIVE_KEY)).toBe(true);
    expect(prime).toHaveBeenCalledExactlyOnceWith(ctx.requestContext);
  });

  it("routes every message in a subscribed alert thread to the alert's project, noting mentions on the card", async () => {
    const thread = makeSubscribedThread();
    thread.id = 'slack:C-1:1700.1';
    // Two projects and no default: an ordinary thread would get the "Pick a default factory" card.
    const accountLinks = fullStore({ orgId: 'org-1', userId: 'user-1' });
    const card = { id: 'card-1', orgId: 'org-1', factoryProjectId: 'fp-alerts', preamble: 'ALERT CONTEXT' };
    const alertThreads = { find: vi.fn().mockResolvedValue(card), recordMention: vi.fn().mockResolvedValue(undefined) };
    const handlers = createHandlers({
      accountLinks,
      projects: makeProjects([{ id: 'fp-1' }, { id: 'fp-alerts' }]),
      alertThreads,
    });

    const patchThread = vi.fn().mockResolvedValue(undefined);
    const markingMastra = () => ({
      getStorage: () => ({
        getStore: vi.fn().mockResolvedValue({
          listThreads: vi
            .fn()
            .mockResolvedValue({ threads: [{ id: 'thread-1', resourceId: 'channel:slack-thread-1' }] }),
          patchThread,
        }),
      }),
    });
    const plainCtx = handlerCtx(markingMastra());
    const plain = vi.fn();
    await handlers.onSubscribedMessage!(thread, makeMessage('T-1'), plain, plainCtx);
    expect(plain).toHaveBeenCalledOnce();
    expect(thread.post).not.toHaveBeenCalled();
    expect(alertThreads.recordMention).not.toHaveBeenCalled();
    expect(plainCtx.requestContext.get(ALERT_THREAD_CONTEXT_KEY)).toBe(true);
    // Marked on the session before it runs, so a later web prompt stays confined.
    expect(patchThread).toHaveBeenCalledWith({ id: 'thread-1', metadata: { factory_alert_thread: 'true' } });

    // A session that can't be marked doesn't run.
    patchThread.mockRejectedValueOnce(new Error('db down'));
    const refused = vi.fn();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await handlers.onSubscribedMessage!(thread, makeMessage('T-1'), refused, handlerCtx(markingMastra()));
    expect(refused).not.toHaveBeenCalled();

    const mention = { ...makeMessage('T-1'), isMention: true };
    const mentioned = vi.fn();
    await handlers.onSubscribedMessage!(thread, mention, mentioned, handlerCtx(markingMastra()));
    expect(alertThreads.recordMention).toHaveBeenCalledWith(card, expect.objectContaining({ text: 'hello bot' }));
    // The session already holds the alert's context; it is not prepended again.
    expect(mentioned).toHaveBeenCalledWith(thread, expect.objectContaining({ text: 'hello bot' }));
  });

  it("doesn't note an untagged DM follow-up on the alert card", async () => {
    const thread = makeSubscribedThread();
    thread.isDM = true;
    const card = { id: 'card-1', orgId: 'org-1', factoryProjectId: 'fp-1', preamble: 'ALERT CONTEXT' };
    const alertThreads = { find: vi.fn().mockResolvedValue(card), recordMention: vi.fn().mockResolvedValue(undefined) };
    const threads = [{ id: 'thread-1', resourceId: 'channel:D-1', metadata: { factory_alert_thread: 'true' } }];
    const mastra = { getStorage: () => ({ getStore: async () => ({ listThreads: async () => ({ threads }) }) }) };
    const defaultHandler = vi.fn();
    const handlers = createHandlers({
      accountLinks: fullStore({ orgId: 'org-1', userId: 'user-1' }),
      projects: makeProjects([{ id: 'fp-1' }]),
      alertThreads,
    });

    await handlers.onSubscribedMessage!(thread, makeMessage('T-1'), defaultHandler, handlerCtx(mastra));

    expect(defaultHandler).toHaveBeenCalledOnce();
    expect(alertThreads.recordMention).not.toHaveBeenCalled();
  });

  it("lands a mention in an alert's thread on the alert card, with the card's context", async () => {
    const thread = makeThread();
    thread.id = 'slack:C-1:1700.1';
    thread.isSubscribed = vi.fn().mockResolvedValue(false);
    const accountLinks = fullStore({ orgId: 'org-1', userId: 'user-1', defaultFactoryProjectId: 'fp-1' });
    const card = { id: 'card-1', orgId: 'org-1', factoryProjectId: 'fp-alerts', preamble: 'ALERT CONTEXT' };
    const alertThreads = { find: vi.fn().mockResolvedValue(card), recordMention: vi.fn().mockResolvedValue(undefined) };
    const message = makeMessage('T-1');
    const defaultHandler = vi.fn();
    const handlers = createHandlers({ accountLinks, projects: makeProjects([{ id: 'fp-1' }]), alertThreads });

    await handlers.onMention!(thread, message, defaultHandler, handlerCtx(chatOnlyMastra()));

    expect(alertThreads.find).toHaveBeenCalledWith({ teamId: 'T-1', threadId: 'slack:C-1:1700.1' });
    expect(alertThreads.recordMention).toHaveBeenCalledWith(card, expect.objectContaining({ text: 'hello bot' }));
    expect(defaultHandler).toHaveBeenCalledWith(
      thread,
      expect.objectContaining({ text: 'ALERT CONTEXT\n\nhello bot' }),
    );
  });

  it("routes a mention in an alert's thread to the alert's project, without asking for a default", async () => {
    vi.stubEnv('MASTRACODE_PUBLIC_URL', 'https://factory.example');
    const thread = makeThread();
    thread.id = 'slack:C-1:1700.1';
    thread.isSubscribed = vi.fn().mockResolvedValue(false);
    // Two projects and no default: an ordinary thread would get the "Pick a default factory" card.
    const accountLinks = fullStore({ orgId: 'org-1', userId: 'user-1' });
    const card = { id: 'card-1', orgId: 'org-1', factoryProjectId: 'fp-alerts', preamble: 'ALERT CONTEXT' };
    const alertThreads = { find: vi.fn().mockResolvedValue(card), recordMention: vi.fn().mockResolvedValue(undefined) };
    const defaultHandler = vi.fn();
    const ctx = handlerCtx(chatOnlyMastra());
    const handlers = createHandlers({
      accountLinks,
      projects: makeProjects([{ id: 'fp-1' }, { id: 'fp-alerts' }]),
      alertThreads,
    });

    await handlers.onMention!(thread, makeMessage('T-1'), defaultHandler, ctx);

    expect(thread.post).not.toHaveBeenCalled();
    expect(defaultHandler).toHaveBeenCalledOnce();
    expect(ctx.requestContext.get(FACTORY_INTERACTIVE_KEY)).toBe(true);
    vi.unstubAllEnvs();
  });

  it('routes a mention as an ordinary thread when the alert lookup fails', async () => {
    const thread = makeThread();
    thread.isSubscribed = vi.fn().mockResolvedValue(false);
    const accountLinks = fullStore({ orgId: 'org-1', userId: 'user-1', defaultFactoryProjectId: 'fp-1' });
    const alertThreads = { find: vi.fn().mockRejectedValue(new Error('db down')), recordMention: vi.fn() };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const message = makeMessage('T-1');
    const defaultHandler = vi.fn();
    const handlers = createHandlers({ accountLinks, projects: makeProjects([{ id: 'fp-1' }]), alertThreads });
    const ctx = handlerCtx(chatOnlyMastra());

    await handlers.onMention!(thread, message, defaultHandler, ctx);

    expect(defaultHandler).toHaveBeenCalledWith(thread, expect.objectContaining({ text: 'hello bot' }));
    expect(alertThreads.recordMention).not.toHaveBeenCalled();
    // It might still be an alert's thread, so the run gets no general Slack tools.
    expect(ctx.requestContext.get(ALERT_THREAD_CONTEXT_KEY)).toBe('unknown');
    warn.mockRestore();
  });

  it("still dispatches with the card's context when the mention can't be saved on the card", async () => {
    const thread = makeThread();
    thread.id = 'slack:C-1:1700.1';
    thread.isSubscribed = vi.fn().mockResolvedValue(false);
    const accountLinks = fullStore({ orgId: 'org-1', userId: 'user-1', defaultFactoryProjectId: 'fp-1' });
    const card = { id: 'card-1', orgId: 'org-1', factoryProjectId: 'fp-1', preamble: 'ALERT CONTEXT' };
    const alertThreads = {
      find: vi.fn().mockResolvedValue(card),
      recordMention: vi.fn().mockRejectedValue(new Error('conflict')),
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const defaultHandler = vi.fn();
    const handlers = createHandlers({ accountLinks, projects: makeProjects([{ id: 'fp-1' }]), alertThreads });

    await handlers.onMention!(thread, makeMessage('T-1'), defaultHandler, handlerCtx(chatOnlyMastra()));

    expect(defaultHandler).toHaveBeenCalledWith(
      thread,
      expect.objectContaining({ text: 'ALERT CONTEXT\n\nhello bot' }),
    );
    warn.mockRestore();
  });

  it("ignores another organization's alert card in the thread", async () => {
    const thread = makeThread();
    thread.id = 'slack:C-1:1700.1';
    thread.isSubscribed = vi.fn().mockResolvedValue(false);
    const accountLinks = fullStore({ orgId: 'org-1', userId: 'user-1', defaultFactoryProjectId: 'fp-1' });
    const alertThreads = {
      find: vi.fn().mockResolvedValue({ id: 'c', orgId: 'org-2', factoryProjectId: 'x', preamble: 'P' }),
      recordMention: vi.fn(),
    };
    const message = makeMessage('T-1');
    const handlers = createHandlers({ accountLinks, projects: makeProjects([{ id: 'fp-1' }]), alertThreads });
    await handlers.onMention!(thread, message, vi.fn(), handlerCtx(chatOnlyMastra()));
    expect(alertThreads.recordMention).not.toHaveBeenCalled();
    expect(message.text).toBe('hello bot');
  });

  it("doesn't route a mention to another organization's project through its alert card", async () => {
    vi.stubEnv('MASTRACODE_PUBLIC_URL', 'https://factory.example');
    const thread = makeThread();
    thread.id = 'slack:C-1:1700.1';
    thread.isSubscribed = vi.fn().mockResolvedValue(false);
    const card = { id: 'c', orgId: 'org-2', factoryProjectId: 'fp-other', preamble: 'P' };
    const defaultHandler = vi.fn();
    const ctx = handlerCtx(chatOnlyMastra());
    const handlers = createHandlers({
      accountLinks: fullStore({ orgId: 'org-1', userId: 'user-1' }),
      projects: makeProjects([{ id: 'fp-1' }, { id: 'fp-2' }, { id: 'fp-other' }]),
      alertThreads: { find: vi.fn().mockResolvedValue(card), recordMention: vi.fn() },
    });

    await handlers.onMention!(thread, makeMessage('T-1'), defaultHandler, ctx);

    expect(defaultHandler).not.toHaveBeenCalled();
    expect(JSON.stringify(thread.post.mock.calls)).toContain('Pick which one Slack sessions should go to');
    expect(ctx.requestContext.get(FACTORY_INTERACTIVE_KEY)).toBeUndefined();
    vi.unstubAllEnvs();
  });

  it('refuses a teammate in a private session before asking them to pick a factory', async () => {
    vi.stubEnv('MASTRACODE_PUBLIC_URL', 'https://factory.example');
    const thread = makeSubscribedThread();
    const row = { orgId: 'org-1', userId: 'owner-1', visibility: 'private' };
    const mastra = {
      getStorage: () => ({
        getStore: async () => ({
          listThreads: async () => ({ threads: [{ id: 'thread-1', resourceId: 'session-1' }] }),
        }),
      }),
    };
    const handlers = createHandlers({
      accountLinks: fullStore({ orgId: 'org-1', userId: 'responder-1' }),
      projects: makeProjects([{ id: 'fp-1' }, { id: 'fp-2' }]),
      sourceControl: { sessions: { getBySessionId: vi.fn().mockResolvedValue(row) } },
    });

    await handlers.onSubscribedMessage!(thread, makeMessage('T-1'), vi.fn(), handlerCtx(mastra));

    expect(thread.post.mock.calls).toEqual([['This private Factory session belongs to another user.']]);
    expect(prime).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it("primes the linked sender's credentials before a fresh mention dispatches", async () => {
    // A mention after a restart: no Factory session exists yet and nothing has
    // warmed the credential snapshot, so the gate itself must prime it.
    const thread = makeThread();
    thread.isSubscribed = vi.fn().mockResolvedValue(false);
    const accountLinks = fullStore({ orgId: 'org-1', userId: 'user-1', defaultFactoryProjectId: 'fp-1' });
    const projects = makeProjects([{ id: 'fp-1' }]);
    const defaultHandler = vi.fn();
    const handlers = createHandlers({ accountLinks, projects });

    const ctx = handlerCtx(chatOnlyMastra());
    await handlers.onMention!(thread, makeMessage('T-1'), defaultHandler, ctx);

    expect(defaultHandler).toHaveBeenCalledTimes(1);
    expect(prime).toHaveBeenCalledExactlyOnceWith(ctx.requestContext);
    expect(primedUsers).toEqual([{ id: 'user-1', organizationId: 'org-1' }]);
    expect(ctx.requestContext.get(FACTORY_INTERACTIVE_KEY)).toBe(true);
    expect(prime.mock.invocationCallOrder[0]).toBeLessThan(defaultHandler.mock.invocationCallOrder[0]!);
  });

  it.each(['owner-1', 'responder-1'])(
    'keeps linked Slack sender %s as the interactive tool actor in an existing session',
    async senderId => {
      const thread = makeSubscribedThread();
      const accountLinks = fullStore({ orgId: 'org-1', userId: senderId, defaultFactoryProjectId: 'fp-1' });
      const projects = makeProjects([{ id: 'fp-1' }]);
      const sourceControl = {
        sessions: {
          getBySessionId: vi.fn().mockResolvedValue({ orgId: 'org-1', userId: 'owner-1' }),
        },
      } as any;
      const mastra = {
        getStorage: () => ({
          getStore: vi.fn().mockResolvedValue({
            listThreads: vi.fn().mockResolvedValue({
              threads: [{ id: 'thread-1', resourceId: 'session-1' }],
            }),
          }),
        }),
      };
      const defaultHandler = vi.fn();
      const handlers = createHandlers({ accountLinks, projects, sourceControl });
      const message = makeMessage('T-1');

      const ctx = handlerCtx(mastra);
      await handlers.onSubscribedMessage!(thread, message, defaultHandler, ctx);

      expect(defaultHandler).toHaveBeenCalledWith(thread, message);
      expect(sourceControl.sessions.getBySessionId).toHaveBeenCalledWith('session-1');
      expect(ctx.requestContext.get('user')).toEqual({ workosId: 'owner-1', organizationId: 'org-1' });
      expect(ctx.requestContext.get(FACTORY_SLACK_SENDER_KEY)).toEqual({ userId: senderId, orgId: 'org-1' });
      expect(ctx.requestContext.get(FACTORY_INTERACTIVE_KEY)).toBe(true);
      expect(primedUsers.at(-1)).toEqual({ workosId: 'owner-1', organizationId: 'org-1' });
    },
  );

  it('does not dispatch a private Slack session for another linked participant', async () => {
    const thread = makeSubscribedThread();
    const accountLinks = fullStore({ orgId: 'org-1', userId: 'responder-1', defaultFactoryProjectId: 'fp-1' });
    const projects = makeProjects([{ id: 'fp-1' }]);
    const sourceControl = {
      sessions: {
        getBySessionId: vi.fn().mockResolvedValue({ orgId: 'org-1', userId: 'owner-1', visibility: 'private' }),
      },
    } as any;
    const mastra = {
      getStorage: () => ({
        getStore: vi.fn().mockResolvedValue({
          listThreads: vi.fn().mockResolvedValue({ threads: [{ id: 'thread-1', resourceId: 'session-1' }] }),
        }),
      }),
    };
    const defaultHandler = vi.fn();
    const handlers = createHandlers({ accountLinks, projects, sourceControl });
    const ctx = handlerCtx(mastra);

    await handlers.onSubscribedMessage!(thread, makeMessage('T-1'), defaultHandler, ctx);

    expect(defaultHandler).not.toHaveBeenCalled();
    expect(thread.post).toHaveBeenCalledWith('This private Factory session belongs to another user.');
    expect(ctx.requestContext.get(FACTORY_INTERACTIVE_KEY)).not.toBe(true);
  });

  it("authorizes a Factory-resource thread as its session's owner", async () => {
    const thread = makeSubscribedThread();
    const accountLinks = fullStore({ orgId: 'org-1', userId: 'responder-1', defaultFactoryProjectId: 'fp-1' });
    const projects = makeProjects([{ id: 'fp-1' }]);
    const sourceControl = {
      sessions: {
        getBySessionId: vi.fn(async (sessionId: string) =>
          sessionId === 'session-1'
            ? {
                orgId: 'org-1',
                userId: 'owner-1',
                factoryProjectId: 'fp-1',
                branch: 'slack/1700-42',
                visibility: 'org',
              }
            : null,
        ),
      },
    } as any;
    const mastra = {
      getStorage: () => ({
        getStore: vi.fn().mockResolvedValue({
          listThreads: vi.fn().mockResolvedValue({ threads: [{ id: 'session-1', resourceId: 'fp-1' }] }),
        }),
      }),
    };
    const defaultHandler = vi.fn();
    const handlers = createHandlers({ accountLinks, projects, sourceControl });

    const ctx = handlerCtx(mastra);
    await handlers.onSubscribedMessage!(thread, makeMessage('T-1'), defaultHandler, ctx);

    expect(defaultHandler).toHaveBeenCalled();
    // The run is authorized as the session the thread is named after, never as the shared Factory resource.
    expect(sourceControl.sessions.getBySessionId).toHaveBeenLastCalledWith('session-1');
    expect(ctx.requestContext.get('user')).toEqual({ workosId: 'owner-1', organizationId: 'org-1' });
  });

  it('authorizes a migrated legacy thread through the session id it was stamped with', async () => {
    const thread = makeSubscribedThread();
    const accountLinks = fullStore({ orgId: 'org-1', userId: 'responder-1', defaultFactoryProjectId: 'fp-1' });
    const projects = makeProjects([{ id: 'fp-1' }]);
    const sourceControl = {
      sessions: {
        getBySessionId: vi.fn(async (sessionId: string) =>
          sessionId === 'session-1'
            ? {
                orgId: 'org-1',
                userId: 'owner-1',
                factoryProjectId: 'fp-1',
                branch: 'slack/1700-42',
                visibility: 'org',
              }
            : null,
        ),
      },
    } as any;
    // Created before Slack threads were named after their session, then moved onto the Factory.
    const legacy = { id: 'C-1:1700.42', resourceId: 'fp-1', metadata: { factorySessionId: 'session-1' } };
    const mastra = {
      getStorage: () => ({
        getStore: vi.fn().mockResolvedValue({
          listThreads: vi.fn().mockResolvedValue({ threads: [legacy] }),
          getThreadById: vi.fn(async () => null),
        }),
      }),
    };
    const defaultHandler = vi.fn();
    const handlers = createHandlers({ accountLinks, projects, sourceControl });

    const ctx = handlerCtx(mastra);
    await handlers.onSubscribedMessage!(thread, makeMessage('T-1'), defaultHandler, ctx);

    expect(defaultHandler).toHaveBeenCalled();
    expect(ctx.requestContext.get('user')).toEqual({ workosId: 'owner-1', organizationId: 'org-1' });
  });

  it.each([
    ['another resource', { id: 'thread-atk', resourceId: 'user-atk', metadata: { factorySessionId: 'session-1' } }, {}],
    ['another resource, named after the session', { id: 'session-1', resourceId: 'user-atk' }, {}],
  ])("doesn't run a thread under %s as the session it claims", async (_case, internal, overrides) => {
    const thread = makeSubscribedThread();
    const accountLinks = fullStore({ orgId: 'org-1', userId: 'responder-1', defaultFactoryProjectId: 'fp-1' });
    const projects = makeProjects([{ id: 'fp-1' }]);
    const sourceControl = {
      sessions: {
        getBySessionId: vi.fn(async (sessionId: string) =>
          sessionId === 'session-1'
            ? {
                ...{
                  orgId: 'org-1',
                  userId: 'owner-1',
                  factoryProjectId: 'fp-1',
                  branch: 'slack/1700-42',
                  visibility: 'org',
                },
                ...overrides,
              }
            : null,
        ),
      },
    } as any;
    const mastra = {
      getStorage: () => ({
        getStore: vi.fn().mockResolvedValue({
          listThreads: vi.fn().mockResolvedValue({ threads: [internal] }),
          getThreadById: vi.fn(async () => null),
        }),
      }),
    };
    const handlers = createHandlers({ accountLinks, projects, sourceControl });

    const ctx = handlerCtx(mastra);
    await handlers.onSubscribedMessage!(thread, makeMessage('T-1'), vi.fn(), ctx);

    expect(ctx.requestContext.get('user')).not.toEqual({ workosId: 'owner-1', organizationId: 'org-1' });
  });

  it('rejects an existing Factory session when the responder is linked to another organization', async () => {
    const thread = makeSubscribedThread();
    const accountLinks = fullStore({ orgId: 'org-2', userId: 'responder-1', defaultFactoryProjectId: 'fp-1' });
    const projects = makeProjects([{ id: 'fp-1' }]);
    const sourceControl = {
      sessions: {
        getBySessionId: vi.fn().mockResolvedValue({ orgId: 'org-1', userId: 'owner-1' }),
      },
    } as any;
    const output = vi.fn();
    const mastra = {
      getLogger: () => ({ error: output }),
      getStorage: () => ({
        getStore: vi.fn().mockResolvedValue({
          listThreads: vi.fn().mockResolvedValue({
            threads: [{ id: 'thread-1', resourceId: 'session-1' }],
          }),
        }),
      }),
    };
    const defaultHandler = vi.fn();
    const handlers = createHandlers({ accountLinks, projects, sourceControl });

    await handlers.onSubscribedMessage!(thread, makeMessage('T-1'), defaultHandler, handlerCtx(mastra));

    expect(thread.post).toHaveBeenCalledExactlyOnceWith(
      'This thread belongs to a Factory session in another organization.',
    );
    expect(output).not.toHaveBeenCalled();
    expect(defaultHandler).not.toHaveBeenCalled();
    expect(prime).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'no source-control session row resolves',
      session: null,
      reason: 'no source-control session row exists for it, or its project repository row is missing',
    },
    {
      name: 'the source-control session row has no organization',
      session: { orgId: ' ', userId: 'owner-1' },
      reason: 'its source-control session row has no organization',
    },
  ])('logs why the existing Factory session owner could not be authorized when $name', async ({ session, reason }) => {
    const thread = makeSubscribedThread();
    const accountLinks = fullStore({ orgId: 'org-1', userId: 'responder-1', defaultFactoryProjectId: 'fp-1' });
    const projects = makeProjects([{ id: 'fp-1' }]);
    const sourceControl = { sessions: { getBySessionId: vi.fn().mockResolvedValue(session) } } as any;
    const output = vi.fn();
    const mastra = {
      getLogger: () => ({ error: output }),
      getStorage: () => ({
        getStore: vi.fn().mockResolvedValue({
          listThreads: vi.fn().mockResolvedValue({ threads: [{ id: 'thread-1', resourceId: 'session-1' }] }),
        }),
      }),
    };
    const defaultHandler = vi.fn();
    const handlers = createHandlers({ accountLinks, projects, sourceControl });

    await handlers.onSubscribedMessage!(thread, makeMessage('T-1'), defaultHandler, handlerCtx(mastra));

    expect(output).toHaveBeenCalledExactlyOnceWith(
      // With no row naming the thread, its session is the thread itself.
      expect.stringContaining(
        `Could not authorize the owner of Slack Factory session ${session ? 'session-1' : 'thread-1'}: ${reason}.`,
      ),
    );
    expect(defaultHandler).not.toHaveBeenCalled();
    expect(prime).not.toHaveBeenCalled();
  });

  it("doesn't run an existing Factory session for a sender whose link has no organization", async () => {
    const row = { orgId: 'org-1', userId: 'owner-1', visibility: 'org' };
    const threads = [{ id: 'thread-1', resourceId: 'session-1' }];
    const output = vi.fn();
    const mastra = {
      getLogger: () => ({ error: output }),
      getStorage: () => ({ getStore: async () => ({ listThreads: async () => ({ threads }) }) }),
    };
    const defaultHandler = vi.fn();
    // Without projects there is no factory routing, which would refuse the sender as well.
    const handlers = createHandlers({
      accountLinks: fullStore({ userId: 'user-1' }),
      sourceControl: { sessions: { getBySessionId: vi.fn().mockResolvedValue(row) } },
    });

    await handlers.onSubscribedMessage!(makeSubscribedThread(), makeMessage('T-1'), defaultHandler, handlerCtx(mastra));

    expect(defaultHandler).not.toHaveBeenCalled();
    expect(output).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("session-1: the sender's account link has no organization."),
    );
  });

  it('gives a sender whose link has no organization no Factory tools', async () => {
    const defaultHandler = vi.fn();
    const ctx = handlerCtx(chatOnlyMastra());
    const handlers = createHandlers({
      accountLinks: fullStore({ userId: 'user-1', defaultFactoryProjectId: 'fp-1' }),
      projects: makeProjects([{ id: 'fp-1' }]),
    });

    await handlers.onSubscribedMessage!(makeSubscribedThread(), makeMessage('T-1'), defaultHandler, ctx);

    expect(defaultHandler).toHaveBeenCalledOnce();
    expect(ctx.requestContext.get(FACTORY_SLACK_SENDER_KEY)).toBeUndefined();
    expect(ctx.requestContext.get(FACTORY_INTERACTIVE_KEY)).toBeUndefined();
  });

  it.each(['onMention', 'onSubscribedMessage', 'onAction'] as const)(
    'tells the sender when looking up the project of the thread fails (%s)',
    async slot => {
      const { ctx, platform, adapter } = slackSetup({ accountLinks: fullStore({ orgId: 'org-1', userId: 'user-1' }) });
      const projectForThread = vi.fn().mockRejectedValue(new Error('db down'));
      const handler = createChannelHandlers(ctx, { ...platform, projectForThread }, adapter)[slot] as any;
      const thread = { ...makeSubscribedThread(), id: 'slack:C-1:1700.1' };
      const { author: user, raw } = makeMessage('T-1');
      const click = { actionId: 'tool_approve:call-1', thread, messageId: '1700.2', user, raw };
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const run = vi.fn();

      await (slot === 'onAction'
        ? handler(click, run, handlerCtx(chatOnlyMastra()))
        : handler(thread, makeMessage('T-1'), run, handlerCtx(chatOnlyMastra())));

      expect(run).not.toHaveBeenCalled();
      expect(thread.post).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Couldn’t start processing'));
    },
  );

  it('rejects a subscribed Factory follow-up when its internal thread cannot be resolved', async () => {
    const thread = makeSubscribedThread();
    const accountLinks = fullStore({ orgId: 'org-1', userId: 'responder-1', defaultFactoryProjectId: 'fp-1' });
    const projects = makeProjects([{ id: 'fp-1' }]);
    const sourceControl = { sessions: { getBySessionId: vi.fn() } } as any;
    const mastra = {
      getStorage: () => ({
        getStore: vi.fn().mockResolvedValue({
          listThreads: vi.fn().mockResolvedValue({ threads: [] }),
        }),
      }),
    };
    const defaultHandler = vi.fn();
    const handlers = createHandlers({ accountLinks, projects, sourceControl });

    await handlers.onSubscribedMessage!(thread, makeMessage('T-1'), defaultHandler, handlerCtx(mastra));

    expect(thread.post).toHaveBeenCalledWith(expect.stringContaining('Couldn’t start processing your message.'));
    expect(sourceControl.sessions.getBySessionId).not.toHaveBeenCalled();
    expect(defaultHandler).not.toHaveBeenCalled();
  });

  it('rejects a subscribed follow-up without an internal thread when no source control is configured', async () => {
    const thread = makeSubscribedThread();
    const accountLinks = fullStore({ orgId: 'org-1', userId: 'user-1' });
    const mastra = {
      getStorage: () => ({
        getStore: vi.fn().mockResolvedValue({
          listThreads: vi.fn().mockResolvedValue({ threads: [] }),
        }),
      }),
    };
    const defaultHandler = vi.fn();
    const handlers = createHandlers({ accountLinks });

    await handlers.onSubscribedMessage!(thread, makeMessage('T-1'), defaultHandler, handlerCtx(mastra));

    expect(thread.post).toHaveBeenCalledWith(expect.stringContaining('Couldn’t start processing your message.'));
    expect(defaultHandler).not.toHaveBeenCalled();
  });

  it('stamps the tenant for a linked sender even when factory routing is ungated', async () => {
    // The silent-failure path: with no `projects` dep, `resolveFactoryForLink`
    // returns `ungated`, so this sender leaves the gate without a routed
    // result. A stamp written in the routed branch would be skipped here and
    // the sender would run on default credentials with nothing to show for it.
    const thread = makeSubscribedThread();
    const accountLinks = fullStore({ orgId: 'org-1', userId: 'user-1' });
    const mastra = {
      getStorage: () => ({
        getStore: vi.fn().mockResolvedValue({
          listThreads: vi
            .fn()
            .mockResolvedValue({ threads: [{ id: 'thread-1', resourceId: 'channel:slack-thread-1' }] }),
        }),
      }),
    };
    const defaultHandler = vi.fn();
    const handlers = createHandlers({ accountLinks });

    const ctx = handlerCtx(mastra);
    await handlers.onSubscribedMessage!(thread, makeMessage('T-1'), defaultHandler, ctx);

    expect(defaultHandler).toHaveBeenCalledTimes(1);
    expect(ctx.requestContext.get('user')).toEqual({ id: 'user-1', organizationId: 'org-1' });
    expect(ctx.requestContext.get(FACTORY_INTERACTIVE_KEY)).toBeUndefined();
  });

  it('does not stamp a tenant for an unlinked sender, and does not dispatch', async () => {
    process.env.MASTRACODE_PUBLIC_URL = 'https://mc.example.com';
    const thread = makeSubscribedThread();
    const accountLinks = fullStore(null);
    const defaultHandler = vi.fn();
    const handlers = createHandlers({
      accountLinks,
    });

    const ctx = handlerCtx();
    await handlers.onSubscribedMessage!(thread, makeMessage('T-1'), defaultHandler, ctx);

    // The host handler is now the only gate — core dispatches whatever reaches it.
    expect(defaultHandler).not.toHaveBeenCalled();
    expect(ctx.requestContext.get('user')).toBeUndefined();
    // Plain thread chatter didn't address the agent: only the sender sees the card.
    expect(thread.post).not.toHaveBeenCalled();
    expect(thread.postEphemeral).toHaveBeenCalledTimes(1);
    expect(prime).not.toHaveBeenCalled();
  });

  it('publicly prompts an unlinked sender only when they mention the agent in a subscribed thread', async () => {
    process.env.MASTRACODE_PUBLIC_URL = 'https://mc.example.com';
    const thread = makeSubscribedThread();
    const handlers = createHandlers({ accountLinks: fullStore(null) });
    const defaultHandler = vi.fn();

    for (const text of ['lgtm', 'I think the build is red', 'ok merging']) {
      await handlers.onSubscribedMessage!(thread, { ...makeMessage('T-1'), text }, defaultHandler, handlerCtx());
    }
    expect(thread.post).not.toHaveBeenCalled();
    expect(thread.postEphemeral).toHaveBeenCalledTimes(3);

    await handlers.onSubscribedMessage!(
      thread,
      { ...makeMessage('T-1'), text: '@shipyard can you check the build?', isMention: true },
      defaultHandler,
      handlerCtx(),
    );
    expect(defaultHandler).not.toHaveBeenCalled();
    expect(thread.post).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(thread.post.mock.calls[0][0])).toContain('<@U-sender> Connect your Slack account');
  });

  it('blocks dispatch for a linked sender with several factories and no default', async () => {
    process.env.MASTRACODE_PUBLIC_URL = 'https://mc.example.com';
    const thread = makeSubscribedThread();
    const accountLinks = fullStore({ orgId: 'org-1', userId: 'user-1' });
    const projects = makeProjects([{ id: 'fp-1' }, { id: 'fp-2' }]);
    const defaultHandler = vi.fn();
    const handlers = createHandlers({ accountLinks, projects });

    await handlers.onSubscribedMessage!(thread, makeMessage('T-1'), defaultHandler, handlerCtx());

    expect(defaultHandler).not.toHaveBeenCalled();
    expect(thread.post).toHaveBeenCalledTimes(1);
    expect(thread.postEphemeral).not.toHaveBeenCalled();
  });

  it('mention handler blocks the same way before any session is created', async () => {
    process.env.MASTRACODE_PUBLIC_URL = 'https://mc.example.com';
    const thread = makeThread();
    thread.isSubscribed = vi.fn().mockResolvedValue(false);
    const accountLinks = fullStore({ orgId: 'org-1', userId: 'user-1' });
    const projects = makeProjects([{ id: 'fp-1' }, { id: 'fp-2' }]);
    const defaultHandler = vi.fn();
    const handlers = createHandlers({ accountLinks, projects });

    await handlers.onMention!(thread, makeMessage('T-1'), defaultHandler, handlerCtx());

    expect(defaultHandler).not.toHaveBeenCalled();
    expect(thread.post).toHaveBeenCalledTimes(1);
    expect(thread.postEphemeral).not.toHaveBeenCalled();
  });

  it('keeps pre-routing behavior when only account linking is configured (no projects)', async () => {
    const thread = makeSubscribedThread();
    const accountLinks = fullStore({ orgId: 'org-1', userId: 'user-1' });
    const defaultHandler = vi.fn();
    const handlers = createHandlers({ accountLinks });

    await handlers.onSubscribedMessage!(thread, makeMessage('T-1'), defaultHandler, handlerCtx(chatOnlyMastra()));

    expect(defaultHandler).toHaveBeenCalledTimes(1);
  });
});

describe('pre-dispatch error feedback', () => {
  const reply = 'Couldn’t start processing your message. Please try again.\n`messageId: 1700.42`';
  const slots = ['onMention', 'onDirectMessage', 'onSubscribedMessage'] as const;

  function fixture(slot: (typeof slots)[number] = 'onMention') {
    const thread = makeThread({ isDM: slot === 'onDirectMessage' });
    thread.id = 'slack:C-1:1700.42';
    thread.isSubscribed = vi.fn().mockResolvedValue(true);
    const message = { ...makeMessage('T-1'), id: '1700.42' };
    const accountLinks = {
      getAccountLink: vi.fn().mockResolvedValue({ orgId: 'org-1', userId: 'user-1', defaultFactoryProjectId: 'fp-1' }),
      setDefaultFactory: vi.fn().mockResolvedValue(true),
    };
    const projects = makeProjects([{ id: 'fp-1' }]);
    const defaultHandler = vi.fn().mockResolvedValue(undefined);
    const output = vi.fn();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const mastra = {
      getLogger: () => ({ error: output }),
      getStorage: () => ({
        getStore: async () => ({
          listThreads: async () => ({ threads: [{ id: 'thread-1', resourceId: 'channel:slack-thread-1' }] }),
        }),
      }),
    };
    const handlers = createHandlers({ accountLinks: accountLinks as any, projects });
    const run = (overrides?: Record<string, unknown>) =>
      handlers[slot]!(thread, message, defaultHandler, handlerCtx({ ...mastra, ...overrides }));
    const record = (index = 0) => {
      const [line, ...extra] = output.mock.calls[index]!;
      expect(extra).toEqual([]);
      expect(line).not.toContain('\n');
      return JSON.parse(line.slice(line.indexOf('{')));
    };
    return { thread, message, accountLinks, projects, defaultHandler, output, consoleError, handlers, run, record };
  }

  describe.each(slots)('%s', slot => {
    it.each(['account', 'project'])('reports a rejected %s lookup without dispatching', async source => {
      const f = fixture(slot);
      const error = new Error('lookup unavailable', { cause: new Error('database unavailable') });
      if (source === 'account') f.accountLinks.getAccountLink.mockRejectedValue(error);
      else f.projects.get.mockRejectedValue(error);

      await expect(f.run()).resolves.toBeUndefined();
      expect(f.defaultHandler).not.toHaveBeenCalled();
      expect(f.thread.post).toHaveBeenCalledExactlyOnceWith(reply);
      expect(f.output).toHaveBeenCalledTimes(1);
      expect(f.consoleError).not.toHaveBeenCalled();
      expect(f.record()).toEqual({
        platform: 'slack',
        threadId: f.thread.id,
        messageId: f.message.id,
        authorId: 'U-sender',
        error: { message: 'lookup unavailable', cause: { message: 'database unavailable' } },
      });
    });

    it.each(['connect', 'project'])('reports a failed %s card with one generic reply attempt', async card => {
      process.env.MASTRACODE_PUBLIC_URL = 'https://mc.example.com';
      const f = fixture(slot);
      if (card === 'connect') {
        f.accountLinks.getAccountLink.mockResolvedValue(null as any);
        // Subscribed-thread chatter gets the ephemeral card; mentions and DMs a public one.
        if (slot === 'onSubscribedMessage') f.thread.postEphemeral.mockRejectedValue(new Error('card failed'));
        else f.thread.post.mockRejectedValueOnce(new Error('card failed'));
      } else {
        f.projects.get.mockResolvedValue(null);
        f.projects.list.mockResolvedValue([]);
        f.thread.post.mockRejectedValueOnce(new Error('card failed'));
      }
      await expect(f.run()).resolves.toBeUndefined();
      expect(f.defaultHandler).not.toHaveBeenCalled();
      expect(f.thread.post.mock.calls.filter(([text]: [unknown]) => text === reply)).toHaveLength(1);
      expect(f.record().error.message).toBe('card failed');
    });

    it('logs failed generic delivery without retrying or rejecting', async () => {
      const f = fixture(slot);
      f.accountLinks.getAccountLink.mockRejectedValue(new Error('lookup failed'));
      f.thread.post.mockRejectedValue(new Error('delivery failed'));
      await expect(f.run()).resolves.toBeUndefined();
      expect(f.thread.post).toHaveBeenCalledExactlyOnceWith(reply);
      expect(f.defaultHandler).not.toHaveBeenCalled();
      expect(f.output).toHaveBeenCalledTimes(2);
      expect(f.output.mock.calls[1]![0]).toContain('Failed to deliver pre-dispatch error reply');
      expect(f.record(1)).toEqual({ ...f.record(), error: { message: 'delivery failed' } });
    });

    it('keeps deliberate refusals silent', async () => {
      const f = fixture(slot);
      f.accountLinks.getAccountLink.mockRejectedValue(new ChannelSessionRejectedError('not authorized'));
      await f.run();
      expect(f.defaultHandler).not.toHaveBeenCalled();
      expect(f.thread.post).not.toHaveBeenCalled();
      expect(f.output).not.toHaveBeenCalled();
    });

    it('preserves a blocked gate without a public URL', async () => {
      delete process.env.MASTRACODE_PUBLIC_URL;
      delete process.env.MASTRACODE_CHANNELS_PUBLIC_URL;
      const f = fixture(slot);
      f.accountLinks.getAccountLink.mockResolvedValue(null as any);
      await f.run();
      expect(f.defaultHandler).not.toHaveBeenCalled();
      expect(f.thread.post).not.toHaveBeenCalled();
      expect(f.thread.postEphemeral).not.toHaveBeenCalled();
      expect(f.output).not.toHaveBeenCalled();
    });

    it('dispatches normally exactly once', async () => {
      const f = fixture(slot);
      await f.run();
      expect(f.defaultHandler).toHaveBeenCalledExactlyOnceWith(f.thread, f.message);
      expect(f.thread.post).not.toHaveBeenCalled();
      expect(f.output).not.toHaveBeenCalled();
    });

    it('does not duplicate feedback already handled by defaultHandler', async () => {
      const f = fixture(slot);
      f.defaultHandler.mockImplementation(async () => {
        await f.thread.post('existing core feedback');
      });
      await f.run();
      expect(f.thread.post).toHaveBeenCalledExactlyOnceWith('existing core feedback');
      expect(f.output).not.toHaveBeenCalled();
    });

    it('leaves a rejecting defaultHandler outside the new catch', async () => {
      const f = fixture(slot);
      const error = new Error('default handler failed');
      f.defaultHandler.mockRejectedValue(error);
      await expect(f.run()).rejects.toBe(error);
      expect(f.thread.post).not.toHaveBeenCalled();
      expect(f.output).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['plain failure', 'plain failure'],
    ['', 'Unknown error'],
    [null, 'Unknown error'],
    [undefined, 'Unknown error'],
    [{ message: '' }, 'Unknown error'],
    [{ secret: 'SENTINEL' }, 'Unknown error'],
  ])('uses only nonempty message text (%#)', async (error, expected) => {
    const f = fixture();
    f.accountLinks.getAccountLink.mockRejectedValue(error);
    await f.run();
    expect(f.record().error).toEqual({ message: expected });
    expect(f.thread.post).toHaveBeenCalledExactlyOnceWith(reply);
  });

  it.each(['cause text', ''])('selects only nonempty immediate string causes (%#)', async cause => {
    const f = fixture();
    f.accountLinks.getAccountLink.mockRejectedValue({ message: 'failure', cause });
    await f.run();
    expect(f.record().error).toEqual({ message: 'failure', ...(cause ? { cause: { message: cause } } : {}) });
  });

  it('omits payloads, stacks and deeper causes without invoking serializers', async () => {
    const f = fixture();
    const toJSON = vi.fn(() => ({ secret: 'SENTINEL_SERIALIZER' }));
    const stack = vi.fn(() => {
      throw new Error('SENTINEL_STACK');
    });
    const cause = { message: 'cause\ntext', cause: { message: 'SENTINEL_DEEP_CAUSE' }, toJSON };
    const error = { message: 'failure\ntext', cause, details: { token: 'SENTINEL_DETAILS' }, toJSON };
    Object.defineProperty(error, 'stack', { get: stack });
    f.accountLinks.getAccountLink.mockRejectedValue(error);
    await f.run();
    expect(f.record().error).toEqual({ message: 'failure\ntext', cause: { message: 'cause\ntext' } });
    expect(f.output.mock.calls[0]![0]).not.toContain('SENTINEL');
    expect(toJSON).not.toHaveBeenCalled();
    expect(stack).not.toHaveBeenCalled();
    expect(f.thread.post).toHaveBeenCalledExactlyOnceWith(reply);
  });

  it.each(['message', 'cause'])('uses a static diagnostic if reading %s throws', async property => {
    const f = fixture();
    const error = Object.defineProperty({}, property, {
      get() {
        throw new Error('SENTINEL_GETTER');
      },
    });
    f.accountLinks.getAccountLink.mockRejectedValue(error);
    await f.run();
    expect(f.record().error).toEqual({ message: 'Error details unavailable' });
    expect(f.thread.post).toHaveBeenCalledExactlyOnceWith(reply);
  });

  it('preserves the subscribed aside early return', async () => {
    const f = fixture('onSubscribedMessage');
    f.message.text = 'aside: leave this alone';
    f.accountLinks.getAccountLink.mockRejectedValue(new Error('should not be reached'));
    await f.run();
    expect(f.accountLinks.getAccountLink).not.toHaveBeenCalled();
    expect(f.defaultHandler).not.toHaveBeenCalled();
    expect(f.thread.post).not.toHaveBeenCalled();
    expect(f.output).not.toHaveBeenCalled();
  });

  it('falls back to console.error when the handler context has no Mastra instance', async () => {
    const f = fixture();
    f.accountLinks.getAccountLink.mockRejectedValue(new Error('lookup unavailable'));
    await f.handlers.onMention!(f.thread, f.message, f.defaultHandler, handlerCtx());
    expect(f.output).not.toHaveBeenCalled();
    expect(f.consoleError).toHaveBeenCalledTimes(1);
    const [line, ...extra] = f.consoleError.mock.calls[0]!;
    expect(extra).toEqual([]);
    expect(JSON.parse(line.slice(line.indexOf('{')))).toMatchObject({ error: { message: 'lookup unavailable' } });
    expect(f.thread.post).toHaveBeenCalledExactlyOnceWith(reply);
  });
});

describe('repo-backed thread sessions (resolveResourceId)', () => {
  // Shaped like the real `SourceControlStorageHandle` the Slack wiring now
  // consumes directly: repo resolution is the shared factory-session helper,
  // so the stub has to answer the same row lookups it makes.
  function makeSourceControl({
    existingSession = null as { sessionId: string } | null,
    hasRepo = true,
    integrationId = 'github',
  } = {}) {
    return {
      integrationId,
      connections: {
        list: vi.fn().mockResolvedValue([{ id: `conn-${integrationId}`, integrationId, createdByUserId: 'owner-1' }]),
      },
      projectRepositories: {
        list: vi.fn().mockResolvedValue(hasRepo ? [{ id: 'pr-1', repositoryId: 'repo-1', branch: null }] : []),
        // The environment's links, position-ordered; the session is filed under position 1.
        listByProject: vi.fn().mockResolvedValue(
          hasRepo
            ? [
                {
                  id: 'pr-1',
                  connectionId: `conn-${integrationId}`,
                  repositoryId: 'repo-1',
                  branch: null,
                  position: 1,
                  inEnvironment: true,
                  createdAt: new Date(0),
                },
              ]
            : [],
        ),
      },
      repositories: { get: vi.fn().mockResolvedValue({ defaultBranch: 'main', slug: 'acme/app' }) },
      sessions: {
        getForBranch: vi.fn().mockResolvedValue(existingSession),
        create: vi.fn().mockResolvedValue({ sessionId: 'us-new' }),
      },
    };
  }

  function makeResolverDeps({
    link = { orgId: 'org-1', userId: 'user-1', defaultFactoryProjectId: 'fp-1' } as {
      orgId?: string;
      userId: string;
      defaultFactoryProjectId?: string;
    } | null,
    sourceControl = makeSourceControl(),
  } = {}) {
    const accountLinks = {
      getAccountLink: vi.fn().mockResolvedValue(link),
      setDefaultFactory: vi.fn().mockResolvedValue(true),
    } as any;
    const projects = makeProjects([{ id: 'fp-1' }]);
    return { accountLinks, projects, sourceControl };
  }

  // The thread-id resolver names a new thread after the session the resourceId
  // resolver started for the same message.
  const started: StartedSessions = new WeakMap();
  const threadIdFor = (args: ReturnType<typeof resolveArgs>) =>
    createChannelThreadIdResolver(started)({ ...args, resourceId: 'fp-1', defaultThreadId: 'uuid-1' } as any);

  const resolveArgs = (thread = { id: 'slack:C-1:1700.42' }) => ({
    platform: 'slack',
    thread: thread as any,
    message: makeMessage('T-1'),
    defaultResourceId: 'slack:U-sender',
  });

  it('a linked sender with a repo-backed factory gets a Factory session on the Factory resource, row created with repo + thread branch', async () => {
    const deps = makeResolverDeps();
    const resolve = createChannelResourceIdResolver(deps, started);

    const args = resolveArgs();
    await expect(resolve(args)).resolves.toBe('fp-1');
    expect(threadIdFor(args)).toBe('us-new');

    expect(deps.sourceControl.connections.list).toHaveBeenCalledWith({
      orgId: 'org-1',
      factoryProjectId: 'fp-1',
    });
    // Attributed to the Slack sender, not to whoever connected the repository.
    expect(deps.sourceControl.sessions.create).toHaveBeenCalledWith({
      sessionId: expect.any(String),
      projectRepositoryId: 'pr-1',
      factoryProjectId: 'fp-1',
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'slack/1700-42',
      baseBranch: 'main',
      visibility: 'org',
    });
  });

  it('selects the GitLab partition linked to the routed Factory project', async () => {
    const github = makeSourceControl({ hasRepo: false });
    const gitlab = makeSourceControl({ integrationId: 'gitlab' });
    const { sourceControl: _legacy, ...deps } = makeResolverDeps();
    const resolve = createChannelResourceIdResolver({ ...deps, sourceControls: [github, gitlab] }, started);

    const args = resolveArgs();
    await expect(resolve(args)).resolves.toBe('fp-1');
    expect(threadIdFor(args)).toBe('us-new');

    expect(github.sessions.create).not.toHaveBeenCalled();
    expect(gitlab.sessions.create).toHaveBeenCalledWith(expect.objectContaining({ projectRepositoryId: 'pr-1' }));
  });

  it('a DM thread creates a private session under the sender; channel threads stay org-visible on the Factory', async () => {
    const deps = makeResolverDeps();
    const resolve = createChannelResourceIdResolver(deps, started);

    const args = resolveArgs({ id: 'slack:D-1:1700.42', isDM: true } as any);
    await expect(resolve(args)).resolves.toBe('user-1');
    expect(threadIdFor(args)).toBe('us-new');

    expect(deps.sourceControl.sessions.create).toHaveBeenCalledWith(expect.objectContaining({ visibility: 'private' }));
  });

  // Top-level DM and channel conversations use the empty-threadTs thread form
  // (`slack:D-1:`), which previously derived the invalid git ref `slack/` and
  // made every top-level DM session fail its clone.
  it.each([
    { id: 'slack:D-1:', branch: 'slack/D-1' },
    { id: 'slack:C-1:', branch: 'slack/C-1' },
  ])(
    'a top-level conversation thread (empty threadTs) derives its branch from the channel id ($id)',
    async ({ id, branch }) => {
      const deps = makeResolverDeps();
      const resolve = createChannelResourceIdResolver(deps, started);

      const args = resolveArgs({ id });
      await expect(resolve(args)).resolves.toBe('fp-1');
      expect(threadIdFor(args)).toBe('us-new');

      expect(deps.sourceControl.sessions.create).toHaveBeenCalledWith(expect.objectContaining({ branch }));
    },
  );

  it.each([
    { whose: "the sender's organization", orgId: 'org-1', project: 'fp-alerts' },
    { whose: 'another organization', orgId: 'org-2', project: 'fp-1' },
  ])("starts a session in an alert's thread of $whose in $project", async ({ orgId, project }) => {
    const deps = makeResolverDeps();
    const card = { id: 'card-1', orgId, factoryProjectId: 'fp-alerts', preamble: 'P' };
    const alertThreads = { find: vi.fn().mockResolvedValue(card), recordMention: vi.fn() };
    const resolve = createChannelResourceIdResolver({ ...deps, alertThreads }, started);

    await expect(resolve(resolveArgs() as any)).resolves.toBe(project);

    expect(deps.sourceControl.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'org-1', factoryProjectId: project }),
    );
  });

  it('a repeat message on the same thread reuses the existing session, no second row', async () => {
    const sourceControl = makeSourceControl({ existingSession: { sessionId: 'us-existing' } });
    const deps = makeResolverDeps({ sourceControl });
    const resolve = createChannelResourceIdResolver(deps, started);

    const args = resolveArgs();
    await expect(resolve(args)).resolves.toBe('fp-1');
    expect(threadIdFor(args)).toBe('us-existing');

    expect(sourceControl.sessions.getForBranch).toHaveBeenCalledWith({
      factoryProjectId: 'fp-1',
      userId: 'user-1',
      branch: 'slack/1700-42',
    });
    expect(sourceControl.sessions.create).not.toHaveBeenCalled();
  });

  it('no sourceControl → chat-only channel resourceId', async () => {
    const { sourceControl: _unused, ...deps } = makeResolverDeps();
    const resolve = createChannelResourceIdResolver(deps, started);

    await expect(resolve(resolveArgs())).resolves.toBe('channel:slack:C-1:1700.42');
  });

  it('an unlinked sender is refused rather than given a chat-only thread', async () => {
    const sourceControl = makeSourceControl();
    const deps = makeResolverDeps({ link: null, sourceControl });
    const resolve = createChannelResourceIdResolver(deps, started);

    await expect(resolve(resolveArgs())).rejects.toThrow(ChannelSessionRejectedError);
    await expect(resolve(resolveArgs())).rejects.toThrow(/not linked to a Factory account/);
    expect(sourceControl.connections.list).not.toHaveBeenCalled();
    expect(sourceControl.sessions.create).not.toHaveBeenCalled();
  });

  it('a linked sender with no project to route to is refused', async () => {
    const sourceControl = makeSourceControl();
    const deps = makeResolverDeps({ sourceControl });
    deps.projects = makeProjects([{ id: 'fp-1' }, { id: 'fp-2' }]);
    deps.accountLinks.getAccountLink = vi.fn().mockResolvedValue({ orgId: 'org-1', userId: 'user-1' });
    const resolve = createChannelResourceIdResolver(deps, started);

    await expect(resolve(resolveArgs())).rejects.toThrow(/has no Factory project/);
    expect(sourceControl.sessions.create).not.toHaveBeenCalled();
  });

  it('a message with no sender id falls back to the chat-only resourceId', async () => {
    const sourceControl = makeSourceControl();
    const deps = makeResolverDeps({ sourceControl });
    const resolve = createChannelResourceIdResolver(deps, started);

    const args = resolveArgs();
    args.message.author.userId = '';
    await expect(resolve(args)).resolves.toBe('channel:slack:C-1:1700.42');
    expect(sourceControl.sessions.create).not.toHaveBeenCalled();
  });

  it('a message from no identifiable Slack workspace is refused', async () => {
    const sourceControl = makeSourceControl();
    const deps = makeResolverDeps({ sourceControl });
    const resolve = createChannelResourceIdResolver(deps, started);

    const args = resolveArgs();
    args.message.raw = {};
    await expect(resolve(args)).rejects.toThrow(ChannelSessionRejectedError);
    expect(sourceControl.sessions.create).not.toHaveBeenCalled();
  });

  it.each([
    { failure: 'missing connection', expected: /connect source control/i },
    { failure: 'missing repository', expected: /link a repository/i },
    { failure: 'multiple providers', expected: /repositories from more than one source-control provider/i },
    { failure: 'account-link reread', expected: /try again later/i },
    { failure: 'project reread', expected: /try again later/i },
    { failure: 'source-control selection', expected: /try again later/i },
    { failure: 'repository resolution', expected: /try again later/i },
    { failure: 'project repository read', expected: /try again later/i },
    { failure: 'repository read', expected: /try again later/i },
    { failure: 'session lookup', expected: /try again later/i },
    { failure: 'session creation', expected: /try again later/i },
  ])('posts one safe explanation for $failure without creating a thread or card', async ({ failure, expected }) => {
    const sourceControl = makeSourceControl({
      hasRepo: !['missing connection', 'missing repository'].includes(failure),
    });
    if (failure === 'missing connection') sourceControl.connections.list.mockResolvedValue([]);
    const outage = new Error('db down: postgres://private');
    if (failure === 'source-control selection') sourceControl.connections.list.mockRejectedValue(outage);
    if (failure === 'repository resolution') {
      sourceControl.connections.list
        .mockResolvedValueOnce([{ id: 'conn-github', integrationId: 'github', createdByUserId: 'owner-1' }])
        .mockRejectedValueOnce(outage);
    }
    if (failure === 'project repository read')
      sourceControl.projectRepositories.listByProject.mockRejectedValue(outage);
    if (failure === 'repository read') sourceControl.repositories.get.mockRejectedValue(outage);
    if (failure === 'session lookup') sourceControl.sessions.getForBranch.mockRejectedValue(outage);
    if (failure === 'session creation') sourceControl.sessions.create.mockRejectedValue(outage);
    const deps = makeResolverDeps({ sourceControl });
    deps.projects = makeProjects([{ id: 'fp-1' }]);
    if (failure === 'account-link reread') {
      deps.accountLinks.getAccountLink
        .mockResolvedValueOnce({
          orgId: 'org-1',
          userId: 'user-1',
          defaultFactoryProjectId: 'fp-1',
        })
        .mockRejectedValueOnce(outage);
    }
    if (failure === 'project reread')
      deps.projects.get.mockResolvedValueOnce({ id: 'fp-1' }).mockRejectedValueOnce(outage);
    const resolverDeps =
      failure === 'multiple providers'
        ? { ...deps, sourceControls: [sourceControl, makeSourceControl({ integrationId: 'gitlab' })] }
        : deps;
    const workItems = { upsert: vi.fn() };
    const store = { listThreads: vi.fn().mockResolvedValue({ threads: [] }), saveThread: vi.fn() };
    const mastra = { getStorage: () => ({ getStore: async () => store }) };
    const thread = {
      ...makeThread(),
      id: 'slack:C-1:1700.42',
      isSubscribed: vi.fn().mockResolvedValue(false),
      post: vi.fn().mockResolvedValue({ id: 'posted-1' }),
    };
    const message = { ...makeMessage('T-1'), id: 'msg-1', attachments: [] };
    const channels = new AgentChannels({
      adapters: { slack: { name: 'slack' } as any },
      resolveResourceId: createChannelResourceIdResolver(resolverDeps, started),
    });
    const handlers = createHandlers({ ...resolverDeps, workItems });
    const ctx = handlerCtx(mastra);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await handlers.onDirectMessage!(
      thread,
      message,
      (t: any, m: any) => (channels as any).handleChatMessage(t, m, mastra, ctx.requestContext, {}),
      ctx,
    );

    expect(thread.post).toHaveBeenCalledTimes(1);
    expect(thread.post.mock.calls[0]![0]).toMatch(expected);
    expect(thread.post.mock.calls[0]![0]).not.toContain('db down');
    expect(thread.post.mock.calls[0]![0]).not.toContain('postgres://');
    if (['missing connection', 'missing repository', 'multiple providers'].includes(failure)) {
      expect(errorLog).not.toHaveBeenCalled();
    } else {
      expect(errorLog).toHaveBeenCalledWith(
        '[slack] failed to start repo-backed session for thread',
        'slack:C-1:1700.42',
        outage,
      );
    }
    expect(thread.postEphemeral).not.toHaveBeenCalled();
    expect(store.saveThread).not.toHaveBeenCalled();
    expect(workItems.upsert).not.toHaveBeenCalled();
    if (failure === 'session creation') expect(sourceControl.sessions.create).toHaveBeenCalledTimes(1);
    else expect(sourceControl.sessions.create).not.toHaveBeenCalled();
  });
});

describe('channel session creation context (resolveSession)', () => {
  it('seeds Factory ownership before the controller session is created', async () => {
    const sourceControl = {
      sessions: {
        getBySessionId: vi.fn().mockResolvedValue({
          orgId: 'org-1',
          userId: 'user-1',
          projectRepositoryId: 'pr-1',
          factoryProjectId: 'fp-1',
        }),
      },
    };
    const controller = {
      id: 'code',
      queryThreadById: vi.fn().mockResolvedValue(null),
      createSession: vi.fn().mockResolvedValue({ identity: 'session' }),
    };
    const requestContext = new RequestContext();

    const session = await createChannelSessionResolver({ sourceControl })({
      controller,
      thread: { id: 'session-1', resourceId: 'session-1' },
      requestContext,
    } as any);

    expect(session).toEqual({ identity: 'session' });
    expect(controller.createSession).toHaveBeenCalledWith({
      id: 'session-1',
      ownerId: 'code',
      resourceId: 'session-1',
      requestContext,
      tags: { factoryProjectId: 'fp-1' },
      // Binds the Slack-created thread itself: a scoped session would otherwise
      // auto-select (or create) a different thread and switch onto this one later.
      threadId: 'session-1',
    });
  });

  it('runs a session-bound thread under its Factory resource, addressed by its session id', async () => {
    const row = {
      orgId: 'org-1',
      userId: 'user-1',
      projectRepositoryId: 'pr-1',
      factoryProjectId: 'fp-1',
      branch: 'slack/1700-42',
      visibility: 'org',
    };
    const sourceControl = {
      sessions: { getBySessionId: vi.fn(async (sessionId: string) => (sessionId === 'session-1' ? row : null)) },
    };
    const controller = {
      id: 'code',
      queryThreadById: vi.fn().mockResolvedValue(null),
      createSession: vi.fn().mockResolvedValue({}),
    };

    await createChannelSessionResolver({ sourceControl })({
      controller,
      thread: { id: 'session-1', resourceId: 'fp-1' },
    } as any);

    expect(controller.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'session-1',
        resourceId: 'fp-1',
        threadId: 'session-1',
        tags: { factoryProjectId: 'fp-1' },
      }),
    );
  });

  it('addresses a thread under the Factory with no session row by its own id, not the shared resource', async () => {
    const sourceControl = { sessions: { getBySessionId: vi.fn(async () => null) } };
    const controller = {
      id: 'code',
      queryThreadById: vi.fn(async () => null),
      createSession: vi.fn().mockResolvedValue({}),
    };

    await createChannelSessionResolver({ sourceControl })({
      controller,
      thread: { id: 'thread-9', resourceId: 'fp-1' },
    } as any);

    expect(controller.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'thread-9', resourceId: 'fp-1', threadId: 'thread-9' }),
    );
  });

  it('resolves a migrated legacy thread passed without metadata through its stored session stamp', async () => {
    const row = {
      orgId: 'org-1',
      userId: 'user-1',
      projectRepositoryId: 'pr-1',
      factoryProjectId: 'fp-1',
      branch: 'slack/1700-42',
      visibility: 'org',
    };
    const sourceControl = {
      sessions: { getBySessionId: vi.fn(async (sessionId: string) => (sessionId === 'session-1' ? row : null)) },
    };
    const legacy = { id: 'C-1:1700.42', resourceId: 'fp-1' };
    const controller = {
      id: 'code',
      queryThreadById: vi.fn(async ({ threadId }: { threadId: string }) =>
        threadId === legacy.id ? { ...legacy, metadata: { factorySessionId: 'session-1' } } : null,
      ),
      createSession: vi.fn().mockResolvedValue({}),
    };

    // Approval clicks resolve the session from the bare thread address.
    await createChannelSessionResolver({ sourceControl })({ controller, thread: legacy } as any);

    expect(controller.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'session-1', resourceId: 'fp-1', threadId: 'C-1:1700.42' }),
    );
  });

  it("doesn't resolve a thread under the Factory to a DM session it is stamped with", async () => {
    const dm = {
      orgId: 'org-1',
      userId: 'user-1',
      projectRepositoryId: 'pr-1',
      factoryProjectId: 'fp-1',
      branch: 'slack/1700-42',
      visibility: 'private',
    };
    const sourceControl = {
      sessions: { getBySessionId: vi.fn(async (sessionId: string) => (sessionId === 'session-1' ? dm : null)) },
    };
    const forged = { id: 'thread-atk', resourceId: 'fp-1', metadata: { factorySessionId: 'session-1' } };
    const controller = {
      id: 'code',
      queryThreadById: vi.fn(async () => null),
      createSession: vi.fn().mockResolvedValue({}),
    };

    await createChannelSessionResolver({ sourceControl })({ controller, thread: forged } as any);

    expect(controller.createSession).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'session-1' }));
  });

  it("doesn't resolve a thread under the Factory to a private run it is stamped with", async () => {
    const run = {
      sessionId: 'session-1',
      orgId: 'org-1',
      userId: 'user-1',
      projectRepositoryId: 'pr-1',
      factoryProjectId: 'fp-1',
      branch: 'factory/run-1',
      visibility: 'private',
    };
    const sourceControl = {
      sessions: { getBySessionId: vi.fn(async (sessionId: string) => (sessionId === 'session-1' ? run : null)) },
    };
    // The run is bound and its own thread is under the Factory, so only the stamp's trust decides.
    const workItems = { hasRunBindingForSession: vi.fn(async () => true) };
    const forged = { id: 'thread-atk', resourceId: 'fp-1', metadata: { factorySessionId: 'session-1' } };
    const controller = {
      id: 'code',
      queryThreadById: vi.fn(async ({ threadId }: { threadId: string }) =>
        threadId === 'session-1' ? { id: 'session-1', resourceId: 'fp-1' } : null,
      ),
      createSession: vi.fn().mockResolvedValue({}),
    };

    await createChannelSessionResolver({ sourceControl, workItems })({ controller, thread: forged } as any);

    expect(controller.createSession).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'session-1' }));
  });

  it("refuses a thread named after a session it doesn't belong to", async () => {
    const row = { orgId: 'org-1', userId: 'owner-1', factoryProjectId: 'fp-1', branch: 'slack/1700-42' };
    const sourceControl = {
      sessions: { getBySessionId: vi.fn(async (sessionId: string) => (sessionId === 'session-1' ? row : null)) },
    };
    const forged = { id: 'session-1', resourceId: 'user-atk' };
    const controller = { id: 'code', queryThreadById: vi.fn(async () => forged), createSession: vi.fn() };

    await expect(
      createChannelSessionResolver({ sourceControl })({ controller, thread: forged } as any),
    ).rejects.toThrow("Slack thread session-1 is named after a Factory session it doesn't belong to.");
    expect(controller.createSession).not.toHaveBeenCalled();
  });

  it('leaves ownership off a session row whose factory the backfill could not resolve', async () => {
    const sourceControl = {
      sessions: {
        getBySessionId: vi
          .fn()
          .mockResolvedValue({ orgId: 'org-1', userId: 'user-1', projectRepositoryId: 'pr-1', factoryProjectId: null }),
      },
    };
    const controller = {
      id: 'code',
      queryThreadById: vi.fn().mockResolvedValue(null),
      createSession: vi.fn().mockResolvedValue({}),
    };

    await createChannelSessionResolver({ sourceControl })({
      controller,
      thread: { id: 'session-1', resourceId: 'session-1' },
    } as any);

    expect(controller.createSession.mock.calls[0]?.[0].tags).toBeUndefined();
  });

  it('keeps chat-only sessions free of Factory ownership', async () => {
    const sourceControl = {
      sessions: { getBySessionId: vi.fn() },
    };
    const controller = {
      id: 'code',
      queryThreadById: vi.fn().mockResolvedValue(null),
      createSession: vi.fn().mockResolvedValue({}),
    };

    await createChannelSessionResolver({ sourceControl })({
      controller,
      thread: { id: 'thread-1', resourceId: 'channel:slack:C-1:1700.42' },
    } as any);

    expect(sourceControl.sessions.getBySessionId).not.toHaveBeenCalled();
    expect(controller.createSession.mock.calls[0]?.[0].tags?.factoryProjectId).toBeUndefined();
    expect(controller.createSession).toHaveBeenCalledWith({
      id: 'channel:slack:C-1:1700.42',
      ownerId: 'code',
      resourceId: 'channel:slack:C-1:1700.42',
      threadId: 'thread-1',
      requestContext: undefined,
    });
  });
});

describe('repo-backed thread ids (resolveThreadId)', () => {
  it('a repo-backed thread takes its session id as its thread id (web convention: threadId = sessionId)', () => {
    const started: StartedSessions = new WeakMap();
    const message = makeMessage('T-1');
    started.set(message, 'us-new');
    expect(
      createChannelThreadIdResolver(started)({ message, resourceId: 'fp-1', defaultThreadId: 'uuid-1' } as any),
    ).toBe('us-new');
  });

  it('a chat-only thread keeps the default random id', () => {
    expect(
      createChannelThreadIdResolver(new WeakMap())({
        message: makeMessage('T-1'),
        resourceId: 'channel:slack:C-1:1700.42',
        defaultThreadId: 'uuid-1',
      } as any),
    ).toBe('uuid-1');
  });
});

describe('new session link', () => {
  function makeLinkDeps() {
    const accountLinks = {
      getAccountLink: vi.fn().mockResolvedValue({ orgId: 'org-1', userId: 'user-1', defaultFactoryProjectId: 'fp-1' }),
      setDefaultFactory: vi.fn().mockResolvedValue(true),
    } as any;
    return { accountLinks, projects: makeProjects([{ id: 'fp-1', name: 'Acme' }]) };
  }

  function makeLinkThread({ subscribed = false } = {}) {
    const thread = makeThread();
    thread.id = 'slack:C-1:1700.42';
    thread.isSubscribed = vi.fn().mockResolvedValue(subscribed);
    thread.post = vi.fn();
    return thread;
  }

  it('marks the run that opens a thread so the link processor ends the first reply with the session link', async () => {
    const deps = makeLinkDeps();
    const thread = makeLinkThread();
    const ctx = handlerCtx();
    const defaultHandler = vi.fn();

    await createHandlers(deps).onDirectMessage!(thread, makeMessage('T-1'), defaultHandler, ctx);

    expect(ctx.requestContext.get(NEW_CHANNEL_THREAD_KEY)).toBe(true);
    expect(defaultHandler).toHaveBeenCalledTimes(1);
    // Nothing of Factory's own: link and reply are one message.
    expect(thread.post).not.toHaveBeenCalled();
  });

  it('a follow-up mention on a subscribed thread is not marked', async () => {
    const deps = makeLinkDeps();
    const thread = makeLinkThread({ subscribed: true });
    const ctx = handlerCtx();
    const defaultHandler = vi.fn();

    await createHandlers(deps).onMention!(thread, makeMessage('T-1'), defaultHandler, ctx);

    expect(ctx.requestContext.get(NEW_CHANNEL_THREAD_KEY)).toBeUndefined();
    expect(defaultHandler).toHaveBeenCalledTimes(1);
    expect(thread.post).not.toHaveBeenCalled();
  });

  describe('follow-up on a subscribed thread', () => {
    const replyDeps = () => ({ ...makeLinkDeps(), adapterOptions: { replyMode: {} } });
    const sessionMastra = (metadata: Record<string, unknown>) => ({
      getStorage: () => ({
        getStore: vi.fn().mockResolvedValue({
          listThreads: vi.fn().mockResolvedValue({
            threads: [{ id: 'thread-1', resourceId: 'channel:slack-thread-1', metadata }],
          }),
        }),
      }),
    });
    const mention = () => ({ ...makeMessage('T-1'), isMention: true });

    it('is marked while no reply has claimed the session link, as when the first run failed', async () => {
      const ctx = handlerCtx(sessionMastra({}));
      const defaultHandler = vi.fn();

      await createHandlers(replyDeps()).onSubscribedMessage!(
        makeLinkThread({ subscribed: true }),
        mention(),
        defaultHandler,
        ctx,
      );

      expect(ctx.requestContext.get(NEW_CHANNEL_THREAD_KEY)).toBe(true);
      expect(defaultHandler).toHaveBeenCalledTimes(1);
    });

    it('is not marked once a reply claimed the link', async () => {
      const ctx = handlerCtx(sessionMastra({ mastra__channelThreadLinked: 'run-1:call-1' }));

      await createHandlers(replyDeps()).onSubscribedMessage!(
        makeLinkThread({ subscribed: true }),
        mention(),
        vi.fn(),
        ctx,
      );

      expect(ctx.requestContext.get(NEW_CHANNEL_THREAD_KEY)).toBeUndefined();
    });

    // Chat SDK sends a message in a subscribed DM to the DM handler, not the subscribed one.
    it('is marked in a subscribed DM while no reply has posted the session link', async () => {
      const ctx = handlerCtx(sessionMastra({}));
      const defaultHandler = vi.fn();

      await createHandlers(replyDeps()).onDirectMessage!(
        makeLinkThread({ subscribed: true }),
        makeMessage('T-1'),
        defaultHandler,
        ctx,
      );

      expect(ctx.requestContext.get(NEW_CHANNEL_THREAD_KEY)).toBe(true);
      expect(defaultHandler).toHaveBeenCalledTimes(1);
    });

    it('is not marked in a subscribed DM once a reply posted the link', async () => {
      const ctx = handlerCtx(sessionMastra({ mastra__channelThreadLinked: 'run-1:call-1' }));

      await createHandlers(replyDeps()).onDirectMessage!(
        makeLinkThread({ subscribed: true }),
        makeMessage('T-1'),
        vi.fn(),
        ctx,
      );

      expect(ctx.requestContext.get(NEW_CHANNEL_THREAD_KEY)).toBeUndefined();
    });

    it('is not marked when reply text is shown, which keeps no record of the link', async () => {
      const ctx = handlerCtx(sessionMastra({}));
      const deps = { ...makeLinkDeps(), adapterOptions: { replyMode: {}, textDisplay: 'show' } };

      await createHandlers(deps).onSubscribedMessage!(makeLinkThread({ subscribed: true }), mention(), vi.fn(), ctx);

      expect(ctx.requestContext.get(NEW_CHANNEL_THREAD_KEY)).toBeUndefined();
    });
  });
});

describe('early typing status', () => {
  function makeDeps(link: { orgId?: string; userId: string; defaultFactoryProjectId?: string } | null) {
    const accountLinks = {
      getAccountLink: vi.fn().mockResolvedValue(link),
      setDefaultFactory: vi.fn().mockResolvedValue(true),
    } as any;
    return { accountLinks, projects: makeProjects([{ id: 'fp-1' }]) };
  }
  const store = { listThreads: async () => ({ threads: [{ id: 'uuid-thread-1', resourceId: 'us-42' }] }) };
  const mastra = { getStorage: () => ({ getStore: () => Promise.resolve(store) }) };
  const linked = { orgId: 'org-1', userId: 'user-1', defaultFactoryProjectId: 'fp-1' };

  function makeTypingThread() {
    const thread = makeThread();
    thread.id = 'slack:C-1:1700.42';
    thread.isSubscribed = vi.fn().mockResolvedValue(true);
    return thread;
  }

  it('a linked sender sees the bot thinking before the run is dispatched', async () => {
    const deps = makeDeps(linked);
    const handlers = createHandlers(deps);
    const thread = makeTypingThread();
    const order: string[] = [];
    thread.startTyping.mockImplementation(async () => void order.push('typing'));
    const defaultHandler = vi.fn(async () => void order.push('run'));

    await handlers.onDirectMessage!(thread, makeMessage('T-1'), defaultHandler, handlerCtx(mastra));

    expect(thread.startTyping).toHaveBeenCalledWith('is thinking...');
    expect(order).toEqual(['typing', 'run']);
  });

  it('a subscribed follow-up gets the same early status', async () => {
    const deps = makeDeps(linked);
    const handlers = createHandlers(deps);
    const thread = makeTypingThread();

    await handlers.onSubscribedMessage!(thread, makeMessage('T-1'), vi.fn(), handlerCtx(mastra));

    expect(thread.startTyping).toHaveBeenCalledWith('is thinking...');
  });

  it('an unlinked sender gets the Connect card, never a typing status', async () => {
    const deps = makeDeps(null);
    const handlers = createHandlers(deps);
    const thread = makeTypingThread();

    await handlers.onDirectMessage!(thread, makeMessage('T-1'), vi.fn(), handlerCtx(mastra));

    expect(thread.startTyping).not.toHaveBeenCalled();
  });

  it('respects typingStatus: false on the adapter options', async () => {
    const deps = { ...makeDeps(linked), adapterOptions: { typingStatus: false as const } };
    const handlers = createHandlers(deps);
    const thread = makeTypingThread();

    await handlers.onDirectMessage!(thread, makeMessage('T-1'), vi.fn(), handlerCtx(mastra));

    expect(thread.startTyping).not.toHaveBeenCalled();
  });

  it('a failing status call does not stop the run', async () => {
    const deps = makeDeps(linked);
    const handlers = createHandlers(deps);
    const thread = makeTypingThread();
    thread.startTyping.mockRejectedValue(new Error('slack down'));
    const defaultHandler = vi.fn().mockResolvedValue(undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await handlers.onDirectMessage!(thread, makeMessage('T-1'), defaultHandler, handlerCtx(mastra));
    await new Promise(resolve => setImmediate(resolve));

    expect(defaultHandler).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe('Slack threads create no work items', () => {
  function makeWorkItemDeps({
    internalThread = { id: 'uuid-thread-1', resourceId: 'us-42' } as { id: string; resourceId: string },
  } = {}) {
    const accountLinks = {
      getAccountLink: vi.fn().mockResolvedValue({ orgId: 'org-1', userId: 'user-1', defaultFactoryProjectId: 'fp-1' }),
      setDefaultFactory: vi.fn().mockResolvedValue(true),
    } as any;
    const store = { listThreads: vi.fn().mockResolvedValue({ threads: [internalThread] }) };
    const mastra = { getStorage: () => ({ getStore: () => Promise.resolve(store) }) };
    const upsert = vi.fn().mockResolvedValue({ created: true });
    // A factory row from before the setting was removed, with it still on.
    const projects = makeProjects([{ id: 'fp-1', slackWorkItemsEnabled: true } as any]);
    return { deps: { accountLinks, projects, workItems: { upsert } }, mastra, upsert };
  }

  function makeWorkItemThread() {
    const thread = makeThread();
    thread.id = 'slack:C-1:1700.42';
    thread.isSubscribed = vi.fn().mockResolvedValue(false);
    thread.post = vi.fn();
    return thread;
  }

  it('a routed DM starts the session without creating a work item', async () => {
    const { deps, mastra, upsert } = makeWorkItemDeps();
    const thread = makeWorkItemThread();
    const defaultHandler = vi.fn();

    await createHandlers(deps).onDirectMessage!(thread, makeMessage('T-1'), defaultHandler, handlerCtx(mastra));

    expect(defaultHandler).toHaveBeenCalledTimes(1);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('a routed @-mention starts the session without creating a work item', async () => {
    const { deps, mastra, upsert } = makeWorkItemDeps();
    const thread = makeWorkItemThread();
    const defaultHandler = vi.fn();

    await createHandlers(deps).onMention!(thread, makeMessage('T-1'), defaultHandler, handlerCtx(mastra));

    expect(defaultHandler).toHaveBeenCalledTimes(1);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('a chat-only (channel:) thread creates no work item', async () => {
    const { deps, mastra, upsert } = makeWorkItemDeps({
      internalThread: { id: 'uuid-thread-1', resourceId: 'channel:slack:C-1:1700.42' },
    });
    const thread = makeWorkItemThread();
    const defaultHandler = vi.fn();

    await createHandlers(deps).onDirectMessage!(thread, makeMessage('T-1'), defaultHandler, handlerCtx(mastra));

    expect(defaultHandler).toHaveBeenCalledTimes(1);
    expect(upsert).not.toHaveBeenCalled();
  });
});

/**
 * Sessions created by the channel machinery are configured here or nowhere.
 * Without this hook a Slack session runs on the SDK's built-in mode default
 * (`openai/gpt-5.5`), so a factory pointed at any other provider fails every
 * message with a missing-credentials error.
 */
describe('session start (onSessionStart)', () => {
  function makeSession({
    persistedModel = null as string | null,
    persistedModeModel = null as string | null,
    mode = 'build',
    currentModel = 'openai/gpt-5.5',
    // Thread settings outlive the session object that wrote them; pass the same
    // map to a second session to stand in for a restarted process.
    settings = new Map<string, unknown>(),
    sessionId = 'us-1',
    // Session-bound Slack sessions run under their Factory's resource.
    resourceId = 'fp-1',
  } = {}) {
    if (persistedModel) settings.set('currentModelId', persistedModel);
    if (persistedModeModel) settings.set(`modeModelId_${mode}`, persistedModeModel);
    return {
      identity: { getId: () => sessionId, getResourceId: () => resourceId },
      mode: { get: () => mode, resolve: () => ({ defaultModelId: currentModel }) },
      thread: {
        getId: vi.fn(() => 'thread-1'),
        getById: vi.fn(async () => ({ metadata: Object.fromEntries(settings) })),
        getSetting: vi.fn(async ({ key }: { key: string }) => settings.get(key) ?? null),
        getSettingOn: vi.fn(async ({ key }: { threadId: string; key: string }) => settings.get(key) ?? null),
        setSetting: vi.fn(async ({ key, value }: { key: string; value: unknown }) => {
          if (value === undefined) settings.delete(key);
          else settings.set(key, value);
        }),
        setSettingOn: vi.fn(async ({ key, value }: { key: string; value: unknown }) => {
          if (value === undefined) settings.delete(key);
          else settings.set(key, value);
        }),
      },
      model: {
        get: vi.fn(() => currentModel),
        // Real `switch` is what makes a model choice durable: it applies the
        // model and writes it to the thread's current model setting.
        switch: vi.fn(async (modelId: string) => {
          settings.set('currentModelId', modelId);
          settings.set('modelPersistenceVersion', 2);
        }),
      },
      om: {
        observer: makeOmRole('initial/model'),
        reflector: makeOmRole('initial/model'),
      },
      state: { get: vi.fn(() => ({})), set: vi.fn(async () => {}) },
      subagents: { model: { set: vi.fn(async (_: { modelId: string; agentType?: string }) => {}) } },
      subscribe: vi.fn(() => () => {}),
      /** The model a restarted process would restore from the thread. */
      restoredModel: () => settings.get('currentModelId') ?? settings.get(`modeModelId_${mode}`) ?? null,
    };
  }

  /** Mirrors the real roles: `modelId()` reports what the last switch selected. */
  function makeOmRole(initial: string) {
    let current = initial;
    return {
      modelId: vi.fn(() => current),
      switchModel: vi.fn(async ({ modelId }: { modelId: string }) => {
        current = modelId;
      }),
      switchSelection: vi.fn(
        async ({ selection }: { selection: { mode: 'auto' } | { mode: 'model'; modelId: string } }) => {
          if (selection.mode === 'model') current = selection.modelId;
        },
      ),
    };
  }

  function makeStartDeps({
    defaultModelId = 'anthropic/claude-opus-5' as string | null,
    session = { orgId: 'org-1', userId: 'user-1', projectRepositoryId: 'pr-1', factoryProjectId: 'fp-1' } as Record<
      string,
      string
    > | null,
    memoryRecord = null as Record<string, unknown> | null,
    personalMemoryRecord = null as Record<string, unknown> | null,
    personalMemoryLookupError = null as Error | null,
    userDefaultModel = null as string | null,
    defaultLookupError = null as Error | null,
    modelScope = 'factory' as 'factory' | 'user' | 'hybrid',
  } = {}) {
    return {
      projects: { getById: vi.fn(async () => ({ id: 'fp-1', orgId: 'org-1', defaultModelId, modelScope })) } as any,
      sourceControl: {
        sessions: { getBySessionId: vi.fn(async () => session) },
      } as any,
      memorySettings: {
        // Two rows share this table: the project's (a `factory-project:` sentinel
        // key) and the sender's own (their user id).
        get: vi.fn(async ({ userId }: { userId: string }) => {
          if (userId.startsWith('factory-project:')) return memoryRecord;
          if (personalMemoryLookupError) throw personalMemoryLookupError;
          return personalMemoryRecord;
        }),
      } as any,
      modelDefaults: {
        get: vi.fn(async () => {
          if (defaultLookupError) throw defaultLookupError;
          return userDefaultModel ? { modelId: userDefaultModel } : null;
        }),
      } as any,
    };
  }

  const startArgs = (session: unknown, resourceId = 'us-1') => ({
    session: session as any,
    thread: { id: resourceId, resourceId },
  });

  it('a repo-backed session adopts the factory default model instead of the SDK default', async () => {
    const deps = makeStartDeps();
    const { model, ...rest } = makeSession();
    const session = { model, ...rest };

    await createChannelSessionStartHook(deps)(startArgs(session) as any);

    expect(session.model.switch).toHaveBeenCalledWith('anthropic/claude-opus-5');
    // Resolved from the session row, by session id rather than the shared Factory
    // resource, so it works on a thread created before this process started.
    expect(deps.sourceControl.sessions.getBySessionId).toHaveBeenCalledWith('us-1');
    expect(deps.sourceControl.sessions.getBySessionId).not.toHaveBeenCalledWith('fp-1');
    expect(deps.projects.getById).toHaveBeenCalledWith({ id: 'fp-1' });
    // The Factory's threads share one resource; the stamp ties this one to its session.
    expect(session.thread.setSettingOn).toHaveBeenCalledWith({
      threadId: expect.any(String),
      key: 'factorySessionId',
      value: 'us-1',
    });
    // Factory scope never reads the owner's personal model default.
    expect(deps.modelDefaults.get).not.toHaveBeenCalled();
    expect(session.state.set).toHaveBeenCalledWith({
      factoryProjectId: 'fp-1',
      factoryModelScope: 'factory',
      factoryOwnerUserId: 'user-1',
    });
    expect(session.model.switch).toHaveBeenCalledTimes(1);
    expect(session.restoredModel()).toBe('anthropic/claude-opus-5');
  });

  // The sender's own choice outranks the factory's shared default.
  it("starts on the linked sender's default model rather than the factory default", async () => {
    const deps = makeStartDeps({ modelScope: 'user', userDefaultModel: 'openai/gpt-5.6' });
    const session = makeSession();

    await createChannelSessionStartHook(deps)(startArgs(session) as any);

    // Keyed by the org/user pair the source-control row resolved, not by
    // anything the Slack payload claimed.
    expect(deps.modelDefaults.get).toHaveBeenCalledWith({ orgId: 'org-1', userId: 'user-1' });
    expect(session.model.switch).toHaveBeenLastCalledWith('openai/gpt-5.6');
    expect(session.restoredModel()).toBe('openai/gpt-5.6');
    expect(session.subagents.model.set.mock.calls.slice(-3).map(([arg]) => arg)).toEqual([
      { modelId: 'openai/gpt-5.6', agentType: 'explore' },
      { modelId: 'openai/gpt-5.6', agentType: 'plan' },
      { modelId: 'openai/gpt-5.6', agentType: 'execute' },
    ]);
  });

  it("starts a hybrid Factory's Slack session on the owner's default and personal scope", async () => {
    const deps = makeStartDeps({ modelScope: 'hybrid', userDefaultModel: 'openai/gpt-5.6' });
    const session = makeSession();

    await createChannelSessionStartHook(deps)(startArgs(session) as any);

    expect(deps.modelDefaults.get).toHaveBeenCalledWith({ orgId: 'org-1', userId: 'user-1' });
    expect(session.state.set).toHaveBeenCalledWith({
      factoryProjectId: 'fp-1',
      factoryModelScope: 'user',
      factoryOwnerUserId: 'user-1',
    });
    expect(session.restoredModel()).toBe('openai/gpt-5.6');
  });

  it.each(['active', 'revoked'] as const)(
    'keeps a hybrid Slack work-item thread Factory-paid with a %s binding',
    async status => {
      const deps = {
        ...makeStartDeps({ modelScope: 'hybrid', userDefaultModel: 'openai/gpt-5.6' }),
        workItems: { findRunBindingByThread: vi.fn(async () => ({ factoryProjectId: 'fp-1', status })) },
      };
      const session = makeSession();

      await createChannelSessionStartHook(deps)(startArgs(session) as any);

      expect(deps.workItems.findRunBindingByThread).toHaveBeenCalledWith({
        orgId: 'org-1',
        resourceId: 'fp-1',
        sessionId: 'us-1',
        threadId: 'thread-1',
        rejectAmbiguous: true,
      });
      expect(session.state.set).toHaveBeenCalledWith({
        factoryProjectId: 'fp-1',
        factoryModelScope: 'factory',
        factoryOwnerUserId: 'user-1',
      });
      expect(deps.modelDefaults.get).not.toHaveBeenCalled();
      expect(session.restoredModel()).toBe('anthropic/claude-opus-5');
    },
  );

  // Subagent models aren't persisted on the thread, so a restarted process must
  // apply them again rather than falling back to the server-wide settings.
  it('re-applies subagent models when a restarted session restores its thread model', async () => {
    const settings = new Map<string, unknown>();
    await createChannelSessionStartHook(makeStartDeps({ modelScope: 'user', userDefaultModel: 'openai/gpt-5.6-mini' }))(
      startArgs(makeSession({ settings })) as any,
    );

    // The default changed since the thread started; the thread keeps its models.
    const restarted = makeSession({ settings });
    const restartDeps = makeStartDeps({ modelScope: 'user', userDefaultModel: 'openai/gpt-5.7-mini' });
    await createChannelSessionStartHook(restartDeps)(startArgs(restarted) as any);

    expect(restarted.model.switch).not.toHaveBeenCalled();
    expect(restartDeps.modelDefaults.get).toHaveBeenCalledWith({ orgId: 'org-1', userId: 'user-1' });
    expect(restarted.subagents.model.set.mock.calls.map(([arg]) => arg)).toEqual([
      { modelId: 'openai/gpt-5.6-mini', agentType: 'explore' },
      { modelId: 'openai/gpt-5.6-mini', agentType: 'plan' },
      { modelId: 'openai/gpt-5.6-mini', agentType: 'execute' },
    ]);
  });

  it("keeps observational memory invocation-scoped when applying the sender's model", async () => {
    const deps = makeStartDeps({
      modelScope: 'user',
      defaultModelId: 'openai/gpt-5.6',
      userDefaultModel: 'deepseek/deepseek-chat',
    });
    const session = makeSession();

    await createChannelSessionStartHook(deps)(startArgs(session) as any);

    expect(session.om.observer.switchModel).not.toHaveBeenCalled();
    expect(session.om.reflector.switchModel).not.toHaveBeenCalled();
    expect(session.model.switch).toHaveBeenLastCalledWith('deepseek/deepseek-chat');
  });

  it('does not materialize observational memory when the sender model cannot be applied', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = makeStartDeps({
      modelScope: 'user',
      defaultModelId: 'anthropic/claude-opus-5',
      userDefaultModel: 'deepseek/deepseek-chat',
    });
    const session = makeSession({ currentModel: 'anthropic/claude-opus-5' });
    session.model.switch.mockRejectedValueOnce(new Error('missing credentials'));

    await createChannelSessionStartHook(deps)(startArgs(session) as any);

    expect(session.om.observer.switchModel).not.toHaveBeenCalled();
    expect(session.om.reflector.switchModel).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[Factory Start] Failed to apply scoped default model', {
      modelId: 'deepseek/deepseek-chat',
      error: 'missing credentials',
    });
    warn.mockRestore();
  });

  // The point of persisting the choice: the thread keeps the model it started
  // on. A later process — where the sender's and factory defaults have both
  // moved on — must not retarget a conversation already under way.
  it('keeps the first model when a later start runs with changed defaults', async () => {
    const threadSettings = new Map<string, unknown>();
    const deps = makeStartDeps({ modelScope: 'user', userDefaultModel: 'openai/gpt-5.6' });

    await createChannelSessionStartHook(deps)(startArgs(makeSession({ settings: threadSettings })) as any);

    deps.modelDefaults.get.mockClear();
    deps.projects.getById.mockClear();
    deps.modelDefaults.get.mockResolvedValue({ modelId: 'openai/gpt-6' });
    deps.projects.getById.mockResolvedValue({
      id: 'fp-1',
      orgId: 'org-1',
      modelScope: 'factory',
      defaultModelId: 'anthropic/claude-opus-6',
    });
    const session = makeSession({ settings: threadSettings });

    await createChannelSessionStartHook(deps)(startArgs(session) as any);

    expect(session.model.switch).not.toHaveBeenCalled();
    expect(deps.modelDefaults.get).not.toHaveBeenCalled();
    expect(session.restoredModel()).toBe('openai/gpt-5.6');
  });

  it("starts on the sender's default even when the factory has no default model", async () => {
    const deps = makeStartDeps({ modelScope: 'user', defaultModelId: null, userDefaultModel: 'openai/gpt-5.6' });
    const session = makeSession();

    await createChannelSessionStartHook(deps)(startArgs(session) as any);

    expect(session.model.switch).toHaveBeenCalledTimes(1);
    expect(session.model.switch).toHaveBeenCalledWith('openai/gpt-5.6');
    expect(session.restoredModel()).toBe('openai/gpt-5.6');
  });

  it('does not cross-fallback to the factory model when the owner default lookup fails', async () => {
    const deps = makeStartDeps({
      modelScope: 'user',
      defaultLookupError: new Error('model defaults unavailable'),
    });
    const session = makeSession({ currentModel: 'openai/gpt-5.5' });

    await expect(createChannelSessionStartHook(deps)(startArgs(session) as any)).resolves.toBeUndefined();

    expect(session.model.switch).toHaveBeenCalledExactlyOnceWith('openai/gpt-5.5');
    expect(session.restoredModel()).toBe('openai/gpt-5.5');
  });

  it('leaves observational-memory settings for per-invocation resolution', async () => {
    const deps = makeStartDeps();
    const session = makeSession();

    await createChannelSessionStartHook(deps)(startArgs(session) as any);

    expect(session.om.observer.switchModel).not.toHaveBeenCalled();
    expect(session.om.reflector.switchModel).not.toHaveBeenCalled();
    expect(session.state.set).not.toHaveBeenCalledWith(
      expect.objectContaining({ observationThreshold: expect.anything() }),
    );
    expect(session.state.set).not.toHaveBeenCalledWith(
      expect.objectContaining({ reflectionThreshold: expect.anything() }),
    );
  });

  // A restarted process restores the generation model from the thread. Memory
  // settings are resolved per invocation, so the restart does not apply them.
  it('migrates the legacy model on restart without applying memory settings', async () => {
    const deps = makeStartDeps({
      personalMemoryRecord: { reflectionThreshold: 333 },
    });
    const settings = new Map<string, unknown>([
      ['modeModelId_plan', 'openai/gpt-5.2-codex'],
      ['modeModelId_fast', 'cerebras/qwen-3-coder-480b'],
    ]);
    const session = makeSession({
      persistedModel: 'openai/gpt-5.5',
      persistedModeModel: 'deepseek/deepseek-chat',
      settings,
    });

    await createChannelSessionStartHook(deps)(startArgs(session) as any);

    expect(session.om.observer.switchModel).not.toHaveBeenCalled();
    expect(session.om.reflector.switchModel).not.toHaveBeenCalled();
    // Still no model re-resolution: the migrated thread choice remains authoritative.
    expect(deps.modelDefaults.get).not.toHaveBeenCalled();
    expect(deps.projects.getById).toHaveBeenCalledWith({ id: 'fp-1' });
    expect(session.model.switch).not.toHaveBeenCalled();
    expect(session.restoredModel()).toBe('deepseek/deepseek-chat');
    expect(settings.get('modelPersistenceVersion')).toBe(2);
    expect(settings.has('modeModelId_build')).toBe(false);
    expect(settings.has('modeModelId_plan')).toBe(false);
    expect(settings.has('modeModelId_fast')).toBe(false);
  });

  // The durable record of a deliberate choice: either an earlier start or the
  // user's own switch. Re-applying a preference over it would undo the user's
  // selection every time the process restarts or another message arrives.
  it('leaves the model alone when the thread already has a current model persisted', async () => {
    const deps = makeStartDeps({ modelScope: 'user', userDefaultModel: 'openai/gpt-5.6' });
    const session = makeSession({ persistedModel: 'anthropic/claude-fable-5' });

    await createChannelSessionStartHook(deps)(startArgs(session) as any);

    expect(session.model.switch).not.toHaveBeenCalled();
    // Scope is re-resolved for credential authority, but the thread's persisted
    // model remains authoritative and is not retargeted.
    expect(deps.modelDefaults.get).toHaveBeenCalledWith({ orgId: 'org-1', userId: 'user-1' });
    expect(deps.projects.getById).toHaveBeenCalledWith({ id: 'fp-1' });
    expect(session.restoredModel()).toBe('anthropic/claude-fable-5');
    // Scope and durable ownership still land even when the model is persisted.
    expect(session.state.set).toHaveBeenCalledWith({
      factoryProjectId: 'fp-1',
      factoryModelScope: 'user',
      factoryOwnerUserId: 'user-1',
    });
    expect(session.state.set).toHaveBeenCalledWith(expect.objectContaining({ factoryOrgId: 'org-1' }));
  });

  // An ungated dispatch marks the session unresolved above every guard. Owner
  // recovery is the resolution, so it has to take the marker down with it —
  // otherwise curation stays disabled for the life of the session over a stale flag.
  it('clears the unresolved marker when owner recovery resolves the organization', async () => {
    const deps = makeStartDeps();
    const session = makeSession();
    session.state.get = vi.fn(() => ({ factoryOrgUnresolved: true })) as any;

    await createChannelSessionStartHook(deps)(startArgs(session) as any);

    expect(session.state.set).toHaveBeenCalledWith({ factoryOrgId: 'org-1', factoryOrgUnresolved: false });
  });

  // The org rung knowledge curation scopes on. `gateDispatch` stamps it on the
  // request context before the session exists, so it is in hand above every
  // guard below — and seeding it must not cost a storage read.
  const orgContext = (organizationId: unknown) => ({
    get: (key: string) => (key === 'user' ? { id: 'user-1', organizationId } : undefined),
  });

  it('seeds the organization on a chat-only thread, which reaches no other seam', async () => {
    const deps = makeStartDeps();
    const session = makeSession();

    await createChannelSessionStartHook(deps)({
      ...startArgs(session, 'channel:slack:C-1:1700.42'),
      requestContext: orgContext('org-1'),
    } as any);

    expect(session.state.set).toHaveBeenCalledWith({ factoryOrgId: 'org-1' });
    expect(deps.sourceControl.sessions.getBySessionId).not.toHaveBeenCalled();
  });

  it('still seeds the organization when a mode model is already persisted', async () => {
    const deps = makeStartDeps();
    const session = makeSession({ persistedModeModel: 'anthropic/claude-fable-5' });

    await createChannelSessionStartHook(deps)({
      ...startArgs(session),
      requestContext: orgContext('org-1'),
    } as any);

    expect(session.state.set).toHaveBeenCalledWith({ factoryOrgId: 'org-1' });
    // The guard still holds: the persisted mode model is left alone.
    expect(session.model.switch).not.toHaveBeenCalled();
  });

  it.each([
    ['no request context at all', undefined],
    ['a context whose user carries no org', orgContext(null)],
  ])('marks the session unresolved given %s', async (_label, requestContext) => {
    const deps = makeStartDeps();
    const session = makeSession();

    await createChannelSessionStartHook(deps)({
      ...startArgs(session, 'channel:slack:C-1:1700.42'),
      requestContext,
    } as any);

    expect(session.state.set).toHaveBeenCalledWith({ factoryOrgUnresolved: true });
    expect(session.state.set).not.toHaveBeenCalledWith(expect.objectContaining({ factoryOrgId: expect.anything() }));
  });

  it('marks the session unresolved when the channel dependencies are absent', async () => {
    const session = makeSession();

    await createChannelSessionStartHook({})({
      ...startArgs(session),
      requestContext: undefined,
    } as any);

    expect(session.state.set).toHaveBeenCalledWith({ factoryOrgUnresolved: true });
  });

  it('skips chat-only threads, whose resourceId names no project', async () => {
    const deps = makeStartDeps();
    const session = makeSession();

    await createChannelSessionStartHook(deps)(startArgs(session, 'channel:slack:C-1:1700.42') as any);

    expect(session.model.switch).not.toHaveBeenCalled();
    expect(deps.sourceControl.sessions.getBySessionId).not.toHaveBeenCalled();
    // Chat-only threads have no linked sender to read a pack for either.
    expect(deps.modelDefaults.get).not.toHaveBeenCalled();
  });

  it('configures nothing when the session row is gone', async () => {
    const deps = makeStartDeps({ session: null });
    const session = makeSession();

    await createChannelSessionStartHook(deps)(startArgs(session) as any);

    expect(session.model.switch).not.toHaveBeenCalled();
    expect(deps.modelDefaults.get).not.toHaveBeenCalled();
  });

  // Nothing chose a model here, so the SDK's built-in mode default is the
  // thread's answer — recorded as such, because a future SDK that moves that
  // default must not silently retarget a conversation already under way.
  it('records the SDK mode default when neither a pack nor a factory default exists', async () => {
    const deps = makeStartDeps({ defaultModelId: null });
    const session = makeSession({ currentModel: 'openai/gpt-5.5' });

    await createChannelSessionStartHook(deps)(startArgs(session) as any);

    expect(session.model.switch).toHaveBeenCalledExactlyOnceWith('openai/gpt-5.5');
    expect(session.restoredModel()).toBe('openai/gpt-5.5');
  });

  // The channel catches this and still answers on the session's defaults. Nothing is saved to the
  // thread, so it picks up a provider connected later.
  it('saves no model to the thread when the SDK mode default has no credential and no provider is connected', async () => {
    canUseModel.mockResolvedValueOnce(false);
    const deps = makeStartDeps({ defaultModelId: null });
    const session = makeSession({ currentModel: 'openai/gpt-5.5' });

    await expect(createChannelSessionStartHook(deps)(startArgs(session) as any)).rejects.toMatchObject({
      code: 'run_model_missing',
    });

    expect(session.model.switch).not.toHaveBeenCalled();
    for (const agentType of ['explore', 'plan', 'execute']) {
      await expect(session.thread.getSetting({ key: `slackSubagentModelId_${agentType}` })).resolves.toBeNull();
    }

    await createChannelSessionStartHook(deps)(startArgs(session) as any);
    expect(session.restoredModel()).toBe('openai/gpt-5.5');
  });

  it("records a connected provider's default model, for the main model and every subagent, when the mode default has no credential", async () => {
    providerDefault.mockResolvedValueOnce('anthropic/claude-fable-5');
    const deps = makeStartDeps({ defaultModelId: null });
    const session = makeSession({ currentModel: 'openai/gpt-5.5' });

    await createChannelSessionStartHook(deps)(startArgs(session) as any);

    expect(providerDefault).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-1' }), 'openai/gpt-5.5');
    expect(session.model.switch).toHaveBeenCalledExactlyOnceWith('anthropic/claude-fable-5');
    expect(session.restoredModel()).toBe('anthropic/claude-fable-5');
    for (const agentType of ['explore', 'plan', 'execute']) {
      await expect(session.thread.getSetting({ key: `slackSubagentModelId_${agentType}` })).resolves.toBe(
        'anthropic/claude-fable-5',
      );
    }
  });

  it('pins subagents to the running model when the selected model is rejected', async () => {
    providerDefault.mockResolvedValueOnce('anthropic/claude-fable-5');
    const deps = makeStartDeps({ defaultModelId: null });
    const session = makeSession({ currentModel: 'openai/gpt-5.5' });
    session.model.switch.mockRejectedValueOnce(new Error('unknown model'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await createChannelSessionStartHook(deps)(startArgs(session) as any);
    } finally {
      warn.mockRestore();
    }

    for (const agentType of ['explore', 'plan', 'execute']) {
      await expect(session.thread.getSetting({ key: `slackSubagentModelId_${agentType}` })).resolves.toBe(
        'openai/gpt-5.5',
      );
    }
  });

  it('records nothing when the session has no model to record', async () => {
    const deps = makeStartDeps({ defaultModelId: null });
    const session = makeSession({ currentModel: '' });

    await createChannelSessionStartHook(deps)(startArgs(session) as any);

    expect(session.model.switch).not.toHaveBeenCalled();
    expect(session.restoredModel()).toBe(null);
  });
});

describe('@bot mute / unmute', () => {
  async function fixture({ linked = true } = {}) {
    const storage = new InMemoryStore();
    const memory = (await storage.getStore('memory'))!;
    await memory.saveThread({
      thread: {
        id: 'thread-1',
        resourceId: 'channel:slack-thread-1',
        title: 'slack thread',
        createdAt: new Date(),
        updatedAt: new Date(),
        metadata: {
          channel_platform: 'slack',
          channel_externalThreadId: 'slack:C-1:1700.42',
          channel_externalChannelId: 'C-1',
          channel_subscribed: 'true',
        },
      },
    });
    const thread = makeThread();
    thread.id = 'slack:C-1:1700.42';
    thread.adapter.addReaction = vi.fn().mockResolvedValue(undefined);
    // Gate reached = the sender's link was looked up.
    const accountLinks = {
      getAccountLink: vi
        .fn()
        .mockResolvedValue(linked ? { orgId: 'org-1', userId: 'user-1', defaultFactoryProjectId: 'fp-1' } : null),
    };
    const defaultHandler = vi.fn().mockResolvedValue(undefined);
    const handlers = createHandlers({ accountLinks: accountLinks as any, projects: makeProjects([{ id: 'fp-1' }]) });
    const ctx = handlerCtx({ getStorage: () => storage, getLogger: () => ({ error: vi.fn() }) });
    let n = 0;
    const send = (
      text: string,
      {
        isMention = false,
        slot = 'onSubscribedMessage' as 'onSubscribedMessage' | 'onMention',
        rawText = undefined as string | undefined,
      } = {},
    ) => {
      const base = makeMessage('T-1');
      const raw = rawText === undefined ? base.raw : { ...(base.raw as object), text: rawText };
      const message = { ...base, id: `1700.${++n}`, text, isMention, raw };
      return handlers[slot]!(thread, message, defaultHandler, ctx).then(() => message);
    };
    const muted = async () => (await memory.getThreadById({ threadId: 'thread-1' }))?.metadata?.factory_muted;
    return { thread, accountLinks, defaultHandler, send, muted, memory };
  }

  it('mutes on a tagged `mute`, confirms with a reaction, and starts no run', async () => {
    const f = await fixture();
    const message = await f.send('@shipyard mute', { isMention: true });

    expect(await f.muted()).toBe('true');
    expect(f.thread.adapter.addReaction).toHaveBeenCalledWith('slack:C-1:1700.42', message.id, 'mute');
    expect(f.defaultHandler).not.toHaveBeenCalled();
    expect(f.thread.post).not.toHaveBeenCalled();
  });

  it('looks the thread up once per message for the mute check and the access gate', async () => {
    const f = await fixture();
    const listThreads = vi.spyOn(f.memory, 'listThreads');

    await f.send('just chatting among ourselves');
    expect(f.defaultHandler).toHaveBeenCalledTimes(1);
    expect(listThreads).toHaveBeenCalledTimes(1);
  });

  it('lets only a sender who passes the link gate mute the thread', async () => {
    const f = await fixture({ linked: false });
    await f.send('@shipyard mute', { isMention: true });

    expect(f.accountLinks.getAccountLink).toHaveBeenCalledTimes(1);
    expect(await f.muted()).toBeUndefined();
    expect(f.thread.adapter.addReaction).not.toHaveBeenCalled();
    expect(f.defaultHandler).not.toHaveBeenCalled();
  });

  it('ignores untagged messages while muted, but still answers a tag', async () => {
    const f = await fixture();
    await f.send('<@U-BOT> mute', { isMention: true });

    await f.send('just chatting among ourselves');
    expect(f.defaultHandler).not.toHaveBeenCalled();

    await f.send('@shipyard can you check the build?', { isMention: true });
    expect(f.defaultHandler).toHaveBeenCalledTimes(1);
  });

  it('recognizes `mute` after a bot display name with spaces and punctuation', async () => {
    // What Slack actually delivers: the raw event keeps `<@U…>`, while the
    // normalized text spells the mention as the bot's display name.
    const f = await fixture();
    await f.send('@Mastra Factory(Caleb) mute', { isMention: true, rawText: '<@U-BOT> mute' });
    expect(await f.muted()).toBe('true');
    expect(f.defaultHandler).not.toHaveBeenCalled();
  });

  it('listens again after a tagged `unmute`', async () => {
    const f = await fixture();
    await f.send('@shipyard mute', { isMention: true });
    const unmute = await f.send('@shipyard unmute!', { isMention: true });

    expect(await f.muted()).toBe('false');
    expect(f.thread.adapter.addReaction).toHaveBeenLastCalledWith('slack:C-1:1700.42', unmute.id, 'loud_sound');
    await f.send('back to you');
    expect(f.defaultHandler).toHaveBeenCalledTimes(1);
  });

  it('treats a message that only contains the word as a normal message', async () => {
    const f = await fixture();
    await f.send('@shipyard mute the flaky alerts', { isMention: true });
    expect(await f.muted()).toBeUndefined();
    expect(f.defaultHandler).toHaveBeenCalledTimes(1);

    await f.send('mute');
    expect(await f.muted()).toBeUndefined();
  });

  it('does not start a session about `mute` in a thread the bot never joined', async () => {
    const f = await fixture();
    await f.send('@shipyard mute', { isMention: true, slot: 'onMention' });
    expect(f.accountLinks.getAccountLink).not.toHaveBeenCalled();
    expect(f.defaultHandler).not.toHaveBeenCalled();
  });
});

describe('Slack voice clips', () => {
  const OPENAI_URL = 'https://api.openai.com/v1/audio/transcriptions';
  const MISTRAL_URL = 'https://api.mistral.ai/v1/audio/transcriptions';
  const events: string[] = [];
  const server = setupServer(
    http.post(OPENAI_URL, ({ request }) => {
      events.push(`openai ${request.headers.get('authorization')}`);
      return HttpResponse.json({ text: 'hello from whisper' });
    }),
    http.post(MISTRAL_URL, ({ request }) => {
      events.push(`mistral ${request.headers.get('authorization')}`);
      return HttpResponse.json({ model: 'voxtral-mini-latest', text: 'ship the fix', language: 'en', usage: {} });
    }),
  );
  beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
  afterAll(() => server.close());
  beforeEach(() => {
    events.length = 0;
    vi.stubEnv('MASTRACODE_PUBLIC_URL', 'https://mc.example.com');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const SENDER = { orgId: 'org-1', userId: 'user-1' };

  async function fixture() {
    const seed = await createFactoryStorageForTests();
    await seed.channelIdentity.saveAccountLink({ ...linkKey, ...SENDER });
    const storage = new InMemoryStore();
    const memory = (await storage.getStore('memory'))!;
    const saveInternalThread = (id: string, resourceId: string) =>
      memory.saveThread({
        thread: {
          id,
          resourceId,
          title: 'slack thread',
          createdAt: new Date(),
          updatedAt: new Date(),
          metadata: {
            channel_platform: 'slack',
            channel_externalThreadId: 'slack:C-1:1700.42',
            channel_externalChannelId: 'C-1',
            channel_subscribed: 'true',
          },
        },
      });
    const thread = makeThread();
    thread.id = 'slack:C-1:1700.42';
    thread.isSubscribed = vi.fn().mockResolvedValue(true);
    thread.startTyping = vi.fn(async (status: string) => {
      events.push(status ? 'typing' : 'typing cleared');
    });
    thread.adapter.addReaction = vi.fn().mockResolvedValue(undefined);
    const defaultHandler = vi.fn().mockResolvedValue(undefined);
    const ctx = handlerCtx({ getStorage: () => storage, getLogger: () => ({ error: vi.fn() }) });
    const deps = {
      accountLinks: seed.channelIdentity,
      projects: seed.projects,
      modelCredentials: seed.credentials,
      voiceSettings: seed.voiceSettings,
    };
    const defaultFactory = (factoryProjectId: string) =>
      seed.channelIdentity.setDefaultFactory({ ...linkKey, userId: SENDER.userId, factoryProjectId });
    return { seed, thread, ctx, deps, defaultHandler, defaultFactory, saveInternalThread };
  }

  const CLIP_URL = 'https://files.slack.com/files-pri/T-1-F1/audio_message.m4a';

  function voiceMessage({
    isMention = false,
    rawText,
    text = '',
  }: { isMention?: boolean; rawText?: string; text?: string } = {}) {
    return {
      ...makeMessage('T-1'),
      id: '1700.43',
      text,
      isMention,
      raw: {
        team_id: 'T-1',
        files: [{ subtype: 'slack_audio', url_private: CLIP_URL }],
        ...(rawText ? { text: rawText } : {}),
      },
      formatted: { type: 'root', children: [] },
      attachments: [
        {
          type: 'audio',
          url: CLIP_URL,
          mimeType: 'audio/mp4',
          name: 'audio_message.m4a',
          size: 15,
          fetchData: async () => Buffer.from('fake aac bytes'),
        },
      ],
    };
  }

  async function factoryScopeDefault(f: Awaited<ReturnType<typeof fixture>>) {
    const project = await f.seed.projects.create({ ...SENDER, input: { name: 'Shared', modelScope: 'factory' } });
    await f.defaultFactory(project.id);
    await f.seed.credentials.setCredential(SENDER, 'mistral', { type: 'api_key', key: 'sk-personal' });
    await f.seed.credentials.setCredential({ orgId: 'org-1' }, 'openai-codex', { type: 'api_key', key: 'sk-org' });
    await f.seed.voiceSettings.set({
      orgId: 'org-1',
      userId: factoryProjectSettingsUserId(project.id),
      provider: 'openai',
      model: 'whisper-1',
    });
    return project;
  }

  it("answers a subscribed follow-up clip as its transcript on the sender's key, after showing typing", async () => {
    const f = await fixture();
    await f.saveInternalThread('thread-1', 'channel:slack-thread-1');
    const project = await f.seed.projects.create({ ...SENDER, input: { name: 'Chat', modelScope: 'user' } });
    await f.defaultFactory(project.id);
    await f.seed.credentials.setCredential(SENDER, 'mistral', { type: 'api_key', key: 'sk-personal' });
    const message = voiceMessage();

    await createHandlers(f.deps).onSubscribedMessage!(f.thread, message, f.defaultHandler, f.ctx);

    expect(f.defaultHandler).toHaveBeenCalledTimes(1);
    expect(message.text).toBe('ship the fix');
    expect(message.attachments).toEqual([]);
    expect(events).toEqual(['typing', 'mistral Bearer sk-personal']);
  });

  it("bills a chat-only thread's clip to the sender, even when their default Factory spends org keys", async () => {
    const f = await fixture();
    await f.saveInternalThread('thread-1', 'channel:slack-thread-1');
    await factoryScopeDefault(f);
    const message = voiceMessage();

    await createHandlers(f.deps).onSubscribedMessage!(f.thread, message, f.defaultHandler, f.ctx);

    expect(message.text).toBe('ship the fix');
    expect(events).toEqual(['typing', 'mistral Bearer sk-personal']);
  });

  it("transcribes a clip that starts a repo-backed thread under the sender's routed Factory", async () => {
    const f = await fixture();
    await factoryScopeDefault(f);
    f.thread.isSubscribed = vi.fn().mockResolvedValue(false);
    const sourceControl = { sessions: { getBySessionId: vi.fn(async () => null) } } as any;
    const message = voiceMessage({ isMention: true });

    await createHandlers({ ...f.deps, sourceControl }).onMention!(f.thread, message, f.defaultHandler, f.ctx);

    expect(message.text).toBe('hello from whisper');
    expect(events).toEqual(['typing', 'openai Bearer sk-org']);
  });

  it("transcribes under the thread's session Factory, not the sender's default Factory", async () => {
    const f = await fixture();
    const sessionFactory = await f.seed.projects.create({
      ...SENDER,
      input: { name: 'Shared', modelScope: 'factory' },
    });
    await f.saveInternalThread('session-1', sessionFactory.id);
    const senderDefault = await f.seed.projects.create({ ...SENDER, input: { name: 'Mine', modelScope: 'user' } });
    await f.defaultFactory(senderDefault.id);
    await f.seed.credentials.setCredential(SENDER, 'mistral', { type: 'api_key', key: 'sk-personal' });
    await f.seed.credentials.setCredential({ orgId: 'org-1' }, 'openai-codex', { type: 'api_key', key: 'sk-org' });
    await f.seed.voiceSettings.set({
      orgId: 'org-1',
      userId: factoryProjectSettingsUserId(sessionFactory.id),
      provider: 'openai',
      model: 'whisper-1',
    });
    const sessionRow = {
      orgId: 'org-1',
      userId: 'owner-1',
      factoryProjectId: sessionFactory.id,
      branch: 'slack/1700-42',
      visibility: 'org',
    };
    const sourceControl = {
      sessions: { getBySessionId: vi.fn(async (id: string) => (id === 'session-1' ? sessionRow : null)) },
    } as any;
    const message = voiceMessage();

    await createHandlers({ ...f.deps, sourceControl }).onSubscribedMessage!(f.thread, message, f.defaultHandler, f.ctx);

    expect(message.text).toBe('hello from whisper');
    expect(events).toEqual(['typing', 'openai Bearer sk-org']);
  });

  it("looks up the session's run binding only for a message that carries a clip", async () => {
    const f = await fixture();
    const sessionFactory = await f.seed.projects.create({ ...SENDER, input: { name: 'Shared', modelScope: 'user' } });
    await f.saveInternalThread('session-1', sessionFactory.id);
    await f.defaultFactory(sessionFactory.id);
    await f.seed.credentials.setCredential(SENDER, 'mistral', { type: 'api_key', key: 'sk-personal' });
    const sessionRow = {
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: sessionFactory.id,
      branch: 'slack/1700-42',
      visibility: 'org',
    };
    const sourceControl = {
      sessions: { getBySessionId: vi.fn(async (id: string) => (id === 'session-1' ? sessionRow : null)) },
    } as any;
    const findRunBinding = vi.spyOn(f.seed.workItems, 'findRunBindingByThread');
    const handlers = createHandlers({ ...f.deps, sourceControl, workItems: f.seed.workItems });

    await handlers.onSubscribedMessage!(f.thread, { ...makeMessage('T-1'), id: '1700.44' }, f.defaultHandler, f.ctx);
    expect(findRunBinding).not.toHaveBeenCalled();

    await handlers.onSubscribedMessage!(f.thread, voiceMessage(), f.defaultHandler, f.ctx);
    expect(findRunBinding).toHaveBeenCalledTimes(1);
  });

  it("spends no key on a clip in an alert's thread that could not be marked as one", async () => {
    const f = await fixture();
    await f.saveInternalThread('thread-1', 'channel:slack-thread-1');
    const project = await f.seed.projects.create({ ...SENDER, input: { name: 'Chat', modelScope: 'user' } });
    await f.defaultFactory(project.id);
    await f.seed.credentials.setCredential(SENDER, 'mistral', { type: 'api_key', key: 'sk-personal' });
    const memory = await f.ctx.mastra.getStorage().getStore('memory');
    vi.spyOn(memory, 'patchThread').mockRejectedValue(new Error('db down'));
    const card = { id: 'card-1', orgId: 'org-1', factoryProjectId: project.id, preamble: 'P' };
    const alertThreads = { find: vi.fn().mockResolvedValue(card), recordMention: vi.fn() };

    await createHandlers({ ...f.deps, alertThreads }).onSubscribedMessage!(
      f.thread,
      voiceMessage({ isMention: true }),
      f.defaultHandler,
      f.ctx,
    );

    expect(f.defaultHandler).not.toHaveBeenCalled();
    expect(alertThreads.recordMention).not.toHaveBeenCalled();
    expect(events).toEqual(['typing']);
  });

  it('spends no key on a clip sent with `@bot mute`', async () => {
    const f = await fixture();
    await f.saveInternalThread('thread-1', 'channel:slack-thread-1');
    const project = await f.seed.projects.create({ ...SENDER, input: { name: 'Chat', modelScope: 'user' } });
    await f.defaultFactory(project.id);
    await f.seed.credentials.setCredential(SENDER, 'mistral', { type: 'api_key', key: 'sk-personal' });

    await createHandlers(f.deps).onSubscribedMessage!(
      f.thread,
      voiceMessage({ isMention: true, rawText: '<@U-BOT> mute' }),
      f.defaultHandler,
      f.ctx,
    );

    expect(f.defaultHandler).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it.each([
    { mentions: 'the bot', text: '@Mastra Factory(Caleb)', rawText: '<@U-BOT>' },
    { mentions: 'the bot and @here', text: '@Mastra Factory(Caleb) @here', rawText: '<@U-BOT> <!here>' },
  ])(
    "cards the sender, and starts no session, when a clip sent with only a mention of $mentions can't be transcribed for lack of a key",
    async ({ text, rawText }) => {
      const f = await fixture();
      const project = await f.seed.projects.create({ ...SENDER, input: { name: 'Chat', modelScope: 'user' } });
      await f.defaultFactory(project.id);
      f.thread.isSubscribed = vi.fn().mockResolvedValue(false);
      const message = voiceMessage({ isMention: true, text, rawText });

      await createHandlers(f.deps).onMention!(f.thread, message, f.defaultHandler, f.ctx);

      expect(f.defaultHandler).not.toHaveBeenCalled();
      expect(events).toEqual(['typing', 'typing cleared']);
      expect(f.thread.postEphemeral).toHaveBeenCalledTimes(1);
      const [user, card, options] = f.thread.postEphemeral.mock.calls[0];
      expect(user).toEqual(message.author);
      expect(options).toEqual({ fallbackToDM: true });
      expect(card.title).toBe('Voice clip not transcribed');
      expect(JSON.stringify(card)).toContain('API key');
      expect(card.children).toContainEqual(
        expect.objectContaining({
          type: 'actions',
          children: [
            expect.objectContaining({
              label: 'Open voice settings',
              url: `https://mc.example.com/factories/${project.id}/settings/models#voice-input`,
            }),
          ],
        }),
      );
    },
  );

  it('answers the clip it could transcribe when another clip of the batch failed', async () => {
    const f = await fixture();
    await f.saveInternalThread('thread-1', 'channel:slack-thread-1');
    const project = await f.seed.projects.create({ ...SENDER, input: { name: 'Chat', modelScope: 'user' } });
    await f.defaultFactory(project.id);
    await f.seed.credentials.setCredential(SENDER, 'mistral', { type: 'api_key', key: 'sk-personal' });
    const expired = { ...voiceMessage({ text: '@Mastra Factory(Caleb)', rawText: '<@U-BOT>' }), id: '1700.41' };
    expired.attachments = expired.attachments.map(clip => ({
      ...clip,
      fetchData: async () => {
        throw new Error('file gone');
      },
    }));
    const message = voiceMessage({ isMention: true, text: '@Mastra Factory(Caleb)', rawText: '<@U-BOT>' });

    await createHandlers(f.deps).onSubscribedMessage!(f.thread, message, f.defaultHandler, {
      ...f.ctx,
      skipped: [expired],
    });

    expect(f.defaultHandler).toHaveBeenCalledTimes(1);
    expect(message.text).toBe('@Mastra Factory(Caleb)\n\nship the fix');
    expect(f.thread.postEphemeral).toHaveBeenCalledTimes(1);
  });

  it("dispatches a message's text without a clip that couldn't be transcribed", async () => {
    const f = await fixture();
    await f.saveInternalThread('thread-1', 'channel:slack-thread-1');
    const project = await f.seed.projects.create({ ...SENDER, input: { name: 'Chat', modelScope: 'user' } });
    await f.defaultFactory(project.id);
    const message = voiceMessage({ text: 'see the clip' });

    await createHandlers(f.deps).onSubscribedMessage!(f.thread, message, f.defaultHandler, f.ctx);

    expect(f.defaultHandler).toHaveBeenCalledTimes(1);
    expect(message.text).toBe('see the clip');
    expect(message.attachments).toEqual([]);
    expect(f.thread.postEphemeral).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['typing']);
  });
});

describe('answering an approval card', () => {
  const PRIVATE_SESSION = { orgId: 'org-1', userId: 'owner-1', visibility: 'private' };

  /** `storedAs` is the external id the session's thread was saved under. */
  async function click({ storedAs, threadId, messageId }: { storedAs: string; threadId: string; messageId: string }) {
    const thread = { ...makeThread(), id: threadId };
    const defaultHandler = vi.fn();
    const mastra = {
      getStorage: () => ({
        getStore: vi.fn().mockResolvedValue({
          listThreads: vi.fn(async ({ filter }: any) => ({
            threads:
              filter.metadata.channel_externalThreadId === storedAs
                ? [{ id: 'thread-1', resourceId: 'session-1' }]
                : [],
          })),
        }),
      }),
    };
    const handlers = createHandlers({
      accountLinks: { ...makeStore({ orgId: 'org-1', userId: 'colleague' }), setDefaultFactory: vi.fn() } as any,
      projects: { list: vi.fn().mockResolvedValue([{ id: 'fp-1' }]), get: vi.fn() } as any,
      sourceControl: { sessions: { getBySessionId: vi.fn().mockResolvedValue(PRIVATE_SESSION) } } as any,
    });
    const event = {
      actionId: 'tool_approve:call-1',
      thread,
      messageId,
      user: { userId: 'U-colleague', userName: 'sam' },
      raw: { type: 'block_actions', team: { id: 'T-1' } },
    };
    await (handlers.onAction as any)(event, defaultHandler, handlerCtx(mastra));
    return { thread, defaultHandler };
  }

  it.each([
    ['in a thread', { storedAs: 'slack:C-1:1700.1', threadId: 'slack:C-1:1700.1', messageId: '1700.2' }],
    ['at the top level', { storedAs: 'slack:C-1:', threadId: 'slack:C-1:1700.2', messageId: '1700.2' }],
  ])("refuses a colleague's answer in someone else's private session (card %s)", async (_where, ids) => {
    const { thread, defaultHandler } = await click(ids);
    expect(defaultHandler).not.toHaveBeenCalled();
    expect(thread.post).toHaveBeenCalledWith('This private Factory session belongs to another user.');
  });

  it('resumes nothing from a card whose conversation has no stored session to check', async () => {
    const { defaultHandler } = await click({
      storedAs: 'slack:C-1:1600.1',
      threadId: 'slack:C-1:1700.1',
      messageId: '1700.2',
    });
    expect(defaultHandler).not.toHaveBeenCalled();
  });

  it("tells the clicker when the card's conversation can't be looked up", async () => {
    const thread = { ...makeThread(), id: 'slack:C-1:1700.1' };
    const defaultHandler = vi.fn();
    const mastra = { getStorage: () => ({ getStore: vi.fn().mockRejectedValue(new Error('db down')) }) };
    const { author: user, raw } = makeMessage('T-1');
    const event = { actionId: 'tool_approve:call-1', thread, messageId: '1700.2', user, raw };
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await (createHandlers({ accountLinks: makeStore(null) }).onAction as any)(
      event,
      defaultHandler,
      handlerCtx(mastra),
    );

    expect(defaultHandler).not.toHaveBeenCalled();
    expect(thread.post).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Couldn’t start processing'));
  });

  it.each([
    ['no factory', []],
    ['several factories', [{ id: 'fp-1' }, { id: 'fp-2' }]],
  ])('tells a clicker with %s to answer the card again, not to send a message', async (_name, factories) => {
    process.env.MASTRACODE_PUBLIC_URL = 'https://factory.example';
    const thread = { ...makeThread(), id: 'slack:C-1:1700.1' };
    const defaultHandler = vi.fn();
    const handlers = createHandlers({
      accountLinks: { ...makeStore({ orgId: 'org-1', userId: 'user-1' }), setDefaultFactory: vi.fn() } as any,
      projects: { list: vi.fn().mockResolvedValue(factories), get: vi.fn() } as any,
    });
    const event = {
      actionId: 'tool_approve:call-1',
      thread,
      messageId: '1700.2',
      user: { userId: 'U-1', userName: 'sam' },
      raw: { type: 'block_actions', team: { id: 'T-1' } },
    };
    await (handlers.onAction as any)(event, defaultHandler, handlerCtx(chatOnlyMastra()));

    expect(defaultHandler).not.toHaveBeenCalled();
    const card = JSON.stringify(thread.post.mock.calls);
    expect(card).toContain('then answer the request again.');
    expect(card).not.toContain('mention me again');
  });
});
