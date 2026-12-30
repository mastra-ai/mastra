import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { LLMock } from '@copilotkit/aimock';
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { FACTORY_SLACK_SENDER_KEY } from '../../../tools/scope.js';
import { createSlackChannelsConfig } from './slack.js';

vi.setConfig({ testTimeout: 30_000 });

const SECRET = 'signing-secret';
const LINKS: Record<string, { orgId: string; userId: string }> = {
  UASKER: { orgId: 'org-1', userId: 'user-asker' },
  UAPPROVER: { orgId: 'org-1', userId: 'user-approver' },
};
let stops: Array<() => unknown>;

beforeEach(() => {
  stops = [];
  vi.stubEnv('MASTRACODE_PUBLIC_URL', 'https://factory.example');
});

afterEach(async () => {
  for (const stop of stops.reverse()) await stop();
  vi.unstubAllEnvs();
});

/** A run started from Slack by a linked person, waiting on an approval card, with only Slack's API faked. */
async function parkedRun() {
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

  const llm = new LLMock({ port: 0 });
  await llm.start();
  stops.push(() => llm.stop());
  llm.on({ sequenceIndex: 0 }, { toolCalls: [{ id: 'call_1', name: 'deploy', arguments: '{}' }] });
  llm.onMessage(/.*/, { content: 'Done.' });

  const ranAs: unknown[] = [];
  const agent = new Agent({
    id: 'agent',
    name: 'agent',
    instructions: 'Test',
    model: { id: 'openai/gpt-5.4-mini', url: `${llm.url}/v1`, apiKey: 'test' },
    tools: {
      deploy: createTool({
        id: 'deploy',
        description: 'Deploys',
        inputSchema: z.object({}),
        execute: async (_input, { requestContext }) => {
          ranAs.push(requestContext?.get(FACTORY_SLACK_SENDER_KEY));
          return { deployed: true };
        },
      }),
    },
  });
  const channelsConfig = createSlackChannelsConfig({
    slack: {
      botToken: 'xoxb-test',
      signingSecret: SECRET,
      apiUrl: `http://127.0.0.1:${(slackApi.address() as AddressInfo).port}/api/`,
    } as never,
    accountLinks: {
      getAccountLink: async ({ externalUserId }: { externalUserId: string }) => LINKS[externalUserId] ?? null,
      setDefaultFactory: async () => {},
    } as never,
    projects: { list: async () => [{ id: 'fp-1' }], get: async () => ({ id: 'fp-1' }) } as never,
  });
  const controller = new AgentController({
    id: 'code',
    storage: new InMemoryStore(),
    resourceId: 'fp-1',
    modes: [{ id: 'build', agent, defaultModelId: 'openai/gpt-5.4-mini' }],
    defaultModeId: 'build',
    channels: channelsConfig,
  });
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

  await send(
    'application/json',
    JSON.stringify({
      type: 'event_callback',
      team_id: 'T1',
      event_id: 'Ev1',
      event: {
        type: 'app_mention',
        user: 'UASKER',
        text: '<@UBOT> deploy it',
        channel: 'C1',
        ts: '1700.1',
        team: 'T1',
      },
    }),
  );
  await vi.waitFor(() => expect(calls.some(c => c.body.includes('tool_approve:'))).toBe(true), { timeout: 10_000 });

  const click = async (user: string, action: 'tool_approve' | 'tool_deny') => {
    const pending = await send(
      'application/x-www-form-urlencoded',
      new URLSearchParams({
        payload: JSON.stringify({
          type: 'block_actions',
          team: { id: 'T1' },
          user: { id: user, username: user },
          channel: { id: 'C1' },
          message: { ts: '1800.99', thread_ts: '1700.1' },
          actions: [{ action_id: `${action}:call_1` }],
        }),
      }).toString(),
    );
    await Promise.all(pending);
  };
  const asked = () => llm.getRequests().length;
  return { click, calls, ranAs, asked };
}

describe('clicking an approval card in Slack', () => {
  it.each(['tool_approve', 'tool_deny'] as const)(
    'does nothing for someone with no linked account, who is told how to connect (%s)',
    async action => {
      const run = await parkedRun();
      const asked = run.asked();
      await run.click('USTRANGER', action);

      expect(run.ranAs).toEqual([]);
      expect(run.asked()).toBe(asked);
      const card = run.calls.find(c => c.method === 'chat.postEphemeral');
      expect(card?.body).toContain('USTRANGER');
      expect(card?.body).toContain('then answer the request again');

      // The card still waits for someone who may answer it.
      await run.click('UAPPROVER', 'tool_approve');
      await vi.waitFor(() => expect(run.ranAs).toEqual([{ userId: 'user-approver', orgId: 'org-1' }]));
    },
  );
});
