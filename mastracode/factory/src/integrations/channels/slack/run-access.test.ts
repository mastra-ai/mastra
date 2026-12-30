import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { LLMock } from '@copilotkit/aimock';
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { AgentControllerChannels, CONTINUE_RUN_ACTION_ID } from '@mastra/core/channels';
import { MockMemory } from '@mastra/core/memory';
import type { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createFactoryStorageForTests } from '../../../storage/test-utils.js';
import { FACTORY_SLACK_SENDER_KEY } from '../../../tools/scope.js';
import { ALERT_THREAD_CONTEXT_KEY } from '../../alerts/mention.js';
import type { IntegrationContext } from '../../base.js';
import { SlackIntegration } from './integration.js';

vi.setConfig({ testTimeout: 30_000 });

const SECRET = 'signing-secret';
/** USTRANGER is the sender with no linked account. */
const LINKS = {
  UASKER: { orgId: 'org-1', userId: 'user-asker' },
  UAPPROVER: { orgId: 'org-1', userId: 'user-approver' },
  UOUTSIDER: { orgId: 'org-2', userId: 'user-outsider' },
};
let stops: Array<() => unknown>;

beforeEach(() => {
  stops = [];
  vi.stubEnv('MASTRACODE_PUBLIC_URL', 'https://factory.example');
});

afterEach(async () => {
  for (const stop of stops.reverse()) await stop();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Slack attached to a real controller, with real Factory storage and only Slack's API and the model faked. */
async function slackFactory({ repository = true }: { repository?: boolean } = {}) {
  const calls: Array<{ method: string; body: string }> = [];
  let ts = 0;
  const slackApi = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      const method = req.url!.split('/').pop()!.split('?')[0]!;
      calls.push({ method, body: decodeURIComponent(body.replace(/\+/g, ' ')) });
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          ok: true,
          ts: `1800.${++ts}`,
          message_ts: `1800.${ts}`,
          channel: { id: 'C1', name: 'general' },
          user_id: 'UBOT',
          bot_id: 'BBOT',
          user: { id: 'U', name: 'someone', profile: {} },
          messages: [],
        }),
      );
    });
  });
  await new Promise<void>(resolve => slackApi.listen(0, '127.0.0.1', resolve));
  stops.push(() => slackApi.close());
  vi.stubEnv('SLACK_API_URL', `http://127.0.0.1:${(slackApi.address() as AddressInfo).port}/api/`);

  const llm = new LLMock({ port: 0 });
  await llm.start();
  stops.push(() => llm.stop());
  llm.on(
    { userMessage: /deploy it/, hasToolResult: false },
    { toolCalls: [{ id: 'call_1', name: 'deploy', arguments: '{}' }] },
  );
  llm.onMessage(/.*/, { content: 'Done.' });

  const seed = await createFactoryStorageForTests();
  const project = await seed.projects.create({
    orgId: 'org-1',
    userId: 'user-asker',
    input: { name: 'App', defaultModelId: 'openai/gpt-5.4-mini' },
  });
  await seed.projects.create({ orgId: 'org-2', userId: 'user-outsider', input: { name: 'Elsewhere' } });
  for (const [externalUserId, tenant] of Object.entries(LINKS)) {
    await seed.channelIdentity.saveAccountLink({ platform: 'slack', externalTeamId: 'T1', externalUserId, ...tenant });
  }
  const sourceControl = seed.sourceControl.forIntegration('github');
  let projectRepositoryId = '';
  if (repository) {
    const installation = await sourceControl.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-asker',
      externalId: '7',
    });
    const repo = await sourceControl.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, externalId: '10', slug: 'acme/app', defaultBranch: 'main' },
    });
    const connection = await sourceControl.connections.create({
      orgId: 'org-1',
      factoryProjectId: project.id,
      installationId: installation.id,
      createdByUserId: 'user-asker',
    });
    const link = await sourceControl.projectRepositories.link({
      orgId: 'org-1',
      connectionId: connection.id,
      repositoryId: repo.id,
    });
    projectRepositoryId = link.id;
  }

  /** The request context each `deploy` call ran under. */
  const deploys: RequestContext[] = [];
  /** The request context of the latest run. */
  let lastRun: RequestContext | undefined;
  const storage = new InMemoryStore();
  const agent = new Agent({
    id: 'agent',
    name: 'agent',
    instructions: ({ requestContext }) => {
      lastRun = requestContext as RequestContext;
      return 'Test';
    },
    model: { id: 'openai/gpt-5.4-mini', url: `${llm.url}/v1`, apiKey: 'test' },
    memory: new MockMemory({ storage }),
    tools: {
      deploy: createTool({
        id: 'deploy',
        description: 'Deploys',
        inputSchema: z.object({}),
        execute: async (_input, { requestContext }) => {
          deploys.push(requestContext as RequestContext);
          return { deployed: true };
        },
      }),
    },
  });
  const controller = new AgentController({
    id: 'code',
    storage,
    resourceId: project.id,
    modes: [{ id: 'build', agent, defaultModelId: 'openai/gpt-5.4-mini' }],
    defaultModeId: 'build',
  });
  const slack = new SlackIntegration({ botToken: 'xoxb-test', signingSecret: SECRET });
  const channelsConfig = slack.channels({
    controller,
    storage: {
      channelIdentity: seed.channelIdentity,
      projects: seed.projects,
      sourceControls: repository ? [sourceControl] : [],
      modelDefaults: seed.modelDefaults,
      modelCredentials: seed.credentials,
      voiceSettings: seed.voiceSettings,
    },
    runtime: { workItems: seed.workItems },
  } as unknown as IntegrationContext);
  controller.setChannels(new AgentControllerChannels(channelsConfig));
  await controller.init();
  const mastra = controller.getMastra()!;
  await mastra.startWorkers();
  stops.push(() => mastra.stopWorkers());
  const channels = controller.getChannels()!;
  await channels.initialize(mastra);

  const send = async (contentType: string, body: string) => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = `v0=${createHmac('sha256', SECRET).update(`v0:${timestamp}:${body}`).digest('hex')}`;
    const pending: Promise<unknown>[] = [];
    const response = await channels.sdk!.webhooks.slack!(
      new Request('http://localhost/slack', {
        method: 'POST',
        headers: {
          'content-type': contentType,
          'x-slack-request-timestamp': timestamp,
          'x-slack-signature': signature,
        },
        body,
      }),
      { waitUntil: (task: Promise<unknown>) => void pending.push(task) },
    );
    expect(response.status).toBe(200);
    return pending;
  };
  const form = async (fields: Record<string, string>) => {
    await Promise.all(await send('application/x-www-form-urlencoded', new URLSearchParams(fields).toString()));
  };

  let events = 0;
  const mention = (user: string, text: string) =>
    send(
      'application/json',
      JSON.stringify({
        type: 'event_callback',
        team_id: 'T1',
        event_id: `Ev${++events}`,
        event: {
          type: 'app_mention',
          user,
          text: `<@UBOT> ${text}`,
          channel: 'C1',
          ts: '1700.1',
          team: 'T1',
        },
      }),
    );
  /** A button click on a card in the thread the mention started, or at the top level of UASKER's DM. */
  const click = (user: string, actionId: string, where: 'thread' | 'dm' = 'thread') =>
    form({
      payload: JSON.stringify({
        type: 'block_actions',
        team: { id: 'T1' },
        user: { id: user, username: user },
        channel: { id: where === 'dm' ? 'D1' : 'C1' },
        message: { ts: '1800.99', ...(where === 'thread' ? { thread_ts: '1700.1' } : {}) },
        actions: [{ action_id: actionId }],
      }),
    });
  /** A top-level message in the sender's DM with the app. */
  const dm = async (user: string, text: string) => {
    const ts = `1701.${++events}`;
    const event = { type: 'message', channel_type: 'im', user, text, channel: 'D1', ts, team: 'T1' };
    const body = { type: 'event_callback', team_id: 'T1', event_id: `Ev${events}`, event };
    await Promise.all(await send('application/json', JSON.stringify(body)));
  };
  const command = (user: string, text: string, channel = 'C1') =>
    form({
      command: '/ask',
      text,
      user_id: user,
      channel_id: channel,
      team_id: 'T1',
      trigger_id: `trigger-${++events}`,
    });

  const asked = () => llm.getRequests().length;
  /** Whether a prompt reached the model, in any run. */
  const heard = (text: string) => llm.getRequests().some(request => JSON.stringify(request.body).includes(text));
  const posted = (method: string, text: string) => calls.find(c => c.method === method && c.body.includes(text));
  const ran = (text: string) => vi.waitFor(() => expect(heard(text)).toBe(true));
  const memory = (await storage.getStore('memory'))!;
  const storedThreads = async () => (await memory.listThreads({ perPage: 10 })).threads;
  /** The session of the conversation stored under this Slack thread id. */
  const sessionOf = async (externalThreadId: string) => {
    const thread = (await storedThreads()).find(t => t.metadata?.channel_externalThreadId === externalThreadId);
    return { thread, session: thread && (await sourceControl.sessions.getBySessionId(thread.id)) };
  };
  /** What deleting, retiring or unlinking a session leaves behind: its thread, without its row. */
  const deleteSessionRow = async (sessionId: string) => {
    const row = await sourceControl.sessions.getBySessionId(sessionId);
    await sourceControl.sessions.delete(row!.id);
  };
  const messagesOf = async (threadId: string) =>
    JSON.stringify((await memory.listMessages({ threadId, perPage: false })).messages.map(m => m.content));
  /** A session row without a thread, on a branch the sender's conversations use. */
  const storeSession = (sessionId: string, branch: string, visibility: 'org' | 'private') =>
    sourceControl.sessions.create({
      sessionId,
      projectRepositoryId,
      factoryProjectId: project.id,
      orgId: 'org-1',
      userId: 'user-asker',
      branch,
      baseBranch: 'main',
      visibility,
    });
  /** A conversation as an earlier version stored it. */
  const storeThread = (
    id: string,
    resourceId: string,
    externalThreadId: string,
    metadata: Record<string, unknown> = {},
  ) =>
    memory.saveThread({
      thread: {
        id,
        resourceId,
        title: '',
        createdAt: new Date(),
        updatedAt: new Date(),
        metadata: {
          channel_platform: 'slack',
          channel_externalThreadId: externalThreadId,
          channel_externalChannelId: externalThreadId.split(':').slice(0, 2).join(':'),
          ...metadata,
        },
      },
    });
  /** Make a session private the way Factory does: its thread moves to its owner's resource and it reopens there. */
  const makePrivate = async (thread: { id: string }) => {
    await controller.deleteSession({ sessionId: thread.id });
    const stored = (await memory.getThreadById({ threadId: thread.id }))!;
    await memory.saveThread({ thread: { ...stored, resourceId: 'user-asker' } });
    await sourceControl.sessions.setVisibility({
      sessionId: thread.id,
      visibility: 'private',
      expectedUserId: 'user-asker',
    });
  };
  /** The session a command in UASKER's DM started before commands had their own branch. */
  const storeOldCommandSession = async () => {
    const session = await storeSession('old-command', 'slack/D1', 'org');
    await storeThread(session.sessionId, project.id, 'slack:D1');
  };
  return {
    seed,
    project,
    sourceControl,
    mention,
    click,
    dm,
    command,
    calls,
    deploys,
    lastRun: () => lastRun,
    asked,
    heard,
    ran,
    posted,
    storedThreads,
    sessionOf,
    messagesOf,
    lastRequest: () => JSON.stringify(llm.getRequests().at(-1)!.body),
    deleteSessionRow,
    storeSession,
    storeThread,
    makePrivate,
    storeOldCommandSession,
  };
}

const FAILED = 'start processing your message';

/** A run a linked person started with a mention, waiting on an approval card. */
async function parkedRun() {
  const factory = await slackFactory();
  await factory.mention('UASKER', 'deploy it');
  await vi.waitFor(() => expect(factory.calls.some(c => c.body.includes('tool_approve:'))).toBe(true), {
    timeout: 10_000,
  });
  const ranAs = () => factory.deploys.map(context => context.get(FACTORY_SLACK_SENDER_KEY));
  const answer = (user: string, action: 'tool_approve' | 'tool_deny') => factory.click(user, `${action}:call_1`);
  return { ...factory, answer, ranAs };
}

/** A thread whose first run is over, so nothing waits on anyone. */
async function finishedRun() {
  const factory = await slackFactory();
  await factory.mention('UASKER', 'look around');
  await vi.waitFor(() => expect(factory.asked()).toBe(1), { timeout: 10_000 });
  return factory;
}

describe('clicking an approval card in Slack', () => {
  it.each(['tool_approve', 'tool_deny'] as const)(
    'does nothing for someone with no linked account, who is told how to connect (%s)',
    async action => {
      const run = await parkedRun();
      const asked = run.asked();
      await run.answer('USTRANGER', action);

      expect(run.ranAs()).toEqual([]);
      expect(run.asked()).toBe(asked);
      const card = run.calls.find(c => c.method === 'chat.postEphemeral');
      expect(card?.body).toContain('USTRANGER');
      expect(card?.body).toContain('then answer the request again');

      // The card still waits for someone who may answer it.
      await run.answer('UAPPROVER', 'tool_approve');
      await vi.waitFor(() => expect(run.ranAs()).toEqual([{ userId: 'user-approver', orgId: 'org-1' }]));
    },
  );

  it('does nothing for someone linked to another organization', async () => {
    const run = await parkedRun();
    const asked = run.asked();
    await run.answer('UOUTSIDER', 'tool_approve');

    expect(run.posted('chat.postMessage', 'belongs to a Factory session in another organization')).toBeDefined();
    expect(run.ranAs()).toEqual([]);
    expect(run.asked()).toBe(asked);
  });

  it("does nothing for a teammate in someone else's private session", async () => {
    const run = await parkedRun();
    const asked = run.asked();
    const [thread] = await run.storedThreads();
    await run.makePrivate(thread!);
    await run.answer('UAPPROVER', 'tool_approve');

    expect(run.posted('chat.postMessage', 'This private Factory session belongs to another user')).toBeDefined();
    expect(run.ranAs()).toEqual([]);
    expect(run.asked()).toBe(asked);
  });

  it("does nothing in a thread on another memory than its session's", async () => {
    const run = await parkedRun();
    const asked = run.asked();
    const [thread] = await run.storedThreads();
    // The session no longer claims its thread, which anyone in the Factory could have written.
    await run.sourceControl.sessions.setVisibility({
      sessionId: thread!.id,
      visibility: 'private',
      expectedUserId: 'user-asker',
    });
    await run.answer('UASKER', 'tool_approve');

    expect(run.posted('chat.postMessage', 'This private Factory session belongs to another user')).toBeDefined();
    expect(run.ranAs()).toEqual([]);
    expect(run.asked()).toBe(asked);
  });

  it('confines the resumed run when Factory cannot tell whether the thread is an alert', async () => {
    const run = await parkedRun();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(run.seed.workItems, 'getBySource').mockRejectedValue(new Error('db down'));
    await run.answer('UAPPROVER', 'tool_approve');

    await vi.waitFor(() => expect(run.deploys).toHaveLength(1));
    expect(run.deploys[0]!.get(ALERT_THREAD_CONTEXT_KEY)).toBe('unknown');
  });
});

describe("clicking an approval card in a DM whose session row is missing, next to an old command's session", () => {
  // A card at the top level of a DM reports itself as the thread, so its own id names no session.
  it('gives the DM its session back and resumes the run', async () => {
    const factory = await slackFactory();
    await factory.storeOldCommandSession();
    await factory.dm('UASKER', 'deploy it');
    await vi.waitFor(() => expect(factory.calls.some(c => c.body.includes('tool_approve:'))).toBe(true), {
      timeout: 10_000,
    });
    const { session } = await factory.sessionOf('slack:D1:');
    await factory.deleteSessionRow(session!.sessionId);

    await factory.click('UASKER', 'tool_approve:call_1', 'dm');
    await vi.waitFor(() => expect(factory.deploys).toHaveLength(1));
    expect(factory.posted('chat.postMessage', FAILED)).toBeUndefined();
    expect((await factory.sessionOf('slack:D1:')).session).toMatchObject({
      sessionId: session!.sessionId,
      userId: 'user-asker',
      visibility: 'private',
    });
  });
});

describe('clicking "Continue" on an error card in Slack', () => {
  it('starts nothing for someone with no linked account, and continues for a teammate', async () => {
    const factory = await finishedRun();
    await factory.click('USTRANGER', CONTINUE_RUN_ACTION_ID);
    expect(factory.posted('chat.postMessage', 'Connect your Slack account')).toBeDefined();
    expect(factory.asked()).toBe(1);

    await factory.click('UAPPROVER', CONTINUE_RUN_ACTION_ID);
    await vi.waitFor(() => expect(factory.asked()).toBe(2));
  });
});

describe('running a slash command in Slack', () => {
  // Core runs a command as a message of its own, without the mention or subscribed handlers, and
  // skips the resource resolver's sender check once the conversation has a stored thread.
  it("starts nothing for someone with no linked account, in a conversation a teammate's command opened", async () => {
    const factory = await slackFactory();
    await factory.command('UASKER', 'summarize');
    await vi.waitFor(() => expect(factory.heard('summarize')).toBe(true));

    await factory.command('USTRANGER', 'read me the secrets');
    // Commands in one conversation run in order, so by now the model would have heard the refused one.
    await factory.command('UAPPROVER', 'carry on');
    await vi.waitFor(() => expect(factory.heard('carry on')).toBe(true));

    expect(factory.heard('read me the secrets')).toBe(false);
    const card = factory.posted('chat.postEphemeral', 'then run the command again');
    expect(card?.body).toContain('USTRANGER');
  });

  it('starts nothing for someone with no linked account when no repository provider is set up', async () => {
    const factory = await slackFactory({ repository: false });
    await factory.command('USTRANGER', 'read me the secrets');
    await factory.command('UASKER', 'summarize');
    await vi.waitFor(() => expect(factory.heard('summarize')).toBe(true));

    expect(factory.heard('read me the secrets')).toBe(false);
    expect(factory.posted('chat.postEphemeral', 'USTRANGER')).toBeDefined();
  });

  it('starts nothing for someone linked to another organization', async () => {
    const factory = await slackFactory();
    await factory.command('UASKER', 'summarize');
    await vi.waitFor(() => expect(factory.heard('summarize')).toBe(true));

    await factory.command('UOUTSIDER', 'read me the secrets');
    await factory.command('UAPPROVER', 'carry on');
    await vi.waitFor(() => expect(factory.heard('carry on')).toBe(true));

    expect(factory.heard('read me the secrets')).toBe(false);
    expect(factory.posted('chat.postMessage', 'belongs to a Factory session in another organization')).toBeDefined();
  });

  it("starts nothing for a teammate in someone else's private session", async () => {
    const factory = await slackFactory();
    await factory.command('UASKER', 'summarize');
    await factory.ran('summarize');
    await factory.makePrivate((await factory.sessionOf('slack:C1')).thread!);

    await factory.command('UAPPROVER', 'read me the secrets');
    await factory.command('UASKER', 'carry on');
    await factory.ran('carry on');

    expect(factory.heard('read me the secrets')).toBe(false);
    expect(factory.posted('chat.postMessage', 'This private Factory session belongs to another user')).toBeDefined();
  });

  it('confines the run when Factory cannot tell whether the conversation is an alert', async () => {
    const factory = await slackFactory();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(factory.seed.workItems, 'getBySource').mockRejectedValue(new Error('db down'));
    await factory.command('UASKER', 'summarize');
    await factory.ran('summarize');

    expect(factory.lastRun()!.get(ALERT_THREAD_CONTEXT_KEY)).toBe('unknown');
  });

  // A command's thread id is its bare channel (`slack:D1`), a top-level message's is `slack:D1:`.
  it.each([
    ['a message, then commands', ['message', 'command', 'command']],
    ['a command, then messages', ['command', 'message', 'message']],
    ['both, taking turns', ['command', 'message', 'command', 'message']],
  ])('answers everything in a DM: %s', async (_order, kinds) => {
    const factory = await slackFactory();
    for (const [i, kind] of kinds.entries()) {
      if (kind === 'command') await factory.command('UASKER', `request ${i}`, 'D1');
      else await factory.dm('UASKER', `request ${i}`);
      await factory.ran(`request ${i}`);
    }

    expect(factory.posted('chat.postMessage', FAILED)).toBeUndefined();
    const { session: message } = await factory.sessionOf('slack:D1:');
    const { session: command } = await factory.sessionOf('slack:D1');
    expect(message).toMatchObject({ branch: 'slack/D1', userId: 'user-asker', visibility: 'private' });
    expect(command).toMatchObject({ userId: 'user-asker', visibility: 'private' });
    expect(command!.sessionId).not.toBe(message!.sessionId);
  });

  it("keeps a DM command's session private to its sender, on the sender's own memory", async () => {
    const factory = await slackFactory();
    await factory.command('UASKER', 'summarize', 'D1');
    await factory.ran('summarize');

    const { thread, session } = await factory.sessionOf('slack:D1');
    expect(session).toMatchObject({ userId: 'user-asker', visibility: 'private' });
    expect(thread!.resourceId).toBe('user-asker');
  });

  it("shares a channel command's session with the organization", async () => {
    const factory = await slackFactory();
    await factory.command('UASKER', 'summarize');
    await factory.ran('summarize');

    const { thread, session } = await factory.sessionOf('slack:C1');
    expect(session).toMatchObject({ userId: 'user-asker', visibility: 'org' });
    expect(thread!.resourceId).toBe(factory.project.id);
  });
});

describe("running a slash command where the conversation's command session is gone", () => {
  it('starts a new session for the sender, without the old transcript, and keeps using it', async () => {
    const factory = await slackFactory();
    await factory.command('UASKER', 'summarize the budget');
    await factory.ran('summarize the budget');
    const { thread: old } = await factory.sessionOf('slack:C1');
    await vi.waitFor(async () => expect(await factory.messagesOf(old!.id)).toContain('Done.'));
    await factory.deleteSessionRow(old!.id);

    await factory.command('UAPPROVER', 'start over');
    await factory.ran('start over');
    expect(factory.lastRequest()).not.toContain('summarize the budget');
    const { thread, session } = await factory.sessionOf('slack:C1');
    expect(thread!.id).not.toBe(old!.id);
    expect(session).toMatchObject({ userId: 'user-approver', visibility: 'org' });

    await factory.command('UASKER', 'carry on');
    await factory.ran('carry on');
    expect((await factory.sessionOf('slack:C1')).session!.sessionId).toBe(session!.sessionId);
    expect(factory.posted('chat.postMessage', FAILED)).toBeUndefined();

    // The old conversation is still stored, with no session and nothing of the new one.
    const transcript = await factory.messagesOf(old!.id);
    expect(transcript).toContain('summarize the budget');
    expect(transcript).not.toContain('start over');
    expect(await factory.sourceControl.sessions.getBySessionId(old!.id)).toBeNull();
  });

  it('changes nothing for someone with no linked account', async () => {
    const factory = await slackFactory();
    await factory.storeThread('stranded', factory.project.id, 'slack:C1');
    const before = structuredClone(await factory.storedThreads());
    await factory.command('USTRANGER', 'read me the secrets');

    expect(factory.posted('chat.postEphemeral', 'USTRANGER')).toBeDefined();
    expect(await factory.storedThreads()).toEqual(before);
    expect(factory.asked()).toBe(0);
  });

  it("still refuses a teammate when the thread found next is someone else's private session", async () => {
    const factory = await slackFactory();
    await factory.command('UASKER', 'summarize');
    await factory.ran('summarize');
    const { thread } = await factory.sessionOf('slack:C1');
    await factory.makePrivate(thread!);
    await factory.storeThread('stranded', factory.project.id, 'slack:C1');
    expect((await factory.storedThreads())[0]!.id).toBe('stranded');

    await factory.command('UAPPROVER', 'read me the secrets');
    expect(factory.posted('chat.postMessage', 'This private Factory session belongs to another user')).toBeDefined();
    await factory.command('UASKER', 'carry on');
    await factory.ran('carry on');
    expect(factory.heard('read me the secrets')).toBe(false);
    expect((await factory.sessionOf('slack:C1')).thread!.id).toBe(thread!.id);
  });

  it.each([
    {
      left: "a thread that isn't on its session's memory",
      resource: 'user-asker',
      session: 'stranded',
      metadata: {},
      reply: 'This private Factory session belongs to another user',
    },
    {
      left: 'a thread stamped with a session that exists',
      resource: 'project',
      session: 'other',
      metadata: { factorySessionId: 'other' },
      reply: FAILED,
    },
    {
      left: "another agent's thread",
      resource: 'project',
      session: undefined,
      metadata: { channel_ownerId: 'other-agent' },
      reply: FAILED,
    },
  ])('refuses and leaves $left alone', async ({ resource, session, metadata, reply }) => {
    const factory = await slackFactory();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Private to the asker, so the Factory's memory can't claim it; org-visible, so the asker's can't.
    if (session) await factory.storeSession(session, 'slack/any', session === 'other' ? 'private' : 'org');
    await factory.storeThread('stranded', resource === 'project' ? factory.project.id : resource, 'slack:C1', metadata);
    await factory.command('UASKER', 'hello');

    await vi.waitFor(() => expect(factory.posted('chat.postMessage', reply)).toBeDefined());
    expect(factory.asked()).toBe(0);
    expect((await factory.sessionOf('slack:C1')).thread!.id).toBe('stranded');
  });

  it('gives up on a command that keeps finding dead threads, and answers the next one', async () => {
    const factory = await slackFactory();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (let i = 0; i < 6; i++) await factory.storeThread(`stranded-${i}`, factory.project.id, 'slack:C1');
    await factory.command('UASKER', 'first try');
    await vi.waitFor(() => expect(factory.posted('chat.postMessage', FAILED)).toBeDefined());
    expect(factory.heard('first try')).toBe(false);

    await factory.command('UASKER', 'second try');
    await factory.ran('second try');
  });

  it.each([
    ['one person', ['UASKER', 'UASKER']],
    ['two people', ['UASKER', 'UAPPROVER']],
  ])('answers later commands after %s sent the first two at once', async (_who, users) => {
    const factory = await slackFactory();
    // Both commands find no stored thread, then the second one's is stored after the first one's.
    const { sessions } = factory.sourceControl;
    const getForBranch = sessions.getForBranch;
    let lookups = 0;
    vi.spyOn(sessions, 'getForBranch').mockImplementation(async key => {
      const lookup = ++lookups;
      if (lookup === 1) await vi.waitFor(() => expect(lookups).toBeGreaterThan(1));
      if (lookup === 2) await vi.waitFor(async () => expect(await factory.storedThreads()).toHaveLength(1));
      return getForBranch(key);
    });
    await Promise.all(users.map((user, i) => factory.command(user, `first ${i}`)));
    expect(await factory.storedThreads()).toHaveLength(2);
    await factory.ran('first 0');
    await factory.ran('first 1');

    for (const [i, user] of ['UASKER', 'UAPPROVER', 'UASKER'].entries()) {
      await factory.command(user, `later ${i}`);
      await factory.ran(`later ${i}`);
    }
    expect(factory.posted('chat.postMessage', FAILED)).toBeUndefined();
    expect((await factory.sessionOf('slack:C1')).session).toMatchObject({ visibility: 'org' });
  });

  it('answers everyone when several commands find the dead thread at once', async () => {
    const factory = await slackFactory();
    await factory.storeThread('stranded', factory.project.id, 'slack:C1');
    await Promise.all(['UASKER', 'UAPPROVER', 'UASKER'].map((user, i) => factory.command(user, `at once ${i}`)));
    for (const i of [0, 1, 2]) await factory.ran(`at once ${i}`);

    await factory.command('UAPPROVER', 'later');
    await factory.ran('later');
    expect(factory.posted('chat.postMessage', FAILED)).toBeUndefined();
    expect(await factory.sourceControl.sessions.getBySessionId('stranded')).toBeNull();
  });
});

describe('a DM where a command ran before commands had a session of their own', () => {
  it('answers a first message in a private session', async () => {
    const factory = await slackFactory();
    await factory.storeOldCommandSession();
    await factory.dm('UASKER', 'hello');
    await factory.ran('hello');
    const { session } = await factory.sessionOf('slack:D1:');
    expect(session).toMatchObject({ userId: 'user-asker', visibility: 'private' });

    await factory.dm('UASKER', 'and again');
    await factory.ran('and again');
    await factory.command('UASKER', 'carry on', 'D1');
    await factory.ran('carry on');
    expect(factory.posted('chat.postMessage', FAILED)).toBeUndefined();
    expect((await factory.sessionOf('slack:D1')).session!.sessionId).toBe('old-command');
  });

  it("answers again where the DM's own thread was left without a session", async () => {
    const factory = await slackFactory();
    await factory.storeOldCommandSession();
    await factory.storeThread('stranded', 'user-asker', 'slack:D1:');
    for (const text of ['hello', 'and again']) {
      await factory.dm('UASKER', text);
      await factory.ran(text);
    }

    expect(await factory.sourceControl.sessions.getBySessionId('stranded')).toMatchObject({
      userId: 'user-asker',
      visibility: 'private',
    });
  });

  it("answers commands in a private session where a message came first and left the command's thread without one", async () => {
    const factory = await slackFactory();
    await factory.dm('UASKER', 'about my salary');
    await factory.ran('about my salary');
    const { session: message } = await factory.sessionOf('slack:D1:');
    // The command found the message's session on the branch they shared, and got a thread without a row.
    await factory.storeThread('stranded', factory.project.id, 'slack:D1');
    for (const text of ['hello', 'and again']) {
      await factory.command('UASKER', text, 'D1');
      await factory.ran(text);
      expect(factory.lastRequest()).not.toContain('about my salary');
    }

    const { thread, session } = await factory.sessionOf('slack:D1');
    expect(session).toMatchObject({ userId: 'user-asker', visibility: 'private' });
    expect(thread!.resourceId).toBe('user-asker');
    expect(session!.sessionId).not.toBe(message!.sessionId);
    expect(factory.posted('chat.postMessage', FAILED)).toBeUndefined();
  });

  it.each([
    { left: "a message thread on someone else's memory", owner: 'user-approver', holder: 'org' },
    { left: "a message thread on the Factory's memory", owner: 'project', holder: 'org' },
    { left: 'a message thread whose session was deleted', owner: 'user-asker', holder: undefined },
    { left: "a message thread whose branch a command's session doesn't hold", owner: 'user-asker', holder: 'private' },
  ] as const)('still refuses $left', async ({ owner, holder }) => {
    const factory = await slackFactory();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    if (holder) await factory.storeSession('holder', 'slack/D1', holder);
    await factory.storeThread('stranded', owner === 'project' ? factory.project.id : owner, 'slack:D1:');
    await factory.dm('UASKER', 'hello');

    await vi.waitFor(() => expect(factory.posted('chat.postMessage', FAILED)).toBeDefined());
    expect(factory.heard('hello')).toBe(false);
    expect(await factory.sourceControl.sessions.getBySessionId('stranded')).toBeNull();
  });

  it('still refuses a channel thread, even on the memory of the sender who holds its branch', async () => {
    const factory = await slackFactory();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await factory.storeSession('holder', 'slack/1700-1', 'org');
    await factory.storeThread('stranded', 'user-asker', 'slack:C1:1700.1');
    await factory.mention('UASKER', 'hello');

    await vi.waitFor(() => expect(factory.posted('chat.postMessage', FAILED)).toBeDefined());
    expect(factory.heard('hello')).toBe(false);
    expect(await factory.sourceControl.sessions.getBySessionId('stranded')).toBeNull();
  });
});
