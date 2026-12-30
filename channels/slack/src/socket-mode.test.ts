import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { createSlackAdapter } from '@chat-adapter/slack';
import { Agent } from '@mastra/core/agent';
import { AgentChannels } from '@mastra/core/channels';
import type { ChannelConfig } from '@mastra/core/channels';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Slack's side of Socket Mode: the Web API methods a start needs, and WebSockets that
 * greet the client and answer its close frame.
 */
async function startSlack() {
  let opens = 0;
  let connections = 0;
  let maxOpen = 0;
  let hold: Promise<void> = Promise.resolve();
  let answersClose = true;
  const sockets = new Set<Duplex>();

  const server = createServer(async (request, response) => {
    request.resume();
    const body: Record<string, unknown> = { ok: true, user_id: 'U1', bot_id: 'B1', user: 'bot' };
    if (request.url?.endsWith('/apps.connections.open')) {
      opens++;
      await hold;
      body.url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/socket`;
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(body));
  });
  server.on('upgrade', (request, socket) => {
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    connections++;
    sockets.add(socket);
    maxOpen = Math.max(maxOpen, sockets.size);
    socket.on('error', () => {});
    // Node keeps its half of an upgraded socket open after the client is gone.
    socket.on('end', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', (frame: Buffer) => {
      const isClose = (frame[0]! & 0x0f) === 0x8;
      if (isClose && answersClose) socket.end(Buffer.from([0x88, 0x00]));
    });
    const hello = Buffer.from(JSON.stringify({ type: 'hello' }));
    socket.write(Buffer.concat([Buffer.from([0x81, hello.length]), hello]));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

  return {
    apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`,
    opens: () => opens,
    connections: () => connections,
    open: () => sockets.size,
    maxOpen: () => maxOpen,
    /** Keep `apps.connections.open` pending until the returned function is called. */
    holdOpen() {
      const gate = Promise.withResolvers<void>();
      hold = gate.promise;
      return gate.resolve;
    },
    ignoreClose() {
      answersClose = false;
    },
    close: () => {
      sockets.forEach(socket => socket.destroy());
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

describe('Slack Socket Mode with the real adapter', () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const run of cleanup.splice(0).reverse()) await run();
  });

  async function slackAgent(slack: Awaited<ReturnType<typeof startSlack>>) {
    const adapter = createSlackAdapter({
      mode: 'socket',
      appToken: 'xapp-1',
      botToken: 'xoxb-1',
      signingSecret: 'secret',
      apiUrl: slack.apiUrl,
    });
    const agent = new Agent({
      id: 'bot',
      name: 'bot',
      instructions: 'x',
      model: 'openai/gpt-4o',
      channels: { adapters: { slack: adapter } },
    });
    const mastra = new Mastra({ logger: false, storage: new InMemoryStore(), agents: { bot: agent } });
    cleanup.push(() => mastra.shutdown({ drainTimeout: 0 }));
    return { agent, mastra, adapter };
  }

  async function fakeSlack() {
    const slack = await startSlack();
    cleanup.push(slack.close);
    return slack;
  }

  const settle = () => new Promise(resolve => setTimeout(resolve, 200));

  // The adapter forgets a socket it is still opening when it is disconnected, then opens it anyway.
  it.each(['disconnected', 'shut down'] as const)('leaves no socket when it is %s while connecting', async how => {
    const slack = await fakeSlack();
    const release = slack.holdOpen();
    const { mastra, adapter } = await slackAgent(slack);
    await vi.waitFor(() => expect(slack.opens()).toBe(1));

    // Slack answers after the stop has given up waiting.
    await (how === 'shut down' ? mastra.shutdown({ drainTimeout: 0 }) : mastra.__disconnectChannelAdapter(adapter));
    release();
    await vi.waitFor(() => expect(slack.connections()).toBe(1));
    await settle();

    expect(slack.open()).toBe(0);
  });

  // Slack's client waits up to 30s for the close to be confirmed, then forgets whichever socket is current.
  it.each([
    ['confirms the close', true],
    ['does not confirm the close', false],
  ])('keeps one socket when another platform is added and Slack %s', async (_label, confirms) => {
    const slack = await fakeSlack();
    const { agent, mastra } = await slackAgent(slack);
    await vi.waitFor(() => expect(slack.open()).toBe(1));
    if (!confirms) slack.ignoreClose();

    const existing = agent.getChannels()!.channelConfig;
    const added = { name: 'other', initialize: async () => {} } as unknown as ChannelConfig['adapters'][string];
    const next = new AgentChannels({ ...existing, adapters: { ...existing.adapters, other: added } });
    agent.setChannels(next);
    await next.initialize(mastra);
    await settle();

    expect(slack.connections()).toBe(2);
    expect(slack.maxOpen()).toBe(1);
    expect(slack.open()).toBe(1);

    await mastra.shutdown({ drainTimeout: 0 });
    await vi.waitFor(() => expect(slack.open()).toBe(0));
  });
});
