import { randomUUID } from 'node:crypto';
/**
 * Model provider credentials domain — tenant-scoped OAuth tokens and API keys
 * for model providers (Anthropic/Claude Max, OpenAI Codex, GitHub Copilot,
 * xAI, plus plain API-key providers).
 *
 * Tenancy is two-level:
 * - **user-scoped** rows (`userId` present): personal sign-ins and API keys.
 * - **org-scoped** rows (`userId` absent): sign-ins and API keys an org admin
 *   shares with every member.
 *
 * Model calls resolve exactly one scope: user or org. Deployed tenant stores
 * never fall back to the other scope or implicitly borrow server environment keys.
 *
 * A provider can hold several OAuth subscriptions at one scope, so a model call
 * rate-limited on one subscription can retry on the next. They all live in the
 * provider's one row.
 *
 * Secrets posture: credentials are stored server-side only and never returned
 * to the client (same as `linear_connections.access_token`).
 *
 * The domain also owns `oauth_login_sessions`: pending web login flows
 * (paste-code PKCE verifiers, device-code poll state) persisted server-side so
 * any replica can complete or poll a flow started on another.
 */

import { MAX_OAUTH_ACCOUNTS_PER_PROVIDER } from '@internal/factory-contract';
import type { CredentialScope, LoginSessionKind } from '@internal/factory-contract';

import { getOAuthProvider } from '@mastra/code-sdk/auth/storage';
import type { AuthCredential, OAuthCredential, OAuthCredentials } from '@mastra/code-sdk/auth/types';
import { FactoryStorageDomain, UniqueViolationError } from '@mastra/core/storage';
import type { CollectionSchema, CollectionWhere, FactoryStorageOps } from '@mastra/core/storage';
import { createPlaintextFactorySecretEncryption } from '../../../secret-encryption.js';
import type { FactorySecretEncryption } from '../../../secret-encryption.js';

/** Owning tenant of a credential row. `userId` absent = org-scoped row. */
export interface CredentialTenant {
  orgId: string;
  userId?: string;
}

/** Which tenancy level a credential row lives at. */
export type { CredentialScope } from '@internal/factory-contract';

/** One stored credential, annotated with its scope. */
export interface CredentialRecord {
  provider: string;
  scope: CredentialScope;
  credential: AuthCredential;
  updatedAt: Date;
  /**
   * When the first subscription's last OAuth token refresh failed; cleared by its next successful
   * refresh or sign-in. Later subscriptions carry their own on `CredentialAccount`.
   */
  refreshFailedAt?: Date;
}

/** One OAuth subscription of a provider, in sign-in order among that provider's accounts at its scope. */
export interface CredentialAccount {
  id: string;
  provider: string;
  scope: CredentialScope;
  /** Who the subscription belongs to (an email), when the provider tells us. */
  label?: string;
  credential: OAuthCredential;
  addedAt: Date;
  refreshFailedAt?: Date;
}

/** A stored credential with the provider's OAuth subscriptions at that scope: none beside an API key. */
export interface CredentialRecordWithAccounts extends CredentialRecord {
  accounts: CredentialAccount[];
}

export interface AddAccountOptions {
  label?: string;
  /**
   * The held account this sign-in takes the place of, keeping its id and its
   * place in the order: the one signed in again to, or `'first'` for a sign-in
   * that names none, as when a provider held a single credential. Absent, the
   * sign-in is one more account beside the others.
   */
  replace?: 'first' | { accountId: string };
}

/**
 * A sign-in to a subscription already held under another account than the one
 * it aimed at: that account took the fresh sign-in, and nothing was added.
 */
export interface AlreadyHeldAccount {
  accountId: string;
  label?: string;
}

/** The provider already holds as many subscriptions at that scope as it can. */
export class OAuthAccountLimitError extends Error {
  constructor(provider: string) {
    super(`${provider} already holds ${MAX_OAUTH_ACCOUNTS_PER_PROVIDER} accounts at this scope`);
  }
}

/** Result of per-caller resolution: the winning credential and its scope. */
export interface ResolvedCredential {
  /** The account's id; for an API key, its row's id. */
  accountId: string;
  provider: string;
  scope: CredentialScope;
  credential: AuthCredential;
}

/** Kind of pending web login flow a session row tracks. */
export type { LoginSessionKind } from '@internal/factory-contract';

/** Scope the completed credential should be written to. */
export type LoginCredentialScope = 'user' | 'org';

/** Which subscription a sign-in lands on: a new one beside the others, or one to sign in again to. */
export type LoginAccountTarget = { add: true } | { accountId: string };

/** One pending OAuth login flow, persisted so any replica can continue it. */
export interface LoginSessionRow {
  sessionId: string;
  orgId: string;
  userId: string;
  provider: string;
  kind: LoginSessionKind;
  /** Where the completed credential lands; absent rows default to `'user'`. */
  credentialScope?: LoginCredentialScope;
  /** Absent: the sign-in replaces the provider's first subscription. */
  accountTarget?: LoginAccountTarget;
  /** Serialized flow state (PKCE verifier, device-code pending state, ...). */
  pending: Record<string, unknown>;
  expiresAt: Date;
  /** Earliest time the next upstream poll is allowed (device-code flows). */
  nextPollAt: Date | null;
  createdAt: Date;
}

export interface CreateLoginSessionInput {
  sessionId: string;
  orgId: string;
  userId: string;
  provider: string;
  kind: LoginSessionKind;
  credentialScope?: LoginCredentialScope;
  accountTarget?: LoginAccountTarget;
  pending: Record<string, unknown>;
  expiresAt: Date;
  nextPollAt?: Date | null;
}

/** Mirror of `AuthStorage.getApiKey()`'s expiry check. */
export function isOAuthCredentialExpired(credential: OAuthCredential, now = Date.now()): boolean {
  return now >= credential.expires;
}

/**
 * One row per tenant scope and provider. `data` holds the API key or the first
 * OAuth subscription, so every reader that knows a single credential per
 * provider keeps working; `extra_accounts` holds the encrypted list of later
 * subscriptions, so every change to a provider's accounts is one row write.
 */
export const MODEL_CREDENTIALS_SCHEMA: CollectionSchema = {
  name: 'model_provider_credentials',
  columns: {
    id: { type: 'uuid-pk' },
    org_id: { type: 'text' },
    user_id: { type: 'text', nullable: true },
    provider: { type: 'text' },
    type: { type: 'text' },
    data: { type: 'json' },
    label: { type: 'text', nullable: true },
    /** The first subscription's id when it is not the row's first one (promoted from `extra_accounts`, or signed in over an API key); absent, the row id. */
    account_id: { type: 'text', nullable: true },
    extra_accounts: { type: 'json', nullable: true },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    refresh_failed_at: { type: 'timestamp', nullable: true },
  },
  uniqueIndexes: [
    // Scope is encoded in `user_id` nullability (NULL = org-scoped shared
    // row), enforced by two partial unique indexes.
    {
      name: 'model_provider_credentials_user_unique',
      columns: ['org_id', 'user_id', 'provider'],
      whereNotNull: 'user_id',
    },
    { name: 'model_provider_credentials_org_unique', columns: ['org_id', 'provider'], whereNull: 'user_id' },
  ],
};

export const OAUTH_LOGIN_SESSIONS_SCHEMA: CollectionSchema = {
  name: 'oauth_login_sessions',
  columns: {
    session_id: { type: 'text', primaryKey: true },
    org_id: { type: 'text' },
    user_id: { type: 'text' },
    provider: { type: 'text' },
    kind: { type: 'text' },
    credential_scope: { type: 'text', nullable: true },
    account_target: { type: 'json', nullable: true },
    pending: { type: 'json' },
    expires_at: { type: 'timestamp' },
    next_poll_at: { type: 'timestamp', nullable: true },
    created_at: { type: 'timestamp' },
  },
};

/** Column shape of one `model_provider_credentials` row as returned by ops. */
interface CredentialDbRow extends Record<string, unknown> {
  id: string;
  provider: string;
  user_id: string | null;
  type: string;
  data: unknown;
  label: string | null;
  account_id: string | null;
  extra_accounts: unknown;
  created_at: Date;
  updated_at: Date;
  refresh_failed_at: Date | null;
}

/** Column shape of one `oauth_login_sessions` row as returned by ops. */
interface LoginSessionDbRow extends Record<string, unknown> {
  session_id: string;
  org_id: string;
  user_id: string;
  provider: string;
  kind: LoginSessionKind;
  credential_scope: LoginCredentialScope | null;
  account_target: LoginAccountTarget | null;
  pending: Record<string, unknown>;
  expires_at: Date;
  next_poll_at: Date | null;
  created_at: Date;
}

function toSessionRow(db: LoginSessionDbRow): LoginSessionRow {
  return {
    sessionId: db.session_id,
    orgId: db.org_id,
    userId: db.user_id,
    provider: db.provider,
    kind: db.kind,
    ...(db.credential_scope ? { credentialScope: db.credential_scope } : {}),
    ...(db.account_target ? { accountTarget: db.account_target } : {}),
    pending: db.pending,
    expiresAt: db.expires_at,
    nextPollAt: db.next_poll_at,
    createdAt: db.created_at,
  };
}

/** Filter selecting exactly the tenant's rows for a provider (`null` = org rows). */
function tenantWhere(tenant: CredentialTenant, provider: string): CollectionWhere {
  return { org_id: tenant.orgId, provider, user_id: tenant.userId ?? null };
}

/**
 * Whether two sign-ins are the same subscription: the provider's stable
 * account identity when it exposes one, else identical refresh tokens (all
 * GitHub Copilot gives us).
 */
function sameSubscription(provider: string, a: OAuthCredentials, b: OAuthCredentials): boolean {
  const identityOf = getOAuthProvider(provider)?.getAccountIdentity;
  const identities = identityOf ? [identityOf(a), identityOf(b)] : [];
  if (identities[0] !== undefined && identities[1] !== undefined) return identities[0] === identities[1];
  return a.refresh === b.refresh;
}

/** A second or later subscription, as stored in the row's encrypted `extra_accounts` list. */
interface StoredAccount {
  id: string;
  label?: string;
  credential: OAuthCredential;
  addedAt: string;
  refreshFailedAt?: string;
}

const firstAccountId = (row: CredentialDbRow) => row.account_id ?? row.id;

/**
 * The time a write to the row records: past the row's own time, never equal to it. Removing the
 * last account deletes only the row version it read, matched on `updated_at`, so it must miss any
 * write made since, even one in the same millisecond.
 */
const writtenAfter = (row: CredentialDbRow, now = new Date()) =>
  new Date(Math.max(now.getTime(), new Date(row.updated_at).getTime() + 1));

/**
 * Model-credentials storage, written once against the generic
 * `FactoryStorageOps` surface. Every change to a provider's accounts, and
 * `claimLoginSession()`, rides `updateAtomic` so concurrent replicas serialize
 * instead of invalidating each other's rotating tokens / double-claiming a flow.
 */
export class ModelCredentialsStorage extends FactoryStorageDomain {
  constructor(private readonly encryption: FactorySecretEncryption = createPlaintextFactorySecretEncryption()) {
    super('model-credentials');
  }

  async init(): Promise<void> {
    await this.ensureCollections([MODEL_CREDENTIALS_SCHEMA, OAUTH_LOGIN_SESSIONS_SCHEMA]);
    const rows = await this.ops.findMany<CredentialDbRow>('model_provider_credentials', {});
    await Promise.all(rows.map(row => this.#migrateCredential(row.id)));
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.ops.deleteMany('oauth_login_sessions', {});
    await this.ops.deleteMany('model_provider_credentials', {});
  }

  get #db(): FactoryStorageOps {
    return this.ops;
  }

  async #decryptCredential(value: unknown): Promise<AuthCredential> {
    return (await this.encryption.decrypt<AuthCredential>(value)).value;
  }

  async #extras(row: CredentialDbRow): Promise<StoredAccount[]> {
    // A server on an earlier release saves an API key without clearing this cell, and
    // the key replaces every subscription at its scope.
    if (row.type !== 'oauth' || row.extra_accounts == null) return [];
    return (await this.encryption.decrypt<StoredAccount[]>(row.extra_accounts)).value;
  }

  async #encryptExtras(extras: StoredAccount[]): Promise<string | null> {
    return extras.length > 0 ? this.encryption.encrypt(extras) : null;
  }

  async #toRecord(row: CredentialDbRow, scope: CredentialScope): Promise<CredentialRecord> {
    return {
      provider: row.provider,
      scope,
      credential: await this.#decryptCredential(row.data),
      updatedAt: row.updated_at,
      refreshFailedAt: row.refresh_failed_at ?? undefined,
    };
  }

  async #migrateCredential(id: string): Promise<void> {
    await this.#db.updateAtomic<CredentialDbRow>('model_provider_credentials', { id }, async row => {
      const data = await this.encryption.decrypt<AuthCredential>(row.data);
      const extras =
        row.extra_accounts == null ? undefined : await this.encryption.decrypt<StoredAccount[]>(row.extra_accounts);
      if (!data.needsReencryption && !extras?.needsReencryption) return null;
      return {
        data: await this.encryption.encrypt(data.value),
        ...(extras ? { extra_accounts: await this.encryption.encrypt(extras.value) } : {}),
      };
    });
  }

  /** The user's own rows plus the org's shared rows. SQL `IN` never matches NULL, so the org rows need their own query. */
  async #visibleRows(orgId: string, userId: string) {
    const [userRows, orgRows] = await Promise.all([
      this.#db.findMany<CredentialDbRow>('model_provider_credentials', { org_id: orgId, user_id: userId }),
      this.#db.findMany<CredentialDbRow>('model_provider_credentials', { org_id: orgId, user_id: null }),
    ]);
    return [
      ...userRows.map(row => ({ row, scope: 'user' as const })),
      ...orgRows.map(row => ({ row, scope: 'org' as const })),
    ];
  }

  /** Read the tenant's credential for a provider at exactly that scope. */
  async getCredential(tenant: CredentialTenant, provider: string): Promise<AuthCredential | undefined> {
    const row = await this.#db.findOne<CredentialDbRow>('model_provider_credentials', tenantWhere(tenant, provider));
    return row ? this.#decryptCredential(row.data) : undefined;
  }

  /**
   * Upsert the tenant's credential (`created_at` is preserved on update).
   * Saving an API key replaces every OAuth subscription at that scope.
   */
  async setCredential(tenant: CredentialTenant, provider: string, credential: AuthCredential): Promise<void> {
    const where = tenantWhere(tenant, provider);
    const encrypted = await this.encryption.encrypt(credential);
    const update = async () =>
      this.#db.updateMany('model_provider_credentials', where, {
        type: credential.type,
        data: encrypted,
        label: null,
        ...(credential.type === 'api_key' ? { account_id: null, extra_accounts: null } : {}),
        updated_at: new Date(),
        refresh_failed_at: null,
      });

    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      if ((await update()) > 0) return;

      try {
        await this.#insertRow(tenant, provider, credential.type, encrypted, null);
        return;
      } catch (error) {
        if (!(error instanceof UniqueViolationError)) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }

  /** @throws UniqueViolationError when the tenant already has a row for the provider. */
  async #insertRow(
    tenant: CredentialTenant,
    provider: string,
    type: AuthCredential['type'],
    data: unknown,
    label: string | null,
  ): Promise<void> {
    const now = new Date();
    await this.#db.insertOne<CredentialDbRow>('model_provider_credentials', {
      org_id: tenant.orgId,
      user_id: tenant.userId ?? null,
      provider,
      type,
      data,
      label,
      created_at: now,
      updated_at: now,
    });
  }

  /**
   * Store an OAuth sign-in as one of the provider's subscriptions at that
   * scope. A sign-in to a subscription already held updates that account in
   * place, whichever account it was aimed at; otherwise it takes the place of
   * the account `replace` names, or is added after the others. The first
   * replaces any API key.
   *
   * A provider that reports no account identity (GitHub Copilot) cannot tell
   * that a new sign-in is a subscription it already holds, so there the same
   * subscription signed in twice is held as two accounts.
   *
   * @returns the held account that took the sign-in, when it is not the one aimed at.
   * @throws OAuthAccountLimitError when the sign-in would be one account too many.
   */
  async addAccount(
    tenant: CredentialTenant,
    provider: string,
    credential: OAuthCredential,
    options: AddAccountOptions = {},
  ): Promise<AlreadyHeldAccount | undefined> {
    const encrypted = await this.encryption.encrypt(credential);
    const now = new Date();
    const label = options.label !== undefined ? { label: options.label } : {};
    const { replace } = options;
    let full = false;
    let alreadyHeld: AlreadyHeldAccount | undefined;
    const addToRow = () =>
      this.#db.updateAtomic<CredentialDbRow>('model_provider_credentials', tenantWhere(tenant, provider), async row => {
        alreadyHeld = undefined;
        const updated_at = writtenAfter(row, now);
        const first = await this.#decryptCredential(row.data);
        const fresh = { data: encrypted, updated_at, refresh_failed_at: null };
        if (first.type !== 'oauth') {
          // A new id: the row id may still name a subscription the API key replaced.
          const account_id = randomUUID();
          return { ...fresh, type: 'oauth', label: options.label ?? null, account_id, extra_accounts: null };
        }
        const extras = await this.#extras(row);
        const held = [{ id: firstAccountId(row), credential: first }, ...extras];
        const same = held.findIndex(account => sameSubscription(provider, account.credential, credential));
        const aimed =
          replace === 'first' ? 0 : replace ? held.findIndex(account => account.id === replace.accountId) : -1;
        // The account that already is this subscription wins over the one aimed at:
        // replacing the aimed one would hold the subscription twice and drop the other.
        const index = same >= 0 ? same : aimed;
        // An account signed in again keeps its name, whether matched or aimed at: a person may have chosen it.
        // A different subscription landing on the aimed account drops the name only when it was the old
        // owner's own automatic one, which would now name the wrong person.
        const heldName = index === 0 ? row.label : index > 0 ? extras[index - 1]!.label : undefined;
        const ownerName =
          same < 0 && index >= 0 ? getOAuthProvider(provider)?.getAccountOwner?.(held[index]!.credential) : undefined;
        const keepsName = Boolean(heldName) && heldName !== ownerName;
        alreadyHeld =
          same >= 0 && same !== aimed
            ? { accountId: held[same]!.id, ...(heldName ? { label: heldName } : {}) }
            : undefined;
        // Not keeping the held name replaces it, or clears it when the sign-in brings none.
        if (index === 0) return { ...fresh, ...(keepsName ? {} : { label: options.label ?? null }) };

        if (index > 0) {
          const { refreshFailedAt: _cleared, label: heldLabel, ...kept } = extras[index - 1]!;
          const name = keepsName ? heldLabel : options.label;
          extras[index - 1] = { ...kept, credential, ...(name ? { label: name } : {}) };
        } else if (held.length >= MAX_OAUTH_ACCOUNTS_PER_PROVIDER) {
          full = true;
          return null;
        } else {
          extras.push({ id: randomUUID(), ...label, credential, addedAt: now.toISOString() });
        }
        return { extra_accounts: await this.#encryptExtras(extras), updated_at };
      });

    for (let attempt = 0; ; attempt++) {
      const added = await addToRow();
      if (full) throw new OAuthAccountLimitError(provider);
      if (added) return alreadyHeld;
      try {
        await this.#insertRow(tenant, provider, credential.type, encrypted, options.label ?? null);
        return undefined;
      } catch (error) {
        // Another sign-in created the row first: add this one beside it through the
        // locked update, where the duplicate check and the cap run.
        if (!(error instanceof UniqueViolationError) || attempt > 0) throw error;
      }
    }
  }

  /** The row's OAuth subscriptions; `first` is its already decrypted `data`. */
  async #accountsOf(row: CredentialDbRow, scope: CredentialScope, first: AuthCredential): Promise<CredentialAccount[]> {
    const extras = await this.#extras(row);
    return [
      ...(first.type === 'oauth'
        ? [
            {
              id: firstAccountId(row),
              provider: row.provider,
              scope,
              ...(row.label ? { label: row.label } : {}),
              credential: first,
              addedAt: row.created_at,
              ...(row.refresh_failed_at ? { refreshFailedAt: row.refresh_failed_at } : {}),
            },
          ]
        : []),
      ...extras.map(account => ({
        id: account.id,
        provider: row.provider,
        scope,
        ...(account.label ? { label: account.label } : {}),
        credential: account.credential,
        addedAt: new Date(account.addedAt),
        ...(account.refreshFailedAt ? { refreshFailedAt: new Date(account.refreshFailedAt) } : {}),
      })),
    ];
  }

  /**
   * Every OAuth subscription visible to a user — their own, then the org's —
   * each provider's accounts in sign-in order.
   */
  async listAccounts(orgId: string, userId: string): Promise<CredentialAccount[]> {
    return (await this.listCredentialsWithAccounts(orgId, userId)).flatMap(record => record.accounts);
  }

  /**
   * Remove one subscription. Removing the first promotes the next one into its
   * place so the provider stays connected. True when an account was removed.
   */
  async removeAccount(tenant: CredentialTenant, provider: string, accountId: string): Promise<boolean> {
    let removed = false;
    let lastAccount: Pick<CredentialDbRow, 'id' | 'type' | 'updated_at'> | undefined;
    await this.#db.updateAtomic<CredentialDbRow>(
      'model_provider_credentials',
      tenantWhere(tenant, provider),
      async row => {
        // An API key replaced every subscription, and its row may still carry their id.
        if (row.type !== 'oauth') return null;
        const extras = await this.#extras(row);
        const index = extras.findIndex(account => account.id === accountId);
        if (index >= 0) {
          removed = true;
          extras.splice(index, 1);
          return { extra_accounts: await this.#encryptExtras(extras), updated_at: writtenAfter(row) };
        }
        if (firstAccountId(row) !== accountId) return null;
        removed = true;
        const [next, ...rest] = extras;
        if (!next) {
          lastAccount = { id: row.id, type: 'oauth', updated_at: row.updated_at };
          return null;
        }
        return {
          data: await this.encryption.encrypt(next.credential),
          label: next.label ?? null,
          account_id: next.id,
          extra_accounts: await this.#encryptExtras(rest),
          updated_at: writtenAfter(row),
          refresh_failed_at: next.refreshFailedAt ? new Date(next.refreshFailedAt) : null,
        };
      },
    );
    // `updateAtomic` can't delete: skip the delete if a sign-in, refresh or API key wrote the row since.
    if (lastAccount) return (await this.#db.deleteMany('model_provider_credentials', lastAccount)) > 0;
    return removed;
  }

  /** Name one subscription. True when the account was found. */
  async renameAccount(tenant: CredentialTenant, provider: string, accountId: string, label: string): Promise<boolean> {
    let found = false;
    await this.#db.updateAtomic<CredentialDbRow>(
      'model_provider_credentials',
      tenantWhere(tenant, provider),
      async row => {
        if (row.type === 'oauth' && firstAccountId(row) === accountId) {
          found = true;
          return { label, updated_at: writtenAfter(row) };
        }
        const extras = await this.#extras(row);
        const index = extras.findIndex(account => account.id === accountId);
        if (index < 0) return null;
        found = true;
        extras[index] = { ...extras[index]!, label };
        return { extra_accounts: await this.#encryptExtras(extras), updated_at: writtenAfter(row) };
      },
    );
    return found;
  }

  /** Delete the tenant's credential and every subscription at exactly that scope. True when a row was removed. */
  async removeCredential(tenant: CredentialTenant, provider: string): Promise<boolean> {
    const deleted = await this.#db.deleteMany('model_provider_credentials', tenantWhere(tenant, provider));
    return deleted > 0;
  }

  /** All credentials visible to a user: their own rows plus the org's shared rows. */
  async listCredentials(orgId: string, userId: string): Promise<CredentialRecord[]> {
    const rows = await this.#visibleRows(orgId, userId);
    return Promise.all(rows.map(({ row, scope }) => this.#toRecord(row, scope)));
  }

  /**
   * {@link listCredentials} and {@link listAccounts} from one read of the rows,
   * for a caller that needs both.
   */
  async listCredentialsWithAccounts(orgId: string, userId: string): Promise<CredentialRecordWithAccounts[]> {
    const rows = await this.#visibleRows(orgId, userId);
    return Promise.all(
      rows.map(async ({ row, scope }) => {
        const record = await this.#toRecord(row, scope);
        return { ...record, accounts: await this.#accountsOf(row, scope, record.credential) };
      }),
    );
  }

  /** Resolve a provider credential from exactly one tenancy scope: the first account, or `accountId`. */
  async resolveCredential(
    orgId: string,
    userId: string,
    provider: string,
    scope: CredentialScope,
    accountId?: string,
  ): Promise<ResolvedCredential | undefined> {
    const tenant = scope === 'org' ? { orgId } : { orgId, userId };
    const row = await this.#db.findOne<CredentialDbRow>('model_provider_credentials', tenantWhere(tenant, provider));
    if (!row) return undefined;
    // An API key replaced every subscription: a request pinned to one of them gets nothing, not the key.
    if (accountId !== undefined && row.type !== 'oauth') return undefined;
    if (accountId === undefined || accountId === firstAccountId(row)) {
      return { accountId: firstAccountId(row), provider, scope, credential: await this.#decryptCredential(row.data) };
    }
    const extra = (await this.#extras(row)).find(account => account.id === accountId);
    return extra ? { accountId, provider, scope, credential: extra.credential } : undefined;
  }

  /**
   * Refresh one OAuth account (the first, or `accountId`) under the backend's
   * atomic read-modify-write so concurrent replicas don't invalidate each
   * other's rotating refresh tokens. The expiry is re-checked under the lock —
   * another replica may have refreshed already, in which case `refreshFn` is
   * skipped and the fresh credential is returned. Returns `undefined` when no
   * such OAuth account exists. A failed `refreshFn` is recorded on that account
   * (surfaced as `refreshFailedAt`) and rethrown.
   *
   * `needsRefresh` replaces the expiry check, e.g. to replace an access token
   * the provider rejected before its recorded expiry.
   */
  async refreshOAuth(
    tenant: CredentialTenant,
    provider: string,
    refreshFn: (current: OAuthCredential) => Promise<OAuthCredential>,
    needsRefresh: (current: OAuthCredential) => boolean = current => isOAuthCredentialExpired(current),
    accountId?: string,
  ): Promise<OAuthCredential | undefined> {
    let result: OAuthCredential | undefined;
    let failure: { error: unknown } | undefined;
    await this.#db.updateAtomic<CredentialDbRow>(
      'model_provider_credentials',
      tenantWhere(tenant, provider),
      async row => {
        if (accountId === undefined || accountId === firstAccountId(row)) {
          const decrypted = await this.encryption.decrypt<AuthCredential>(row.data);
          if (decrypted.value.type !== 'oauth') return null;
          const current = decrypted.value;
          // Re-check under the lock: another replica may have refreshed while we waited.
          if (!needsRefresh(current)) {
            result = current;
            return decrypted.needsReencryption ? { data: await this.encryption.encrypt(current) } : null;
          }
          try {
            result = await refreshFn(current);
          } catch (error) {
            failure = { error };
            return { refresh_failed_at: new Date() };
          }
          return {
            data: await this.encryption.encrypt(result),
            updated_at: writtenAfter(row),
            refresh_failed_at: null,
          };
        }

        const extras = await this.#extras(row);
        const index = extras.findIndex(account => account.id === accountId);
        const account = extras[index];
        if (!account) return null;
        if (!needsRefresh(account.credential)) {
          result = account.credential;
          return null;
        }
        try {
          result = await refreshFn(account.credential);
          const { refreshFailedAt: _cleared, ...held } = account;
          extras[index] = { ...held, credential: result };
        } catch (error) {
          failure = { error };
          extras[index] = { ...account, refreshFailedAt: new Date().toISOString() };
        }
        return { extra_accounts: await this.#encryptExtras(extras), updated_at: writtenAfter(row) };
      },
    );
    if (failure) throw failure.error;
    return result;
  }

  /** Persist a pending login flow started by a web route. */
  async createLoginSession(input: CreateLoginSessionInput): Promise<LoginSessionRow> {
    const inserted = await this.#db.insertOne<LoginSessionDbRow>('oauth_login_sessions', {
      session_id: input.sessionId,
      org_id: input.orgId,
      user_id: input.userId,
      provider: input.provider,
      kind: input.kind,
      credential_scope: input.credentialScope ?? null,
      account_target: input.accountTarget ?? null,
      pending: input.pending,
      expires_at: input.expiresAt,
      next_poll_at: input.nextPollAt ?? null,
      created_at: new Date(),
    });
    return toSessionRow(inserted);
  }

  /**
   * Read a pending login flow. An expired session is deleted on read (TTL
   * cleanup) and reported as absent.
   */
  async getLoginSession(sessionId: string): Promise<LoginSessionRow | undefined> {
    const row = await this.#db.findOne<LoginSessionDbRow>('oauth_login_sessions', { session_id: sessionId });
    if (!row) return undefined;
    if (row.expires_at.getTime() <= Date.now()) {
      await this.#db.deleteMany('oauth_login_sessions', { session_id: sessionId });
      return undefined;
    }
    return toSessionRow(row);
  }

  /**
   * Atomically claim a due login session for one upstream completion/poll attempt.
   * Returns undefined when the session is missing, expired, owned by another
   * tenant/provider, or already claimed by a concurrent request.
   */
  async claimLoginSession(
    sessionId: string,
    owner: Pick<LoginSessionRow, 'orgId' | 'userId' | 'provider' | 'kind'>,
  ): Promise<LoginSessionRow | undefined> {
    const now = Date.now();
    let claimed = false;
    const updated = await this.#db.updateAtomic<LoginSessionDbRow>(
      'oauth_login_sessions',
      { session_id: sessionId },
      row => {
        if (
          row.org_id !== owner.orgId ||
          row.user_id !== owner.userId ||
          row.provider !== owner.provider ||
          row.kind !== owner.kind
        ) {
          return null;
        }
        if (row.expires_at.getTime() <= now) return null;
        if (row.next_poll_at && row.next_poll_at.getTime() > now) return null;
        claimed = true;
        // Park the next poll at expiry so a concurrent claim loses until the
        // claimer either touches the session forward or deletes it.
        return { next_poll_at: row.expires_at };
      },
    );
    return claimed && updated ? toSessionRow(updated) : undefined;
  }

  /** Update a pending flow's serialized state and/or next allowed poll time. */
  async touchLoginSession(
    sessionId: string,
    updates: { pending?: Record<string, unknown>; nextPollAt?: Date | null },
  ): Promise<void> {
    const set: Record<string, unknown> = {};
    if (updates.pending !== undefined) set.pending = updates.pending;
    if (updates.nextPollAt !== undefined) set.next_poll_at = updates.nextPollAt;
    if (Object.keys(set).length === 0) return;
    await this.#db.updateMany('oauth_login_sessions', { session_id: sessionId }, set);
  }

  /** Remove a pending login flow (completed, cancelled, or failed). */
  async deleteLoginSession(sessionId: string): Promise<void> {
    await this.#db.deleteMany('oauth_login_sessions', { session_id: sessionId });
  }
}
