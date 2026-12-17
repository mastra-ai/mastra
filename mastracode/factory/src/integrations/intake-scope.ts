import { AsyncLocalStorage } from 'node:async_hooks';
import type { FactoryProject } from '../storage/domains/projects/base.js';
import type { Card } from '../storage/domains/work-items/base.js';
import type { IntegrationContext } from './base.js';
import type { IntakeSource } from './intake-sweep-workflow.js';
import type { IssueReconciler } from './issue-reconciler.js';

// Only entered by a durable target. Standalone callers and event handlers retain their normal scope.
const current = new AsyncLocalStorage<{
  projects?: FactoryProject[];
  operation: string;
  sourceId?: string;
  cardIds?: string[];
  check: () => Promise<void>;
}>();

// Shared board snapshots are immutable. Index each revision once, never a stale copy across edits.
const indexes = new WeakMap<readonly Card[], Map<string, Card>>();
export function sweepCards(cards: readonly Card[]) {
  const ids = current.getStore()?.cardIds;
  if (!ids) return cards;
  let index = indexes.get(cards);
  if (!index) {
    index = new Map(cards.map(card => [card.id, card]));
    indexes.set(cards, index);
  }
  return ids.map(id => index.get(id)).filter(card => card !== undefined);
}

export function sweepProjects(list: () => Promise<readonly FactoryProject[]>) {
  return current.getStore()?.projects ?? list();
}

export function sweepSourceIds(ids: string[]) {
  const scope = current.getStore();
  if (!scope) return ids;
  return ids.filter(id => id === scope.sourceId);
}

export function sweepDiscoveryKey() {
  const scope = current.getStore();
  const project = scope?.projects?.[0];
  return project ? JSON.stringify([project.orgId, project.id, scope.operation, scope.sourceId]) : 'standalone';
}

export function sweepOperation(operation: string) {
  return !current.getStore() || current.getStore()?.operation === operation;
}

export function inSweep() {
  return current.getStore() !== undefined;
}

export function checkSweep() {
  return current.getStore()?.check();
}

export function inRepositorySweep<T>(operation: string, check: () => Promise<void>, run: () => Promise<T>) {
  return current.run({ operation, check }, run);
}

export function issueSource(
  id: string,
  ctx: IntegrationContext,
  interval: number,
  reconcile: IssueReconciler,
): IntakeSource {
  const { projects, intake, sourceControl } = ctx.storage;
  return {
    intervals: { issues: interval },
    async discover({ due }) {
      if (!due.includes('issues')) return [];
      const all = await (ctx.runtime?.keptCards?.projects() ?? projects.listAll());
      if (id === 'vanta')
        return [...new Set(all.map(p => p.orgId))].map(key => ({ operation: 'vulnerabilities', key }));
      const targets: { operation: string; key: string }[] = [];
      const pageSize = 50;
      for (const { orgId, id: projectId } of all) {
        const scope = { orgId, factoryProjectId: projectId };
        try {
          const cards = await (ctx.runtime?.keptCards?.cards(scope) ?? ctx.runtime?.workItems.listShared(scope));
          const ids =
            cards
              ?.filter(
                card =>
                  card.externalSource?.integrationId === id &&
                  (card.externalSource.type === 'issue' ||
                    (id === 'gitlab' && card.externalSource.type === 'pull-request')),
              )
              .map(card => card.id) ?? [];
          for (let offset = 0; offset < ids.length; offset += pageSize) {
            targets.push({
              operation: 'cards',
              key: JSON.stringify([orgId, projectId, null, ids.slice(offset, offset + pageSize)]),
            });
          }
        } catch {
          // Retry an unreadable project separately instead of failing discovery for all projects.
          targets.push({ operation: 'cards', key: JSON.stringify([orgId, projectId]) });
        }
      }
      for (const orgId of new Set(all.map(p => p.orgId))) {
        const bindings = await intake.listBindings({ orgId, integrationId: id });
        for (const project of all.filter(p => p.orgId === orgId)) {
          const ids = bindings.filter(b => b.factoryProjectId === project.id).map(b => b.sourceId);
          for (const source of new Set(ids))
            targets.push({ operation: 'discover', key: JSON.stringify([orgId, project.id, source]) });
          if (id !== 'gitlab') continue;
          const links = await sourceControl.projectRepositories.listByProject({ orgId, factoryProjectId: project.id });
          for (const link of links)
            targets.push({ operation: 'merge-requests', key: JSON.stringify([orgId, project.id, link.id]) });
        }
      }
      return targets;
    },
    async execute({ operation, key }, check) {
      const [orgId, projectId, sourceId, cardIds]: [string, string?, string?, string[]?] =
        operation === 'vulnerabilities' ? [key] : JSON.parse(key);
      if (!orgId) return 'skipped';
      const selected = projectId
        ? [await projects.get({ orgId, id: projectId })].filter(p => p !== null)
        : (await projects.listAll()).filter(p => p.orgId === orgId);
      if (!selected.length) return 'skipped';
      await check();
      const result = await current.run({ operation, projects: selected, sourceId, cardIds, check }, reconcile);
      if (result.failed) throw new Error('Issue reconcile failed');
    },
  };
}
