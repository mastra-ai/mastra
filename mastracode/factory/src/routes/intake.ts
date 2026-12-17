import type { ApiRoute } from '@mastra/core/server';
import { registerApiRoute } from '@mastra/core/server';
import type { FactoryStorageOps } from '@mastra/core/storage';
import { z } from 'zod';

import { operationRoute, requestCaller } from '../api/http.js';
import { defineOperation, json, OperationError, requireAdmin } from '../api/operation.js';
import type { FactoryOperation, OperationCaller, OperationInput } from '../api/operation.js';
import type { Intake, IntakeItem } from '../capabilities/intake.js';
import type { AuditEmitter } from '../storage/domains/audit/domain.js';
import { FactoryProjectNotFoundError, normalizeBindingLabels } from '../storage/domains/intake/base.js';
import type { IntakeBindingConflict, IntakeConfig, IntakeStorage } from '../storage/domains/intake/base.js';
import type { RouteDependencies } from './route.js';
import { loose, Route } from './route.js';

export interface IntakeIntegration {
  id: string;
  intake: Pick<Intake, 'listSources' | 'listItems' | 'bindingLabelFilters' | 'bindingRequiresAdmin'>;
}

interface AggregatedIntakeItem extends Omit<IntakeItem, 'source'> {
  integrationId: string;
  externalSource: {
    integrationId: string;
    type: string;
    externalId: string;
    url?: string;
  };
}

type Selection = { orgId: string; integrationId: string; sourceIds: string[] };

export interface IntakeRoutesDeps extends RouteDependencies {
  audit: AuditEmitter;
  /** Intake selection domain handle. */
  intake: IntakeStorage;
  /** Factory project domain handle, used to validate binding targets. */
  projects?: { get(input: { orgId: string; id: string }): Promise<unknown | null> };
  integrations?: IntakeIntegration[];
  /** Sources newly selected by a config save, so their existing items can be brought in. */
  persistSelection?: (ops: FactoryStorageOps, selection: Selection) => Promise<void>;
  onSourcesSelected?: (args: Selection) => void;
}

/** One integration that failed while the rest of the aggregation succeeded. */
export interface IntakeIntegrationFailure {
  integrationId: string;
  message: string;
}

type SettledIntegration<T> = { integrationId: string; value: T } | IntakeIntegrationFailure;

const PROVIDER_READ_TIMEOUT_MS = 15_000;

function syncedSourceIds(selection: { enabled: boolean; sourceIds: string[] | null } | undefined): string[] {
  return selection?.enabled ? (selection.sourceIds ?? []) : [];
}

/** The Intake contract takes no abort signal, so a slow read is abandoned, not cancelled. */
function withTimeout<T>(
  integrationId: string,
  read: () => Promise<T>,
  timeoutMs: number = PROVIDER_READ_TIMEOUT_MS,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const budget = Math.max(0, timeoutMs);
    const timer = setTimeout(
      () => reject(new Error(`${integrationId} did not answer within ${Math.round(budget / 1000)}s`)),
      budget,
    );
    read()
      .then(resolve, reject)
      .finally(() => clearTimeout(timer));
  });
}

/**
 * Read every integration concurrently and isolate the ones that throw or hang, so a single
 * unreachable provider degrades to a per-source error instead of failing the listing.
 */
async function settleByIntegration<T>(
  requests: Array<{ integrationId: string; read: () => Promise<T> }>,
): Promise<{ pages: Array<{ integrationId: string; value: T }>; failures: IntakeIntegrationFailure[] }> {
  const settled = await Promise.all(
    requests.map(async ({ integrationId, read }): Promise<SettledIntegration<T>> => {
      try {
        return { integrationId, value: await withTimeout(integrationId, read) };
      } catch (error) {
        console.error(`[factory] intake integration ${integrationId} is unavailable:`, error);
        return { integrationId, message: error instanceof Error ? error.message : String(error) };
      }
    }),
  );
  const pages: Array<{ integrationId: string; value: T }> = [];
  const failures: IntakeIntegrationFailure[] = [];
  for (const entry of settled) {
    if ('value' in entry) pages.push(entry);
    else failures.push(entry);
  }
  return { pages, failures };
}

const MAX_INTAKE_SOURCE_ID_LENGTH = 1024;

const identifier = z.string().min(1).max(256);
const sourceIdentifier = z.string().min(1).max(MAX_INTAKE_SOURCE_ID_LENGTH);

/** Labels a shared binding takes; `[]` is rejected because "all issues" is spelled `null`. Jira labels never hold spaces. */
const bindingLabelsSchema = z
  .array(
    z
      .string()
      .max(255)
      .refine(label => !/\s/.test(label.trim()), 'labels cannot contain spaces'),
  )
  .max(50)
  .transform(normalizeBindingLabels)
  .refine(labels => labels.length > 0, 'labels must name at least one label; use null for all issues');

const bindingBodySchema = z.object({
  integrationId: identifier,
  sourceId: sourceIdentifier,
  /** `null` unbinds the source (integrations without label filters only). */
  factoryProjectId: identifier.nullable(),
  /** Label filter for integrations with `bindingLabelFilters`; `null` takes all issues, omitted keeps the current filter. */
  labels: bindingLabelsSchema.nullable().optional(),
});
type ParsedBinding = z.output<typeof bindingBodySchema>;

/** Validate a binding request body, rejecting unknown shapes. */
export function parseIntakeBinding(body: unknown): ParsedBinding | null {
  const parsed = bindingBodySchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

const bindingDeleteQuerySchema = z.object({
  integrationId: identifier,
  sourceId: sourceIdentifier,
  factoryProjectId: identifier,
});

function bindingConflictMessage(conflicts: readonly IntakeBindingConflict[]): string {
  const labels = conflicts.flatMap(conflict => conflict.labels ?? []);
  return labels.length > 0
    ? `Already routed to another factory: ${labels.join(', ')}.`
    : 'Another factory already takes all issues from this source.';
}

function sanitizeIdList(value: unknown): string[] | null | undefined {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > 200) return undefined;
  const ids = value.filter(
    (item): item is string => typeof item === 'string' && item.length > 0 && item.length <= MAX_INTAKE_SOURCE_ID_LENGTH,
  );
  return ids.length === value.length && new Set(ids).size === ids.length ? ids : undefined;
}

function sanitizeLinearRepositoryMap(value: unknown): Record<string, string> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > 200) return undefined;
  const mapping: Record<string, string> = Object.create(null);
  for (const [projectId, slug] of entries) {
    if (
      !projectId ||
      projectId.length > MAX_INTAKE_SOURCE_ID_LENGTH ||
      typeof slug !== 'string' ||
      !slug.trim() ||
      slug.length > 512
    ) {
      return undefined;
    }
    mapping[projectId] = slug;
  }
  return mapping;
}

/** Validate a request body into an intake config, rejecting unknown shapes. */
export function parseIntakeConfig(body: unknown): IntakeConfig | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const entries = Object.entries(body);
  if (entries.length > 50) return null;

  // Null-prototype so an `__proto__` key lands as a real entry instead of silently
  // reassigning the prototype and disappearing from the validation below.
  const config: IntakeConfig = Object.create(null);
  for (const [integrationId, value] of entries) {
    if (
      !integrationId ||
      integrationId.length > 128 ||
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value)
    ) {
      return null;
    }
    const selection = value as { enabled?: unknown; sourceIds?: unknown; repositoryByLinearProject?: unknown };
    if (typeof selection.enabled !== 'boolean') return null;
    const sourceIds = sanitizeIdList(selection.sourceIds ?? null);
    if (sourceIds === undefined) return null;
    const repositoryByLinearProject =
      integrationId === 'linear' ? sanitizeLinearRepositoryMap(selection.repositoryByLinearProject) : undefined;
    if (
      integrationId === 'linear' &&
      selection.repositoryByLinearProject !== undefined &&
      repositoryByLinearProject === undefined
    )
      return null;
    config[integrationId] = {
      enabled: selection.enabled,
      sourceIds,
      ...(repositoryByLinearProject ? { repositoryByLinearProject } : {}),
    };
  }
  return config;
}

function encodeCursor(cursors: Record<string, string>): string | null {
  return Object.keys(cursors).length > 0 ? Buffer.from(JSON.stringify(cursors)).toString('base64url') : null;
}

function decodeCursor(value: string | undefined): Record<string, string> | null {
  if (!value) return {};
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const entries = Object.entries(parsed);
    if (entries.some(([key, cursor]) => !key || typeof cursor !== 'string')) return null;
    return Object.fromEntries(entries) as Record<string, string>;
  } catch {
    return null;
  }
}

const ADMIN_REQUIRED = {
  error: 'organization_admin_required',
  message: 'Only organization admins can change intake settings.',
};

/** The caller's organization, which intake settings belong to. */
function orgTenant(tenant: OperationCaller['tenant']): { orgId: string; userId: string } {
  if (!tenant) throw new OperationError(401, { error: 'unauthorized' });
  if (!tenant.orgId) {
    throw new OperationError(403, {
      error: 'organization_required',
      message: 'Intake configuration requires an organization.',
    });
  }
  return { orgId: tenant.orgId, userId: tenant.userId };
}

async function jsonBody(input: OperationInput): Promise<unknown> {
  try {
    return await input.json();
  } catch {
    throw new OperationError(400, { error: 'Invalid JSON body' });
  }
}

export class IntakeRoutes extends Route<IntakeRoutesDeps> {
  routes(): ApiRoute[] {
    const { auth } = this.deps;
    return [
      ...this.operations().map(operation => operationRoute(operation, { auth })),
      // Label routes are gone: a project's intake routes decide where its cards land.
      ...(['GET', 'PUT'] as const).map(method =>
        registerApiRoute('/web/intake/label-routes', {
          method,
          requiresAuth: false,
          handler: async c => {
            try {
              orgTenant((await requestCaller(loose(c), auth)).tenant);
            } catch (error) {
              if (error instanceof OperationError) return c.json(error.body, error.status as never);
              throw error;
            }
            return c.json(
              {
                error: 'label_routes_removed',
                message:
                  "Label routes were removed. Add an intake route on the project instead: POST /web/factory/projects/:id/intake-routes with a condition on 'item.labels'.",
              },
              410,
            );
          },
        }),
      ),
    ];
  }

  operations(): FactoryOperation[] {
    const { audit, intake, projects, integrations = [] } = this.deps;
    const integrationIds = integrations.map(integration => integration.id);
    const bindings = async (orgId: string) => json({ bindings: await intake.listBindings({ orgId }) });

    return [
      defineOperation('intakeConfigGet', {
        access: 'read',
        effect: 'read',
        handle: async (_input, ctx) => {
          const tenant = orgTenant(ctx.tenant);
          await intake.ensureReady();
          return json({ config: await intake.getConfig({ orgId: tenant.orgId, integrationIds }) });
        },
      }),
      defineOperation('intakeConfigUpdate', {
        // Intake decides what work reaches every board in the org, so only its admins change it.
        access: 'admin',
        effect: 'destructive',
        adminRefusal: ADMIN_REQUIRED,
        handle: async (input, ctx) => {
          const tenant = orgTenant(ctx.tenant);
          await requireAdmin(ctx, tenant.orgId, ADMIN_REQUIRED);
          const config = parseIntakeConfig(await jsonBody(input));
          if (!config) return json({ error: 'invalid_config' }, 400);

          const registeredConfig: IntakeConfig = Object.create(null);
          for (const [integrationId, selection] of Object.entries(config)) {
            if (integrationIds.includes(integrationId)) {
              registeredConfig[integrationId] = selection;
              continue;
            }
            if (selection.enabled || selection.sourceIds?.length) return json({ error: 'invalid_config' }, 400);
          }

          await intake.ensureReady();
          const selections: Selection[] = [];
          await intake.mergeConfig({ orgId: tenant.orgId, config: registeredConfig }, async (ops, before, after) => {
            selections.length = 0;
            for (const integrationId of Object.keys(registeredConfig)) {
              const synced = new Set(syncedSourceIds(before[integrationId]));
              const added = syncedSourceIds(after[integrationId]).filter(sourceId => !synced.has(sourceId));
              if (!added.length) continue;
              const selection = { orgId: tenant.orgId, integrationId, sourceIds: added };
              await this.deps.persistSelection?.(ops, selection);
              selections.push(selection);
            }
          });
          for (const selection of selections) await this.deps.onSourcesSelected?.(selection);
          await ctx.audit(audit, {
            action: 'factory.intake.config_updated',
            targets: [{ type: 'intake_config', id: tenant.orgId }],
            metadata: Object.fromEntries(
              Object.entries(registeredConfig).map(([integrationId, selection]) => [
                integrationId,
                { enabled: selection.enabled, sources: selection.sourceIds?.length ?? null },
              ]),
            ),
          });
          return json({ config: await intake.getConfig({ orgId: tenant.orgId, integrationIds }) });
        },
      }),
      defineOperation('intakeBindingList', {
        access: 'read',
        effect: 'read',
        handle: async (_input, ctx) => {
          const tenant = orgTenant(ctx.tenant);
          await intake.ensureReady();
          return bindings(tenant.orgId);
        },
      }),
      defineOperation('intakeBindingSet', {
        access: 'admin',
        effect: 'destructive',
        adminRefusal: ADMIN_REQUIRED,
        handle: async (input, ctx) => {
          const tenant = orgTenant(ctx.tenant);
          await requireAdmin(ctx, tenant.orgId, ADMIN_REQUIRED);
          const binding = parseIntakeBinding(await jsonBody(input));
          if (!binding || !integrationIds.includes(binding.integrationId)) {
            return json({ error: 'invalid_binding' }, 400);
          }
          const integration = integrations.find(candidate => candidate.id === binding.integrationId);
          // Sources of label-filtering integrations feed several Factory projects at once.
          const shared = integration?.intake.bindingLabelFilters === true;
          if (!shared && binding.labels) {
            return json(
              { error: 'invalid_binding', message: `${binding.integrationId} bindings do not support label filters.` },
              400,
            );
          }
          if (shared && binding.factoryProjectId === null) {
            return json(
              {
                error: 'use_delete',
                message:
                  "Remove one factory's binding with DELETE /web/intake/bindings?integrationId=…&sourceId=…&factoryProjectId=….",
              },
              400,
            );
          }
          if (binding.factoryProjectId && projects) {
            const project = await projects.get({ orgId: tenant.orgId, id: binding.factoryProjectId });
            if (!project) return json({ error: 'factory_project_not_found' }, 404);
          }

          await intake.ensureReady();
          let auditFactoryProjectId = binding.factoryProjectId;
          let labels: string[] | null = null;
          if (binding.factoryProjectId === null) {
            const previousBinding = await intake.clearBinding({
              orgId: tenant.orgId,
              integrationId: binding.integrationId,
              sourceId: binding.sourceId,
            });
            auditFactoryProjectId = previousBinding?.factoryProjectId ?? null;
          } else {
            const previousBinding = await intake.getBinding({
              orgId: tenant.orgId,
              integrationId: binding.integrationId,
              sourceId: binding.sourceId,
              ...(shared ? { factoryProjectId: binding.factoryProjectId } : {}),
            });
            const target = {
              orgId: tenant.orgId,
              userId: tenant.userId,
              integrationId: binding.integrationId,
              sourceId: binding.sourceId,
              factoryProjectId: binding.factoryProjectId,
              // Past the admin check above, so this save is an admin's (or auth is off).
              adminApproved: integration?.intake.bindingRequiresAdmin === true,
            };
            try {
              if (shared) {
                // Omitted labels keep the filter, so a save that doesn't name labels never widens what the binding takes.
                labels = binding.labels === undefined ? (previousBinding?.labels ?? null) : binding.labels;
                const { conflicts } = await intake.setSharedBinding({ ...target, labels });
                if (conflicts.length > 0) {
                  return json(
                    { error: 'binding_conflict', message: bindingConflictMessage(conflicts), conflicts },
                    409,
                  );
                }
              } else {
                await intake.setBinding(target);
              }
            } catch (error) {
              if (error instanceof FactoryProjectNotFoundError)
                return json({ error: 'factory_project_not_found' }, 404);
              throw error;
            }
          }
          await ctx.audit(audit, {
            action: 'factory.intake.binding_updated',
            ...(auditFactoryProjectId ? { factoryProjectId: auditFactoryProjectId } : {}),
            targets: [{ type: 'intake_source', id: `${binding.integrationId}:${binding.sourceId}` }],
            metadata: { factoryProjectId: binding.factoryProjectId, labels },
          });
          return bindings(tenant.orgId);
        },
      }),
      // Removes exactly one Factory project's binding, so a shared source keeps feeding the others.
      // Identifiers travel in the query string because some clients and proxies drop DELETE bodies.
      defineOperation('intakeBindingDelete', {
        access: 'admin',
        effect: 'destructive',
        adminRefusal: ADMIN_REQUIRED,
        handle: async (input, ctx) => {
          const tenant = orgTenant(ctx.tenant);
          await requireAdmin(ctx, tenant.orgId, ADMIN_REQUIRED);
          const parsed = bindingDeleteQuerySchema.safeParse({
            integrationId: input.query('integrationId'),
            sourceId: input.query('sourceId'),
            factoryProjectId: input.query('factoryProjectId'),
          });
          if (!parsed.success || !integrationIds.includes(parsed.data.integrationId)) {
            return json({ error: 'invalid_binding' }, 400);
          }
          const binding = parsed.data;

          await intake.ensureReady();
          const removed = await intake.clearBinding({ orgId: tenant.orgId, ...binding });
          if (!removed) return json({ error: 'binding_not_found' }, 404);
          await ctx.audit(audit, {
            action: 'factory.intake.binding_updated',
            factoryProjectId: removed.factoryProjectId,
            targets: [{ type: 'intake_source', id: `${binding.integrationId}:${binding.sourceId}` }],
            metadata: { factoryProjectId: null, labels: null },
          });
          return bindings(tenant.orgId);
        },
      }),
      defineOperation('intakeSourceList', {
        access: 'read',
        effect: 'read',
        handle: async (input, ctx) => {
          const tenant = orgTenant(ctx.tenant);
          const requested = input.query('integrationId');
          const { pages, failures } = await settleByIntegration(
            (requested ? integrations.filter(integration => integration.id === requested) : integrations).map(
              integration => ({
                integrationId: integration.id,
                read: () => integration.intake.listSources(tenant),
              }),
            ),
          );
          return json({
            sources: pages.flatMap(({ integrationId, value }) => value.map(source => ({ integrationId, ...source }))),
            failures,
          });
        },
      }),
      defineOperation('intakeItemList', {
        access: 'read',
        effect: 'read',
        handle: async (input, ctx) => {
          const tenant = orgTenant(ctx.tenant);
          const cursors = decodeCursor(input.query('cursor'));
          if (!cursors) return json({ error: 'invalid_cursor' }, 400);

          await intake.ensureReady();
          const config = await intake.getConfig({ orgId: tenant.orgId, integrationIds });
          const { pages, failures } = await settleByIntegration(
            integrations.flatMap(integration => {
              const selection = config[integration.id];
              if (!selection?.enabled || !selection.sourceIds?.length) return [];
              const sourceIds = selection.sourceIds;
              const cursor = cursors[integration.id];
              return [
                {
                  integrationId: integration.id,
                  read: () => integration.intake.listItems({ ...tenant, sourceIds, ...(cursor ? { cursor } : {}) }),
                },
              ];
            }),
          );

          const items: AggregatedIntakeItem[] = [];
          const nextCursors: Record<string, string> = {};
          for (const { integrationId, value } of pages) {
            items.push(
              ...value.items.map(item => {
                const { source, ...candidate } = item;
                return { ...candidate, integrationId, externalSource: { integrationId, ...source } };
              }),
            );
            if (value.nextCursor) nextCursors[integrationId] = value.nextCursor;
          }
          // Keep the cursor an unavailable integration came in with, so the next page resumes there instead of replaying it.
          for (const { integrationId } of failures) {
            const cursor = cursors[integrationId];
            if (cursor) nextCursors[integrationId] = cursor;
          }
          return json({ items, nextCursor: encodeCursor(nextCursors), failures });
        },
      }),
    ];
  }
}
