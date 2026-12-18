import { createHash } from 'node:crypto';
import { workItemPhaseSemantics } from '../../boards/index.js';
import { toBoardSource } from '../../boards/project-boards.js';
import type { Intake, IntakeIssue } from '../../capabilities/intake.js';
import type { IntakeDeliveries } from '../../storage/domains/intake/deliveries.js';
import type { IntegrationContext } from '../base.js';
import type { DiscoverySource } from '../intake-discovery-workflow.js';
import { withIntakeDiscovery } from '../intake-discovery.js';
import type { IntakeEvaluator } from '../intake-workflow.js';
import { createIssueReconciler } from '../issue-reconciler.js';
import type { IssueReconciler } from '../issue-reconciler.js';
import { storageCards } from '../kept-cards.js';
import { scopeJiraSourcesToProject } from './binding-scope.js';
import type { JiraEventRules } from './default-rules.js';
import type { JiraIntakeScope } from './intake-jql.js';
import { JiraRules } from './rules.js';
import type { JiraIssueIngress } from './rules.js';

export type JiraIssueReconciler = IssueReconciler;

function issueToIngress(issueRef: string, issue: IntakeIssue): JiraIssueIngress {
  return {
    id: issueRef,
    identifier: issue.identifier,
    title: issue.title,
    url: issue.url,
    state: issue.state ?? '',
    stateType: issue.stateType ?? '',
    priorityLabel: issue.priority ?? '',
    assignee: issue.assignee ?? null,
    author: issue.author ?? null,
    project: issue.source ?? null,
    site: null,
    labels: [...(issue.labels ?? [])],
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
  };
}

/** One page of the site's active issues; `externalId` and `site` are set by the Platform integration only. */
type ListActiveIssues = (
  cursor: string | undefined,
  scopes: JiraIntakeScope[],
) => Promise<{ issues: Array<IntakeIssue & { externalId?: string; site?: string }>; nextCursor: string | null }>;

/**
 * One Jira sweep: refresh carded issues (metadata, closes), then list what
 * every project's board shows so issues nobody has carded yet get their card.
 * Jira sends Factory no events, so this is the only first-sight path.
 */
function jiraParts(
  jira: { intake: Intake; rules: JiraEventRules; listActiveIssues: ListActiveIssues },
  context: IntegrationContext,
  cards?: import('../kept-cards.js').CardSource,
) {
  if (!context.runtime || !jira.intake.resolveIntakeDispatch) return undefined;
  const boards = context.runtime.boards;

  const rules = new JiraRules({
    projects: context.storage.projects,
    storage: context.runtime.workItems,
    configVersion: context.runtime.configVersion,
    boards,
    jiraRules: jira.rules,
  });

  const reconcile = createIssueReconciler({
    integrationId: 'jira',
    intake: jira.intake,
    projects: context.storage.projects,
    storage: context.runtime.workItems,
    cards: cards ?? context.runtime.keptCards,
    isTerminal: item => workItemPhaseSemantics(toBoardSource(boards).forProject(item), item)?.kind === 'terminal',
    issueId: item => item.externalSource?.externalId,
    metadata: (item, issue) => ({
      identifier: issue.identifier,
      issueRef: item.externalSource?.externalId ?? issue.id,
      state: issue.state,
      stateType: issue.stateType,
      priority: issue.priority,
      project: issue.source,
      assignee: issue.assignee,
      assignees: issue.assignees ?? [],
      creator: issue.author,
      author: issue.author,
      labels: issue.labels ?? [],
      createdAt: issue.createdAt,
      updatedAt: issue.updatedAt,
    }),
    onClosed: async (item, issue, project) => {
      await rules.ingest({
        orgId: project.orgId,
        userId: 'factory-rule-dispatcher',
        factoryProjectId: project.id,
        issues: [issueToIngress(item.externalSource?.externalId ?? issue.id, issue)],
      });
    },
  });

  const listing: import('../intake-discovery.js').IntakeDiscoveryOptions<JiraIssueIngress> = {
    integrationId: 'jira',
    intake: context.storage.intake,
    projects: context.storage.projects,
    open: async (project, selectedIds) => {
      const { scopes } = await scopeJiraSourcesToProject({
        intake: context.storage.intake,
        orgId: project.orgId,
        factoryProjectId: project.id,
        selectedIds,
      });
      return scopes.map(scope => async (cursor: string | undefined) => {
        const page = await jira.listActiveIssues(cursor, [scope]);
        return {
          issues: page.issues.map(issue => ({
            ...issueToIngress(issue.externalId ?? issue.id, issue),
            site: issue.site ?? null,
            sourceId: issue.sourceId ?? scope.projectId,
          })),
          nextCursor: page.nextCursor,
        };
      });
    },
    ingest: input => rules.ingest(input),
  };
  return { listing, reconcile, rules };
}
export function attachJiraIssueReconciler(
  jira: Parameters<typeof jiraParts>[0],
  context: IntegrationContext,
): JiraIssueReconciler | undefined {
  const parts = jiraParts(jira, context);
  return parts && withIntakeDiscovery(parts.reconcile, parts.listing);
}

export function jiraIntake(
  jira: Parameters<typeof jiraParts>[0],
  context: IntegrationContext,
  deliveries: IntakeDeliveries,
  interval: number,
) {
  const parts = jiraParts(jira, context);
  if (!parts || !context.runtime) return;
  const { projects, intake } = context.storage;
  const { workItems, keptCards } = context.runtime;
  const cards = keptCards ?? storageCards({ projects, workItems });
  const key = (id: string) => createHash('sha256').update(id).digest('hex');
  const source: DiscoverySource = {
    integration: 'jira',
    intervals: { issues: interval },
    targets: async () => (await projects.listAll()).map(p => key(p.id)),
    async scan(_, id, check, runId) {
      const project = (await projects.listAll()).find(p => key(p.id) === id);
      if (!project) return;
      const { orgId, id: projectId } = project;
      for (const card of await cards.cards({ orgId, factoryProjectId: projectId })) {
        const external = card.externalSource;
        if (external?.integrationId !== 'jira' || external.type !== 'issue') continue;
        await check();
        await deliveries.accept({
          integrationId: 'jira',
          kind: 'issue',
          installationId: orgId,
          sourceId: projectId,
          externalId: external.externalId,
          deliveryId: `repair:${runId}:${card.id}`,
          trackedCardId: card.id,
          item: {},
          targets: [{ orgId, projectId, linkId: card.id, connectionId: orgId }],
        });
      }
      const discover = withIntakeDiscovery(
        async () => ({ projects: 1, checked: 0, updated: 0, closed: 0, missing: 0, failed: 0, errors: [] }),
        {
          ...parts.listing,
          projects: { listAll: async () => [project] },
          ingest: async ({ issues }) => {
            for (const issue of issues) {
              const { sourceId } = issue;
              if (!sourceId) continue;
              const binding = await intake.getBinding({
                orgId,
                integrationId: 'jira',
                factoryProjectId: projectId,
                sourceId,
              });
              if (!binding) continue;
              await check();
              const revision = new Date(issue.updatedAt).toISOString();
              await deliveries.accept({
                integrationId: 'jira',
                kind: 'issue',
                installationId: orgId,
                sourceId: projectId,
                externalId: issue.id,
                deliveryId: `list:${issue.id}:${revision}`,
                revision,
                item: {},
                jira: { ...issue, sourceId },
                targets: [{ orgId, projectId, linkId: binding.createdAt.toISOString(), connectionId: sourceId }],
              });
            }
          },
        },
      );
      if ((await discover()).failed) throw Error('Jira listing failed');
    },
    backlog: async () => {
      throw Error('Unsupported Jira backlog');
    },
  };
  const evaluate: IntakeEvaluator = async (event, previous) => {
    const { orgId, projectId, linkId, connectionId } = event.targets[0]!;
    const project = await projects.get({ orgId, id: projectId });
    const missing = { status: 'missing' as const, revision: previous };
    if (!project) return missing;
    if (event.trackedCardId) {
      const card = await workItems.get({ orgId, id: linkId });
      if (
        !card ||
        card.factoryProjectId !== projectId ||
        card.externalSource?.integrationId !== 'jira' ||
        card.externalSource.type !== 'issue' ||
        card.externalSource.externalId !== event.externalId
      )
        return missing;
      const repair = jiraParts(jira, context, { projects: async () => [project], cards: async () => [card] });
      const result = await repair?.reconcile();
      if (!result || result.failed) throw Error('Jira refresh failed');
      return { status: result.updated || result.closed ? 'committed' : 'ignored', revision: previous };
    }
    const issue = event.jira;
    const config = (await intake.getConfig({ orgId, integrationIds: ['jira'] })).jira;
    if (!issue || !config?.enabled || issue.sourceId !== connectionId) return missing;
    const binding = await intake.getBinding({
      orgId,
      integrationId: 'jira',
      factoryProjectId: projectId,
      sourceId: connectionId,
    });
    if (binding?.createdAt.toISOString() !== linkId) return missing;
    const scope = await scopeJiraSourcesToProject({
      intake,
      orgId,
      factoryProjectId: projectId,
      selectedIds: config.sourceIds ?? [],
    });
    if (!scope.takes(connectionId, issue.labels)) return missing;
    const result = await parts.rules.ingest({
      orgId,
      factoryProjectId: projectId,
      userId: 'factory-rule-dispatcher',
      issues: [issue],
    });
    return { status: result.status, revision: Date.parse(issue.updatedAt) };
  };
  return { source, evaluate };
}
