import { snapshotOperations } from '../../../knowledge/archive/evidence';
import { SETTLE_MAX_TIMEOUTS, settleTimeouts } from '../../../knowledge/importers/settle-timeouts';
import type {
  KnowledgeImporterFlush,
  KnowledgeImporterFlushReceipt,
  KnowledgeImporterOp,
} from '../../../knowledge/importers/types';
import { KnowledgeConflictError, KnowledgeUnsupportedCapabilityError } from './base';
import type { KnowledgeStorage } from './base';
import type { KnowledgeImporterRunRecord } from './importers';
import type { KnowledgePageWrite } from './pages';
import {
  boundImporter,
  requireLedger,
  KnowledgeWithdrawnError,
  KnowledgeWithdrawalReadError,
} from './withdrawal-ledger';
import type { Resolver } from './withdrawal-ledger';

import { withdrawalRead } from './withdrawal-reads';
export { withdrawalResolver } from './withdrawal-ledger';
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
  'now',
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
  'lockStructure',
  'inspectSchema',
  'verifyKnowledgeLimits',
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
const strictReaders = new WeakMap<KnowledgeStorage, <T>(fn: (store: KnowledgeStorage) => Promise<T>) => Promise<T>>();
export function checkedLinkRead<T>(
  storage: KnowledgeStorage,
  fn: (store: KnowledgeStorage, checked: boolean) => Promise<T>,
) {
  const reader = strictReaders.get(storage);
  if (reader) return reader(tx => fn(tx, true));
  if (guarded.size && guarded.has(storage.getStorageIsolationKey())) throw new KnowledgeWithdrawalReadError();
  return fn(storage, false);
}
const guarded = new Set<unknown>();
const archives = new WeakMap<KnowledgeStorage, ReturnType<typeof snapshotOperations>>();
export function archiveOperations(store: KnowledgeStorage, requireChecked = false) {
  const operations = archives.get(store);
  if (operations) return operations;
  if (requireChecked || strictReaders.has(store) || guarded.has(store.getStorageIsolationKey()))
    throw new KnowledgeWithdrawalReadError();
  return snapshotOperations(store);
}
async function unsupported(): Promise<never> {
  throw new KnowledgeUnsupportedCapabilityError('withdrawal-safe mutation');
}
const page = (id: string) => ({ kind: 'page' as const, id });
const note = (id: string) => ({ kind: 'note' as const, id });
const item = (id: string, externalId: string) => ({ kind: 'item' as const, id, externalId });
type Entity = ReturnType<typeof page | typeof note | typeof item>;

export async function checkItemOwners(tx: KnowledgeStorage, bindingId: string, ops: KnowledgeImporterOp[]) {
  const resolve: Resolver | undefined = Reflect.get(tx, resolver);
  if (!resolve) return;
  for (const op of ops) {
    if (!('sequence' in op)) continue;
    const node = await tx.importers!.getNode(bindingId, op.sequence);
    if (!node) continue;
    const externalId = op.op === 'sequenceItem' ? op.sequenceItem.externalId : op.externalId;
    const existing = await tx.sequences!.getItemsByExternalId({ sequenceId: node.pageId, externalIds: [externalId] });
    await requireLedger(tx).assertOwner(
      item(node.pageId, externalId),
      await resolve(op.sequence, externalId),
      existing.has(externalId),
    );
  }
}
export async function linkImportedItem(tx: KnowledgeStorage, sequenceId: string, sourceId: string, externalId: string) {
  const resolve: Resolver | undefined = Reflect.get(tx, resolver);
  if (!resolve) return;
  const entity = item(sequenceId, externalId);
  const ledger = requireLedger(tx);
  await ledger.link(entity, await resolve(sourceId, externalId));
  await ledger.capture(entity);
}

// A verified flush already holds the structure lock. Never reopen the root store to resolve its schema.
const flushSchemaReaders = new WeakMap<KnowledgeStorage, (name: string) => Promise<Record<string, unknown>>>();
export function verifiedImportSchema(storage: KnowledgeStorage, name: string) {
  return flushSchemaReaders.get(storage)?.(name);
}

// Only checked transaction views participate. Never expose their underlying importer store.
const flushTransactions = new WeakMap<KnowledgeStorage, { raw: KnowledgeStorage; view: () => KnowledgeStorage }>();
// Only a successful registration under the writer guard permits lease reclamation.
const lockedRegistrations = new WeakMap<KnowledgeStorage, string | null>();
export async function verifiedRunningImportIds(tx: KnowledgeStorage, bindingId: string): Promise<string[]> {
  const importers = flushTransactions.get(tx)?.raw.importers;
  if (!importers || lockedRegistrations.get(tx) !== bindingId) throw new KnowledgeWithdrawalReadError();
  // Skipped starts may bury the sole running lease past the default window. A completed
  // run rules out older live leases, except when timestamps tie at adapter precision.
  for (let limit = 50; ; limit *= 2) {
    const rows = await importers.listRuns(bindingId, { limit });
    if (rows.some(row => row.bindingId !== bindingId)) throw new KnowledgeWithdrawalReadError();
    const running = rows.filter(row => row.status === 'running');
    if (running.length || rows.length < limit) return running.map(row => row.id);
    const oldest = rows[rows.length - 1]!.startedAt;
    if (rows.some(row => row.status !== 'skipped' && row.startedAt > oldest)) return [];
  }
}
export function isCheckedImportTransaction(tx: KnowledgeStorage) {
  return flushTransactions.has(tx);
}
// Only the locked host may reduce the last receipt and reserved state to chaining flags.
export async function verifiedImportCompletion(tx: KnowledgeStorage, locked: KnowledgeImporterRunRecord) {
  const importers = flushTransactions.get(tx)?.raw.importers;
  if (!importers || !lockedRegistrations.has(tx)) throw new KnowledgeWithdrawalReadError();
  const run = await importers.getRun(locked.id);
  if (
    !run ||
    run.id !== locked.id ||
    run.status !== 'running' ||
    run.bindingId !== locked.bindingId ||
    run.generation !== locked.generation ||
    run.lastSeq !== locked.lastSeq
  )
    throw new KnowledgeWithdrawalReadError();
  const binding = await importers.getBinding(run.bindingId);
  if (!binding || binding.id !== run.bindingId) throw new KnowledgeWithdrawalReadError();
  await requireLedger(tx).requireBinding(binding.id, binding.importer);
  const last = run.lastSeq > 0 ? await importers.getFlush(run.id, run.generation, run.lastSeq) : null;
  if (
    run.lastSeq > 0 &&
    (!last || last.runId !== run.id || last.generation !== run.generation || last.seq !== run.lastSeq)
  )
    throw new KnowledgeWithdrawalReadError();
  const receipt = last?.receipt as KnowledgeImporterFlushReceipt | undefined;
  return {
    pending: receipt?.pending === true,
    linksPending: (receipt?.linksPending ?? 0) > 0,
    gaveUp: settleTimeouts(await importers.getState(binding.id), run.id) >= SETTLE_MAX_TIMEOUTS,
  };
}

export async function verifiedImportFlush(
  tx: KnowledgeStorage,
  flush: Pick<KnowledgeImporterFlush, 'runId' | 'generation' | 'seq' | 'digest'>,
  check: (bindingId: string) => Promise<string>,
) {
  const transaction = flushTransactions.get(tx);
  const importers = transaction?.raw.importers;
  if (!transaction || !importers) return undefined;
  const { runId, generation, seq, digest } = flush;
  const run = await importers.getRun(runId);
  if (
    !run ||
    run.id !== runId ||
    run.generation !== generation ||
    !run.bindingId ||
    (await check(run.bindingId)) !== run.bindingId
  )
    throw new KnowledgeWithdrawalReadError();
  const stored = await importers.getFlush(runId, generation, seq);
  if (stored && (stored.runId !== runId || stored.generation !== generation || stored.seq !== seq))
    throw new KnowledgeWithdrawalReadError();
  const { bindingId, deadlineAt, heartbeatAt, startedAt } = run;
  const binding = stored ? null : await importers.getBinding(bindingId, { checkRefusals: true });
  // Only the locked write pass can persist refusal metadata, never a receipt lookup.
  const recordRefusals: typeof importers.recordRefusals =
    binding &&
    importers.recordRefusals &&
    lockedRegistrations.has(tx) &&
    run.status === 'running' &&
    seq === run.lastSeq + 1
      ? async input => {
          if (
            input.runId !== runId ||
            input.bindingId !== bindingId ||
            binding.id !== bindingId ||
            input.importer !== binding.importer
          )
            throw new KnowledgeWithdrawalReadError();
          const resolve: Resolver = Reflect.get(tx, resolver);
          const keys = new Set<string>();
          for (const row of input.refused) {
            keys.add(await resolve(row.sourceId));
            if (row.externalId !== null) keys.add(await resolve(row.sourceId, row.externalId));
          }
          if ([...keys].some(key => !key)) return unsupported();
          if (keys.size) await requireLedger(tx).check([], [...keys]);
          await importers.recordRefusals!(input);
        }
      : undefined;
  return {
    storage: transaction.view(),
    peek: { bindingId, deadlineAt, heartbeatAt, startedAt },
    stored: stored && { digest: stored.digest, receipt: stored.digest === digest ? stored.receipt : undefined },
    binding,
    recordRefusals,
  };
}

// Ledger support alone does not mean a host opted into checked reads.
export function requiresImportSourceCheck(tx: KnowledgeStorage) {
  return guarded.size > 0 && guarded.has(tx.getStorageIsolationKey());
}

export async function checkImportSources(tx: KnowledgeStorage, ops: KnowledgeImporterOp[], bindingId?: string) {
  const resolve: Resolver | undefined = Reflect.get(tx, resolver);
  if (!resolve) {
    if (requiresImportSourceCheck(tx)) return unsupported();
    return;
  }
  const importer = boundImporter(resolve);
  if (importer) {
    if (!bindingId) return unsupported();
    await requireLedger(tx).requireBinding(bindingId, importer);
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

/** Wrap each opened store after ledger provisioning. Hosts must route all operations through the returned view. */
export async function withWithdrawalChecks(store: KnowledgeStorage, resolve: Resolver): Promise<KnowledgeStorage> {
  await requireLedger(store).requireReady();
  if (typeof resolve !== 'function') return unsupported();
  const secret = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  guarded.add(store.getStorageIsolationKey());
  const recordsFor = (tx: KnowledgeStorage) => requireLedger(tx).inTransaction(tx, resolve);
  function view(raw: KnowledgeStorage, inside: boolean, strict = false, flush = false): KnowledgeStorage {
    const transaction: KnowledgeStorage['transaction'] = (fn, options) =>
      raw.transaction(async tx => {
        await tx.lockStructure();
        return fn(view(tx, true, strict, flush));
      }, options);
    const run = <T>(entities: Entity[], write: (tx: KnowledgeStorage) => Promise<T>) => {
      const apply = async (tx: KnowledgeStorage) => {
        await recordsFor(tx).check(entities);
        for (const entity of entities) {
          if (entity.kind === 'page') {
            let row = await tx.getPage({ id: entity.id, read: 'all' });
            const seen = new Set<string>();
            while (row?.parentId) {
              if (seen.has(row.id) || seen.size >= 1024) throw new KnowledgeWithdrawalReadError();
              seen.add(row.id);
              await recordsFor(tx).check([page(row.parentId)]);
              row = await tx.getPage({ id: row.parentId, read: 'all' });
              if (!row) throw new KnowledgeWithdrawalReadError();
            }
          }
          if (entity.kind !== 'note') continue;
          const record = await tx.getNote({ id: entity.id, read: 'all', includeDeleted: true });
          if (record) await recordsFor(tx).check([page(record.pageId)]);
        }
        const result = await write(tx);
        const ledger = recordsFor(tx);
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
      return recordsFor(raw).lock().then(lock);
    };
    const writes: Partial<KnowledgeStorage> = {
      lockPages: ids => rowLock(() => raw.lockPages(ids)),
      lockSubtree: id => rowLock(() => raw.lockSubtree(id)),
      lockScopeDeletion: input => rowLock(() => raw.lockScopeDeletion(input)),
      saveImporterSchemas: input => run([], tx => tx.saveImporterSchemas(input)),
      mergePages: unsupported,
      retireScope: unsupported,
      deleteScopeChunk: unsupported,
      renameScopeDeclaration: unsupported,
      materializeScope: input =>
        run(input.parentId ? [page(input.parentId)] : [], async tx => {
          if (input.children?.length || input.pages?.length) return unsupported();
          const existing = await tx.getScopesByAddress([input.address]);
          await recordsFor(tx).check(existing.map(scope => page(scope.id)));
          const result = await tx.materializeScope(input);
          await recordsFor(tx).capture(page(result.scope.id));
          return result;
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
    type Sequences = NonNullable<KnowledgeStorage['sequences']>;
    const currentItem = async (sequenceId: string, id: string) => {
      try {
        return await checked.sequences!.getItem({ sequenceId, id, read: 'all' });
      } catch (error) {
        if (error instanceof KnowledgeWithdrawnError) return null;
        throw error;
      }
    };
    const repairs: Pick<Sequences, 'listItemLinkSources' | 'getItemLinkRevisions' | 'replaceItemLinks'> = {
      listItemLinkSources: input =>
        run([], async tx => {
          const visible: Awaited<ReturnType<Sequences['listItemLinkSources']>> = [];
          const limit = input.limit ?? Infinity;
          let after = input.after;
          while (visible.length < limit) {
            // Advance over hidden rows internally, but return only visible cursor keys to repair.
            const size = Math.min(100, limit - visible.length);
            const rows = await tx.sequences!.listItemLinkSources({ ...input, after, limit: size });
            for (const row of rows) {
              if (after && row.sequenceId === after.sequenceId && row.itemId === after.itemId)
                throw new KnowledgeWithdrawalReadError();
              after = row;
              if (await currentItem(row.sequenceId, row.itemId)) visible.push(row);
            }
            if (rows.length < size) break;
          }
          return visible;
        }),
      getItemLinkRevisions: input =>
        run([], async tx => {
          const ids: string[] = [];
          for (const id of input.itemIds) if (await currentItem(input.sequenceId, id)) ids.push(id);
          return ids.length
            ? tx.sequences!.getItemLinkRevisions({ ...input, itemIds: ids })
            : new Map<string, number>();
        }),
      replaceItemLinks: input =>
        run([], async tx => {
          if (input.expectedVersion === undefined || input.expectedLinkRevision === undefined) return false;
          const row = await currentItem(input.sequenceId, input.itemId);
          if (!row || row.version !== input.expectedVersion || row.deletedAt) return false;
          return tx.sequences!.replaceItemLinks(input);
        }),
    };
    const sequences =
      raw.sequences &&
      new Proxy(raw.sequences, {
        get(target, key) {
          const method = Reflect.get(target, key);
          if (flush && Object.hasOwn(repairs, key)) return Reflect.get(repairs, key);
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
              return withdrawalRead(tx, recordsFor(tx), key, args, secret, strict);
            });
        },
      });
    const ledger = recordsFor(raw);
    const importers =
      raw.importers &&
      new Proxy(raw.importers, {
        get(target, key) {
          const method = Reflect.get(target, key);
          if (typeof method !== 'function') return method;
          if (key === 'init') return method.bind(target);
          if (inside && key === 'lockWriterGuard')
            return async (mode: 'share' | 'update') => {
              const guard = await target.lockWriterGuard(mode);
              lockedRegistrations.set(checked, null);
              return guard;
            };
          if (key === 'registerBinding')
            return (input: { id: string; importer: string; target: string }) =>
              run([], async tx => {
                await recordsFor(tx).bind(input.id, input.importer);
                const result = await tx.importers!.registerBinding(input);
                if (lockedRegistrations.has(checked)) {
                  if (result.binding.id !== input.id) throw new KnowledgeWithdrawalReadError();
                  lockedRegistrations.set(checked, input.id);
                }
                return result;
              });
          if (key === 'saveNode' || key === 'writeNodes')
            return (
              input: Parameters<typeof target.saveNode>[0] | Parameters<NonNullable<typeof target.writeNodes>>[0],
            ) => {
              const nodes = 'saves' in input ? input.saves : [input];
              return run(
                nodes.map(n => page(n.pageId)),
                async tx => {
                  const records = recordsFor(tx);
                  const keys = [];
                  for (const node of nodes) {
                    if (node.adopted) throw new KnowledgeConflictError(node.pageId);
                    const binding = await tx.importers!.getBinding(node.bindingId);
                    if (!binding) return unsupported();
                    await records.requireBinding(node.bindingId, binding.importer);
                    const digest = await resolve(node.sourceId);
                    if (!digest) return unsupported();
                    await records.assertOwner(page(node.pageId), digest);
                    keys.push(digest);
                  }
                  await records.check([], keys);
                  await Reflect.apply(tx.importers![key]!, tx.importers, [input]);
                  for (const [i, node] of nodes.entries()) await records.link(page(node.pageId), keys[i]!);
                },
              );
            };
          if (
            nodeReads.has(key) ||
            [
              'getBinding',
              'listBindings',
              'getRun',
              'listRuns',
              'getFlush',
              'getState',
              'listRunChanges',
              'readWriterGuard',
            ].includes(String(key))
          )
            return (...args: unknown[]) =>
              run([], async tx => {
                return withdrawalRead(tx, recordsFor(tx), key, args, secret, strict);
              });
          return operations.has(key) ? method.bind(target) : unsupported;
        },
      });
    const checked: KnowledgeStorage = new Proxy(raw, {
      get(target, key) {
        if (flush && key === 'listPageBodyLinkSourcesByRef') return undefined;
        if (key === 'withdrawals') return ledger;
        if (key === 'getCapabilities')
          return () => ({
            ...target.getCapabilities(),
            supportsIndexRecords: false,
            supportsExplicitReset: false,
            supportsPinKinds: false,
            supportsExpectedParent: false,
            supportsActivityDateRange: false,
            supportsActivityAscending: false,
          });
        if (key === 'importers') return importers;
        if (key === resolver) return resolve;
        if (key === 'sequences') return sequences;
        if (Object.hasOwn(writes, key)) return Reflect.get(writes, key);
        const value = Reflect.get(target, key);
        if (typeof value !== 'function') return value;
        if (!reads.has(key)) return unsupported;
        if (['getStorageIsolationKey', 'lockStructure', 'inspectSchema', 'verifyKnowledgeLimits'].includes(String(key)))
          return value.bind(target);
        return (...args: unknown[]) =>
          run([], async tx => {
            const records = recordsFor(tx);
            // Positions are structural: withdrawn children still occupy their slots.
            if (flush && key === 'getLastChildPositions')
              return tx.getLastChildPositions!(args[0] as { parentIds: string[] });
            if (flush && key === 'listPageBodyLinkSources') {
              const ids = await tx.listPageBodyLinkSources(
                args[0] as Parameters<KnowledgeStorage['listPageBodyLinkSources']>[0],
              );
              if (!ids.length) return [];
              const visible = await checked.getPages({ ids, read: 'all' });
              return visible.map(p => p.id);
            }
            return withdrawalRead(tx, records, key, args, secret, strict);
          });
      },
    });
    if (inside && flush) {
      flushSchemaReaders.set(checked, async name => {
        const schemas = await raw.getSchemas();
        return Object.hasOwn(schemas, name) ? { [name]: schemas[name] } : {};
      });
    }
    if (inside && raw.importers) flushTransactions.set(checked, { raw, view: () => view(raw, true, strict, true) });
    strictReaders.set(checked, fn => run([], async tx => fn(view(tx, true, true))));
    return checked;
  }
  const root = view(store, false);
  archives.set(root, snapshotOperations(store, resolve));
  return root;
}
