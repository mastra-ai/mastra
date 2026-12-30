import { expect, it } from 'vitest';
import { z } from 'zod';
import { InMemoryStore } from '../../storage/mock';
import { LocalEncryption } from './encryption';
import { CredentialSource, HmacGrantSigner, Vault } from './index';
import type { CredentialSourceConfig, CredentialSourceRequest } from './index';

const scope = { orgId: 'org', projectId: 'project', environmentId: 'prod' };

const base = (over: Partial<CredentialSourceConfig<any>> = {}) =>
  new CredentialSource({
    id: 'gcp',
    hosts: ['logging.googleapis.com'],
    secret: z.string().refine(s => JSON.parse(s).type === 'service_account', 'not a service account'),
    authorize: async () => true,
    resolve: async () => ({ headers: { authorization: 'Bearer minted' } }),
    runtimes: {
      sandbox: {
        placeholder: 'vault-gcp',
        routes: [{ name: 'logging', path: '/v1/vault/gcp/logging/', upstream: 'https://logging.googleapis.com' }],
        setup: [
          {
            name: 'gcloud',
            check: 'command -v gcloud',
            run: 'install-gcloud',
            phase: 'build',
            egress: ['dl.google.com'],
          },
        ],
      },
    },
    ...over,
  });

async function open(sources: CredentialSource[]) {
  const db = new InMemoryStore();
  await db.init();
  const vault = new Vault({
    storage: (await db.getStore('vault'))!,
    signer: new HmacGrantSigner([{ id: 'k', secret: 'k'.repeat(32) }]),
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
    sources,
  });
  const token = (target: { type: 'server'; serverId: string } | { type: 'sandbox'; sandboxId: string }) =>
    vault.startSession({ ...scope, principal: { userId: 'alice' }, target });
  const check = async (url: string, target: Parameters<typeof token>[0]) =>
    vault.check({ token: await token(target), request: { method: 'GET', url: new URL(url) } });
  return { vault, check };
}

it('rejects source definitions a host could not apply safely', () => {
  expect(() => base({ runtimes: {} })).toThrow(/no runtime/);
  expect(() => base({ hosts: [] })).toThrow(/no hosts/);
  expect(() => base({ hosts: ['https://logging.googleapis.com'] })).toThrow(/invalid host/);
  expect(() => base({ hosts: ['*'] })).toThrow(/invalid host/);
  expect(() => base({ hosts: ['localhost:4410'] })).toThrow(/invalid host/);
  expect(() => base({ hosts: ['Logging.googleapis.com'] })).toThrow(/invalid host/);
  expect(() => base({ hosts: ['logging.googleapis.com', 'localhost', '127.0.0.1', '*.svc'] })).not.toThrow();
  expect(() =>
    base({ hosts: ['logging.googleapis.com', 'logging.googleapis.com.', '[::1]', '[2001:db8::1]'] }),
  ).not.toThrow();
  expect(() => base({ hosts: ['*.[::1]'] })).toThrow(/invalid host/);
  expect(() => base({ hosts: ['::1'] })).toThrow(/invalid host/);
  const sandbox = (over: object) => base({ runtimes: { sandbox: { placeholder: 'p', ...over } } });
  expect(() => base({ runtimes: { sandbox: { placeholder: '' } } })).toThrow(/placeholder/);
  expect(() => sandbox({ routes: [{ name: 'r', path: '/x/', upstream: 'http://logging.googleapis.com' }] })).toThrow(
    /https/,
  );
  expect(() => sandbox({ routes: [{ name: 'r', path: '/x/', upstream: 'https://evil.com' }] })).toThrow(
    /not a host of gcp/,
  );
  expect(() =>
    sandbox({
      routes: [
        { name: 'r', path: '/x/', upstream: 'https://logging.googleapis.com' },
        { name: 'r', path: '/y/', upstream: 'https://logging.googleapis.com' },
      ],
    }),
  ).toThrow(/Duplicate route/);
  expect(() =>
    sandbox({
      routes: [
        { name: 'r', path: '/x/', upstream: 'https://logging.googleapis.com', allow: [{ method: 'GET', path: '(' }] },
      ],
    }),
  ).toThrow();
  expect(() =>
    base({
      hosts: () => ['logging.googleapis.com'],
      runtimes: {
        sandbox: { placeholder: 'p', routes: [{ name: 'r', path: '/x/', upstream: 'https://logging.googleapis.com' }] },
      },
    }),
  ).toThrow(/hosts must be fixed/);
  expect(() => sandbox({ setup: [{ name: 's', run: '', phase: 'build' }] })).toThrow(/nothing to run/);
  expect(() => sandbox({ setup: [{ name: 's', run: 'x', phase: 'later' }] })).toThrow(/unknown phase/);
  expect(() => sandbox({ setup: [{ name: 's', run: 'x', phase: 'build', egress: ['not a host'] }] })).toThrow(
    /invalid host/,
  );
});

it('keeps its runtime description immutable after construction', () => {
  const runtimes = { sandbox: { placeholder: 'p', env: { A: 'b' } } };
  const source = base({ runtimes });
  runtimes.sandbox.env.A = 'changed';
  expect(source.runtimes.sandbox?.env).toEqual({ A: 'b' });
});

it('validates the secret before storing it and never stores an invalid one', async () => {
  const { vault } = await open([base()]);
  const create = (secret?: string) =>
    vault.grants.create({
      ...scope,
      userId: 'alice',
      label: 'g',
      credential: { type: 'source', source: 'gcp', secret },
    });
  await expect(create()).rejects.toThrow(/requires a secret/);
  await expect(create('{"type":"authorized_user"}')).rejects.toThrow(/^Invalid secret for credential source gcp$/);
  // Neither schema issues nor errors thrown while parsing may carry the secret into the error.
  const leak = await create('sk-live-12345').catch((e: Error) => e);
  expect(leak).toBeInstanceOf(TypeError);
  expect(String((leak as Error).message)).not.toContain('sk-live');
  await expect(create('{"type":"service_account"}')).resolves.toMatchObject({ hosts: ['logging.googleapis.com'] });
  expect(await vault.grants.list({ ...scope, userId: 'alice' })).toHaveLength(1);

  const { vault: plain } = await open([base({ secret: undefined, runtimes: { server: {} } })]);
  await expect(
    plain.grants.create({
      ...scope,
      userId: 'a',
      label: 'g',
      credential: { type: 'source', source: 'gcp', secret: 's' },
    }),
  ).rejects.toThrow(/takes no secret/);
});

it('derives hosts from validated params and hands the source the stored params', async () => {
  const seen: CredentialSourceRequest[] = [];
  const header = new CredentialSource({
    id: 'header',
    params: z.object({ host: z.string() }).strict(),
    hosts: p => [p.host],
    authorize: async () => true,
    resolve: async input => {
      seen.push(input);
      return { headers: { 'x-api-key': 'k' } };
    },
    runtimes: { server: {} },
  });
  const { vault, check } = await open([header]);
  const create = (params: unknown) =>
    vault.grants.create({
      ...scope,
      userId: 'alice',
      label: 'h',
      credential: { type: 'source', source: 'header', params: params as Record<string, unknown> },
    });
  await expect(create({ host: 'api.acme.dev', extra: 1 })).rejects.toThrow(/Invalid params/);
  await expect(create({ host: 'api acme' })).rejects.toThrow(/invalid host/);
  expect((await create({ host: 'api.acme.dev' })).hosts).toEqual(['api.acme.dev']);

  const server = { type: 'server' as const, serverId: 'api' };
  expect(await check('https://api.acme.dev/x', server)).toMatchObject({ ok: true, headers: { 'x-api-key': 'k' } });
  expect(seen[0]!.params).toEqual({ host: 'api.acme.dev' });
  expect(await check('https://other.acme.dev/x', server)).toMatchObject({ ok: false });
});

it('refuses requests from runtimes the source does not support', async () => {
  const { vault, check } = await open([base()]);
  await vault.grants.create({
    ...scope,
    userId: 'alice',
    label: 'g',
    credential: { type: 'source', source: 'gcp', secret: '{"type":"service_account"}' },
  });
  const url = 'https://logging.googleapis.com/v2/entries:list';
  expect(await check(url, { type: 'server', serverId: 'api' })).toMatchObject({
    ok: false,
    rejection: 'runtime_not_allowed',
  });
  expect(await check(url, { type: 'sandbox', sandboxId: 'sb' })).toMatchObject({ ok: true });
});
