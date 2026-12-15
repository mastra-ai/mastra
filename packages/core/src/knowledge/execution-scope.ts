import { KnowledgeConflictError } from '../storage/domains/knowledge';
import type { KnowledgeActionBinding, KnowledgePage } from '../storage/domains/knowledge/pages';
import { coordinateKnowledge } from './coordination';
import { knowledgeRoleAtLeast } from './declarations';
import { resolveKnowledgeBodyKeyRefs, syncKnowledgePageBodyLinks } from './links';
import { pageRecord } from './page-record';
import type { KnowledgeRun } from './run';
import type { KnowledgeSchemaRuntime } from './schema-runtime';

/** Only the dispatcher owns commit. The importer can propose one body edit, never activate a principal. */
export function executionScope(
  run: KnowledgeRun,
  binding: KnowledgeActionBinding,
  grant: NonNullable<KnowledgeActionBinding['execution']>,
  source: KnowledgePage,
  invocationId: string,
  signal: AbortSignal,
  schemas?: KnowledgeSchemaRuntime,
) {
  let sealed = false;
  let pending: { version: number; body: string } | undefined;
  const executor = `binding:${binding.delegate?.bindingId ?? binding.id}`;
  const caller = JSON.stringify(run.principals);
  return {
    submission: Object.freeze({
      stage(targetId: string, version: number, body: string) {
        if (
          sealed ||
          signal.aborted ||
          pending ||
          targetId !== grant.targetId ||
          !Number.isSafeInteger(version) ||
          version < 1 ||
          typeof body !== 'string'
        )
          throw new KnowledgeConflictError('submission');
        pending = { version, body };
      },
    }),
    seal() {
      sealed = true;
    },
    async commit(start: (tx: KnowledgeRun['storage']) => Promise<KnowledgeRun>, nested?: { check(): void }) {
      const edit = pending;
      if (!edit) throw new KnowledgeConflictError('missing submission');
      let committed: KnowledgePage | undefined;
      await coordinateKnowledge(
        run.storage,
        {
          key: invocationId,
          caller,
          operation: binding.definition,
          target: grant.targetId,
          version: edit.version,
          args: { body: edit.body, executor },
        },
        {
          policyRevision: binding.id,
          authorize: async tx => {
            if (signal.aborted) return false;
            nested?.check();
            const live = await start(tx);
            if (JSON.stringify(live.principals) !== caller) return false;
            const origin = await tx.getPage({ id: source.id, read: live.directRead });
            const target = await tx.getPage({ id: grant.targetId, read: live.directRead });
            if (!origin) return false;
            const role = await live.runtime.pageRoleOn(live.principals, await live.scopeOf(origin), origin);
            const recipient = origin.actionBindings?.find(b => b.id === binding.delegate?.bindingId);
            if (
              !knowledgeRoleAtLeast(role, binding.minimumRole) ||
              (binding.delegate && (!recipient || !knowledgeRoleAtLeast(role, recipient.minimumRole)))
            )
              return false;
            return (
              origin.version === source.version &&
              origin.scopeId === grant.scopeId &&
              origin.parentId === grant.sourceParent &&
              !!origin.actionBindings?.some(b => b.id === binding.id) &&
              (!binding.delegate ||
                (!!nested &&
                  origin.actionBindings.some(
                    b => b.id === binding.delegate?.bindingId && b.acceptsDelegation && b.pageId === origin.id,
                  ))) &&
              !!target &&
              target.scopeId === grant.scopeId &&
              target.parentId === grant.targetParent &&
              (await live.canReadPage(origin)) &&
              (await live.canReadPage(target))
            );
          },
          apply: async tx => {
            const target = await tx.getPage({ id: grant.targetId, read: 'all' });
            if (!target) throw new KnowledgeConflictError('target');
            const record = await pageRecord(tx, schemas?.forTransaction(tx), {}, { current: target });
            signal.throwIfAborted();
            const { body } = await resolveKnowledgeBodyKeyRefs(tx, (await start(tx)).read, {
              body: edit.body,
              scopeId: target.scopeId,
              parentId: target.parentId ?? target.scopeId,
              self: { id: target.id, key: target.key, name: target.name },
            });
            const updated = await tx.updatePage({
              id: target.id,
              expectedVersion: edit.version,
              body,
              record,
              provenance: { author: executor },
            });
            await syncKnowledgePageBodyLinks(tx, updated);
            committed = updated;
            if (
              !tx.coordination ||
              !(await tx.coordination.insert(
                `execution:${invocationId}`,
                JSON.stringify({
                  caller,
                  executor,
                  bindingId: binding.id,
                  target: target.id,
                  version: updated.version,
                }),
              ))
            )
              throw new KnowledgeConflictError('audit');
            signal.throwIfAborted();
            nested?.check();
            return updated.version;
          },
        },
      );
      return committed;
    },
  };
}
