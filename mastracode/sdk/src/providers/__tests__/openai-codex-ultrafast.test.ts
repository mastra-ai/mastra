import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createOpenAI } from '@ai-sdk/openai';
import { wrapLanguageModel } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetCodexSpeedTiersCache } from '../codex-catalog.js';
import type { CodexServiceTier } from '../model-ids.js';
import { buildOpenAICodexOAuthFetch, createCodexMiddleware } from '../openai-codex.js';
import { withLocalCodexCatalog } from './local-codex-catalog.js';

const authStorage = {
  reload: () => {},
  get: () => ({ type: 'oauth', access: 'oauth-token', expires: Date.now() + 3_600_000, accountId: 'acct-1' }),
  getApiKey: async () => 'oauth-token',
};

const servers: Server[] = [];

async function listen(onRequest: (request: IncomingMessage, body: string) => { status: number; body: string }) {
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', chunk => (text += chunk));
    request.on('end', () => {
      const { status, body } = onRequest(request, text);
      response.writeHead(status, { 'content-type': 'application/json' }).end(body);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Sends one turn through the real Codex fetch to a local server and returns the `service_tier` that reached the wire. */
async function wireServiceTier(tier: CodexServiceTier, catalog: { status: number; body: string } | 'unreachable') {
  const catalogBase = catalog === 'unreachable' ? 'http://127.0.0.1:1' : await listen(() => catalog);
  vi.stubGlobal('fetch', withLocalCodexCatalog(fetch, catalogBase));
  let sent: Record<string, unknown> | undefined;
  const backend = await listen((_request, body) => {
    sent = JSON.parse(body);
    return { status: 400, body: JSON.stringify({ error: { message: 'stop here' } }) };
  });
  const openai = createOpenAI({
    apiKey: 'oauth-dummy-key',
    baseURL: `${backend}/v1`,
    fetch: buildOpenAICodexOAuthFetch({ authStorage: authStorage as never, rewriteUrl: false }),
  });
  const model = wrapLanguageModel({
    model: openai.responses('gpt-6.2-sol'),
    middleware: createCodexMiddleware('medium', { serviceTier: tier }),
  });
  await expect(
    model.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }),
  ).rejects.toThrow();
  return sent?.service_tier;
}

const advertising = (tiers: string[]) => ({
  status: 200,
  body: JSON.stringify({ models: [{ slug: 'gpt-6.2-sol', service_tiers: tiers.map(id => ({ id })) }] }),
});

afterEach(async () => {
  vi.unstubAllGlobals();
  resetCodexSpeedTiersCache();
  await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve))));
});

describe('Codex Ultrafast on the wire', () => {
  it("sends the account's own tier id when the catalog advertises Ultrafast for the model", async () => {
    expect(await wireServiceTier('ultrafast', advertising(['priority', 'ultrafast']))).toBe('ultrafast');
  });

  it('drops the tier when the catalog does not advertise Ultrafast for the model', async () => {
    expect(await wireServiceTier('ultrafast', advertising(['priority']))).toBeUndefined();
  });

  it.each([
    ['answers with an error', { status: 500, body: '{}' }],
    ['cannot be reached', 'unreachable' as const],
  ])('drops the tier when the catalog %s, rather than guessing', async (_name, catalog) => {
    expect(await wireServiceTier('ultrafast', catalog)).toBeUndefined();
  });

  it('leaves Fast alone: it is still sent as priority without asking the catalog', async () => {
    expect(await wireServiceTier('fast', 'unreachable')).toBe('priority');
  });
});
