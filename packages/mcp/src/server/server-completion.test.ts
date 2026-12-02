import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createCompletionServer } from '../__fixtures__/completion-server';
import { rawRequest, serveHTTP } from './__tests__/harness.mock';
import type { ServedHTTP } from './__tests__/harness.mock';
import { MCPServer } from './server';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const tsxCli = path.join(path.dirname(require.resolve('tsx/package.json')), 'dist', 'cli.mjs');
const stdioFixture = path.join(__dirname, '..', '__fixtures__', 'completion-stdio-server.ts');

let served: ServedHTTP;

beforeAll(async () => {
  served = await serveHTTP(createCompletionServer());
});

afterAll(async () => {
  await served.close();
});

/** Every way a client reaches an MCPServer: stateless HTTP on both eras, and a stateful stdio connection. */
const connections: [string, () => Promise<Client>][] = [
  [
    '2026-07-28 over HTTP',
    async () => {
      const client = new Client({ name: 't', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
      await client.connect(new StreamableHTTPClientTransport(served.url));
      return client;
    },
  ],
  [
    '2025-11-25 over HTTP',
    async () => {
      const client = new Client({ name: 't', version: '1' }, { versionNegotiation: { mode: 'legacy' } });
      await client.connect(new StreamableHTTPClientTransport(served.url));
      expect(client.getNegotiatedProtocolVersion()).toBe('2025-11-25');
      return client;
    },
  ],
  [
    '2026-07-28 over stdio',
    async () => {
      const client = new Client({ name: 't', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [tsxCli, stdioFixture],
        env: { NODE_OPTIONS: process.env.NODE_OPTIONS ?? '' },
        stderr: 'pipe',
      });
      await client.connect(transport);
      return client;
    },
  ],
];

describe.each(connections)('argument completion, %s', (_label, connect) => {
  let client: Client;

  beforeAll(async () => {
    client = await connect();
  });

  afterAll(async () => {
    await client?.close();
  });

  it('suggests prompt argument values as the user types', async () => {
    expect(client.getServerCapabilities()?.completions).toEqual({});
    const { completion } = await client.complete({
      ref: { type: 'ref/prompt', name: 'code_review' },
      argument: { name: 'language', value: 'py' },
    });
    expect(completion).toEqual({ values: ['python', 'pytorch', 'pyside'], hasMore: false });
  });

  it('narrows suggestions with arguments the user already chose', async () => {
    const framework = (language: string) =>
      client.complete({
        ref: { type: 'ref/prompt', name: 'code_review' },
        argument: { name: 'framework', value: 'f' },
        context: { arguments: { language } },
      });
    expect((await framework('python')).completion.values).toEqual(['fastapi', 'flask']);
    expect((await framework('typescript')).completion.values).toEqual(['fastify']);
  });

  it('suggests resource template variables, using earlier variables as context', async () => {
    const owner = await client.complete({
      ref: { type: 'ref/resource', uri: 'repo://{owner}/{repo}' },
      argument: { name: 'owner', value: 'm' },
    });
    expect(owner.completion.values).toEqual(['mastra-ai', 'modelcontextprotocol']);

    const repo = await client.complete({
      ref: { type: 'ref/resource', uri: 'repo://{owner}/{repo}' },
      argument: { name: 'repo', value: 'mastra' },
      context: { arguments: { owner: 'mastra-ai' } },
    });
    expect(repo.completion).toEqual({ values: ['mastra', 'mastra-docs'], total: 2, hasMore: false });
  });

  it('resolves a concrete resource URI to the template it matches', async () => {
    const { completion } = await client.complete({
      ref: { type: 'ref/resource', uri: 'repo://mastra-ai/mastra' },
      argument: { name: 'repo', value: 'mastra-' },
      context: { arguments: { owner: 'mastra-ai' } },
    });
    expect(completion).toEqual({ values: ['mastra-docs'], total: 1, hasMore: false });

    await expect(
      client.complete({
        ref: { type: 'ref/resource', uri: 'issues://mastra-ai/mastra' },
        argument: { name: 'repo', value: '' },
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it('sends at most 100 values and reports the rest with hasMore and total', async () => {
    const { completion } = await client.complete({
      ref: { type: 'ref/prompt', name: 'catalog' },
      argument: { name: 'item', value: '' },
    });
    expect(completion.values).toHaveLength(100);
    expect(completion.values.at(-1)).toBe('item-99');
    expect(completion.hasMore).toBe(true);
    expect(completion.total).toBe(250);
  });

  it('reports hasMore when a callback limits its own results and returns a larger total', async () => {
    const tag = (value: string) =>
      client.complete({ ref: { type: 'ref/prompt', name: 'catalog' }, argument: { name: 'tag', value } });

    expect((await tag('')).completion).toEqual({
      values: ['tag-0', 'tag-1', 'tag-2', 'tag-3', 'tag-4'],
      total: 40,
      hasMore: true,
    });
    expect((await tag('tag-39')).completion).toEqual({ values: ['tag-39'], total: 1, hasMore: false });
  });

  it('rejects refs and arguments the server does not list with invalid params', async () => {
    const attempts = [
      { ref: { type: 'ref/prompt' as const, name: 'missing' }, argument: { name: 'language', value: '' } },
      { ref: { type: 'ref/prompt' as const, name: 'code_review' }, argument: { name: 'secret', value: '' } },
      { ref: { type: 'ref/resource' as const, uri: 'repo://{x}' }, argument: { name: 'x', value: '' } },
      { ref: { type: 'ref/resource' as const, uri: 'repo://readme' }, argument: { name: 'owner', value: '' } },
      { ref: { type: 'ref/resource' as const, uri: 'repo://{owner}/{repo}' }, argument: { name: 'path', value: '' } },
    ];
    for (const params of attempts) {
      await expect(client.complete(params)).rejects.toMatchObject({ code: -32602 });
    }
  });

  it('answers a failing or malformed completion callback with an internal error and keeps serving', async () => {
    for (const name of ['broken', 'malformed']) {
      await expect(
        client.complete({ ref: { type: 'ref/prompt', name: 'catalog' }, argument: { name, value: '' } }),
      ).rejects.toMatchObject({ code: -32603 });
    }
    const { completion } = await client.complete({
      ref: { type: 'ref/prompt', name: 'code_review' },
      argument: { name: 'language', value: 'ru' },
    });
    expect(completion.values).toEqual(['rust']);
  });
});

describe('a server without completion callbacks', () => {
  let plain: ServedHTTP;

  beforeAll(async () => {
    plain = await serveHTTP(
      new MCPServer({
        name: 'Plain',
        version: '1.0.0',
        tools: {},
        prompts: {
          listPrompts: async () => [{ name: 'code_review', arguments: [{ name: 'language' }] }],
          getPromptMessages: async () => [{ role: 'user', content: { type: 'text', text: 'review' } }],
        },
      }),
    );
  });

  afterAll(async () => {
    await plain.close();
  });

  it('does not declare completions and answers completion/complete with method not found', async () => {
    const client = new Client({ name: 't', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
    await client.connect(new StreamableHTTPClientTransport(plain.url));
    try {
      expect(client.getServerCapabilities()).not.toHaveProperty('completions');
      const response = await rawRequest(plain.url, {
        method: 'completion/complete',
        params: { ref: { type: 'ref/prompt', name: 'code_review' }, argument: { name: 'language', value: '' } },
      });
      expect(response.json().error).toMatchObject({ code: -32601 });
      expect((await client.getPrompt({ name: 'code_review' })).messages).toHaveLength(1);
    } finally {
      await client.close();
    }
  });
});
