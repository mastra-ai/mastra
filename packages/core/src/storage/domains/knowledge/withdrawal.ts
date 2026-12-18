import type { KnowledgeImporterOp } from '../../../knowledge/importers/types';
import { KnowledgeUnsupportedCapabilityError } from './base';
import type { KnowledgeStorage } from './base';
import type { KnowledgePageWrite } from './pages';
import { requireLedger } from './withdrawal-ledger';

type Resolver = (sourceId: string, externalId?: string) => string;
// New adapter methods must be classified before they can run on a checked view.
const reads = new Set<PropertyKey>([
  'getStorageIsolationKey',
  'getCapabilities',
  'lockStructure',
  'inspectSchema',
  'readIndexRecords',
  'listIndexRecords',
  'getScopeDeclarations',
  'getSchemas',
  'getScopesByAddress',
  'listScopeDeclarations',
  'listChildScopes',
  'countChildScopes',
  'getPage',
  'getPages',
  'getPageParents',
  'getPageByPath',
  'findPagesByName',
  'listChildPages',
  'listPages',
  'getNote',
  'countChildPages',
  'listPageBodyLinkSources',
  'countPageLinks',
  'listPageLinks',
  'listItemLinkWindow',
  'listItemLinksTo',
  'countNotes',
  'listNotes',
  'listNotesMentioning',
  'searchPages',
  'listPageActivity',
  'listPins',
  'getPageChains',
  'getPagesByPaths',
  'getPagesAtPaths',
  'listPinsByTier',
  'getLastChildPositions',
  'listNotesByPages',
  'getPageSubtrees',
  'findPagesByNames',
  'listPageBodyLinkSourcesByRef',
  'getPageActivityBoundary',
]);
const sequenceReads = new Set<PropertyKey>([
  'getSequence',
  'listSequenceSummaries',
  'getItemsByExternalId',
  'getItem',
  'listItems',
  'searchItems',
  'getItemLinkRevisions',
  'listItemLinkSources',
  'listImporterSchemas',
]);
const resolver = Symbol('withdrawal resolver');
// Only the internal conformance seam registers namespaces. Ordinary hosts remain inactive.
const guarded = new Set<unknown>();
async function unsupported(): Promise<never> {
  throw new KnowledgeUnsupportedCapabilityError('withdrawal-safe mutation');
}
const page = (id: string) => ({ kind: 'page' as const, id });
const note = (id: string) => ({ kind: 'note' as const, id });
const item = (id: string, externalId: string) => ({ kind: 'item' as const, id, externalId });
type Entity = ReturnType<typeof page | typeof note | typeof item>;

export async function checkImportSources(tx: KnowledgeStorage, ops: KnowledgeImporterOp[]) {
  const resolve: Resolver | undefined = Reflect.get(tx, resolver);
  if (!resolve) {
    if (guarded.size && guarded.has(tx.getStorageIsolationKey())) return unsupported();
    return;
  }
  const keys = new Set<string>();
  for (const op of ops) {
    if ('sequence' in op) {
      keys.add(resolve(op.sequence));
      keys.add(resolve(op.sequence, op.op === 'sequenceItem' ? op.sequenceItem.externalId : op.externalId));
    } else keys.add(resolve(op.op === 'remove' ? op.sourceId : op.item.sourceId));
  }
  if ([...keys].some(key => !key)) return unsupported();
  await requireLedger(tx).check([], [...keys]);
}

function batch(write: KnowledgePageWrite): Entity[] {
  switch (write.op) {
    case 'add-note':
    case 'remove-note':
      return [note(write.id), page(write.pageId)];
    case 'replace-links':
      return [page(write.pageId)];
    case 'create':
    case 'move':
      return [page(write.id), page(write.parentId)];
    default:
      return [page(write.id)];
  }
}

/** Internal conformance seam. No public config can enable withdrawal. */
export async function withWithdrawalChecks(store: KnowledgeStorage, resolve: Resolver): Promise<KnowledgeStorage> {
  await requireLedger(store).requireReady();
  if (typeof resolve !== 'function') return unsupported();
  guarded.add(store.getStorageIsolationKey());
  function view(raw: KnowledgeStorage, inside: boolean): KnowledgeStorage {
    const transaction: KnowledgeStorage['transaction'] = (fn, options) =>
      raw.transaction(async tx => {
        await tx.lockStructure();
        return fn(view(tx, true));
      }, options);
    const run = <T>(entities: Entity[], write: (tx: KnowledgeStorage) => Promise<T>) => {
      const apply = async (tx: KnowledgeStorage) => {
        await requireLedger(tx).check(entities);
        for (const entity of entities) {
          if (entity.kind !== 'note') continue;
          const record = await tx.getNote({ id: entity.id, read: 'all', includeDeleted: true });
          if (record) await requireLedger(tx).check([page(record.pageId)]);
        }
        return write(tx);
      };
      return inside
        ? apply(raw)
        : raw.transaction(async tx => {
            await tx.lockStructure();
            return apply(tx);
          });
    };
    const rowLock = <T>(lock: () => Promise<T>) => {
      if (!inside) return unsupported();
      return requireLedger(raw).lock().then(lock);
    };
    const writes: Partial<KnowledgeStorage> = {
      lockPages: ids => rowLock(() => raw.lockPages(ids)),
      lockSubtree: id => rowLock(() => raw.lockSubtree(id)),
      lockScopeDeletion: input => rowLock(() => raw.lockScopeDeletion(input)),
      mergePages: unsupported,
      retireScope: unsupported,
      deleteScopeChunk: unsupported,
      renameScopeDeclaration: unsupported,
      materializeScope: input =>
        run(input.parentId ? [page(input.parentId)] : [], async tx => {
          if (input.children?.length || input.pages?.length) return unsupported();
          const existing = await tx.getScopesByAddress([input.address]);
          await requireLedger(tx).check(existing.map(scope => page(scope.id)));
          return tx.materializeScope(input);
        }),
      replacePageBodyLinks: input => run([page(input.pageId)], tx => tx.replacePageBodyLinks(input)),
      transaction,
      createPage: input =>
        run([page(input.parentId), ...(input.id ? [page(input.id)] : [])], tx => tx.createPage(input)),
      updatePage: input => run([page(input.id)], tx => tx.updatePage(input)),
      movePage: input => run([page(input.id), page(input.parentId)], tx => tx.movePage(input)),
      deletePage: input => run([page(input.id)], tx => tx.deletePage(input)),
      addNote: input => run([page(input.pageId), ...(input.id ? [note(input.id)] : [])], tx => tx.addNote(input)),
      restampNote: input => run([note(input.id)], tx => tx.restampNote(input)),
      restoreNote: input => run([note(input.id)], tx => tx.restoreNote(input)),
      removeNote: input => run([note(input.id)], tx => tx.removeNote(input)),
      createSequencePage: input =>
        run([page(input.page.parentId), ...(input.page.id ? [page(input.page.id)] : [])], tx =>
          tx.createSequencePage(input),
        ),
      writeSequenceItems: input =>
        run([page(input.pageId), ...input.write.items.map(i => item(input.pageId, i.externalId))], tx =>
          tx.writeSequenceItems(input),
        ),
    };
    if (raw.applyPageWrites)
      writes.applyPageWrites = input => run(input.writes.flatMap(batch), tx => tx.applyPageWrites!(input));
    const sequences =
      raw.sequences &&
      new Proxy(raw.sequences, {
        get(target, key) {
          const method = Reflect.get(target, key);
          if (key === 'replaceItemLinks' || key === 'purgeItems') return unsupported;
          if (key === 'lockSequence')
            return (input: { sequenceId: string }) => rowLock(() => target.lockSequence(input));
          if (key === 'markSequence')
            return (input: { pageId: string }) => run([page(input.pageId)], tx => tx.sequences!.markSequence(input));
          if (key === 'upsertItem' || key === 'removeItem' || key === 'upsertItems' || key === 'removeItems') {
            return (input: { sequenceId: string } & ({ externalId: string } | { items: { externalId: string }[] })) => {
              const ids = 'items' in input ? input.items : [input];
              return run([page(input.sequenceId), ...ids.map(i => item(input.sequenceId, i.externalId))], tx =>
                Reflect.apply(tx.sequences![key], tx.sequences, [input]),
              );
            };
          }
          if (typeof method !== 'function') return method;
          return sequenceReads.has(key) ? method.bind(target) : unsupported;
        },
      });
    const checked = new Proxy(raw, {
      get(target, key) {
        if (key === resolver) return resolve;
        if (key === 'sequences') return sequences;
        if (Object.hasOwn(writes, key)) return Reflect.get(writes, key);
        const value = Reflect.get(target, key);
        if (typeof value !== 'function') return value;
        return reads.has(key) ? value.bind(target) : unsupported;
      },
    });
    return checked;
  }
  return view(store, false);
}
