import { truncateDescription } from '../dependabot/sync.js';
import type { ReconcileRepository } from '../github/rules.js';
import { securityAdvisoryLabels } from './rules.js';
import type { SecurityAdvisoryIngress, SecurityAdvisoryRulesIngress } from './rules.js';

export const DEFAULT_SECURITY_ADVISORY_SYNC_INTERVAL_MS = 15 * 60_000;

export const SECURITY_ADVISORY_STATES = ['triage', 'draft', 'published', 'closed'] as const;
export type SecurityAdvisoryState = (typeof SECURITY_ADVISORY_STATES)[number];

/** The subset of GitHub's repository security advisory payload Factory reads. */
export interface GithubSecurityAdvisory {
  ghsa_id: string;
  cve_id?: string | null;
  html_url?: string;
  summary: string;
  description?: string | null;
  severity?: string | null;
  state: string;
  author?: { login?: string } | null;
  created_at?: string | null;
  updated_at?: string | null;
  vulnerabilities?: ReadonlyArray<{
    package?: { name?: string | null; ecosystem?: string } | null;
    vulnerable_version_range?: string | null;
    patched_versions?: string | null;
  }> | null;
}

/** Lists every advisory a repository has in one state. Throws when they can't be read. */
export type SecurityAdvisoryLister = (input: {
  installationId: number;
  repository: string;
  state: SecurityAdvisoryState;
}) => Promise<GithubSecurityAdvisory[]>;

export interface SecurityAdvisorySyncSummary {
  repositories: number;
  advisories: number;
  failed: number;
  errors: Array<{ repository: string; error: string }>;
}

export type SecurityAdvisorySync = (targets: ReconcileRepository[]) => Promise<SecurityAdvisorySyncSummary>;

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low'];

function severityRank(severity: string | null): number {
  const rank = severity ? SEVERITY_ORDER.indexOf(severity) : -1;
  return rank === -1 ? SEVERITY_ORDER.length : rank;
}

function advisoryDescription(advisory: GithubSecurityAdvisory): string {
  const facts = [
    ...(advisory.vulnerabilities ?? []).flatMap(({ package: pkg, vulnerable_version_range, patched_versions }) =>
      pkg?.name
        ? [
            `**Package:** \`${pkg.name}\`${vulnerable_version_range ? `, vulnerable \`${vulnerable_version_range}\`` : ''}${patched_versions ? `, patched \`${patched_versions}\`` : ''}`,
          ]
        : [],
    ),
    ...(advisory.severity ? [`**Reported severity:** ${advisory.severity}`] : []),
    `**Advisory:** ${[advisory.ghsa_id, advisory.cve_id].filter(Boolean).join(', ')}`,
  ];
  return truncateDescription(
    [facts.map(fact => `- ${fact}`).join('\n'), advisory.description?.trim()].filter(Boolean).join('\n\n'),
  );
}

export function toSecurityAdvisoryIngress(
  repository: string,
  advisory: GithubSecurityAdvisory,
): SecurityAdvisoryIngress {
  const severity = advisory.severity ?? null;
  const createdAt = advisory.created_at ?? new Date(0).toISOString();
  return {
    id: `${repository}#${advisory.ghsa_id}`,
    ghsaId: advisory.ghsa_id,
    repository,
    title: advisory.summary,
    url: advisory.html_url ?? `https://github.com/${repository}/security/advisories/${advisory.ghsa_id}`,
    state: advisory.state,
    severity,
    packageNames: [
      ...new Set((advisory.vulnerabilities ?? []).flatMap(entry => (entry.package?.name ? [entry.package.name] : []))),
    ],
    cveId: advisory.cve_id ?? null,
    author: advisory.author?.login ?? null,
    description: advisoryDescription(advisory),
    labels: securityAdvisoryLabels(severity),
    createdAt,
    updatedAt: advisory.updated_at ?? createdAt,
  };
}

/**
 * Reads each linked repository's security advisories, most severe first, and hands them to every
 * Factory project that opted in. A repository whose advisories can't be read is counted as failed
 * and skipped; the rest of the sweep carries on.
 */
export function createSecurityAdvisorySync(options: {
  listAdvisories: SecurityAdvisoryLister;
  listProjects: (input: {
    installationExternalId: string;
    repositoryExternalId: string;
  }) => Promise<ReadonlyArray<{ orgId: string; factoryProjectId: string }>>;
  /** Opt-in gate: whether the org chose to sync security advisories for this repository. */
  repositoryEnabled: (input: { orgId: string; repository: string }) => Promise<boolean>;
  ingest: (input: SecurityAdvisoryRulesIngress) => Promise<unknown>;
  userId: string;
}): SecurityAdvisorySync {
  return async targets => {
    const summary: SecurityAdvisorySyncSummary = { repositories: 0, advisories: 0, failed: 0, errors: [] };
    const report = (repository: string, error: unknown) =>
      summary.errors.push({ repository, error: error instanceof Error ? error.message : String(error) });
    for (const target of targets) {
      try {
        const linked = await options.listProjects({
          installationExternalId: String(target.installationId),
          repositoryExternalId: String(target.id),
        });
        const projects = [];
        for (const project of linked) {
          if (await options.repositoryEnabled({ orgId: project.orgId, repository: target.fullName })) {
            projects.push(project);
          }
        }
        if (projects.length === 0) continue;
        const listed = await Promise.all(
          SECURITY_ADVISORY_STATES.map(state =>
            options.listAdvisories({ installationId: target.installationId, repository: target.fullName, state }),
          ),
        );
        const advisories = listed
          .flat()
          .map(advisory => toSecurityAdvisoryIngress(target.fullName, advisory))
          .sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
        // One project's failed ingest is reported without starving the others linked to the repo.
        for (const project of projects) {
          try {
            await options.ingest({
              orgId: project.orgId,
              userId: options.userId,
              factoryProjectId: project.factoryProjectId,
              advisories,
            });
          } catch (error) {
            report(target.fullName, error);
          }
        }
        summary.repositories += 1;
        summary.advisories += advisories.length;
      } catch (error) {
        summary.failed += 1;
        report(target.fullName, error);
      }
    }
    return summary;
  };
}
