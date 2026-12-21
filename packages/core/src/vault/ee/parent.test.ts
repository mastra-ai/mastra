import { expect, it } from 'vitest';
import { z } from 'zod';
import { InMemoryStore } from '../../storage/mock';
import { LocalEncryption } from './encryption';
import { CredentialSource } from './source';
import { Vault, HmacGrantSigner } from './index';
import type { CredentialSourceRequest, VaultPrincipal } from './index';

const scope = { orgId: 'org', projectId: 'project', environmentId: 'prod' };
const url = (host = 'api.example.com') => new URL(`https://${host}/user`);

async function setup() {
  const db = new InMemoryStore();
  await db.init();
  const storage = (await db.getStore('vault'))!;
  const seen: CredentialSourceRequest[] = [];
  const vault = new Vault({
    storage,
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
    signer: new HmacGrantSigner([{ id: 'key', secret: 'k'.repeat(32) }]),
    onAudit: () => {},
    sources: [
      new CredentialSource({
        runtimes: { server: {}, sandbox: { placeholder: 'vault' } },
        id: 'sa',
        secret: z.string(),
        params: z.object({ project: z.string().optional() }),
        hosts: ['*.example.com'],
        authorize: async () => true,
        resolve: async input => {
          seen.push(input);
          return { headers: { authorization: `minted-from:${input.secret}` } };
        },
      }),
    ],
  });
  const bind = (owner: VaultPrincipal, sandboxId = 'sb') =>
    vault.bind({
      ...scope,
      ...owner,
      proxyUrl: 'https://vault.example.com',
      delivery: { type: 'remote' },
      target: { type: 'sandbox', sandboxId },
    });
  const check = (token: string | undefined, host?: string) =>
    vault.check({ token, request: { method: 'GET', url: url(host) } });
  // Simulates an attacker with write access to the database: overwrites a grant row in place.
  const tamper = (row: Awaited<ReturnType<typeof storage.listActiveGrants>>[number]) =>
    (storage as unknown as { db: { vaultGrants: Map<string, unknown> } }).db.vaultGrants.set(row.id, row);
  return { storage, vault, bind, check, seen, tamper };
}

it('encrypts source grant secrets and hands them only to the source', async () => {
  const { storage, vault, check, seen, tamper } = await setup();
  const grant = await vault.grants.create({
    ...scope,
    userId: 'alice',
    label: 'gcp',
    credential: { type: 'source', source: 'sa', params: { project: 'p' }, secret: 'service-account-json' },
  });
  expect(JSON.stringify(grant)).not.toContain('service-account-json');
  const [row] = await storage.listActiveGrants({ ...scope, ownerKind: 'user', ownerId: 'alice' });
  expect(JSON.stringify(row)).not.toContain('service-account-json');
  expect(row!.secretCiphertext).toBeTruthy();

  const token = await vault.startSession({
    ...scope,
    principal: { userId: 'alice' },
    target: { type: 'server', serverId: 'api' },
  });
  expect(await check(token)).toMatchObject({
    ok: true,
    headers: { authorization: 'minted-from:service-account-json' },
  });
  expect(seen[0]!.secret).toBe('service-account-json');

  // Grant signatures stop a ciphertext being moved onto another row; the ciphertext is also bound to its grant id on its own.
  const box = new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] });
  await expect(box.open(row!.secretCiphertext!, grant.id)).resolves.toBe('service-account-json');
  await expect(box.open(row!.secretCiphertext!, 'another-grant')).rejects.toThrow();
});

it('lets a binding borrow its principal grant and loses it the moment the parent is revoked', async () => {
  const { vault, bind, check } = await setup();
  const parent = await vault.grants.create({
    ...scope,
    userId: 'alice',
    label: 'gcp',
    credential: { type: 'source', source: 'sa', secret: 'sa-key' },
  });
  const binding = await bind({ userId: 'alice' });
  const link = await binding.grants.add({
    label: 'gcp',
    hosts: ['api.example.com'],
    credential: { type: 'parent', grantId: parent.id },
  });
  expect(link.credential).toEqual({ type: 'parent', grantId: parent.id });
  const token = binding.config.env.MASTRA_VAULT_TOKEN;
  expect(await check(token)).toMatchObject({ ok: true, headers: { authorization: 'minted-from:sa-key' } });
  // The link narrowed hosts; the parent's wider hosts do not leak through.
  expect(await check(token, 'logs.example.com')).toMatchObject({ ok: false });

  const expected = [{ grantId: link.id, target: 'sandbox', bindingId: binding.id, ...scope }];
  expect(await vault.grants.links({ orgId: scope.orgId, grantId: parent.id })).toEqual(expected);

  await vault.grants.revoke({ ...scope, userId: 'alice', grantId: parent.id });
  expect(await check(token)).toMatchObject({ ok: false, rejection: 'no_credential' });
  // The link outlives the parent so the app can still find what the revoked grant backed.
  expect(await vault.grants.links({ orgId: scope.orgId, grantId: parent.id })).toEqual(expected);

  await binding.grants.revoke({ grantId: link.id });
  expect(await vault.grants.links({ orgId: scope.orgId, grantId: parent.id })).toEqual([]);
});

it("lets a user's org-level grant follow them into any project binding, and no one else's", async () => {
  const { vault, bind, check } = await setup();
  const parent = await vault.grants.create({
    orgId: scope.orgId,
    userId: 'alice',
    label: 'gcp',
    credential: { type: 'source', source: 'sa', secret: 'org-key' },
  });
  const link = { label: 'gcp', credential: { type: 'parent' as const, grantId: parent.id } };
  const binding = await bind({ userId: 'alice' });
  await binding.grants.add(link);
  const token = binding.config.env.MASTRA_VAULT_TOKEN;
  expect(await check(token)).toMatchObject({ ok: true, headers: { authorization: 'minted-from:org-key' } });

  await expect((await bind({ userId: 'bob' }, 'sb2')).grants.add(link)).rejects.toThrow('not usable');
  await expect((await bind({ agentId: 'deployer' }, 'sb3')).grants.add(link)).rejects.toThrow('not usable');

  await vault.grants.revoke({ orgId: scope.orgId, userId: 'alice', grantId: parent.id });
  expect(await check(token)).toMatchObject({ ok: false, rejection: 'no_credential' });
});

it("lets an agent's project-level grant back a server it binds in any environment of that project", async () => {
  const { vault, check } = await setup();
  const parent = await vault.grants.create({
    orgId: scope.orgId,
    projectId: scope.projectId,
    agentId: 'deployer',
    label: 'platform',
    credential: { type: 'source', source: 'sa', secret: 'agent-key' },
  });
  const link = { label: 'platform', credential: { type: 'parent' as const, grantId: parent.id } };
  const bindServer = (owner: VaultPrincipal, environmentId: string, serverId: string) =>
    vault.bind({
      ...scope,
      environmentId,
      ...owner,
      proxyUrl: 'https://vault.example.com',
      delivery: { type: 'remote' },
      target: { type: 'server', serverId },
    });

  const server = await bindServer({ agentId: 'deployer' }, 'agent-env', 'agent-env');
  await server.grants.add(link);
  const token = server.config.env.MASTRA_VAULT_TOKEN;
  expect(await check(token)).toMatchObject({ ok: true, headers: { authorization: 'minted-from:agent-key' } });

  await expect((await bindServer({ agentId: 'other' }, 'agent-env', 's2')).grants.add(link)).rejects.toThrow(
    'not usable',
  );
  await expect((await bindServer({ userId: 'alice' }, 'agent-env', 's3')).grants.add(link)).rejects.toThrow(
    'not usable',
  );
  await expect(
    (
      await vault.bind({
        orgId: scope.orgId,
        projectId: 'another-project',
        environmentId: 'e',
        agentId: 'deployer',
        proxyUrl: 'https://vault.example.com',
        delivery: { type: 'remote' },
        target: { type: 'server', serverId: 's4' },
      })
    ).grants.add(link),
  ).rejects.toThrow('not usable');

  await vault.grants.revoke({
    orgId: scope.orgId,
    projectId: scope.projectId,
    agentId: 'deployer',
    grantId: parent.id,
  });
  expect(await check(token)).toMatchObject({ ok: false, rejection: 'no_credential' });
});

it("does not let an agent's org-level grant back bindings in a project", async () => {
  const { vault } = await setup();
  const parent = await vault.grants.create({
    orgId: scope.orgId,
    agentId: 'deployer',
    label: 'platform',
    credential: { type: 'source', source: 'sa', secret: 'agent-key' },
  });
  const server = await vault.bind({
    ...scope,
    agentId: 'deployer',
    proxyUrl: 'https://vault.example.com',
    delivery: { type: 'remote' },
    target: { type: 'server', serverId: 'org-wide' },
  });
  await expect(
    server.grants.add({ label: 'platform', credential: { type: 'parent', grantId: parent.id } }),
  ).rejects.toThrow('not usable');
});

it("lets a user's org-level grant cover an environment-only binding", async () => {
  const { vault } = await setup();
  const parent = await vault.grants.create({
    orgId: scope.orgId,
    userId: 'alice',
    label: 'gcp',
    credential: { type: 'source', source: 'sa', secret: 'org-key' },
  });
  const binding = await vault.bind({
    orgId: scope.orgId,
    environmentId: 'env-only',
    userId: 'alice',
    proxyUrl: 'https://vault.example.com',
    delivery: { type: 'remote' },
    target: { type: 'sandbox', sandboxId: 'sb-env' },
  });
  await expect(
    binding.grants.add({ label: 'gcp', credential: { type: 'parent', grantId: parent.id } }),
  ).resolves.toMatchObject({ credential: { type: 'parent', grantId: parent.id } });
});

it('lets a user narrow a grant to a project or environment', async () => {
  const { vault, bind } = await setup();
  const grant = (s: { projectId?: string; environmentId?: string }) =>
    vault.grants.create({
      orgId: scope.orgId,
      ...s,
      userId: 'alice',
      label: 'gcp',
      credential: { type: 'source', source: 'sa', secret: 'k' },
    });
  const link = async (grantId: string, s: Partial<typeof scope>, sandboxId: string) =>
    (
      await vault.bind({
        ...scope,
        ...s,
        userId: 'alice',
        proxyUrl: 'https://vault.example.com',
        delivery: { type: 'remote' },
        target: { type: 'sandbox', sandboxId },
      })
    ).grants.add({ label: 'l', credential: { type: 'parent', grantId } });

  const project = await grant({ projectId: 'project' });
  await expect(link(project.id, {}, 'a')).resolves.toBeTruthy();
  await expect(link(project.id, { environmentId: 'staging' }, 'b')).resolves.toBeTruthy();
  await expect(link(project.id, { projectId: 'other' }, 'c')).rejects.toThrow('not usable');

  const env = await grant({ projectId: 'project', environmentId: 'prod' });
  await expect(link(env.id, {}, 'd')).resolves.toBeTruthy();
  await expect(link(env.id, { environmentId: 'staging' }, 'e')).rejects.toThrow('not usable');
  await expect(
    bind({ userId: 'bob' }, 'f').then(b =>
      b.grants.add({ label: 'l', credential: { type: 'parent', grantId: env.id } }),
    ),
  ).rejects.toThrow('not usable');
});

it('refuses links to grants the binding principal cannot use', async () => {
  const { vault, bind } = await setup();
  const bobs = await vault.grants.create({
    ...scope,
    userId: 'bob',
    label: 'b',
    credential: { type: 'source', source: 'sa', secret: 'sa-json' },
  });
  const delegated = await vault.grants.create({
    ...scope,
    userId: 'alice',
    label: 'a',
    delegateAgentId: 'reviewer',
    credential: { type: 'source', source: 'sa', secret: 'sa-json' },
  });
  const other = await vault.grants.create({
    ...scope,
    environmentId: 'dev',
    userId: 'alice',
    label: 'dev',
    credential: { type: 'source', source: 'sa', secret: 'sa-json' },
  });
  const alice = await bind({ userId: 'alice' });
  const add = (b: typeof alice, grantId: string, hosts?: string[]) =>
    b.grants.add({ label: 'l', hosts, credential: { type: 'parent', grantId } });

  await expect(add(alice, bobs.id)).rejects.toThrow('not usable');
  await expect(add(alice, other.id)).rejects.toThrow('not usable');
  await expect(add(await bind({ agentId: 'deployer' }), delegated.id)).rejects.toThrow('not usable');
  // Acting for alice is not enough: only her delegate agent may borrow a delegated grant.
  const asDeployer = await bind({ userId: 'alice', agentId: 'deployer' });
  await expect(add(asDeployer, delegated.id)).rejects.toThrow('not usable');
  const asReviewer = await bind({ userId: 'alice', agentId: 'reviewer' });
  await expect(add(asReviewer, delegated.id)).resolves.toMatchObject({ credential: { type: 'parent' } });
  const own = await vault.grants.create({
    ...scope,
    userId: 'alice',
    label: 'o',
    hosts: ['api.example.com'],
    credential: { type: 'source', source: 'sa', secret: 'sa-json' },
  });
  await expect(add(alice, own.id, ['other.example.com'])).rejects.toThrow('Hosts not allowed by parent');
  // Links cannot chain, and only bindings can link.
  const link = await add(alice, own.id);
  await expect(add(await bind({ userId: 'alice' }, 'sb2'), link.id)).rejects.toThrow('not usable');
  await expect(
    vault.grants.create({ ...scope, userId: 'alice', label: 'x', credential: { type: 'parent', grantId: own.id } }),
  ).rejects.toThrow('Only binding grants');
});

it('fails closed when a parent row is tampered after the link is made', async () => {
  const { storage, vault, bind, check, tamper } = await setup();
  const parent = await vault.grants.create({
    ...scope,
    userId: 'alice',
    label: 'p',
    credential: { type: 'source', source: 'sa', secret: 'sa-json' },
  });
  const binding = await bind({ userId: 'alice' });
  await binding.grants.add({ label: 'l', credential: { type: 'parent', grantId: parent.id } });
  const token = binding.config.env.MASTRA_VAULT_TOKEN;
  expect(await check(token)).toMatchObject({ ok: true });
  const [row] = await storage.listActiveGrants({ ...scope, ownerKind: 'user', ownerId: 'alice' });
  tamper({ ...row!, hosts: ['*.evil.com', ...row!.hosts] });
  expect(await check(token)).toMatchObject({ ok: false, rejection: 'no_credential' });
});

it('rejects the removed authorization option and static grants without a secret', async () => {
  const { storage, vault } = await setup();
  const signer = new HmacGrantSigner([{ id: 'key', secret: 'k'.repeat(32) }]);
  expect(() => new Vault({ storage, signer, authorization: { authorize: async () => true } } as never)).toThrow(
    /no longer takes an authorization option/,
  );
  for (const secret of [undefined, ''])
    await expect(
      vault.grants.create({
        ...scope,
        userId: 'alice',
        label: 'x',
        hosts: ['api.example.com'],
        credential: { type: 'static', secret } as never,
      }),
    ).rejects.toThrow(/require a non-empty secret/);
  expect(await storage.listActiveGrants({ ...scope, ownerKind: 'user', ownerId: 'alice' })).toEqual([]);
});
