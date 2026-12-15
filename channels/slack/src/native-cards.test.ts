import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { cardToBlockKit } from '@chat-adapter/slack';
import type { SlackBlock } from '@chat-adapter/slack';
import { Agent } from '@mastra/core/agent';
import { formatToolApproval } from '@mastra/core/channels';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { createMockModel } from '@mastra/core/test-utils/llm-mock';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { toContainerBlock, toNativeCardBlock } from './native-cards';
import { SlackProvider } from './provider';
import type { SlackProviderConfig } from './types';

type Card = Parameters<typeof cardToBlockKit>[0];
type SlackCall = { method: string; body: { text?: string; markdown_text?: string; blocks?: SlackBlock[] } };

const deployCard: Card = {
  type: 'card',
  title: 'Deploy to production',
  subtitle: 'Requested by Ada',
  children: [
    { type: 'text', content: 'Ship **v2.4.0** to every region?' },
    {
      type: 'actions',
      children: [
        { type: 'button', id: 'deploy_cancel', label: 'Cancel', style: 'danger', value: 'run-1' },
        { type: 'button', id: 'deploy_confirm', label: 'Deploy', style: 'primary', value: 'run-1' },
      ],
    },
  ],
};

let slackApi: Server;
let apiUrl: string;
let calls: SlackCall[];

beforeAll(async () => {
  // Stand in for the Slack Web API, so the adapter's own HTTP client sends real requests.
  slackApi = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => (raw += chunk));
    req.on('end', () => {
      const form = new URLSearchParams(raw);
      const blocks = form.get('blocks');
      calls.push({
        method: req.url!.replace('/api/', ''),
        body: {
          text: form.get('text') ?? undefined,
          markdown_text: form.get('markdown_text') ?? undefined,
          blocks: blocks ? JSON.parse(blocks) : undefined,
        },
      });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, ts: '200.1', channel: 'C1' }));
    });
  });
  await new Promise<void>(resolve => slackApi.listen(0, '127.0.0.1', resolve));
  // SAFETY: a server listening on a TCP port reports an AddressInfo.
  apiUrl = `http://127.0.0.1:${(slackApi.address() as AddressInfo).port}/api/`;
});

afterAll(() => new Promise(resolve => slackApi.close(resolve)));

beforeEach(() => {
  calls = [];
  vi.stubEnv('SLACK_API_URL', apiUrl);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function connectedAdapter(config: SlackProviderConfig = {}) {
  const store = new InMemoryStore();
  const channels = (await store.getStore('channels'))!;
  await channels.saveInstallation({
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
  });
  const agent = new Agent({
    id: 'agent-1',
    name: 'Helper',
    instructions: 'Helps',
    model: createMockModel({ mockText: 'Hi' }),
  });
  const mastra = new Mastra({ storage: store, agents: { agent }, logger: false });
  const provider = new SlackProvider(config);
  provider.__attach(mastra);
  await provider.initialize();
  return provider.getAdapter('inst-1')!;
}

async function postedCard(card: Card, config?: SlackProviderConfig) {
  const adapter = await connectedAdapter(config);
  await adapter.postMessage('slack:C1:100.1', card);
  const posts = calls.filter(call => call.method === 'chat.postMessage');
  expect(posts).toHaveLength(1);
  return posts[0]!.body;
}

describe('Slack cards by default', () => {
  it('posts a card as header, context, section and actions blocks', async () => {
    const posted = await postedCard(deployCard);

    expect(posted.blocks).toEqual(cardToBlockKit(deployCard));
    expect(posted.blocks?.map(block => block.type)).toEqual(['header', 'context', 'section', 'actions']);
  });
});

describe('Slack cards with nativeCards', () => {
  it('posts a card that fits as one native card block', async () => {
    const posted = await postedCard(deployCard, { nativeCards: true });

    expect(posted.blocks).toEqual([
      {
        type: 'card',
        title: { type: 'plain_text', text: 'Deploy to production', emoji: true },
        subtitle: { type: 'mrkdwn', text: 'Requested by Ada' },
        body: { type: 'mrkdwn', text: 'Ship *v2.4.0* to every region?' },
        actions: [
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Cancel', emoji: true },
            action_id: 'deploy_cancel',
            value: 'run-1',
            style: 'danger',
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Deploy', emoji: true },
            action_id: 'deploy_confirm',
            value: 'run-1',
            style: 'primary',
          },
        ],
      },
    ]);
  });

  it('keeps the notification text of the default card', async () => {
    const defaultText = (await postedCard(deployCard)).text;
    calls = [];
    const nativeText = (await postedCard(deployCard, { nativeCards: true })).text;

    expect(nativeText).toBe(defaultText);
    expect(nativeText).toContain('Deploy to production');
  });

  it("posts a tool approval card with the buttons' action ids and values", async () => {
    const adapter = await connectedAdapter({ nativeCards: true });
    const approval = formatToolApproval('refund', 'order 42', 'call-1', true);
    await adapter.postMessage('slack:C1:100.1', approval);

    const [card] = calls.find(call => call.method === 'chat.postMessage')!.body.blocks!;
    expect(card).toMatchObject({
      type: 'card',
      body: { type: 'mrkdwn', text: '*refund* `order 42`\nRequires approval to run.' },
    });
    const value = JSON.stringify({ toolName: 'refund', argsSummary: 'order 42' });
    expect(card!.actions).toMatchObject([
      { action_id: 'tool_approve:call-1', value, style: 'primary' },
      { action_id: 'tool_deny:call-1', value, style: 'danger' },
    ]);
  });

  it('edits a posted card into a native card too', async () => {
    const adapter = await connectedAdapter({ nativeCards: true });
    const approved: Card = {
      type: 'card',
      children: [
        { type: 'text', content: '*refund* `order 42` ⋯' },
        { type: 'text', content: '✓ Approved by Ada' },
      ],
    };
    await adapter.editMessage('slack:C1:100.1', '200.1', approved);

    const update = calls.find(call => call.method === 'chat.update')!.body;
    expect(update.blocks).toEqual([
      { type: 'card', body: { type: 'mrkdwn', text: '*refund* `order 42` ⋯\n✓ Approved by Ada' } },
    ]);
    expect(update.text).toContain('Approved by Ada');
  });

  it('posts a titled card with a code block as a container holding the default blocks', async () => {
    const card: Card = {
      type: 'card',
      title: 'refund',
      subtitle: 'order 42',
      children: [
        { type: 'text', content: '```\n{ "refunded": true }\n```' },
        { type: 'actions', children: [{ type: 'button', id: 'run_continue', label: 'Continue' }] },
      ],
    };
    const [header, subtitle, ...children] = cardToBlockKit(card);

    expect((await postedCard(card, { nativeCards: true })).blocks).toEqual([
      {
        type: 'container',
        title: header!.text,
        subtitle: { type: 'mrkdwn', text: 'order 42' },
        child_blocks: children,
      },
    ]);
    expect(subtitle!.type).toBe('context');
    expect(children).toMatchObject([
      { type: 'section', text: { type: 'mrkdwn', text: '```\n{ "refunded": true }\n```' } },
      { type: 'actions', elements: [{ action_id: 'run_continue' }] },
    ]);
  });

  it('posts a titled card with more than three buttons as a container', async () => {
    const buttons = ['a', 'b', 'c', 'd'].map(id => ({ type: 'button' as const, id, label: id.toUpperCase() }));
    const card: Card = { type: 'card', title: 'Pick one', children: [{ type: 'actions', children: buttons }] };

    const [container] = (await postedCard(card, { nativeCards: true })).blocks!;
    expect(container).toMatchObject({ type: 'container', child_blocks: [{ type: 'actions' }] });
    expect(container!.child_blocks).toMatchObject([
      { elements: [{ action_id: 'a' }, { action_id: 'b' }, { action_id: 'c' }, { action_id: 'd' }] },
    ]);
  });

  it('posts an untitled card with a code block as the default blocks', async () => {
    // The shape of a tool result card from core, which has no title.
    const card: Card = {
      type: 'card',
      children: [
        { type: 'text', content: '*refund* `order 42`, 1.2s ✓' },
        { type: 'text', content: '```\n{ "refunded": true }\n```' },
      ],
    };

    expect((await postedCard(card, { nativeCards: true })).blocks).toEqual(cardToBlockKit(card));
  });

  it('posts plain text messages unchanged', async () => {
    const adapter = await connectedAdapter({ nativeCards: true });
    await adapter.postMessage('slack:C1:100.1', { markdown: 'Hello **there**' });

    const posted = calls.find(call => call.method === 'chat.postMessage')!.body;
    expect(posted.blocks).toBeUndefined();
    expect(posted.markdown_text).toBe('Hello **there**');
  });
});

describe('toNativeCardBlock', () => {
  const text = (content: string, style?: 'muted') => ({ type: 'text' as const, content, style });

  it("falls back for a body over Slack's 200 characters", () => {
    expect(toNativeCardBlock({ type: 'card', children: [text('a'.repeat(201))] })).toBeUndefined();
    expect(toNativeCardBlock({ type: 'card', children: [text('a'.repeat(200))] })).toMatchObject({ type: 'card' });
  });

  it("falls back for a title over Slack's 150 characters", () => {
    expect(toNativeCardBlock({ type: 'card', title: 't'.repeat(151), children: [] })).toBeUndefined();
  });

  it('falls back for children the native card cannot show', () => {
    const fields: Card = {
      type: 'card',
      title: 'Order',
      children: [{ type: 'fields', children: [{ type: 'field', label: 'Total', value: '$4' }] }],
    };
    const buttonsAboveText: Card = {
      type: 'card',
      children: [{ type: 'actions', children: [{ type: 'button', id: 'go', label: 'Go' }] }, text('After')],
    };

    expect(toNativeCardBlock(fields)).toBeUndefined();
    expect(toNativeCardBlock(buttonsAboveText)).toBeUndefined();
  });

  it('falls back for a code block, which Slack does not document in a card body', () => {
    expect(toNativeCardBlock({ type: 'card', children: [text('```\nok\n```')] })).toBeUndefined();
  });

  it('puts trailing muted text in the subtext, and falls back when body text follows it', () => {
    expect(toNativeCardBlock({ type: 'card', children: [text('Body'), text('Footnote', 'muted')] })).toEqual({
      type: 'card',
      body: { type: 'mrkdwn', text: 'Body' },
      subtext: { type: 'mrkdwn', text: 'Footnote' },
    });
    expect(toNativeCardBlock({ type: 'card', children: [text('Footnote', 'muted'), text('Body')] })).toBeUndefined();
  });

  it('keeps a link button and the hero image', () => {
    const card: Card = {
      type: 'card',
      title: 'Connect Slack',
      imageUrl: 'https://example.com/hero.png',
      children: [{ type: 'actions', children: [{ type: 'link-button', url: 'https://example.com', label: 'Open' }] }],
    };

    expect(toNativeCardBlock(card)).toMatchObject({
      hero_image: { type: 'image', image_url: 'https://example.com/hero.png', alt_text: 'Connect Slack' },
      actions: [{ type: 'button', url: 'https://example.com', action_id: 'link-https://example.com' }],
    });
  });
});

describe('toContainerBlock', () => {
  const text = (content: string) => ({ type: 'text' as const, content });

  it('falls back for more than ten blocks inside', () => {
    const children = Array.from({ length: 11 }, (_, i) => text(`Line ${i}`));

    expect(toContainerBlock({ type: 'card', title: 'Log', children })).toBeUndefined();
    expect(toContainerBlock({ type: 'card', title: 'Log', children: children.slice(1) })).toMatchObject({
      type: 'container',
    });
  });

  it('falls back for a chart, which a container cannot hold', () => {
    const chart: Card = {
      type: 'card',
      title: 'Spend',
      children: [{ type: 'chart', title: 'By team', chart: { type: 'pie', segments: [{ label: 'Core', value: 3 }] } }],
    };

    expect(cardToBlockKit(chart).map(block => block.type)).toContain('data_visualization');
    expect(toContainerBlock(chart)).toBeUndefined();
  });

  it('falls back for a card without a title, which a container requires', () => {
    expect(toContainerBlock({ type: 'card', children: [text('```\nok\n```')] })).toBeUndefined();
  });
});
