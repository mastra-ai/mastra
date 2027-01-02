import { createHash } from 'node:crypto';
import type { IntakeDeliveries } from '../../storage/domains/intake/deliveries.js';
import type { IntegrationContext } from '../base.js';
import type { DiscoverySource } from '../intake-discovery-workflow.js';
import type { IntakeEvaluator } from '../intake-workflow.js';
import type { PlatformVantaIntegration } from '../platform/vanta/integration.js';
import { VantaRules } from './rules.js';
import { toVantaIngress, VANTA_VULNERABILITIES_SOURCE_ID, vantaVulnerabilitiesSelected } from './sync.js';

export function vantaIntake(vanta: PlatformVantaIntegration, ctx: IntegrationContext, deliveries: IntakeDeliveries) {
  if (!ctx.runtime) return;
  const { projects, intake } = ctx.storage;
  const { workItems, boards, configVersion } = ctx.runtime;
  const rules = new VantaRules({ projects, storage: workItems, boards, configVersion });
  const sourceId = VANTA_VULNERABILITIES_SOURCE_ID;
  const key = (orgId: string) => createHash('sha256').update(orgId).digest('hex');
  const fingerprint = (connections: { id: string }[]) => key(JSON.stringify(connections.map(c => c.id).sort()));
  async function scope(orgId: string) {
    const config = await intake.getConfig({ orgId, integrationIds: ['vanta'] });
    if (!vantaVulnerabilitiesSelected(config.vanta)) return;
    const bindings = await intake.listBindings({ orgId, integrationId: 'vanta' });
    return (projectId: string) =>
      bindings.length ? bindings.find(row => row.factoryProjectId === projectId)?.createdAt.toISOString() : 'org';
  }
  const source: DiscoverySource = {
    integration: 'vanta',
    intervals: { issues: vanta.reconcileIntervalMs },
    async targets() {
      return [...new Set((await projects.listAll()).map(p => key(p.orgId)))];
    },
    async scan(_, id, check, runId) {
      const all = await projects.listAll();
      const orgId = all.find(p => key(p.orgId) === id)?.orgId;
      if (!orgId || !(await vanta.activeConnections()).length) return;
      const bound = await scope(orgId);
      if (!bound) return;
      const selected = all.filter(p => p.orgId === orgId && bound(p.id));
      if (!selected.length) return;
      const connections = await vanta.intakeConnections(orgId, all);
      if (!connections?.length) return;
      const connectionId = fingerprint(connections);
      const snapshot = new Map((await vanta.listVulnerabilities(connections)).map(v => [v.id, toVantaIngress(v)]));
      for (const { id: projectId } of selected) {
        const ids = new Set(snapshot.keys());
        for (const card of await workItems.listShared({ orgId, factoryProjectId: projectId })) {
          const ref = card.externalSource;
          if (ref?.integrationId === 'vanta' && ref.type === 'vulnerability' && card.metadata?.state !== 'resolved')
            ids.add(ref.externalId);
        }
        for (const externalId of ids) {
          const active = snapshot.get(externalId);
          await check();
          await deliveries.accept({
            integrationId: 'vanta',
            installationId: id,
            sourceId,
            kind: 'vulnerability',
            externalId,
            deliveryId: active ? 'open' : runId,
            vanta: active && { ...active, state: 'open', labels: [...active.labels] },
            item: {},
            targets: [{ orgId, projectId, connectionId, linkId: bound(projectId)! }],
          });
        }
      }
    },
    async backlog() {
      throw new Error('Unsupported Vanta backlog');
    },
  };
  // Vanta has no comparable revision. Share only concurrent reads, never a completed snapshot.
  const reads = new Map<string, ReturnType<PlatformVantaIntegration['listVulnerabilitiesForOrg']>>();
  const evaluate: IntakeEvaluator = async (event, revision) => {
    const { orgId, projectId, linkId } = event.targets[0]!;
    const all = await projects.listAll();
    if (
      !all.some(p => p.orgId === orgId && p.id === projectId) ||
      (await scope(orgId))?.(projectId) !== linkId ||
      !(await vanta.activeConnections()).length
    )
      return { status: 'missing', revision, rediscover: true };
    if (event.vanta) {
      const current = await vanta.intakeConnections(orgId, all);
      if (!current?.length || fingerprint(current) !== event.targets[0]!.connectionId)
        return { status: 'missing', revision, rediscover: true };
      const status = await rules.observe(
        { orgId, factoryProjectId: projectId, userId: 'factory-rule-dispatcher' },
        event.externalId,
        event.vanta,
      );
      return { status, revision };
    }
    let read = reads.get(orgId);
    if (!read) {
      read = vanta.listVulnerabilitiesForOrg(orgId, all).finally(() => reads.delete(orgId));
      reads.set(orgId, read);
    }
    const snapshot = await read;
    if (!snapshot) return { status: 'missing', revision, rediscover: true };
    const active = snapshot.find(row => row.id === event.externalId);
    const status = await rules.observe(
      { orgId, factoryProjectId: projectId, userId: 'factory-rule-dispatcher' },
      event.externalId,
      active && toVantaIngress(active),
    );
    return { status, revision };
  };
  return { source, evaluate };
}
