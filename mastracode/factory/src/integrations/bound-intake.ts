import { createHash } from 'node:crypto';
import type { IntakeDeliveries } from '../storage/domains/intake/deliveries.js';
import type { IntegrationContext } from './base.js';
import type { DiscoverySource } from './intake-discovery-workflow.js';
import type { IntakeDiscoveryOptions } from './intake-discovery.js';
import { withIntakeDiscovery } from './intake-discovery.js';
import type { IntakeEvent } from './intake-event.js';
import type { IntakeEvaluator, IntakeOutcome } from './intake-workflow.js';
import type { IssueReconciler } from './issue-reconciler.js';
import { storageCards } from './kept-cards.js';
import type { CardSource } from './kept-cards.js';

export function boundIntake<T extends { id: string; updatedAt: string; sourceId?: string | null }>(
  integration: 'jira' | 'incidentio',
  context: IntegrationContext,
  deliveries: IntakeDeliveries,
  interval: number,
  options: {
    listing: IntakeDiscoveryOptions<T>;
    repair: (cards: CardSource, acceptRevision: (updatedAt: string) => boolean) => IssueReconciler | undefined;
    observation: (issue: T, sourceId: string) => Pick<IntakeEvent, 'jira' | 'incidentio'>;
    apply: (event: IntakeEvent, selectedIds: string[]) => Promise<IntakeOutcome>;
  },
) {
  if (!context.runtime) return;
  const { projects, intake } = context.storage;
  const { workItems, keptCards } = context.runtime;
  const cards = keptCards ?? storageCards({ projects, workItems });
  const key = (id: string) => createHash('sha256').update(id).digest('hex');
  const source: DiscoverySource = {
    integration: integration,
    intervals: { issues: interval },
    targets: async () => (await projects.listAll()).map(p => key(p.id)),
    async scan(_, id, check, runId) {
      const project = (await projects.listAll()).find(p => key(p.id) === id);
      if (!project) return;
      const { orgId, id: projectId } = project;
      for (const card of await cards.cards({ orgId, factoryProjectId: projectId })) {
        const external = card.externalSource;
        if (external?.integrationId !== integration || external.type !== 'issue') continue;
        await check();
        await deliveries.accept({
          integrationId: integration,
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
          ...options.listing,
          projects: { listAll: async () => [project] },
          ingest: async ({ issues }) => {
            for (const issue of issues) {
              const { sourceId } = issue;
              if (!sourceId) continue;
              const binding = await intake.getBinding({
                orgId,
                integrationId: integration,
                factoryProjectId: projectId,
                sourceId,
              });
              if (!binding) continue;
              await check();
              const revision = new Date(issue.updatedAt).toISOString();
              await deliveries.accept({
                integrationId: integration,
                kind: 'issue',
                installationId: orgId,
                sourceId: projectId,
                externalId: issue.id,
                deliveryId: `list:${issue.id}:${revision}`,
                revision,
                item: {},
                ...options.observation(issue, sourceId),
                targets: [{ orgId, projectId, linkId: binding.createdAt.toISOString(), connectionId: sourceId }],
              });
            }
          },
        },
      );
      if ((await discover()).failed) throw Error('Bound issue listing failed');
    },
    backlog: async () => {
      throw Error('Unsupported Bound issue backlog');
    },
  };
  const evaluate: IntakeEvaluator = async (event, previous) => {
    const { orgId, projectId, linkId, connectionId } = event.targets[0]!;
    const project = await projects.get({ orgId, id: projectId });
    const missing = { status: 'missing' as const, revision: previous, rediscover: true };
    if (!project) return missing;
    if (event.trackedCardId) {
      const card = await workItems.get({ orgId, id: linkId });
      if (
        !card ||
        card.factoryProjectId !== projectId ||
        card.externalSource?.integrationId !== integration ||
        card.externalSource.type !== 'issue' ||
        card.externalSource.externalId !== event.externalId
      )
        return missing;
      let revision = previous;
      const repair = options.repair({ projects: async () => [project], cards: async () => [card] }, updatedAt => {
        const observed = Date.parse(updatedAt);
        if (!Number.isFinite(observed)) throw Error('Invalid repair revision');
        if (previous !== null && observed < previous) return false;
        revision = observed;
        return true;
      });
      const result = await repair?.();
      if (!result || result.failed) throw Error('Bound issue refresh failed');
      return { status: result.updated || result.closed ? 'committed' : 'ignored', revision };
    }
    const issue = event[integration];
    const config = (await intake.getConfig({ orgId, integrationIds: [integration] }))[integration];
    if (!issue || !config?.enabled || issue.sourceId !== connectionId) return missing;
    const binding = await intake.getBinding({
      orgId,
      integrationId: integration,
      factoryProjectId: projectId,
      sourceId: connectionId,
    });
    if (binding?.createdAt.toISOString() !== linkId) return missing;
    const status = await options.apply(event, config.sourceIds ?? []);
    return status === 'missing' ? missing : { status, revision: Date.parse(issue.updatedAt) };
  };
  return { source, evaluate };
}
