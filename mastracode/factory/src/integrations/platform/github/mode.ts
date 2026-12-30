import type { IntegrationStorageHandle } from '../../../storage/domains/integrations/base.js';

/** Which GitHub Apps an org's Platform GitHub runs on. */
export type PlatformGithubMode = 'legacy' | 'connect';

/** An installation of the Mastra GitHub App an org switched to. */
export interface PlatformGithubConnectInstallation {
  accountLogin: string;
  /** `Organization` or `User`, as GitHub reports the account. */
  accountType?: string;
  /** The GitHub App installation id. */
  installationId: number;
  /** The `github` Connect connection serving it. */
  connectionId: string;
  /** The legacy installations whose storage rows were moved here at the switch. */
  legacyInstallationIds?: number[];
}

export interface PlatformGithubModeRecord {
  version: 1;
  mode: PlatformGithubMode;
  /** Epoch ms of the switch. Legacy GitHub App events from before it still run. */
  switchedAt?: number;
  switchedBy?: string;
  installations?: PlatformGithubConnectInstallation[];
}

export type PlatformGithubModeStorage = IntegrationStorageHandle<
  Record<string, unknown>,
  Record<string, unknown>,
  Record<string, unknown>
>;

/** Settings user the per-org mode record is stored under. */
const MODE_USER_ID = '__platform_github_mode__';
/**
 * Settings org of the deployment-wide installation → org index. Each
 * installation has its own row, so two orgs switching at once never
 * overwrite each other's entries.
 */
const INDEX_ORG_ID = '__platform_github__';
const indexUserId = (installationId: number) => `__connect_installation__:${installationId}`;
/**
 * Settings user, under the deployment-wide index org, of the org that owns an
 * app connection. One row per connection, so a connection has one owner.
 */
const ownerUserId = (connectionId: string) => `__connect_connection__:${connectionId}`;

const LEGACY: PlatformGithubModeRecord = { version: 1, mode: 'legacy' };
/** How long a read record is trusted, so a switch made on another replica is seen. */
const DEFAULT_CACHE_TTL_MS = 30_000;
/** How many connection owners are read from storage at once. */
const OWNER_READ_BATCH = 20;

/**
 * Each Factory org's Platform GitHub mode, stored in the integration's
 * settings. Orgs default to `legacy`. A switched org also records which
 * Mastra Factory app installations it switched to, indexed deployment-wide
 * so an operation that only names an installation finds its org.
 */
export class PlatformGithubModes {
  readonly #storage: () => PlatformGithubModeStorage;
  readonly #cacheTtlMs: number;
  readonly #now: () => number;
  readonly #cache = new Map<string, { record: PlatformGithubModeRecord; at: number }>();
  readonly #index = new Map<number, { orgIds: readonly string[]; at: number }>();
  /**
   * Bumped by every invalidation and local save, so a read that started
   * before one can't put what it read back in the cache.
   */
  #generation = 0;

  constructor(storage: () => PlatformGithubModeStorage, options: { cacheTtlMs?: number; now?: () => number } = {}) {
    this.#storage = storage;
    this.#cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.#now = options.now ?? Date.now;
  }

  async get(orgId: string): Promise<PlatformGithubModeRecord> {
    const cached = this.#cache.get(orgId);
    if (cached && this.#now() - cached.at < this.#cacheTtlMs) return cached.record;
    const generation = this.#generation;
    const record = normalize(await this.#storage().settings.get(orgId, MODE_USER_ID));
    if (generation === this.#generation) this.#cache.set(orgId, { record, at: this.#now() });
    return record;
  }

  async modeFor(orgId: string): Promise<PlatformGithubMode> {
    return (await this.get(orgId)).mode;
  }

  /**
   * The switched orgs that recorded this GitHub App installation. Every
   * tenant sees the project's app connections, so more than one org can switch
   * to the same installation; callers that know their org pass it instead.
   */
  async orgsForInstallation(installationId: number): Promise<readonly string[]> {
    const cached = this.#index.get(installationId);
    if (cached && this.#now() - cached.at < this.#cacheTtlMs) return cached.orgIds;
    const generation = this.#generation;
    const orgIds = claims(await this.#storage().settings.get(INDEX_ORG_ID, indexUserId(installationId)));
    if (generation === this.#generation) this.#index.set(installationId, { orgIds, at: this.#now() });
    return orgIds;
  }

  /** Records the org's switch to `connect`, and adds it to its installations' claims. */
  async saveConnect(
    orgId: string,
    record: Required<Pick<PlatformGithubModeRecord, 'switchedAt' | 'installations'>> & { switchedBy?: string },
  ): Promise<PlatformGithubModeRecord> {
    const next: PlatformGithubModeRecord = { version: 1, mode: 'connect', ...record };
    const storage = this.#storage();
    // The org leaves the claims of installations its new record drops, and only those.
    const kept = new Set(record.installations.map(installation => installation.installationId));
    const previous = normalize(await storage.settings.get(orgId, MODE_USER_ID)).installations ?? [];
    const dropped = [...new Set(previous.map(installation => installation.installationId))].filter(id => !kept.has(id));
    for (const installationId of dropped) {
      const key = indexUserId(installationId);
      const orgIds = claims(await storage.settings.get(INDEX_ORG_ID, key));
      if (orgIds.includes(orgId)) {
        await storage.settings.save(INDEX_ORG_ID, key, { version: 2, orgIds: orgIds.filter(id => id !== orgId) });
      }
    }
    for (const installation of record.installations) {
      const key = indexUserId(installation.installationId);
      const orgIds = claims(await storage.settings.get(INDEX_ORG_ID, key));
      if (!orgIds.includes(orgId)) {
        await storage.settings.save(INDEX_ORG_ID, key, { version: 2, orgIds: [...orgIds, orgId].sort() });
      }
    }
    await storage.settings.save(orgId, MODE_USER_ID, { ...next });
    this.#generation++;
    this.#cache.set(orgId, { record: next, at: this.#now() });
    for (const installationId of [...kept, ...dropped]) this.#index.delete(installationId);
    return next;
  }

  /**
   * Makes the org the owner of this app connection, unless another org owns
   * it. Every tenant sees the project's connections, so an org only switches
   * to and records installations it owns or already had on the legacy app.
   * Returns whether the org owns it now.
   */
  async claimConnection(orgId: string, connectionId: string): Promise<boolean> {
    const settings = this.#storage().settings;
    const key = ownerUserId(connectionId);
    const owner = ownerOf(await settings.get(INDEX_ORG_ID, key));
    if (owner) return owner === orgId;
    // Insert-only, so of two orgs claiming at once one wins and the other never replaces it.
    if (await settings.create(INDEX_ORG_ID, key, { version: 1, orgId })) return true;
    return ownerOf(await settings.get(INDEX_ORG_ID, key)) === orgId;
  }

  /**
   * Each of `connectionIds`' owning org, for the ones an org owns. The ids are
   * every org's, so they're read a batch at a time, not all at once.
   */
  async connectionOwners(connectionIds: readonly string[]): Promise<Map<string, string>> {
    const settings = this.#storage().settings;
    const owners = new Map<string, string>();
    for (let start = 0; start < connectionIds.length; start += OWNER_READ_BATCH) {
      const batch = connectionIds.slice(start, start + OWNER_READ_BATCH);
      const read = await Promise.all(batch.map(id => settings.get(INDEX_ORG_ID, ownerUserId(id))));
      batch.forEach((id, index) => {
        const owner = ownerOf(read[index] ?? null);
        if (owner !== null) owners.set(id, owner);
      });
    }
    return owners;
  }

  /** Drops cached records, so the next read goes to storage. */
  invalidate(orgId?: string): void {
    this.#generation++;
    if (orgId) this.#cache.delete(orgId);
    else this.#cache.clear();
    this.#index.clear();
  }
}

function claims(stored: Record<string, unknown> | null): readonly string[] {
  if (Array.isArray(stored?.orgIds)) return stored.orgIds.filter((id): id is string => typeof id === 'string');
  return typeof stored?.orgId === 'string' ? [stored.orgId] : [];
}

function ownerOf(stored: Record<string, unknown> | null): string | null {
  return typeof stored?.orgId === 'string' ? stored.orgId : null;
}

function normalize(stored: Record<string, unknown> | null): PlatformGithubModeRecord {
  if (!stored || stored.mode !== 'connect') return LEGACY;
  return {
    version: 1,
    mode: 'connect',
    ...(typeof stored.switchedAt === 'number' ? { switchedAt: stored.switchedAt } : {}),
    ...(typeof stored.switchedBy === 'string' ? { switchedBy: stored.switchedBy } : {}),
    installations: Array.isArray(stored.installations)
      ? (stored.installations as PlatformGithubConnectInstallation[])
      : [],
  };
}
