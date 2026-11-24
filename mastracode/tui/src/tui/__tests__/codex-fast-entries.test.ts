import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resetCodexSpeedTiersCache } from '@mastra/code-sdk/providers/codex-catalog';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withFastEntries } from '../codex-fast-entries.js';

const sol = { id: 'openai/gpt-6.2-sol', modelName: 'gpt-6.2-sol', hasApiKey: true };
const astra = { id: 'openai/gpt-6.2-astra', modelName: 'gpt-6.2-astra', hasApiKey: true };
const signedIn = (type: 'oauth' | 'api_key') =>
  ({
    reload: () => {},
    get: () => ({ type, access: 'oauth-token', expires: Date.now() + 3_600_000, accountId: 'acct-1' }),
  }) as any;

let server: Server | undefined;

/** Serves the Codex model catalog from a local port and points the picker at it. */
async function serveCatalog(status: number, body: unknown) {
  const requests: string[] = [];
  server = createServer((request, response) => {
    requests.push(request.url ?? '');
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  process.env.MASTRACODE_CODEX_CATALOG_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/backend-api/codex/models`;
  return requests;
}

/** A catalog that accepts the request and never answers. */
async function serveHangingCatalog() {
  const requests: string[] = [];
  server = createServer(request => {
    requests.push(request.url ?? '');
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  process.env.MASTRACODE_CODEX_CATALOG_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/backend-api/codex/models`;
  return requests;
}

const catalogWhereOnlySolHasUltrafast = {
  models: [
    { slug: 'gpt-6.2-sol', service_tiers: [{ id: 'priority' }, { id: 'ultrafast' }] },
    { slug: 'gpt-6.2-astra', service_tiers: [{ id: 'priority' }] },
  ],
};

beforeEach(() => {
  process.env.MASTRACODE_CODEX_CATALOG_URL = 'http://127.0.0.1:1/backend-api/codex/models';
});

afterEach(async () => {
  delete process.env.MASTRACODE_CODEX_CATALOG_URL;
  resetCodexSpeedTiersCache();
  server?.closeAllConnections();
  await new Promise(resolve => (server ? server.close(resolve) : resolve(undefined)));
  server = undefined;
});

describe('withFastEntries', () => {
  it('adds the Fast entry with a ChatGPT sign-in', async () => {
    const listed = await withFastEntries([sol], { authStorage: signedIn('oauth') });

    expect(listed.map(model => model.id)).toEqual(['openai/gpt-6.2-sol', 'openai/gpt-6.2-sol:fast']);
  });

  it('adds nothing with an API key or no sign-in', async () => {
    expect(await withFastEntries([sol], { authStorage: signedIn('api_key') })).toEqual([sol]);
    expect(await withFastEntries([sol], {})).toEqual([sol]);
  });

  it("leaves a Factory's list as the Factory sent it, whatever this machine is signed in to", async () => {
    expect(
      await withFastEntries([sol], { authStorage: signedIn('oauth'), factory: { url: 'https://factory.test' } }),
    ).toEqual([sol]);
  });

  it('adds an Ultrafast entry only for the models the account catalog advertises it for', async () => {
    const requests = await serveCatalog(200, catalogWhereOnlySolHasUltrafast);

    const listed = await withFastEntries([sol, astra], { authStorage: signedIn('oauth') });

    expect(listed.map(model => model.id)).toEqual([
      'openai/gpt-6.2-sol',
      'openai/gpt-6.2-sol:fast',
      'openai/gpt-6.2-sol:ultrafast',
      'openai/gpt-6.2-astra',
      'openai/gpt-6.2-astra:fast',
    ]);
    expect(requests).toHaveLength(1);
  });

  it('keeps the Fast entries and adds no Ultrafast entry when the catalog cannot be read', async () => {
    await serveCatalog(500, {});

    const listed = await withFastEntries([sol], { authStorage: signedIn('oauth') });

    expect(listed.map(model => model.id)).toEqual(['openai/gpt-6.2-sol', 'openai/gpt-6.2-sol:fast']);
  });

  it('does not ask the catalog with an API key, a Factory list or no sign-in', async () => {
    const requests = await serveCatalog(200, catalogWhereOnlySolHasUltrafast);

    await withFastEntries([sol], { authStorage: signedIn('api_key') });
    await withFastEntries([sol], {});
    await withFastEntries([sol], { authStorage: signedIn('oauth'), factory: { url: 'https://factory.test' } });

    expect(requests).toEqual([]);
  });

  it('opens with the Fast entries within a couple of seconds when the catalog never answers', async () => {
    const requests = await serveHangingCatalog();
    const startedAt = Date.now();

    const listed = await withFastEntries([sol], { authStorage: signedIn('oauth') });

    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(listed.map(model => model.id)).toEqual(['openai/gpt-6.2-sol', 'openai/gpt-6.2-sol:fast']);
    expect(requests).toHaveLength(1);
  });

  it('does not ask the catalog when no OpenAI model is connected', async () => {
    const requests = await serveHangingCatalog();
    const claude = { id: 'anthropic/claude-sonnet-4', modelName: 'claude-sonnet-4', hasApiKey: true };
    const unconnected = { id: 'openai/gpt-6.2-sol', modelName: 'gpt-6.2-sol', hasApiKey: false };
    const startedAt = Date.now();

    const listed = await withFastEntries([claude, unconnected], { authStorage: signedIn('oauth') });

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(listed).toEqual([claude, unconnected]);
    expect(requests).toEqual([]);
  });
});
