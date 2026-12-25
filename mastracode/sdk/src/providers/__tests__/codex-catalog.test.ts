import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCodexSpeedTiers, resetCodexSpeedTiersCache } from '../codex-catalog.js';
import { withLocalCodexCatalog } from './local-codex-catalog.js';

type Handler = (request: IncomingMessage) => { status: number; body: string };

const servers: Server[] = [];

function serveCatalogFrom(server: Server) {
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  vi.stubGlobal('fetch', withLocalCodexCatalog(fetch, `http://127.0.0.1:${port}`));
}

async function catalogServer(handler: Handler) {
  const requests: IncomingMessage[] = [];
  const server = createServer((request, response) => {
    requests.push(request);
    const { status, body } = handler(request);
    response.writeHead(status, { 'content-type': 'application/json' }).end(body);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  serveCatalogFrom(server);
  return { requests };
}

const bearer = async () => ({ accessToken: 'oauth-token', accountId: 'acct-1' });

const catalog = {
  models: [
    {
      slug: 'gpt-6.2-sol',
      service_tiers: [{ id: 'priority' }, { id: 'ultrafast' }],
      additional_speed_tiers: ['fast', 'ultrafast'],
    },
    { slug: 'gpt-6.2-astra', service_tiers: [{ id: 'priority' }], additional_speed_tiers: ['fast'] },
    { slug: 'codex-auto-review' },
  ],
};

afterEach(async () => {
  vi.unstubAllGlobals();
  resetCodexSpeedTiersCache();
  await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve))));
});

describe('readCodexSpeedTiers', () => {
  it('reads the speed tiers each model advertises to the signed-in account', async () => {
    await catalogServer(() => ({ status: 200, body: JSON.stringify(catalog) }));

    const tiers = await readCodexSpeedTiers({ bearer });

    expect([...(tiers?.get('gpt-6.2-sol') ?? [])].sort()).toEqual(['priority', 'ultrafast']);
    expect([...(tiers?.get('gpt-6.2-astra') ?? [])]).toEqual(['priority']);
    expect(tiers?.get('codex-auto-review')?.size).toBe(0);
  });

  it('asks as the account: bearer token, account id, and the client version the catalog is gated on', async () => {
    const { requests } = await catalogServer(() => ({ status: 200, body: JSON.stringify(catalog) }));

    await readCodexSpeedTiers({ bearer, clientVersion: '0.200.0' });

    const [request] = requests;
    expect(request?.method).toBe('GET');
    expect(request?.url).toBe('/backend-api/codex/models?client_version=0.200.0');
    expect(request?.headers.authorization).toBe('Bearer oauth-token');
    expect(request?.headers['chatgpt-account-id']).toBe('acct-1');
  });

  it.each([
    ['an expired sign-in', 401, '{"error":"unauthorized"}'],
    ['a server error', 500, '{"error":"boom"}'],
    ['a body that is not a catalog', 200, '{"data":[]}'],
    ['a body that is not JSON', 200, 'not json'],
  ])('reports nothing for %s, so no tier is ever guessed', async (_name, status, body) => {
    await catalogServer(() => ({ status, body }));

    expect(await readCodexSpeedTiers({ bearer })).toBeUndefined();
  });

  it('reports nothing when the catalog cannot be reached or the account is not signed in', async () => {
    vi.stubGlobal('fetch', withLocalCodexCatalog(fetch, 'http://127.0.0.1:1'));
    expect(await readCodexSpeedTiers({ bearer })).toBeUndefined();
    vi.unstubAllGlobals();
    await catalogServer(() => ({ status: 200, body: JSON.stringify(catalog) }));
    expect(
      await readCodexSpeedTiers({
        bearer: async () => {
          throw new Error('not signed in');
        },
      }),
    ).toBeUndefined();
  });

  it('asks once per account for a while, and asks again after a failure', async () => {
    let status = 500;
    const { requests } = await catalogServer(() => ({ status, body: JSON.stringify(catalog) }));

    expect(await readCodexSpeedTiers({ bearer })).toBeUndefined();
    status = 200;
    expect(await readCodexSpeedTiers({ bearer })).toBeDefined();
    expect(await readCodexSpeedTiers({ bearer })).toBeDefined();
    expect(requests).toHaveLength(2);

    expect(
      await readCodexSpeedTiers({ bearer: async () => ({ accessToken: 't', accountId: 'acct-2' }) }),
    ).toBeDefined();
    expect(requests).toHaveLength(3);
  });

  it('gives up waiting after waitMs, and keeps the answer for the next caller when the catalog does arrive', async () => {
    const delayMs = 600;
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url ?? '');
      setTimeout(
        () => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(catalog)),
        delayMs,
      );
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    serveCatalogFrom(server);

    expect(await readCodexSpeedTiers({ bearer, waitMs: 50 })).toBeUndefined();
    expect(await readCodexSpeedTiers({ bearer })).toBeDefined();
    expect(requests).toHaveLength(1);
  });
});
