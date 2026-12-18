import { createHash } from 'node:crypto';
import type { IntakeDeliveries } from '../../storage/domains/intake/deliveries.js';
import type { IntegrationContext } from '../base.js';
import type { DiscoverySource } from '../intake-discovery-workflow.js';
import type { IntakeEvaluator } from '../intake-workflow.js';
import { DEFAULT_ISSUE_RECONCILE_INTERVAL_MS } from '../issue-reconcile-worker.js';
import { storageCards } from '../kept-cards.js';
import { connectionOwner, workspaceUrlKey } from '../platform/linear/connect-events.js';
import type { PlatformLinearIntegration } from '../platform/linear/integration.js';
import { createLinearIntakeDiscovery } from './intake-discovery.js';
import type { LinearIntegration } from './integration.js';
import { linearCardReconciler } from './issue-reconciler.js';
import { linearIssueReconciliationInterval } from './reconciliation-config.js';
import type { LinearIssueIngress } from './rules.js';

export function linearIntake(
  linear: LinearIntegration | PlatformLinearIntegration,
  ctx: IntegrationContext,
  deliveries: IntakeDeliveries,
) {
  const runtime = ctx.runtime;
  const adapter = linearCardReconciler(linear, ctx);
  if (!runtime || !adapter) return;
  const { projects, intake } = ctx.storage;
  const cards = runtime.keptCards ?? storageCards({ projects, workItems: runtime.workItems });
  const key = (id: string) => createHash('sha256').update(id).digest('hex');
  const accept = async (
    issue: LinearIssueIngress,
    orgId: string,
    projectId: string,
    connectionId: string,
    linkId: string,
    deliveryId: string,
    workspace?: string,
  ) => {
    const sourceId = workspace ?? issue.sourceId;
    if (!sourceId) return;
    await deliveries.accept({
      integrationId: 'linear',
      installationId: connectionId,
      sourceId,
      kind: 'issue',
      externalId: issue.id,
      deliveryId,
      targets: [{ orgId, projectId, connectionId, linkId }],
      revision: new Date(issue.updatedAt).toISOString(),
      item: {},
      linear: { ...issue, connect: !!workspace },
    });
  };
  if ('migration' in linear)
    linear.acceptIssue = (issue, s) =>
      accept(issue, s.orgId, s.projectId, s.connectionId, s.cardId, s.deliveryId, s.workspace);
  const source: DiscoverySource = {
    integration: 'linear',
    intervals: {
      issues:
        'reconcileIntervalMs' in linear
          ? linear.reconcileIntervalMs
          : (linearIssueReconciliationInterval() ?? DEFAULT_ISSUE_RECONCILE_INTERVAL_MS),
    },
    targets: async () => (await projects.listAll()).map(p => key(p.id)),
    async scan(_, id, check, runId) {
      const project = (await projects.listAll()).find(p => key(p.id) === id);
      if (!project) return;
      const { orgId, id: projectId } = project;
      for (const card of await cards.cards({ orgId, factoryProjectId: projectId })) {
        const external = card.externalSource;
        if (external?.integrationId !== 'linear' || external.type !== 'issue') continue;
        const stable = card.workItem.metadata?.linearIssueId;
        await check();
        await deliveries.accept({
          integrationId: 'linear',
          kind: 'issue',
          installationId: orgId,
          sourceId: projectId,
          externalId: typeof stable === 'string' && stable ? stable : external.externalId,
          deliveryId: `repair:${runId}:${card.id}`,
          trackedCardId: card.id,
          item: {},
          targets: [{ orgId, projectId, linkId: card.id, connectionId: orgId }],
        });
      }
      const discover = createLinearIntakeDiscovery({
        linear,
        intake,
        projects: { listAll: async () => [project] },
        rules: {
          ingest: async ({ issues }) => {
            const connection = await linear.loadConnection(orgId);
            if (!connection) throw Error('Linear disconnected');
            for (const issue of issues) {
              if (!issue.sourceId) continue;
              const binding = await intake.getBinding({
                orgId,
                integrationId: 'linear',
                factoryProjectId: projectId,
                sourceId: issue.sourceId,
              });
              if (!binding) continue;
              await check();
              await accept(
                issue,
                orgId,
                projectId,
                connection.id,
                binding.createdAt.toISOString(),
                `list:${issue.id}:${issue.updatedAt}`,
              );
            }
            return { status: 'committed', ingested: issues.length };
          },
        },
      });
      if ((await discover()).failed) throw Error('Linear listing failed');
    },
    backlog: async () => {
      throw Error('Unsupported Linear backlog');
    },
  };
  const evaluate: IntakeEvaluator = async (event, previous) => {
    const { orgId, projectId, linkId, connectionId } = event.targets[0]!;
    const project = await projects.get({ orgId, id: projectId });
    const missing = {
      status: 'missing' as const,
      revision: previous,
      rediscover: !event.trackedCardId && !event.linear?.connect,
    };
    if (!project) return missing;
    const issue = event.linear;
    if (event.trackedCardId || issue?.connect) {
      const card = await runtime.workItems.get({ orgId, id: linkId });
      if (
        !card ||
        card.factoryProjectId !== projectId ||
        card.externalSource?.integrationId !== 'linear' ||
        card.externalSource.type !== 'issue'
      )
        return missing;
      const stable = card.workItem.metadata?.linearIssueId;
      if (typeof stable === 'string' && stable && stable !== event.externalId) return missing;
      if (!issue) {
        if (!stable && card.externalSource.externalId !== event.externalId) return missing;
        const repair = linearCardReconciler(linear, ctx, {
          projects: async () => [project],
          cards: async () => [card],
        });
        const result = await repair?.reconcile();
        if (!result || result.failed) throw Error('Linear refresh failed');
        return { status: result.updated || result.closed ? 'committed' : 'ignored', revision: previous };
      }
      if (!('migration' in linear)) return missing;
      const workspace = await linear.intake.connectionWorkspace(connectionId);
      if (!workspace || workspace.linearWorkspaceId !== event.sourceId) return missing;
      const owner = connectionOwner(workspace.resourceId, await projects.listAll());
      if (owner.kind === 'unknown_project' || (owner.kind === 'org' && owner.orgId !== orgId)) return missing;
      if (
        !stable &&
        (owner.kind !== 'org' ||
          card.externalSource.externalId !== `linear:${issue.identifier}` ||
          !workspaceUrlKey(issue.url) ||
          workspaceUrlKey(card.externalSource.url) !== workspaceUrlKey(issue.url))
      )
        return missing;
    } else {
      const config = (await intake.getConfig({ orgId, integrationIds: ['linear'] })).linear;
      if (!config?.enabled || !config.sourceIds?.includes(event.sourceId)) return missing;
      const binding = await intake.getBinding({
        orgId,
        integrationId: 'linear',
        factoryProjectId: projectId,
        sourceId: event.sourceId,
      });
      if (binding?.createdAt.toISOString() !== linkId || (await linear.loadConnection(orgId))?.id !== connectionId)
        return missing;
    }
    if (!issue) return missing;
    const { connect, ...facts } = issue;
    const result = await adapter.rules.evaluate({
      orgId,
      factoryProjectId: projectId,
      userId: connect ? 'linear-connect-events' : 'factory-rule-dispatcher',
      issues: [facts],
    });
    return { status: result.status, revision: Date.parse(issue.updatedAt) };
  };
  return { source, evaluate };
}
