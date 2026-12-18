import type { ConnectClient } from '@mastra/connect';
import { isLeaseProvider, NoopLeaseProvider } from '@mastra/core/events';
import type { LeaseProvider, PubSub } from '@mastra/core/events';
import { MastraWorker } from '@mastra/core/worker';

import type { WorkerDeps } from '@mastra/core/worker';
import type { IntegrationStorageHandle } from '../../../storage/domains/integrations/base.js';
import type { ExternalRepositoryProjectTarget } from '../../../storage/domains/source-control/base.js';
import { DEFAULT_DEPENDABOT_SYNC_INTERVAL_MS } from '../../dependabot/sync.js';
import type { DependabotSync } from '../../dependabot/sync.js';
import type { GithubReconcileRepositorySource } from '../../github/reconcile-worker.js';
import type {
  ReconcileRepository,
} from '../../github/rules.js';
import { platformErrorStatus, platformRetryDelayMs } from '../platform-connect.js';
import type { GithubEventLogger } from './events.js';
import type { LegacyGithubEvent } from './legacy-events.js';

const API_PREFIX = '/v1/server/github-app';
const DEFAULT_POLL_INTERVAL_MS = 20_000;
const EVENT_PAGE_SIZE = 500;
const MIN_LEASE_TTL_MS = 30_000;
const CURSOR_ORG_ID = '__platform_github_event_worker__';
const CURSOR_USER_ID = 'worker';

type EventCursor = { afterEventId: string } | { afterTimestamp: number };
type PlatformGithubEventWorkerSettings = {
  version: 1;
  repositories: Record<string, EventCursor>;
};

export type PlatformGithubEventStorage = IntegrationStorageHandle<
  Record<string, unknown>,
  PlatformGithubEventWorkerSettings,
  Record<string, unknown>
>;

type EventLogEntry = {
  id: string;
  deliveryId: string;
  event: string;
  payload: unknown;
};

type Repository = {
  id: number;
  fullName?: string;
  installationId: number;
  projects: ExternalRepositoryProjectTarget[];
};

export interface PlatformGithubEventWorkerConfig {
  client: ConnectClient;
  /**
   * Delivers one event from a repository's log. A throw leaves the cursor
   * before it, so the next poll reads it again.
   */
  handle: (event: LegacyGithubEvent, logger?: GithubEventLogger) => Promise<void>;
  /**
   * Updates each repository's `fullName` to its current name on GitHub. A
   * rename is not a Factory write, so nothing announces it.
   */
  refreshRepositoryNames: (repositories: ReconcileRepository[]) => Promise<void>;
  storage: PlatformGithubEventStorage;
  /**
   * Source-control storage used to resolve the set of repositories the worker
   * should poll. The worker restricts itself to `(installation, repository)`
   * pairs linked to a factory project — the same set the reconciler uses —
   * so polling scales with Factory usage, not with the size of the underlying
   * GitHub org.
   */
  sourceControl: GithubReconcileRepositorySource;
  /**
   * Subscribes to changes of the linked repository set and returns the
   * unsubscribe. With it the worker reads the set from storage once, and again
   * only after a change, so a poll that finds no events costs no storage reads.
   * Without it every poll re-reads the set.
   */
  onRepositoriesChanged?: (listener: () => void) => () => void;
  /**
   * False while changes made on other replicas cannot reach this one; the
   * worker then re-reads the set on every poll. Defaults to true.
   */
  repositoryChangesShared?: () => boolean;
  /** Files Dependabot alerts on linked repositories as cards. */
  syncDependabotAlerts?: DependabotSync;
  /** Defaults to fifteen minutes. */
  dependabotSyncIntervalMs?: number;
  /** When false the worker skips event tailing and only syncs Dependabot alerts. */
  pollEventsEnabled?: boolean;
  intervalMs?: number;
  now?: () => number;
}

export class PlatformGithubEventWorker extends MastraWorker {
  readonly name = 'platform-github-events';

  readonly #client: ConnectClient;
  readonly #handle: PlatformGithubEventWorkerConfig['handle'];
  readonly #refreshNames: PlatformGithubEventWorkerConfig['refreshRepositoryNames'];
  readonly #storage: PlatformGithubEventStorage;
  readonly #syncDependabotAlerts: DependabotSync | undefined;
  readonly #dependabotSyncIntervalMs: number;
  #lastDependabotSyncAt = Number.NEGATIVE_INFINITY;
  readonly #pollEventsEnabled: boolean;
  readonly #intervalMs: number;
  readonly #now: () => number;
  readonly #sourceControl: GithubReconcileRepositorySource;
  readonly #onRepositoriesChanged: ((listener: () => void) => () => void) | undefined;
  readonly #repositoryChangesShared: () => boolean;
  readonly #leaseOwner = globalThis.crypto.randomUUID();

  #running = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #leaseRenewalTimer: ReturnType<typeof setInterval> | undefined;
  #inFlight: Promise<void> | undefined;
  #leaseProvider: LeaseProvider = NoopLeaseProvider;
  #leaseTtlMs: number;
  #hasLease = false;
  #startedAt = 0;
  #settings: PlatformGithubEventWorkerSettings = { version: 1, repositories: {} };
  #unsubscribeRepositoryChanges: (() => void) | undefined;
  #repositories: Repository[] | undefined;
  #repositoryChanges = 0;

  constructor(config: PlatformGithubEventWorkerConfig) {
    super();
    this.#client = config.client;
    this.#handle = config.handle;
    this.#refreshNames = config.refreshRepositoryNames;
    this.#storage = config.storage;
    this.#syncDependabotAlerts = config.syncDependabotAlerts;
    this.#dependabotSyncIntervalMs = config.dependabotSyncIntervalMs ?? DEFAULT_DEPENDABOT_SYNC_INTERVAL_MS;
    this.#pollEventsEnabled = config.pollEventsEnabled ?? true;
    this.#intervalMs = config.intervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    if (!Number.isFinite(this.#intervalMs) || this.#intervalMs <= 0) {
      throw new Error('Platform GitHub event polling interval must be a positive number.');
    }
    this.#leaseTtlMs = Math.max(
      MIN_LEASE_TTL_MS,
      this.#intervalMs * 3,
    );
    this.#now = config.now ?? Date.now;
    this.#sourceControl = config.sourceControl;
    this.#onRepositoriesChanged = config.onRepositoriesChanged;
    this.#repositoryChangesShared = config.repositoryChangesShared ?? (() => true);
  }

  async init(deps: WorkerDeps): Promise<void> {
    await super.init(deps);
    this.#leaseProvider = getLeaseProvider(deps.pubsub);
  }

  async start(): Promise<void> {
    if (this.#running) return;
    if (!this.deps) throw new Error('PlatformGithubEventWorker: call init() before start()');

    this.#startedAt = this.#now() - 1;
    this.#settings = normalizeSettings(await this.#storage.settings.get(CURSOR_ORG_ID, CURSOR_USER_ID));
    // Nothing was listening while stopped, and a read that was in flight
    // during stop() may have cached its result after stop() returned.
    this.#repositoryChanges += 1;
    this.#repositories = undefined;
    this.#unsubscribeRepositoryChanges = this.#onRepositoriesChanged?.(() => {
      this.#repositoryChanges += 1;
      this.#repositories = undefined;
    });
    this.#running = true;
    this.deps.logger.debug('Platform GitHub event polling started', {
      intervalMs: this.#intervalMs,
      leaseTtlMs: this.#leaseTtlMs,
    });
    this.#schedule(0);
  }

  async stop(): Promise<void> {
    if (!this.#running) return;
    this.#running = false;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#stopLeaseRenewal();
    this.#unsubscribeRepositoryChanges?.();
    this.#unsubscribeRepositoryChanges = undefined;
    await this.#inFlight;
    if (this.#hasLease) {
      await this.#leaseProvider.releaseLease(this.#leaseKey(), this.#leaseOwner).catch(() => undefined);
      this.#hasLease = false;
    }
  }

  get isRunning(): boolean {
    return this.#running;
  }

  #schedule(delayMs: number): void {
    if (!this.#running) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      const run = this.#tick();
      this.#inFlight = run;
      void run.finally(() => {
        if (this.#inFlight === run) this.#inFlight = undefined;
      });
    }, delayMs);
    this.#timer.unref?.();
  }

  async #tick(): Promise<void> {
    let nextDelay = this.#intervalMs;
    try {
      if (!(await this.#ensureLease())) return;
      nextDelay = await this.#poll();
    } catch (error) {
      nextDelay = platformRetryDelayMs(error, this.#intervalMs);
      this.deps?.logger.error('Platform GitHub event polling cycle failed', {
        error: error instanceof Error ? error.message : String(error),
        retryInMs: nextDelay,
      });
    } finally {
      this.#schedule(nextDelay);
    }
  }

  async #ensureLease(): Promise<boolean> {
    if (this.#hasLease) return true;
    const result = await this.#leaseProvider.acquireLease(this.#leaseKey(), this.#leaseOwner, this.#leaseTtlMs);
    this.#hasLease = result.acquired;
    if (this.#hasLease) this.#startLeaseRenewal();
    return this.#hasLease;
  }

  #startLeaseRenewal(): void {
    if (this.#leaseRenewalTimer) return;
    this.#leaseRenewalTimer = setInterval(
      () => {
        void this.#leaseProvider
          .renewLease(this.#leaseKey(), this.#leaseOwner, this.#leaseTtlMs)
          .then(renewed => {
            if (!renewed) {
              this.#hasLease = false;
              this.#stopLeaseRenewal();
            }
          })
          .catch(error => {
            this.#hasLease = false;
            this.#stopLeaseRenewal();
            this.deps?.logger.warn('Platform GitHub event polling lease renewal failed', {
              error: error instanceof Error ? error.message : String(error),
            });
          });
      },
      Math.floor(this.#leaseTtlMs / 3),
    );
    this.#leaseRenewalTimer.unref?.();
  }

  #stopLeaseRenewal(): void {
    if (this.#leaseRenewalTimer) clearInterval(this.#leaseRenewalTimer);
    this.#leaseRenewalTimer = undefined;
  }

  async #poll(): Promise<number> {
    const repositories = await this.#linkedRepositories();
    let retryInMs = this.#pollEventsEnabled ? this.#intervalMs : this.#dependabotSyncIntervalMs;

    if (this.#pollEventsEnabled) {
      for (const repository of repositories) {
        if (!this.#running || !this.#hasLease) break;
        try {
          await this.#pollRepository(repository.id);
        } catch (error) {
          const delay = platformRetryDelayMs(error, this.#intervalMs);
          retryInMs = Math.max(retryInMs, delay);
          this.deps?.logger.error('Platform GitHub repository event polling failed', {
            repositoryId: repository.id,
            error: error instanceof Error ? error.message : String(error),
            retryInMs: delay,
          });
          if (platformErrorStatus(error) === 429) break;
        }
      }
    }

    await this.#maybeSyncDependabot(repositories);
    return retryInMs;
  }

  async #maybeSyncDependabot(repositories: Repository[]): Promise<void> {
    if (!this.#running || !this.#hasLease) return;
    const now = this.#now();
    const syncDependabot = Boolean(
      this.#syncDependabotAlerts && now - this.#lastDependabotSyncAt >= this.#dependabotSyncIntervalMs,
    );
    if (!syncDependabot) return;
    this.#lastDependabotSyncAt = now;
    await this.#refreshRepositoryNames(repositories);

    const targets: ReconcileRepository[] = repositories.flatMap(repository =>
      repository.fullName
        ? [{ id: repository.id, fullName: repository.fullName, installationId: repository.installationId }]
        : [],
    );
    if (targets.length === 0) {
      this.deps?.logger.debug('Platform GitHub reconciliation skipped: no named repositories');
      return;
    }

    if (this.#syncDependabotAlerts && this.#hasLease) {
      const startedAt = Date.now();
      try {
        const { errors, ...counts } = await this.#syncDependabotAlerts(targets);
        const context = { ...counts, candidateRepositories: targets.length, durationMs: Date.now() - startedAt };
        if (counts.failed > 0) {
          this.deps?.logger.warn('Platform GitHub Dependabot sync completed with failures', { ...context, errors });
        } else {
          this.deps?.logger.info('Platform GitHub Dependabot sync completed', context);
        }
      } catch (error) {
        this.deps?.logger.error('Platform GitHub Dependabot sync failed', {
          repositories: targets.length,
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  async #linkedRepositories(): Promise<Repository[]> {
    const cacheable = Boolean(this.#unsubscribeRepositoryChanges) && this.#repositoryChangesShared();
    if (this.#repositories && cacheable) return this.#repositories;
    const changes = this.#repositoryChanges;
    const repositories = await this.#discoverRepositories();
    // A change announced during the read may be missing from it, so that read
    // is used for this poll only and the next poll reads again.
    this.#repositories = cacheable && changes === this.#repositoryChanges ? repositories : undefined;
    return repositories;
  }

  /**
   * Takes each repository's current name from the platform. A rename is not a
   * Factory write, so nothing announces it; the stored slug only catches up
   * when someone lists the installation's repositories again. Runs with the
   * alert sync, one platform call per installation and no storage reads.
   */
  async #refreshRepositoryNames(repositories: Repository[]): Promise<void> {
    const targets = repositories.flatMap(repository =>
      repository.fullName
        ? [{ id: repository.id, fullName: repository.fullName, installationId: repository.installationId }]
        : [],
    );
    await this.#refreshNames(targets);
    for (const target of targets) {
      const repository = repositories.find(candidate => candidate.id === target.id);
      if (repository) repository.fullName = target.fullName;
    }
  }

  /**
   * Configured `(installation, repository)` pairs — the same set the
   * reconciler sweeps — resolved to the numeric ids and slug the poll
   * addresses GitHub with. Repositories not linked to any factory project
   * cannot produce work for Factory, so polling and reconciling them is
   * wasted `/events` bandwidth and platform load.
   */
  async #discoverRepositories(): Promise<Repository[]> {
    const keys = await this.#sourceControl.projectRepositories.listConfiguredExternalKeys();
    const repositories = new Map<number, Repository>();
    for (const key of keys) {
      const installationId = Number(key.installationExternalId);
      const repositoryId = Number(key.repositoryExternalId);
      if (
        !Number.isSafeInteger(installationId) ||
        installationId <= 0 ||
        !Number.isSafeInteger(repositoryId) ||
        repositoryId <= 0
      ) {
        continue;
      }
      if (repositories.has(repositoryId)) continue;
      // A configured key exists per project link, so `listByExternalRepository`
      // always yields at least one row; the first row's orgId is enough to
      // look up the repository row for its slug.
      const projects = await this.#sourceControl.projectRepositories.listByExternalRepository(key);
      const orgId = projects[0]?.orgId;
      const repository = orgId
        ? await this.#sourceControl.repositories.findByExternalId({ orgId, externalId: key.repositoryExternalId })
        : null;
      repositories.set(repositoryId, {
        id: repositoryId,
        installationId,
        fullName: repository?.slug,
        projects,
      });
    }
    return [...repositories.values()];
  }

  async #pollRepository(repositoryId: number): Promise<void> {
    const key = String(repositoryId);
    if (!this.#settings.repositories[key]) {
      this.#settings.repositories[key] = { afterTimestamp: this.#startedAt };
      await this.#saveSettings();
    }

    while (this.#running && this.#hasLease) {
      const cursor: EventCursor = this.#settings.repositories[key]!;
      const query = new URLSearchParams({ limit: String(EVENT_PAGE_SIZE) });
      if ('afterEventId' in cursor) query.set('afterEventId', cursor.afterEventId);
      else query.set('afterTimestamp', String(cursor.afterTimestamp));

      const pollStartedAt = performance.now();
      const page = await this.#client.request<{ events: EventLogEntry[]; nextCursor: string | null }>(
        'GET',
        `${API_PREFIX}/repositories/${repositoryId}/events?${query}`,
      );
      this.deps?.logger.debug('Platform GitHub repository event poll completed', {
        repositoryId,
        eventCount: page.events.length,
        latencyMs: Math.round(performance.now() - pollStartedAt),
      });
      if (page.events.length === 0 || !page.nextCursor) return;

      for (const event of page.events) {
        if (!this.#running || !this.#hasLease) return;
        await this.#handle(
          {
            id: event.id,
            event: event.event,
            deliveryId: event.deliveryId,
            payload: event.payload,
          },
          this.deps?.logger,
        );
      }

      if (page.nextCursor === ('afterEventId' in cursor ? cursor.afterEventId : undefined)) return;
      this.#settings.repositories[key] = { afterEventId: page.nextCursor };
      await this.#saveSettings();
    }
  }

  async #saveSettings(): Promise<void> {
    await this.#storage.settings.save(CURSOR_ORG_ID, CURSOR_USER_ID, this.#settings);
  }

  #leaseKey(): string {
    return `${this.name}:${this.#storage.integrationId}`;
  }
}

function getLeaseProvider(pubsub: PubSub): LeaseProvider {
  const getProvider = (pubsub as PubSub & { getLeaseProvider?: () => LeaseProvider | undefined }).getLeaseProvider;
  if (typeof getProvider === 'function') return getProvider.call(pubsub) ?? NoopLeaseProvider;
  return isLeaseProvider(pubsub) ? pubsub : NoopLeaseProvider;
}

function normalizeSettings(value: PlatformGithubEventWorkerSettings | null): PlatformGithubEventWorkerSettings {
  if (!value || value.version !== 1 || !value.repositories || typeof value.repositories !== 'object') {
    return { version: 1, repositories: {} };
  }
  return { version: 1, repositories: { ...value.repositories } };
}
