import { isLeaseProvider, NoopLeaseProvider } from '@mastra/core/events';
import type { LeaseProvider, PubSub } from '@mastra/core/events';
import { MastraWorker } from '@mastra/core/worker';
import type { WorkerDeps } from '@mastra/core/worker';

import { recordReconcileSweep, recordReplayed, recordSweepWorkerStarted } from '../../metrics/intake.js';
import type { IntegrationStorage } from '../../storage/domains/integrations/base.js';
import type {
  ConfiguredExternalRepositoryKey,
  ExternalRepositoryProjectTarget,
  SourceControlRepository,
} from '../../storage/domains/source-control/base.js';
import { inRepositorySweep } from '../intake-scope.js';
import { IntakeRunner } from '../intake-sweep-runner.js';
import type { IntakeSource } from '../intake-sweep-workflow.js';
import type { GithubIssueReconciler } from './issue-reconciler.js';
import type { GithubPullRequestDiscovery, GithubPullRequestReconciler, ReconcileRepository } from './rules.js';

// Webhooks are the primary sync; the sweeps only catch drift, so hourly.
export const DEFAULT_GITHUB_RECONCILE_INTERVAL_MS = 60 * 60_000;
// Missed-open discovery costs one listing per repository, not a fetch per card,
// so it runs at the issue sweep's cadence: a lost `opened` webhook surfaces in minutes.
export const DEFAULT_GITHUB_PR_DISCOVERY_INTERVAL_MS = 5 * 60_000;
const MIN_LEASE_TTL_MS = 30_000;
const LEASE_KEY = 'github:pull-request-reconcile';

/** Storage slice the sweep needs to turn configured repositories into targets. */
export interface GithubReconcileRepositorySource {
  projectRepositories: {
    listConfiguredExternalKeys(): Promise<ConfiguredExternalRepositoryKey[]>;
    listByExternalRepository(args: {
      installationExternalId: string;
      repositoryExternalId: string;
    }): Promise<ExternalRepositoryProjectTarget[]>;
  };
  repositories: {
    findByExternalId(args: { orgId: string; externalId: string }): Promise<SourceControlRepository | null>;
  };
}

export interface GithubReconcileWorkerConfig {
  reconcile?: GithubPullRequestReconciler;
  reconcileIssues?: GithubIssueReconciler;
  discover?: GithubPullRequestDiscovery;
  sourceControl: GithubReconcileRepositorySource;
  intervalMs?: number;
  issueIntervalMs?: number;
  /** Defaults to five minutes, or the pull request interval when that is shorter. */
  discoveryIntervalMs?: number;
  now?: () => number;
}

/**
 * Periodic GitHub state sweeps for the self-hosted integration. Pull requests
 * drive review cards and issues drive work cards, but both share discovery and
 * a lease so replicas never sweep the same configured repositories together.
 */
export class GithubReconcileWorker extends MastraWorker {
  readonly name = 'github-pull-request-reconcile';

  readonly #reconcile: GithubPullRequestReconciler | undefined;
  readonly #reconcileIssues: GithubIssueReconciler | undefined;
  readonly #discover: GithubPullRequestDiscovery | undefined;
  readonly #sourceControl: GithubReconcileRepositorySource;
  readonly #intervalMs: number;
  readonly #issueIntervalMs: number;
  readonly #discoveryIntervalMs: number;
  readonly #leaseTtlMs: number;
  readonly #leaseOwner = globalThis.crypto.randomUUID();
  readonly #now: () => number;

  #running = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #inFlight: Promise<void> | undefined;
  #leaseProvider: LeaseProvider = NoopLeaseProvider;
  #nextPullRequestReconcileAt = 0;
  #nextIssueReconcileAt = 0;
  #nextDiscoveryAt = 0;

  constructor(config: GithubReconcileWorkerConfig) {
    super();
    if (!config.reconcile && !config.reconcileIssues && !config.discover) {
      throw new Error('GitHub reconcile worker requires a pull request or issue reconciler.');
    }
    this.#reconcile = config.reconcile;
    this.#reconcileIssues = config.reconcileIssues;
    this.#discover = config.discover;
    this.#sourceControl = config.sourceControl;
    this.#intervalMs = config.intervalMs ?? DEFAULT_GITHUB_RECONCILE_INTERVAL_MS;
    this.#issueIntervalMs = config.issueIntervalMs ?? this.#intervalMs;
    this.#discoveryIntervalMs =
      config.discoveryIntervalMs ?? Math.min(DEFAULT_GITHUB_PR_DISCOVERY_INTERVAL_MS, this.#intervalMs);
    if (!Number.isFinite(this.#intervalMs) || this.#intervalMs <= 0) {
      throw new Error('GitHub pull request reconcile interval must be a positive number.');
    }
    if (!Number.isFinite(this.#issueIntervalMs) || this.#issueIntervalMs <= 0) {
      throw new Error('GitHub issue reconcile interval must be a positive number.');
    }
    if (!Number.isFinite(this.#discoveryIntervalMs) || this.#discoveryIntervalMs <= 0) {
      throw new Error('GitHub pull request discovery interval must be a positive number.');
    }
    this.#leaseTtlMs = Math.max(
      MIN_LEASE_TTL_MS,
      Math.min(this.#intervalMs, this.#issueIntervalMs, this.#discoveryIntervalMs) * 3,
    );
    this.#now = config.now ?? Date.now;
  }

  durable(storage: IntegrationStorage) {
    const source: IntakeSource = {
      intervals: {
        ...(this.#reconcile ? { pullRequests: this.#intervalMs } : {}),
        ...(this.#discover ? { discovery: this.#discoveryIntervalMs } : {}),
        ...(this.#reconcileIssues ? { issues: this.#issueIntervalMs } : {}),
      },
      completed(due, results) {
        for (const [operation, kind] of Object.entries({ pullRequests: 'merge_close', discovery: 'open' })) {
          if (!due.includes(operation)) continue;
          const ok = !results.some(
            result =>
              result.status === 'failed' && (result.operation === operation || result.operation === 'discovery-failed'),
          );
          recordReconcileSweep('github', kind, { ok, replayed: 0 });
        }
      },
      discover: async ({ due }) => {
        const keys = await this.#sourceControl.projectRepositories.listConfiguredExternalKeys();
        return due.flatMap(operation => keys.map(key => ({ operation, key: JSON.stringify(key) })));
      },
      execute: async ({ operation, key }, check) => {
        const repository: ConfiguredExternalRepositoryKey = JSON.parse(key);
        const targets = await this.#targets([repository]);
        if (!targets.length) return 'skipped';
        return inRepositorySweep(operation, check, async () => {
          await check();
          if (operation === 'pullRequests' && this.#reconcile) {
            const result = await this.#reconcile(targets);
            recordReplayed('github', 'merge_close', result.merged + result.closed);
            if (result.failed) throw new Error('GitHub reconcile failed');
          } else if (operation === 'discovery' && this.#discover) {
            const result = await this.#discover(targets);
            recordReplayed('github', 'open', result.created + result.repaired);
            if (result.failed) throw new Error('GitHub discovery failed');
          } else if (operation === 'issues' && this.#reconcileIssues) {
            if ((await this.#reconcileIssues(targets)).failed) throw new Error('GitHub issue reconcile failed');
          } else return 'skipped' as const;
        });
      },
    };
    return new IntakeRunner(this.name, 'github', storage, source, LEASE_KEY, () => {
      if (this.#reconcile) recordSweepWorkerStarted('github', 'merge_close');
      if (this.#discover) recordSweepWorkerStarted('github', 'open');
    });
  }

  async init(deps: WorkerDeps): Promise<void> {
    await super.init(deps);
    this.#leaseProvider = getLeaseProvider(deps.pubsub);
  }

  async start(): Promise<void> {
    if (this.#running) return;
    if (!this.deps) throw new Error('GithubReconcileWorker: call init() before start()');
    this.#running = true;
    this.deps.logger.debug('GitHub reconcile worker started', {
      pullRequestIntervalMs: this.#reconcile ? this.#intervalMs : undefined,
      issueIntervalMs: this.#reconcileIssues ? this.#issueIntervalMs : undefined,
      pullRequestDiscoveryIntervalMs: this.#discover ? this.#discoveryIntervalMs : undefined,
    });
    // Sweep on boot: a restart is exactly when webhooks were most likely missed.
    if (this.#reconcile) recordSweepWorkerStarted('github', 'merge_close');
    if (this.#discover) recordSweepWorkerStarted('github', 'open');
    this.#schedule(0);
  }

  async stop(): Promise<void> {
    if (!this.#running) return;
    this.#running = false;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    await this.#inFlight;
  }

  get isRunning(): boolean {
    return this.#running;
  }

  #schedule(delayMs: number): void {
    if (!this.#running) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      const run = this.#tick().finally(() => {
        this.#inFlight = undefined;
        this.#schedule(this.#nextDelay());
      });
      this.#inFlight = run;
    }, delayMs);
    this.#timer.unref?.();
  }

  #nextDelay(): number {
    const now = this.#now();
    const due = [
      this.#reconcile ? this.#nextPullRequestReconcileAt : undefined,
      this.#reconcileIssues ? this.#nextIssueReconcileAt : undefined,
      this.#discover ? this.#nextDiscoveryAt : undefined,
    ].filter((at): at is number => at !== undefined);
    return Math.max(0, Math.min(...due) - now);
  }

  async #tick(): Promise<void> {
    const now = this.#now();
    const reconcilePullRequests = Boolean(this.#reconcile && now >= this.#nextPullRequestReconcileAt);
    const reconcileIssues = Boolean(this.#reconcileIssues && now >= this.#nextIssueReconcileAt);
    const discoverPullRequests = Boolean(this.#discover && now >= this.#nextDiscoveryAt);
    if (!reconcilePullRequests && !reconcileIssues && !discoverPullRequests) return;
    if (reconcilePullRequests) this.#nextPullRequestReconcileAt = now + this.#intervalMs;
    if (reconcileIssues) this.#nextIssueReconcileAt = now + this.#issueIntervalMs;
    if (discoverPullRequests) this.#nextDiscoveryAt = now + this.#discoveryIntervalMs;

    // Replicas share one sweep: the ingress dedupes duplicate writes, but the
    // reads still burn the installation's rate limit.
    const lease = await this.#leaseProvider
      .acquireLease(LEASE_KEY, this.#leaseOwner, this.#leaseTtlMs)
      .catch(() => ({ acquired: false }));
    if (!lease.acquired) return;

    let hasLease = true;
    const renewalTimer = setInterval(
      () => {
        void this.#leaseProvider
          .renewLease(LEASE_KEY, this.#leaseOwner, this.#leaseTtlMs)
          .then(renewed => {
            if (!renewed) {
              hasLease = false;
              clearInterval(renewalTimer);
              this.deps?.logger.warn('GitHub reconcile lease was lost mid-sweep; aborting further writes');
            }
          })
          .catch(error => {
            hasLease = false;
            clearInterval(renewalTimer);
            this.deps?.logger.warn('GitHub reconcile lease renewal failed; aborting further writes', {
              error: error instanceof Error ? error.message : String(error),
            });
          });
      },
      Math.max(1_000, Math.floor(this.#leaseTtlMs / 3)),
    );
    renewalTimer.unref?.();

    try {
      const targets = await this.#targets();
      if (targets.length === 0) {
        // Nothing to sweep is a clean sweep, not a stalled one.
        if (reconcilePullRequests) recordReconcileSweep('github', 'merge_close', { replayed: 0, ok: true });
        if (discoverPullRequests) recordReconcileSweep('github', 'open', { replayed: 0, ok: true });
        return;
      }

      if (reconcilePullRequests && this.#reconcile) {
        const startedAt = Date.now();
        try {
          const { errors, ...counts } = await this.#reconcile(targets);
          recordReconcileSweep('github', 'merge_close', {
            replayed: counts.merged + counts.closed,
            ok: counts.failed === 0,
          });
          const context = { ...counts, candidateRepositories: targets.length, durationMs: Date.now() - startedAt };
          if (counts.failed > 0) {
            this.deps?.logger.warn('GitHub pull request reconcile sweep completed with failures', {
              ...context,
              errors,
            });
          } else if (counts.merged > 0 || counts.closed > 0) {
            this.deps?.logger.info('GitHub pull request reconcile replayed missed merges/closes', context);
          } else {
            this.deps?.logger.debug('GitHub pull request reconcile sweep completed', context);
          }
        } catch (error) {
          recordReconcileSweep('github', 'merge_close', { replayed: 0, ok: false });
          this.deps?.logger.warn('GitHub pull request reconcile sweep failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      if (discoverPullRequests && this.#discover && hasLease) {
        const startedAt = Date.now();
        try {
          const { errors, ...counts } = await this.#discover(targets);
          recordReconcileSweep('github', 'open', {
            replayed: counts.created + counts.repaired,
            ok: counts.failed === 0,
          });
          const context = { ...counts, candidateRepositories: targets.length, durationMs: Date.now() - startedAt };
          if (counts.failed > 0) {
            this.deps?.logger.warn('GitHub pull request discovery completed with failures', { ...context, errors });
          } else if (counts.created > 0 || counts.repaired > 0) {
            this.deps?.logger.info('GitHub pull request discovery replayed missed opens', context);
          } else {
            this.deps?.logger.debug('GitHub pull request discovery completed', context);
          }
        } catch (error) {
          recordReconcileSweep('github', 'open', { replayed: 0, ok: false });
          this.deps?.logger.warn('GitHub pull request discovery failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      if (reconcileIssues && this.#reconcileIssues && hasLease) {
        const startedAt = Date.now();
        try {
          const { errors, ...counts } = await this.#reconcileIssues(targets);
          const context = { ...counts, candidateRepositories: targets.length, durationMs: Date.now() - startedAt };
          if (counts.failed > 0) {
            this.deps?.logger.warn('GitHub issue reconcile sweep completed with failures', { ...context, errors });
          } else if (counts.closed > 0) {
            this.deps?.logger.info('GitHub issue reconcile replayed closed work items', context);
          } else if (counts.relabeled > 0) {
            this.deps?.logger.info('GitHub issue reconcile re-applied label routing', context);
          } else if (counts.updated > 0) {
            this.deps?.logger.info('GitHub issue reconcile patched stale metadata', context);
          } else {
            this.deps?.logger.debug('GitHub issue reconcile sweep completed', context);
          }
        } catch (error) {
          this.deps?.logger.warn('GitHub issue reconcile sweep failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } else if (reconcileIssues && this.#reconcileIssues && !hasLease) {
        this.deps?.logger.debug('GitHub issue reconcile skipped: lease lost during pull-request sweep');
      }
    } finally {
      clearInterval(renewalTimer);
      if (hasLease) {
        await this.#leaseProvider.releaseLease(LEASE_KEY, this.#leaseOwner).catch(() => undefined);
      }
    }
  }

  /**
   * Configured (installation, repository) pairs resolved to the numeric ids and
   * slug the sweep addresses GitHub with. A pair whose repository row is gone
   * is skipped rather than failing the sweep for the others.
   */
  async #targets(selected?: ConfiguredExternalRepositoryKey[]): Promise<ReconcileRepository[]> {
    const keys = selected ?? (await this.#sourceControl.projectRepositories.listConfiguredExternalKeys());
    const targets: ReconcileRepository[] = [];
    for (const key of keys) {
      const installationId = Number(key.installationExternalId);
      const repositoryId = Number(key.repositoryExternalId);
      if (!Number.isSafeInteger(installationId) || !Number.isSafeInteger(repositoryId)) continue;
      const projects = await this.#sourceControl.projectRepositories.listByExternalRepository(key);
      const orgId = projects[0]?.orgId;
      if (!orgId) continue;
      const repository = await this.#sourceControl.repositories.findByExternalId({
        orgId,
        externalId: key.repositoryExternalId,
      });
      if (!repository?.slug) continue;
      targets.push({ id: repositoryId, fullName: repository.slug, installationId });
    }
    return targets;
  }
}

function getLeaseProvider(pubsub: PubSub): LeaseProvider {
  const getProvider = (pubsub as PubSub & { getLeaseProvider?: () => LeaseProvider | undefined }).getLeaseProvider;
  if (typeof getProvider === 'function') return getProvider.call(pubsub) ?? NoopLeaseProvider;
  return isLeaseProvider(pubsub) ? pubsub : NoopLeaseProvider;
}
