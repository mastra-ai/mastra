import { createHash } from 'node:crypto';
import type { IntakeDeliveries } from '../../storage/domains/intake/deliveries.js';
import type { IntegrationContext } from '../base.js';
import type { DiscoverySource } from '../intake-discovery-workflow.js';
import type { IntakeEvaluator } from '../intake-workflow.js';
import { DEFAULT_ISSUE_RECONCILE_INTERVAL_MS } from '../issue-reconcile-worker.js';
import type { IssueReconciler, IssueReconcileSummary } from '../issue-reconciler.js';
import { storageCards } from '../kept-cards.js';
import { attachGitLabDiscovery } from './discovery.js';
import type { GitLabIntegrationBase } from './integration.js';
import { attachGitLabIssueReconciler, identityForItem as issueIdentity } from './issue-reconciler.js';
import { attachGitLabMergeRequestReconciler, identityForItem as mrIdentity } from './merge-request-reconciler.js';
import { gitlabReconciliationInterval } from './reconciliation-config.js';
import type { GitLabRules } from './rules.js';

export function attachGitLabReconciler(
  gitlab: GitLabIntegrationBase,
  context: IntegrationContext,
): IssueReconciler | undefined {
  const issues = attachGitLabIssueReconciler(gitlab, context);
  const mergeRequests = attachGitLabMergeRequestReconciler(gitlab, context);
  const discovery = attachGitLabDiscovery(gitlab, context);
  if (!issues && !mergeRequests && !discovery) return undefined;
  return async () => {
    // Existing cards settle first, so discovery never races their close and refresh writes.
    const results = [...(await Promise.all([issues?.(), mergeRequests?.()])), await discovery?.()];
    return results
      .filter((result): result is IssueReconcileSummary => result !== undefined)
      .reduce(
        (summary, result) => ({
          projects: Math.max(summary.projects, result.projects),
          checked: summary.checked + result.checked,
          updated: summary.updated + result.updated,
          closed: summary.closed + result.closed,
          missing: summary.missing + result.missing,
          failed: summary.failed + result.failed,
          errors: [...summary.errors, ...result.errors],
        }),
        { projects: 0, checked: 0, updated: 0, closed: 0, missing: 0, failed: 0, errors: [] },
      );
  };
}

export function gitlabIntake(
  gitlab: GitLabIntegrationBase,
  context: IntegrationContext,
  rules: GitLabRules,
  deliveries: IntakeDeliveries,
) {
  const runtime = context.runtime;
  if (!runtime) throw Error('GitLab runtime unavailable');
  const cards = runtime.keptCards ?? storageCards({ projects: context.storage.projects, workItems: runtime.workItems });
  const key = (project: { orgId: string; id: string }) =>
    createHash('sha256')
      .update(JSON.stringify([project.orgId, project.id]))
      .digest('hex');
  const discovery: Omit<DiscoverySource, 'backlog'> = {
    integration: 'gitlab',
    intervals: { issues: gitlabReconciliationInterval() ?? DEFAULT_ISSUE_RECONCILE_INTERVAL_MS },
    targets: async () => (await cards.projects()).map(key),
    async scan(_, id, check, runId) {
      const project = (await cards.projects()).find(row => key(row) === id);
      if (!project) return;
      const scope = { orgId: project.orgId, projectId: project.id };
      for (const item of await cards.cards({ orgId: project.orgId, factoryProjectId: project.id })) {
        if (item.externalSource?.integrationId !== 'gitlab') continue;
        const identity = item.externalSource.type === 'pull-request' ? mrIdentity(item) : issueIdentity(item);
        if (!identity) continue;
        const mr = 'mergeRequestIid' in identity;
        const target = await rules.targetForCard(project.orgId, project.id, identity.host, identity.projectId);
        if (!target) continue;
        await check();
        await deliveries.accept({
          integrationId: 'gitlab',
          kind: mr ? 'pull-request' : 'issue',
          installationId: identity.host,
          sourceId: String(identity.projectId),
          externalId: String(mr ? identity.mergeRequestIid : identity.issueIid),
          trackedCardId: item.id,
          targets: [target],
          item: {},
          deliveryId: `reconcile:${runId}:${item.id}`,
        });
      }
      const list = attachGitLabDiscovery(gitlab, context, {
        projectId: project.id,
        emit: async event => {
          await check();
          return rules.accept(deliveries, event, scope);
        },
      });
      if ((await list?.())?.failed) throw Error('GitLab listing failed');
    },
  };
  const evaluate: IntakeEvaluator = async (event, previous) => {
    const id = event.trackedCardId;
    if (!id) return rules.evaluate(event, previous);
    const target = event.targets[0]!;
    const { orgId, projectId } = target;
    const project = await context.storage.projects.get({ orgId, id: projectId });
    const live = await rules.targetForCard(orgId, projectId, event.installationId, Number(event.sourceId));
    const item = await runtime.workItems.get({ orgId, id });
    const identity = item && (event.kind === 'issue' ? issueIdentity(item) : mrIdentity(item));
    if (
      !project ||
      !live ||
      live.linkId !== target.linkId ||
      live.connectionId !== target.connectionId ||
      !item ||
      item.factoryProjectId !== projectId ||
      item.externalSource?.integrationId !== 'gitlab' ||
      !identity ||
      identity.host !== event.installationId ||
      String(identity.projectId) !== event.sourceId ||
      String('issueIid' in identity ? identity.issueIid : identity.mergeRequestIid) !== event.externalId
    )
      return { status: 'missing', revision: previous };
    const source = { projects: async () => [project], cards: async () => [item] };
    const repair = event.kind === 'issue' ? attachGitLabIssueReconciler : attachGitLabMergeRequestReconciler;
    const result = await repair(gitlab, context, source, parsed => rules.ingest(parsed, event.targets))?.();
    if (!result || result.failed) throw Error('GitLab repair failed');
    return { status: result.updated || result.closed ? 'committed' : 'ignored', revision: previous };
  };
  return { discovery, evaluate };
}
