import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { gatewayChatModelCatalogs, MastraGateway } from './mastra.js';

/**
 * Hosts like managed agents build a MastraGateway per request, with the agent's own key. The
 * Gateway's catalog is ~3 MB, so these cases run against a real HTTP server standing in for it.
 */
describe('MastraGateway model list cache', () => {
  let server: Server;
  let baseUrl: string;
  let requests: string[];
  /** Answers /v1/models for a key; replace per test. */
  let respond: (key: string) => Promise<{ status: number; models: string[] }>;

  const advance = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));
  /** The cache key MastraGateway uses for a key on this server. */
  const catalogKey = (apiKey: string) => `${baseUrl}\n${createHash('sha256').update(apiKey).digest('hex')}`;
  const listModels = async (apiKey: string) =>
    (await new MastraGateway({ apiKey, baseUrl }).fetchProviders()).mastra?.models;
  /** Fails fast instead of hanging when a call waits on a download it should not wait for. */
  const withinOneSecond = <T>(promise: Promise<T>) =>
    Promise.race([
      promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('fetchProviders waited for the Gateway download')), 1000),
      ),
    ]);

  beforeAll(async () => {
    server = createServer((req, res) => {
      const key = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      requests.push(key);
      void respond(key).then(({ status, models }) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: models.map(id => ({ id, endpoints: ['chat'] })) }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T09:00:00Z'));
    process.env.MASTRA_GATEWAY_VERSION = 'v2';
    gatewayChatModelCatalogs.clear();
    requests = [];
    respond = async () => ({ status: 200, models: ['openai/gpt-5'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.MASTRA_GATEWAY_VERSION;
  });

  it('reopening the model picker with a new gateway per request downloads the list once', async () => {
    expect(await listModels('agent-key')).toEqual(['openai/gpt-5']);
    advance(60_000);
    expect(await listModels('agent-key')).toEqual(['openai/gpt-5']);

    expect(requests).toEqual(['agent-key']);
  });

  // The Gateway's list carries neither. Without them pickers can't tell a family's newest model from a retired one.
  it('dates the models the key can call and marks the deprecated ones, and only those', async () => {
    respond = async () => ({
      status: 200,
      models: ['anthropic/claude-opus-4.1', 'anthropic/claude-opus-5.5', 'acme/not-in-the-registry'],
    });

    const { mastra } = await new MastraGateway({ apiKey: 'agent-key', baseUrl }).fetchProviders();

    expect(mastra?.modelReleaseDates).toEqual({
      'anthropic/claude-opus-4.1': '2025-08-05',
      'anthropic/claude-opus-5.5': '2026-09-22',
    });
    expect(mastra?.deprecatedModels).toEqual(['anthropic/claude-opus-4.1']);
  });

  it("dates a model it serves under its maker's own id, which OpenRouter doesn't list", async () => {
    respond = async () => ({ status: 200, models: ['alibaba/qwen4-max', 'google/gemini-2.5-flash'] });

    const { mastra } = await new MastraGateway({ apiKey: 'agent-key', baseUrl }).fetchProviders();

    expect(mastra?.modelReleaseDates).toEqual({
      'alibaba/qwen4-max': '2026-11-16',
      'google/gemini-2.5-flash': '2025-06-17',
    });
    expect(mastra?.deprecatedModels).toEqual(['google/gemini-2.5-flash']);
  });

  it('pickers that open together share one download', async () => {
    const lists = await Promise.all([listModels('agent-key'), listModels('agent-key'), listModels('agent-key')]);

    expect(lists).toEqual([['openai/gpt-5'], ['openai/gpt-5'], ['openai/gpt-5']]);
    expect(requests).toEqual(['agent-key']);
  });

  it('each key sees its own models', async () => {
    respond = async key => ({
      status: 200,
      models: key === 'team-a' ? ['openai/gpt-5'] : ['anthropic/claude-opus-4-5'],
    });

    expect(await listModels('team-a')).toEqual(['openai/gpt-5']);
    expect(await listModels('team-b')).toEqual(['anthropic/claude-opus-4-5']);
    expect(requests).toEqual(['team-a', 'team-b']);
  });

  it('after five minutes, answers from the previous list while the new one downloads', async () => {
    await listModels('agent-key');

    advance(6 * 60_000);
    let finishDownload!: () => void;
    respond = () =>
      new Promise(resolve => {
        finishDownload = () => resolve({ status: 200, models: ['openai/gpt-5', 'openai/gpt-5-mini'] });
      });

    expect(await withinOneSecond(listModels('agent-key'))).toEqual(['openai/gpt-5']);
    await vi.waitFor(() => expect(requests).toHaveLength(2));

    finishDownload();
    await vi.waitFor(async () => expect(await listModels('agent-key')).toEqual(['openai/gpt-5', 'openai/gpt-5-mini']));
    expect(requests).toHaveLength(2);
  });

  it('keeps the last list through a Gateway outage and retries a minute later', async () => {
    await listModels('agent-key');

    advance(6 * 60_000);
    respond = async () => ({ status: 503, models: [] });
    expect(await listModels('agent-key')).toEqual(['openai/gpt-5']);
    // Wait until the cache has recorded the failure (and its retry time), not just until the server saw the request.
    await vi.waitFor(() => expect(gatewayChatModelCatalogs.isDue(catalogKey('agent-key'))).toBe(false));
    expect(requests).toHaveLength(2);

    advance(30_000);
    expect(await listModels('agent-key')).toEqual(['openai/gpt-5']);
    expect(requests).toHaveLength(2);

    respond = async () => ({ status: 200, models: ['openai/gpt-5', 'openai/gpt-5-mini'] });
    advance(31_000);
    await listModels('agent-key');
    await vi.waitFor(async () => expect(await listModels('agent-key')).toEqual(['openai/gpt-5', 'openai/gpt-5-mini']));
    expect(requests).toHaveLength(3);
  });

  it.each([401, 403])('stops listing models once the Gateway rejects the key (%i)', async status => {
    await listModels('agent-key');

    advance(6 * 60_000);
    respond = async () => ({ status, models: [] });
    expect(await listModels('agent-key')).toEqual(['openai/gpt-5']);

    await vi.waitFor(() =>
      expect(listModels('agent-key')).rejects.toThrow(`Gateway model catalog unavailable (${status})`),
    );
  });

  it('a gateway with its own transport gets its own list, even with the same URL and key', async () => {
    const proxied = new MastraGateway({
      apiKey: 'agent-key',
      baseUrl,
      customFetch: async () => Response.json({ data: [{ id: 'proxy/model', endpoints: ['chat'] }] }),
    });

    expect(await listModels('agent-key')).toEqual(['openai/gpt-5']);
    expect((await proxied.fetchProviders()).mastra?.models).toEqual(['proxy/model']);
    expect(await listModels('agent-key')).toEqual(['openai/gpt-5']);
    expect(requests).toEqual(['agent-key']);
  });

  it('reports a failure while it has no list yet, and the next call tries again', async () => {
    respond = async () => ({ status: 503, models: [] });
    await expect(listModels('agent-key')).rejects.toThrow('Gateway model catalog unavailable (503)');

    respond = async () => ({ status: 200, models: ['openai/gpt-5'] });
    expect(await listModels('agent-key')).toEqual(['openai/gpt-5']);
    expect(requests).toHaveLength(2);
  });
});
