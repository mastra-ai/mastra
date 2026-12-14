/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { DEFAULT_VAULT_MAX_BODY_BYTES, Vault } from '@internal/auth/vault';
import { describe, expect, it } from 'vitest';
import { vaultProxyRoutes } from './routes';

function proxy(vault: Vault, contentLength: string | null) {
  const route = vaultProxyRoutes({ vault })[0]!;
  if (!('handler' in route) || !route.handler) throw new Error('expected a handler');
  const headers = new Headers();
  if (contentLength != null) headers.set('content-length', contentLength);
  const request = new Request('http://broker.example/vault/proxy/api.x.com/user', {
    method: 'POST',
    headers,
    body: new ReadableStream({
      pull(controller) {
        controller.close();
      },
    }),
    duplex: 'half',
  });
  return route.handler({
    req: {
      url: request.url,
      method: request.method,
      raw: request,
      param: (name: string) => (name === 'host' ? 'api.x.com' : undefined),
    },
    get() {
      throw new Error('vault should come from route options');
    },
  } as never);
}

describe('vaultProxyRoutes body limit', () => {
  it('uses the configured vault limit instead of the default', async () => {
    const small = await proxy(new Vault({ maxBodyBytes: 8 }), '9');
    const aboveDefault = await proxy(
      new Vault({ maxBodyBytes: DEFAULT_VAULT_MAX_BODY_BYTES + 8 }),
      String(DEFAULT_VAULT_MAX_BODY_BYTES + 1),
    );

    expect(small.status).toBe(413);
    expect(aboveDefault.status).not.toBe(413);
  });
});
