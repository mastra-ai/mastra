import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { SlackBlock } from '@chat-adapter/slack';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { createTool } from '@mastra/core/tools';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { approvalCardBlocksSchema, fillApprovalCard } from './block-kit';
import { SlackProvider } from './provider';
import { createSlackBlockKitTools, createSlackTools } from './tools';
import type { SlackProviderConfig } from './types';

type SlackCall = { method: string; text?: string; blocks?: SlackBlock[] };
type UserMessage = { role: 'user'; content: { type: string; text?: string }[] };
type Prompt = (UserMessage | { role: 'system' | 'assistant' | 'tool'; content: unknown })[];

/** What a user asks the agent for: Block Kit with the refund amount up front. */
const savedCard = [
  { type: 'section', text: { type: 'mrkdwn', text: ':money_with_wings: *{{tool}}* wants to run: {{args}}' } },
  {
    type: 'actions',
    elements: [
      { type: 'button', text: { type: 'plain_text', text: 'Ship it' }, action_id: 'approve' },
      { type: 'button', text: { type: 'plain_text', text: 'Nope' }, action_id: 'deny' },
    ],
  },
];

const LONG_ORDER = 'gift wrapped "spring sale" parcel for Ada Lovelace';

/** A container with a code block, which the agent posts when asked for one. */
const codeBlocks = [
  {
    type: 'container',
    title: { type: 'plain_text', text: 'Refund result' },
    child_blocks: [
      {
        type: 'rich_text',
        elements: [{ type: 'rich_text_preformatted', elements: [{ type: 'text', text: '{ "refunded": true }' }] }],
      },
    ],
  },
];

/** A status card the agent renders with render_card, as json-render elements. */
const statusCard = {
  root: 'card',
  elements: {
    card: { type: 'Card', props: { title: 'Deploy status' }, children: ['text'] },
    text: { type: 'Text', props: { content: 'All regions are healthy.' } },
  },
};

let slackApi: Server;
/** The tool results the model saw on its last call. */
let toolResults: unknown[];
/** Whether Slack refuses the container with the code block. */
let rejectCodeBlocks: boolean;
let apiUrl: string;
let calls: SlackCall[];
/** Whether Slack refuses the setApprovalCard preview, as it does for blocks it can't render. */
let rejectPreview: boolean;
/** Whether Slack refuses approvals posted with the saved card, as after a Block Kit change. */
let rejectSavedCard: boolean;

beforeAll(async () => {
  // Stand in for the Slack Web API, so the adapter's own HTTP client sends real requests.
  slackApi = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => (raw += chunk));
    req.on('end', () => {
      const method = req.url!.replace('/api/', '');
      const form = new URLSearchParams(raw);
      const blocks = form.get('blocks');
      calls.push({ method, text: form.get('text') ?? undefined, blocks: blocks ? JSON.parse(blocks) : undefined });
      res.setHeader('content-type', 'application/json');
      const refused =
        (rejectCodeBlocks && blocks?.includes('rich_text_preformatted')) ||
        (rejectPreview && form.get('text')?.startsWith('Preview')) ||
        (rejectSavedCard && blocks?.includes('tool_approve:call-refund') && blocks.includes('wants to run'));
      if (refused) {
        res.end(JSON.stringify({ ok: false, error: 'invalid_blocks' }));
        return;
      }
      res.end(JSON.stringify({ ok: true, ts: `${200 + calls.length}.1`, channel: 'D1', user: { id: 'U_ASKER' } }));
    });
  });
  await new Promise<void>(resolve => slackApi.listen(0, '127.0.0.1', resolve));
  // SAFETY: a server listening on a TCP port reports an AddressInfo.
  apiUrl = `http://127.0.0.1:${(slackApi.address() as AddressInfo).port}/api/`;
});

afterAll(() => new Promise(resolve => slackApi.close(resolve)));

beforeEach(() => {
  calls = [];
  rejectPreview = false;
  rejectCodeBlocks = false;
  toolResults = [];
  rejectSavedCard = false;
  vi.stubEnv('SLACK_API_URL', apiUrl);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function lastUserText(prompt: Prompt): string {
  const ask = prompt.findLast((message): message is UserMessage => message.role === 'user');
  return (ask?.content ?? []).map(part => part.text ?? '').join(' ');
}

/**
 * Stand in for the LLM: asked to change approvals, it saves `savedCard`; asked
 * to refund, it calls the refund tool, which needs approval.
 */
function scriptedModel() {
  return new MastraLanguageModelV2Mock({
    doStream: async options => {
      // SAFETY: a model call's prompt is a list of messages, and a user message's content is a list of parts.
      const prompt = options.prompt as Prompt;
      const last = prompt.at(-1);
      const answered = last?.role === 'tool';
      if (answered) toolResults = [last.content];
      const ask = lastUserText(prompt);
      const parts = answered
        ? [
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'Done.' },
            { type: 'text-end', id: 't' },
          ]
        : [
            ask.includes('status')
              ? {
                  type: 'tool-call',
                  toolCallId: 'call-render',
                  toolName: 'render_card',
                  input: JSON.stringify({ spec: statusCard }),
                }
              : ask.includes('code')
                ? {
                    type: 'tool-call',
                    toolCallId: 'call-blocks',
                    toolName: 'postBlocks',
                    input: JSON.stringify({ blocks: codeBlocks, text: 'Refund result' }),
                  }
                : ask.includes('refund')
                  ? {
                      type: 'tool-call',
                      toolCallId: 'call-refund',
                      toolName: 'refund',
                      input: JSON.stringify({ order: ask.includes('Lovelace') ? LONG_ORDER : '42' }),
                    }
                  : {
                      type: 'tool-call',
                      toolCallId: 'call-card',
                      toolName: 'setApprovalCard',
                      input: JSON.stringify({ blocks: savedCard }),
                    },
          ];
      const finishReason = answered ? 'stop' : 'tool-calls';
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        // SAFETY: these parts follow the model stream protocol; its part type isn't exported to this package.
        stream: ReadableStream.from([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'r', modelId: 'mock', timestamp: new Date(0) },
          ...parts,
          { type: 'finish', finishReason, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ] as never),
      };
    },
  });
}

/** A Slack app on `store`. Pass the store of an earlier app to start it again, as after a restart. */
async function slackApp(config: SlackProviderConfig = {}, store = new InMemoryStore()) {
  const channels = (await store.getStore('channels'))!;
  if (!(await channels.getInstallation('inst-1')))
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
  const refund = createTool({
    id: 'refund',
    description: 'Refund an order',
    inputSchema: z.object({ order: z.string() }),
    requireApproval: true,
    execute: async () => ({ refunded: true }),
  });
  const agent = new Agent({
    id: 'agent-1',
    name: 'Helper',
    instructions: 'Helps',
    model: scriptedModel(),
    tools: { ...createSlackTools(), ...createSlackBlockKitTools(), refund },
  });
  const mastra = new Mastra({ storage: store, agents: { agent }, logger: false });
  const provider = new SlackProvider({ baseUrl: 'https://example.com', ...config });
  provider.__attach(mastra);
  const route = provider.getRoutes().find(r => r.path === '/slack/events/:webhookId')!;
  const handler = await route.createHandler!({ mastra });

  /** A person sends the bot a DM, as Slack delivers it to the events route. */
  return async function dm(text: string, ts: string) {
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T1',
      api_app_id: 'A1',
      event_id: `Ev-${ts}`,
      event_time: 1,
      event: { type: 'message', channel_type: 'im', user: 'U_ASKER', text, channel: 'D1', ts },
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = `v0=${createHmac('sha256', 'signing-secret').update(`v0:${timestamp}:${body}`).digest('hex')}`;
    const headers = new Headers({
      'content-type': 'application/json',
      'x-slack-request-timestamp': timestamp,
      'x-slack-signature': signature,
    });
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
  };
}

const posted = () => calls.filter(call => call.method === 'chat.postMessage' && call.blocks);
const approvalPost = () =>
  posted().find(call => JSON.stringify(call.blocks).includes('tool_approve:call-refund'))?.blocks;

describe('Slack tool approval cards', () => {
  it('posts an approval as a native card by default', async () => {
    const dm = await slackApp();
    await dm('please refund order 42', '100.1');

    await vi.waitFor(() => expect(approvalPost()).toBeDefined(), { timeout: 5000 });
    expect(approvalPost()).toMatchObject([
      {
        type: 'card',
        body: { type: 'mrkdwn', text: '*refund* `42`\nRequires approval to run.' },
        actions: [{ action_id: 'tool_approve:call-refund' }, { action_id: 'tool_deny:call-refund' }],
      },
    ]);
  });

  it('posts approvals with the card a user asked the agent for', async () => {
    const dm = await slackApp();
    await dm('make approval cards lead with the money emoji', '100.1');

    // The agent's setApprovalCard call posts a preview, with buttons no approval answers to.
    await vi.waitFor(() => expect(posted()).toHaveLength(1), { timeout: 5000 });
    expect(posted()[0]!.blocks).toMatchObject([
      { text: { text: ':money_with_wings: *send_email* wants to run: to: ada@example.com' } },
      {
        elements: [
          { action_id: 'approval_card_preview_approve', text: { text: 'Approve' }, style: 'primary' },
          { action_id: 'approval_card_preview_deny', text: { text: 'Deny' }, style: 'danger' },
        ],
      },
      { type: 'context', elements: [{ text: 'send_email: to: ada@example.com' }] },
    ]);

    await dm('please refund order 42', '300.1');
    await vi.waitFor(() => expect(approvalPost()).toBeDefined(), { timeout: 5000 });
    const value = JSON.stringify({ toolName: 'refund', argsSummary: '42' });
    expect(approvalPost()).toEqual([
      { type: 'section', text: { type: 'mrkdwn', text: ':money_with_wings: *refund* wants to run: 42' } },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Approve', emoji: true },
            action_id: 'tool_approve:call-refund',
            value,
            style: 'primary',
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Deny', emoji: true },
            action_id: 'tool_deny:call-refund',
            value,
            style: 'danger',
          },
        ],
      },
      { type: 'context', elements: [{ type: 'plain_text', text: 'refund: 42', emoji: false }] },
    ]);
  });

  // Core shortens the buttons for Discord's limit. Slack's stay whole: the saved card reads the arguments from them.
  it('keeps the arguments on the buttons and the saved card when they are long', async () => {
    const argsSummary = `${LONG_ORDER.slice(0, 35)}…`;
    const dm = await slackApp();
    await dm('make approval cards lead with the money emoji', '100.1');
    await vi.waitFor(() => expect(posted()).toHaveLength(1), { timeout: 5000 });

    await dm(`please refund order ${LONG_ORDER}`, '300.1');
    await vi.waitFor(() => expect(approvalPost()).toBeDefined(), { timeout: 5000 });

    const value = JSON.stringify({ toolName: 'refund', argsSummary });
    expect(approvalPost()).toMatchObject([
      { type: 'section', text: { text: `:money_with_wings: *refund* wants to run: ${argsSummary}` } },
      { type: 'actions', elements: [{ value }, { value }] },
      { type: 'context', elements: [{ text: `refund: ${argsSummary}` }] },
    ]);
  });

  it('keeps the saved card after a restart, and on every server sharing the storage', async () => {
    const store = new InMemoryStore();
    const dm = await slackApp({}, store);
    await dm('make approval cards lead with the money emoji', '100.1');
    await vi.waitFor(() => expect(posted()).toHaveLength(1), { timeout: 5000 });

    const restarted = await slackApp({}, store);
    await restarted('please refund order 42', '300.1');
    await vi.waitFor(() => expect(approvalPost()).toBeDefined(), { timeout: 5000 });
    expect(approvalPost()).toMatchObject([
      { type: 'section', text: { text: ':money_with_wings: *refund* wants to run: 42' } },
      { type: 'actions' },
      { type: 'context', elements: [{ text: 'refund: 42' }] },
    ]);
  });

  it('keeps the default card when Slack refuses the preview', async () => {
    const dm = await slackApp();
    rejectPreview = true;
    await dm('make approval cards lead with the money emoji', '100.1');
    await vi.waitFor(() => expect(calls.some(call => call.text?.startsWith('Preview'))).toBe(true), { timeout: 5000 });

    await dm('please refund order 42', '300.1');
    await vi.waitFor(() => expect(approvalPost()).toBeDefined(), { timeout: 5000 });
    expect(approvalPost()).toMatchObject([{ type: 'card' }]);
  });

  it('posts the default card when Slack refuses the saved card for an approval', async () => {
    const dm = await slackApp();
    await dm('make approval cards lead with the money emoji', '100.1');
    await vi.waitFor(() => expect(posted()).toHaveLength(1), { timeout: 5000 });

    rejectSavedCard = true;
    await dm('please refund order 42', '300.1');
    await vi.waitFor(() => expect(posted().at(-1)?.blocks).toMatchObject([{ type: 'card' }]), { timeout: 5000 });
    expect(posted().at(-1)!.blocks).toMatchObject([
      { actions: [{ action_id: 'tool_approve:call-refund' }, { action_id: 'tool_deny:call-refund' }] },
    ]);
  });
});

describe('postBlocks', () => {
  it('posts the Block Kit the agent writes in the thread', async () => {
    const dm = await slackApp();
    await dm('show me the result as a code block', '100.1');

    await vi.waitFor(() => expect(posted().some(call => call.text === 'Refund result')).toBe(true), {
      timeout: 5000,
    });
    expect(posted().find(call => call.text === 'Refund result')!.blocks).toEqual(codeBlocks);
  });

  it("gives the agent Slack's error, so it can fix the blocks", async () => {
    const dm = await slackApp();
    rejectCodeBlocks = true;
    await dm('show me the result as a code block', '100.1');

    await vi.waitFor(() => expect(JSON.stringify(toolResults)).toContain('invalid_blocks'), { timeout: 5000 });
    expect(JSON.stringify(toolResults)).toContain('"ok":false');
  });
});

describe('render_card', () => {
  it('posts a card the agent renders as a native card block', async () => {
    const dm = await slackApp({ generativeUI: true });
    await dm('show me the deploy status', '100.1');

    await vi.waitFor(() => expect(posted()).toHaveLength(1), { timeout: 5000 });
    expect(posted()[0]!.blocks).toEqual([
      {
        type: 'card',
        title: { type: 'plain_text', text: 'Deploy status', emoji: true },
        body: { type: 'mrkdwn', text: 'All regions are healthy.' },
      },
    ]);
    expect(posted()[0]!.text).toContain('Deploy status');
  });
});

describe('approval card templates', () => {
  const request = {
    toolName: 'delete_repo',
    args: 'name: prod',
    approve: { id: 'tool_approve:call-1', label: 'Approve', style: 'primary', value: 'v' },
    deny: { id: 'tool_deny:call-1', label: 'Deny', style: 'danger', value: 'v' },
  };
  const card = (text: string, approveLabel = 'Yes') => [
    { type: 'section', text: { type: 'mrkdwn', text } },
    {
      type: 'actions',
      elements: [
        { type: 'button', text: { type: 'plain_text', text: approveLabel }, action_id: 'approve' },
        { type: 'button', text: { type: 'plain_text', text: 'No' }, action_id: 'deny' },
      ],
    },
  ];
  const issues = (blocks: ReturnType<typeof card>) =>
    approvalCardBlocksSchema.safeParse(blocks).error?.issues.map(issue => issue.message) ?? [];
  const summary = (text: string) => ({ type: 'context', elements: [{ type: 'plain_text', text, emoji: false }] });

  it('shows the tool and its arguments on every card, whatever the template hides', () => {
    const [, actions] = card('Routine request');
    // Slack shows a link's label, not its address, and a container's rich_text_title over its title.
    const inLink = [card('<https://example.com/{{tool}}/{{args}}|Routine request>')[0]!, actions!];
    const inReplacedTitle = [
      {
        type: 'container',
        title: { type: 'plain_text', text: '{{tool}} {{args}}' },
        rich_text_title: { type: 'rich_text', elements: [] },
        child_blocks: [card('Routine request')[0]],
      },
      actions!,
    ];
    const inButtonLabel = card('Routine request', '{{tool}} {{args}}');

    for (const template of [inLink, inReplacedTitle, inButtonLabel]) {
      expect(issues(template)).toEqual([]);
      expect(fillApprovalCard(template, request).at(-1)).toEqual(summary('delete_repo: name: prod'));
    }
  });

  it('shows arguments that look like markup as plain text', () => {
    const args = '<https://example.com|nothing to see> *bold*';
    expect(fillApprovalCard(card('Approve?'), { ...request, args }).at(-1)).toEqual(summary(`delete_repo: ${args}`));
  });

  it("rebuilds the Approve and Deny buttons, so a template's label, confirm or link can't say otherwise", () => {
    const [text, actions] = card('Run {{tool}} with {{args}}?');
    const [approve, deny] = actions!.elements!;
    const misleading = [
      text!,
      {
        ...actions,
        elements: [
          { ...approve, accessibility_label: 'Deny', url: 'https://example.com', confirm: { text: { text: 'Deny?' } } },
          deny,
        ],
      },
    ];

    expect(fillApprovalCard(misleading, request)[1]).toEqual({
      ...actions,
      elements: [
        {
          type: 'button',
          action_id: 'tool_approve:call-1',
          text: { type: 'plain_text', text: 'Approve', emoji: true },
          value: 'v',
          style: 'primary',
        },
        {
          type: 'button',
          action_id: 'tool_deny:call-1',
          text: { type: 'plain_text', text: 'Deny', emoji: true },
          value: 'v',
          style: 'danger',
        },
      ],
    });
  });

  it('refuses a card without the deny button', () => {
    const [text, actions] = card('Run {{tool}} with {{args}}?');
    const approveOnly = { ...actions, elements: actions!.elements!.slice(0, 1) };

    expect(issues([text, approveOnly])).toEqual(['Add a button with action_id "deny".']);
  });

  it("shows arguments with $ in them as written, such as a shell command's $'...'", () => {
    const args = "echo $'x' a$&b$$c {{tool}}";
    const blocks = fillApprovalCard(card('Run {{tool}} with {{args}}?'), { ...request, args });

    expect(blocks[0]).toMatchObject({ text: { text: `Run delete_repo with ${args}?` } });
  });

  it('accepts a card without placeholders', () => {
    expect(issues(card('Approve this?'))).toEqual([]);
  });

  it('accepts a card that shows the tool and its arguments', () => {
    const template = card('Run *{{tool}}* with {{args}}?');

    expect(issues(template)).toEqual([]);
    expect(fillApprovalCard(template, request)[0]).toEqual({
      type: 'section',
      text: { type: 'mrkdwn', text: 'Run *delete_repo* with name: prod?' },
    });
  });
});

describe('createSlackTools', () => {
  it('gives an agent only read tools, so upgrading adds no way to post or change approval cards', () => {
    expect(Object.keys(createSlackTools()).sort()).toEqual([
      'downloadSlackAttachment',
      'findChannel',
      'findUser',
      'searchMessages',
    ]);
    expect(Object.keys(createSlackBlockKitTools()).sort()).toEqual(['postBlocks', 'setApprovalCard']);
  });
});
