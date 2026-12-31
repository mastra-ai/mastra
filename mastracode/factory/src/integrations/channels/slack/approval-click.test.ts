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
async function slackFactory() {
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
  await sourceControl.projectRepositories.link({
    orgId: 'org-1',
    connectionId: connection.id,
    repositoryId: repo.id,
  });

  /** The request context each `deploy` call ran under. */
  const deploys: RequestContext[] = [];
  const storage = new InMemoryStore();
  const agent = new Agent({
    id: 'agent',
    name: 'agent',
    instructions: 'Test',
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
      sourceControls: [sourceControl],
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

  /** UASKER mentions the app, which starts a thread. */
  const mention = (text: string) =>
    send(
      'application/json',
      JSON.stringify({
        type: 'event_callback',
        team_id: 'T1',
        event_id: 'Ev1',
        event: {
          type: 'app_mention',
          user: 'UASKER',
          text: `<@UBOT> ${text}`,
          channel: 'C1',
          ts: '1700.1',
          team: 'T1',
        },
      }),
    );
  /** A button click on a card in that thread. */
  const click = async (user: string, actionId: string) => {
    const pending = await send(
      'application/x-www-form-urlencoded',
      new URLSearchParams({
        payload: JSON.stringify({
          type: 'block_actions',
          team: { id: 'T1' },
          user: { id: user, username: user },
          channel: { id: 'C1' },
          message: { ts: '1800.99', thread_ts: '1700.1' },
          actions: [{ action_id: actionId }],
        }),
      }).toString(),
    );
    await Promise.all(pending);
  };

  const memory = (await storage.getStore('memory'))!;
  const storedThread = async () => (await memory.listThreads({ perPage: 1 })).threads[0]!;
  /** Make the thread's session private without moving the thread to its owner's memory. */
  const hideSession = async () =>
    sourceControl.sessions.setVisibility({
      sessionId: (await storedThread()).id,
      visibility: 'private',
      expectedUserId: 'user-asker',
    });
  /** Make the thread's session private the way Factory does: its thread moves to its owner's memory and it reopens there. */
  const makePrivate = async () => {
    const thread = await storedThread();
    await controller.deleteSession({ sessionId: thread.id });
    await memory.saveThread({ thread: { ...thread, resourceId: 'user-asker' } });
    await hideSession();
  };
  const asked = () => llm.getRequests().length;
  const posted = (method: string, text: string) => calls.find(c => c.method === method && c.body.includes(text));
  return { seed, mention, click, calls, deploys, asked, posted, hideSession, makePrivate };
}

/** A run a linked person started with a mention, waiting on an approval card. */
async function parkedRun() {
  const factory = await slackFactory();
  await factory.mention('deploy it');
  await vi.waitFor(() => expect(factory.calls.some(c => c.body.includes('tool_approve:'))).toBe(true), {
    timeout: 10_000,
  });
  const ranAs = () => factory.deploys.map(context => context.get(FACTORY_SLACK_SENDER_KEY));
  const answer = (user: string, action: 'tool_approve' | 'tool_deny') => factory.click(user, `${action}:call_1`);
  return { ...factory, answer, ranAs };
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
    await run.makePrivate();
    await run.answer('UAPPROVER', 'tool_approve');

    expect(run.posted('chat.postMessage', 'This private Factory session belongs to another user')).toBeDefined();
    expect(run.ranAs()).toEqual([]);
    expect(run.asked()).toBe(asked);
  });

  it("does nothing in a thread on another memory than its session's", async () => {
    const run = await parkedRun();
    const asked = run.asked();
    // The session no longer claims its thread, which anyone in the Factory could have written.
    await run.hideSession();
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

describe('clicking "Continue" on an error card in Slack', () => {
  it('starts nothing for someone with no linked account, and continues for a teammate', async () => {
    const factory = await slackFactory();
    await factory.mention('look around');
    await vi.waitFor(() => expect(factory.asked()).toBe(1), { timeout: 10_000 });
    await factory.click('USTRANGER', CONTINUE_RUN_ACTION_ID);
    expect(factory.posted('chat.postMessage', 'Connect your Slack account')).toBeDefined();
    expect(factory.asked()).toBe(1);

    await factory.click('UAPPROVER', CONTINUE_RUN_ACTION_ID);
    await vi.waitFor(() => expect(factory.asked()).toBe(2));
  });
});
