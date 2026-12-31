import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { createDiscordAdapter } from '@chat-adapter/discord';
import { Agent } from '@mastra/core/agent';
import { formatToolApproval } from '@mastra/core/channels';
import type { ToolDisplayFn } from '@mastra/core/channels';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { createTool } from '@mastra/core/tools';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const COMMAND = 'pnpm test --filter foo';
/** As long as the ids Anthropic models give their tool calls. */
const TOOL_CALL_ID = 'toolu_01AbCdEfGhIjKlMnOpQrStUv';
/** The first run in a cold process can take seconds on a busy machine. */
const SLOW = { timeout: 10_000 };
const THREAD = { thread: 'linked-thread', resource: 'user-1' };

type Message = {
  content?: string;
  embeds?: { description?: string }[];
  components?: { components: { custom_id: string; label: string }[] }[];
};

const keys = generateKeyPairSync('ed25519');
const publicKey = Buffer.from(keys.publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('hex');

let discordApi: Server;
let apiUrl: string;
/** The channel's messages by id, as their last edit left them. */
let messages: Map<string, Message>;

beforeAll(async () => {
  // Stands in for Discord's REST API, so the adapter builds and sends real requests.
  discordApi = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => (raw += chunk));
    req.on('end', () => {
      const [, , , resource, messageId] = req.url!.split('/');
      const id = messageId ?? String(1000 + messages.size);
      if (resource === 'messages') messages.set(id, { ...messages.get(id), ...JSON.parse(raw) });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id }));
    });
  });
  await new Promise<void>(resolve => discordApi.listen(0, '127.0.0.1', resolve));
  apiUrl = `http://127.0.0.1:${(discordApi.address() as AddressInfo).port}`;
});
afterAll(() => new Promise(resolve => discordApi.close(resolve)));

const running: Mastra[] = [];
beforeEach(() => {
  messages = new Map();
});
afterEach(async () => {
  await Promise.all(running.splice(0).map(mastra => mastra.shutdown({ drainTimeout: 0 })));
});

/** Calls the tool, then answers once it has the tool's outcome. */
function model() {
  return new MastraLanguageModelV2Mock({
    doStream: async ({ prompt }) => {
      const answered = prompt.at(-1)?.role === 'tool';
      const parts = answered
        ? [
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'All done.' },
            { type: 'text-end', id: 't' },
          ]
        : [
            {
              type: 'tool-call',
              toolCallId: TOOL_CALL_ID,
              toolName: 'execute_command',
              input: JSON.stringify({ command: COMMAND }),
            },
          ];
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        // SAFETY: these parts follow the model stream protocol; its part type isn't exported to this package.
        stream: ReadableStream.from([
          { type: 'stream-start', warnings: [] },
          ...parts,
          {
            type: 'finish',
            finishReason: answered ? 'stop' : 'tool-calls',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          },
        ] as never),
      };
    },
  });
}

/** A process that runs the agent. Pass the same storage to start another one. */
async function startProcess(
  storage: InMemoryStore,
  {
    execute,
    streaming,
    toolDisplay,
  }: { execute: () => Promise<unknown>; streaming: boolean; toolDisplay?: ToolDisplayFn },
) {
  const agent = new Agent({
    id: 'coder',
    name: 'coder',
    instructions: 'Runs commands.',
    model: model(),
    memory: new MockMemory({ storage }),
    tools: {
      execute_command: createTool({
        id: 'execute_command',
        description: 'Runs a command',
        requireApproval: true,
        execute,
      }),
    },
    channels: {
      adapters: {
        discord: {
          adapter: createDiscordAdapter({ apiUrl, applicationId: '1', botToken: 'token', publicKey }),
          gateway: false,
          streaming,
          toolDisplay,
        },
      },
    },
  });
  const mastra = new Mastra({ agents: { coder: agent }, storage, logger: false });
  running.push(mastra);
  await agent.getChannels()!.initialize(mastra);

  /** Someone presses a button, as Discord delivers it to the interactions endpoint. */
  const click = async (messageId: string, customId: string) => {
    const body = JSON.stringify({
      type: 3,
      id: '1',
      application_id: '1',
      token: 'token',
      guild_id: '10',
      channel_id: '20',
      channel: { id: '20', type: 0 },
      member: { user: { id: '30', username: 'ada', global_name: 'Ada' } },
      message: { id: messageId },
      data: { component_type: 2, custom_id: customId },
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const response = await agent.getChannels()!.handleWebhookEvent(
      'discord',
      new Request('http://localhost/interactions', {
        method: 'POST',
        headers: {
          'x-signature-ed25519': sign(null, Buffer.from(timestamp + body), keys.privateKey).toString('hex'),
          'x-signature-timestamp': timestamp,
        },
        body,
      }),
    );
    expect(response.status).toBe(200);
  };
  return { agent, click };
}

async function linkedThread() {
  const storage = new InMemoryStore();
  await (await storage.getStore('memory'))!.saveThread({
    thread: {
      id: THREAD.thread,
      resourceId: THREAD.resource,
      title: '',
      createdAt: new Date(),
      updatedAt: new Date(),
      metadata: {
        channel_platform: 'discord',
        channel_externalThreadId: 'discord:10:20',
        channel_externalChannelId: 'discord:10:20',
      },
    },
  });
  return storage;
}

const textOf = (message: Message) =>
  [message.content, ...(message.embeds ?? []).map(embed => embed.description)].join('\n');
const buttonsOf = (message: Message) => (message.components ?? []).flatMap(row => row.components);
const approvalCard = () => [...messages].find(([, message]) => buttonsOf(message).length > 0);

describe('an approval card for a long command', () => {
  /** Runs the agent until its card is posted. */
  async function postCard(options: Parameters<typeof startProcess>[1]) {
    const storage = await linkedThread();
    const poster = await startProcess(storage, options);
    await (await poster.agent.stream('Run the tests', { memory: THREAD })).consumeStream();

    await vi.waitFor(() => expect(approvalCard()).toBeDefined(), SLOW);
    const [messageId, card] = approvalCard()!;
    expect(textOf(card)).toContain(COMMAND);
    const button = (label: string) => buttonsOf(card).find(b => b.label === label)!.custom_id;
    return { storage, poster, messageId, button };
  }
  const untilAnswered = () =>
    vi.waitFor(() => expect([...messages.values()].map(textOf).join('\n')).toContain('All done.'), SLOW);

  it('can be approved when a custom toolDisplay builds it', async () => {
    const execute = vi.fn(async () => 'tests passed');
    const { poster, messageId, button } = await postCard({
      execute,
      streaming: false,
      toolDisplay: event =>
        event.kind === 'approval'
          ? {
              kind: 'post',
              message: formatToolApproval(event.displayName, event.argsSummary, event.toolCallId, true),
            }
          : undefined,
    });

    await poster.click(messageId, button('Approve'));
    await untilAnswered();

    expect(execute).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(textOf(messages.get(messageId)!)).toContain('Approved by Ada'), SLOW);
  }, 30_000);

  it('can be denied on another process, and still shows the command', async () => {
    const execute = vi.fn(async () => 'tests passed');
    const { storage, messageId, button } = await postCard({ execute, streaming: true });
    const other = await startProcess(storage, { execute, streaming: true });

    await other.click(messageId, button('Deny'));
    await untilAnswered();

    expect(execute).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(textOf(messages.get(messageId)!)).toContain('Denied by Ada'), SLOW);
    expect(textOf(messages.get(messageId)!)).toContain(COMMAND);
  }, 30_000);
});
