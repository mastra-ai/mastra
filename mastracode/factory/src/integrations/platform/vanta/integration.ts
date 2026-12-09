import type { ApiRoute } from '@mastra/core/server';
import { registerApiRoute } from '@mastra/core/server';

import type { Intake, IntakeSource } from '../../../capabilities/intake.js';
import { loose } from '../../../routes/route.js';
import type { IntegrationContext } from '../../base.js';
import { addReconcileSummary, emptyIntakeRefreshSummary } from '../../intake-refresh.js';
import type { IntakeRefreshSummary } from '../../intake-refresh.js';
import type { IssueReconciler } from '../../issue-reconciler.js';
import { attachVantaRules } from '../../vanta/rules.js';
import {
  createVantaSync,
  DEFAULT_VANTA_SYNC_INTERVAL_MS,
  VANTA_VULNERABILITIES_SOURCE_ID,
  vantaVulnerabilitiesSelected,
} from '../../vanta/sync.js';
import type { VantaVulnerability } from '../../vanta/sync.js';
import type { PlatformConnection } from '../foundation/connect-binding.js';
import { PlatformConnectIntegration } from '../foundation/integration.js';
import { logPlatformWarn } from '../logging.js';
import type { PlatformConnectOption } from '../platform-connect.js';

export interface PlatformVantaIntegrationConfig {
  /** The Connect client, or options to build one; defaults to the platform environment. */
  connect?: PlatformConnectOption;
  syncIntervalMs?: number;
}

/** Provider key registered for Vanta in Mastra Platform's integrations catalog. */
const PLATFORM_VANTA_PROVIDER_KEY = 'vanta';
const PAGE_SIZE = 100;
const MAX_PAGES = 50;

interface VantaVulnerabilityPage {
  results: {
    data: VantaVulnerability[];
    pageInfo: { endCursor: string | null; hasNextPage: boolean };
  };
}

/**
 * Files Vanta vulnerabilities as `security`-labeled cards through Platform-managed (MastraConnect)
 * Vanta connections. Vanta has no webhooks Factory can consume, so its reconcile syncs the active
 * list, every 15 minutes by default.
 */
export class PlatformVantaIntegration extends PlatformConnectIntegration {
  readonly intake: Intake = {
    listSources: () => this.#listSources(),
    listItems: async () => ({ items: [], nextCursor: null }),
    listIssues: async () => ({ issues: [], nextCursor: null }),
    getIssue: async () => null,
    createComment: async () => null,
    updateIssue: async () => null,
  };

  constructor(config: PlatformVantaIntegrationConfig = {}) {
    super({
      id: 'vanta',
      providerKeys: [PLATFORM_VANTA_PROVIDER_KEY],
      ...(config.connect ? { connect: config.connect } : {}),
      linkOrgConnectionsAtBoot: true,
      connectProviders: [{ provider: 'vanta', integrationId: PLATFORM_VANTA_PROVIDER_KEY }],
      ...(config.syncIntervalMs === undefined ? {} : { reconcileIntervalMs: config.syncIntervalMs }),
      reconcileDefaultIntervalMs: DEFAULT_VANTA_SYNC_INTERVAL_MS,
    });
  }

  async #listSources(): Promise<IntakeSource[]> {
    if ((await this.activeConnections()).length === 0) return [];
    return [{ id: VANTA_VULNERABILITIES_SOURCE_ID, name: 'Vulnerabilities', type: 'vulnerabilities' }];
  }

  /** Every active vulnerability from the supplied connections, de-duplicated by id. */
  async listVulnerabilities(connections?: PlatformConnection[]): Promise<VantaVulnerability[]> {
    const selected = connections ?? (await this.listConnections()).sort((a, b) => a.id.localeCompare(b.id));
    if (selected.length === 0) throw new Error('There is no active Vanta connection.');
    const unreadable = selected.find(connection => connection.status !== 'active');
    if (unreadable) throw new Error(`Vanta connection ${unreadable.id} is ${unreadable.status}.`);
    const byId = new Map<string, VantaVulnerability>();
    for (const connection of selected) {
      let cursor: string | null = null;
      for (let page = 0; ; page++) {
        if (page === MAX_PAGES) {
          // A cut-off list would read as the rest being resolved.
          throw new Error(`Vanta connection ${connection.id} has more than ${MAX_PAGES} pages of vulnerabilities.`);
        }
        const result = (await this.proxy(connection.id, {
          method: 'GET',
          path: 'v1/vulnerabilities',
          query: { isDeactivated: 'false', pageSize: PAGE_SIZE, ...(cursor ? { pageCursor: cursor } : {}) },
        })) as VantaVulnerabilityPage;
        for (const vulnerability of result.results.data) byId.set(vulnerability.id, vulnerability);
        if (!result.results.pageInfo.hasNextPage) break;
        if (!result.results.pageInfo.endCursor || page === MAX_PAGES - 1) {
          throw new Error(`Incomplete Vanta vulnerability snapshot for connection ${connection.id}`);
        }
        cursor = result.results.pageInfo.endCursor;
      }
    }
    return [...byId.values()];
  }

  async listVulnerabilitiesForOrg(
    orgId: string,
    factoryProjects: ReadonlyArray<{ id: string; orgId: string }>,
  ): Promise<VantaVulnerability[] | null> {
    // Fresh, so the unlinked check below compares against exactly what the sync reads.
    const connections = await this.listConnections({ fresh: true });
    const ownerByProject = new Map(factoryProjects.map(project => [project.id, project.orgId]));
    // A global or unrecognized connection cannot be attributed safely across organizations.
    if (connections.some(connection => connection.resourceId && !ownerByProject.has(connection.resourceId)))
      return null;
    if (
      new Set(factoryProjects.map(project => project.orgId)).size > 1 &&
      connections.some(connection => !connection.resourceId)
    )
      return null;
    const owned = connections.filter(connection =>
      connection.resourceId ? ownerByProject.get(connection.resourceId) === orgId : true,
    );
    if (owned.length === 0 || owned.some(connection => connection.status === 'needs_reauth')) return null;
    // A Vanta connection the project can't see would read as all its vulnerabilities resolved.
    const unlinked = await this.binding.unlinkedOrgConnections(connections);
    if (unlinked.length > 0) {
      logPlatformWarn(
        'Skipping the Vanta sync until every Vanta connection is linked to the Factory project; one detached from the project waits for an admin to link it again',
        { connectionIds: unlinked },
      );
      // Links only connections the project never had: a refusal lands in
      // needsLinking, one removed from the project in detached (both in the
      // integration's diagnostics and connections listing), and a successful
      // link re-runs the sync.
      await this.binding.linkOrgConnections().catch(error =>
        logPlatformWarn('Could not link Vanta connections to the Factory project', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return null;
    }
    return this.listVulnerabilities(owned.filter(connection => connection.status === 'active'));
  }

  protected override reconcile(ctx: IntegrationContext): IssueReconciler | null {
    return this.#sync(ctx, ctx);
  }

  /** A refresh syncs only the scoped project, but still attributes connections against every project. */
  protected override async refreshProject(
    scoped: IntegrationContext,
    full: IntegrationContext,
  ): Promise<IntakeRefreshSummary | null> {
    const sync = this.#sync(scoped, full);
    return sync ? addReconcileSummary(emptyIntakeRefreshSummary(), await sync()) : null;
  }

  /** Syncs `ctx`'s projects; `owners` lists every project, to attribute resource-scoped connections. */
  #sync(ctx: IntegrationContext, owners: IntegrationContext): IssueReconciler | null {
    const ingest = attachVantaRules(ctx);
    if (!ingest) return null;
    const { projects, intake } = ctx.storage;
    return createVantaSync({
      connected: async () => (await this.activeConnections()).length > 0,
      listVulnerabilities: async orgId =>
        this.listVulnerabilitiesForOrg(orgId, await owners.storage.projects.listAll()),
      listProjects: () => projects.listAll(),
      intakeEnabled: async orgId =>
        vantaVulnerabilitiesSelected((await intake.getConfig({ orgId, integrationIds: [this.id] }))[this.id]),
      boundProjectIds: async orgId =>
        (await intake.listBindings({ orgId, integrationId: this.id })).map(binding => binding.factoryProjectId),
      ingest,
      userId: 'factory-rule-dispatcher',
    });
  }

  routes(ctx: IntegrationContext): ApiRoute[] {
    return [
      registerApiRoute('/web/vanta/status', {
        method: 'GET',
        requiresAuth: false,
        handler: async c => {
          if (!ctx.auth.enabled()) return c.json({ enabled: false, configured: true, reason: 'missing_config' });
          await ctx.auth.ensureUser(loose(c));
          const tenant = ctx.auth.tenant(loose(c));
          if (!tenant) return c.json({ error: 'unauthorized', reason: 'auth_required' }, 401);
          if (!tenant.orgId) return c.json({ enabled: true, configured: true, reason: 'organization_required' });
          return c.json({ enabled: true, configured: true, reason: 'ready' });
        },
      }),
    ];
  }
}
