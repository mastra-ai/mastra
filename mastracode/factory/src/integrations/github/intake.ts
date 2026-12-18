import { createHash } from 'node:crypto';
import { z } from 'zod';
import { workItemPhaseSemantics } from '../../boards/index.js';
import { toBoardSource } from '../../boards/project-boards.js';
import type { IntakeDeliveries } from '../../storage/domains/intake/deliveries.js';
import type { ExternalRepositoryProjectTarget } from '../../storage/domains/source-control/base.js';
import { closingIssueNumbers } from '../closing-references.js';
import type { IntakeEvent } from '../intake-event.js';
import type { IntakeOutcome } from '../intake-workflow.js';
import {
  GithubRules,
  githubItemSources,
  issueMetadata,
  reconcilableIssueNumber,
  reconcilablePullRequestNumber,
  repairPullRequest,
  sameStrings,
  sweepTrustLookup,
} from './rules.js';
import type {
  GithubIssueFetcher,
  GithubPullRequestFetcher,
  GithubRulesOptions,
  ReconcileIssueState,
  ReconcilePullRequestState,
} from './rules.js';
import type { ParsedGithubWebhook } from './webhook.js';

const id = z.number().int().positive();
const user = z.object({ login: z.string().min(1), type: z.string().optional() });
const sourceItem = z.object({
  number: id,
  pull_request: z.never().optional(),
  title: z.string().optional(),
  html_url: z.string().optional(),
  user: user.optional(),
  state: z.enum(['open', 'closed']).optional(),
  state_reason: z.string().nullish(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  labels: z.array(z.union([z.string(), z.object({ name: z.string() })])).optional(),
  assignees: z.array(user).optional(),
});
const pull = sourceItem.extend({
  body: z.string().nullish(),
  merged: z.boolean().default(false),
  draft: z.boolean().default(false),
  head: z
    .object({ ref: z.string().optional(), sha: z.string().optional(), repo: z.object({ id }).nullish() })
    .optional(),
  base: z.object({ ref: z.string().optional() }).optional(),
  requested_reviewers: z.array(user).optional(),
});
const payload = z.object({
  action: z.enum([
    'opened',
    'reopened',
    'closed',
    'edited',
    'assigned',
    'unassigned',
    'labeled',
    'unlabeled',
    'synchronize',
    'review_requested',
  ]),
  installation: z.object({ id }),
  repository: z.object({ id, full_name: z.string().optional() }),
  sender: user,
  changes: z.object({ title: z.object({}).optional(), body: z.object({}).optional() }).optional(),
  label: z.object({ name: z.string() }).nullish(),
  assignee: user.nullish(),
  requested_reviewer: user.nullish(),
  issue: sourceItem.optional(),
  pull_request: pull.optional(),
});

function target({ orgId, factoryProjectId, projectRepository }: ExternalRepositoryProjectTarget) {
  return {
    orgId,
    projectId: factoryProjectId,
    linkId: projectRepository.id,
    connectionId: projectRepository.connectionId,
  };
}

export class GithubIntake {
  constructor(
    private readonly options: GithubRulesOptions,
    private readonly deliveries: IntakeDeliveries,
    private readonly fetchIssue: GithubIssueFetcher,
    private readonly fetchPullRequest?: GithubPullRequestFetcher,
  ) {}

  async accept(
    parsed: ParsedGithubWebhook,
    snapshot = false,
    scope?: { orgId: string; linkId: string; importId?: string } | { orgIds?: readonly string[] },
    reconciliation?: IntakeEvent['reconciliation'],
  ) {
    const result = payload.safeParse(parsed.payload);
    if (!result.success) return { status: 'ignored' as const };
    const { installation, repository, action, sender, changes } = result.data;
    const pr = parsed.event === 'pull_request' ? result.data.pull_request : undefined;
    const issue = parsed.event === 'issues' ? result.data.issue : pr;
    if (!issue) return { status: 'ignored' as const };
    const installationId = String(installation.id),
      sourceId = String(repository.id);
    const projects = await this.options.sourceControl.projectRepositories.listByExternalRepository({
      installationExternalId: installationId,
      repositoryExternalId: sourceId,
    });
    if (!projects.length) return { status: 'ignored' as const };
    const byOrg = new Map<string, IntakeEvent['targets']>();
    const link = scope && 'linkId' in scope ? scope : undefined;
    const orgIds = scope && 'orgIds' in scope ? scope.orgIds : undefined;
    for (const project of projects) {
      if (orgIds && !orgIds.includes(project.orgId)) continue;
      if (link && (project.orgId !== link.orgId || project.projectRepository.id !== link.linkId)) continue;
      const links = byOrg.get(project.orgId) ?? [];
      links.push(target(project));
      byOrg.set(project.orgId, links);
    }
    if (!byOrg.size) return { status: 'ignored' as const };
    for (const targets of byOrg.values())
      await this.deliveries.accept({
        integrationId: 'github',
        kind: pr ? 'pull-request' : 'issue',
        pullRequest: pr
          ? {
              tracked: reconciliation === 'merge_close',
              draft: pr.draft,
              merged: pr.merged,
              headBranch: pr.head?.ref ?? '',
              headSha: pr.head?.sha,
              baseBranch: pr.base?.ref ?? '',
              headRepositoryId: pr.head?.repo === null ? null : pr.head?.repo?.id,
              requestedReviewers: pr.requested_reviewers?.map(user => user.login) ?? [],
              closingIssues: closingIssueNumbers(pr.body, {
                provider: 'github',
                repository: repository.full_name ?? '',
              }),
            }
          : undefined,
        installationId,
        sourceId,
        externalId: String(issue.number),
        reconciliation,
        deliveryId: link?.importId
          ? `import:${link.importId}:${sourceId}:${pr ? 'pr' : 'issue'}:${issue.number}:${issue.updated_at ?? createHash('sha256').update(JSON.stringify(issue)).digest('hex')}`
          : parsed.deliveryId,
        targets,
        revision: issue.updated_at,
        item: {
          title: issue.title,
          url: issue.html_url,
          author: issue.user?.login ?? (snapshot ? sender.login : undefined),
          createdAt: issue.created_at,
          state: issue.state,
          stateReason: issue.state_reason ?? undefined,
          labels: issue.labels?.map(l => (typeof l === 'string' ? l : l.name)),
          assignees: issue.assignees?.map(a => a.login),
        },
        change: snapshot
          ? undefined
          : {
              action,
              actor: sender,
              label: result.data.label?.name,
              assignee: result.data.assignee?.login,
              reviewer: result.data.requested_reviewer?.login,
              titleChanged: !!changes?.title,
              bodyChanged: !!changes?.body,
            },
      });
    return { status: 'accepted' as const };
  }

  async evaluate(event: IntakeEvent, previous: number | null) {
    const projects = await this.options.sourceControl.projectRepositories.listByExternalRepository({
      installationExternalId: event.installationId,
      repositoryExternalId: event.sourceId,
    });
    const rules = new GithubRules(this.options);
    const number = Number(event.externalId),
      installationId = Number(event.installationId);
    let revision = event.revision ? Date.parse(event.revision) : null;
    let status: IntakeOutcome = 'ignored';
    const links = new Set(event.targets.map(t => JSON.stringify(targetKey(t))));
    let item = event.item;
    let pr = event.pullRequest;
    let currentOpening: ReconcileIssueState | undefined;
    let fetched = false;
    let livePull: ReconcilePullRequestState | undefined;
    for (const project of projects) {
      if (!links.has(JSON.stringify(targetKey(target(project))))) continue;
      const repo = await this.options.sourceControl.repositories.get({
        orgId: project.orgId,
        id: project.projectRepository.repositoryId,
      });
      if (!repo || repo.externalId !== event.sourceId) continue;

      const slug = this.options.github.intakeRepositoryName
        ? await this.options.github.intakeRepositoryName(installationId, Number(event.sourceId))
        : repo.slug;
      if (!slug) continue;
      const { change } = event;
      if (pr && !fetched && (!change || revision === null || previous === null || previous === revision)) {
        fetched = true;
        const live = await this.fetchPullRequest?.({ installationId, repository: slug, number });
        if (!live) throw Error('Pull request unavailable');
        const liveRevision = live.updatedAt ? Date.parse(live.updatedAt) : null;
        if (
          (liveRevision !== null && previous !== null && liveRevision < previous) ||
          (change &&
            ((item.state && live.state !== item.state) ||
              live.merged !== pr.merged ||
              (pr.headSha && live.headSha && pr.headSha !== live.headSha && change.action === 'synchronize')))
        )
          return { status: 'stale' as const, revision: previous };
        if (!change) {
          item = live;
          livePull = live;
          pr = { ...pr, ...live, requestedReviewers: live.requestedReviewers ?? pr.requestedReviewers };
          revision = liveRevision ?? previous;
        }
      }
      if (!pr && !fetched && (revision === null || revision === previous || previous === null)) {
        fetched = true;
        const live = await this.fetchIssue({ installationId, repository: slug, number });
        if (live === null) return { status: 'ignored' as const, revision: previous };
        if (!live) throw Error('Issue unavailable');
        const liveRevision = live.updatedAt ? Date.parse(live.updatedAt) : null;
        // Opening is an edge, not a snapshot. An edit before the first drain must
        // neither erase that edge nor lend the opener's identity to the edit.
        if (
          change?.action === 'opened' &&
          previous === null &&
          live.state === 'open' &&
          (revision === null || liveRevision === null || liveRevision >= revision)
        ) {
          if (revision === null || liveRevision !== revision) currentOpening = live;
        } else {
          if (
            change &&
            ((item.state && live.state !== item.state) ||
              (revision !== null && liveRevision !== null && liveRevision !== revision))
          )
            return { status: 'stale' as const, revision: previous };
          if (!change) item = live;
          revision = liveRevision ?? previous;
          if (previous !== null && revision !== null && revision < previous)
            return { status: 'stale' as const, revision: previous };
        }
      }
      const repository = { id: Number(event.sourceId), fullName: slug, installationId };
      let patch: (() => Promise<unknown>) | undefined;
      if (!pr && !change) {
        await rules.loadBoards(project);
        const sources = githubItemSources(repository.id, 'issue', number);
        const scope = { orgId: project.orgId, factoryProjectId: project.factoryProjectId };
        await this.options.storage.copyLegacyCards({ ...scope, sources });
        const cards = await Promise.all(
          sources.map(source => this.options.storage.getByProjectSource({ ...scope, source })),
        );
        const card = cards.find(c => c && reconcilableIssueNumber(c, repository) === number);
        if (!card && (cards.some(Boolean) || item.state === 'closed')) continue;
        if (card) {
          if (workItemPhaseSemantics(toBoardSource(this.options.boards).forProject(card), card)?.kind === 'terminal')
            continue;
          if (item.state !== 'closed') {
            const trusted = item.author
              ? await sweepTrustLookup(this.options.github, repository)(item.author).catch(() => undefined)
              : undefined;
            const metadata = issueMetadata(card, repository.id, number, item, trusted);
            if (!metadata) continue;
            patch = () =>
              this.options.storage.syncCard({
                orgId: card.orgId,
                id: card.id,
                userId: 'factory-rule-dispatcher',
                patch: { metadata },
              });
            if (
              !item.labels ||
              !Array.isArray(card.workItem.metadata?.labels) ||
              sameStrings(card.workItem.labels, item.labels)
            ) {
              await patch();
              status = 'committed';
              continue;
            }
          }
        }
      }
      const action = change?.action ?? (item.state === 'closed' ? 'closed' : 'opened');
      const parsed: ParsedGithubWebhook = {
        event: pr ? 'pull_request' : 'issues',
        deliveryId: event.deliveryId,
        payload: {
          action,
          installation: { id: installationId },
          repository: { id: repo.externalId, full_name: slug },
          sender: change?.actor ?? {
            login: action === 'opened' && !patch ? (item.author ?? '__unknown__') : '__unknown__',
          },
          changes: { ...(change?.bodyChanged ? { body: {} } : {}), ...(change?.titleChanged ? { title: {} } : {}) },
          label: change?.label ? { name: change.label } : undefined,
          assignee: change?.assignee ? { login: change.assignee } : undefined,
          requested_reviewer: change?.reviewer ? { login: change.reviewer } : undefined,
          [pr ? 'pull_request' : 'issue']: {
            ...(pr && {
              draft: pr.draft,
              merged: pr.merged,
              head: {
                ref: pr.headBranch,
                sha: pr.headSha,
                ...(pr.headRepositoryId !== undefined && {
                  repo: pr.headRepositoryId === null ? null : { id: pr.headRepositoryId },
                }),
              },
              base: { ref: pr.baseBranch },
              requested_reviewers: pr.requestedReviewers.map(login => ({ login })),
              body: pr.closingIssues.map(n => `Closes #${n}`).join('\n'),
            }),
            number,
            title: item.title,
            html_url: item.url,
            state: item.state,
            state_reason: item.stateReason,
            created_at: item.createdAt,
            updated_at: revision === null ? undefined : new Date(revision).toISOString(),
            user: item.author ? { login: item.author } : undefined,
            labels: item.labels,
            assignees: item.assignees?.map(login => ({ login })),
          },
        },
      };
      const ingest = () =>
        rules.ingestObservation(
          parsed,
          project,
          Number(event.sourceId),
          slug,
          installationId,
          !change,
          currentOpening,
        );
      if (pr?.tracked && livePull && !change) {
        await rules.loadBoards(project);
        const scope = { orgId: project.orgId, factoryProjectId: project.factoryProjectId };
        const sources = githubItemSources(repository.id, 'pull-request', number);
        await this.options.storage.copyLegacyCards({ ...scope, sources });
        const candidates = await Promise.all(
          sources.map(source => this.options.storage.getByProjectSource({ ...scope, source })),
        );
        const cards = candidates
          .filter(c => c !== null && c !== undefined)
          .filter(c => reconcilablePullRequestNumber(c, repository) === number);
        let repaired: IntakeOutcome = 'ignored';
        await repairPullRequest(
          this.options,
          repository,
          number,
          livePull,
          cards,
          sweepTrustLookup(this.options.github, repository),
          () => {
            throw Error('PR repair failed');
          },
          async () => {
            const result = await ingest();
            repaired = result.status;
            return result;
          },
          project.orgId,
        );
        if (status !== 'committed') status = repaired;
        continue;
      }
      const result = await ingest();
      await patch?.();
      if (status !== 'committed' && (status === 'ignored' || result.status === 'committed')) status = result.status;
    }
    return { status, revision };
  }
}

function targetKey(t: IntakeEvent['targets'][number]) {
  return [t.orgId, t.projectId, t.linkId, t.connectionId];
}
