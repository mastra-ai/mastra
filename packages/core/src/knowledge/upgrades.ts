import { createHash } from 'node:crypto';
import { toStandardSchema } from '../schema';
import { KnowledgeConflictError, KnowledgeUnsupportedCapabilityError } from '../storage/domains/knowledge';
import { encodeCoordination } from './coordination';
import { knowledgeRoleAtLeast } from './declarations';
import type { KnowledgeRole } from './declarations';
import { checkInstallationAccess, resolveTemplate } from './installations';
import type { InstallationHost, InstallKnowledgeTemplate, KnowledgeInstallation } from './installations';
import { refreshKnowledgeLinksTo, syncKnowledgePageBodyLinks } from './links';
import { pageRecord } from './page-record';
import { KnowledgeRun } from './run';

export interface TemplateUpgrade {
  installation: InstallKnowledgeTemplate;
  revision: string;
  previousReview?: string;
}
export interface TemplateReview {
  digest: string;
  permissions: Array<{ pageId: string; action: string | null; from: KnowledgeRole; to: KnowledgeRole }>;
}
const hash = (value: unknown) => createHash('sha256').update(encodeCoordination(value)).digest('hex');

export async function upgradeTemplate(host: InstallationHost, request: TemplateUpgrade, approval?: TemplateReview) {
  const { input, review } = structuredClone({ input: request, review: approval });
  const original = input.installation;
  const caps = host.storage.getCapabilities();
  if (!caps.coordinationV1 || !caps.supportsTransactions || !caps.pageRecordsV1 || host.storage.coordination)
    throw new KnowledgeUnsupportedCapabilityError('template upgrades');
  return host.storage.transaction(async tx => {
    const ledger = tx.coordination;
    if (!ledger) throw new KnowledgeUnsupportedCapabilityError('coordination ledger');
    const run = await KnowledgeRun.start(host.runtime.forTransaction(tx), tx, undefined, {
      principals: original.principals,
    });
    const parent = await tx.getPage({ id: original.parentId, read: run.directRead });
    if (!parent || parent.deletedAt || !(await run.canReadPage(parent)))
      throw new KnowledgeConflictError('upgrade destination');
    const scope = await run.scopeOf(parent);
    if ((await run.roleOn(scope)) !== 'owner') throw new KnowledgeConflictError('upgrade owner');
    await run.requirePageRole(scope, parent, 'owner');
    const stored = await ledger.read(`installation:${original.requestId}`);
    const saved = stored && JSON.parse(stored);
    if (!saved || saved.digest !== hash(original) || saved.receipt.status !== 'ready')
      throw new KnowledgeConflictError('ready installation');
    const initial: KnowledgeInstallation = saved.receipt;
    const prefix = `upgrade:${initial.id}:`;
    const prior =
      input.previousReview === undefined ? null : await ledger.read(`${prefix}review:${input.previousReview}`);
    if (input.previousReview !== undefined && !prior) throw new KnowledgeConflictError('previous review');
    const before: KnowledgeInstallation = prior ? JSON.parse(prior).receipt : initial;
    const successor = `${prefix}after:${input.previousReview ?? 'initial'}`;
    const applied = await ledger.read(successor);
    if (applied) {
      const result = JSON.parse(applied);
      if (
        !review ||
        result.request !== hash(input) ||
        result.digest !== review.digest ||
        encodeCoordination(result.permissions) !== encodeCoordination(review.permissions)
      )
        throw new KnowledgeConflictError('superseded review');
      await checkInstallationAccess(run, result.receipt, parent.scopeId);
      return result as {
        request: string;
        receipt: KnowledgeInstallation;
        digest: string;
        permissions: TemplateReview['permissions'];
      };
    }
    if (!input.revision || before.revision === input.revision) throw new KnowledgeConflictError('new revision');
    const receipt: KnowledgeInstallation = { ...before, revision: input.revision, pages: [], deferred: [] };
    const permissions: TemplateReview['permissions'] = [];
    const schemas = host.schemas.forTransaction(tx);
    const changes = [];
    const formerNames: string[] = [];
    const pending = [{ ...original, revision: input.revision }];
    while (pending.length) {
      const ref = pending.pop()!;
      const row = before.pages.find(p => p.parentId === ref.parentId && p.key === ref.key);
      const { template, definition, owner } = resolveTemplate(host, ref);
      if (
        !row ||
        row.definition !== definition ||
        row.instanceId !== ref.instanceId ||
        (template.destination && template.destination !== scope.address)
      )
        throw new KnowledgeConflictError('template shape');
      const page = await tx.getPage({ id: row.id, read: run.directRead });
      if (
        !page ||
        page.deletedAt ||
        page.version !== row.version ||
        page.parentId !== row.parentId ||
        page.scopeId !== parent.scopeId ||
        !(await run.canReadPage(page))
      )
        throw new KnowledgeConflictError('local edit or move');
      await run.requirePageRole(scope, page, 'owner');
      const parsed = await toStandardSchema(template.parameters)['~standard'].validate(ref.parameters);
      if (parsed.issues) throw new TypeError('Invalid upgrade parameters.');
      const spec = structuredClone(template.build(parsed.value));
      const seq = await tx.sequences?.getSequence({ pageId: page.id });
      if (
        !spec.name.trim() ||
        !spec.properties ||
        spec.schema !== page.schema ||
        spec.type !== page.type ||
        seq?.orderBy !== spec.orderBy
      )
        throw new KnowledgeConflictError('page shape');
      const record = await pageRecord(
        tx,
        schemas,
        { properties: spec.properties },
        { current: page, expectedVersion: row.version, host: true },
      );
      if (!record?.schemaBinding?.strict) throw new KnowledgeConflictError('strict schema');
      const existing = new Map(page.actionBindings?.map(b => [b.action, b]));
      const actions = (spec.actions ?? []).map(a => {
        const action = a.action ?? null;
        const old = existing.get(action);
        const qualified = a.definition.includes('/') ? a.definition : `${owner}/${a.definition}`;
        if (
          !old ||
          old.definition !== qualified ||
          old.instanceId !== a.instanceId ||
          !host.actions.resolve({ ...a, definition: qualified }) ||
          !['owner', 'editor', 'contributor', 'viewer'].includes(a.minimumRole)
        )
          throw new KnowledgeConflictError('obsolete binding');
        existing.delete(action);
        const floor = original.minimumRole ?? 'viewer';
        const minimumRole = knowledgeRoleAtLeast(a.minimumRole, floor) ? a.minimumRole : floor;
        if (old.minimumRole !== minimumRole)
          permissions.push({ pageId: page.id, action, from: old.minimumRole, to: minimumRole });
        return {
          instanceId: a.instanceId,
          definition: qualified,
          revision: a.revision,
          minimumRole,
          replaceBindingId: old.id,
          ...(action !== null && { action }),
        };
      });
      if (existing.size) throw new KnowledgeConflictError('missing binding');
      const next = { ...row, revision: ref.revision };
      receipt.pages.push(next);
      if (page.name !== spec.name) formerNames.push(page.name);
      changes.push({ row: next, name: spec.name, body: spec.body ?? '', record, actions });
      const keys = new Set<string>();
      for (const child of spec.children ?? []) {
        if (keys.has(child.key)) throw new KnowledgeConflictError('duplicate child');
        keys.add(child.key);
        const childRef = {
          parentId: page.id,
          key: child.key,
          definition: resolveTemplate(host, child, owner).definition,
          instanceId: child.instanceId,
          revision: child.revision,
          parameters: child.parameters,
        };
        if (child.deferred) {
          if (
            !before.deferred.some(
              d =>
                d.parentId === page.id &&
                d.key === child.key &&
                d.definition === childRef.definition &&
                d.instanceId === child.instanceId,
            )
          )
            throw new KnowledgeConflictError('deferred shape');
          receipt.deferred.push(childRef);
        } else pending.push({ ...original, ...childRef });
      }
    }
    if (before.pages.length !== changes.length || before.deferred.length !== receipt.deferred.length)
      throw new KnowledgeConflictError('missing children');
    const digest = hash({ input, receipt, changes, permissions });
    if (!review)
      return {
        digest,
        permissions,
        deferred: receipt.deferred,
        changes: changes.map(({ row, name, body, record, actions }) => ({
          row,
          name,
          body,
          properties: record.properties,
          actions,
        })),
      };
    if (review.digest !== digest || encodeCoordination(review.permissions) !== encodeCoordination(permissions))
      throw new KnowledgeConflictError('review digest or permission changes');
    const pages = [];
    for (const change of changes) {
      const { row, record, actions, name, body } = change;
      let updated = await tx.updatePage({
        id: row.id,
        expectedVersion: row.version,
        name,
        body,
        record,
        provenance: { author: `installation:${receipt.id}` },
      });
      for (const action of actions)
        updated = await host.actions.bind(tx, schemas, { ...action, pageId: row.id, expectedVersion: updated.version });
      pages.push(updated);
      row.version = updated.version;
    }
    for (const page of pages) await syncKnowledgePageBodyLinks(tx, page);
    if (formerNames.length) await refreshKnowledgeLinksTo(tx, pages, { formerNames });
    const result = { request: hash(input), receipt, digest, permissions };
    const encoded = encodeCoordination(result);
    if (!(await ledger.insert(successor, encoded)) || !(await ledger.insert(`${prefix}review:${digest}`, encoded)))
      throw new KnowledgeConflictError('upgrade race');
    return result;
  });
}
