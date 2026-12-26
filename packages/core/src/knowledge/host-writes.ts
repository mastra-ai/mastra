import { isDeepStrictEqual } from 'node:util';

import { knowledgeNulTextProblem } from '@internal/core/knowledge-compat';

import {
  KnowledgeConflictError,
  KnowledgeNotFoundError,
  KnowledgePageRestoreError,
  KnowledgeUnsupportedCapabilityError,
} from '../storage/domains/knowledge/base';
import type { KnowledgeStorage } from '../storage/domains/knowledge/base';
import { assertKnowledgeNoteTextWithinBound, knowledgePagePath } from '../storage/domains/knowledge/pages';
import type {
  KnowledgeNote,
  KnowledgePage,
  KnowledgeProvenance,
  MoveKnowledgePageInput,
} from '../storage/domains/knowledge/pages';
import {
  KnowledgeSequenceItemInvalidError,
  KnowledgeSequenceSchemaInvalidError,
} from '../storage/domains/knowledge/schemas';
import type { KnowledgePropertySchema } from '../storage/domains/knowledge/schemas';
import { checkKnowledgeSequencePagePosition } from '../storage/domains/knowledge/sequences';
import type { KnowledgeRole } from './declarations';
import { bindKnowledgePattern } from './declarations';
import {
  knowledgeSubtree,
  MAX_KNOWLEDGE_TREE_LINK_REFRESH_SOURCES,
  refreshKnowledgeLinksTo,
  relinkMovedKnowledgeItems,
  KnowledgeLinkRefreshIncompleteError,
  syncKnowledgePageBodyLinks,
  updateKnowledgeLinks,
} from './links';
import { knowledgePageKeySeparatorProblem } from './page-path';
import { hasPageFacts, pageRecord, PageRecordInvalidError } from './page-record';
import type { PageFactsInput } from './page-record';
import { knowledgePageRefs } from './page-refs';
import { deleteKnowledgePageTree, knowledgePageHasChildrenMessage } from './page-trees';
import { placementGuard } from './page-visibility';
import type { KnowledgeSchemaRuntime } from './schema-runtime';
import type { KnowledgeScopeRuntime } from './scope-runtime';
import { knowledgeEmbedFailedWarning } from './semantic';
import type { KnowledgeSemanticIndex } from './semantic';
import { KnowledgeToolInputError } from './tool-input-error';

/**
 * A page an app writes from outside an agent run, e.g. a doc synced from a docs site.
 * @experimental
 */
export interface KnowledgeUpsertPageInput extends PageFactsInput {
  /** Canonical scope address the page lives in, e.g. `docs:acme`. Created on first write. */
  scope: string;
  /**
   * Key path below the scope, e.g. `guides/install`. It is the page's identity: writing the same path
   * again updates that page. Keys can't contain `#` or `%`. A leading, trailing or doubled `/` is
   * dropped (`guides/` is `guides`). Missing pages along the path are created with their key as name.
   */
  path: string;
  name: string;
  /** At most 100 tokens. Left as it is when omitted. */
  description?: string;
  /** Left as it is when omitted. */
  body?: string;
  /** Recorded as the writer. Default `host`. */
  author?: string;
  /**
   * The page as the caller read it, by id and version. The call refuses unless `scope#path` holds
   * that page at that version when it looks the page up, then updates that page by id, guarded by its
   * version. If the page was edited, moved, removed, or replaced by a new page at the same path, it
   * throws `KnowledgeConflictError` and writes nothing: no page, scope or parent is created. A write
   * prepared from a stale read never replaces someone else's edit. The path is checked at lookup only:
   * a parent page moved between the lookup and the write carries the page with it, and the write
   * still lands on that same page.
   */
  expected?: { id: string; version: number };
  /**
   * Makes this a function page: an instance of an action one of this Knowledge's importers declares.
   * Agents that can read the page and hold `minimumRole` call it with `knowledge_call`. Writing it again
   * replaces the reference only when something in it changed. Left as it is when omitted.
   */
  function?: KnowledgePageFunctionInput;
}

/** @experimental */
export interface KnowledgePageFunctionInput {
  /** The id of the importer instance that declares the action. */
  importer: string;
  /** The action's name in that importer's `actions`. */
  name: string;
  /** Settings for this instance, given to the action as `config`. Never shown to page readers. */
  config?: Record<string, unknown>;
  /** The role a caller needs on the page. Default `editor`. */
  minimumRole?: KnowledgeRole;
}

/** @experimental */
export interface KnowledgeUpsertPageResult {
  page: KnowledgePage;
  /** `unchanged` writes nothing: no new version, no change event, no re-embedding. */
  status: 'created' | 'updated' | 'unchanged';
}

/** @experimental */
export type KnowledgeRemovePageInput = (
  | {
      scope: string;
      path: string;
      /**
       * The page as the caller read it, by id and version, as in {@link KnowledgeUpsertPageInput}. The
       * call refuses unless `scope#path` holds that page at that version, and deletes it guarded by that
       * version. If the page was edited, removed, or replaced by a new page at the same path, before or
       * after the lookup, it throws `KnowledgeConflictError` and deletes nothing.
       */
      expected?: { id: string; version: number };
    }
  | {
      /** The page's id, for pages without a key path (e.g. made by an agent or an importer). */
      id: string;
      /** The page's version as you read it; a newer one throws `KnowledgeConflictError`. Default: its current version. */
      expectedVersion?: number;
    }
) & {
  author?: string;
  /**
   * Delete the page with every page under it, deepest first. Needs `expectedPages`. Without it a
   * page with child pages is refused, and the error says how many pages it has with it.
   */
  withChildren?: boolean;
  /**
   * With `withChildren`: how many pages you expect to delete, the page itself included. A subtree of
   * any other size (pages added or removed since you looked) is refused and nothing is deleted. At
   * most 10,000.
   */
  expectedPages?: number;
};

/** @experimental */
export interface KnowledgeMovePageInput {
  /** Trusted host only. Allow a change in visibility with an explicit expected page identity and version. */
  allowVisibilityChange?: boolean;
  /** Position in a position sequence. Requires expected identity and version. */
  position?: string;
  /** Scope address and key path of the page to move, as in {@link KnowledgeUpsertPageInput}. */
  scope: string;
  path: string;
  /** Key path of the new parent in the destination scope. Left out or empty: the top of the scope. */
  parent?: string;
  /** Destination scope address. Default `scope`. Created on first write, like `upsertPage`. */
  toScope?: string;
  /** The page's version as you read it. Default: its current version. */
  expectedVersion?: number;
  author?: string;
  /**
   * The page as the caller read it, by id and version, as in {@link KnowledgeUpsertPageInput}. The
   * call refuses unless `scope#path` holds that page at that version, and moves it by id guarded by
   * that version, so a page that took the path after the caller's read is never moved. If the page
   * was edited, moved (or one of its ancestors moved), removed, or replaced by a new page at the same
   * path, before or after the lookup, it throws `KnowledgeConflictError` and moves nothing; a `parent`
   * removed after the lookup throws `KnowledgeNotFoundError`. On stores whose transactions keep
   * outside writes out (PostgreSQL, libSQL), an ancestor moved between the check and the move is
   * caught too; elsewhere it isn't, and on the in-memory store, whose transaction lets outside writes
   * in, a refused move can roll back another write made during the call. A move or edit of the page
   * itself in that gap conflicts on every store, because it changes the page's version. Takes the
   * place of `expectedVersion`.
   */
  expected?: { id: string; version: number };
}

/** @experimental */
export type KnowledgeRelinkPageInput =
  | {
      /** The page's id. A removed page is still found by id. */
      id: string;
      /**
       * What the write outside the host's by-ref methods changed:
       * - `body`: the page's body. Its own links are synced.
       * - `created`, `removed`: its own links are synced, and pages linking to it, or linking by a
       *   name or ref it answers to, are re-resolved (a removed page's name and refs still count).
       * - `moved`: every page in its subtree has its links synced, and links to any of them are
       *   re-resolved.
       */
      change: 'body' | 'created' | 'removed' | 'moved';
    }
  | {
      /** The page's id. */
      id: string;
      /**
       * `renamed`: as `created`, and links by `formerName` are re-resolved too, since the rename may
       * have left one other page answering to it.
       */
      change: 'renamed';
      /** The page's name before the rename. */
      formerName: string;
    };

/**
 * A note an app adds to a page from outside an agent run, e.g. a comment synced from a docs site.
 * @experimental
 */
export interface KnowledgeAddNoteInput {
  /** Scope address and key path of the page, as in {@link KnowledgeUpsertPageInput}. */
  scope: string;
  path: string;
  /** At most 250 tokens. `[[scope#path]]` mentions link to that page; other `[[...]]` stay text. */
  text: string;
  /** When the note's fact happened or applies. */
  when?: Date;
  /** Scope addresses whose readers see the note. Default: the page's scope. */
  stamps?: string[];
  author?: string;
}

/** @experimental */
export interface KnowledgeUpdateNoteInput {
  /** The note's id, from `addNote`. */
  id: string;
  text: string;
  /** Left as they were when omitted. */
  when?: Date;
  stamps?: string[];
  author?: string;
}

/** @internal */
export interface KnowledgeHostWriter {
  schemas?: KnowledgeSchemaRuntime;
  runtime: KnowledgeScopeRuntime;
  getStorage(): Promise<KnowledgeStorage>;
  semantic?: KnowledgeSemanticIndex;
  warn(message: string): void;
  /** Resolves a property schema name, as `knowledge.schema()` does. */
  schema(name: string): Promise<KnowledgePropertySchema | null>;
  /** Makes the next schema lookup read the store's schemas again, after an importer saved its own. */
  invalidateSchemas(): void;
}

/**
 * A concurrent writer can win the read-then-write race on one path; retry against its result. Each
 * lost race means another writer committed, so a handful of attempts covers parallel sync workers.
 */
const MAX_ATTEMPTS = 8;

function splitPath(path: string): string[] {
  const keys = knowledgePagePath(path);
  if (keys.length === 0)
    throw new KnowledgeToolInputError(
      'KNOWLEDGE_PAGE_PATH_INVALID',
      `Knowledge page path "${path}" needs at least one key.`,
    );
  return keys;
}

/** Search re-reads every vector hit, so a vector left behind by a removed page or note never surfaces. */
const UNEMBED_FAILED =
  'Knowledge semantic index removal failed; the removed content may keep its vectors, but search skips content that no longer exists';

async function embed(
  host: KnowledgeHostWriter,
  work: (index: KnowledgeSemanticIndex) => Promise<unknown>,
  failure: string | (() => Promise<string>),
) {
  if (!host.semantic) return;
  try {
    await work(host.semantic);
  } catch (error) {
    host.warn(`${typeof failure === 'string' ? failure : await failure()}: ${String(error)}`);
  }
}

/** The embed-failure warning for `page`, naming its ref; only looked up when every try failed. */
function pageEmbedFailed(storage: KnowledgeStorage, page: KnowledgePage): () => Promise<string> {
  return async () => {
    const { refs } = await knowledgePageRefs(storage, 'all', [page]).catch(() => ({ refs: new Map<string, string>() }));
    return knowledgeEmbedFailedWarning(`page "${refs.get(page.id) ?? page.id}"`);
  };
}

function unchanged(fields: { name: string; description?: string; body?: string }, page: KnowledgePage): boolean {
  return (
    fields.name === page.name &&
    (fields.description === undefined || fields.description === (page.description ?? '')) &&
    (fields.body === undefined || fields.body === (page.body ?? ''))
  );
}

/** Refuses text the store can't save before the write creates a scope or parent page for it. */
export function refuseUnstorableText<T extends object>(
  storage: KnowledgeStorage,
  input: T,
  fields: (keyof T & string)[],
) {
  if (!storage.getCapabilities().cannotSaveNulText) return;
  const problem = knowledgeNulTextProblem(input, fields);
  if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_TEXT_INVALID', problem);
}

/** Creates or updates the page at `path` in `scopeId`; `overwrite: false` only fills a missing page. */
async function upsertAt(
  storage: KnowledgeStorage,
  scopeId: string,
  parentId: string,
  path: string[],
  fields: { name: string; description?: string; body?: string },
  provenance: KnowledgeProvenance,
  overwrite: boolean,
  write?: {
    host: KnowledgeHostWriter;
    input: KnowledgeUpsertPageInput;
    parent: KnowledgePage;
    check?: (existing: KnowledgePage) => Promise<void>;
  },
): Promise<KnowledgeUpsertPageResult & { renamed?: boolean }> {
  for (let attempt = 1; ; attempt++) {
    const existing = await storage.getPageByPath({ scopeId, path, read: 'all' });
    const problem = !existing && knowledgePageKeySeparatorProblem(path.at(-1)!);
    if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_KEY_INVALID', problem);
    if (existing) await write?.check?.(existing);
    try {
      const record = write
        ? await pageRecord(storage, write.host.schemas, write.input, {
            host: true,
            parent: write.parent,
            current: existing ?? undefined,
          })
        : undefined;
      if (!existing) {
        const page = await storage.createPage({
          ...(record && { record }),
          parentId,
          key: path[path.length - 1],
          ...fields,
          provenance,
        });
        return { page, status: 'created' };
      }
      if (!overwrite || unchanged(fields, existing)) {
        return { page: existing, status: 'unchanged' };
      }
      const page = await storage.updatePage({
        id: existing.id,
        expectedVersion: existing.version,
        ...(record && { record }),
        ...fields,
        provenance,
      });
      return { page, status: 'updated', renamed: page.name !== existing.name };
    } catch (error) {
      // By name: an adapter may load its own copy of core, where instanceof fails.
      const name = (error as Error | undefined)?.name;
      const raced = name === 'KnowledgePageKeyConflictError' || name === 'KnowledgeConflictError';
      if (!raced || attempt >= MAX_ATTEMPTS) throw error;
    }
  }
}

// Hosts have no run principals. Infer only parents fully bound by the written address;
// a parent with missing parameters must still wait for a run to disambiguate it. These place the
// scope only: the trusted host's write is never checked against `none` rules.
function hostPlacementPrincipals(runtime: KnowledgeScopeRuntime, address: string): string[] {
  const principals = new Set<string>();
  let current: string | null = address;
  while (current && !principals.has(current)) {
    principals.add(current);
    const match = runtime.compiled.match(current);
    current = match?.compiled.child
      ? current.slice(0, current.lastIndexOf('/'))
      : match?.compiled.belongsTo
        ? bindKnowledgePattern(match.compiled.belongsTo, match.params)
        : null;
  }
  return [...principals];
}

/**
 * `check` can refuse the page already at the path. It runs on each version about to be replaced,
 * before anything on that page is written.
 *
 * @internal
 */
export async function upsertKnowledgePage(
  host: KnowledgeHostWriter,
  input: KnowledgeUpsertPageInput,
  check?: (existing: KnowledgePage) => Promise<void>,
): Promise<KnowledgeUpsertPageResult> {
  await host.runtime.resolve();
  const keys = splitPath(input.path);
  const provenance: KnowledgeProvenance = { author: input.author ?? 'host' };
  if ('strict' in input)
    throw new KnowledgeToolInputError(
      'KNOWLEDGE_PAGE_STRICT_NOT_ALLOWED',
      'Strictness belongs to the property schema.',
    );
  refuseUnstorableText(await host.getStorage(), input, ['scope', 'path', 'name', 'description', 'body', 'author']);
  if (input.expected) return updateExpectedPage(host, input, keys, input.expected, provenance, check);
  if (hasPageFacts(input)) {
    const store = await host.getStorage();
    const [home] = await store.getScopesByAddress([input.scope]);
    const current = home && (await store.getPageByPath({ scopeId: home.id, path: keys, read: 'all' }));
    await pageRecord(store, host.schemas, input, { host: true, current: current ?? undefined });
  }
  const scope = await host.runtime.materializeScope(input.scope, [], provenance, {
    placeUnder: hostPlacementPrincipals(host.runtime, input.scope),
  });
  const storage = await host.getStorage();
  let destination = scope;
  for (let depth = 1; depth < keys.length; depth++) {
    const path = keys.slice(0, depth);
    const parent = await upsertAt(storage, scope.id, destination.id, path, { name: path.at(-1)! }, provenance, false);
    if (parent.status === 'created') {
      await embed(host, index => index.indexPage(parent.page), pageEmbedFailed(storage, parent.page));
      await updateKnowledgeLinks(host.warn, () => refreshKnowledgeLinksTo(storage, [parent.page]));
    }
    destination = parent.page;
  }
  const { renamed, ...result } = await upsertAt(
    storage,
    scope.id,
    destination.id,
    keys,
    { name: input.name, description: input.description, body: input.body },
    provenance,
    true,
    { host, input, parent: destination, check },
  );
  await afterPageWrite(host, storage, result, renamed);
  return result;
}

/** Re-embeds a written page and syncs its links; nothing for an unchanged write. */
async function afterPageWrite(
  host: KnowledgeHostWriter,
  storage: KnowledgeStorage,
  result: KnowledgeUpsertPageResult,
  renamed: boolean | undefined,
) {
  if (result.status === 'unchanged') return;
  await embed(host, index => index.indexPage(result.page), pageEmbedFailed(storage, result.page));
  await updateKnowledgeLinks(host.warn, async () => {
    await syncKnowledgePageBodyLinks(storage, result.page);
    // An update keeps the page's id and path, so only a new name changes what links can reach it.
    if (result.status === 'created' || renamed) await refreshKnowledgeLinksTo(storage, [result.page]);
  });
}

/**
 * `upsertPage` with `expected`: updates only the page the caller read, at the version it read. Reads
 * only, so a missing scope or parent stays missing; the store's version check makes the write itself
 * atomic against any writer of this page that commits between this read and the update. The path
 * is only how the page is found: moving a parent page bumps neither the page's version nor any
 * field every store keeps, so a parent moved in between is followed, not refused.
 */
async function updateExpectedPage(
  host: KnowledgeHostWriter,
  input: KnowledgeUpsertPageInput,
  keys: string[],
  expected: { id: string; version: number },
  provenance: KnowledgeProvenance,
  check?: (existing: KnowledgePage) => Promise<void>,
): Promise<KnowledgeUpsertPageResult> {
  await host.runtime.checkDeclarations();
  const storage = await host.getStorage();
  const [scope] = await storage.getScopesByAddress([input.scope]);
  if (scope) host.runtime.assertCurrentScope(scope);
  const page = scope ? await storage.getPageByPath({ scopeId: scope.id, path: keys, read: 'all' }) : null;
  if (page?.id !== expected.id || page.version !== expected.version) throw new KnowledgeConflictError(expected.id);
  await check?.(page);
  const fields = { name: input.name, description: input.description, body: input.body };
  const record = await pageRecord(storage, host.schemas, input, {
    host: true,
    current: page,
    expectedVersion: expected.version,
  });
  if (isDeepStrictEqual(record?.properties, page.properties) && unchanged(fields, page))
    return { page, status: 'unchanged' };
  let updated: KnowledgePage;
  try {
    updated = await storage.updatePage({
      id: page.id,
      expectedVersion: expected.version,
      ...(record && { record }),
      ...fields,
      provenance,
    });
  } catch (error) {
    // Removed after the read: the stores report a page they can't find, which is a lost race here.
    if ((error as Error | undefined)?.name === 'KnowledgeNotFoundError') throw new KnowledgeConflictError(expected.id);
    throw error;
  }
  const result: KnowledgeUpsertPageResult = { page: updated, status: 'updated' };
  await afterPageWrite(host, storage, result, updated.name !== page.name);
  return result;
}

/** A live page by id, refused when it is a scope page. */
async function pageById(host: KnowledgeHostWriter, storage: KnowledgeStorage, id: string): Promise<KnowledgePage> {
  const page = await storage.getPage({ id, read: 'all' });
  if (!page || page.parentId === null) throw new KnowledgeNotFoundError('page', id);
  host.runtime.assertCurrentScope(await scopeOf(storage, page));
  return page;
}

async function scopeOf(storage: KnowledgeStorage, page: KnowledgePage): Promise<KnowledgePage> {
  const scope = await storage.getPage({ id: page.scopeId, read: 'all' });
  if (!scope) throw new KnowledgeNotFoundError('page', page.scopeId);
  return scope;
}

/** @internal */
export async function removeKnowledgePage(
  host: KnowledgeHostWriter,
  input: KnowledgeRemovePageInput,
): Promise<KnowledgePage | null> {
  await host.runtime.resolve();
  if (input.withChildren && input.expectedPages === undefined) {
    throw new KnowledgeToolInputError(
      'KNOWLEDGE_BULK_DELETE_COUNT_REQUIRED',
      'withChildren needs expectedPages: how many pages you expect to delete, the page itself included.',
    );
  }
  await host.runtime.checkDeclarations();
  const storage = await host.getStorage();
  let page: KnowledgePage | null;
  let expected: { id: string; version: number } | undefined;
  let ref: string;
  if ('id' in input) {
    page = await pageById(host, storage, input.id);
    ref = `"${page.name}"`;
    if (input.expectedVersion !== undefined) expected = { id: page.id, version: input.expectedVersion };
  } else {
    const keys = splitPath(input.path);
    const [scope] = await storage.getScopesByAddress([input.scope]);
    page = scope ? await storage.getPageByPath({ scopeId: scope.id, path: keys, read: 'all' }) : null;
    ref = `"${input.scope}#${input.path}"`;
    expected = input.expected;
  }
  if (expected && (page?.id !== expected.id || page.version !== expected.version)) {
    throw new KnowledgeConflictError(expected.id);
  }
  if (!page) return null;
  const template = await host.runtime.templatePageRef(page);
  if (template)
    throw new KnowledgeToolInputError(
      'KNOWLEDGE_DECLARED_PAGE_FIXED',
      `"${template}" is declared in config; change the scope's pages to remove it.`,
    );
  const deletedBy = input.author ?? 'host';
  if (input.withChildren) {
    const deleted = await deleteKnowledgePageTree(
      { runtime: host.runtime, getStorage: host.getStorage, semantic: host.semantic, warn: host.warn },
      { page, expectedVersion: page.version, expectedPages: input.expectedPages!, deletedBy },
    );
    return deleted.find(candidate => candidate.id === page.id) ?? null;
  }
  let deleted: KnowledgePage;
  try {
    deleted = await storage.deletePage({
      guard: await placementGuard(storage, host.runtime, page),
      id: page.id,
      expectedVersion: page.version,
      deletedBy,
    });
  } catch (error) {
    // Removed after the read: a lost race when the caller named the page it read.
    if (expected && (error as Error | undefined)?.name === 'KnowledgeNotFoundError') {
      throw new KnowledgeConflictError(expected.id);
    }
    if ((error as Error | undefined)?.name === 'KnowledgePageHasChildrenError') {
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_PAGE_HAS_CHILDREN',
        await knowledgePageHasChildrenMessage(storage, page, ref),
      );
    }
    throw error;
  }
  await embed(host, index => index.removePage(page.id), UNEMBED_FAILED);
  await updateKnowledgeLinks(host.warn, async () => {
    await syncKnowledgePageBodyLinks(storage, deleted);
    await refreshKnowledgeLinksTo(storage, [deleted]);
  });
  return deleted;
}

/** @experimental */
export interface KnowledgeRestoreDeletedPageInput {
  id: string;
  /** Version returned by removal, not the last live version. */
  expectedVersion: number;
  author: string;
  /** Verify current write access, original location and external ownership inside the transaction. */
  check(locked: {
    page: KnowledgePage;
    parent: KnowledgePage;
    storage: KnowledgeStorage;
  }): Promise<'allow' | 'access_denied' | 'replaced' | 'parent_changed'>;
}

export async function restoreDeletedKnowledgePage(
  host: KnowledgeHostWriter,
  input: KnowledgeRestoreDeletedPageInput,
): Promise<KnowledgePage> {
  await host.runtime.resolve();
  const storage = await host.getStorage();
  if (!storage.restoreDeletedPage) throw new KnowledgeUnsupportedCapabilityError('restoreDeletedPage');
  await host.runtime.checkDeclarations();
  let incomplete: KnowledgeLinkRefreshIncompleteError | undefined;
  const restored = await storage.transaction(async tx => {
    if (!tx.restoreDeletedPage) throw new KnowledgeUnsupportedCapabilityError('restoreDeletedPage');
    const page = await tx.restoreDeletedPage({
      id: input.id,
      expectedVersion: input.expectedVersion,
      provenance: { author: input.author },
      async validate(page, parent) {
        host.runtime.assertCurrentScope(await scopeOf(tx, page));
        const decision = await input.check?.({ page, parent, storage: tx });
        if (decision !== 'allow')
          throw new KnowledgePageRestoreError(
            decision === 'replaced' || decision === 'parent_changed' ? decision : 'access_denied',
          );
        try {
          await pageRecord(tx, host.schemas?.inTransaction(tx), {}, { current: page, parent });
        } catch (error) {
          if (
            error instanceof PageRecordInvalidError ||
            error instanceof KnowledgeSequenceSchemaInvalidError ||
            error instanceof KnowledgeSequenceItemInvalidError
          )
            throw new KnowledgePageRestoreError('schema_invalid');
          throw error;
        }
      },
    });
    await syncKnowledgePageBodyLinks(tx, page);
    try {
      await refreshKnowledgeLinksTo(tx, [page]);
    } catch (error) {
      // The refresh landed up to its cap, and a retry would stop there again. Anything else may have
      // aborted the transaction, so it rolls the restore back.
      if (!(error instanceof KnowledgeLinkRefreshIncompleteError)) throw error;
      incomplete = error;
    }
    return page;
  });
  if (incomplete) {
    await updateKnowledgeLinks(host.warn, async () => {
      throw incomplete;
    });
  }
  await embed(
    host,
    async index => {
      await index.indexPage(restored);
      let cursor: string | undefined;
      do {
        const listing = await storage.listNotes({ pageId: restored.id, read: 'all', cursor, limit: 100 });
        for (const note of listing.notes) await index.indexNote(note);
        cursor = listing.nextCursor ?? undefined;
      } while (cursor);
    },
    pageEmbedFailed(storage, restored),
  );
  return restored;
}

/**
 * Moves a page and its subtree under `parentId`, then re-resolves links: the subtree's
 * `scope#key/key` paths changed, so links by an old path stop resolving and new ones may. The page
 * keeps its id, notes, pins and vectors (the index holds ids only). Shared by the host and the
 * `knowledge_page` tool.
 * @internal
 */
export async function moveKnowledgePageAndRelink(
  storage: KnowledgeStorage,
  warn: ((message: string) => void) | undefined,
  input: MoveKnowledgePageInput,
): Promise<KnowledgePage> {
  const moved = await storage.movePage(input);
  await updateKnowledgeLinks(warn, () => relinkMovedSubtree(storage, moved));
  return moved;
}

async function relinkMovedSubtree(storage: KnowledgeStorage, moved: KnowledgePage): Promise<void> {
  // Every carried page may now sit in another scope, where its links by name resolve differently.
  const carried = await knowledgeSubtree(storage, moved);
  for (const page of carried) await syncKnowledgePageBodyLinks(storage, page);
  let itemsLeft: unknown;
  try {
    await relinkMovedKnowledgeItems(storage, carried);
  } catch (error) {
    itemsLeft = error;
  }
  try {
    await refreshKnowledgeLinksTo(storage, [moved], {
      withDescendants: true,
      maxSources: MAX_KNOWLEDGE_TREE_LINK_REFRESH_SOURCES,
    });
  } catch (error) {
    if (
      itemsLeft instanceof KnowledgeLinkRefreshIncompleteError &&
      error instanceof KnowledgeLinkRefreshIncompleteError
    ) {
      throw new KnowledgeLinkRefreshIncompleteError(`${itemsLeft.message}. ${error.message}`);
    }
    if (itemsLeft) throw new AggregateError([itemsLeft, error], `${String(itemsLeft)}. ${String(error)}`);
    throw error;
  }
  if (itemsLeft) throw itemsLeft;
}

/** @internal */
export async function moveKnowledgePage(
  host: KnowledgeHostWriter,
  input: KnowledgeMovePageInput,
): Promise<KnowledgePage> {
  await host.runtime.resolve();
  const keys = splitPath(input.path);
  const ref = `${input.scope}#${keys.join('/')}`;
  await host.runtime.checkDeclarations();
  const storage = await host.getStorage();
  const [scope] = await storage.getScopesByAddress([input.scope]);
  const page = scope ? await storage.getPageByPath({ scopeId: scope.id, path: keys, read: 'all' }) : null;
  if (input.position !== undefined) {
    if (!input.expected)
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_PAGE_POSITION_EXPECTED_REQUIRED',
        'An explicit position requires expected id and version.',
      );
    if (typeof input.position !== 'string')
      throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_POSITION_INVALID', 'Invalid position.');
    checkKnowledgeSequencePagePosition(input.position);
  }
  const expected = input.expected;
  if (expected && (page?.id !== expected.id || page.version !== expected.version)) {
    throw new KnowledgeConflictError(expected.id);
  }
  if (!scope || !page) throw new KnowledgeNotFoundError('page', ref);
  const template = await host.runtime.templatePageRef(page);
  if (template)
    throw new KnowledgeToolInputError(
      'KNOWLEDGE_DECLARED_PAGE_FIXED',
      `"${template}" is declared in config; change the scope's pages to move it.`,
    );

  const provenance: KnowledgeProvenance = { author: input.author ?? 'host' };
  const toAddress = input.toScope ?? input.scope;
  const parentKeys = knowledgePagePath(input.parent ?? '');
  if (toAddress === input.scope && keys.every((key, i) => parentKeys[i] === key)) {
    throw new KnowledgeToolInputError(
      'KNOWLEDGE_PAGE_MOVE_CYCLE',
      `"${ref}" can't move under itself or its own subtree.`,
    );
  }
  if (input.allowVisibilityChange && !expected) throw new Error('Visibility changes require expected id and version.');
  if (toAddress !== input.scope) await pageRecord(storage, host.schemas, {}, { current: page });
  const destination =
    toAddress === input.scope
      ? scope
      : await host.runtime.materializeScope(toAddress, [], provenance, {
          placeUnder: hostPlacementPrincipals(host.runtime, toAddress),
        });
  const parent = parentKeys.length
    ? await storage.getPageByPath({ scopeId: destination.id, path: parentKeys, read: 'all' })
    : destination;
  if (!parent) throw new KnowledgeNotFoundError('page', `${toAddress}#${parentKeys.join('/')}`);
  const record = await pageRecord(storage, host.schemas, {}, { current: page, parent });
  const destinationRef = parentKeys.length ? `${toAddress}#${parentKeys.join('/')}` : toAddress;

  const write = async (store: KnowledgeStorage) => {
    if (expected) await checkStillAt(store, scope.id, keys, page, parent.id, destinationRef);
    if (input.position !== undefined) {
      const sequence = await store.sequences?.getSequence({ pageId: parent.id });
      if (sequence?.orderBy !== 'position')
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_PAGE_POSITION_NOT_SEQUENCE',
          'An explicit position requires a position sequence.',
        );
    }
    const guard = await placementGuard(store, host.runtime, page, {
      destination: parent,
      allowVisibilityChange: input.allowVisibilityChange,
    });
    return store.movePage({
      guard,
      ...(input.position !== undefined && { position: input.position }),
      ...(record && { record }),
      id: page.id,
      expectedVersion: expected?.version ?? input.expectedVersion ?? page.version,
      parentId: parent.id,
      provenance,
    });
  };
  try {
    // With `expected`, the path check and the move share one transaction where the store has them.
    // Where that transaction keeps outside writes out (PostgreSQL, libSQL), an ancestor moved after
    // the lookup (which changes the path, not the page's version) is caught. The in-memory store's
    // transaction lets outside writes in, so there it isn't, and a refused move rolls back with it
    // any outside write made meanwhile.
    const moved =
      expected && storage.getCapabilities().supportsTransactions
        ? await storage.transaction(write)
        : await write(storage);
    await updateKnowledgeLinks(host.warn, () => relinkMovedSubtree(storage, moved));
    return moved;
  } catch (error) {
    // The source removed after the read: a lost race when the caller named the page it read. A
    // destination removed after the lookup stays not found.
    if (expected && error instanceof Error && error.name === 'KnowledgeNotFoundError') {
      if ((error as { id?: unknown }).id === page.id) throw new KnowledgeConflictError(expected.id);
      throw error;
    }
    if ((error as Error | undefined)?.name === 'KnowledgePageKeyConflictError') {
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_PAGE_KEY_TAKEN',
        `"${destinationRef}" already has a page with key "${page.key}"; move or rename that one first.`,
      );
    }
    throw error;
  }
}

/**
 * Inside the move's transaction: refuses unless `scope#path` still holds `page` at its version, and
 * locks the page, its ancestors and the destination so none of them moves before the move commits.
 */
async function checkStillAt(
  store: KnowledgeStorage,
  scopeId: string,
  keys: string[],
  page: KnowledgePage,
  parentId: string,
  destinationRef: string,
): Promise<void> {
  const ancestors = page.parentId ? await store.getPageParents({ parentId: page.parentId, read: 'all' }) : [];
  await store.lockPages([page.id, parentId, ...ancestors.filter(a => !a.isScope).map(a => a.id)]);
  const now = await store.getPageByPath({ scopeId, path: keys, read: 'all' });
  if (now?.id !== page.id || now.version !== page.version) throw new KnowledgeConflictError(page.id);
  const destination = await store.getPage({ id: parentId, read: 'all' });
  if (!destination || destination.deletedAt) throw new KnowledgeNotFoundError('page', destinationRef);
}

/**
 * Runs the link-index steps the by-ref host writes run after their write, for a page written another
 * way (by id through the store). Throws what the link update throws, so the caller can fall back to
 * `reindexLinks()`.
 * @internal
 */
export async function relinkKnowledgePage(host: KnowledgeHostWriter, input: KnowledgeRelinkPageInput): Promise<void> {
  await host.runtime.resolve();
  const storage = await host.getStorage();
  const page = await storage.getPage({ id: input.id, read: 'all' });
  if (!page) throw new KnowledgeNotFoundError('page', input.id);
  if (input.change === 'moved') return relinkMovedSubtree(storage, page);
  await syncKnowledgePageBodyLinks(storage, page);
  if (input.change !== 'body') {
    await refreshKnowledgeLinksTo(storage, [page], {
      formerNames: input.change === 'renamed' ? [input.formerName] : undefined,
    });
  }
}

const MENTION = /\[\[([^[\]]+)\]\]/g;

/** Resolves `[[scope#path]]` mentions to page ids; anything else stays plain text. */
async function resolveMentions(storage: KnowledgeStorage, text: string): Promise<string[]> {
  const ids = new Set<string>();
  for (const [, raw] of text.matchAll(MENTION)) {
    const ref = raw!.trim();
    const hash = ref.indexOf('#');
    if (hash <= 0) continue;
    const [scope] = await storage.getScopesByAddress([ref.slice(0, hash)]);
    const keys = knowledgePagePath(ref.slice(hash + 1));
    if (!scope || keys.length === 0) continue;
    const page = await storage.getPageByPath({ scopeId: scope.id, path: keys, read: 'all' });
    if (page) ids.add(page.id);
  }
  return [...ids];
}

async function stampScopeIds(host: KnowledgeHostWriter, stamps: string[], provenance: KnowledgeProvenance) {
  const ids: string[] = [];
  for (const address of new Set(stamps))
    ids.push(
      (
        await host.runtime.materializeScope(address, [], provenance, {
          placeUnder: hostPlacementPrincipals(host.runtime, address),
        })
      ).id,
    );
  return ids;
}

/** @internal */
export async function addKnowledgeNote(
  host: KnowledgeHostWriter,
  input: KnowledgeAddNoteInput,
): Promise<KnowledgeNote> {
  await host.runtime.resolve();
  const keys = splitPath(input.path);
  const provenance: KnowledgeProvenance = { author: input.author ?? 'host' };
  const storage = await host.getStorage();
  refuseUnstorableText(storage, input, ['text', 'stamps', 'author']);
  const [scope] = await storage.getScopesByAddress([input.scope]);
  const page = scope ? await storage.getPageByPath({ scopeId: scope.id, path: keys, read: 'all' }) : null;
  if (!scope || !page) throw new KnowledgeNotFoundError('page', `${input.scope}#${input.path}`);
  const note = await storage.addNote({
    pageId: page.id,
    text: input.text,
    when: input.when,
    stampScopeIds: input.stamps?.length ? await stampScopeIds(host, input.stamps, provenance) : [scope.id],
    mentions: await resolveMentions(storage, input.text),
    provenance,
  });
  await embed(host, index => index.indexNote(note), knowledgeEmbedFailedWarning(`note ${note.id}`));
  return note;
}

/** @internal */
export async function updateKnowledgeNote(
  host: KnowledgeHostWriter,
  input: KnowledgeUpdateNoteInput,
): Promise<KnowledgeNote> {
  await host.runtime.resolve();
  assertKnowledgeNoteTextWithinBound(input.text);
  const provenance: KnowledgeProvenance = { author: input.author ?? 'host' };
  const storage = await host.getStorage();
  refuseUnstorableText(storage, input, ['text', 'stamps', 'author']);
  const old = await storage.getNote({ id: input.id, read: 'all' });
  if (!old) throw new KnowledgeNotFoundError('note', input.id);
  // Notes are immutable: add the new one first so a failed write never loses the old text.
  const note = await storage.addNote({
    pageId: old.pageId,
    text: input.text,
    when: input.when ?? old.when,
    stampScopeIds: input.stamps?.length ? await stampScopeIds(host, input.stamps, provenance) : old.stampScopeIds,
    mentions: await resolveMentions(storage, input.text),
    provenance,
  });
  try {
    await storage.removeNote({ id: old.id, deletedBy: provenance.author, provenance });
  } catch (error) {
    // Someone else removed or replaced the old note since the read: drop ours rather than leave a second copy.
    if ((error as Error | undefined)?.name === 'KnowledgeNotFoundError') {
      await storage.removeNote({ id: note.id, deletedBy: provenance.author, provenance });
    }
    throw error;
  }
  await embed(
    host,
    async index => {
      await index.remove([`note:${old.id}`]);
      await index.indexNote(note);
    },
    knowledgeEmbedFailedWarning(`note ${note.id}`),
  );
  return note;
}

/** @internal */
export async function removeKnowledgeNote(
  host: KnowledgeHostWriter,
  input: { id: string; author?: string },
): Promise<KnowledgeNote | null> {
  await host.runtime.resolve();
  const author = input.author ?? 'host';
  const storage = await host.getStorage();
  const note = await storage.getNote({ id: input.id, read: 'all' });
  if (!note) return null;
  let removed: KnowledgeNote;
  try {
    removed = await storage.removeNote({ id: note.id, deletedBy: author, provenance: { author } });
  } catch (error) {
    // Removed by someone else since the read.
    if ((error as Error | undefined)?.name === 'KnowledgeNotFoundError') return null;
    throw error;
  }
  await embed(host, index => index.remove([`note:${note.id}`]), UNEMBED_FAILED);
  return removed;
}
