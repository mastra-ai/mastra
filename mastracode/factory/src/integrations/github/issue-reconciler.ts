import { createHash } from 'node:crypto';
import { workItemPhaseSemantics } from '../../boards/index.js';
import { toBoardSource } from '../../boards/project-boards.js';
import { recordReconcileSweep, recordSweepWorkerStarted } from '../../metrics/intake.js';
import type { CardSource } from '../kept-cards.js';
import type { GithubIntake } from './intake.js';
import { githubIssueIntakeSelected } from './issue-intake.js';
import {
  createGithubPullRequestDiscovery,
  createGithubPullRequestReconciler,
  githubItemSources,
  issueMetadata,
  reconcilableIssueNumber,
  reconciledIssueClosedEvent,
  reconciledIssueOpenedEvent,
  reconciledIssueRelabeledEvent,
  RECONCILE_ERROR_SAMPLE_LIMIT,
  sameStrings,
  sweepTrustLookup,
  GithubRules,
} from './rules.js';
import type {
  GithubPullRequestFetcher,
  GithubOpenPullRequestLister,
  GithubIssueFetcher,
  GithubOpenIssueLister,
  GithubRulesOptions,
  ReconcileRepository,
} from './rules.js';

export interface GithubIssueReconcileSummary {
  /** Repositories included in the sweep. */
  repositories: number;
  /** Issue cards whose live state was fetched. */
  checked: number;
  /** Open issues with metadata patches. */
  updated: number;
  /** Closed issues replayed through the rules ingress. */
  closed: number;
  /** Open issues whose changed labels were replayed through the rules ingress. */
  relabeled: number;
  /** Open issues with no Work card replayed as `opened` through the rules ingress. */
  created: number;
  /** Errors encountered during the sweep. */
  failed: number;
  /** Error samples with context. */
  errors: Array<{ repository: string; issueNumber?: number; error: string }>;
}

export type GithubIssueReconciler = (repositories: ReconcileRepository[]) => Promise<GithubIssueReconcileSummary>;

export function createGithubIssueReconciler(
  options: GithubRulesOptions,
  fetchIssue: GithubIssueFetcher,
  listOpenIssues?: GithubOpenIssueLister,
  intake?: GithubIntake,
  check?: () => Promise<void>,
): GithubIssueReconciler {
  const rules = new GithubRules(options);
  return async repositories => {
    const summary: GithubIssueReconcileSummary = {
      repositories: 0,
      checked: 0,
      updated: 0,
      closed: 0,
      relabeled: 0,
      created: 0,
      failed: 0,
      errors: [],
    };
    const recordFailure = (repository: ReconcileRepository, error: unknown, issueNumber?: number) => {
      summary.failed += 1;
      if (summary.errors.length < RECONCILE_ERROR_SAMPLE_LIMIT) {
        summary.errors.push({
          repository: repository.fullName,
          ...(issueNumber === undefined ? {} : { issueNumber }),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };

    // A failed selection read skips discovery only; the cards already filed still reconcile.
    const anyProjectSelects = async (repository: ReconcileRepository, projects: readonly { orgId: string }[]) => {
      try {
        const selected = await Promise.all(
          projects.map(project => githubIssueIntakeSelected(options.intake, project.orgId, repository.fullName)),
        );
        return selected.includes(true);
      } catch (error) {
        recordFailure(repository, error);
        return false;
      }
    };

    for (const repository of repositories) {
      summary.repositories += 1;
      const authorTrust = sweepTrustLookup(options.github, repository);

      try {
        const projects = await options.sourceControl.projectRepositories.listByExternalRepository({
          installationExternalId: String(repository.installationId),
          repositoryExternalId: String(repository.id),
        });
        if (projects.length === 0) continue;

        // Collect issue cards: number -> items (skip terminal stages)
        const itemsByNumber = new Map<number, import('../../storage/domains/work-items/base.js').Card[]>();
        // Every issue with any card, terminal included: a finished card must
        // not be re-minted by missed-open discovery.
        const carded = new Set<number>();

        for (const project of projects) {
          await rules.loadBoards(project);
          const items = await options.storage.listShared({
            orgId: project.orgId,
            factoryProjectId: project.factoryProjectId,
          });
          for (const item of items) {
            const issueNumber = reconcilableIssueNumber(item, repository);
            if (!issueNumber) continue;
            carded.add(issueNumber);
            if (workItemPhaseSemantics(toBoardSource(options.boards).forProject(item), item)?.kind === 'terminal')
              continue;
            let list = itemsByNumber.get(issueNumber);
            if (!list) {
              list = [];
              itemsByNumber.set(issueNumber, list);
            }
            list.push(item);
          }
        }

        // Missed-open discovery: an `opened` delivery that never reached the
        // ingress leaves no card for the sweeps above to repair. Only issues
        // filed after the repository was linked are replayed, so linking a
        // repository never backfills its existing backlog.
        if (listOpenIssues && (await anyProjectSelects(repository, projects))) {
          const linkedAt = Math.min(...projects.map(project => project.projectRepository.createdAt.getTime()));
          const openIssues = await listOpenIssues({
            installationId: repository.installationId,
            repository: repository.fullName,
          });
          // A finished card may still be only in the legacy table; copy it so it counts.
          const uncarded = openIssues.filter(issue => !carded.has(issue.number));
          if (!intake && uncarded.length && options.storage.legacyBackfillPending) {
            for (const project of projects) {
              await options.storage.copyLegacyCards({
                orgId: project.orgId,
                factoryProjectId: project.factoryProjectId,
                sources: uncarded.flatMap(issue => githubItemSources(repository.id, 'issue', issue.number)),
              });
              const items = await options.storage.listShared({
                orgId: project.orgId,
                factoryProjectId: project.factoryProjectId,
              });
              for (const item of items) {
                const issueNumber = reconcilableIssueNumber(item, repository);
                if (issueNumber) carded.add(issueNumber);
              }
            }
          }
          for (const issue of openIssues) {
            if (carded.has(issue.number)) continue;
            const createdAt = issue.createdAt ? Date.parse(issue.createdAt) : Number.NaN;
            if (!Number.isFinite(createdAt) || createdAt < linkedAt) continue;
            try {
              const arrival = reconciledIssueOpenedEvent(repository, issue.number, issue);
              await check?.();
              const result = intake
                ? await intake.accept(arrival, true, undefined, 'issues')
                : await rules.ingest(arrival);
              if (result.status === 'committed') summary.created += 1;
            } catch (error) {
              recordFailure(repository, error, issue.number);
            }
          }
        }

        // Fetch and reconcile each unique issue
        for (const [issueNumber, items] of itemsByNumber) {
          try {
            const state = await fetchIssue({
              installationId: repository.installationId,
              repository: repository.fullName,
              number: issueNumber,
            });
            if (!state) continue; // missing or PR-backed
            summary.checked += 1;

            if (intake) {
              const closed = state.state === 'closed';
              const trusted = !closed && state.author
                ? await authorTrust(state.author).catch(error => {
                    recordFailure(repository, error, issueNumber);
                    return undefined;
                  })
                : undefined;
              if (!closed && !items.some(item => issueMetadata(item, repository.id, issueNumber, state, trusted)))
                continue;
              const observation =
                state.state === 'closed'
                  ? reconciledIssueClosedEvent(repository, issueNumber, state)
                  : reconciledIssueRelabeledEvent(repository, issueNumber, state);
              await check?.();
              await intake.accept(
                {
                  ...observation,
                  deliveryId: `${observation.deliveryId}:${closed && state.updatedAt ? state.updatedAt : crypto.randomUUID()}`,
                },
                true,
                undefined,
                'issues',
              );
              if (closed) summary.closed++;
              else {
                summary.updated++;
                if (
                  state.labels &&
                  items.some(
                    item =>
                      Array.isArray(item.workItem.metadata?.labels) &&
                      !sameStrings(item.workItem.labels, state.labels!),
                  )
                )
                  summary.relabeled++;
              }
              continue;
            }
            // Close detection: replay through rules ingress
            if (state.state === 'closed') {
              await rules.ingest(reconciledIssueClosedEvent(repository, issueNumber, state));
              summary.closed += 1;
              continue; // card transitions, skip metadata patch
            }

            // Re-stamped on every sweep so revoked write access reads untrusted
            // within one cycle; a failed lookup keeps the last stamp and retries.
            let authorTrusted: boolean | undefined;
            if (state.author !== undefined) {
              try {
                authorTrusted = await authorTrust(state.author);
              } catch (error) {
                recordFailure(repository, error, issueNumber);
              }
            }

            // Label drift decides where the card belongs, and the rule that owns
            // that decision has to run again — mirrored from the `labeled` /
            // `unlabeled` webhook, replayed here so a label Factory never saw a
            // delivery for still re-places the card. Replayed before the
            // metadata patch, so the ingress sees the drift it acts on.
            if (
              state.labels !== undefined &&
              items.some(
                item =>
                  Array.isArray(item.workItem.metadata?.labels) && !sameStrings(item.workItem.labels, state.labels),
              )
            ) {
              await rules.ingest(reconciledIssueRelabeledEvent(repository, issueNumber, state));
              summary.relabeled += 1;
            }

            for (const item of items) {
              const metadata = issueMetadata(item, repository.id, issueNumber, state, authorTrusted);
              if (!metadata) continue;
              await options.storage.syncCard({
                orgId: item.orgId,
                id: item.id,
                userId: 'factory-rule-dispatcher',
                patch: { metadata },
              });
              summary.updated += 1;
            }
          } catch (error) {
            recordFailure(repository, error, issueNumber);
          }
        }
      } catch (error) {
        recordFailure(repository, error);
      }
    }

    return summary;
  };
}

export function githubDiscovery(
  options: GithubRulesOptions,
  intake: GithubIntake,
  intervals: Record<string, number>,
  fetchPull: GithubPullRequestFetcher,
  listPulls: GithubOpenPullRequestLister,
  fetchIssue: GithubIssueFetcher,
  list: GithubOpenIssueLister,
  keptCards?: CardSource,
) {
  const links = options.sourceControl.projectRepositories;
  const keys = new Map<string, { installationExternalId: string; repositoryExternalId: string }>();
  async function targets() {
    const configured = await links.listConfiguredExternalKeys();
    keys.clear();
    for (const key of configured) {
      const id = createHash('sha256')
        .update(JSON.stringify([key.installationExternalId, key.repositoryExternalId]))
        .digest('hex');
      keys.set(id, key);
    }
    return [...keys.keys()];
  }
  return {
    intervals,
    started(operation: string) {
      recordSweepWorkerStarted('github', operation);
    },
    completed(operation: string, ok: boolean) {
      recordReconcileSweep('github', operation, { ok, replayed: 0 });
    },
    targets,
    async scan(operation: string, id: string, check: () => Promise<void>, runId: string = crypto.randomUUID()) {
      if (!intervals[operation]) return;
      if (!keys.has(id)) await targets();
      const key = keys.get(id);
      if (!key) return;
      const installationId = Number(key.installationExternalId),
        repositoryId = Number(key.repositoryExternalId);
      if (!Number.isSafeInteger(installationId) || !Number.isSafeInteger(repositoryId)) return;
      const projects = await links.listByExternalRepository(key);
      const [project] = projects;
      if (!project) return;
      const repository = await options.sourceControl.repositories.get({
        orgId: project.orgId,
        id: project.projectRepository.repositoryId,
      });
      if (!repository?.slug || repository.externalId !== key.repositoryExternalId) return;
      const fullName = options.github.intakeRepositoryName
        ? await options.github.intakeRepositoryName(installationId, repositoryId)
        : repository.slug;
      if (!fullName) return;
      const target = { id: repositoryId, installationId, fullName, projects };
      const reconcile =
        operation === 'issues'
          ? createGithubIssueReconciler(options, fetchIssue, list, intake, check)
          : operation === 'open'
            ? createGithubPullRequestDiscovery(options, listPulls, keptCards, async event => {
                await check();
                await intake.accept(event, true, undefined, 'open');
              })
            : createGithubPullRequestReconciler(options, fetchPull, async (event, state) => {
                await check();
                // Permission changes don't update a PR. Recheck open PRs once per scan.
                const version = state.state === 'open' ? runId : (state.updatedAt ?? runId);
                await intake.accept(
                  { ...event, deliveryId: `${event.deliveryId}:${version}` },
                  true,
                  undefined,
                  'merge_close',
                );
              });
      const result = await reconcile([target]);
      if (result.failed) throw Error('GitHub discovery failed');
    },
  };
}
