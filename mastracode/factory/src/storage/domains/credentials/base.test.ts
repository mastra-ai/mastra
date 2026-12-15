/**
 * Model-credentials domain over a real backend (libsql `:memory:`): tenancy
 * isolation, user > org resolution precedence, refresh serialization (the
 * cross-backend stand-in for the pg FOR UPDATE re-check), and login-session
 * TTL cleanup on read.
 */

import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MAX_OAUTH_ACCOUNTS_PER_PROVIDER } from '@internal/factory-contract';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { PgFactoryStorage } from '@mastra/pg';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { createFactorySecretEncryption } from '../../../secret-encryption.js';
import type { FactorySecretEncryption } from '../../../secret-encryption.js';
import { ModelCredentialsStorage, OAuthAccountLimitError } from './base.js';

const oauth = (tag: string, expires: number) => ({
  type: 'oauth' as const,
  access: `at-${tag}`,
  refresh: `rt-${tag}`,
  expires,
});

async function makeLibsqlStore(encryption?: FactorySecretEncryption): Promise<ModelCredentialsStorage> {
  const backend = new LibSQLFactoryStorage({ id: 'credentials-test', url: ':memory:' });
  const domain = backend.registerDomain(new ModelCredentialsStorage(encryption));
  await backend.init();
  onTestFinished(() => backend.close());
  return domain;
}

describe('ModelCredentialsStorage', () => {
  it('isolates user rows per user and per org', async () => {
    const store = await makeLibsqlStore();
    await store.setCredential({ orgId: 'org1', userId: 'alice' }, 'anthropic', oauth('a', Date.now() + 60_000));

    expect(await store.getCredential({ orgId: 'org1', userId: 'alice' }, 'anthropic')).toMatchObject({
      access: 'at-a',
    });
    expect(await store.getCredential({ orgId: 'org1', userId: 'bob' }, 'anthropic')).toBeUndefined();
    expect(await store.getCredential({ orgId: 'org2', userId: 'alice' }, 'anthropic')).toBeUndefined();
    expect(await store.resolveCredential('org1', 'bob', 'anthropic', 'user')).toBeUndefined();
  });

  it('stores org-scoped OAuth credentials (org-wide sign-in)', async () => {
    const store = await makeLibsqlStore();

    await store.setCredential({ orgId: 'org1' }, 'anthropic', oauth('org', Date.now() + 60_000));
    expect(await store.getCredential({ orgId: 'org1' }, 'anthropic')).toMatchObject({ type: 'oauth' });
    // Visible to every org member through resolution.
    expect(await store.resolveCredential('org1', 'alice', 'anthropic', 'org')).toMatchObject({ scope: 'org' });
  });

  it('resolves exactly one scope and lists both scopes for management', async () => {
    const store = await makeLibsqlStore();
    await store.setCredential({ orgId: 'org1' }, 'openai', { type: 'api_key', key: 'sk-org' });
    await store.setCredential({ orgId: 'org1', userId: 'alice' }, 'openai', { type: 'api_key', key: 'sk-alice' });
    await store.setCredential({ orgId: 'org1', userId: 'alice' }, 'google', { type: 'api_key', key: 'sk-alice-g' });

    expect(await store.resolveCredential('org1', 'alice', 'openai', 'user')).toMatchObject({
      scope: 'user',
      credential: { key: 'sk-alice' },
    });
    expect(await store.resolveCredential('org1', 'alice', 'openai', 'org')).toMatchObject({
      scope: 'org',
      credential: { key: 'sk-org' },
    });
    expect(await store.resolveCredential('org1', 'bob', 'openai', 'user')).toBeUndefined();
    expect(await store.resolveCredential('org1', 'alice', 'google', 'org')).toBeUndefined();

    const aliceList = await store.listCredentials('org1', 'alice');
    expect(aliceList.map(r => r.scope).sort()).toEqual(['org', 'user', 'user']);
    const bobList = await store.listCredentials('org1', 'bob');
    expect(bobList).toHaveLength(1);
    expect(bobList[0]!.scope).toBe('org');
  });

  it('removes only the addressed scope', async () => {
    const store = await makeLibsqlStore();
    await store.setCredential({ orgId: 'org1' }, 'openai', { type: 'api_key', key: 'sk-org' });
    await store.setCredential({ orgId: 'org1', userId: 'alice' }, 'openai', { type: 'api_key', key: 'sk-alice' });

    expect(await store.removeCredential({ orgId: 'org1', userId: 'alice' }, 'openai')).toBe(true);
    expect(await store.resolveCredential('org1', 'alice', 'openai', 'org')).toMatchObject({ scope: 'org' });
    expect(await store.removeCredential({ orgId: 'org1', userId: 'alice' }, 'openai')).toBe(false);
  });

  it('refreshOAuth returns undefined without an OAuth row', async () => {
    const store = await makeLibsqlStore();
    expect(await store.refreshOAuth({ orgId: 'org1', userId: 'alice' }, 'anthropic', async c => c)).toBeUndefined();

    await store.setCredential({ orgId: 'org1', userId: 'alice' }, 'openai', { type: 'api_key', key: 'sk' });
    expect(await store.refreshOAuth({ orgId: 'org1', userId: 'alice' }, 'openai', async c => c)).toBeUndefined();
  });

  it('serializes concurrent refreshes: the loser sees the winner result and skips its own refresh', async () => {
    const store = await makeLibsqlStore();
    const tenant = { orgId: 'org1', userId: 'alice' };
    await store.setCredential(tenant, 'anthropic', oauth('old', Date.now() - 1000));

    let refreshes = 0;
    const refreshFn = vi.fn(async () => {
      refreshes += 1;
      return oauth(`new-${refreshes}`, Date.now() + 60_000);
    });

    const [first, second] = await Promise.all([
      store.refreshOAuth(tenant, 'anthropic', refreshFn),
      store.refreshOAuth(tenant, 'anthropic', refreshFn),
    ]);

    // Only one upstream refresh; the second call re-checked expiry after the
    // first completed and returned the already-fresh credential.
    expect(refreshFn).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({ access: 'at-new-1' });
    expect(second).toMatchObject({ access: 'at-new-1' });
    expect(await store.getCredential(tenant, 'anthropic')).toMatchObject({ access: 'at-new-1' });
  });

  it('expires login sessions on read and honors touch updates', async () => {
    const store = await makeLibsqlStore();
    await store.createLoginSession({
      sessionId: 's-1',
      orgId: 'org1',
      userId: 'alice',
      provider: 'openai',
      kind: 'device-code',
      pending: { deviceAuthId: 'd-1' },
      expiresAt: new Date(Date.now() + 60_000),
    });

    expect(await store.getLoginSession('s-1')).toMatchObject({ pending: { deviceAuthId: 'd-1' }, nextPollAt: null });

    const nextPollAt = new Date(Date.now() + 5_000);
    await store.touchLoginSession('s-1', { nextPollAt, pending: { deviceAuthId: 'd-1', polls: 1 } });
    expect(await store.getLoginSession('s-1')).toMatchObject({ nextPollAt, pending: { polls: 1 } });

    await store.createLoginSession({
      sessionId: 's-expired',
      orgId: 'org1',
      userId: 'alice',
      provider: 'openai',
      kind: 'device-code',
      pending: {},
      expiresAt: new Date(Date.now() - 1),
    });
    expect(await store.getLoginSession('s-expired')).toBeUndefined();

    await store.deleteLoginSession('s-1');
    expect(await store.getLoginSession('s-1')).toBeUndefined();
  });

  it('encrypts credential payloads before storage and decrypts them on read', async () => {
    const envelope = 'mastra:factory-secret:v1:test-envelope';
    const encrypt = vi.fn(async () => envelope);
    const decrypt = vi.fn(async () => ({
      value: { type: 'api_key' as const, key: 'sk-secret' },
      needsReencryption: false,
    }));
    const store = await makeLibsqlStore({ encrypt, decrypt });

    await store.setCredential({ orgId: 'org1', userId: 'alice' }, 'openai', {
      type: 'api_key',
      key: 'sk-secret',
    });
    expect(encrypt).toHaveBeenCalledWith({ type: 'api_key', key: 'sk-secret' });

    expect(await store.getCredential({ orgId: 'org1', userId: 'alice' }, 'openai')).toEqual({
      type: 'api_key',
      key: 'sk-secret',
    });
    expect(decrypt).toHaveBeenCalledWith(envelope);
  });
});

// Set FACTORY_TEST_POSTGRES_URL to a disposable database to also run on PostgreSQL.
const postgresUrl = process.env.FACTORY_TEST_POSTGRES_URL;

describe.each(['libsql', ...(postgresUrl ? ['postgres'] : [])])(
  'ModelCredentialsStorage with several subscriptions of one provider on %s',
  backend => {
    // The Postgres database is shared across runs, so every test gets its own org.
    let org = '';
    let alice = { orgId: org, userId: 'alice' };
    beforeEach(() => {
      org = `org-${randomUUID()}`;
      alice = { orgId: org, userId: 'alice' };
    });
    const makeBackend = async () => {
      const storage =
        backend === 'postgres'
          ? new PgFactoryStorage({ id: 'credentials-test', connectionString: postgresUrl! })
          : new LibSQLFactoryStorage({ id: 'credentials-test', url: ':memory:' });
      const store = storage.registerDomain(new ModelCredentialsStorage());
      onTestFinished(() => storage.close());
      await storage.init();
      return { store, ops: storage.ops };
    };
    const makeStore = async () => (await makeBackend()).store;
    const fresh = () => Date.now() + 60_000;
    const codex = (tag: string, accountId: string) => ({ ...oauth(tag, fresh()), accountId });

    it('keeps a second Claude subscription beside the first, in the order they were added', async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'anthropic', oauth('first', fresh()));
      await store.addAccount(alice, 'anthropic', oauth('second', fresh()), { label: 'Work' });

      const accounts = await store.listAccounts(org, 'alice');
      expect(accounts.map(a => [a.provider, a.scope, a.credential.access, a.label])).toEqual([
        ['anthropic', 'user', 'at-first', undefined],
        ['anthropic', 'user', 'at-second', 'Work'],
      ]);
      expect(await store.resolveCredential(org, 'alice', 'anthropic', 'user')).toMatchObject({
        credential: { access: 'at-first' },
      });
      expect(await store.resolveCredential(org, 'alice', 'anthropic', 'user', accounts[1]!.id)).toMatchObject({
        credential: { access: 'at-second' },
      });
    });

    it('updates a subscription it already holds instead of adding it twice', async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'openai-codex', codex('first', 'acct-1'));
      await store.addAccount(alice, 'openai-codex', codex('second', 'acct-2'));
      await store.addAccount(alice, 'openai-codex', codex('second-again', 'acct-2'));

      const accounts = await store.listAccounts(org, 'alice');
      expect(accounts.map(a => a.credential.access)).toEqual(['at-first', 'at-second-again']);
    });

    it('replaces the first sign-in when the provider only had an API key at that scope', async () => {
      const store = await makeStore();
      await store.setCredential(alice, 'anthropic', { type: 'api_key', key: 'sk-alice' });
      await store.addAccount(alice, 'anthropic', oauth('plan', fresh()));

      expect(await store.getCredential(alice, 'anthropic')).toMatchObject({ type: 'oauth', access: 'at-plan' });
      expect(await store.listAccounts(org, 'alice')).toHaveLength(1);
    });

    it('saving an API key signs every subscription out at that scope', async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'anthropic', oauth('first', fresh()));
      await store.addAccount(alice, 'anthropic', oauth('second', fresh()));
      await store.setCredential(alice, 'anthropic', { type: 'api_key', key: 'sk-alice' });

      expect(await store.listAccounts(org, 'alice')).toEqual([]);

      await store.addAccount(alice, 'anthropic', oauth('third', fresh()));
      expect((await store.listAccounts(org, 'alice')).map(a => a.credential.access)).toEqual(['at-third']);
    });

    it('a page still showing a subscription an API key replaced cannot remove the one signed in after', async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'anthropic', oauth('replaced', fresh()));
      const [replaced] = await store.listAccounts(org, 'alice');
      await store.setCredential(alice, 'anthropic', { type: 'api_key', key: 'sk-alice' });
      await store.addAccount(alice, 'anthropic', oauth('new', fresh()));

      expect(await store.removeAccount(alice, 'anthropic', replaced!.id)).toBe(false);
      expect((await store.listAccounts(org, 'alice')).map(a => a.credential.access)).toEqual(['at-new']);
    });

    it('a page still showing a subscription an API key replaced cannot remove the key', async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'anthropic', oauth('replaced', fresh()));
      const [replaced] = await store.listAccounts(org, 'alice');
      await store.setCredential(alice, 'anthropic', { type: 'api_key', key: 'sk-alice' });

      expect(await store.removeAccount(alice, 'anthropic', replaced!.id)).toBe(false);
      expect(await store.getCredential(alice, 'anthropic')).toEqual({ type: 'api_key', key: 'sk-alice' });
    });

    it('removing the last account misses an API key saved over it in the same millisecond', async () => {
      const { store, ops } = await makeBackend();
      await store.addAccount(alice, 'anthropic', oauth('only', fresh()));
      const [only] = await store.listAccounts(org, 'alice');
      const [read] = await store.listCredentials(org, 'alice');
      const deleteMany = ops.deleteMany.bind(ops);
      vi.spyOn(ops, 'deleteMany').mockImplementationOnce(async (collection, where) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(read!.updatedAt);
        try {
          await store.setCredential(alice, 'anthropic', { type: 'api_key', key: 'sk-alice' });
        } finally {
          vi.useRealTimers();
        }
        return deleteMany(collection, where);
      });

      expect(await store.removeAccount(alice, 'anthropic', only!.id)).toBe(false);
      expect(await store.getCredential(alice, 'anthropic')).toEqual({ type: 'api_key', key: 'sk-alice' });
    });

    it('gives a request pinned to a subscription an API key replaced nothing, not the key', async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'anthropic', oauth('replaced', fresh()));
      const [replaced] = await store.listAccounts(org, 'alice');
      await store.setCredential(alice, 'anthropic', { type: 'api_key', key: 'sk-alice' });

      expect(await store.resolveCredential(org, 'alice', 'anthropic', 'user', replaced!.id)).toBeUndefined();
      expect(await store.resolveCredential(org, 'alice', 'anthropic', 'user')).toMatchObject({
        credential: { type: 'api_key', key: 'sk-alice' },
      });
    });

    it('moves the row past the time it read, so removing the last account misses a sign-in made in the same millisecond', async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'anthropic', oauth('first', fresh()));
      const [before] = await store.listCredentials(org, 'alice');
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(before!.updatedAt);
      try {
        await store.addAccount(alice, 'anthropic', oauth('second', fresh()));
      } finally {
        vi.useRealTimers();
      }

      const [after] = await store.listCredentials(org, 'alice');
      expect(after!.updatedAt.getTime()).toBeGreaterThan(before!.updatedAt.getTime());
    });

    it('signing in again to a named account keeps its name when the provider gives no identity', async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'anthropic', oauth('first', fresh()));
      await store.addAccount(alice, 'anthropic', oauth('second', fresh()));
      const [, second] = await store.listAccounts(org, 'alice');
      await store.renameAccount(alice, 'anthropic', second!.id, 'Home');

      await store.addAccount(alice, 'anthropic', oauth('second-rotated', fresh()), {
        label: 'home@example.com',
        replace: { accountId: second!.id },
      });

      expect((await store.listAccounts(org, 'alice')).map(a => a.label)).toEqual([undefined, 'Home']);
    });

    it("signing a different subscription into an account drops the old owner's email but keeps a chosen name", async () => {
      const claude = (who: string) => ({ ...oauth(who, fresh()), accountId: who, email: `${who}@example.com` });
      const store = await makeStore();
      await store.addAccount(alice, 'anthropic', claude('ann'), { label: 'ann@example.com' });
      await store.addAccount(alice, 'anthropic', claude('bob'), { label: 'bob@example.com' });
      const [ann, bob] = await store.listAccounts(org, 'alice');
      await store.renameAccount(alice, 'anthropic', bob!.id, 'Work');

      await store.addAccount(alice, 'anthropic', claude('cat'), {
        label: 'cat@example.com',
        replace: { accountId: ann!.id },
      });
      await store.addAccount(alice, 'anthropic', claude('dan'), {
        label: 'dan@example.com',
        replace: { accountId: bob!.id },
      });

      expect((await store.listAccounts(org, 'alice')).map(a => a.label)).toEqual(['cat@example.com', 'Work']);
    });

    it("clears the old owner's email when a different subscription without one lands on the account", async () => {
      const claude = (who: string, email?: string) => ({
        ...oauth(who, fresh()),
        accountId: who,
        ...(email ? { email } : {}),
      });
      const store = await makeStore();
      await store.addAccount(alice, 'anthropic', claude('ann', 'ann@example.com'), { label: 'ann@example.com' });
      await store.addAccount(alice, 'anthropic', claude('bob', 'bob@example.com'), { label: 'bob@example.com' });
      const [ann, bob] = await store.listAccounts(org, 'alice');

      await store.addAccount(alice, 'anthropic', claude('cat'), { replace: { accountId: ann!.id } });
      await store.addAccount(alice, 'anthropic', claude('dan'), { replace: { accountId: bob!.id } });

      expect((await store.listAccounts(org, 'alice')).map(a => a.label)).toEqual([undefined, undefined]);
    });

    it('moves the row past the time it read on a rename too, so a stale last-account removal misses it', async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'anthropic', oauth('first', fresh()));
      const [only] = await store.listAccounts(org, 'alice');
      const [before] = await store.listCredentials(org, 'alice');
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(before!.updatedAt);
      try {
        await store.renameAccount(alice, 'anthropic', only!.id, 'Work');
      } finally {
        vi.useRealTimers();
      }

      const [after] = await store.listCredentials(org, 'alice');
      expect(after!.updatedAt.getTime()).toBeGreaterThan(before!.updatedAt.getTime());
    });

    it('signing in again to one account replaces only that account', async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'anthropic', oauth('first', fresh()));
      await store.addAccount(alice, 'anthropic', oauth('second', Date.now() - 1000));
      const [first, second] = await store.listAccounts(org, 'alice');

      await store.addAccount(alice, 'anthropic', oauth('second-renewed', fresh()), {
        replace: { accountId: second!.id },
      });

      const accounts = await store.listAccounts(org, 'alice');
      expect(accounts.map(a => [a.id, a.credential.access])).toEqual([
        [first!.id, 'at-first'],
        [second!.id, 'at-second-renewed'],
      ]);
    });

    it('keeps both accounts when one is signed in again from a browser signed in to the other', async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'openai-codex', codex('work', 'acct-work'));
      await store.addAccount(alice, 'openai-codex', codex('home', 'acct-home'));
      const [work, home] = await store.listAccounts(org, 'alice');

      await store.addAccount(alice, 'openai-codex', codex('home-again', 'acct-home'), {
        replace: { accountId: work!.id },
      });

      const accounts = await store.listAccounts(org, 'alice');
      expect(accounts.map(a => [a.id, a.credential.access])).toEqual([
        [work!.id, 'at-work'],
        [home!.id, 'at-home-again'],
      ]);
    });

    it('a sign-in that names no account takes the place of the first one', async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'anthropic', oauth('old', fresh()));
      const [old] = await store.listAccounts(org, 'alice');

      await store.addAccount(alice, 'anthropic', oauth('new', fresh()), { replace: 'first' });

      const accounts = await store.listAccounts(org, 'alice');
      expect(accounts.map(a => [a.id, a.credential.access])).toEqual([[old!.id, 'at-new']]);
    });

    it('a sign-in that names no account lands on the account it belongs to, not on the first', async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'openai-codex', codex('work', 'acct-work'));
      await store.addAccount(alice, 'openai-codex', codex('home', 'acct-home'));

      await store.addAccount(alice, 'openai-codex', codex('home-again', 'acct-home'), { replace: 'first' });

      const accounts = await store.listAccounts(org, 'alice');
      expect(accounts.map(a => a.credential.access)).toEqual(['at-work', 'at-home-again']);
    });

    it('a sign-in that names no account is the first one when the provider had none or only an API key', async () => {
      const store = await makeStore();
      await store.setCredential(alice, 'anthropic', { type: 'api_key', key: 'sk-alice' });

      await store.addAccount(alice, 'anthropic', oauth('plan', fresh()), { replace: 'first' });
      await store.addAccount(alice, 'openai-codex', codex('work', 'acct-work'), { replace: 'first' });

      const accounts = await store.listAccounts(org, 'alice');
      expect(accounts.map(a => [a.provider, a.credential.access]).sort()).toEqual([
        ['anthropic', 'at-plan'],
        ['openai-codex', 'at-work'],
      ]);
    });

    it('refuses one more account than a provider can hold at a scope', async () => {
      const store = await makeStore();
      for (let n = 1; n <= MAX_OAUTH_ACCOUNTS_PER_PROVIDER; n++) {
        await store.addAccount(alice, 'anthropic', oauth(`plan-${n}`, fresh()));
      }

      await expect(store.addAccount(alice, 'anthropic', oauth('one-too-many', fresh()))).rejects.toThrow(
        OAuthAccountLimitError,
      );

      expect(await store.listAccounts(org, 'alice')).toHaveLength(MAX_OAUTH_ACCOUNTS_PER_PROVIDER);
      // The limit is per scope: the org's own accounts of that provider are counted apart.
      await store.addAccount({ orgId: org }, 'anthropic', oauth('org-plan', fresh()));
      expect(await store.listAccounts(org, 'alice')).toHaveLength(MAX_OAUTH_ACCOUNTS_PER_PROVIDER + 1);
    });

    it('still renews an account it holds when the provider is full', async () => {
      const store = await makeStore();
      for (let n = 1; n <= MAX_OAUTH_ACCOUNTS_PER_PROVIDER; n++) {
        await store.addAccount(alice, 'openai-codex', codex(`plan-${n}`, `acct-${n}`));
      }
      const last = (await store.listAccounts(org, 'alice')).at(-1)!;

      await store.addAccount(alice, 'openai-codex', codex('first-renewed', 'acct-1'));
      await store.addAccount(alice, 'openai-codex', codex('last-renewed', 'acct-other'), {
        replace: { accountId: last.id },
      });

      const accounts = await store.listAccounts(org, 'alice');
      expect(accounts).toHaveLength(MAX_OAUTH_ACCOUNTS_PER_PROVIDER);
      expect(accounts[0]!.credential.access).toBe('at-first-renewed');
      expect(accounts.at(-1)!.credential.access).toBe('at-last-renewed');
    });

    it('removing the first account keeps the provider connected on the next one', async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'anthropic', oauth('first', fresh()));
      await store.addAccount(alice, 'anthropic', oauth('second', fresh()), { label: 'Work' });
      const [first, second] = await store.listAccounts(org, 'alice');

      expect(await store.removeAccount(alice, 'anthropic', first!.id)).toBe(true);

      expect((await store.listAccounts(org, 'alice')).map(a => [a.id, a.credential.access, a.label])).toEqual([
        [second!.id, 'at-second', 'Work'],
      ]);
      expect(await store.getCredential(alice, 'anthropic')).toMatchObject({ access: 'at-second' });
      expect(await store.resolveCredential(org, 'alice', 'anthropic', 'user', second!.id)).toMatchObject({
        accountId: second!.id,
      });
    });

    it('removing the only account disconnects the provider', async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'anthropic', oauth('only', fresh()));
      const [only] = await store.listAccounts(org, 'alice');

      expect(await store.removeAccount(alice, 'anthropic', only!.id)).toBe(true);

      expect(await store.listAccounts(org, 'alice')).toEqual([]);
      expect(await store.getCredential(alice, 'anthropic')).toBeUndefined();
    });

    it('signing out of the provider removes every account at that scope only', async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'anthropic', oauth('first', fresh()));
      await store.addAccount(alice, 'anthropic', oauth('second', fresh()));
      await store.addAccount({ orgId: org }, 'anthropic', oauth('org', fresh()));
      await store.addAccount({ orgId: org }, 'anthropic', oauth('org-2', fresh()));

      expect(await store.removeCredential(alice, 'anthropic')).toBe(true);

      expect((await store.listAccounts(org, 'alice')).map(a => [a.scope, a.credential.access])).toEqual([
        ['org', 'at-org'],
        ['org', 'at-org-2'],
      ]);
    });

    it("never shows one member's extra subscriptions to another member", async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'anthropic', oauth('first', fresh()));
      await store.addAccount(alice, 'anthropic', oauth('second', fresh()));
      const [, second] = await store.listAccounts(org, 'alice');

      expect(await store.listAccounts(org, 'bob')).toEqual([]);
      expect(await store.resolveCredential(org, 'bob', 'anthropic', 'user', second!.id)).toBeUndefined();
      expect(await store.removeAccount({ orgId: org, userId: 'bob' }, 'anthropic', second!.id)).toBe(false);
      expect(await store.listAccounts(org, 'alice')).toHaveLength(2);
    });

    it('refreshes the expired account without touching the others', async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'anthropic', oauth('first', fresh()));
      await store.addAccount(alice, 'anthropic', oauth('second', Date.now() - 1000));
      const [, second] = await store.listAccounts(org, 'alice');

      const refreshed = await store.refreshOAuth(
        alice,
        'anthropic',
        async () => oauth('second-refreshed', fresh()),
        undefined,
        second!.id,
      );

      expect(refreshed).toMatchObject({ access: 'at-second-refreshed' });
      expect((await store.listAccounts(org, 'alice')).map(a => a.credential.access)).toEqual([
        'at-first',
        'at-second-refreshed',
      ]);
    });

    it('records a failed refresh on that account only', async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'anthropic', oauth('first', fresh()));
      await store.addAccount(alice, 'anthropic', oauth('second', Date.now() - 1000));
      const [, second] = await store.listAccounts(org, 'alice');

      await expect(
        store.refreshOAuth(
          alice,
          'anthropic',
          async () => {
            throw new Error('invalid_grant');
          },
          undefined,
          second!.id,
        ),
      ).rejects.toThrow('invalid_grant');

      const accounts = await store.listAccounts(org, 'alice');
      expect(accounts.map(a => a.refreshFailedAt instanceof Date)).toEqual([false, true]);
    });

    it('keeps every account when sign-ins and a refresh land at the same time', async () => {
      const store = await makeStore();
      await store.addAccount(alice, 'anthropic', oauth('first', fresh()));
      await store.addAccount(alice, 'anthropic', oauth('second', Date.now() - 1000));
      const [, second] = await store.listAccounts(org, 'alice');

      await Promise.all([
        store.addAccount(alice, 'anthropic', oauth('third', fresh())),
        store.addAccount(alice, 'anthropic', oauth('fourth', fresh())),
        store.refreshOAuth(alice, 'anthropic', async () => oauth('second-refreshed', fresh()), undefined, second!.id),
      ]);

      expect((await store.listAccounts(org, 'alice')).map(a => a.credential.access).sort()).toEqual([
        'at-first',
        'at-fourth',
        'at-second-refreshed',
        'at-third',
      ]);
    });

    it('keeps both subscriptions when the first two sign-ins land at the same time', async () => {
      const store = await makeStore();

      await Promise.all([
        store.addAccount(alice, 'anthropic', oauth('first', fresh())),
        store.addAccount(alice, 'anthropic', oauth('second', fresh())),
        store.addAccount(alice, 'openai-codex', codex('tab-one', 'acct-1')),
        store.addAccount(alice, 'openai-codex', codex('tab-two', 'acct-1')),
      ]);

      const accounts = await store.listAccounts(org, 'alice');
      const held = (provider: string) =>
        accounts
          .filter(account => account.provider === provider)
          .map(account => account.credential.access)
          .sort();
      expect(held('anthropic')).toEqual(['at-first', 'at-second']);
      expect(held('openai-codex')).toHaveLength(1);
    });
  },
);

describe('ModelCredentialsStorage enabling secretEncryption', () => {
  it('encrypts credentials written without encryption and reads back the original object', async () => {
    const url = `file:${join(mkdtempSync(join(tmpdir(), 'factory-creds-')), 'enable-encryption.db')}`;
    const tenant = { orgId: 'org-1', userId: 'user-1' };
    const credential = { type: 'api_key' as const, key: 'sk-fake-model-key' };
    const boot = async (encryption?: FactorySecretEncryption) => {
      const backend = new LibSQLFactoryStorage({ id: 'credentials-migration-test', url });
      const store = backend.registerDomain(new ModelCredentialsStorage(encryption));
      await backend.init();
      return { backend, store };
    };

    {
      const { backend, store } = await boot();
      await store.setCredential(tenant, 'openai', credential);
      await backend.close();
    }

    const encryption = createFactorySecretEncryption({ primary: { id: 'v1', key: new Uint8Array(32).fill(7) } });
    for (let i = 0; i < 2; i++) {
      const { backend, store } = await boot(encryption);
      expect(await store.getCredential(tenant, 'openai')).toEqual(credential);
      const row = await backend.ops.findOne<{ data: string }>('model_provider_credentials', { provider: 'openai' });
      expect(row!.data).toMatch(/^mastra:factory-secret:v1:/);
      await backend.close();
    }
  });

  it('encrypts a second subscription written before encryption was enabled', async () => {
    const url = `file:${join(mkdtempSync(join(tmpdir(), 'factory-creds-')), 'enable-encryption-accounts.db')}`;
    const tenant = { orgId: 'org-1', userId: 'user-1' };
    const boot = async (encryption?: FactorySecretEncryption) => {
      const backend = new LibSQLFactoryStorage({ id: 'credentials-accounts-migration-test', url });
      const store = backend.registerDomain(new ModelCredentialsStorage(encryption));
      await backend.init();
      return { backend, store };
    };

    {
      const { backend, store } = await boot();
      await store.addAccount(tenant, 'anthropic', oauth('first', Date.now() + 60_000));
      await store.addAccount(tenant, 'anthropic', oauth('second', Date.now() + 60_000));
      await backend.close();
    }

    const encryption = createFactorySecretEncryption({ primary: { id: 'v1', key: new Uint8Array(32).fill(7) } });
    const { backend, store } = await boot(encryption);
    expect((await store.listAccounts('org-1', 'user-1')).map(a => a.credential.access)).toEqual([
      'at-first',
      'at-second',
    ]);
    const row = await backend.ops.findOne<{ extra_accounts: string }>('model_provider_credentials', {
      provider: 'anthropic',
    });
    expect(row!.extra_accounts).toMatch(/^mastra:factory-secret:v1:/);
    expect(row!.extra_accounts).not.toContain('at-second');
    await backend.close();
  });

  it('ignores the subscriptions an earlier release left behind when it saved an API key', async () => {
    const backend = new LibSQLFactoryStorage({ id: 'credentials-rollout-test', url: ':memory:' });
    const store = backend.registerDomain(new ModelCredentialsStorage());
    await backend.init();
    onTestFinished(() => backend.close());
    const tenant = { orgId: 'org-1', userId: 'user-1' };
    await store.addAccount(tenant, 'anthropic', oauth('first', Date.now() + 60_000));
    await store.addAccount(tenant, 'anthropic', oauth('second', Date.now() + 60_000));

    // An earlier release saves a key by rewriting type and data only.
    await backend.ops.updateAtomic('model_provider_credentials', { provider: 'anthropic' }, () => ({
      type: 'api_key',
      data: { type: 'api_key', key: 'sk-old-server' },
      updated_at: new Date(),
    }));

    expect(await store.listAccounts('org-1', 'user-1')).toEqual([]);
    expect(await store.getCredential(tenant, 'anthropic')).toEqual({ type: 'api_key', key: 'sk-old-server' });

    await store.addAccount(tenant, 'anthropic', oauth('after', Date.now() + 60_000));
    expect((await store.listAccounts('org-1', 'user-1')).map(a => a.credential.access)).toEqual(['at-after']);
  });

  it('refuses to read encrypted credentials on an instance booted without the key', async () => {
    const url = `file:${join(mkdtempSync(join(tmpdir(), 'factory-creds-')), 'missing-key.db')}`;
    const tenant = { orgId: 'org-1' };
    const credential = oauth('org', Date.now() + 60_000);
    const encryption = createFactorySecretEncryption({ primary: { id: 'v1', key: new Uint8Array(32).fill(7) } });
    const boot = async (withEncryption?: FactorySecretEncryption) => {
      const backend = new LibSQLFactoryStorage({ id: 'credentials-missing-key-test', url });
      const store = backend.registerDomain(new ModelCredentialsStorage(withEncryption));
      await backend.init();
      const initError = await store.ensureReady().then(
        () => undefined,
        (error: unknown) => error,
      );
      return { backend, store, initError };
    };

    {
      const { backend, store } = await boot(encryption);
      await store.setCredential(tenant, 'anthropic', credential);
      await backend.close();
    }

    {
      const { backend, store, initError } = await boot();
      expect(String(initError)).toMatch(/encrypted.*no secret encryption key/i);
      await expect(store.listCredentials('org-1', 'user-1')).rejects.toThrow(/no secret encryption key/i);
      await backend.close();
    }

    // The keyless boot must not have rewritten the row: the keyed instance still reads it.
    const { backend, store } = await boot(encryption);
    expect(await store.getCredential(tenant, 'anthropic')).toEqual(credential);
    await backend.close();
  });

  it('repairs credentials an older keyless boot rewrote as JSON-wrapped envelopes', async () => {
    const url = `file:${join(mkdtempSync(join(tmpdir(), 'factory-creds-')), 'wrapped-envelope.db')}`;
    const tenant = { orgId: 'org-1' };
    const credential = oauth('org', Date.now() + 60_000);
    const encryption = createFactorySecretEncryption({ primary: { id: 'v1', key: new Uint8Array(32).fill(7) } });
    const boot = async () => {
      const backend = new LibSQLFactoryStorage({ id: 'credentials-wrapped-test', url });
      const store = backend.registerDomain(new ModelCredentialsStorage(encryption));
      await backend.init();
      return { backend, store };
    };

    {
      const { backend, store } = await boot();
      await store.setCredential(tenant, 'anthropic', credential);
      // What the old plaintext migration wrote: the envelope stored as JSON text.
      const row = await backend.ops.findOne<{ id: string; data: string }>('model_provider_credentials', {});
      await backend.ops.updateAtomic<{ data: string }>('model_provider_credentials', { id: row!.id }, () => ({
        data: JSON.stringify(row!.data),
      }));
      await backend.close();
    }

    // Two keyed boots: the first re-encrypts the wrapped row (the old double-wrap path), both must read the credential.
    for (let i = 0; i < 2; i++) {
      const { backend, store } = await boot();
      expect(await store.listCredentials('org-1', 'user-1')).toEqual([
        expect.objectContaining({ scope: 'org', credential }),
      ]);
      await backend.close();
    }
  });
});
