import type {
  DeleteKnowledgeScopeChunkInput,
  DeleteKnowledgeScopeChunkResult,
  KnowledgeStorage,
} from '../storage/domains/knowledge/base';
import type {
  KnowledgeNote,
  KnowledgePage,
  KnowledgePageWrite,
  KnowledgePin,
} from '../storage/domains/knowledge/pages';

/**
 * One committed write to a Knowledge store. Events carry ids only: a listener serving people (a UI
 * stream) must re-read the page under the viewer's read scope and drop what they can't read.
 * `scopeId` is the page's scope after the write; `fromScopeId` (move, and merge for the page merged
 * away) is its scope before. For notes and pins, read the page by `pageId`. Creating a scope emits one
 * `scope:create` for the scope itself, not for its child scopes or template pages, and template pages
 * added later to an existing scope emit nothing: re-list the scope on `scope:create`.
 * `dangerouslyReset()` emits nothing.
 * @experimental
 */
export type KnowledgeChangeEvent = {
  knowledgeId: string;
  at: Date;
} & (
  | { kind: 'scope'; op: 'create'; pageId: string; scopeId: string }
  | {
      kind: 'page';
      op: 'create' | 'update' | 'move' | 'merge' | 'delete' | 'restore';
      pageId: string;
      scopeId: string;
      /** For `move` and `merge`: the moved or merged-away page's scope before the write. */
      fromScopeId?: string;
      /** For `merge`: the page merged away (now deleted); `pageId` is the target. */
      sourceId?: string;
    }
  | { kind: 'note'; op: 'add' | 'restamp' | 'remove' | 'restore'; pageId: string; noteId: string }
  | { kind: 'pin'; op: 'add' | 'remove'; pageId: string }
  /** An item of the sequence page `pageId` was created, changed or removed. Unchanged, ignored and refused writes emit nothing. */
  | { kind: 'item'; op: 'create' | 'update' | 'remove'; pageId: string; itemId: string }
);

/** @experimental */
export type KnowledgeChangeListener = (event: KnowledgeChangeEvent) => void;

type Change = {
  [K in KnowledgeChangeEvent['kind']]: Omit<Extract<KnowledgeChangeEvent, { kind: K }>, 'knowledgeId' | 'at'>;
}[KnowledgeChangeEvent['kind']];

const page = (op: 'create' | 'update' | 'delete' | 'restore') => (result: unknown) => {
  const { id, scopeId } = result as KnowledgePage;
  return { kind: 'page', op, pageId: id, scopeId } as Change;
};
const note = (op: 'add' | 'restamp' | 'remove' | 'restore') => (result: unknown) => {
  const { id, pageId } = result as KnowledgeNote;
  return { kind: 'note', op, pageId, noteId: id } as Change;
};

type Describe = (result: unknown, input: any, fromScopeId: string | undefined) => Change | Change[] | null;

/** The event each single write would emit for `write`, so a batch emits what its single writes would. */
function describePageWrite(write: KnowledgePageWrite): Change | null {
  switch (write.op) {
    case 'create':
    case 'update':
    case 'delete':
      return { kind: 'page', op: write.op, pageId: write.id, scopeId: write.scopeId };
    case 'move':
      return { kind: 'page', op: 'move', pageId: write.id, scopeId: write.scopeId, fromScopeId: write.fromScopeId };
    case 'add-note':
      return { kind: 'note', op: 'add', pageId: write.pageId, noteId: write.id };
    case 'remove-note':
      return { kind: 'note', op: 'remove', pageId: write.pageId, noteId: write.id };
    case 'replace-links':
      return null;
  }
}

const ITEM_OPS = { created: 'create', updated: 'update', removed: 'remove' } as const;

/** The item events one write's results map to. */
const itemChanges = (results: unknown, sequenceId: string): Change[] =>
  (Array.isArray(results) ? results : [results]).flatMap(one => {
    const { status, item } = one as { status: string; item?: { id: string } };
    const op = ITEM_OPS[status as keyof typeof ITEM_OPS];
    return op && item ? [{ kind: 'item', op, pageId: sequenceId, itemId: item.id } as Change] : [];
  });

/** The page-store writes that emit, and the event each one's result maps to. */
const WRITES: Record<string, Describe> = {
  materializeScope: result => {
    const { scope, created } = result as { scope: KnowledgePage; created: boolean };
    return created ? { kind: 'scope', op: 'create', pageId: scope.id, scopeId: scope.id } : null;
  },
  createPage: page('create'),
  createSequencePage: page('create'),
  updatePage: page('update'),
  replacePageRecord: (result, input: { quiet?: boolean }) => (input.quiet ? null : page('update')(result)),
  movePage: (result, _input, fromScopeId) => {
    const { id, scopeId } = result as KnowledgePage;
    return { kind: 'page', op: 'move', pageId: id, scopeId, fromScopeId };
  },
  deletePage: page('delete'),
  restoreDeletedPage: page('restore'),
  retireScope: page('delete'),
  mergePages: (result, input: { sourceId: string }, fromScopeId) => {
    const { id, scopeId } = result as KnowledgePage;
    return { kind: 'page', op: 'merge', pageId: id, scopeId, sourceId: input.sourceId, fromScopeId };
  },
  applyPageWrites: (_result, input: { writes: KnowledgePageWrite[] }) =>
    input.writes.map(describePageWrite).filter((change): change is Change => change !== null),
  deleteScopeChunk: (result, input: DeleteKnowledgeScopeChunkInput) => {
    const { deleted, notes } = result as DeleteKnowledgeScopeChunkResult;
    const scopeOf = new Map(input.remaining.map(page => [page.id, page.scopeId]));
    // In write order: each page's notes, then the page.
    return deleted.flatMap(pageId => [
      ...notes
        .filter(note => note.pageId === pageId)
        .map(note => ({ kind: 'note', op: 'remove', pageId, noteId: note.id }) as Change),
      { kind: 'page', op: 'delete', pageId, scopeId: scopeOf.get(pageId)! } as Change,
    ]);
  },
  addNote: note('add'),
  restampNote: note('restamp'),
  removeNote: note('remove'),
  restoreNote: note('restore'),
  addPinAudience: result => ({ kind: 'pin', op: 'add', pageId: (result as KnowledgePin).pageId }),
  removePinAudience: (result, input: { pageId: string }) => ({ kind: 'pin', op: 'remove', pageId: input.pageId }),
  // Writes items past `sequences`, so it reports them here.
  writeSequenceItems: (result, input: { pageId: string }) =>
    itemChanges((result as { results: unknown[] }).results, input.pageId),
};

/** Sequence item writes: one event per item they created, changed or removed. */
const ITEM_WRITES: Record<string, Describe> = Object.fromEntries(
  ['upsertItem', 'upsertItems', 'removeItem', 'removeItems'].map(name => [
    name,
    (result: unknown, input: { sequenceId: string }) => itemChanges(result, input.sequenceId),
  ]),
);

/** Writes whose event says where the page was before; the page id is read from the input. */
const MOVED_PAGE: Record<string, (input: any) => string> = {
  movePage: (input: { id: string }) => input.id,
  mergePages: (input: { sourceId: string }) => input.sourceId,
};

/**
 * A view {@link emitKnowledgeChanges} returned answers this key with the store it wraps, so helpers
 * that find a view by identity (`pgKnowledgeTransactionClient`) can look through it. `Symbol.for`, so
 * a store package reads it without importing a newer core.
 */
const UNWRAP = Symbol.for('mastra.knowledge.unwrap');

/** The adapter's own store or transaction view under one {@link emitKnowledgeChanges} returned. Writes through it emit nothing. */
export function unwrapKnowledgeStorage(storage: KnowledgeStorage): KnowledgeStorage {
  return (storage as KnowledgeStorage & { [UNWRAP]?: KnowledgeStorage })[UNWRAP] ?? storage;
}

/**
 * Wraps `storage` so each page-store write in {@link WRITES} calls `emit` after it resolves. Writes
 * on a `transaction` view are held until that transaction commits and dropped if it rolls back; a
 * nested `transaction` hands its writes to the outer one when it succeeds. While a nested
 * transaction is open, writes through any view of that transaction chain belong to the innermost
 * one (they run inside its savepoint), so they are kept or dropped with it. A chain tracks one
 * innermost transaction, so concurrent nested transactions opened in the same chain are not
 * supported: their events would cross. Every other member passes
 * through, bound to the real store so adapters' private fields keep working. Nothing extra happens
 * while `listening()` is false. Describing or emitting an event never fails a write that committed:
 * errors go to `onError`.
 */
export function emitKnowledgeChanges(
  storage: KnowledgeStorage,
  emit: (change: Change) => void,
  listening: () => boolean,
  onError: (error: unknown) => void,
  /** Shared by every view of one top-level transaction: where their writes report now. */
  chain?: { report: (change: Change) => void },
): KnowledgeStorage {
  const report = (change: Change) => (chain ? chain.report : emit)(change);
  return new Proxy(storage, {
    get(target, property) {
      if (property === UNWRAP) return target;
      const value = Reflect.get(target, property, target);
      // Item writes go through the store's `sequences`; on a transaction view they are held with its other writes.
      if (property === 'sequences' && value) return emitWrites(value, ITEM_WRITES, report, listening, onError);
      if (typeof value !== 'function') return value;
      if (property === 'transaction') {
        return async (operation: (tx: KnowledgeStorage) => Promise<unknown>, ...rest: unknown[]) => {
          let held: Change[] = [];
          const hold = (change: Change) => void held.push(change);
          const shared = chain ?? { report: hold };
          const outer = shared.report;
          let result: unknown;
          try {
            result = await value.call(
              target,
              (tx: KnowledgeStorage) => {
                // A store may retry the operation (LibSQL does on a lock error); only the attempt that commits counts.
                held = [];
                shared.report = hold;
                return operation(emitKnowledgeChanges(tx, hold, listening, onError, shared));
              },
              ...rest,
            );
          } finally {
            shared.report = outer;
          }
          for (const change of held) {
            try {
              report(change);
            } catch (error) {
              onError(error);
            }
          }
          return result;
        };
      }
      const describe = typeof property === 'string' && Object.hasOwn(WRITES, property) ? WRITES[property] : undefined;
      if (!describe) return value.bind(target);
      const moved =
        typeof property === 'string' && Object.hasOwn(MOVED_PAGE, property) ? MOVED_PAGE[property] : undefined;
      return async (input: unknown, ...rest: unknown[]) => {
        let fromScopeId: string | undefined;
        if (moved && listening()) {
          try {
            fromScopeId = (await target.getPage({ id: moved(input), read: 'all' }))?.scopeId;
          } catch (error) {
            onError(error);
          }
        }
        const result = await value.call(target, input, ...rest);
        if (!listening()) return result;
        let changes: Change[] = [];
        try {
          const change = describe(result, input, fromScopeId);
          changes = Array.isArray(change) ? change : change ? [change] : [];
        } catch (error) {
          onError(error);
        }
        // One listener failing must not cost the rest of a batch its notifications.
        for (const one of changes) {
          try {
            report(one);
          } catch (error) {
            onError(error);
          }
        }
        return result;
      };
    },
  });
}

/**
 * Wraps a store member object (`sequences`) so each write in `writes` reports its events after it
 * resolves. Members call one another on the real object, so a write reports once.
 */
function emitWrites<T extends object>(
  target: T,
  writes: Record<string, Describe>,
  report: (change: Change) => void,
  listening: () => boolean,
  onError: (error: unknown) => void,
): T {
  return new Proxy(target, {
    get(object, property) {
      const value = Reflect.get(object, property, object);
      if (typeof value !== 'function') return value;
      const describe = typeof property === 'string' && Object.hasOwn(writes, property) ? writes[property] : undefined;
      if (!describe) return value.bind(object);
      return async (input: unknown, ...rest: unknown[]) => {
        const result = await value.call(object, input, ...rest);
        if (!listening()) return result;
        let changes: Change[] = [];
        try {
          const change = describe(result, input, undefined);
          changes = Array.isArray(change) ? change : change ? [change] : [];
        } catch (error) {
          onError(error);
        }
        for (const one of changes) {
          try {
            report(one);
          } catch (error) {
            onError(error);
          }
        }
        return result;
      };
    },
  });
}
