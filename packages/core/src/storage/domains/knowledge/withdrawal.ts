import type { KnowledgeImporterOp } from '../../../knowledge/importers/types';
import { KnowledgeUnsupportedCapabilityError } from './base';
import type { KnowledgeStorage } from './base';
import type { KnowledgePageWrite } from './pages';
import { KnowledgeWithdrawnError, requireLedger } from './withdrawal-ledger';

type Resolver = (sourceId: string, externalId?: string) => string | Promise<string>;
export function withdrawalResolver(
  key: CryptoKey,
  config: { tenant: string; provider: string; namespace: string; keyVersion: string },
): Resolver {
  const { tenant, provider, namespace, keyVersion } = config;
  if (
    key.extractable ||
    key.algorithm.name !== 'HMAC' ||
    !('hash' in key.algorithm) ||
    (key.algorithm.hash as Algorithm).name !== 'SHA-256'
  )
    throw new KnowledgeUnsupportedCapabilityError('withdrawal key');
  return async (id, externalId) => {
    const fields = [
      'withdrawal-v1',
      keyVersion,
      tenant,
      provider,
      namespace,
      externalId === undefined ? 'page' : 'item',
      id,
      ...(externalId === undefined ? [] : [externalId]),
    ];
    if (fields.some(value => !value || /[\uD800-\uDFFF]/u.test(value))) return unsupported();
    const data = fields.map(value => new TextEncoder().encode(value));
    const bytes = new Uint8Array(data.reduce((n, b) => n + 4 + b.length, 0));
    let offset = 0;
    for (const value of data) {
      new DataView(bytes.buffer).setUint32(offset, value.length);
      bytes.set(value, offset + 4);
      offset += 4 + value.length;
    }
    const signature = await crypto.subtle.sign('HMAC', key, bytes);
    return Array.from(new Uint8Array(signature), b => b.toString(16).padStart(2, '0')).join('');
  };
}
const operations = new Set<PropertyKey>([
  'getBinding',
  'setBindingAnchor',
  'listBindings',
  'retireBinding',
  'startRun',
  'getRun',
  'listRuns',
  'requestCancel',
  'heartbeat',
  'abandonRun',
  'lockRun',
  'getFlush',
  'recordFlush',
  'finishRun',
  'deleteNode',
  'markLinkingNodesUnsettled',
  'getState',
  'setState',
  'recordRunChange',
  'recordRunChanges',
  'listRunChanges',
  'readWriterGuard',
  'lockWriterGuard',
  'markFirstWrite',
  'advanceWriterGuard',
]);
const nodeReads = new Set<PropertyKey>([
  'getNode',
  'getNodes',
  'getNodeByPage',
  'getNodesByPages',
  'listNodes',
  'findNodeByAlias',
  'listLinkingNodes',
]);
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

export async function linkImportedItem(tx: KnowledgeStorage, sequenceId: string, sourceId: string, externalId: string) {
  const resolve: Resolver | undefined = Reflect.get(tx, resolver);
  if (!resolve) return;
  const entity = item(sequenceId, externalId);
  const ledger = requireLedger(tx);
  await ledger.link(entity, await resolve(sourceId, externalId));
  await ledger.capture(entity);
}

export async function checkImportSources(tx: KnowledgeStorage, ops: KnowledgeImporterOp[]) {
  const resolve: Resolver | undefined = Reflect.get(tx, resolver);
  if (!resolve) {
    if (guarded.size && guarded.has(tx.getStorageIsolationKey())) return unsupported();
    return;
  }
  const keys = new Set<string>();
  for (const op of ops) {
    if ('sequence' in op) {
      keys.add(await resolve(op.sequence));
      keys.add(await resolve(op.sequence, op.op === 'sequenceItem' ? op.sequenceItem.externalId : op.externalId));
    } else keys.add(await resolve(op.op === 'remove' ? op.sourceId : op.item.sourceId));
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
        const result = await write(tx);
        const ledger = requireLedger(tx).inTransaction(tx);
        for (const entity of entities) await ledger.capture(entity);
        if (
          entities.length &&
          result &&
          typeof result === 'object' &&
          'id' in result &&
          typeof result.id === 'string'
        ) {
          if ('pageId' in result) await ledger.capture(note(result.id));
          else if ('scopeId' in result) await ledger.capture(page(result.id));
        }
        return result;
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
          if (!sequenceReads.has(key)) return unsupported;
          return (...args: unknown[]) =>
            run([], async tx => {
              if (await requireLedger(tx).hasWithdrawals()) return unsupported();
              return Reflect.apply(method, tx.sequences, args);
            });
        },
      });
    const ledger = requireLedger(raw).inTransaction(raw);
    const importers =
      raw.importers &&
      new Proxy(raw.importers, {
        get(target, key) {
          const method = Reflect.get(target, key);
          if (typeof method !== 'function') return method;
          if (key === 'init') return method.bind(target);
          if (key === 'registerBinding')
            return (input: { id: string; importer: string; target: string }) =>
              run([], async tx => {
                await requireLedger(tx).bind(input.id, await resolve(JSON.stringify(['binding', input.importer])));
                return tx.importers!.registerBinding(input);
              });
          if (key === 'saveNode' || key === 'writeNodes')
            return (
              input: Parameters<typeof target.saveNode>[0] | Parameters<NonNullable<typeof target.writeNodes>>[0],
            ) => {
              const nodes = 'saves' in input ? input.saves : [input];
              return run(
                nodes.map(n => page(n.pageId)),
                async tx => {
                  const records = requireLedger(tx);
                  const keys = [];
                  for (const node of nodes) {
                    const digest = await resolve(node.sourceId);
                    if (!digest) return unsupported();
                    keys.push(digest);
                  }
                  await records.check([], keys);
                  await Reflect.apply(tx.importers![key]!, tx.importers, [input]);
                  for (const [i, node] of nodes.entries()) await records.link(page(node.pageId), keys[i]!);
                },
              );
            };
          if (nodeReads.has(key))
            return (...args: unknown[]) =>
              run([], async tx => {
                if (await requireLedger(tx).hasWithdrawals()) return unsupported();
                return Reflect.apply(method, tx.importers, args);
              });
          return operations.has(key) ? method.bind(target) : unsupported;
        },
      });
    const checked = new Proxy(raw, {
      get(target, key) {
        if (key === 'withdrawals') return ledger;
        if (key === 'importers') return importers;
        if (key === resolver) return resolve;
        if (key === 'sequences') return sequences;
        if (Object.hasOwn(writes, key)) return Reflect.get(writes, key);
        const value = Reflect.get(target, key);
        if (typeof value !== 'function') return value;
        if (!reads.has(key)) return unsupported;
        if (['getStorageIsolationKey', 'getCapabilities', 'lockStructure', 'inspectSchema'].includes(String(key)))
          return value.bind(target);
        return (...args: unknown[]) =>
          run([], async tx => {
            const records = requireLedger(tx);
            if (!(await records.hasWithdrawals())) return Reflect.apply(Reflect.get(tx, key), tx, args);
            if (key === 'getScopesByAddress') {
              const scopes = await tx.getScopesByAddress(args[0] as string[]);
              await records.check(scopes.map(s => page(s.id)));
              return scopes;
            }
            if (key !== 'getPage' && key !== 'getPageByPath' && key !== 'getNote') return unsupported();
            const row = await Reflect.apply(Reflect.get(tx, key), tx, args);
            if (!row) return row;
            try {
              await records.check(key === 'getNote' ? [note(row.id), page(row.pageId)] : [page(row.id)]);
              return row;
            } catch (error) {
              if (error instanceof KnowledgeWithdrawnError) return null;
              throw error;
            }
          });
      },
    });
    return checked;
  }
  return view(store, false);
}
