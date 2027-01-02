import type {
  ConfiguredExternalRepositoryKey,
  ExternalRepositoryProjectTarget,
  SourceControlRepository,
} from '../../storage/domains/source-control/base.js';

// Webhooks are the primary sync; the sweeps only catch drift, so hourly.
export const DEFAULT_GITHUB_RECONCILE_INTERVAL_MS = 60 * 60_000;
// Missed-open discovery costs one listing per repository, not a fetch per card,
// so it runs at the issue sweep's cadence: a lost `opened` webhook surfaces in minutes.
export const DEFAULT_GITHUB_PR_DISCOVERY_INTERVAL_MS = 5 * 60_000;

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
