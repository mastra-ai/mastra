import { HmacGrantSigner, Vault } from '@internal/auth/vault';
import { WorkOS } from '@workos-inc/node';
import { expect, it, vi, afterEach } from 'vitest';
import { WorkOSPipesProvider } from './pipes-provider';

afterEach(() => {
  vi.unstubAllGlobals();
});
it.each(['github', 'attio'] as const)('pins %s to the selected account and denies stale grants', async integration => {
  const host = `api.${integration}.com`;
  let connected = true;
  const seen: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname === host) {
      seen.push(req.headers.get('authorization') ?? '');
      return new Response('ok');
    }
    if (
      url.pathname === `/user_management/users/alice/connected_accounts/${integration}` &&
      url.searchParams.get('organization_id') === orgId &&
      url.searchParams.get('connected_account_id') === 'acct' &&
      url.searchParams.get('supports_multiple_connections') === 'true'
    )
      return Response.json({
        object: 'connected_account',
        id: 'acct',
        user_id: 'alice',
        organization_id: orgId,
        state: connected ? 'connected' : 'disconnected',
        scopes: [],
      });
    if (url.pathname === `/data-integrations/${integration}/token`) {
      const body = await req.json();
      if (
        body.organization_id === orgId &&
        body.user_id === 'alice' &&
        body.connected_account_id === 'acct' &&
        body.supports_multiple_connections
      )
        return Response.json({
          active: true,
          access_token: { access_token: 'selected', scopes: [], missing_scopes: [] },
        });
    }
    return new Response(null, { status: 404 });
  });
  const orgId = 'org';
  const provider = new WorkOSPipesProvider({
    integration,
    orgId,
    workos: new WorkOS('sk_test_fake', { clientId: 'client_test' }),
  });
  const vault = new Vault({
    connections: [provider],
    onAudit: () => {},
    signer: new HmacGrantSigner([{ id: 'k', secret: 'x'.repeat(32) }]),
  });
  const connection = await provider.getConnection({ userId: 'alice', connectionId: 'acct' });
  for (const userId of ['bob', 'alice']) {
    const binding = await vault.bindSandbox({
      orgId,
      userId,
      sandboxId: userId,
      delivery: { type: 'local' },
      proxyUrl: 'http://localhost',
    });
    await expect(binding.grants.add({ connection, hosts: [host, 'other.invalid'] })).rejects.toThrow();
    const add = binding.grants.add({ connection, hosts: [host] });
    if (userId === 'alice') await add;
    else await expect(add).rejects.toThrow();
    const read = (target: string) =>
      vault.fetch({ token: binding.config.env.MASTRA_VAULT_TOKEN, request: new Request(`https://${target}/`) });
    expect((await read('other.invalid')).ok).toBe(false);
    expect((await read(host)).ok).toBe(userId === 'alice');
    if (userId === 'alice') {
      connected = false;
      expect((await read(host)).ok).toBe(false);
    }
    await binding.revoke();
  }
  expect(seen).toEqual(['Bearer selected']);
});
