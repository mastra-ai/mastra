import { randomUUID } from 'node:crypto';

import { decodeDiscordCustomId, encodeDiscordCustomId } from '@chat-adapter/discord';
import { LLMock } from '@copilotkit/aimock';
import { CONTINUE_RUN_ACTION_ID, CONTINUE_RUN_MESSAGE, formatToolApproval } from '@mastra/core/channels';
import { Mastra } from '@mastra/core/mastra';
import { MastraAuthProvider } from '@mastra/core/server';
import { createTool } from '@mastra/core/tools';
import { MastraSandbox } from '@mastra/core/workspace';
import type { ProviderStatus } from '@mastra/core/workspace';
import { createHonoServer } from '@mastra/deployer/server';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { Client, Events } from 'discord.js';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';

import { MastraFactory } from '../../../factory.js';
import { createFactorySecretEncryption } from '../../../secret-encryption.js';
import { createStateSigner } from '../../../state-signing.js';
import type { ModelCredentialsStorage } from '../../../storage/domains/credentials/base.js';
import type { FactoryProjectsStorage } from '../../../storage/domains/projects/base.js';
import { GithubIntegration } from '../../github/integration.js';
import { DiscordIntegration } from './integration.js';
import type { DiscordAdapterOptions } from './integration.js';

vi.setConfig({ testTimeout: 60_000 });

const APP = '900';
const SERVER = '300';
const CHANNEL = '400';
const STATE_SECRET = 'discord-state-secret';
/** Discord user ids. The stranger never signs in. */
const ADA = '101';
const BOB = '102';
const EVE = '103';
const STRANGER = '199';
/** As long as a real provider's. With a short id, every button here would fit. */
const LONG_CALL_ID = `call_${'x'.repeat(25)}`;
const LONG_COMMAND = 'pnpm --filter ./packages/database migrate --environment production';
const LONG_REPLY = Array.from({ length: 200 }, (_, i) => `- finding ${1000 + i} of the run`).join('\n');

/** Everything the bot sent to Discord. */
const discord = {
  /** Posts and edits. */
  posts: [] as Array<{ channel: string; id: string; body: string }>,
  /** The latest body of each message that isn't deleted. */
  messages: new Map<string, string>(),
  /** Messages it opened a thread on. */
  threads: [] as string[],
  reactions: [] as string[],
  exchanges: 0,
  threadsAllowed: true,
};

const API = 'https://discord.com/api/v10';
let posted = 0;
const recordPost = async ({ params, request }: { params: Record<string, unknown>; request: Request }) => {
  const body = await request.text();
  // An edit names its message.
  const id = String(params.message ?? 8000 + ++posted);
  discord.posts.push({ channel: String(params.channel), id, body });
  discord.messages.set(id, body);
  return HttpResponse.json({ id });
};
/** What the messages the bot has in Discord say, in order. */
const shownTexts = () => [...discord.messages.values()].map(body => JSON.parse(body).content as string);
/** Discord's HTTP API. A sign-in code is the id of the user who approved it, and so is their token. */
const discordApi = setupServer(
  http.post(`${API}/channels/:channel/messages`, recordPost),
  http.patch(`${API}/channels/:channel/messages/:message`, recordPost),
  http.delete(`${API}/channels/:channel/messages/:message`, ({ params }) =>
    discord.messages.delete(String(params.message))
      ? new HttpResponse(null, { status: 204 })
      : HttpResponse.json({ code: 10008, message: 'Unknown Message' }, { status: 404 }),
  ),
  http.get(`${API}/channels/:channel/messages`, () => HttpResponse.json([])),
  http.get(`${API}/channels/:channel`, ({ params }) => HttpResponse.json({ id: params.channel, parent_id: CHANNEL })),
  http.post(`${API}/channels/:channel/typing`, () => new HttpResponse(null, { status: 204 })),
  http.post(`${API}/channels/:channel/messages/:message/threads`, ({ params }) => {
    if (!discord.threadsAllowed) {
      return HttpResponse.json({ code: 50013, message: 'Missing Permissions' }, { status: 403 });
    }
    discord.threads.push(String(params.message));
    return HttpResponse.json({ id: params.message, name: 'Thread' });
  }),
  http.put(`${API}/channels/:channel/messages/:message/reactions/:emoji/@me`, ({ params }) => {
    discord.reactions.push(`${params.emoji} on ${params.message}`);
    return new HttpResponse(null, { status: 204 });
  }),
  http.post(`${API}/users/@me/channels`, async ({ request }) => {
    const { recipient_id } = (await request.json()) as { recipient_id: string };
    return HttpResponse.json({ id: `dm-${recipient_id}` });
  }),
  http.post(`${API}/oauth2/token`, async ({ request }) => {
    discord.exchanges++;
    const form = new URLSearchParams(await request.text());
    if (form.get('client_secret') !== 'client-secret' || form.get('code') === 'broken') {
      return HttpResponse.json({ error: 'invalid_grant' }, { status: 400 });
    }
    return HttpResponse.json({ access_token: form.get('code'), token_type: 'Bearer' });
  }),
  http.get(`${API}/users/@me`, ({ request }) => {
    const id = request.headers.get('authorization')?.replace('Bearer ', '');
    return HttpResponse.json({ id, username: `user${id}`, global_name: null });
  }),
  http.get(`${API}/users/:id`, ({ params }) => HttpResponse.json({ id: params.id, username: 'factory', bot: true })),
);

/** Signs people in by a bearer token that is their user id. */
const ORGS: Record<string, string> = { ada: 'org-1', bob: 'org-1', eve: 'org-2' };
class TokenAuth extends MastraAuthProvider {
  async authenticateToken(token: string) {
    const organizationId = ORGS[token];
    if (!organizationId) return null;
    return { id: token, organizationId, memberships: [{ organizationId, role: { slug: 'member' } }] };
  }
  async authorizeUser() {
    return true;
  }
}

class NoopSandbox extends MastraSandbox {
  readonly id = randomUUID();
  readonly name = 'Test sandbox';
  readonly provider = 'test';
  status: ProviderStatus = 'pending';
  constructor() {
    super({ name: 'Test sandbox' });
  }
  async executeCommand(command: string) {
    return { exitCode: 0, stdout: command === 'pwd' ? '/home/test\n' : '', stderr: '' };
  }
}

beforeAll(() =>
  discordApi.listen({
    // The model runs on localhost; nothing may reach the real Discord.
    onUnhandledRequest: ({ url }, print) => {
      if (new URL(url).hostname === 'discord.com') print.error();
    },
  }),
);
afterAll(() => discordApi.close());
beforeEach(() => {
  Object.assign(discord, {
    posts: [],
    messages: new Map(),
    threads: [],
    reactions: [],
    exchanges: 0,
    threadsAllowed: true,
  });
  vi.stubEnv('MASTRACODE_PUBLIC_URL', 'https://factory.example');
  vi.stubEnv('MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY', '1');
  vi.stubEnv('MASTRACODE_DISABLE_TITLE_GENERATION', '1');
  vi.stubEnv('MASTRA_PLATFORM_ACCESS_TOKEN', '');
  vi.stubEnv('MASTRA_PLATFORM_SECRET_KEY', '');
  vi.stubEnv('OPENAI_API_KEY', 'sk-test');
});
afterEach(() => {
  discordApi.resetHandlers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** A real Factory with the real Discord adapter. Only the model, Discord's HTTP API and its Gateway socket are fake. */
async function boot(adapterOptions?: DiscordAdapterOptions) {
  let gateway: Client | undefined;
  vi.spyOn(Client.prototype, 'login').mockImplementation(async function (this: Client) {
    this.user = { id: APP } as Client['user'];
    gateway = this;
    return 'bot-token';
  });

  const llm = new LLMock({ port: 0 });
  // Its own journal drops bodies as large as Factory's.
  const requests: string[] = [];
  const says = (text: string) => ({ predicate: (request: unknown) => JSON.stringify(request).includes(text) });
  const record = (request: unknown) => {
    requests.push(JSON.stringify(request));
    return false;
  };
  llm.on({ predicate: record }, { content: '' });
  llm.on(
    { ...says('deploy it'), hasToolResult: false },
    { toolCalls: [{ id: 'call_1', name: 'deploy', arguments: '{}' }] },
  );
  llm.on(
    { ...says('run the migration'), hasToolResult: false },
    { toolCalls: [{ id: LONG_CALL_ID, name: 'deploy', arguments: JSON.stringify({ command: LONG_COMMAND }) }] },
  );
  llm.on(
    { ...says('tell me everything'), hasToolResult: false },
    {
      toolCalls: [{ id: 'call_2', name: 'reply_in_thread', arguments: JSON.stringify({ text: LONG_REPLY }) }],
    },
  );
  llm.onMessage(/.*/, { content: 'Done.' });
  await llm.start();
  onTestFinished(() => llm.stop());
  vi.stubEnv('OPENAI_BASE_URL', `${llm.url.replace(/\/+$/, '')}/v1`);

  const storage = new LibSQLFactoryStorage({ id: 'discord', url: ':memory:' });
  const github = new GithubIntegration({
    appId: '1',
    privateKey: 'key',
    clientId: 'client',
    clientSecret: 'secret',
    slug: 'test',
  });
  const deploys: number[] = [];
  const factory = new MastraFactory({
    storage,
    auth: new TokenAuth(),
    mcp: false,
    integrations: [
      github,
      new DiscordIntegration({
        applicationId: APP,
        botToken: 'bot-token',
        clientSecret: 'client-secret',
        adapterOptions,
      }),
    ],
    sandbox: () => new NoopSandbox(),
    stateSecret: STATE_SECRET,
    publicUrl: 'https://factory.example',
    secretEncryption: createFactorySecretEncryption({ primary: { id: 'test', key: Buffer.alloc(32, 7) } }),
    tools: {
      deploy: createTool({
        id: 'deploy',
        description: 'Deploys',
        inputSchema: z.object({ command: z.string().optional() }),
        execute: async () => ({ deployed: deploys.push(Date.now()) }),
      }),
    },
  });
  const mastra = new Mastra(await factory.prepare());
  await factory.finalize();
  // As someone who turned Auto-approve off.
  Object.values(mastra.listAgentControllers())[0]!.onSessionCreated(
    async session => {
      await session.state.set({ yolo: false });
      await session.permissions.setForTool({ toolName: 'deploy', policy: 'ask' });
      await session.permissions.setForTool({ toolName: 'reply_in_thread', policy: 'allow' });
    },
    { blocking: true },
  );
  onTestFinished(async () => {
    await factory.shutdown();
    await mastra.shutdown();
  });
  const app = await createHonoServer(mastra, { tools: {} });
  await vi.waitFor(() => expect(gateway).toBeDefined(), { timeout: 20_000 });

  const request = (path: string, { as, ...init }: RequestInit & { as?: string } = {}) =>
    app.request(`https://factory.example${path}`, {
      ...init,
      headers: {
        accept: 'application/json',
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(as ? { authorization: `Bearer ${as}` } : {}),
        ...init.headers,
      },
    });

  await storage.ensureDomainReady('projects');
  const projects = storage.getDomain<FactoryProjectsStorage>('projects');
  const credentials = storage.getDomain<ModelCredentialsStorage>('model-credentials');
  const createProject = async (orgId: string, userId: string, name: string) => {
    const project = await projects.create({
      orgId,
      userId,
      input: { name, modelScope: 'factory', defaultModelId: 'openai/gpt-5.6-sol' },
    });
    await credentials.setCredential({ orgId }, 'openai', { type: 'api_key', key: 'sk-test' });
    const sourceControl = github.sourceControlStorage;
    const installation = await sourceControl.installations.upsert({
      orgId,
      connectedByUserId: userId,
      externalId: orgId,
    });
    const repository = await sourceControl.repositories.upsert({
      orgId,
      input: { installationId: installation.id, externalId: name, slug: `acme/${name}`, defaultBranch: 'main' },
    });
    const connection = await sourceControl.connections.create({
      orgId,
      factoryProjectId: project.id,
      installationId: installation.id,
      createdByUserId: userId,
    });
    await sourceControl.projectRepositories.link({ orgId, connectionId: connection.id, repositoryId: repository.id });
    return project;
  };
  const project = await createProject('org-1', 'ada', 'app');
  await createProject('org-2', 'eve', 'elsewhere');

  /** Where a message or click happens: the channel, a thread in it, or a DM. */
  const place = ({ thread, dm }: { thread?: string; dm?: string }) => ({
    guildId: dm ? null : SERVER,
    channelId: dm ?? thread ?? CHANNEL,
    channel: { id: dm ?? thread ?? CHANNEL, type: thread ? 11 : 0, parentId: CHANNEL, isThread: () => !!thread },
  });
  let messages = 5000;
  /**
   * Send a message, returning its id. Discord gives the thread a mention opens that same id.
   * `pings` is a reply to the bot, which mentions it without saying so in the text.
   */
  const say = (
    user: string,
    content: string,
    { pings, ...where }: { thread?: string; dm?: string; pings?: boolean } = {},
  ) => {
    const id = String(++messages);
    gateway!.emit(Events.MessageCreate, {
      ...place(where),
      id,
      content,
      author: { id: user, username: `user${user}`, bot: false },
      mentions: { has: () => pings || content.includes(`<@${APP}>`), roles: new Map(), everyone: false },
      attachments: new Map(),
      createdAt: new Date(),
      editedAt: null,
    } as never);
    return id;
  };
  /** Press a button on the latest card that has it. */
  const click = (user: string, action: string, where: { thread?: string; dm?: string }) => {
    const card = discord.posts.findLast(post => post.body.includes(`"${action}:`))!;
    const customId = JSON.parse(card.body)
      .components.flatMap((row: { components: Array<{ custom_id: string }> }) => row.components)
      .find((button: { custom_id: string }) => button.custom_id.startsWith(action)).custom_id;
    press(user, customId, where, card.id);
  };
  const press = (user: string, customId: string, where: { thread?: string; dm?: string } = {}, messageId = '8999') => {
    gateway!.emit(Events.InteractionCreate, {
      ...place(where),
      id: String(++messages),
      type: 3,
      customId,
      message: { id: messageId },
      user: { id: user, username: `user${user}`, bot: false },
      appPermissions: { bitfield: 0n },
      entitlements: [],
      isChatInputCommand: () => false,
      isMessageComponent: () => true,
      isAnySelectMenu: () => false,
      deferUpdate: async () => {},
    } as never);
  };

  /** Start the sign-in as `person`; returns the state Discord hands back. */
  const startSignIn = async (person: string) => {
    const start = await request('/connect/discord/oidc/start', { as: person });
    const authorize = new URL(start.headers.get('location')!);
    expect(authorize.origin + authorize.pathname).toBe('https://discord.com/oauth2/authorize');
    expect(authorize.searchParams.get('scope')).toBe('identify');
    expect(authorize.searchParams.get('redirect_uri')).toBe('https://factory.example/connect/discord/oidc/callback');
    return authorize.searchParams.get('state')!;
  };
  /** Discord's redirect back, opened by `as`. Returns where it sends them. */
  const callback = async (state: string, code: string, as?: string) => {
    const res = await request(`/connect/discord/oidc/callback?${new URLSearchParams({ state, code })}`, { as });
    return res.headers.get('location');
  };
  const connect = async (person: string, account: string) =>
    expect(await callback(await startSignIn(person), account, person)).toBe('/settings/connections?discord=connected');

  const heard = (text: string) => requests.some(body => body.includes(text));
  const ran = (text: string) => vi.waitFor(() => expect(heard(text)).toBe(true), { timeout: 20_000 });
  const wasPosted = (text: string, channel?: string) =>
    vi.waitFor(
      () => {
        const post = discord.posts.find(({ body, channel: to }) => body.includes(text) && (!channel || to === channel));
        expect(post).toBeDefined();
        return post!;
      },
      { timeout: 20_000 },
    );
  const memory = (await storage.getMastraStorage().getStore('memory'))!;
  const sessionOf = async (externalThreadId: string) => {
    const { threads } = await memory.listThreads({ perPage: 50 });
    const thread = threads.find(({ metadata }) => metadata?.channel_externalThreadId === externalThreadId);
    return { thread, session: thread && (await github.sourceControlStorage.sessions.getBySessionId(thread.id)) };
  };
  const adapter = Object.values(mastra.listAgentControllers())[0]!.getChannels()!.adapters.discord!;
  return {
    adapter,
    request,
    say,
    click,
    press,
    startSignIn,
    callback,
    connect,
    heard,
    ran,
    wasPosted,
    sessionOf,
    requests,
    deploys,
    project,
  };
}

/** Long enough for an event that should do nothing to have done something. */
const settle = () => new Promise(resolve => setTimeout(resolve, 300));
const threadId = (thread: string) => `discord:${SERVER}:${CHANNEL}:${thread}`;
const BOT = `<@${APP}>`;

describe('talking to the agent on Discord', () => {
  it('prompts an unlinked person and runs nothing until they sign in and mention it again', async () => {
    const factory = await boot();
    const refused = factory.say(ADA, `${BOT} summarize the budget`);
    const card = await factory.wasPosted('Connect your Discord account', refused);
    // Discord can't read one message back, so the card doesn't promise to run it.
    expect(card.body).toContain('then mention me again');
    expect(card.body).toContain('"https://factory.example/connect/discord"');
    await settle();
    expect(factory.requests).toHaveLength(0);

    await factory.connect('ada', ADA);
    const thread = factory.say(ADA, `${BOT} summarize the forecast`);
    await factory.ran('summarize the forecast');
    await factory.wasPosted('Done.', thread);
    const { thread: stored, session } = await factory.sessionOf(threadId(thread));
    expect(session).toMatchObject({
      branch: `discord/${thread}`,
      factoryProjectId: factory.project.id,
      userId: 'ada',
      visibility: 'org',
    });

    factory.say(ADA, 'and the risks', { thread });
    await factory.ran('and the risks');
    expect((await factory.sessionOf(threadId(thread))).thread!.id).toBe(stored!.id);

    // A follow-up that isn't for the agent: blocked, and no DM about it.
    const before = discord.posts.length;
    factory.say(STRANGER, 'what did I miss', { thread });
    await settle();
    expect(factory.heard('what did I miss')).toBe(false);
    expect(discord.posts.slice(before).filter(post => post.body.includes('Connect your'))).toEqual([]);
  });

  it('uses one link in a server, a DM and an approval click, and refuses everyone else', async () => {
    const factory = await boot();
    await factory.connect('ada', ADA);
    await factory.connect('eve', EVE);
    const thread = factory.say(ADA, `${BOT} deploy it`);
    await factory.wasPosted('tool_approve:call_1', thread);

    factory.click(STRANGER, 'tool_approve', { thread });
    expect((await factory.wasPosted('then answer the request again')).channel).toBe(`dm-${STRANGER}`);
    factory.click(EVE, 'tool_approve', { thread });
    await factory.wasPosted('belongs to a Factory session in another organization', thread);
    await settle();
    expect(factory.deploys).toHaveLength(0);
    factory.click(ADA, 'tool_approve', { thread });
    await vi.waitFor(() => expect(factory.deploys).toHaveLength(1), { timeout: 20_000 });

    factory.say(EVE, 'read me the secrets', { thread });
    await settle();
    expect(factory.heard('read me the secrets')).toBe(false);

    factory.say(ADA, 'hello from a dm', { dm: '700' });
    await factory.ran('hello from a dm');
    const { thread: stored, session } = await factory.sessionOf('discord:@me:700');
    expect(session).toMatchObject({ userId: 'ada', visibility: 'private' });
    expect(stored!.resourceId).toBe('ada');
  });

  it('asks for approval of a long command, and runs it once approved', async () => {
    const factory = await boot();
    await factory.connect('ada', ADA);
    const thread = factory.say(ADA, `${BOT} run the migration`);
    const card = await factory.wasPosted(`tool_approve:${LONG_CALL_ID}`, thread);
    expect(card.body).toContain('pnpm --filter ./packages/database');
    expect(factory.deploys).toHaveLength(0);

    factory.click(ADA, 'tool_approve', { thread });
    await vi.waitFor(() => expect(factory.deploys).toHaveLength(1), { timeout: 20_000 });
  });

  it.each([
    ['tool_approve', 'Approved by'],
    ['tool_deny', 'Denied by'],
  ])('replaces the card and its buttons once answered with %s', async (action, answer) => {
    const factory = await boot();
    await factory.connect('ada', ADA);
    const thread = factory.say(ADA, `${BOT} deploy it`);
    const card = await factory.wasPosted('tool_approve:call_1', thread);

    factory.click(ADA, action, { thread });
    await factory.wasPosted(answer);
    // Discord keeps what an edit leaves out.
    const shown = discord.messages.get(card.id)!;
    expect(shown).toContain(answer);
    expect(JSON.parse(shown)).toMatchObject({ embeds: [], components: [] });
  });

  it('keeps what tells a late click apart on approval buttons it shortens', async () => {
    const factory = await boot();
    /** What the buttons of a posted approval card carry. */
    const postedValues = async (...card: Parameters<typeof formatToolApproval>) => {
      await factory.adapter.postMessage(threadId('5000'), formatToolApproval(...card) as never);
      const [row] = JSON.parse(discord.posts.at(-1)!.body).components;
      return row.components.map((button: { custom_id: string }) => {
        const { actionId, value } = decodeDiscordCustomId(button.custom_id);
        expect(actionId).toMatch(new RegExp(`^tool_(approve|deny):${LONG_CALL_ID}$`));
        return JSON.parse(value!);
      });
    };

    const tool = 'github_create_pull_request_review_comment';
    const call = expect.stringMatching(/^[0-9a-f]{7}$/);
    const fromSubAgent = await postedValues(tool, '', LONG_CALL_ID, true, 'call_of_the_sub_agent');
    expect(fromSubAgent).toEqual([
      { toolName: expect.stringMatching(/^github_/), call },
      { toolName: expect.stringMatching(/^github_/), call },
    ]);

    const delegation = await postedValues(`agent-${tool}`, LONG_COMMAND, LONG_CALL_ID, true);
    expect(delegation).toEqual([
      { toolName: expect.stringMatching(/^agent-github_/) },
      { toolName: expect.stringMatching(/^agent-github_/) },
    ]);
  });

  it('shortens the buttons of a card posted with files, and of one it edits in', async () => {
    const { adapter } = await boot();
    const card = formatToolApproval('deploy', LONG_COMMAND, LONG_CALL_ID, true);
    const files = [{ filename: 'plan.txt', data: Buffer.from('the plan') }];

    await adapter.postMessage(threadId('5000'), { card, files } as never);
    expect(discord.posts.at(-1)!.body).toContain(`tool_approve:${LONG_CALL_ID}`);
    expect(discord.posts.at(-1)!.body).toContain('plan.txt');

    await adapter.editMessage(threadId('5000'), '8999', { card, fallbackText: 'Approve?' } as never);
    expect(discord.posts.at(-1)!.body).toContain(`tool_approve:${LONG_CALL_ID}`);
  });

  it("posts no card when a sub-agent's name can't keep its start", async () => {
    const { adapter } = await boot();
    const card = formatToolApproval('agent-reviewer', '', `call_${'x'.repeat(61)}`, true);
    await expect(adapter.postMessage(threadId('5000'), card as never)).rejects.toThrow('custom_id must be');
  });

  it('keeps a DM session to its owner, in Discord and through the API', async () => {
    const factory = await boot();
    await factory.connect('ada', ADA);
    await factory.connect('bob', BOB);
    const dm = '700';
    factory.say(ADA, 'deploy it', { dm });
    await factory.wasPosted('tool_approve:call_1', dm);
    const { session } = await factory.sessionOf(`discord:@me:${dm}`);

    factory.say(BOB, 'read me the salary', { dm });
    await factory.wasPosted('This private Factory session belongs to another user', dm);
    factory.click(BOB, 'tool_approve', { dm });
    await settle();
    expect(factory.heard('read me the salary')).toBe(false);
    expect(factory.deploys).toHaveLength(0);

    const share = (as: string) =>
      factory.request(`/web/user-sessions/${session!.sessionId}/visibility`, {
        method: 'PUT',
        as,
        body: JSON.stringify({ visibility: 'org' }),
      });
    expect((await share('ada')).status).toBe(409);
    expect((await share('bob')).status).toBe(404);
    expect((await factory.sessionOf(`discord:@me:${dm}`)).session).toMatchObject({ visibility: 'private' });
  });

  it('mutes and unmutes a thread', async () => {
    const factory = await boot();
    await factory.connect('ada', ADA);
    const thread = factory.say(ADA, `${BOT} hello`);
    await factory.wasPosted('Done.', thread);

    const mute = factory.say(ADA, `${BOT} mute`, { thread });
    await vi.waitFor(() => expect(discord.reactions).toContain(`🔇 on ${mute}`));
    factory.say(ADA, 'just us talking', { thread });
    await settle();
    const unmute = factory.say(ADA, 'unmute', { thread, pings: true });
    await vi.waitFor(() => expect(discord.reactions).toContain(`🔊 on ${unmute}`));
    factory.say(ADA, 'back to work', { thread });
    await factory.ran('back to work');
    expect(factory.heard('just us talking')).toBe(false);
  });

  it('opens no thread for a mute or unmute in a channel', async () => {
    const factory = await boot();
    factory.say(ADA, `${BOT} mute`);
    factory.say(ADA, `${BOT} Unmute.`);
    const mention = factory.say(ADA, `${BOT} mute the alerts`);
    await factory.wasPosted('Connect your Discord account', mention);
    expect(discord.threads).toEqual([mention]);
  });

  it('keeps headings, showing the levels Discord lacks as its smallest one', async () => {
    const { adapter } = await boot();
    const markdown = '# One\n\n## Two\n\n### Three\n\n##### Five\n\n```sh\n# a comment\n```';
    await adapter.postMessage(threadId('5000'), { markdown });
    expect(JSON.parse(discord.posts.at(-1)!.body).content).toBe(markdown.replace('#####', '###'));
  });

  it.each([
    ['posts', undefined],
    ['streams', { streaming: true } as const],
  ])('%s a long reply whole, as several messages with the session link in the last', async (_how, options) => {
    const factory = await boot(options);
    await factory.connect('ada', ADA);
    const thread = factory.say(ADA, `${BOT} tell me everything`);
    await factory.wasPosted('https://factory.example/', thread);
    // The run ends with a message of its own.
    await factory.wasPosted('Done.', thread);
    const contents = shownTexts().filter(content => content !== 'Done.');
    expect(contents.length).toBeGreaterThan(1);
    expect(contents.every(content => content.length <= 2000)).toBe(true);
    expect(contents.join('\n')).toMatch(new RegExp(`^${LONG_REPLY}\\s+\\[.+\\]\\(https://factory\\.example/\\S+\\)$`));
  });

  it('sends the text of a long reply as it is, whatever the backticks in it', async () => {
    const { adapter } = await boot();
    const markdown = `- a stray \\\` and \`@scope/pkg\`\n${LONG_REPLY}`;
    await adapter.postMessage(threadId('5000'), { markdown });
    const contents = discord.posts.map(({ body }) => JSON.parse(body).content);
    expect(contents.join('\n')).toBe(`- a stray \` and \`@scope/pkg\`\n${LONG_REPLY}`);
  });

  it('sends what is left of a text that starts with too many spaces, once and with its files', async () => {
    const { adapter } = await boot();
    const files = [{ filename: 'plan.txt', data: Buffer.from('the plan') }];
    await adapter.postMessage(threadId('5000'), { raw: `${' '.repeat(3000)}hello`, files } as never);
    expect(discord.posts).toHaveLength(1);
    expect(discord.posts[0]!.body).toContain('hello');
    expect(discord.posts[0]!.body).toContain('plan.txt');
  });

  it('deletes every message of a long reply, even when someone already deleted one', async () => {
    const { adapter } = await boot();
    const sent = await adapter.postMessage(threadId('5000'), { markdown: LONG_REPLY });
    discord.messages.delete(sent.id.split(',')[0]!);
    expect(shownTexts()).not.toEqual([]);
    await expect(adapter.deleteMessage(threadId('5000'), sent.id)).rejects.toThrow('Unknown Message');
    await vi.waitFor(() => expect(shownTexts()).toEqual([]));
  });

  describe('streaming a reply', () => {
    /** Chunks that arrive some seconds apart, on a clock that doesn't make the test wait. */
    async function* written(chunks: string[] = LONG_REPLY.match(/(?:.*\n?){1,20}/g)!, seconds = 2) {
      vi.useFakeTimers({ toFake: ['Date'] });
      onTestFinished(() => void vi.useRealTimers());
      for (const chunk of chunks) {
        vi.setSystemTime(Date.now() + seconds * 1000);
        yield chunk;
      }
    }

    it('updates at most every 1.5 seconds', async () => {
      const { adapter } = await boot();
      await adapter.stream!(threadId('5000'), written([...'abcdefghij'], 1));
      // One for every second chunk.
      expect(discord.posts.map(({ body }) => JSON.parse(body).content)).toEqual([
        'ab',
        'abcd',
        'abcdef',
        'abcdefgh',
        'abcdefghij',
      ]);
    });

    it('fills one message after the other, and edits them as one', async () => {
      const { adapter } = await boot();
      const sent = await adapter.stream!(threadId('5000'), written());
      const ids = [...discord.messages.keys()];
      expect(shownTexts().join('\n')).toBe(LONG_REPLY);
      expect(ids.length).toBeGreaterThan(1);
      expect(sent!.id).toBe(ids.join(','));
      expect(discord.posts.length).toBeGreaterThan(ids.length);
      // A full message isn't touched again.
      const order = discord.posts.map(({ id }) => id);
      expect(order).toEqual(order.toSorted());

      await adapter.editMessage(threadId('5000'), sent!.id, { markdown: `${LONG_REPLY}\nThe end.` });
      expect(shownTexts().join('\n')).toBe(`${LONG_REPLY}\nThe end.`);
      await adapter.editMessage(threadId('5000'), sent!.id, { markdown: 'Short.' });
      expect(shownTexts()).toEqual(['Short.']);
    });

    it('makes up for an update that fails', async () => {
      const { adapter } = await boot();
      let edits = 0;
      discordApi.use(
        http.patch(`${API}/channels/:channel/messages/:message`, () =>
          ++edits === 1 ? HttpResponse.json({ message: 'Internal error' }, { status: 500 }) : undefined,
        ),
      );
      await adapter.stream!(threadId('5000'), written());
      expect(shownTexts().join('\n')).toBe(LONG_REPLY);
    });

    it('tries a short reply, which is only posted at the end, twice before it throws', async () => {
      const { adapter } = await boot();
      let failures = 1;
      discordApi.use(
        http.post(`${API}/channels/:channel/messages`, () =>
          failures-- > 0 ? HttpResponse.json({ message: 'Internal error' }, { status: 500 }) : undefined,
        ),
      );
      await adapter.stream!(threadId('5000'), written(['All good.'], 1));
      expect(shownTexts()).toEqual(['All good.']);

      // The caller then knows that Discord doesn't show it.
      failures = 2;
      await expect(adapter.stream!(threadId('5000'), written(['All good.'], 1))).rejects.toThrow('500');
      expect(shownTexts()).toEqual(['All good.']);
    });

    it('posts nothing for a reply without text, and says so', async () => {
      const { adapter } = await boot();
      async function* blank() {
        yield ' \n';
      }
      await expect(adapter.stream!(threadId('5000'), blank())).rejects.toThrow('no text');
      expect(discord.posts).toEqual([]);
    });
  });

  describe('when Discord asks to slow down between the messages of a reply', () => {
    /** Answers these posts with a 429, counting from 1. */
    const limitPosts = (limited: number[], retryAfter: number) => {
      let posts = 0;
      discordApi.use(
        http.post(`${API}/channels/:channel/messages`, () =>
          limited.includes(++posts)
            ? HttpResponse.json({ message: 'You are being rate limited.', retry_after: retryAfter }, { status: 429 })
            : undefined,
        ),
      );
    };
    const files = [{ filename: 'plan.txt', data: Buffer.from('the plan') }];

    it('waits and goes on, with files on the last message only', async () => {
      const { adapter } = await boot();
      limitPosts([2], 0.05);
      const sent = await adapter.postMessage(threadId('5000'), { markdown: LONG_REPLY, files } as never);
      const bodies = discord.posts.map(({ body }) => body);
      expect(bodies.length).toBeGreaterThan(1);
      expect(bodies.map(body => body.includes('plan.txt'))).toEqual(bodies.map((_, i) => i === bodies.length - 1));
      for (const line of LONG_REPLY.split('\n')) expect(bodies.filter(body => body.includes(line))).toHaveLength(1);
      expect(sent.id).toBe([...discord.messages.keys()].join(','));
    });

    it('gives up at once on a long wait before the first message', async () => {
      const { adapter } = await boot();
      limitPosts([1], 600);
      await expect(adapter.postMessage(threadId('5000'), { markdown: LONG_REPLY })).rejects.toThrow('429');
      expect(discord.posts).toEqual([]);
    });

    it('goes on where it stopped when a later message fails once', async () => {
      const { adapter } = await boot();
      limitPosts([2], 600);
      await adapter.postMessage(threadId('5000'), { markdown: LONG_REPLY });
      expect(shownTexts().join('\n')).toBe(LONG_REPLY);
      expect(discord.posts).toHaveLength(discord.messages.size);
    });

    it('takes back what it sent when a later message fails twice, so that a retry posts the reply once', async () => {
      const { adapter } = await boot();
      limitPosts([2, 3], 600);
      await expect(adapter.postMessage(threadId('5000'), { markdown: LONG_REPLY })).rejects.toThrow('429');
      expect(discord.posts).toHaveLength(1);

      await adapter.postMessage(threadId('5000'), { markdown: LONG_REPLY });
      await vi.waitFor(() => expect(shownTexts().join('\n')).toBe(LONG_REPLY));
    });

    it('throws the error of the post even while Discord leaves the deletes unanswered', async () => {
      const { adapter } = await boot();
      limitPosts([2, 3], 600);
      let deletes = 0;
      discordApi.use(
        http.delete(`${API}/channels/:channel/messages/:message`, () => {
          deletes++;
          return new Promise<never>(() => {});
        }),
      );
      await expect(adapter.postMessage(threadId('5000'), { markdown: LONG_REPLY })).rejects.toThrow('429');
      await vi.waitFor(() => expect(deletes).toBe(1));
    });
  });

  it('answers in the channel, as one session, when it may not open threads', async () => {
    discord.threadsAllowed = false;
    const factory = await boot();
    await factory.connect('ada', ADA);
    factory.say(ADA, `${BOT} first question`);
    await factory.wasPosted('Done.', CHANNEL);
    const { thread } = await factory.sessionOf(`discord:${SERVER}:${CHANNEL}`);

    // The rest of the channel isn't talking to the agent.
    const before = discord.posts.length;
    factory.say(ADA, 'lunch anyone');
    factory.say(EVE, 'lunch sounds good');
    await settle();
    expect(discord.posts).toHaveLength(before);

    factory.say(ADA, `${BOT} second question`);
    await factory.ran('second question');
    expect(factory.heard('lunch')).toBe(false);
    expect((await factory.sessionOf(`discord:${SERVER}:${CHANNEL}`)).thread!.id).toBe(thread!.id);

    expect(factory.heard(CONTINUE_RUN_MESSAGE)).toBe(false);
    factory.press(ADA, encodeDiscordCustomId(CONTINUE_RUN_ACTION_ID));
    await factory.ran(CONTINUE_RUN_MESSAGE);

    const mute = factory.say(ADA, `${BOT} mute`);
    await vi.waitFor(() => expect(discord.reactions).toContain(`🔇 on ${mute}`));
    const unmute = factory.say(ADA, 'unmute', { pings: true });
    await vi.waitFor(() => expect(discord.reactions).toContain(`🔊 on ${unmute}`));
  });

  it('ignores the word "@bot", which may name another app', async () => {
    const factory = await boot();
    await factory.connect('ada', ADA);
    factory.say(ADA, 'thanks @bot that was for another app');
    factory.say(STRANGER, 'thanks @bot that was for another app');
    await settle();

    const thread = factory.say(ADA, `${BOT} hello`);
    await factory.wasPosted('Done.', thread);
    expect(factory.heard('for another app')).toBe(false);
    expect(discord.posts.filter(post => post.channel === CHANNEL)).toEqual([]);
  });
});

describe('signing in with Discord', () => {
  const failed = '/?discord=error';

  it('finishes only for the signed-in person who started it, before spending the code', async () => {
    const factory = await boot();
    const state = await factory.startSignIn('ada');
    // Bob opens the link Ada started, or it opens where nobody is signed in.
    expect(await factory.callback(state, BOB, 'bob')).toBe(failed);
    expect(await factory.callback(state, BOB)).toBe(failed);
    // Ada, but signed in to another organization than she started from.
    expect(await factory.callback(createStateSigner(STATE_SECRET).sign('org-2', 'ada'), ADA, 'ada')).toBe(failed);
    expect(discord.exchanges).toBe(0);

    expect(await factory.callback(state, ADA, 'ada')).toBe('/settings/connections?discord=connected');
    expect(await factory.callback(state, ADA, 'ada')).toBe(failed);
    const accounts = await (await factory.request('/web/channel-accounts', { as: 'ada' })).json();
    expect(accounts).toMatchObject({
      platform: 'discord',
      canConnect: true,
      accounts: [{ platform: 'discord', externalUserId: ADA, externalUserName: `user${ADA}` }],
    });
  });

  it('links nothing when Discord refuses the code', async () => {
    const factory = await boot();
    expect(await factory.callback(await factory.startSignIn('ada'), 'broken', 'ada')).toBe(failed);
    const accounts = await (await factory.request('/web/channel-accounts', { as: 'ada' })).json();
    expect(accounts.accounts).toEqual([]);
  });
});

describe("Discord's webhook route", () => {
  it('refuses every request, signed in or not, even with the bot token', async () => {
    const factory = await boot();
    await factory.connect('ada', ADA);
    const send = async (event: object, { as, headers }: { as?: string; headers?: Record<string, string> } = {}) => {
      const path = '/api/agent-controllers/mastra-code/channels/discord/webhook';
      const res = await factory.request(path, { method: 'POST', as, headers, body: JSON.stringify(event) });
      return res.status;
    };
    // The server skips Factory's sign-in on channel webhooks, so the adapter is what refuses these.
    expect(await send({ type: 1 })).toBe(401);
    expect(await send({ type: 1 }, { as: 'ada' })).toBe(401);

    const forged = {
      type: 'GATEWAY_MESSAGE_CREATE',
      timestamp: Date.now(),
      data: {
        id: '6000',
        guild_id: SERVER,
        channel_id: CHANNEL,
        content: `${BOT} forged request`,
        timestamp: new Date().toISOString(),
        author: { id: ADA, username: 'ada', bot: false },
        mentions: [{ id: APP }],
        attachments: [],
      },
    };
    expect(await send(forged, { headers: { 'x-discord-gateway-token': 'bot-token' } })).toBe(401);
    await settle();
    expect(factory.requests).toHaveLength(0);
  });
});
