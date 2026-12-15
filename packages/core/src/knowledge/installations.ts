import { createHash, randomUUID } from 'node:crypto';
import { toStandardSchema } from '../schema';
import type { PublicSchema } from '../schema';
import { KnowledgeConflictError, KnowledgeUnsupportedCapabilityError } from '../storage/domains/knowledge';
import type { KnowledgeStorage } from '../storage/domains/knowledge';
import type { KnowledgePage } from '../storage/domains/knowledge/pages';
import type { KnowledgeActions } from './bindings';
import { encodeCoordination } from './coordination';
import { knowledgeRoleAtLeast } from './declarations';
import type { KnowledgeRole } from './declarations';
import type { KnowledgeImporterBase } from './importers/define';
import { refreshKnowledgeLinksTo, syncKnowledgePageBodyLinks } from './links';
import { pageRecord } from './page-record';
import { KnowledgeRun } from './run';
import type { KnowledgeSchemaRuntime } from './schema-runtime';
import type { KnowledgeScopeRuntime } from './scope-runtime';

export interface TemplateRef {
  definition: string;
  revision: string;
  instanceId: string;
}
export interface KnowledgeTemplate {
  revision: string;
  parameters: PublicSchema;
  destination?: string;
  build(parameters: unknown): {
    name: string;
    body?: string;
    schema: string;
    type: string;
    properties: Record<string, unknown>;
    orderBy?: 'position' | 'timeline';
    actions?: Array<TemplateRef & { action?: string; minimumRole: KnowledgeRole }>;
    children?: Array<TemplateRef & { key: string; deferred?: boolean; parameters: Record<string, unknown> }>;
  };
}
export interface InstallKnowledgeTemplate extends TemplateRef {
  key: string;
  parentId: string;
  expectedVersion: number;
  requestId: string;
  principals: readonly string[];
  parameters: Record<string, unknown>;
  minimumRole?: KnowledgeRole;
  provisioningId?: string;
}
export interface KnowledgeInstallation {
  id: string;
  status: 'pending' | 'ready';
  definition: string;
  revision: string;
  pages: Array<TemplateRef & { id: string; version: number; parentId: string; key: string }>;
  deferred: Array<TemplateRef & { parentId: string; key: string; parameters: Record<string, unknown> }>;
}
export interface InstallationHost {
  storage: KnowledgeStorage;
  runtime: KnowledgeScopeRuntime;
  schemas: KnowledgeSchemaRuntime;
  actions: KnowledgeActions;
  importers: readonly KnowledgeImporterBase[];
}
const local = /^[a-z][a-z0-9_-]{0,63}$/;
export function resolveTemplate(host: InstallationHost, ref: TemplateRef, namespace?: string) {
  const instance = host.importers.find(i => i.binding.id === ref.instanceId);
  const definition = namespace && local.test(ref.definition) ? `${namespace}/${ref.definition}` : ref.definition;
  const [owner, name, extra] = definition.split('/');
  const template =
    name && local.test(name) && Object.hasOwn(instance?.templates ?? {}, name)
      ? instance?.templates?.[name]
      : undefined;
  if (
    !template ||
    !owner ||
    extra !== undefined ||
    owner !== instance?.binding.importer ||
    !ref.revision ||
    template.revision !== ref.revision
  )
    throw new KnowledgeConflictError('template revision');
  return { template, owner, definition };
}

export async function checkInstallationAccess(run: KnowledgeRun, receipt: KnowledgeInstallation, scopeId: string) {
  for (const row of receipt.pages) {
    const page = await run.storage.getPage({ id: row.id, read: run.directRead });
    if (
      !page ||
      page.deletedAt ||
      page.parentId !== row.parentId ||
      page.scopeId !== scopeId ||
      !(await run.canReadPage(page))
    )
      throw new KnowledgeConflictError('installation access');
    await run.requirePageRole(await run.scopeOf(page), page, 'owner');
  }
}

export async function installKnowledgeTemplate(
  host: InstallationHost,
  request: InstallKnowledgeTemplate,
  confirmation?: string,
): Promise<KnowledgeInstallation> {
  const input = structuredClone(request);
  if (
    !input.requestId?.trim() ||
    !local.test(input.key) ||
    !input.principals.length ||
    (input.provisioningId !== undefined && !input.provisioningId.trim()) ||
    !['viewer', 'contributor', 'editor', 'owner'].includes(input.minimumRole ?? 'viewer')
  )
    throw new TypeError('Invalid installation request.');
  const caps = host.storage.getCapabilities();
  if (!caps.coordinationV1 || !caps.supportsTransactions || !caps.pageRecordsV1 || host.storage.coordination)
    throw new KnowledgeUnsupportedCapabilityError('template installation');
  const digest = createHash('sha256').update(encodeCoordination(input)).digest('hex');
  const key = `installation:${input.requestId}`;
  return host.storage.transaction(async tx => {
    const ledger = tx.coordination;
    if (!ledger) throw new KnowledgeUnsupportedCapabilityError('coordination ledger');
    const run = await KnowledgeRun.start(host.runtime.forTransaction(tx), tx, undefined, {
      principals: input.principals,
    });
    const parent = await tx.getPage({ id: input.parentId, read: run.directRead });
    if (!parent || parent.deletedAt || !(await run.canReadPage(parent)))
      throw new KnowledgeConflictError('installation destination');
    const scope = await run.scopeOf(parent);
    if ((await run.roleOn(scope)) !== 'owner') throw new KnowledgeConflictError('installation owner');
    await run.requirePageRole(scope, parent, 'owner');
    const saved = await ledger.read(key);
    const pending = await ledger.read(`pending:${key}`);
    const prior: { digest: string; receipt: KnowledgeInstallation } | undefined =
      saved || pending ? JSON.parse(saved ?? pending!) : undefined;
    if (prior && prior.digest !== digest) throw new KnowledgeConflictError('installation key');
    if (confirmation !== undefined && (!pending || !input.provisioningId || confirmation !== input.provisioningId))
      throw new KnowledgeConflictError('provisioning confirmation');
    if (prior && (saved || !confirmation)) {
      await checkInstallationAccess(run, prior.receipt, parent.scopeId);
      return prior.receipt;
    }
    if (parent.version !== input.expectedVersion) throw new KnowledgeConflictError('destination version');
    const receipt: KnowledgeInstallation = {
      id: prior?.receipt.id ?? randomUUID(),
      definition: input.definition,
      revision: input.revision,
      status: 'ready',
      pages: [],
      deferred: [],
    };
    const schemas = host.schemas.forTransaction(tx);
    const publish = !input.provisioningId || !!confirmation;
    const active = new Set<string>();
    let remaining = 256;
    async function expand(
      ref: TemplateRef,
      params: Record<string, unknown>,
      slot: string,
      destination: KnowledgePage,
      namespace?: string,
    ) {
      const { template, owner, definition } = resolveTemplate(host, ref, namespace);
      if (!local.test(slot) || active.has(definition) || --remaining < 0)
        throw new KnowledgeConflictError('invalid or recursive template');
      active.add(definition);
      const parsed = await toStandardSchema(template.parameters)['~standard'].validate(params);
      if (parsed.issues) throw new TypeError('Invalid template parameters.');
      if (template.destination && template.destination !== scope.address)
        throw new KnowledgeConflictError('template destination');
      const spec = template.build(parsed.value);
      if (
        !spec.name.trim() ||
        !spec.schema ||
        !spec.type ||
        !spec.properties ||
        (spec.orderBy !== undefined && !['position', 'timeline'].includes(spec.orderBy))
      )
        throw new TypeError('Invalid template page.');
      const record = await pageRecord(
        tx,
        schemas,
        { schema: spec.schema, type: spec.type, properties: spec.properties },
        { parent: destination, host: true },
      );
      if (!record?.schemaBinding?.strict) throw new TypeError('Templates require a strict page schema.');
      await run.requirePageRole(scope, record, 'owner');
      const provenance = { author: `installation:${receipt.id}` };
      let page = await tx.createPage({
        record,
        parentId: destination.id,
        key: slot,
        name: spec.name,
        body: spec.body,
        provenance,
      });
      if (spec.orderBy) {
        if (!tx.sequences) throw new KnowledgeUnsupportedCapabilityError('sequences');
        await tx.sequences.markSequence({ pageId: page.id, orderBy: spec.orderBy });
      }
      for (const action of spec.actions ?? []) {
        if (!['viewer', 'contributor', 'editor', 'owner'].includes(action.minimumRole))
          throw new TypeError('Invalid action minimum role.');
        const floor = input.minimumRole ?? 'viewer';
        page = await host.actions.bind(tx, schemas, {
          pageId: page.id,
          expectedVersion: page.version,
          instanceId: action.instanceId,
          definition: local.test(action.definition) ? `${owner}/${action.definition}` : action.definition,
          revision: action.revision,
          minimumRole: knowledgeRoleAtLeast(action.minimumRole, floor) ? action.minimumRole : floor,
          action: action.action,
        });
      }
      receipt.pages.push({
        id: page.id,
        parentId: destination.id,
        key: slot,
        version: page.version,
        definition,
        revision: ref.revision,
        instanceId: ref.instanceId,
      });
      const keys = new Set<string>();
      for (const child of spec.children ?? []) {
        if (keys.has(child.key) || !local.test(child.key)) throw new KnowledgeConflictError('child key');
        keys.add(child.key);
        if (child.deferred) {
          const resolved = resolveTemplate(host, child, owner);
          receipt.deferred.push({
            parentId: page.id,
            key: child.key,
            instanceId: child.instanceId,
            definition: resolved.definition,
            revision: child.revision,
            parameters: child.parameters,
          });
        } else await expand(child, child.parameters, child.key, page, owner);
      }
      active.delete(definition);
    }
    if (publish) {
      await expand(input, input.parameters, input.key, parent);
      const installed: KnowledgePage[] = [];
      for (const row of receipt.pages) {
        const page = await tx.getPage({ id: row.id, read: 'all' });
        if (!page) throw new KnowledgeConflictError('installation page');
        await syncKnowledgePageBodyLinks(tx, page);
        row.version = page.version;
        installed.push(page);
      }
      await refreshKnowledgeLinksTo(tx, installed);
    } else {
      const { template } = resolveTemplate(host, input);
      if (template.destination && template.destination !== scope.address)
        throw new KnowledgeConflictError('template destination');
      if ((await toStandardSchema(template.parameters)['~standard'].validate(input.parameters)).issues)
        throw new TypeError('Invalid template parameters.');
      receipt.status = 'pending';
    }
    if (!(await ledger.insert(publish ? key : `pending:${key}`, encodeCoordination({ digest, receipt }))))
      throw new KnowledgeConflictError('installation race');
    return receipt;
  });
}
