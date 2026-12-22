import { knowledgePageKeyProblem, knowledgeSearchWords } from '@internal/core/knowledge-compat';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import type { JSONSchema7 } from 'json-schema';
import { estimateTokenCount } from 'tokenx';
import { toStandardSchema } from '../schema';
import type { StandardSchemaWithJSON } from '../schema';
import type {
  KnowledgeItemLinkEnd,
  KnowledgeNote,
  KnowledgePage,
  KnowledgePageLinkCounts,
  KnowledgePageActivityEvent,
  KnowledgePinKind,
  KnowledgeStorage,
  KnowledgeSequenceItemRecord,
  KnowledgeSequenceOrderBy,
  KnowledgeSequenceRecord,
  SearchKnowledgeSequenceItemsInput,
} from '../storage/domains/knowledge';
import {
  assertKnowledgePageDescriptionWithinBound,
  checkKnowledgeSchemaRef,
  createKnowledgeUlid,
  KNOWLEDGE_SCHEMA_REF,
  KNOWLEDGE_SEQUENCE_ITEM_TYPE,
  KnowledgePageHasChildrenError,
  knowledgeScopeReadable,
  knowledgeLinkRefKey,
  knowledgeSequenceTypeFilter,
  knowledgeSequenceTypeMatches,
  KnowledgeConflictError,
  KnowledgeUnsupportedCapabilityError,
  KNOWLEDGE_SEQUENCE_POSITION,
  knowledgeSequenceTitleFits,
  knowledgeLimits,
  MAX_KNOWLEDGE_PIN_LIST_DEPTH,
  MAX_KNOWLEDGE_SEQUENCE_ITEM_LINKS,
  MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE,
  MAX_KNOWLEDGE_SEQUENCE_READ_LIMIT,
  MAX_KNOWLEDGE_SEQUENCE_TYPE_FILTER,
  parseKnowledgeSequenceTime,
} from '../storage/domains/knowledge';
import { KNOWLEDGE_SEQUENCE_TIME_PATTERN } from '../storage/domains/knowledge/json';
import { parseKnowledgePageRef, scopePublished } from '../storage/domains/knowledge/pages';
import type { ToolAction } from '../tools';
import { createTool } from '../tools';
import { knowledgeRoleOn } from './access';
import { pageFunction } from './bindings';
import type { KnowledgeActions } from './bindings';
import { knowledgeRoleAtLeast } from './declarations';
import type { KnowledgeRole } from './declarations';
import { dispatchKnowledgeAction } from './dispatch';
import type { KnowledgeCallInput } from './dispatch';
import { moveKnowledgePageAndRelink, refuseUnstorableText } from './host-writes';
import { KNOWLEDGE_LINK_INSTRUCTION } from './instructions';
import {
  knowledgeBodyLinkRefs,
  knowledgeItemBodyLinks,
  knowledgeSubtree,
  refreshKnowledgeItemLinks,
  refreshKnowledgeLinksTo,
  resolveKnowledgeBodyKeyRefs,
  syncKnowledgePageBodyLinks,
  updateKnowledgeLinks,
} from './links';
import type { KnowledgeWrittenBodyLinks } from './links';
import {
  KNOWLEDGE_READ_BODY_TOKENS,
  KNOWLEDGE_READ_INLINE_TOKENS,
  KNOWLEDGE_READ_OUTLINE_ENTRIES,
  KNOWLEDGE_READ_REST_OUTLINE_TOKENS,
  knowledgeBodySkeleton,
  KnowledgeBodyLines,
  knowledgeBodyGrep,
  knowledgeBodyOutline,
  knowledgeBodySection,
  knowledgeBodyWindow,
} from './page-body';
import type { KnowledgeLinePosition, KnowledgeLineRange } from './page-body';
import {
  ensureKnowledgePagePath,
  knowledgeImportKey,
  knowledgePageKeySeparatorProblem,
  knowledgePagePathProblem,
} from './page-path';
import { hasPageFacts, pageRecord } from './page-record';
import { knowledgePageRefs } from './page-refs';
import type { KnowledgePageRefs } from './page-refs';
import { deleteKnowledgePageTree, knowledgePageHasChildrenMessage } from './page-trees';
import { placementGuard, publishedEntries } from './page-visibility';
import {
  KnowledgeAmbiguousNameError,
  KnowledgeNotFoundError,
  KnowledgeRun,
  KnowledgeScopePageRefusedError,
} from './run';
import type { KnowledgeRunContext } from './run';
import type { KnowledgeSchemaRuntime } from './schema-runtime';
import { encodeKnowledgeScopeId } from './scope-address';
import type { KnowledgeScopeRuntime } from './scope-runtime';
import { fuse, readSemanticPageHit } from './search';
import type { SearchHit } from './search';
import { knowledgeBodyHit, knowledgeSearchQuery } from './search-snippet';
import { knowledgeEmbedFailedWarning, itemDigest } from './semantic';
import type { KnowledgeSemanticIndex } from './semantic';
import { KnowledgeToolInputError } from './tool-input-error';

/** What the page tools need from their Knowledge. @internal */
export interface KnowledgePageToolHost {
  actions?: KnowledgeActions;
  runtime: KnowledgeScopeRuntime;
  getStorage(): Promise<KnowledgeStorage>;
  /** Set when Knowledge has a vector store and embedder: search is hybrid and writes are embedded. */
  semantic?: KnowledgeSemanticIndex;
  /** Resolves sequences' named item schemas; left out, no name resolves, so a sequence naming one takes no item writes. */
  schemas?: KnowledgeSchemaRuntime;
  warn?: (message: string) => void;
  /** Most estimated tokens one read, match or list result returns; defaults to {@link KNOWLEDGE_READ_BODY_TOKENS}. */
  maxTokens?: number;
  /** Host-supplied principals that replace the call's run scopes (see `createTools({ principals })`). */
  principals?: readonly string[];
  /** Author recorded on writes; overrides the run's agent id. */
  author?: string;
  /** Refuse edits, moves, merges and deletes without `expectedVersion` (see `createTools({ requireExpectedVersion })`). */
  requireExpectedVersion?: boolean;
  /** Let `knowledge_page` delete a page with its subtree (`tools.write.allowBulkEdits`). */
  allowBulkEdits?: boolean;
}

function maxTokensOf(host: KnowledgePageToolHost): number {
  return host.maxTokens ?? KNOWLEDGE_READ_BODY_TOKENS;
}

/** Search re-reads every vector hit, so a vector left behind by a removed page or note never surfaces. */
const UNEMBED_FAILED =
  'Knowledge semantic index removal failed; the removed content may keep its vectors, but search skips content that no longer exists';

/** Embeds after a committed write. A failure only costs recall, so it warns instead of failing the write. */
async function embed(
  host: KnowledgePageToolHost,
  work: (index: KnowledgeSemanticIndex) => Promise<unknown>,
  failure: string | (() => Promise<string>),
) {
  if (!host.semantic) return;
  try {
    await work(host.semantic);
  } catch (error) {
    host.warn?.(`${typeof failure === 'string' ? failure : await failure()}: ${String(error)}`);
  }
}

/** The embed-failure warning for a sequence item. */
function itemEmbedFailed(item: KnowledgeSequenceItemRecord): string {
  return `Knowledge couldn't embed sequence item ${item.id} after retrying; it is saved, but meaning matches may be missing or stale until it is rewritten`;
}

/** The embed-failure warning for `page`, naming its ref; only looked up when every try failed. */
function pageEmbedFailed(storage: KnowledgeStorage, page: KnowledgePage): () => Promise<string> {
  return async () => {
    const { refs } = await knowledgePageRefs(storage, 'all', [page]).catch(() => ({ refs: new Map<string, string>() }));
    return knowledgeEmbedFailedWarning(`page "${refs.get(page.id) ?? page.id}"`);
  };
}

/** Which tools to build. `pins` adds `knowledge_pin`. @internal */
export interface KnowledgePageToolGroups {
  read: boolean;
  write: boolean;
  pins: boolean;
}

type Tools = Record<string, ToolAction<any, any, any>>;

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
/** The most words knowledge_read's `match` accepts; a search hint never emits a longer array. */
const READ_MATCH_MAX_WORDS = 10;
const MENTION = /\[\[([^\]]+)\]\]/g;
/** Misses a note's mention linking may spend beyond its stored mentions (renamed or ambiguous refs). */
const MENTION_LOOKUP_SLACK = 2;

const limitSchema = { type: 'integer', minimum: 1, maximum: MAX_LIMIT } as const;
const scopeListSchema = {
  type: 'array',
  items: { type: 'string', minLength: 1 },
  minItems: 1,
} as const;
const pageRefDescription =
  'A page id, a scope address (org:acme), a key path (<scope>#<key>/<child key>, e.g. policy:acme#policies/refund), or an exact page name.';

function limitOf(limit: number | undefined): number {
  return Math.min(Math.max(limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
}

/** A read run creates no scope pages; a write run materializes (and late-links) the scopes it holds. */
async function start(host: KnowledgePageToolHost, context: unknown, write = false): Promise<KnowledgeRun> {
  return KnowledgeRun.start(host.runtime, await host.getStorage(), context as KnowledgeRunContext | undefined, {
    write,
    principals: host.principals,
    author: host.author,
  });
}

/** Full refs and scope addresses for pages a response shows. */
function pageRefs(run: KnowledgeRun, pages: KnowledgePage[]): Promise<KnowledgePageRefs> {
  return knowledgePageRefs(run.storage, run.read, pages, run.authorizedParents);
}

/** A page as tools show it; `ref` is the full ref `knowledge_read` takes (scope address, `<scope>#<key>/<key>…`, or id). */
function pageSummary(page: KnowledgePage, { refs, scopes }: KnowledgePageRefs) {
  return {
    id: page.id,
    name: page.name,
    ref: refs.get(page.id) ?? page.id,
    ...(page.isScope ? { address: page.address } : { scope: scopes.get(page.scopeId) }),
    ...(page.description ? { description: page.description } : {}),
    ...(page.schema !== undefined && { schema: page.schema }),
    ...(page.type !== undefined && { type: page.type }),
    ...(pageFunction(page) && { function: pageFunction(page) }),
    ...(page.properties !== undefined && { properties: page.properties }),
    ...(page.occurredAt ? { occurredAt: page.occurredAt.toISOString() } : {}),
  };
}

/**
 * A page search hit: its summary, plus, when the body contains a matched word, a short excerpt around
 * it with every line numbered, the line it is centred on, and how many lines have a match.
 */
function searchPageSummary(page: KnowledgePage, refs: KnowledgePageRefs, words: string) {
  const hit = knowledgeBodyHit(page.body, words);
  return { ...pageSummary(page, refs), ...(hit ?? {}) };
}

/** A sequence item's ref: its sequence page's ref, `@`, and the item's store id (a ULID). */
const ITEM_REF = /^(.+)@([0-9A-HJKMNP-TV-Z]{26})$/;
/** Items a whole read of a sequence page brings along. */
const SEQUENCE_READ_ITEMS = 20;

/**
 * An item as the tools show it. `childRefs` holds the refs of the child pages behind page items
 * the run can read; a page item whose page it can't read shows without one.
 */
function itemSummary(item: KnowledgeSequenceItemRecord, pageRef: string, childRefs?: Map<string, string>) {
  const childRef = item.pageId ? childRefs?.get(item.pageId) : undefined;
  return {
    ref: `${pageRef}@${item.id}`,
    externalId: item.externalId,
    version: item.version,
    ...(item.occurredAt ? { occurredAt: item.occurredAt.toISOString() } : {}),
    ...(item.position !== null ? { position: item.position } : {}),
    ...(item.editedAt ? { editedAt: item.editedAt.toISOString() } : {}),
    ...(item.deletedAt ? { deleted: true as const } : {}),
    ...(item.type !== null ? { type: item.type } : {}),
    ...(item.title !== null ? { title: item.title } : {}),
    ...(childRef ? { page: childRef } : {}),
    ...(item.body !== null ? { body: item.body } : {}),
    ...(item.links.length > 0 ? { links: item.links } : {}),
    ...(item.properties !== null ? { properties: item.properties } : {}),
  };
}

/** Links a read shows per list: an item's links in, its links out, or the items linking a page. */
const LINK_READ_EDGES = 20;

/** Which list a `linksCursor` continues: links into or out of an item, or items linking a page. */
type LinksCursorKind = 'in' | 'out' | 'to';

function linksCursorOf(kind: LinksCursorKind, at: string, end: KnowledgeItemLinkEnd): string {
  return Buffer.from(JSON.stringify({ kind, at, end }), 'utf8').toString('base64url');
}

/** The end a `linksCursor` continues after, refused unless it came from a `kind` read of `at`. */
function linksCursorAfter(
  value: string,
  kinds: LinksCursorKind[],
  at: string,
): { kind: LinksCursorKind; end: KnowledgeItemLinkEnd } {
  let cursor: { kind?: unknown; at?: unknown; end?: { pageId?: unknown; itemId?: unknown } } | undefined;
  try {
    cursor = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    cursor = undefined;
  }
  const end = cursor?.end;
  if (
    !cursor ||
    !kinds.includes(cursor.kind as LinksCursorKind) ||
    cursor.at !== at ||
    typeof end?.pageId !== 'string' ||
    (end.itemId !== null && typeof end.itemId !== 'string')
  ) {
    throw new KnowledgeToolInputError(
      'KNOWLEDGE_CURSOR_INVALID',
      'knowledge_read: this linksCursor belongs to another read; pass it with the ref it came from.',
    );
  }
  return { kind: cursor.kind as LinksCursorKind, end: { pageId: end.pageId, itemId: end.itemId as string | null } };
}

/** Refs for link ends: a page's ref, or `<page ref>@<item id>` for an item. Ends on pages now gone drop out. */
async function linkEndRefs(run: KnowledgeRun, ends: KnowledgeItemLinkEnd[]): Promise<string[]> {
  if (ends.length === 0) return [];
  const pages = await run.storage.getPages({ ids: [...new Set(ends.map(end => end.pageId))], read: run.read });
  const { refs } = await pageRefs(run, pages);
  return ends.flatMap(end => {
    const ref = refs.get(end.pageId) ?? (pages.some(page => page.id === end.pageId) ? end.pageId : undefined);
    if (!ref) return [];
    return [end.itemId ? `${ref}@${end.itemId}` : ref];
  });
}

/** Null when the store keeps no item links. */
async function unlessUnsupported<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if (error instanceof KnowledgeUnsupportedCapabilityError) return null;
    throw error;
  }
}

/** One item's links in and out, {@link LINK_READ_EDGES} each, or one list on from `after`. */
async function itemLinks(
  run: KnowledgeRun,
  sequenceId: string,
  itemId: string,
  after?: { kind: LinksCursorKind; end: KnowledgeItemLinkEnd },
) {
  const [window] =
    (await unlessUnsupported(
      run.storage.listItemLinkWindow({
        pageId: sequenceId,
        itemIds: [itemId],
        read: run.read,
        limit: LINK_READ_EDGES,
        ...(after ? { after: { [itemId]: { [after.kind]: after.end } } } : {}),
      }),
    )) ?? [];
  if (!window) return undefined;
  const list = async (kind: 'in' | 'out') => {
    const { edges, more } = window[kind];
    const ends = edges.map(edge => (kind === 'in' ? edge.from : edge.to));
    const last = ends.at(-1);
    return {
      [kind]: await linkEndRefs(run, ends),
      ...(more && last ? { [`${kind}Cursor`]: linksCursorOf(kind, itemId, last) } : {}),
    };
  };
  if (after) return await list(after.kind as 'in' | 'out');
  return { ...(await list('in')), ...(await list('out')) };
}

/** The timeline items linking the page, {@link LINK_READ_EDGES} at a time. */
async function itemsLinking(run: KnowledgeRun, pageId: string, after?: KnowledgeItemLinkEnd) {
  if (!run.storage.sequences) return undefined;
  const page = await unlessUnsupported(
    run.storage.listItemLinksTo({ pageId, read: run.read, limit: LINK_READ_EDGES, ...(after ? { after } : {}) }),
  );
  if (!page || page.edges.length === 0) return undefined;
  const last = page.edges.at(-1)!.from;
  return {
    linkedFromItems: await linkEndRefs(
      run,
      page.edges.map(edge => edge.from),
    ),
    ...(page.more ? { linkedFromItemsCursor: linksCursorOf('to', pageId, last) } : {}),
  };
}

/** Refs of the readable child pages behind `items`' page items, for {@link itemSummary}. */
async function childPageRefs(run: KnowledgeRun, items: KnowledgeSequenceItemRecord[]): Promise<Map<string, string>> {
  const pages: KnowledgePage[] = [];
  for (const id of new Set(items.flatMap(item => (item.pageId && !item.deletedAt ? [item.pageId] : [])))) {
    const page = await run.storage.getPage({ id, read: run.read });
    if (page && !page.deletedAt) pages.push(page);
  }
  if (pages.length === 0) return new Map();
  const { refs } = await pageRefs(run, pages);
  return new Map(pages.map(page => [page.id, refs.get(page.id) ?? page.id]));
}

/** Whether the store can create sequence pages and write their items atomically. */
function writesSequences(storage: KnowledgeStorage): boolean {
  const capabilities = storage.getCapabilities();
  return !!storage.sequences && !!(capabilities.supportsTransactions || capabilities.supportsSequenceWrites);
}

function sequenceTime(tool: string, field: string, value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const time = parseKnowledgeSequenceTime(value);
  if (!time)
    throw new KnowledgeToolInputError(
      'KNOWLEDGE_DATE_INVALID',
      `${tool}: ${field} must be an ISO 8601 date-time with a zone, e.g. 2026-11-23T12:00:00Z.`,
    );
  return time;
}

/** Whether the page is a sequence: always false on a store without sequences. */
async function isSequence(run: KnowledgeRun, page: KnowledgePage): Promise<boolean> {
  return !!(await sequenceOf(run, page));
}

/** The page's sequence record, or null when it isn't one (or the store has no sequences). */
async function sequenceOf(run: KnowledgeRun, page: KnowledgePage) {
  return (await run.storage.sequences?.getSequence({ pageId: page.id })) ?? null;
}

/** How a read shows a sequence: its order and the item schema it names, resolved now. */
async function sequenceInfo(host: KnowledgePageToolHost, sequence: KnowledgeSequenceRecord) {
  const name = sequence.itemSchema;
  if (name === null) return { orderBy: sequence.orderBy, itemSchema: null };
  // A failed lookup leaves the items readable; writes still refuse (see itemWriteSchema).
  const resolved = await Promise.resolve(host.schemas?.schema(name)).then(
    found => found ?? null,
    () => undefined,
  );
  return {
    orderBy: sequence.orderBy,
    itemSchema:
      resolved === undefined
        ? { name, resolved: null, schemaMissing: false, schemaUnavailable: true as const }
        : { name, resolved, schemaMissing: resolved === null },
  };
}

/**
 * The schema an item write to `sequence` is checked against: null for free-form, else the one its
 * `itemSchema` names. Refuses when Knowledge no longer has that schema, so no item skips its check.
 */
async function itemWriteSchema(host: KnowledgePageToolHost, sequence: KnowledgeSequenceRecord) {
  if (sequence.itemSchema === null) return null;
  const resolved = (await host.schemas?.schema(sequence.itemSchema)) ?? null;
  if (!resolved) {
    throw new KnowledgeToolInputError(
      'KNOWLEDGE_SEQUENCE_SCHEMA_MISSING',
      `knowledge_sequence: this sequence's item schema "${sequence.itemSchema}" is no longer in Knowledge config, so its items can't be written until it is back.`,
    );
  }
  return resolved;
}

const typesSchema = {
  type: 'array',
  items: { type: 'string', pattern: KNOWLEDGE_SEQUENCE_ITEM_TYPE.source },
  minItems: 1,
  maxItems: MAX_KNOWLEDGE_SEQUENCE_TYPE_FILTER,
  description: 'Only items of these types, e.g. ["deploy"]. With `untyped`, untyped items as well.',
} satisfies JSONSchema7;
const untypedSchema = {
  type: 'boolean',
  description: 'Only items without a type (with `types`, those as well).',
} satisfies JSONSchema7;

function noteSummary(note: KnowledgeNote, mentions?: Record<string, string>) {
  return {
    id: note.id,
    text: note.text,
    ...(note.when ? { when: note.when.toISOString() } : {}),
    author: note.provenance.author,
    ...(mentions ? { mentions } : {}),
  };
}

/** Ref → page id (or null when it didn't resolve), shared by the notes of one tool response. */
type MentionCache = Map<string, string | null>;

/**
 * Which `[[ref]]` in a note's text names which page id, for a caller that links them. Each ref is
 * resolved the way the note's write resolved it and kept only when it lands on one of the note's
 * stored mentions; refs that no longer resolve (a renamed page) stay plain text. Lookups are
 * bounded: refs are cached across the response, resolving stops once every stored mention is
 * linked, and a note gets at most a couple of misses beyond its stored mentions.
 */
async function noteMentions(
  run: KnowledgeRun,
  note: KnowledgeNote,
  cache: MentionCache = new Map(),
): Promise<Record<string, string> | undefined> {
  if (!note.mentions.length) return undefined;
  // Null prototype, so `[[constructor]]` or `[[toString]]` is looked up like any other ref.
  const links: Record<string, string> = Object.create(null);
  const linked = new Set<string>();
  let lookups = 0;
  const maxLookups = note.mentions.length + MENTION_LOOKUP_SLACK;
  for (const [, raw] of note.text.matchAll(MENTION)) {
    if (linked.size === note.mentions.length) break;
    const ref = (raw ?? '').trim();
    if (ref in links) continue;
    let id = cache.get(ref);
    if (id === undefined) {
      if (lookups >= maxLookups) break;
      lookups++;
      try {
        id = (await run.page(ref)).id;
      } catch {
        // Not found or now ambiguous: leave it as text.
        id = null;
      }
      cache.set(ref, id);
    }
    if (id && note.mentions.includes(id)) {
      links[ref] = id;
      linked.add(id);
    }
  }
  return Object.keys(links).length ? links : undefined;
}

async function noteSummaries(run: KnowledgeRun, notes: KnowledgeNote[], cache: MentionCache = new Map()) {
  const summaries = [];
  for (const note of notes) summaries.push(noteSummary(note, await noteMentions(run, note, cache)));
  return summaries;
}

/** What a run can do in a scope it holds: contributors and up can write, viewers only read. */
type HeldScopeAccess = 'write' | 'read' | 'none';

/** A scope the run holds, whether or not it has a scope page yet. */
type HeldScope = { address: string; page?: KnowledgePage; role: KnowledgeRole | null; can: HeldScopeAccess };

/**
 * Every scope the run holds, in principal order, with its role and what it can do there. A held scope
 * gets its page on the first write, so before that its role comes from the declarations and the parent
 * that write would link it under: without it a model sees no scopes on its first turn and concludes it
 * has nowhere to write. A stored scope it can't read keeps only its address.
 */
export async function heldScopes(run: KnowledgeRun): Promise<HeldScope[]> {
  const stored = await run.storage.getScopesByAddress(run.principals);
  const entries = await publishedEntries(run);
  const principals = run.principals.filter(
    address =>
      !run.runtime.requiresRoute(address) || stored.some(page => page.address === address && entries.has(page.id)),
  );
  return Promise.all(
    principals.map(async address => {
      const found = stored.find(scope => scope.address === address);
      const page = found && knowledgeScopeReadable(found, run.read) ? found : undefined;
      const role = found
        ? await run.roleOn(found)
        : knowledgeRoleOn(run.runtime.compiled, run.principals, {
            address,
            parentAddress: await run.runtime.firstWriteParentAddress(address, run.principals),
          });
      const can: HeldScopeAccess = !role ? 'none' : knowledgeRoleAtLeast(role, 'contributor') ? 'write' : 'read';
      return { address, ...(page ? { page } : {}), role, can };
    }),
  );
}

/**
 * Scope pages for addresses the run names; each must be readable. A held scope start left for its first
 * write that doesn't exist yet has nothing in it, as an empty scope created at start would, so it adds none.
 */
async function readableScopes(run: KnowledgeRun, addresses: string[]): Promise<KnowledgePage[]> {
  const page = addresses.find(address => address.includes('#'));
  if (page) {
    throw new KnowledgeToolInputError(
      'KNOWLEDGE_SEARCH_SCOPE_IS_PAGE',
      `"${page}" is a page ref, not a scope. scope takes scope addresses such as "${page.slice(0, page.indexOf('#'))}"; to see what is under the page, use knowledge_list with from: "${page}".`,
    );
  }
  const scopes = await run.storage.getScopesByAddress(addresses);
  for (const address of addresses) {
    const scope = scopes.find(candidate => candidate.address === address);
    if (!scope && run.principals.includes(address) && run.runtime.defersOnWrite(address)) continue;
    if (!scope || !knowledgeScopeReadable(scope, run.read)) throw new KnowledgeNotFoundError(address);
  }
  return scopes;
}

/** The most distinct `[[links]]` one write's feedback checks; the rest are counted as unchecked. */
const MAX_FEEDBACK_LINKS = 20;

/** A link the run can't resolve to one page: missing or unreadable (no candidates), or an ambiguous name. */
interface UnresolvedLink {
  ref: string;
  candidates?: string[];
}

/** How `[[links]]` resolve for this run, looking up at most `limit` distinct refs and counting the rest as unchecked. */
async function checkLinks(
  run: KnowledgeRun,
  refs: Iterable<string>,
  limit = MAX_FEEDBACK_LINKS,
  homeScopeId?: string,
  // A feedback check only looks; a stored mention id needs the page, so a mention creates a held deferred scope.
  createsNothing = true,
): Promise<{ ids: string[]; unresolved: UnresolvedLink[]; unchecked: number }> {
  const ids = new Set<string>();
  const unresolved: UnresolvedLink[] = [];
  const seen = new Set<string>();
  let unchecked = 0;
  for (const raw of refs) {
    const ref = raw.trim();
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    if (seen.size > limit) {
      unchecked++;
      continue;
    }
    try {
      ids.add((await run.page(ref, undefined, { createsNothing })).id);
    } catch (error) {
      if (error instanceof KnowledgeAmbiguousNameError) {
        // The stored body-link index resolves a name to the one page in the linking page's home scope first.
        const inHome = homeScopeId
          ? await run.storage.findPagesByName({ name: ref, read: run.read, scopeId: homeScopeId, limit: 2 })
          : [];
        if (inHome.length === 1) ids.add(inHome[0]!.id);
        else unresolved.push({ ref, candidates: error.candidates });
      } else if (error instanceof KnowledgeNotFoundError) unresolved.push({ ref });
      else throw error;
    }
  }
  return { ids: [...ids], unresolved, unchecked };
}

/** {@link checkLinks} for body `[[links]]`, each by the ref it names (the text before its label). */
async function checkBodyLinks(run: KnowledgeRun, body: string | undefined, homeScopeId: string) {
  const ids = new Set<string>();
  const unresolved = new Map<string, UnresolvedLink>();
  let unchecked = 0;
  let looked = 0;
  for (const ref of knowledgeBodyLinkRefs(body).keys()) {
    if (looked >= MAX_FEEDBACK_LINKS) {
      unchecked++;
      continue;
    }
    looked++;
    const result = await checkLinks(run, [ref], 1, homeScopeId);
    for (const id of result.ids) ids.add(id);
    for (const entry of result.unresolved) unresolved.set(entry.ref, entry);
  }
  return { ids: [...ids], unresolved: [...unresolved.values()], unchecked };
}

/** Resolves every `[[mention]]` among readable pages, since the ids are stored; unresolved and ambiguous names stay plain text. */
function resolveMentions(run: KnowledgeRun, text: string) {
  return checkLinks(
    run,
    [...text.matchAll(MENTION)].map(([, ref]) => ref!),
    Infinity,
    undefined,
    false,
  );
}

const UNRESOLVED_LINKS_HINT =
  "Some [[links]] don't resolve to one page you can read. Link with the ref a Knowledge result or pinned page shows, e.g. [[org:acme#policies/refund]]; for an ambiguous name, use one of its candidates.";

interface LinkFeedback {
  unresolvedLinks?: UnresolvedLink[];
  uncheckedLinks?: number;
  hint?: string;
}

/** The tool-result fields reporting links that didn't resolve, or none when every checked link resolved. */
function linkFeedbackResult(links: { unresolved: UnresolvedLink[]; unchecked: number } | undefined): LinkFeedback {
  return {
    ...(links?.unresolved.length ? { unresolvedLinks: links.unresolved, hint: UNRESOLVED_LINKS_HINT } : {}),
    ...(links?.unchecked ? { uncheckedLinks: links.unchecked } : {}),
  };
}

/**
 * Feedback on a write that has already committed: a failure here must not turn the write into an error,
 * so it is logged and the feedback left out.
 */
async function bestEffort<T>(
  host: KnowledgePageToolHost,
  what: string,
  work: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    host.warn?.(
      `Knowledge ${what} feedback failed; the write itself succeeded: ${error instanceof Error && error.stack ? error.stack : String(error)}`,
    );
    return undefined;
  }
}

/**
 * Longest key, in characters, a path create makes: MySQL's `key` column is `VARCHAR(255)`, the
 * tightest store, and core declares no key length. Checked before writing, since MySQL writes the
 * parents without a transaction.
 */
const MAX_KNOWLEDGE_PAGE_KEY_LENGTH = 255;

/**
 * Creates a page named with a path like "a/b/c": titles split on "/" as the importer splits a path,
 * the last one the page's title, each earlier one a page under `parent` found by key path or created
 * empty, keyed {@link knowledgeImportKey} of its title as the importer keys its folders. The page's
 * key is `key` when given, else the last title's key.
 *
 * Each title is trimmed. Before writing anything it refuses a path the importer would refuse, a
 * parent without a key path, a key over {@link MAX_KNOWLEDGE_PAGE_KEY_LENGTH} characters, a returned
 * ref whose {@link knowledgeLinkRefKey} is over the store limit UTF-16 units
 * (so a `[[link]]` to it would be skipped), a page already at the path, and a page the store would
 * refuse for its key or description. On a store with transactions the parents and the page are
 * written in one transaction, so a failure writes nothing. On a store without them, a store error
 * after some parents are made leaves those parents. A parent another write creates at the same
 * moment is reused, not duplicated; a page another write creates at the same path is refused as
 * already existing. `parent` may instead be the address of a held scope left for its first write
 * ({@link KnowledgeRun.defersScopeToWrite}): the scope (and a held parent it belongs to) is created in the
 * same write, after every check above, so a refused path creates no scope; on a store without transactions,
 * a store error after it is made leaves it, as it leaves parents.
 */
async function createKnowledgePageAtPath(
  run: KnowledgeRun,
  parent: KnowledgePage | string,
  args: {
    record?: Awaited<ReturnType<typeof pageRecord>>;
    name: string;
    key?: string;
    description?: string;
    body?: string;
    occurredAt?: Date;
  },
  sequence?: { orderBy: KnowledgeSequenceOrderBy; itemSchema: string | null },
): Promise<{ created: KnowledgePage; made: KnowledgePage[] }> {
  const { provenance } = run;
  const { name } = args;
  const titles = name.split('/').map(title => title.trim());
  // A scope address: a held scope left for its first write, created inside this write.
  const deferred = typeof parent === 'string' ? parent : undefined;
  const chain =
    typeof parent === 'string' ? [] : await run.storage.getPageParents({ parentId: parent.id, read: 'all' });
  const address = deferred ?? chain.at(-1)!.address;
  const parentKeys = chain
    .slice(0, -1)
    .reverse()
    .map(page => page.key);
  const problem = knowledgePagePathProblem(titles, parentKeys.length, knowledgeLimits(run.storage).pageDepth);
  if (problem)
    throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_PATH_INVALID', `Page name "${name}" is a path, but ${problem}.`);
  if (typeof parent !== 'string' && parentKeys.some(pageKey => pageKey === undefined)) {
    throw new KnowledgeToolInputError(
      'KNOWLEDGE_PAGE_PATH_INVALID',
      `Page name "${name}" is a path, but parent "${parent.name}" (or one of its parents) has no key, so the path can't be followed from it.`,
    );
  }
  const keys = titles.map(knowledgeImportKey);
  const leafKey = args.key ?? keys.at(-1)!;
  const keyProblem = knowledgePageKeyProblem(leafKey);
  if (keyProblem) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_KEY_INVALID', keyProblem);
  const long = [...keys.slice(0, -1), leafKey].find(pageKey => [...pageKey].length > MAX_KNOWLEDGE_PAGE_KEY_LENGTH);
  if (long !== undefined) {
    throw new KnowledgeToolInputError(
      'KNOWLEDGE_PAGE_PATH_INVALID',
      `Page name "${name}" is a path, but page keys must be at most ${MAX_KNOWLEDGE_PAGE_KEY_LENGTH} characters ("${[...long].slice(0, 20).join('')}…" is ${[...long].length}).`,
    );
  }
  const from = parentKeys as string[];
  // The ref this returns, checked as body links check theirs, so linking to it can't be skipped.
  const ref = `${address}#${[...from, ...keys.slice(0, -1), leafKey].join('/')}`;
  if (address && knowledgeLinkRefKey(ref).length > knowledgeLimits(run.storage).linkRefLength) {
    throw new KnowledgeToolInputError(
      'KNOWLEDGE_PAGE_PATH_INVALID',
      `Page name "${name}" is a path, but its ref "${[...ref].slice(0, 40).join('')}…" would be ${knowledgeLinkRefKey(ref).length} UTF-16 units, over the ${knowledgeLimits(run.storage).linkRefLength} a [[link]] can reach; use shorter titles or key.`,
    );
  }
  assertKnowledgePageDescriptionWithinBound(args.description || undefined);
  const paths = [
    ...titles.slice(0, -1).map((_, i) => [...from, ...keys.slice(0, i + 1)]),
    [...from, ...keys.slice(0, -1), leafKey],
  ];
  // A scope not created yet has no pages; one another write creates meanwhile is checked in the write.
  let found = 0;
  for (const path of chain.length ? paths : []) {
    if (!(await run.storage.getPageByPath({ scopeId: chain.at(-1)!.id, path, read: run.read }))) break;
    // A page under an existing parent with the leaf's key: only possible when every parent exists.
    if (path === paths.at(-1)) {
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_PAGE_PATH_TAKEN',
        `"${name}" already exists at that path; edit it, or pick another name or key.`,
      );
    }
    found++;
  }
  // A title may hold "|", but a page this creates may not take it into its key; existing parents keep theirs.
  for (const path of paths.slice(found)) {
    const separatorProblem = knowledgePageKeySeparatorProblem(path.at(-1)!);
    if (separatorProblem)
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_PAGE_PATH_INVALID',
        `Page name "${name}" is a path, but ${separatorProblem}`,
      );
  }
  const changed = (segments: string[]) =>
    new KnowledgeToolInputError(
      'KNOWLEDGE_PAGE_PATH_CHANGED',
      `"${segments.join('/')}" changed while "${name}" was being created; try again.`,
    );
  const isConflict = (error: unknown) => (error as Error | undefined)?.name === 'KnowledgePageKeyConflictError';
  const write = async (storage: KnowledgeStorage) => {
    const made: KnowledgePage[] = [];
    const scope = deferred
      ? (await run.runtime.materializeScopeIn(storage, deferred, provenance, run.principals)).scope
      : chain.at(-1)!;
    const at = await ensureKnowledgePagePath(storage, {
      scopeId: scope.id,
      from: { page: typeof parent === 'string' ? scope : parent, keys: from },
      segments: titles.slice(0, -1),
      read: run.read,
      changed,
      create: async (under, key, title, path) => {
        // A parent the check above found may be gone by now; the folder made in its place takes no "|" key.
        const separatorProblem = knowledgePageKeySeparatorProblem(key);
        if (separatorProblem)
          throw new KnowledgeToolInputError(
            'KNOWLEDGE_PAGE_PATH_INVALID',
            `Page name "${name}" is a path, but ${separatorProblem}`,
          );
        try {
          const page = await storage.createPage({ parentId: under.id, key, name: title, body: '', provenance });
          made.push(page);
          return page;
        } catch (error) {
          if (!isConflict(error)) throw error;
          // Another write made this parent first: use it.
          const raced = await storage.getPageByPath({ scopeId: scope.id, path, read: run.read });
          if (!raced || raced.parentId !== under.id || raced.key !== key) throw changed(path.slice(from.length));
          return raced;
        }
      },
    });
    try {
      const leaf = {
        ...(args.record && { record: args.record }),
        parentId: at.page.id,
        key: leafKey,
        name: titles.at(-1)!,
        description: args.description,
        body: args.body,
        ...(args.occurredAt ? { occurredAt: args.occurredAt } : {}),
        provenance,
      };
      const created = sequence
        ? await storage.createSequencePage({ page: leaf, sequence })
        : await storage.createPage(leaf);
      return { created, made };
    } catch (error) {
      if (!isConflict(error)) throw error;
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_PAGE_PATH_TAKEN',
        `"${name}" already exists at that path; edit it, or pick another name or key.`,
      );
    }
  };
  return run.storage.getCapabilities().supportsTransactions ? run.storage.transaction(write) : write(run.storage);
}

async function visibleNote(run: KnowledgeRun, id: string): Promise<{ note: KnowledgeNote; page: KnowledgePage }> {
  const note = await run.storage.getNote({ id, read: run.read });
  const page = note ? await run.storage.getPage({ id: note.pageId, read: run.read }) : null;
  if (!note || !page)
    throw new KnowledgeToolInputError('KNOWLEDGE_NOTE_NOT_FOUND', `Knowledge note "${id}" not found.`);
  return { note, page };
}

/** Shared persona audiences need editor authority even when the run holds them. */
async function requireAudienceAuthority(run: KnowledgeRun, audience: string[]): Promise<void> {
  for (const address of audience) {
    const match = run.runtime.compiled.match(address);
    const sharedPersona =
      match?.compiled.declaration.mint === 'run-identity' &&
      match.compiled.pattern.params.some(param => param === 'role' || param === 'teamId');
    if (run.principals.includes(address) && !sharedPersona) continue;
    if (!match) {
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_UNDECLARED_SCOPE',
        `Pin audience "${address}" does not match a declared scope type.`,
      );
    }
    const [scope] = await run.storage.getScopesByAddress([address]);
    const role = scope ? await run.roleOn(scope) : knowledgeRoleOn(run.runtime.compiled, run.principals, { address });
    if (!knowledgeRoleAtLeast(role, 'editor')) {
      throw new Error(`Pinning for "${address}" needs holding it or editor on it; this run has neither.`);
    }
  }
}

function searchTool(host: KnowledgePageToolHost) {
  return createTool({
    id: 'knowledge_search',
    description:
      'Search the knowledge this run can read: page names, descriptions, bodies, notes and sequence items (dated entries, e.g. events or messages). A page hit whose body contains a matched word carries a short `snippet` around it, numbered line by line like knowledge_read (with the heading it sits under when that is out of view), the `line` the snippet is centred on and `matchingLines`, how many lines match; read from that line, or with `match`, before relying on a snippet. Optional `scope` narrows to pages in those scopes. ' +
      '`in` (a sequence page), `since`, `until`, `types` or `untyped` search items alone. ' +
      'For paged search of items, set `properties` ({} for all). Repeat the same search with `cursor` set to `nextCursor` until absent. Paged search can return fewer items than an unpaged search for the same query. ' +
      'Results are the best matches up to `limit`; more may match, so narrow the query or raise `limit` when a list looks short.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'A search term or short phrase. Use an empty string with pageProperties to filter without text.',
        },
        pageProperties: {
          type: 'object',
          additionalProperties: { type: ['string', 'number', 'boolean', 'null'] },
          description:
            'Only pages and their notes matching all top-level page properties exactly. Do not combine with item filters.',
        },
        scope: { ...scopeListSchema, description: 'Only search pages in these scopes (addresses).' },
        limit: { ...limitSchema, description: 'Maximum results. Defaults to 10.' },
        in: { type: 'string', minLength: 1, description: 'Only items of this sequence page (a page ref).' },
        since: {
          type: 'string',
          pattern: KNOWLEDGE_SEQUENCE_TIME_PATTERN,
          description:
            'Only items that happened at or after this ISO 8601 date-time with a zone, e.g. 2026-11-23T12:00:00Z.',
        },
        until: {
          type: 'string',
          pattern: KNOWLEDGE_SEQUENCE_TIME_PATTERN,
          description:
            'Only items that happened before this ISO 8601 date-time with a zone, e.g. 2026-11-23T12:00:00Z.',
        },
        properties: {
          type: 'object',
          additionalProperties: { type: ['string', 'number', 'boolean', 'null'] },
          description:
            'Only item hits matching every top-level property exactly, including its JSON type. Null requires a present null.',
        },
        cursor: {
          type: 'string',
          minLength: 1,
          description: 'Last item id from nextCursor. Keep properties and all other filters the same.',
        },
        types: typesSchema,
        untyped: untypedSchema,
      },
      required: ['query'],
      additionalProperties: false,
    } satisfies JSONSchema7,
    execute: async (input, context) => {
      const {
        query,
        scope,
        limit,
        in: inRef,
        since: sinceInput,
        until: untilInput,
        properties,
        pageProperties,
        cursor,
        types,
        untyped,
      } = input as {
        query: string;
        scope?: string[];
        limit?: number;
        in?: string;
        since?: string;
        until?: string;
        pageProperties?: SearchKnowledgeSequenceItemsInput['properties'];
        properties?: SearchKnowledgeSequenceItemsInput['properties'];
        cursor?: string;
        types?: string[];
        untyped?: boolean;
      };
      const since = sequenceTime('knowledge_search', 'since', sinceInput);
      const until = sequenceTime('knowledge_search', 'until', untilInput);
      const run = await start(host, context);
      const scopeIds = scope ? (await readableScopes(run, scope)).map(page => page.id) : undefined;
      const max = limitOf(limit);
      // Approximate vector top-k has no exhaustive continuation. Opt into keyword paging explicitly.
      const paged = properties !== undefined || cursor !== undefined;
      if (paged && !run.storage.getCapabilities().supportsItemSearchOptions) {
        throw new KnowledgeUnsupportedCapabilityError('item search property filters and cursors');
      }
      const itemsOnly = paged || !!(inRef || since || until || types || untyped);
      if (pageProperties !== undefined && itemsOnly)
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_SEARCH_INCOMPATIBLE_FILTERS',
          'knowledge_search: pageProperties cannot be combined with item filters.',
        );
      if (!query && pageProperties === undefined)
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_SEARCH_QUERY_REQUIRED',
          'knowledge_search: provide query or pageProperties.',
        );
      let sequenceIds: string[] | undefined;
      if (inRef) {
        const page = await run.pageOrCloseMatches(inRef);
        if (!(await isSequence(run, page)))
          throw new KnowledgeToolInputError(
            'KNOWLEDGE_SEARCH_NOT_SEQUENCE',
            `knowledge_search: "${inRef}" is not a sequence.`,
          );
        sequenceIds = [page.id];
      }
      // Keyword search has no quoting: a quote mark would be matched as a literal character, so
      // `"api" "responses"` would find nothing. Search the quoted words instead.
      const words = knowledgeSearchQuery(query);
      // Every scope named is a held one that doesn't exist yet: nothing can match.
      const none = scopeIds?.length === 0;
      const sequences = run.storage.sequences;
      const candidates =
        words && pageProperties === undefined && sequences && !none
          ? await sequences.searchItems({
              query: words,
              read: run.read,
              sequenceIds,
              scopeIds,
              since,
              until,
              ...(types ? { types } : {}),
              ...(untyped ? { untyped: true } : {}),
              ...(properties !== undefined ? { properties } : {}),
              ...(cursor !== undefined ? { cursor } : {}),
              limit: paged ? max + 1 : max,
            })
          : [];
      const nextCursor = candidates.length > max ? candidates[max - 1]?.id : undefined;
      const itemRecords = candidates.slice(0, max);
      const sequencePages = new Map<string, KnowledgePage>();
      for (const id of new Set(itemRecords.map(item => item.sequenceId))) {
        const page = await run.storage.getPage({ id, read: run.read });
        if (page) sequencePages.set(id, page);
      }
      const itemHits: SearchHit[] = itemRecords.flatMap(item => {
        const page = sequencePages.get(item.sequenceId);
        return page ? [{ type: 'item' as const, item, page }] : [];
      });
      const lexical: SearchHit[] =
        (words || pageProperties !== undefined) && !itemsOnly && !none
          ? await run.storage.searchPages({
              query: words,
              read: run.read,
              scopeIds,
              limit: max,
              ...(pageProperties !== undefined && { properties: pageProperties }),
            })
          : [];
      let semanticTruncated = false;
      let semanticWarning: string | undefined;
      let hits = lexical;
      let itemList = itemHits;
      if (host.semantic && words && !none && !paged) {
        const inScope = (page: KnowledgePage) => !scopeIds || scopeIds.includes(page.scopeId);
        // Built here, outside the vector callback, so a malformed type key throws to the caller.
        const typeFilter = knowledgeSequenceTypeFilter({ types, untyped });
        // An item hit passes the same filters keyword item search applies.
        const itemPasses = (item: KnowledgeSequenceItemRecord) =>
          !item.deletedAt &&
          (!sequenceIds || sequenceIds.includes(item.sequenceId)) &&
          (!since || (!!item.occurredAt && item.occurredAt >= since)) &&
          (!until || (!!item.occurredAt && item.occurredAt < until)) &&
          knowledgeSequenceTypeMatches(typeFilter, item.type);
        // Every vector hit is re-read under the run's read scope before it can take a slot.
        const semantic = await host.semantic.search<SearchHit>(
          query,
          max,
          async candidate => {
            if (candidate.kind === 'item') {
              if (!sequences || pageProperties !== undefined) return null;
              const item = await sequences.getItem({
                sequenceId: candidate.sequenceId,
                id: candidate.id,
                read: run.read,
              });
              if (!item || !itemPasses(item) || itemDigest(item) !== candidate.digest) return null;
              const page = await run.storage.getPage({ id: item.sequenceId, read: run.read });
              return page && !page.deletedAt && inScope(page) ? { type: 'item', item, page } : null;
            }
            if (itemsOnly) return null;
            return readSemanticPageHit(run.storage, candidate, run.read, scopeIds, pageProperties);
          },
          {
            truncated: () => {
              semanticTruncated = true;
            },
            // Keyword results still answer when the embedder or vector store is down.
            unavailable: error => {
              if (error instanceof Error && error.message.includes('knowledge.reembed()'))
                semanticWarning = error.message;
              host.warn?.(`Knowledge semantic search failed; returning keyword results only: ${String(error)}`);
            },
          },
        );
        hits = fuse([lexical, semantic.filter(hit => hit.type !== 'item')], max);
        itemList = fuse([itemHits, semantic.filter(hit => hit.type === 'item')], max);
      }
      // Items join as one more ranked list.
      if (itemsOnly) hits = itemList;
      else if (itemList.length) hits = fuse([hits, itemList], max);
      const addresses = await pageRefs(
        run,
        hits.map(hit => hit.page),
      );
      const mentionCache: MentionCache = new Map();
      const childRefs = await childPageRefs(
        run,
        hits.flatMap(hit => (hit.type === 'item' ? [hit.item] : [])),
      );
      const results = await Promise.all(
        hits.map(async hit =>
          hit.type === 'page'
            ? { type: 'page' as const, page: searchPageSummary(hit.page, addresses, words) }
            : hit.type === 'item'
              ? {
                  type: 'item' as const,
                  page: pageSummary(hit.page, addresses),
                  item: itemSummary(hit.item, addresses.refs.get(hit.page.id) ?? hit.page.id, childRefs),
                }
              : {
                  type: 'note' as const,
                  page: pageSummary(hit.page, addresses),
                  note: noteSummary(hit.note, await noteMentions(run, hit.note, mentionCache)),
                },
        ),
      );
      const matched = results.some(result => result.type === 'page' && 'line' in result.page);
      const readWords = knowledgeSearchWords(words);
      const readMatch =
        readWords.length <= READ_MATCH_MAX_WORDS
          ? JSON.stringify(readWords)
          : `${JSON.stringify(readWords.slice(0, READ_MATCH_MAX_WORDS))} (the first ${READ_MATCH_MAX_WORDS} of your ${readWords.length} search words; search again with fewer words to see the rest)`;
      const readOn = matched
        ? [
            `snippet: each page hit's \`line\` is the line its snippet is centred on (numbered as in the snippet), and \`matchingLines\` how many lines have a matched word. Pass the hit's ref as page to read on from that line with knowledge_read { page, from: { line } }, or to see every match with knowledge_read { page, match: ${readMatch} }.`,
          ]
        : [];
      const more = [
        ...(paged
          ? []
          : hits.length === 0
            ? [
                pageProperties === undefined
                  ? `results: no page or note contains any word of ${JSON.stringify(words || query)}. Search again with different key words, or browse with knowledge_list.`
                  : words
                    ? `results: no page matching these properties, or its notes, contains any word of ${JSON.stringify(words)}. Try different key words, different values or fewer properties.`
                    : 'results: no pages match these properties. Try different values or fewer properties.',
              ]
            : hits.length === max
              ? [
                  max < MAX_LIMIT
                    ? `results: showing the top ${max}. If none of these is what you need, narrow the query, raise the limit (up to ${MAX_LIMIT}), or browse with knowledge_list.`
                    : `results: showing the top ${max}, the most one search returns. Narrow the query or scope, or browse with knowledge_list.`,
                ]
              : []),
        ...readOn,
      ];
      return {
        results,
        ...(nextCursor ? { nextCursor } : {}),
        ...(semanticTruncated ? { semanticTruncated } : {}),
        ...(semanticWarning ? { semanticWarning } : {}),
        ...(more.length ? { more } : {}),
      };
    },
  });
}

/** Estimated tokens a list adds to a `knowledge_read` result. */
function inlineSize(list: unknown[]): number {
  return list.length ? estimateTokenCount(JSON.stringify(list)) : 0;
}

/** "10 notes", or "more than 10 notes" when a cursor says there are more. */
function leftOut(count: number, hasMore: boolean, noun: string): string {
  return `${hasMore ? 'more than ' : ''}${count} ${noun}${count === 1 && !hasMore ? '' : 's'}`;
}

/** Lines shown before and after each `match` hit unless `context` says otherwise, and the most it may ask for. */
const KNOWLEDGE_READ_MATCH_CONTEXT = 2;
const KNOWLEDGE_READ_MATCH_CONTEXT_MAX = 20;

const linePositionSchema: JSONSchema7 = {
  type: 'object',
  properties: {
    line: { type: 'integer', minimum: 1 },
    col: { type: 'integer', minimum: 0 },
  },
  required: ['line'],
  additionalProperties: false,
};

/** How `from` was given, for telling the reader how to go on. */
function fromText(at: KnowledgeLinePosition): string {
  return JSON.stringify(at.col ? { line: at.line, col: at.col } : { line: at.line });
}

/** What `knowledge_read` returns of a body: the whole of it, its outline, a section or matches, a window at a time. */
function bodyView(
  body: string,
  input: {
    outline?: boolean;
    section?: string;
    match?: string[];
    context: number;
    from?: KnowledgeLinePosition;
    more: string[];
    maxTokens: number;
    canEdit: boolean;
  },
): {
  body?: string;
  lines?: string;
  range?: KnowledgeLineRange;
  lineCount?: number;
  outline?: ReturnType<typeof knowledgeBodyOutline>;
  matches?: Array<{ range: KnowledgeLineRange; lines: string }>;
} {
  const { more } = input;
  if (!body) {
    if (input.outline || input.section || input.match) more.push('body: the page has no body.');
    return {};
  }
  if (input.outline) {
    const outline = knowledgeBodyOutline(body);
    if (outline.length > KNOWLEDGE_READ_OUTLINE_ENTRIES) {
      more.push(
        `outline: showing ${KNOWLEDGE_READ_OUTLINE_ENTRIES} of ${outline.length} headings. Read a section to see the headings under it.`,
      );
    }
    if (!outline.length) more.push('outline: the body has no headings. Read it by line with from instead.');
    return { outline: outline.slice(0, KNOWLEDGE_READ_OUTLINE_ENTRIES) };
  }
  const lines = new KnowledgeBodyLines(body);
  const from = input.from ? lines.startOffset(input.from) : 0;
  if (input.match) {
    const parts = knowledgeBodyGrep(lines, input.match, input.context, from);
    if (!parts.length) {
      more.push(
        `match: no line${input.from ? ` from line ${input.from.line}` : ''} contains ${input.match.map(term => JSON.stringify(term)).join(' or ')}.`,
      );
      return { matches: [], lineCount: lines.count };
    }
    const matches: Array<{ range: KnowledgeLineRange; lines: string }> = [];
    let tokens = 0;
    for (const part of parts) {
      const shown = lines.numbered(part.start, part.end);
      tokens += estimateTokenCount(shown);
      if (matches.length && tokens > input.maxTokens) {
        more.push(
          `match: stopped at about ${input.maxTokens.toLocaleString('en-US')} tokens; more matches from line ${lines.lineAt(part.start)}. Read again with the same match and from: ${fromText({ line: lines.lineAt(part.start) })}.`,
        );
        break;
      }
      matches.push({
        range: { start: lines.startPosition(part.start), end: lines.endPosition(part.end) },
        lines: shown,
      });
    }
    return { matches, lineCount: lines.count };
  }
  let start = from;
  let limit = body.length;
  let again = '';
  if (input.section) {
    const found = knowledgeBodySection(body, input.section);
    if ('candidates' in found) {
      const headings = found.candidates.map(title => `"${title}"`).join(', ');
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_SECTION_NOT_FOUND',
        `knowledge_read: no section titled "${input.section}". ${headings ? `Headings include: ${headings}.` : 'The body has no headings.'}`,
      );
    }
    limit = found.section.end;
    if (body.endsWith('\n', limit) && limit > found.section.start) limit--;
    if (from > limit) {
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_SECTION_START_OUT_OF_RANGE',
        `knowledge_read: line ${input.from!.line} is past the end of section "${found.section.title}", which ends at line ${lines.lineAt(limit)}.`,
      );
    }
    start = Math.max(from, found.section.start);
    again = `section: ${JSON.stringify(input.section)}, `;
  }
  const window = knowledgeBodyWindow(lines, start, limit, input.maxTokens);
  // A whole body that fits comes as it is; any part comes numbered, with the range a write takes back.
  if (!input.section && start === 0 && window.next === undefined) return { body };
  // A first read cut short shows the whole body at a glance instead: every heading with its line
  // number and the first lines under it, so the reader can go straight to the section it needs.
  if (window.next !== undefined && !input.section && !input.from) {
    const headings = knowledgeBodyOutline(body);
    const skeleton = headings.length
      ? knowledgeBodySkeleton(
          lines,
          headings.map(heading => heading.line),
          input.maxTokens,
        )
      : undefined;
    if (skeleton !== undefined) {
      more.push(
        `body: the page is ${lines.count} lines, too long to show whole, so \`lines\` shows every heading and the first lines under it; ⋯ marks lines left out and … a line cut short. Read the part you need with section (a heading) or from (a line number), then answer.${input.canEdit ? ' To edit, read that part first: this view has no range to write back.' : ''}`,
      );
      return { lines: skeleton, lineCount: lines.count };
    }
  }
  const range = { start: lines.startPosition(window.start), end: lines.endPosition(window.end) };
  // A first read cut short also lists the headings it did not reach, so the reader can go
  // straight to the section it needs instead of paging toward it line by line.
  const below =
    window.next !== undefined && !input.section && !input.from
      ? knowledgeBodyOutline(body).filter(heading => heading.line > range.end.line)
      : [];
  const outline: typeof below = [];
  let outlineTokens = 0;
  for (const heading of below) {
    outlineTokens += estimateTokenCount(JSON.stringify(heading));
    if (outlineTokens > KNOWLEDGE_READ_REST_OUTLINE_TOKENS) break;
    outline.push(heading);
  }
  if (window.next !== undefined) {
    const next = lines.startPosition(window.next);
    more.push(
      outline.length
        ? `body: showing lines ${range.start.line}–${range.end.line} of ${lines.count}. \`outline\` lists the ${outline.length < below.length ? `first ${outline.length} of ${below.length} headings below (all of them with outline: true)` : 'headings below'}; read the one you need with section, or read on with from: ${fromText(next)}.`
        : `body: showing lines ${range.start.line}–${range.end.line} of ${lines.count}. Read on with ${again}from: ${fromText(next)}.`,
    );
  }
  return {
    lines: lines.numbered(window.start, window.end),
    range,
    lineCount: lines.count,
    ...(outline.length ? { outline } : {}),
  };
}

function readTool(host: KnowledgePageToolHost, canEdit: boolean) {
  return createTool({
    id: 'knowledge_read',
    description:
      'Read a page: its body, its notes, its child pages and the notes on other pages that mention it. Read a scope address (org:acme) to browse that scope. Without `page`, lists every scope this run holds, with its role and whether it can read or write there, including scopes with no page this run can read yet (`empty`). ' +
      `When a page's notes, or the notes mentioning it, come to more than ${KNOWLEDGE_READ_INLINE_TOKENS.toLocaleString('en-US')} tokens, a whole read leaves them out and counts them in \`more\`; read them on their own with \`notes\` or \`mentionedIn\`. ` +
      `A body returns at most ${maxTokensOf(host).toLocaleString('en-US')} tokens at a time. A body that fits comes whole as \`body\`; a longer one comes as numbered \`lines\` (\`12│text\`) with the \`range\` they cover, and \`more\` says where to read on; a first read of a long page shows every heading with its line number and the first lines under it, so you can pick the part to read. ` +
      'For a long page, ask for its `outline` of headings with their line numbers, read one `section`, or `match` terms to see only the lines that contain them, with `context` lines around each. ' +
      'Those part reads return just that part of the body. ' +
      (canEdit ? 'To edit part of a long body, pass the `range` a read gave you to knowledge_page. ' : '') +
      `A sequence page (ordered items: dated ones such as events or messages, or ones in a set order such as runbook steps) comes with its first ${SEQUENCE_READ_ITEMS} items: newest first when dated, first by position otherwise. Its child pages are items too. Read more of them with \`sequence\`: a \`cursor\`, a time range (dated sequences), the other order, or some types. ` +
      `An item ref (\`<page ref>@<item id>\`, from a read or a search) reads that one item, with the refs of what links to it (\`links.in\`) and what it links to (\`links.out\`), ${LINK_READ_EDGES} of each at a time. ` +
      `A page read lists the timeline items whose bodies link it in \`linkedFromItems\`, ${LINK_READ_EDGES} at a time. Read on with the \`linksCursor\` a read gives.`,
    inputSchema: {
      type: 'object',
      properties: {
        page: { type: 'string', minLength: 1, description: pageRefDescription },
        notes: {
          type: 'boolean',
          description: "Return only the page's notes, however long, without its body.",
        },
        mentionedIn: {
          type: 'boolean',
          description: 'Return only the notes on other pages that mention this page, however long, without its body.',
        },
        cursor: {
          type: 'string',
          minLength: 1,
          description: "The previous result's nextCursor: returns only the next notes.",
        },
        mentionedInCursor: {
          type: 'string',
          minLength: 1,
          description: "The previous result's mentionedInCursor: returns only the next notes that mention this page.",
        },
        outline: {
          type: 'boolean',
          description: "Return the body's headings with their sizes in tokens instead of the body.",
        },
        section: {
          type: 'string',
          minLength: 1,
          description:
            'Return only the section under this heading (its title, or a unique part of it), subsections included.',
        },
        match: {
          anyOf: [
            { type: 'string', minLength: 1 },
            { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: READ_MATCH_MAX_WORDS },
          ],
          description:
            'Like grep: return only the lines that contain this term, or any of these terms (case-insensitive), as numbered lines with the range each covers.',
        },
        context: {
          type: 'integer',
          minimum: 0,
          maximum: KNOWLEDGE_READ_MATCH_CONTEXT_MAX,
          description: `With \`match\`: how many lines to show before and after each matching line, like grep -C. Defaults to ${KNOWLEDGE_READ_MATCH_CONTEXT}.`,
        },
        from: {
          ...linePositionSchema,
          description:
            "Where to start reading: a line (counted from 1) and, inside a very long line, a column (counted from 0). The read runs from there to the page's end or the read's token cap, whichever comes first; there is no line count to set. In a section, reads on within it; with `match`, searches from there. `more` gives it when a read stops early.",
        },
        limit: {
          ...limitSchema,
          description:
            'Maximum notes, children and mentioning notes. Defaults to 10. Not a line count: how much of the body comes back is set by the token cap.',
        },
        linksCursor: {
          type: 'string',
          minLength: 1,
          description:
            "A previous read's links.inCursor, links.outCursor or linkedFromItemsCursor, with the same page: returns only the next links of that list.",
        },
        sequence: {
          type: 'object',
          description:
            "Read a sequence page's items instead of the page: returns them with a nextCursor when more remain.",
          properties: {
            since: {
              type: 'string',
              pattern: KNOWLEDGE_SEQUENCE_TIME_PATTERN,
              description:
                'Items that happened at or after this ISO 8601 date-time with a zone, e.g. 2026-11-23T12:00:00Z.',
            },
            until: {
              type: 'string',
              pattern: KNOWLEDGE_SEQUENCE_TIME_PATTERN,
              description: 'Items that happened before this ISO 8601 date-time with a zone, e.g. 2026-11-23T12:00:00Z.',
            },
            order: {
              type: 'string',
              enum: ['desc', 'asc'],
              description:
                'desc or asc. Dated sequences default to desc (newest first), position sequences to asc (first first).',
            },
            types: typesSchema,
            untyped: untypedSchema,
            cursor: {
              type: 'string',
              minLength: 1,
              description: "The previous sequence read's nextCursor, with the same other arguments.",
            },
            limit: {
              type: 'integer',
              minimum: 1,
              maximum: MAX_KNOWLEDGE_SEQUENCE_READ_LIMIT,
              description: `Maximum items. Defaults to ${SEQUENCE_READ_ITEMS}.`,
            },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    } satisfies JSONSchema7,
    execute: async (input, context) => {
      const {
        page: ref,
        notes: notesOnly,
        mentionedIn: mentionedInOnly,
        cursor,
        mentionedInCursor,
        outline,
        section,
        match: matchInput,
        context: matchContext = KNOWLEDGE_READ_MATCH_CONTEXT,
        from,
        limit: requested,
        linksCursor,
        sequence: sequenceArgs,
      } = input as {
        page?: string;
        notes?: boolean;
        mentionedIn?: boolean;
        cursor?: string;
        mentionedInCursor?: string;
        outline?: boolean;
        section?: string;
        match?: string | string[];
        context?: number;
        from?: KnowledgeLinePosition;
        limit?: number;
        linksCursor?: string;
        sequence?: {
          since?: string;
          until?: string;
          order?: 'asc' | 'desc';
          parent?: string;
          types?: string[];
          untyped?: boolean;
          cursor?: string;
          limit?: number;
        };
      };
      const match = matchInput === undefined ? undefined : typeof matchInput === 'string' ? [matchInput] : matchInput;
      if ([outline, section, match].filter(Boolean).length > 1) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_INCOMPATIBLE_READ_OPTIONS',
          'knowledge_read: pass at most one of outline, section and match.',
        );
      }
      const wantNotes = !!(notesOnly || cursor);
      const wantMentions = !!(mentionedInOnly || mentionedInCursor);
      if ((wantNotes || wantMentions) && (outline || section || match || from)) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_INCOMPATIBLE_READ_OPTIONS',
          'knowledge_read: read notes or mentionedIn on their own, without outline, section, match or from.',
        );
      }
      if (outline && from)
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_INCOMPATIBLE_READ_OPTIONS',
          'knowledge_read: an outline covers the whole body; pass it without from.',
        );
      if (sequenceArgs && (outline || section || match || from || wantNotes || wantMentions)) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_INCOMPATIBLE_READ_OPTIONS',
          'knowledge_read: read a sequence on its own, without outline, section, match, from, notes or mentionedIn.',
        );
      }
      if (linksCursor && (outline || section || match || from || wantNotes || wantMentions || sequenceArgs)) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_INCOMPATIBLE_READ_OPTIONS',
          'knowledge_read: read on with linksCursor on its own, without outline, section, match, from, notes, mentionedIn or sequence.',
        );
      }
      const sequenceSince = sequenceTime('knowledge_read', 'sequence.since', sequenceArgs?.since);
      const sequenceUntil = sequenceTime('knowledge_read', 'sequence.until', sequenceArgs?.until);
      const run = await start(host, context);
      const limit = limitOf(requested);
      if (!ref) {
        return {
          scopes: (await heldScopes(run)).map(({ address, page, role, can }) => ({
            address,
            name: page?.name ?? address,
            ...(page?.description ? { description: page.description } : {}),
            ...(role ? { role } : {}),
            can,
            ...(page ? {} : { empty: true as const }),
          })),
        };
      }

      const itemRef = ITEM_REF.exec(ref);
      if (itemRef && run.storage.sequences && !sequenceArgs) {
        const sequencePage = await run.page(itemRef[1]!).catch(error => {
          if (error instanceof KnowledgeNotFoundError) return null;
          throw error;
        });
        if (sequencePage && (await isSequence(run, sequencePage))) {
          const item = await run.storage.sequences.getItem({
            sequenceId: sequencePage.id,
            id: itemRef[2]!,
            read: run.read,
          });
          // No such item: the whole ref may still name a page, so it resolves as one below.
          if (item) {
            const addresses = await pageRefs(run, [sequencePage]);
            const ownRef = addresses.refs.get(sequencePage.id) ?? sequencePage.id;
            const after = linksCursor ? linksCursorAfter(linksCursor, ['in', 'out'], item.id) : undefined;
            const links = item.deletedAt ? undefined : await itemLinks(run, sequencePage.id, item.id, after);
            if (after) return { page: pageSummary(sequencePage, addresses), links: links ?? {} };
            const more: string[] = [];
            if (links?.inCursor) {
              more.push(`links.in: more than ${LINK_READ_EDGES}. Read again with linksCursor: "${links.inCursor}".`);
            }
            if (links?.outCursor) {
              more.push(`links.out: more than ${LINK_READ_EDGES}. Read again with linksCursor: "${links.outCursor}".`);
            }
            return {
              page: pageSummary(sequencePage, addresses),
              item: itemSummary(item, ownRef, await childPageRefs(run, [item])),
              ...(links ? { links } : {}),
              ...(more.length ? { more } : {}),
            };
          }
        }
      }

      const page = await run.pageOrCloseMatches(ref);
      if (linksCursor) {
        const { end } = linksCursorAfter(linksCursor, ['to'], page.id);
        return {
          page: pageSummary(page, await pageRefs(run, [page])),
          ...((await itemsLinking(run, page.id, end)) ?? { linkedFromItems: [] }),
        };
      }
      const sequence = await sequenceOf(run, page);
      const readItems = (args: NonNullable<typeof sequenceArgs>, items: number) =>
        run.storage.sequences!.listItems({
          sequenceId: page.id,
          read: run.read,
          since: sequenceSince,
          until: sequenceUntil,
          order: args.order,
          ...(args.types ? { types: args.types } : {}),
          ...(args.untyped ? { untyped: true } : {}),
          cursor: args.cursor,
          limit: items,
        });
      if (sequenceArgs) {
        if (!sequence)
          throw new KnowledgeToolInputError(
            'KNOWLEDGE_READ_NOT_SEQUENCE',
            `knowledge_read: "${ref}" is not a sequence.`,
          );
        if (sequence.orderBy === 'position' && (sequenceSince || sequenceUntil)) {
          throw new KnowledgeToolInputError(
            'KNOWLEDGE_INCOMPATIBLE_READ_OPTIONS',
            `knowledge_read: "${ref}" orders its items by position, not time; read it without since or until.`,
          );
        }
        const read = await readItems(sequenceArgs, sequenceArgs.limit ?? SEQUENCE_READ_ITEMS);
        const addresses = await pageRefs(run, [page]);
        const ownRef = addresses.refs.get(page.id) ?? page.id;
        const childRefs = await childPageRefs(run, read.items);
        return {
          page: pageSummary(page, addresses),
          sequence: {
            ...(sequenceArgs.cursor ? { orderBy: sequence.orderBy } : await sequenceInfo(host, sequence)),
            items: read.items.map(item => itemSummary(item, ownRef, childRefs)),
            ...(read.nextCursor ? { nextCursor: read.nextCursor } : {}),
          },
        };
      }
      // A part of the body (outline, section, matches, or a later window) comes alone: the notes,
      // children and mentions came with the first read and would only repeat.
      if (outline || section || match || from) {
        const more: string[] = [];
        const view = bodyView(page.body ?? '', {
          outline,
          section,
          match,
          context: matchContext,
          from,
          more,
          maxTokens: maxTokensOf(host),
          canEdit,
        });
        return {
          page: { ...pageSummary(page, await pageRefs(run, [page])), version: page.version, ...view },
          ...(more.length ? { more } : {}),
        };
      }
      // Notes or mentioning notes asked for by name (or by cursor) come alone, whatever their size.
      if (wantNotes || wantMentions) {
        const [notes, mentioning] = await Promise.all([
          wantNotes ? run.storage.listNotes({ pageId: page.id, read: run.read, cursor, limit }) : undefined,
          wantMentions
            ? run.storage.listNotesMentioning({ pageId: page.id, read: run.read, cursor: mentionedInCursor, limit })
            : undefined,
        ]);
        const mentionPages = await Promise.all(
          (mentioning?.notes ?? []).map(note => run.storage.getPage({ id: note.pageId, read: run.read })),
        );
        const addresses = await pageRefs(run, [page, ...mentionPages.filter((p): p is KnowledgePage => p !== null)]);
        const mentionCache: MentionCache = new Map();
        const more: string[] = [];
        if (notes?.nextCursor) more.push(`notes: more than ${limit}. Read again with cursor: "${notes.nextCursor}".`);
        if (mentioning?.nextCursor) {
          more.push(`mentionedIn: more than ${limit}. Read again with mentionedInCursor: "${mentioning.nextCursor}".`);
        }
        return {
          page: { ...pageSummary(page, addresses), version: page.version },
          ...(notes
            ? {
                notes: await noteSummaries(run, notes.notes, mentionCache),
                ...(notes.nextCursor ? { nextCursor: notes.nextCursor } : {}),
              }
            : {}),
          ...(mentioning
            ? {
                mentionedIn: (await noteSummaries(run, mentioning.notes, mentionCache)).map((note, i) => ({
                  ...note,
                  page: mentionPages[i] ? pageSummary(mentionPages[i]!, addresses) : undefined,
                })),
                ...(mentioning.nextCursor ? { mentionedInCursor: mentioning.nextCursor } : {}),
              }
            : {}),
          ...(more.length ? { more } : {}),
        };
      }
      const [notes, children, mentioning, latest, linking] = await Promise.all([
        run.storage.listNotes({ pageId: page.id, read: run.read, limit }),
        run.storage.listChildPages({ parentId: page.id, read: run.read, limit }),
        run.storage.listNotesMentioning({ pageId: page.id, read: run.read, limit }),
        sequence ? readItems({}, SEQUENCE_READ_ITEMS) : undefined,
        itemsLinking(run, page.id),
      ]);
      const latestChildRefs = latest ? await childPageRefs(run, latest.items) : undefined;
      let childScopesCut = false;
      let childScopes: Array<{ address?: string; name: string; description?: string; restricted?: true }> = [];
      if (page.isScope) {
        const ownsParent = (await run.roleOn(page)) === 'owner';
        const published: KnowledgePage[] = [];
        let cursor: string | undefined;
        do {
          const batch = await run.storage.listChildScopes({
            parentId: page.id,
            limit,
            cursor,
            ...(ownsParent ? {} : { read: run.read }),
          });
          published.push(...batch.pages.filter(scope => scopePublished(scope, run.read)));
          cursor = batch.nextCursor;
        } while (cursor && published.length <= limit);
        childScopesCut = published.length > limit;
        childScopes = published.slice(0, limit).flatMap(scope => {
          const readable = knowledgeScopeReadable(scope, run.read);
          if (!readable && !ownsParent) return [];
          return [
            {
              address: scope.address,
              name: scope.name,
              ...(scope.description ? { description: scope.description } : {}),
              ...(readable ? {} : { restricted: true as const }),
            },
          ];
        });
      }
      const mentionPages = await Promise.all(
        mentioning.notes.map(note => run.storage.getPage({ id: note.pageId, read: run.read })),
      );
      const mentionCache: MentionCache = new Map();
      const addresses = await pageRefs(run, [
        page,
        ...children.pages,
        ...mentionPages.filter((p): p is KnowledgePage => p !== null),
      ]);
      const ownRef = addresses.refs.get(page.id) ?? page.id;
      const more: string[] = [];
      const view = bodyView(page.body ?? '', { context: matchContext, more, maxTokens: maxTokensOf(host), canEdit });
      const noteList = await noteSummaries(run, notes.notes, mentionCache);
      const mentionList = (await noteSummaries(run, mentioning.notes, mentionCache)).map((note, i) => ({
        ...note,
        page: mentionPages[i] ? pageSummary(mentionPages[i]!, addresses) : undefined,
      }));
      // Small lists ride along; big ones would crowd out the body, so they are counted and left for
      // a read of their own.
      const notesInline = inlineSize(noteList) <= KNOWLEDGE_READ_INLINE_TOKENS;
      const mentionsInline = inlineSize(mentionList) <= KNOWLEDGE_READ_INLINE_TOKENS;
      if (!notesInline) {
        more.push(
          `notes: ${leftOut(noteList.length, !!notes.nextCursor, 'note')} (about ${inlineSize(noteList).toLocaleString('en-US')} tokens) left out. Read them with notes: true.`,
        );
      } else if (notes.nextCursor) {
        more.push(`notes: more than ${limit}. Read again with cursor: "${notes.nextCursor}".`);
      }
      if (children.nextCursor) {
        more.push(
          `children: more than ${limit}. List them with knowledge_list from: "${ownRef}"${page.isScope ? '' : `, cursor: "p${children.nextCursor}"`}.`,
        );
      }
      if (childScopesCut)
        more.push(`childScopes: more than ${limit}. List them with knowledge_list from: "${ownRef}".`);
      if (!mentionsInline) {
        more.push(
          `mentionedIn: ${leftOut(mentionList.length, !!mentioning.nextCursor, 'note')} mentioning this page (about ${inlineSize(mentionList).toLocaleString('en-US')} tokens) left out. Read them with mentionedIn: true.`,
        );
      } else if (mentioning.nextCursor) {
        more.push(`mentionedIn: more than ${limit}. Read again with mentionedInCursor: "${mentioning.nextCursor}".`);
      }
      if (linking?.linkedFromItemsCursor) {
        more.push(
          `linkedFromItems: more than ${LINK_READ_EDGES}. Read again with linksCursor: "${linking.linkedFromItemsCursor}".`,
        );
      }
      if (latest) {
        const dated = sequence!.orderBy === 'timeline';
        const narrow = dated ? 'sequence: { since, until, order, types }' : 'sequence: { order, types }';
        const first = dated ? `latest ${SEQUENCE_READ_ITEMS}` : `first ${SEQUENCE_READ_ITEMS}, by position,`;
        more.push(
          latest.nextCursor
            ? `sequence: this page is a sequence; these are its ${first} items. Read ${dated ? 'older' : 'later'} ones with sequence: { cursor: "${latest.nextCursor}" }, or narrow with ${narrow}.`
            : `sequence: this page is a sequence; these are all its items${dated ? '' : ', by position'}. Narrow with ${narrow}.`,
        );
      }
      return {
        page: {
          ...pageSummary(page, addresses),
          version: page.version,
          ...view,
        },
        ...(canEdit && host.actions?.enabled ? await host.actions.discovery(run, page) : {}),
        ...(latest
          ? {
              sequence: {
                ...(await sequenceInfo(host, sequence!)),
                items: latest.items.map(item => itemSummary(item, ownRef, latestChildRefs)),
                ...(latest.nextCursor ? { nextCursor: latest.nextCursor } : {}),
              },
            }
          : {}),
        ...(notesInline
          ? { notes: noteList, ...(notes.nextCursor ? { nextCursor: notes.nextCursor } : {}) }
          : { notesLeftOut: noteList.length }),
        children: children.pages.map(child => pageSummary(child, addresses)),
        ...(childScopes.length ? { childScopes } : {}),
        ...(mentionsInline
          ? {
              mentionedIn: mentionList,
              ...(mentioning.nextCursor ? { mentionedInCursor: mentioning.nextCursor } : {}),
            }
          : { mentionedInLeftOut: mentionList.length }),
        ...(linking ?? {}),
        ...(more.length ? { more } : {}),
      };
    },
  });
}

const LIST_DEFAULT_LIMIT = 50;
const LIST_MAX_LIMIT = 100;
const LIST_MAX_DEPTH = 3;

/** One entry of a `knowledge_list` result. */
export interface ListEntry {
  ref: string;
  name: string;
  description?: string;
  /** 1 for the starting point's children, 2 for theirs, and so on. */
  depth: number;
  /** Readable child pages, plus readable child scopes for a scope. */
  children: number;
  /** Function pages only: the declared action it is an instance of. */
  function?: string;
  scope?: true;
  /** Held scopes only (a listing without `from`): the run's role there, if any. */
  role?: KnowledgeRole;
  /** Held scopes only: what the run can do there. */
  can?: HeldScopeAccess;
  /** Held scopes only: no page there this run can read yet. */
  empty?: true;
  /**
   * How many other pages this run can read link to this page (`in`) and are linked from it (`out`),
   * by body or visible note. Absent when both are 0 or the store can't count links.
   */
  links?: { in: number; out: number };
}

/**
 * Tokens a `knowledge_list` result sets aside per countable entry before its link counts are known,
 * enough for the largest counts a store can return, so adding them never pushes a result past its budget.
 */
export const KNOWLEDGE_LIST_LINKS_RESERVED_TOKENS =
  estimateTokenCount(`,"links":${JSON.stringify({ in: Number.MAX_SAFE_INTEGER, out: Number.MAX_SAFE_INTEGER })}`) + 1;

/** A child's ref built from its parent's: `<scope>#<key>` under a scope, `<parent ref>/<key>` deeper, else its id. */
function childRef(parent: KnowledgePage, parentRef: string, child: KnowledgePage): string {
  if (child.isScope) return child.address ?? child.id;
  if (!child.key || (!parent.isScope && parentRef === parent.id)) return child.id;
  return parent.isScope ? `${parentRef}#${child.key}` : `${parentRef}/${child.key}`;
}

/** What {@link listKnowledgeTree} found: the entries in tree order, and where the listing stopped. */
export interface KnowledgeTreeListing {
  /** The starting point's ref; absent when listing the run's own scopes. */
  originRef?: string;
  entries: ListEntry[];
  /** With `pageIds`: each entry's page id, in entry order; undefined for a held scope with no readable page. */
  pageIds?: Array<string | undefined>;
  /** More entries at depth 1, for the next call's `cursor` (`s<n>` or `p<store cursor>`). */
  nextCursor?: string;
  /** Deeper levels stopped at `limit` entries. */
  truncated: boolean;
}

/**
 * The readable page tree under `origin` (or the run's own scopes without one), `depth` levels down
 * and at most `limit` entries: each with its ref, name and readable child count. A scope's readable
 * child scopes come before its child pages. Store calls grow with depth, not with entries.
 */
export async function listKnowledgeTree(
  run: KnowledgeRun,
  {
    origin,
    depth,
    limit,
    cursor,
    descriptions,
    pageIds,
  }: {
    origin?: KnowledgePage;
    depth: number;
    limit: number;
    cursor?: string;
    descriptions?: boolean;
    /** Also return each entry's page id, for callers that look more up per entry. */
    pageIds?: boolean;
  },
): Promise<KnowledgeTreeListing> {
  /**
   * Readable scopes directly under a scope page, up to `max`. The store leaves out unreadable
   * ones; core checks again so a custom store that ignores `read` can't list private scopes.
   */
  const childScopes = async (parentId: string, max = Infinity): Promise<KnowledgePage[]> => {
    const out: KnowledgePage[] = [];
    let next: string | undefined;
    do {
      const { pages, nextCursor } = await run.storage.listChildScopes({
        parentId,
        read: run.read,
        cursor: next,
        limit: Math.min(max - out.length, LIST_MAX_LIMIT),
      });
      out.push(...pages.filter(scope => scopePublished(scope, run.read) && knowledgeScopeReadable(scope, run.read)));
      next = nextCursor;
    } while (next && out.length < max);
    return out;
  };
  /** Child pages of `parentId`, up to `max`, a store page at a time, with the cursor where they stopped. */
  const childPages = async (parentId: string, max: number, cursor?: string) => {
    const pages: KnowledgePage[] = [];
    let next = cursor;
    do {
      const batch = await run.storage.listChildPages({
        parentId,
        read: run.read,
        cursor: next,
        limit: Math.min(max - pages.length, LIST_MAX_LIMIT),
      });
      pages.push(...batch.pages);
      next = batch.nextCursor;
      if (!batch.pages.length) break;
    } while (next && pages.length < max);
    return { pages, nextCursor: next };
  };

  // Cursors are ours: `s<n>` continues the scopes at this level from the n-th, `p<store cursor>`
  // continues the child pages (`p` alone starts them).
  if (cursor && !/^[sp]/.test(cursor))
    throw new KnowledgeToolInputError(
      'KNOWLEDGE_CURSOR_INVALID',
      'knowledge_list: that cursor did not come from knowledge_list.',
    );
  const scopeOffset = cursor?.startsWith('s') ? Number(cursor.slice(1)) || 0 : 0;
  const pageCursor = cursor?.startsWith('p') ? cursor.slice(1) || undefined : undefined;
  let originRef: string | undefined;
  // Without `from`: every scope the run holds, those without a readable page yet included.
  let scopes: Array<{ page?: KnowledgePage; held?: HeldScope }> = [];
  if (!origin) {
    if (cursor?.startsWith('p'))
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_CURSOR_INVALID',
        'knowledge_list: a page cursor needs the `from` it came from.',
      );
    scopes = (await heldScopes(run)).map(held => ({ ...(held.page ? { page: held.page } : {}), held }));
    const heldIds = new Set(scopes.map(scope => scope.page?.id));
    for (const page of (await publishedEntries(run)).values()) {
      if (!heldIds.has(page.id)) scopes.push({ page });
    }
  } else {
    originRef = (await pageRefs(run, [origin])).refs.get(origin.id) ?? origin.id;
    if (origin.isScope && !cursor?.startsWith('p')) scopes = (await childScopes(origin.id)).map(page => ({ page }));
  }
  // A scope's readable child scopes come first, then its child pages; both count against `limit`.
  const shownScopes = scopes.slice(scopeOffset, scopeOffset + limit);
  let roots: Array<{ page?: KnowledgePage; held?: HeldScope }> = shownScopes;
  let nextCursor: string | undefined;
  if (scopeOffset + shownScopes.length < scopes.length) {
    nextCursor = `s${scopeOffset + shownScopes.length}`;
  } else if (origin) {
    const room = limit - shownScopes.length;
    if (room > 0) {
      const pages = await childPages(origin.id, room, pageCursor);
      roots = [...shownScopes, ...pages.pages.map(page => ({ page }))];
      if (pages.nextCursor) nextCursor = `p${pages.nextCursor}`;
    } else if ((await run.storage.countChildPages({ parentIds: [origin.id], read: run.read }))[origin.id]) {
      nextCursor = 'p';
    }
  }

  type Node = { page?: KnowledgePage; held?: HeldScope; ref: string; depth: number; children: number; below: Node[] };
  const nodeOf = (page: KnowledgePage, ref: string, level: number): Node => ({
    page,
    ref,
    depth: level,
    children: 0,
    below: [],
  });
  const top: Node[] = roots.map(({ page, held }) =>
    page
      ? {
          ...nodeOf(page, origin && originRef ? childRef(origin, originRef, page) : (page.address ?? page.id), 1),
          ...(held ? { held } : {}),
        }
      : { held, ref: held!.address, depth: 1, children: 0, below: [] },
  );
  let budget = Math.max(limit - top.length, 0);
  let truncated = false;
  let level = top.filter(node => node.page) as Array<Node & { page: KnowledgePage }>;
  for (let current = 1; current <= depth && level.length; current++) {
    const parentIds = level.map(node => node.page.id);
    const scopeParents = level.filter(node => node.page.isScope).map(node => node.page.id);
    const [pageCounts, scopeCounts] = await Promise.all([
      run.storage.countChildPages({ parentIds, read: run.read }),
      scopeParents.length
        ? run.read.scopeDiscovery
          ? Promise.all(scopeParents.map(async id => [id, (await childScopes(id)).length] as const)).then(
              Object.fromEntries,
            )
          : run.storage.countChildScopes({ parentIds: scopeParents, read: run.read })
        : Promise.resolve({} as Record<string, number>),
    ]);
    for (const node of level) {
      node.children = (pageCounts[node.page.id] ?? 0) + (scopeCounts[node.page.id] ?? 0);
    }
    if (current === depth) break;
    const nextLevel: Array<Node & { page: KnowledgePage }> = [];
    for (const node of level) {
      if (!node.children) continue;
      if (budget <= 0) {
        truncated = true;
        break;
      }
      const scopes = scopeCounts[node.page.id] ? await childScopes(node.page.id, budget) : [];
      budget -= scopes.length;
      const pages = budget > 0 ? (await childPages(node.page.id, budget)).pages : [];
      budget -= pages.length;
      const below = [...scopes, ...pages].map(child => ({
        ...nodeOf(child, childRef(node.page, node.ref, child), current + 1),
        page: child,
      }));
      node.below = below;
      if (below.length < node.children) truncated = true;
      nextLevel.push(...below);
    }
    level = nextLevel;
  }

  const entries: ListEntry[] = [];
  const ids: Array<string | undefined> = [];
  const flatten = (nodes: Node[]) => {
    for (const node of nodes) {
      const { page, held } = node;
      ids.push(page?.id);
      entries.push({
        ref: node.ref,
        name: page?.name ?? node.ref,
        ...(descriptions && page?.description ? { description: page.description } : {}),
        depth: node.depth,
        children: node.children,
        ...(page && pageFunction(page) ? { function: pageFunction(page)!.definition } : {}),
        ...(!page || page.isScope ? { scope: true as const } : {}),
        ...(held?.role ? { role: held.role } : {}),
        ...(held ? { can: held.can } : {}),
        ...(page ? {} : { empty: true as const }),
      });
      flatten(node.below);
    }
  };
  flatten(top);

  return {
    ...(originRef ? { originRef } : {}),
    entries,
    ...(pageIds ? { pageIds: ids } : {}),
    ...(nextCursor ? { nextCursor } : {}),
    truncated,
  };
}

/**
 * `entries` with the link counts of their pages (`ids`, in entry order), from one store call. A
 * store that can't count links, or a count that fails, leaves the entries as they are: the listing
 * never fails for want of counts.
 */
async function withLinkCounts(
  host: KnowledgePageToolHost,
  run: KnowledgeRun,
  entries: ListEntry[],
  ids: Array<string | undefined>,
): Promise<ListEntry[]> {
  const pageIds = [...new Set(ids.filter((id): id is string => id !== undefined))];
  if (!pageIds.length) return entries;
  let counts: Record<string, KnowledgePageLinkCounts>;
  try {
    counts = await run.storage.countPageLinks({ pageIds, read: run.read });
  } catch (error) {
    if (!(error instanceof KnowledgeUnsupportedCapabilityError)) {
      host.warn?.(`Knowledge link counts failed; listing without them: ${String(error)}`);
    }
    return entries;
  }
  return entries.map((entry, index) => {
    const count = ids[index] ? counts[ids[index]] : undefined;
    return count && (count.in || count.out) ? { ...entry, links: { in: count.in, out: count.out } } : entry;
  });
}

function listTool(host: KnowledgePageToolHost) {
  const maxTokens = maxTokensOf(host);
  return createTool({
    id: 'knowledge_list',
    description:
      'List the page tree under a starting point: each child with its ref (pass it to knowledge_read or knowledge_list), name and how many children it has. Pass `descriptions: true` to include page descriptions too. ' +
      'Without `from`, lists every scope this run holds, with its role and whether it can read or write there, including scopes with no page this run can read yet (`empty`). Use it to find your way around a scope before searching or reading. ' +
      "An entry's `children` counts its readable child pages and child scopes; at the last level listed they are not in the result, so list again with `from` set to its ref, or raise `depth`. That is separate from `more`, which means this result itself stopped early. " +
      "An entry's `links` counts the other pages you can read that link to it (`in`) and that it links to (`out`), in bodies or notes you can see: a page counts once however often it links. It is a signal of how connected a page is; when it is absent, there are none or they can't be counted. " +
      `One result holds at most \`limit\` entries and about ${maxTokens.toLocaleString('en-US')} tokens of them; when it stops early, \`more\` says how many entries were left out and gives the \`cursor\` to list the rest (pass the same \`from\`).`,
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', minLength: 1, description: `Where to start. ${pageRefDescription}` },
        depth: {
          type: 'integer',
          minimum: 1,
          maximum: LIST_MAX_DEPTH,
          description: `How many levels below the starting point to list, up to ${LIST_MAX_DEPTH}. Defaults to 1.`,
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: LIST_MAX_LIMIT,
          description: `Maximum entries. Defaults to ${LIST_DEFAULT_LIMIT}.`,
        },
        cursor: {
          type: 'string',
          minLength: 1,
          description: "The previous result's nextCursor, for the entries after it (pass the same `from`).",
        },
        descriptions: {
          type: 'boolean',
          description:
            "Include each page's description. Off by default; knowledge_read returns a page's description too.",
        },
      },
      additionalProperties: false,
    } satisfies JSONSchema7,
    execute: async (input, context) => {
      const {
        from,
        depth: requestedDepth,
        limit: requestedLimit,
        cursor: requestedCursor,
        descriptions,
      } = input as {
        from?: string;
        depth?: number;
        limit?: number;
        cursor?: string;
        descriptions?: boolean;
      };
      // A `t<depth>.<limit>.<skip>.<cursor>` cursor resumes a result cut short by tokens: it lists
      // the same entries again (same depth, limit and underlying cursor) and skips those already
      // returned, so paging returns every entry once at any depth.
      let cursor = requestedCursor;
      let depth = Math.min(Math.max(requestedDepth ?? 1, 1), LIST_MAX_DEPTH);
      let limit = Math.min(Math.max(requestedLimit ?? LIST_DEFAULT_LIMIT, 1), LIST_MAX_LIMIT);
      let skip = 0;
      if (cursor?.startsWith('t')) {
        const match = /^t(\d+)\.(\d+)\.(\d+)\.(.*)$/s.exec(cursor);
        if (!match)
          throw new KnowledgeToolInputError(
            'KNOWLEDGE_CURSOR_INVALID',
            'knowledge_list: that cursor did not come from knowledge_list.',
          );
        depth = Math.min(Math.max(Number(match[1]), 1), LIST_MAX_DEPTH);
        limit = Math.min(Math.max(Number(match[2]), 1), LIST_MAX_LIMIT);
        skip = Number(match[3]);
        cursor = match[4] || undefined;
      }
      const run = await start(host, context);
      const origin = from ? await run.pageOrCloseMatches(from) : undefined;
      const { originRef, entries, pageIds, nextCursor, truncated } = await listKnowledgeTree(run, {
        origin,
        depth,
        limit,
        cursor,
        descriptions,
        pageIds: true,
      });

      const more: string[] = [];
      if (nextCursor) {
        more.push(
          `entries: more at depth 1. List again with ${from ? `from: ${JSON.stringify(from)}, ` : ''}cursor: "${nextCursor}".`,
        );
      }
      if (truncated) {
        more.push(
          `entries: stopped listing deeper levels at ${limit} entries. List an entry by its ref to see the rest of its children.`,
        );
      }

      // Stop once the entries reach the token budget (always at least one), and hand back a cursor
      // to the rest of this same listing.
      // Each entry with a page sets aside room for its link counts, which are looked up after the cut.
      const sizes = entries.map(
        (entry, index) =>
          estimateTokenCount(JSON.stringify(entry)) + (pageIds![index] ? KNOWLEDGE_LIST_LINKS_RESERVED_TOKENS : 0),
      );
      const begin = Math.min(skip, entries.length);
      let end = begin;
      let used = 0;
      while (end < entries.length && (end === begin || used + sizes[end]! <= maxTokens)) used += sizes[end++]!;
      if (end < entries.length) {
        const left = entries.length - end;
        const leftTokens = sizes.slice(end).reduce((sum, size) => sum + size, 0);
        const tokenCursor = `t${depth}.${limit}.${end}.${cursor ?? ''}`;
        return {
          ...(origin ? { from: { ref: originRef!, name: origin.name } } : {}),
          entries: await withLinkCounts(host, run, entries.slice(begin, end), pageIds!.slice(begin, end)),
          nextCursor: tokenCursor,
          more: [
            `entries: stopped at about ${maxTokens.toLocaleString('en-US')} tokens; ${left} more ${left === 1 ? 'entry' : 'entries'} (about ${leftTokens.toLocaleString('en-US')} tokens) left out. List again with ${from ? `from: ${JSON.stringify(from)}, ` : ''}cursor: "${tokenCursor}".`,
          ],
        };
      }
      return {
        ...(origin ? { from: { ref: originRef!, name: origin.name } } : {}),
        entries: await withLinkCounts(host, run, entries.slice(begin), pageIds!.slice(begin)),
        ...(nextCursor ? { nextCursor } : {}),
        ...(more.length ? { more } : {}),
      };
    },
  });
}

// U+2502, the bar knowledge_read writes after each line number; escaped to keep published JS ASCII.
const NUMBERED_LINE = /^\s*\d+\u2502/;

/**
 * The body a write stores. With `range`, its text spliced into the body read at `expectedVersion`.
 * Without one, a body longer than one read returns is refused: the writer can only have seen part
 * of it, and writing that part back would drop the rest.
 */
function writtenBody(
  args: PageInput,
  page: KnowledgePage,
  maxTokens: number,
  canRead: boolean,
): { body: string | undefined; span?: { start: number; end: number } } {
  const read = canRead ? 'knowledge_read' : 'read';
  const stored = page.body ?? '';
  if (args.body !== undefined) {
    const written = args.body.split('\n').filter(line => line.trim());
    if (written.length && written.every(line => NUMBERED_LINE.test(line))) {
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_BODY_LINE_NUMBERS',
        `This body still has the line numbers a ${read} put in front of each line ("12│"). Write the text without them.`,
      );
    }
  }
  if (args.range) {
    if (args.body === undefined)
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_RANGE_BODY_REQUIRED',
        'range needs body: the text that replaces those lines.',
      );
    if (args.expectedVersion === undefined) {
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_RANGE_VERSION_REQUIRED',
        'A range write needs expectedVersion, the version the range was read at.',
      );
    }
    // At another version the store refuses the write anyway; the range only means something at this one.
    if (args.expectedVersion !== page.version) return { body: args.body };
    const lines = new KnowledgeBodyLines(stored);
    let start = lines.startOffset(args.range.start);
    let end = lines.endOffset(args.range.end);
    if (start > end) {
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_RANGE_INVALID',
        `The range starts after it ends. Pass the range a ${read} returned.`,
      );
    }
    // A read from `start` returns at most this window, so a wider range can't be one a read gave.
    if (end > knowledgeBodyWindow(lines, start, stored.length, maxTokens).end) {
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_RANGE_INVALID',
        `Lines ${args.range.start.line}–${args.range.end.line} run past what one ${read} from line ${args.range.start.line} shows, so this can't be a range a read gave you. ` +
          'Edit the body part by part: write each part back with the range its own read returned.',
      );
    }
    // Writing nothing over whole lines removes them, newline included.
    const wholeLines = args.range.start.col === undefined && args.range.end.col === undefined;
    if (wholeLines && args.body === '') {
      if (end < stored.length) end++;
      else if (start > 0) start--;
    }
    // The span is the text this write brings; links outside it were written before and stay as they are.
    return {
      body: stored.slice(0, start) + args.body + stored.slice(end),
      span: { start, end: start + args.body.length },
    };
  }
  if (args.body !== undefined && estimateTokenCount(stored) > maxTokens) {
    throw new KnowledgeToolInputError(
      'KNOWLEDGE_BODY_REPLACE_TOO_LARGE',
      `This page's body is ${stored.length} characters, more than one ${read} returns, and a body write without a range replaces all of it. ` +
        (canRead
          ? 'Write back only the lines you read, with the range that read returned and its expectedVersion; ' +
            'read other parts with from, section or match and write each back with its own range.'
          : 'Without a read there is no range to write it back with, so leave this page unchanged.'),
    );
  }
  return { body: args.body };
}

type PageInput = {
  schema?: string;
  type?: string;
  properties?: Record<string, unknown>;
  range?: KnowledgeLineRange;
  op: 'write' | 'move' | 'merge' | 'delete';
  page?: string;
  scope?: string;
  parent?: string;
  into?: string;
  key?: string;
  name?: string;
  description?: string;
  body?: string;
  /** ISO 8601 date-time with a zone; null clears it on an edit. */
  occurredAt?: string | null;
  expectedVersion?: number;
  /** Create only. `itemSchema` names a property schema from Knowledge config; schemas themselves live in config. */
  sequence?: { orderBy: 'timeline' | 'position'; itemSchema?: string };
  withChildren?: boolean;
  expectedPages?: number;
};

function pageTool(host: KnowledgePageToolHost, canRead: boolean) {
  return createTool({
    id: 'knowledge_page',
    description:
      'Write, move, merge or delete pages. A page body is the curated summary of its topic (needs editor to change); discrete attributed details belong in notes (knowledge_note). ' +
      'op "write": with `page`, edits that page (name, description, body; a scope page takes body only); without `page`, creates a page named `name` in `scope`. ' +
      'op "move": moves `page` under `parent` or to the top of `scope`. op "merge": merges `page` into `into`, keeping both pages\' notes. ' +
      (host.allowBulkEdits
        ? 'op "delete": deletes `page` (needs owner on its scope); a page with child pages needs `withChildren` and `expectedPages`, and a scope page or a page declared in config can\'t be deleted. '
        : 'op "delete": deletes `page` (needs owner on its scope); a page with child pages, a scope page and a page declared in config can\'t be deleted. ') +
      '`scope` is only for where content lands (create, move destination); an edit takes none or the page\'s own scope (any other is refused; use op "move" to change scope), and likewise only its current `parent` and `key`, and merges take none. ' +
      'Pages declared in config can be edited and merged into, but not moved, merged away or deleted.',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['write', 'move', 'merge', 'delete'] },
        page: {
          type: 'string',
          minLength: 1,
          description: `The page to edit, move, merge or delete. ${pageRefDescription}`,
        },
        scope: {
          type: 'string',
          minLength: 1,
          description:
            "Create: the home scope. Move: the destination scope. Edit: optional, must be the page's own scope.",
        },
        parent: {
          type: 'string',
          minLength: 1,
          description: `Create or move: the parent page in that scope; pass its \`ref\` from a Knowledge result or pinned page. ${pageRefDescription}`,
        },
        into: { type: 'string', minLength: 1, description: 'Merge: the page that remains.' },
        key: {
          type: 'string',
          minLength: 1,
          description:
            'Create: one key segment, unique among the page\'s siblings, without "/", "#" or "%". `parent` gives the rest of its path. With a path in `name`, it keys the new page only.',
        },
        name: {
          type: 'string',
          minLength: 1,
          description:
            'The page\'s title. On create, a path like "a/b/c" nests the page: it is titled "c" and goes under "a/b" (below `parent`, or the scope), whose pages are reused or created empty; the result lists the ones it created in `createdParents`.',
        },
        schema: { type: 'string', pattern: KNOWLEDGE_SCHEMA_REF.source },
        type: { type: 'string', minLength: 1 },
        properties: {
          type: 'object',
          additionalProperties: true,
          description: 'Page facts. Replacing them requires expectedVersion.',
        },
        description: { type: 'string', description: 'A short synopsis (about 100 tokens). Empty clears it.' },
        occurredAt: {
          type: ['string', 'null'],
          description:
            'When what the page is about happened, an ISO 8601 date-time with a zone, e.g. 2026-11-23T12:00:00Z. Under a timeline sequence the page sorts at this time instead of when it was created; elsewhere it is kept but does not change order. null clears it on an edit.',
        },
        body: {
          type: 'string',
          description:
            'The curated long-form summary, in markdown, without line numbers. Replaces the whole body, or with `range` only those lines. ' +
            `${KNOWLEDGE_LINK_INSTRUCTION} ` +
            'A [[key]] that names one nearby page is rewritten to its full ref (`rewrittenLinks`); links that name no page come back in `unresolvedLinks`; when the nearby search stops at its budget, the entry carries `incomplete: true` and the page may still exist.',
        },
        range: {
          type: 'object',
          description: `Edit: a range a ${canRead ? 'knowledge_read' : 'read'} returned (or part of one), e.g. {"start": {"line": 12}, "end": {"line": 14}}. \`body\` then replaces lines 12 through 14; an empty body removes them. A \`col\` limits it to part of a very long line. Needs expectedVersion.`,
          properties: { start: linePositionSchema, end: linePositionSchema },
          required: ['start', 'end'],
          additionalProperties: false,
        },
        expectedVersion: {
          type: 'integer',
          minimum: 1,
          description: host.requireExpectedVersion
            ? 'The version you read or saw pinned; the write is refused if the page changed since. Required to edit, move, merge or delete a page; creating one needs none.'
            : 'The version you read or saw pinned; the write is refused if the page changed since.',
        },
        sequence: {
          type: 'object',
          description:
            'Create only: make the new page a sequence, written with knowledge_sequence. orderBy "timeline" (by time, newest first) or "position" (an ordered list); it can\'t change later. itemSchema names a property schema from Knowledge config, or "<importer id>/<name>" for one an importer declares, that its items\' properties must meet; left out, properties are free-form.',
          properties: {
            orderBy: { type: 'string', enum: ['timeline', 'position'] },
            itemSchema: { type: 'string', pattern: KNOWLEDGE_SCHEMA_REF.source },
          },
          required: ['orderBy'],
          additionalProperties: false,
        },
        ...(host.allowBulkEdits
          ? {
              withChildren: {
                type: 'boolean',
                description:
                  'Delete: also delete every page under `page`. Needs expectedPages. Refused when any of them is declared in config.',
              },
              expectedPages: {
                type: 'integer',
                minimum: 1,
                description:
                  'Delete with withChildren: how many pages you expect to delete, the page itself included, at most 10,000. A refused delete says the count; a different count deletes nothing.',
              },
            }
          : {}),
      },
      required: ['op'],
      additionalProperties: false,
    } satisfies JSONSchema7,
    execute: async (input, context) => {
      const args = input as PageInput;
      if (host.requireExpectedVersion && (args.page || args.op !== 'write') && args.expectedVersion === undefined) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_EXPECTED_VERSION_REQUIRED',
          `op "${args.op}" on an existing page needs expectedVersion: read the page first and pass the version you read.`,
        );
      }
      if (hasPageFacts(args) && args.op !== 'write')
        throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_FACTS_NOT_WRITE', 'Page facts require a write.');
      if (args.sequence && (args.op !== 'write' || args.page)) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_SEQUENCE_NOT_CREATE',
          'knowledge_page: sequence is taken only when creating a page.',
        );
      }
      if (!host.allowBulkEdits && (args.withChildren !== undefined || args.expectedPages !== undefined)) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_BULK_DELETE_DISABLED',
          'withChildren and expectedPages need tools.write.allowBulkEdits in the Knowledge config.',
        );
      }
      if (args.withChildren && args.op !== 'delete')
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_BULK_DELETE_NOT_DELETE',
          'withChildren only applies to op "delete".',
        );
      if (args.withChildren && args.expectedPages === undefined) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_BULK_DELETE_COUNT_REQUIRED',
          'withChildren needs expectedPages: how many pages you expect to delete, the page itself included.',
        );
      }
      if (args.occurredAt !== undefined && args.op !== 'write') {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_OCCURRED_AT_NOT_WRITE',
          'knowledge_page: occurredAt is taken only when writing a page.',
        );
      }
      if (args.occurredAt === null && !args.page) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_OCCURRED_AT_CLEAR_ON_CREATE',
          'knowledge_page: occurredAt null clears it on an edit; leave it out when creating a page.',
        );
      }
      const occurredAt =
        args.occurredAt === null ? null : sequenceTime('knowledge_page', 'occurredAt', args.occurredAt);
      // Checked before the run starts, which can create held scope pages.
      const separatorProblem =
        args.op === 'write' && args.key !== undefined && knowledgePageKeySeparatorProblem(args.key);
      if (separatorProblem) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_KEY_INVALID', separatorProblem);
      const run = await start(host, context, true);
      const { storage, provenance } = run;
      refuseUnstorableText(storage, args, ['page', 'into', 'scope', 'parent', 'key', 'name', 'description', 'body']);
      const directOnly = hasPageFacts(args);
      // A bare [[key]] is rewritten before the write; the rest is checked against the body as saved.
      let links: KnowledgeWrittenBodyLinks | undefined;
      const linkBody = async (
        written: { body: string | undefined; span?: { start: number; end: number } },
        scopeId: string,
        parentId: string,
        self?: { id?: string; key?: string; name: string; was?: string },
      ) => {
        const { body, span } = written;
        if (body === undefined || directOnly) return body;
        links = await resolveKnowledgeBodyKeyRefs(storage, run.read, {
          body,
          scopeId,
          parentId,
          span,
          self,
        });
        return links.body;
      };
      // Checks the body as saved, so a range edit's links are read in the context around them (a code fence, say).
      const bodyLinks = (page: KnowledgePage) =>
        directOnly ? undefined : bestEffort(host, 'link', () => checkBodyLinks(run, page.body, page.scopeId));
      const done = async (
        page: KnowledgePage,
        feedback?: { links?: Awaited<ReturnType<typeof checkLinks>>; madeParents?: KnowledgePage[] },
      ) => {
        // A bare key's nearby candidates, or a search cut short, say more than the saved-body check can.
        const keyRefs = new Map(
          (links?.unresolved ?? [])
            .filter(entry => entry.candidates.length || entry.incomplete)
            .map(entry => [entry.ref, entry]),
        );
        const checked = feedback?.links && {
          ...feedback.links,
          unresolved: feedback.links.unresolved.map(entry => keyRefs.get(entry.ref) ?? entry),
        };
        const made = feedback?.madeParents ?? [];
        const refs = directOnly
          ? { refs: new Map<string, string>(), scopes: new Map<string, string>() }
          : await pageRefs(args.op === 'move' || args.op === 'merge' ? await start(host, context) : run, [
              page,
              ...made,
            ]);
        return {
          page: { ...pageSummary(page, refs), version: page.version },
          // Parents a path in name created, empty, so the caller can fill or remove them.
          ...(made.length
            ? {
                createdParents: made.map(parent => ({
                  id: parent.id,
                  name: parent.name,
                  ref: refs.refs.get(parent.id) ?? parent.id,
                })),
              }
            : {}),
          ...(links?.rewritten.length ? { rewrittenLinks: links.rewritten } : {}),
          ...linkFeedbackResult(checked),
        };
      };

      if (args.op === 'write') {
        if (args.page) {
          if (
            args.name === undefined &&
            args.description === undefined &&
            args.body === undefined &&
            occurredAt === undefined &&
            !hasPageFacts(args)
          ) {
            throw new KnowledgeToolInputError(
              'KNOWLEDGE_PAGE_EDIT_EMPTY',
              'Editing a page needs at least one of name, description, body or occurredAt.',
            );
          }
          // A scope naming the page's own home (by address or id) is redundant, so it's ignored; any other is a move.
          const notItsScope = (address: string) =>
            new KnowledgeToolInputError(
              'KNOWLEDGE_PAGE_EDIT_PLACEMENT',
              `"${args.page}" lives in scope "${address}"; editing it takes that scope or none. Use op "move" to relocate it.`,
            );
          const checkScope = async (home: KnowledgePage) => {
            if (!args.scope) return;
            const named = await run.page(args.scope, undefined, { createsNothing: true }).catch(() => undefined);
            if (!named?.isScope || named.id !== home.id) throw notItsScope(home.address ?? home.id);
          };
          // The same goes for a parent or key that says where the page already is.
          const notItsPlace = () =>
            new KnowledgeToolInputError(
              'KNOWLEDGE_PAGE_EDIT_PLACEMENT',
              'Editing a page takes only its current parent and key, or neither; use op "move" to relocate it.',
            );
          const checkPlace = async (current: KnowledgePage) => {
            if (args.key && args.key !== current.key) throw notItsPlace();
            if (!args.parent) return;
            const named = await run.page(args.parent, undefined, { createsNothing: true }).catch(() => undefined);
            if (!named || named.id !== current.parentId) throw notItsPlace();
          };
          if (args.scope || args.parent || args.key) {
            // Checked before the lookup below can create a held scope left for its first write, so a refused
            // edit leaves it uncreated.
            const existing = await run
              .page(args.page, undefined, { createsNothing: true })
              .catch((error: unknown) => error as Error);
            if (existing instanceof Error) {
              if (!(existing instanceof KnowledgeNotFoundError)) throw existing;
              // Not there yet: the lookup below may create its scope, so the scope must be the one the reference
              // points into. The lookup and the check after it still decide whether the edit is allowed.
              const addresses = run.addressesOf(args.page);
              if (!addresses.length) throw existing;
              if (args.parent || args.key) {
                // The page isn't there to compare with, but a path reference says its key and parent itself.
                const parsed = args.page.includes('#') ? parseKnowledgePageRef(args.page) : undefined;
                if (!parsed) throw notItsPlace();
                const above = parsed.path.slice(0, -1);
                const parent = above.length ? `${parsed.scope}#${above.join('/')}` : parsed.scope;
                if (args.key && args.key !== parsed.path.at(-1)) throw existing;
                if (args.parent && args.parent !== parent) throw existing;
              }
              if (args.scope) {
                const named = await run.page(args.scope, undefined, { createsNothing: true }).catch(() => undefined);
                const scope = (named?.isScope && named.address) || args.scope;
                if (!addresses.includes(scope)) throw notItsScope(addresses[0]!);
              }
            } else {
              await checkScope(await run.scopeOf(existing));
              await checkPlace(existing);
            }
          }
          const page = await run.page(args.page, 'editor');
          const home = await run.scopeOf(page);
          await run.require(home, 'editor', 'Editing a page');
          await run.requirePageRole(home, page, 'editor');
          await checkScope(home);
          await checkPlace(page);
          await run.requirePageRole(home, page, 'editor');
          if (
            page.isScope &&
            (hasPageFacts(args) ||
              args.name !== undefined ||
              args.description !== undefined ||
              occurredAt !== undefined)
          ) {
            throw new KnowledgeToolInputError(
              'KNOWLEDGE_SCOPE_PAGE_BODY_ONLY',
              `"${args.page}" is a scope page; its name and description come from config, so only its body can be written.`,
            );
          }
          const record = await pageRecord(storage, host.schemas, args, {
            current: page,
            expectedVersion: args.expectedVersion,
          });
          const updated = await storage.updatePage({
            ...(record && { record }),
            id: page.id,
            expectedVersion: args.expectedVersion ?? page.version,
            name: args.name,
            description: args.description,
            ...(occurredAt !== undefined ? { occurredAt } : {}),
            body: await linkBody(
              writtenBody(args, page, maxTokensOf(host), canRead),
              page.scopeId,
              page.isScope ? page.id : (page.parentId ?? page.scopeId),
              { id: page.id, key: page.key ?? undefined, name: args.name ?? page.name, was: page.name },
            ),
            provenance,
          });
          await embed(host, index => index.indexPage(updated), pageEmbedFailed(storage, updated));
          await updateKnowledgeLinks(host.warn, async () => {
            if (args.body !== undefined) await syncKnowledgePageBodyLinks(storage, updated);
            // Only the name can change a page's ref keys here; its id, path and address stay.
            if (updated.name !== page.name) await refreshKnowledgeLinksTo(storage, [updated]);
          });
          return done(updated, { links: args.body === undefined ? undefined : await bodyLinks(updated) });
        }
        if (!args.scope || !args.name)
          throw new KnowledgeToolInputError(
            'KNOWLEDGE_PAGE_CREATE_FIELDS_REQUIRED',
            'Creating a page needs scope and name.',
          );
        const isPath = args.name.includes('/');
        // A path create into a held scope not created yet creates it in the path's own write, so a refused
        // path leaves no empty scope behind.
        const record = await pageRecord(storage, host.schemas, args);
        const deferredHome =
          !record?.type &&
          isPath &&
          (!args.parent || args.parent === args.scope) &&
          (await run.defersScopeToWrite(args.scope, 'contributor'));
        let parent: KnowledgePage | undefined;
        if (!deferredHome) {
          const scope = await run.targetScope(args.scope, 'contributor', 'Creating a page');
          if (record) await run.requirePageRole(scope, record, 'contributor');
          parent = args.parent ? await run.page(args.parent) : scope;
          if (parent.id !== scope.id && parent.scopeId !== scope.id) {
            throw new KnowledgeToolInputError(
              'KNOWLEDGE_PARENT_SCOPE_MISMATCH',
              `Parent "${args.parent}" is not in scope "${args.scope}".`,
            );
          }
        }
        const orderBy = args.sequence?.orderBy;
        if (orderBy && !writesSequences(storage)) throw new KnowledgeUnsupportedCapabilityError('sequences');
        const itemSchema = args.sequence?.itemSchema ?? null;
        if (itemSchema !== null) {
          checkKnowledgeSchemaRef(itemSchema, 'sequence itemSchema');
          if (!(await host.schemas?.schema(itemSchema))) {
            const known = (await host.schemas?.names()) ?? [];
            throw new KnowledgeToolInputError(
              'KNOWLEDGE_PROPERTY_SCHEMA_UNKNOWN',
              `knowledge_page: no property schema is named "${itemSchema}"; ${known.length ? `Knowledge config has ${known.map(name => `"${name}"`).join(', ')}` : 'Knowledge config has none'}.`,
            );
          }
        }
        const sequence = orderBy ? { orderBy, itemSchema } : undefined;
        // A path create's leaf sits under pages it may create itself, so its bare keys are only checked once saved.
        const pageInput =
          parent && !isPath
            ? {
                ...(record && { record }),
                parentId: parent.id,
                key: args.key,
                name: args.name,
                description: args.description,
                body: await linkBody({ body: args.body }, parent.isScope ? parent.id : parent.scopeId, parent.id, {
                  key: args.key,
                  name: args.name,
                }),
                ...(occurredAt ? { occurredAt } : {}),
                provenance,
              }
            : undefined;
        // The page and its sequence mark commit together.
        const { created, made } = isPath
          ? await createKnowledgePageAtPath(
              run,
              parent ?? args.scope,
              { ...args, record, name: args.name, occurredAt: occurredAt ?? undefined },
              sequence,
            )
          : {
              created: sequence
                ? await storage.createSequencePage({ page: pageInput!, sequence })
                : await storage.createPage(pageInput!),
              made: [],
            };
        for (const page of [...made, created]) {
          await embed(host, index => index.indexPage(page), pageEmbedFailed(storage, page));
        }
        await updateKnowledgeLinks(host.warn, async () => {
          await syncKnowledgePageBodyLinks(storage, created);
          await refreshKnowledgeLinksTo(storage, [...made, created]);
        });
        return done(created, { links: await bodyLinks(created), madeParents: made });
      }

      if (!args.page) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_REQUIRED', `op "${args.op}" needs page.`);
      const page = await run.page(args.page, undefined, { refusesScope: true });
      if (page.isScope) throw new KnowledgeScopePageRefusedError(args.page);
      const home = await run.scopeOf(page);
      const template = await host.runtime.templatePageRef(page);
      if (template) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_DECLARED_PAGE_FIXED',
          `"${template}" is declared in config; change the scope's pages to ${args.op === 'move' ? 'move' : 'remove'} it.`,
        );
      }

      if (args.op === 'delete') {
        await run.require(home, 'owner', 'Deleting a page');
        await run.requirePageRole(home, page, 'owner');
        if (args.expectedVersion !== undefined && args.expectedVersion !== page.version)
          throw new KnowledgeConflictError(page.id);
        if (args.withChildren) {
          const pages = await deleteKnowledgePageTree(
            { runtime: host.runtime, getStorage: async () => storage, semantic: host.semantic, warn: host.warn },
            {
              page,
              expectedVersion: args.expectedVersion ?? page.version,
              run,
              expectedPages: args.expectedPages!,
              deletedBy: provenance.author,
            },
          );
          const root = pages.find(candidate => candidate.id === page.id)!;
          return {
            ...(await done(root)),
            deleted: pages.map(gone => ({ id: gone.id, name: gone.name })),
          };
        }
        let deleted: KnowledgePage;
        try {
          deleted = await storage.deletePage({
            guard: await placementGuard(storage, run.runtime, page, { run }),
            id: page.id,
            expectedVersion: args.expectedVersion ?? page.version,
            deletedBy: provenance.author,
          });
        } catch (error) {
          if (error instanceof KnowledgePageHasChildrenError) {
            throw new KnowledgeToolInputError(
              'KNOWLEDGE_PAGE_HAS_CHILDREN',
              host.allowBulkEdits
                ? await knowledgePageHasChildrenMessage(storage, page, undefined, run)
                : `"${page.name}" has child pages; move or delete them first.`,
            );
          }
          throw error;
        }
        await embed(host, index => index.removePage(page.id), UNEMBED_FAILED);
        await updateKnowledgeLinks(host.warn, async () => {
          await syncKnowledgePageBodyLinks(storage, deleted);
          await refreshKnowledgeLinksTo(storage, [deleted]);
        });
        return done(deleted);
      }

      if (args.op === 'move') {
        if (!args.scope)
          throw new KnowledgeToolInputError(
            'KNOWLEDGE_PAGE_MOVE_SCOPE_REQUIRED',
            'Moving a page needs the destination scope.',
          );
        const crossScope = args.scope !== home.address;
        const destination = crossScope
          ? await run.targetScope(args.scope, 'owner', 'Moving a page across scopes')
          : home;
        await run.require(home, crossScope ? 'owner' : 'editor', 'Moving a page');
        await run.requirePageRole(home, page, crossScope ? 'owner' : 'editor');
        if (crossScope) await run.requirePageRole(destination, page, 'owner');
        const parent = args.parent ? await run.page(args.parent) : destination;
        if (parent.id !== destination.id && parent.scopeId !== destination.id) {
          throw new KnowledgeToolInputError(
            'KNOWLEDGE_PARENT_SCOPE_MISMATCH',
            `Parent "${args.parent}" is not in scope "${args.scope}".`,
          );
        }
        const record = await pageRecord(storage, host.schemas, {}, { current: page, parent });
        const moved = await moveKnowledgePageAndRelink(storage, host.warn, {
          guard: await placementGuard(storage, run.runtime, page, { run, destination: parent }),
          ...(record && { record }),
          id: page.id,
          expectedVersion: args.expectedVersion ?? page.version,
          parentId: parent.id,
          provenance,
        });
        return done(moved);
      }

      if (!args.into)
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_PAGE_MERGE_TARGET_REQUIRED',
          'Merging needs into: the page that remains.',
        );
      const target = await run.page(args.into, 'editor', { refusesScope: true });
      await run.require(home, 'owner', 'Merging a page away');
      await run.requirePageRole(home, page, 'owner');
      const targetHome = await run.scopeOf(target);
      await run.requirePageRole(targetHome, target, targetHome.id === home.id ? 'editor' : 'owner');
      // Merging carries the source's child pages into the target's scope, so across scopes it is a move.
      await run.require(
        targetHome,
        targetHome.id === home.id ? 'editor' : 'owner',
        targetHome.id === home.id ? 'Merging into a page' : 'Merging a page across scopes',
      );
      // Only the pages the merge carries change paths; the target's own subtree stays where it was.
      const tree = await knowledgeSubtree(storage, page);
      const carried = tree.slice(1).map(child => child.id);
      const merged = await storage.mergePages({
        guard: await placementGuard(storage, run.runtime, page, { run, destination: target, merge: true, tree }),
        sourceId: page.id,
        sourceVersion: args.expectedVersion ?? page.version,
        targetId: target.id,
        provenance,
      });
      await embed(host, index => index.removePage(page.id), UNEMBED_FAILED);
      // The source is gone and its children now live under the target, at new paths.
      await updateKnowledgeLinks(host.warn, async () => {
        const source = { ...page, deletedAt: merged.updatedAt, mergedInto: merged.id };
        await syncKnowledgePageBodyLinks(storage, source);
        const moved = carried.length ? await storage.getPages({ ids: carried, read: 'all' }) : [];
        await refreshKnowledgeLinksTo(storage, [source, merged, ...moved]);
      });
      return done(merged);
    },
  });
}

type NoteInput = {
  op: 'add' | 'restamp' | 'remove';
  page?: string;
  note?: string;
  scope?: string[];
  text?: string;
  when?: string;
};

function noteTool(host: KnowledgePageToolHost) {
  return createTool({
    id: 'knowledge_note',
    description:
      'Add a discrete, durable piece of knowledge to a page: something true or useful that someone else should be able to rely on later. Not for scratch work, to-dos, or comments about the page itself. ' +
      'Good, on "Refund Policy": "Refunds over $500 need a manager\'s approval (confirmed with finance, May 2026)." Bad: "Need to look into refunds later." ' +
      `${KNOWLEDGE_LINK_INSTRUCTION} ` +
      '`scope` lists the stamp scopes that may see the note (any of them); a note on a shared page stamped with a narrower scope stays private to that scope. ' +
      'op "add": adds `text` to `page`, stamped with the page\'s own scope unless `scope` is given. op "restamp": replaces a note\'s stamp scopes. op "remove": removes a note. Removing then re-adding creates a new note id and resets its history.',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['add', 'restamp', 'remove'] },
        page: { type: 'string', minLength: 1, description: `Add: the page. ${pageRefDescription}` },
        note: { type: 'string', minLength: 1, description: 'Restamp or remove: the note id.' },
        scope: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description:
            "Add: the stamp scopes (addresses); defaults to the page's scope; pass narrower scopes to keep a note private. Restamp: the new stamp scopes (required).",
        },
        text: {
          type: 'string',
          minLength: 1,
          description: 'Add: the note, about 250 tokens at most; inline markdown is fine.',
        },
        when: {
          type: 'string',
          description:
            'Add: when it was true or observed, as an ISO 8601 date (2026-10-29) or date-time (2026-10-29T14:00:00Z).',
        },
      },
      required: ['op'],
      additionalProperties: false,
    } satisfies JSONSchema7,
    execute: async (input, context) => {
      const args = input as NoteInput;
      const run = await start(host, context, true);
      const { storage, provenance } = run;
      refuseUnstorableText(storage, args, ['page', 'note', 'scope', 'text']);
      const stamps = async (action: string, home?: KnowledgePage) => {
        if (!args.scope?.length) {
          if (home) return [home.id];
          throw new KnowledgeToolInputError(
            'KNOWLEDGE_NOTE_STAMP_REQUIRED',
            `${action} needs scope: the stamp scopes.`,
          );
        }
        const scopes: KnowledgePage[] = [];
        for (const address of new Set(args.scope)) scopes.push(await run.targetScope(address, 'contributor', action));
        return scopes.map(scope => scope.id);
      };

      if (args.op === 'add') {
        if (!args.page || !args.text)
          throw new KnowledgeToolInputError('KNOWLEDGE_NOTE_FIELDS_REQUIRED', 'Adding a note needs page and text.');
        const when = args.when ? new Date(args.when) : undefined;
        if (when && Number.isNaN(when.getTime()))
          throw new KnowledgeToolInputError('KNOWLEDGE_DATE_INVALID', `Invalid when: "${args.when}".`);
        const page = await run.page(args.page, 'contributor');
        const home = await run.scopeOf(page);
        await run.require(home, 'contributor', 'Adding a note');
        await run.requirePageRole(home, page, 'contributor');
        const stampScopeIds = await stamps('Adding a note', home);
        const mentions = await resolveMentions(run, args.text);
        const note = await storage.addNote({
          pageId: page.id,
          text: args.text,
          when,
          stampScopeIds,
          mentions: mentions.ids,
          provenance,
        });
        await embed(host, index => index.indexNote(note), knowledgeEmbedFailedWarning(`note ${note.id}`));
        return {
          note: noteSummary(note, await noteMentions(run, note)),
          page: page.id,
          ...linkFeedbackResult(mentions),
        };
      }

      if (!args.note) throw new KnowledgeToolInputError('KNOWLEDGE_NOTE_REQUIRED', `op "${args.op}" needs note.`);
      const { note, page } = await visibleNote(run, args.note);
      await run.require(
        await run.scopeOf(page),
        'editor',
        args.op === 'remove' ? 'Removing a note' : 'Restamping a note',
      );
      if (args.op === 'restamp') {
        const restamped = await storage.restampNote({
          id: note.id,
          expectedVersion: note.version,
          stampScopeIds: await stamps('Restamping a note'),
          provenance,
        });
        return { note: noteSummary(restamped, await noteMentions(run, restamped)), page: page.id };
      }
      await storage.removeNote({ id: note.id, deletedBy: provenance.author, provenance });
      await embed(host, index => index.remove([`note:${note.id}`]), UNEMBED_FAILED);
      return { removed: note.id };
    },
  });
}

function pinTool(host: KnowledgePageToolHost, canRead: boolean) {
  return createTool({
    id: 'knowledge_pin',
    description:
      `Pin a page into the context of every run holding one of the audience scopes, every turn; or unpin it. Each turn, a run gets the pins for the scopes it holds on that turn; no option picks pins for one turn or call. With kind "list", pin a listing of the pages under it instead (refs, names and child counts, ${canRead ? 'like knowledge_list from it, ' : ''}\`depth\` levels down), kept current as pages are added, renamed or removed. Pinned pages cost tokens on every turn: pin only standing instructions, durable preferences and hard constraints that apply without being asked for, and listings agents need to find their way. ` +
      "Needs editor on the page's scope and, for each audience, holding it or editor on it. A pinned page is delivered only to runs that can read it, and a listing shows only the pages they can read.",
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['pin', 'unpin'] },
        page: { type: 'string', minLength: 1, description: pageRefDescription },
        audience: { ...scopeListSchema, description: 'Scope addresses whose runs receive the pin.' },
        kind: {
          type: 'string',
          enum: ['page', 'list'],
          description:
            '"page" (default) pins the page; "list" pins a listing of the pages under it. Each is pinned and unpinned on its own.',
        },
        depth: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_KNOWLEDGE_PIN_LIST_DEPTH,
          description: `Levels a "list" pin shows below the page, 1 to ${MAX_KNOWLEDGE_PIN_LIST_DEPTH}. Default 1; pinning again sets a new depth.`,
        },
      },
      required: ['op', 'page', 'audience'],
      additionalProperties: false,
    } satisfies JSONSchema7,
    execute: async (input, context) => {
      const {
        op,
        page: ref,
        audience,
        kind = 'page',
        depth,
      } = input as { op: 'pin' | 'unpin'; page: string; audience: string[]; kind?: KnowledgePinKind; depth?: number };
      if (depth !== undefined && (kind !== 'list' || op !== 'pin')) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_PIN_INVALID_DEPTH_OPTION',
          'depth only goes with op "pin" and kind "list".',
        );
      }
      if (op === 'pin' && kind === 'list' && !(await host.getStorage()).getCapabilities().supportsPinKinds) {
        throw new Error(
          'This Knowledge storage adapter predates listing pins. Upgrade the storage package to pin a page listing.',
        );
      }
      const run = await start(host, context, true);
      const page = await run.page(ref, 'editor');
      const what = kind === 'list' ? 'a page listing' : 'a page';
      await run.requirePageRole(await run.scopeOf(page), page, 'editor');
      await run.require(await run.scopeOf(page), 'editor', op === 'pin' ? `Pinning ${what}` : `Unpinning ${what}`);
      await requireAudienceAuthority(run, audience);
      const author = run.provenance.author;
      const pin =
        op === 'pin'
          ? await run.storage.addPinAudience({ pageId: page.id, kind, depth, audience, createdBy: author })
          : await run.storage.removePinAudience({ pageId: page.id, kind, audience, removedBy: author });
      return {
        page: page.id,
        kind,
        ...(pin?.depth === undefined ? {} : { depth: pin.depth }),
        audience: pin?.audience ?? [],
      };
    },
  });
}

const ACTIVITY_DEFAULT_LIMIT = 25;
const ACTIVITY_MAX_LIMIT = 100;

// Batches one call may read. Events that turn out unreadable at hydration fill no entries, so
// without this a run of hidden changes could make one call scan the whole interval.
const ACTIVITY_MAX_BATCHES = 8;

const ACTIVITY_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ACTIVITY_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?(Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * `2026-07-01` (UTC midnight) or a date-time with an explicit zone (`Z` or `±hh:mm`). A date-time
 * without a zone would be read in the host's zone, and an impossible date (`2026-02-30`) would be
 * rolled over by `Date`, so both are refused.
 */
function activityDate(name: 'since' | 'until', value: string): Date {
  const trimmed = value.trim();
  const refuse = (): never => {
    throw new KnowledgeToolInputError(
      'KNOWLEDGE_ACTIVITY_BOUND_INVALID',
      `${name} must be a date like "2026-07-01" or a date-time with a zone like "2026-07-01T09:30:00Z" or "2026-07-01T09:30:00+02:00"; got "${value}".`,
    );
  };
  const dateOnly = ACTIVITY_DATE.exec(trimmed);
  const dateTime = dateOnly ? undefined : ACTIVITY_DATE_TIME.exec(trimmed);
  const match = dateOnly ?? dateTime ?? refuse();
  const [year, month, day, hour = 0, minute = 0, second = 0] = [1, 2, 3, 4, 5, 6].map(index =>
    match[index] === undefined ? undefined : Number(match[index]),
  ) as number[];
  // Every field must survive a UTC round trip unchanged, which rules out day 30 of February,
  // hour 24, minute 60 and the like.
  // setUTCFullYear, not Date.UTC: Date.UTC reads years 0-99 as 1900-1999.
  const wall = new Date(0);
  wall.setUTCFullYear(year!, month! - 1, day!);
  wall.setUTCHours(hour, minute, second, 0);
  if (
    wall.getUTCFullYear() !== year ||
    wall.getUTCMonth() !== month! - 1 ||
    wall.getUTCDate() !== day ||
    wall.getUTCHours() !== hour ||
    wall.getUTCMinutes() !== minute ||
    wall.getUTCSeconds() !== second
  ) {
    refuse();
  }
  if (dateTime?.[9] !== undefined) {
    const offsetHours = Number(dateTime[10]);
    const offsetMinutes = Number(dateTime[11]);
    if (offsetMinutes > 59 || offsetHours > 14 || (offsetHours === 14 && offsetMinutes > 0)) refuse();
  }
  const date = new Date(dateOnly ? `${trimmed}T00:00:00.000Z` : trimmed);
  if (Number.isNaN(date.getTime())) refuse();
  // An offset can carry the instant out of years 1-9999 (0001-01-01T00:00:00+14:00 is year 0).
  // Stores compare four-digit ISO text and PostgreSQL has no year zero, so keep inside that range.
  const utcYear = date.getUTCFullYear();
  if (utcYear < 1 || utcYear > 9999) refuse();
  return date;
}

/**
 * v1 continues newest first before an event; v2 continues oldest first after a store position, or
 * from the start of the range when `after` is null (an oldest-first read that hasn't passed one yet).
 */
type ActivityCursor = { v: 1; before: [string, string]; bind: string } | { v: 2; after: string | null; bind: string };

async function activityBinding(parts: Array<string | undefined>): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(parts.map(part => part ?? null)));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function encodeActivityCursor(cursor: ActivityCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeActivityCursor(value: string): ActivityCursor {
  try {
    const cursor = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as ActivityCursor;
    if (
      cursor?.v === 1 &&
      Array.isArray(cursor.before) &&
      typeof cursor.before[0] === 'string' &&
      typeof cursor.before[1] === 'string' &&
      !Number.isNaN(new Date(cursor.before[0]).getTime()) &&
      typeof cursor.bind === 'string'
    ) {
      return cursor;
    }
    if (
      cursor?.v === 2 &&
      (cursor.after === null || (typeof cursor.after === 'string' && cursor.after.length > 0)) &&
      typeof cursor.bind === 'string'
    ) {
      return cursor;
    }
  } catch {
    // Falls through to the refusal below.
  }
  throw new KnowledgeToolInputError(
    'KNOWLEDGE_CURSOR_INVALID',
    'knowledge_activity: that cursor did not come from knowledge_activity.',
  );
}

type ActivityEntry = {
  at: string;
  action: KnowledgePageActivityEvent['action'];
  page: { ref: string; name: string; deleted?: true };
  author: string;
  note?: { ref: string; removed: true } | { ref: string; text: string; current: true; truncated?: true };
};

function activityTool(host: KnowledgePageToolHost) {
  const maxTokens = maxTokensOf(host);
  return createTool({
    id: 'knowledge_activity',
    description:
      'What changed in Knowledge over a period: page creates, edits, moves, merges and deletes, and notes added, restamped, removed or restored, newest first (or oldest first with `order: "oldest"`), with who made each change. ' +
      'Give `since` and/or `until` (a date like 2026-07-01, or a date-time with a zone like 2026-07-01T09:30:00Z; at least one); `from` narrows it to one page or scope. ' +
      "A note entry shows the note's current text (marked `current`), not its text when the change happened; a removed note shows no text. " +
      `One result holds at most \`limit\` changes and about ${maxTokens.toLocaleString('en-US')} tokens of them; when it stops early, \`more\` is true and \`cursor\` continues (pass the same since, until, from and order). ` +
      'Oldest first always returns a `cursor`, also when it has caught up or found nothing yet: keep it, and a later call with it returns only the changes it has not listed, none missed or repeated. ' +
      'The exception: a page or note that becomes readable later (moved into view, or a note restamped or restored) keeps its earlier changes behind that cursor, and they are not returned. The move, restamp or restore itself comes through as a change of the page it changed: without `from`, or with `from` on that page or the scope it is in now, but not with `from` on another page (such as one under a moved folder). To see what came before it, read that page newest first with `from`.',
    inputSchema: {
      type: 'object',
      properties: {
        since: {
          type: 'string',
          minLength: 1,
          description:
            'Changes at or after this time, e.g. "2026-07-01" (UTC midnight), "2026-07-01T09:30:00Z" or "2026-07-01T09:30:00+02:00". A date-time needs a zone.',
        },
        until: { type: 'string', minLength: 1, description: 'Changes before this time, same formats as since.' },
        from: {
          type: 'string',
          minLength: 1,
          description: `Only changes to this page or scope. ${pageRefDescription}`,
        },
        order: {
          type: 'string',
          enum: ['newest', 'oldest'],
          description:
            'newest (default) lists the latest changes first; oldest lists them roughly in the order they happened, in an order where a change still being saved shows up on a later call instead of being skipped.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: ACTIVITY_MAX_LIMIT,
          description: `Maximum changes. Defaults to ${ACTIVITY_DEFAULT_LIMIT}.`,
        },
        cursor: {
          type: 'string',
          minLength: 1,
          description:
            "The previous result's cursor, for the changes after it (pass the same since, until, from and order).",
        },
      },
      additionalProperties: false,
    } satisfies JSONSchema7,
    execute: async (input, context) => {
      const args = input as {
        since?: string;
        until?: string;
        from?: string;
        order?: 'newest' | 'oldest';
        limit?: number;
        cursor?: string;
      };
      const oldest = args.order === 'oldest';
      if (args.since === undefined && args.until === undefined) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_ACTIVITY_BOUND_REQUIRED',
          'knowledge_activity needs since or until, e.g. since: "2026-07-01".',
        );
      }
      const since = args.since === undefined ? undefined : activityDate('since', args.since);
      const until = args.until === undefined ? undefined : activityDate('until', args.until);
      if (since && until && since.getTime() >= until.getTime()) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_ACTIVITY_RANGE_INVALID',
          'knowledge_activity: since must be earlier than until.',
        );
      }
      const limit = Math.min(Math.max(args.limit ?? ACTIVITY_DEFAULT_LIMIT, 1), ACTIVITY_MAX_LIMIT);
      // Refused before any listing: an adapter without date support can't serve a dated read or its continuation.
      const capabilities = (await host.getStorage()).getCapabilities();
      if (!capabilities.supportsActivityDateRange) {
        throw new KnowledgeUnsupportedCapabilityError('listPageActivity date range');
      }
      if (oldest && !capabilities.supportsActivityAscending) {
        throw new KnowledgeUnsupportedCapabilityError('listPageActivity oldest first');
      }
      const cursor = args.cursor === undefined ? undefined : decodeActivityCursor(args.cursor);
      if (cursor && (cursor.v === 2) !== oldest) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_CURSOR_INVALID',
          'knowledge_activity: this cursor came from a call with different since, until, from or order. Pass the same ones as the call that returned it.',
        );
      }

      const run = await start(host, context);
      const origin = args.from ? await run.pageOrCloseMatches(args.from) : undefined;
      const filter = origin ? (origin.isScope ? { scopeId: origin.id } : { pageId: origin.id }) : {};
      const bind = await activityBinding([
        since?.toISOString(),
        until?.toISOString(),
        'scopeId' in filter ? filter.scopeId : undefined,
        'pageId' in filter ? filter.pageId : undefined,
        // Only oldest-first cursors carry the order, so newest-first cursors from before it existed still match.
        ...(oldest ? ['oldest'] : []),
      ]);
      if (cursor && cursor.bind !== bind) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_CURSOR_INVALID',
          'knowledge_activity: this cursor came from a call with different since, until, from or order. Pass the same ones as the call that returned it.',
        );
      }

      const entries: ActivityEntry[] = [];
      let used = 0;
      // Newest first continues before an event; oldest first continues after the store's position.
      let position: { createdAt: Date; id: string } | string | undefined = !cursor
        ? undefined
        : cursor.v === 2
          ? (cursor.after ?? undefined)
          : { createdAt: new Date(cursor.before[0]), id: cursor.before[1] };
      const passed = (event: KnowledgePageActivityEvent) => {
        if (!oldest) return { createdAt: event.createdAt, id: event.id };
        if (!event.position)
          throw new Error('knowledge_activity: the store returned an oldest-first change without a position.');
        return event.position;
      };
      let more = false;
      let stopped = false;
      let batches = 0;
      while (!stopped && entries.length < limit && batches < ACTIVITY_MAX_BATCHES) {
        batches++;
        const startedAt = position;
        const batch = await run.storage.listPageActivity({
          read: run.read,
          ...filter,
          ...(since ? { since } : {}),
          ...(until ? { until } : {}),
          ...(typeof position === 'string' ? { order: 'asc' as const, after: position } : {}),
          ...(position && typeof position !== 'string' ? { before: position } : {}),
          ...(oldest && !position ? { order: 'asc' as const } : {}),
          limit: limit - entries.length,
        });
        more = batch.nextCursor !== undefined;
        // Hydrate under the same read: anything that became unreadable since listing is left out.
        const pages = new Map<string, KnowledgePage>();
        const notes = new Map<string, KnowledgeNote>();
        for (const event of batch.events) {
          if (!pages.has(event.pageId)) {
            const page = await run.storage.getPage({ id: event.pageId, read: run.read });
            if (page) pages.set(page.id, page);
          }
          if (event.noteId && !notes.has(event.noteId)) {
            const note = await run.storage.getNote({ id: event.noteId, read: run.read, includeDeleted: true });
            if (note) notes.set(note.id, note);
          }
        }
        const { refs } = await pageRefs(run, [...pages.values()]);
        for (const event of batch.events) {
          const page = pages.get(event.pageId);
          const note = event.noteId ? notes.get(event.noteId) : undefined;
          if (!page || (event.noteId && !note)) {
            // Consumed, so the cursor moves past it, but never shown.
            position = passed(event);
            continue;
          }
          const entry: ActivityEntry = {
            at: event.createdAt.toISOString(),
            action: event.action,
            page: { ref: refs.get(page.id) ?? page.id, name: page.name, ...(page.deletedAt ? { deleted: true } : {}) },
            author: event.provenance.author,
            ...(note
              ? {
                  note: note.deletedAt
                    ? { ref: note.id, removed: true as const }
                    : { ref: note.id, text: note.text, current: true as const },
                }
              : {}),
          };
          let size = estimateTokenCount(JSON.stringify(entry));
          if (entries.length > 0 && used + size > maxTokens) {
            stopped = true;
            break;
          }
          // The first change of a call is always returned, its note text cut to fit, so paging always moves on.
          if (entries.length === 0 && size > maxTokens && entry.note && 'text' in entry.note) {
            const full = entry.note.text;
            let keep = full.length;
            while (keep > 0 && size > maxTokens) {
              keep = Math.floor(keep * 0.8);
              entry.note = { ref: entry.note.ref, text: full.slice(0, keep), current: true, truncated: true };
              size = estimateTokenCount(JSON.stringify(entry));
            }
          }
          entries.push(entry);
          used += size;
          position = passed(event);
          if (entries.length >= limit) break;
        }
        if (!more) break;
        // A continuation that moved nowhere would be read again forever.
        if (position === startedAt) {
          throw new Error('knowledge_activity: the store returned a continuation without any changes; stopping.');
        }
        if (!stopped && entries.length >= limit) break;
      }
      const hasMore = stopped || more;
      return {
        ...(origin
          ? { from: { ref: (await pageRefs(run, [origin])).refs.get(origin.id) ?? origin.id, name: origin.name } }
          : {}),
        changes: entries,
        ...(oldest
          ? // Oldest first always returns a cursor, even when caught up or when it has read nothing yet
            // (then it starts from the beginning of the range), so a later call misses nothing.
            {
              ...(hasMore ? { more: true } : {}),
              cursor: encodeActivityCursor({ v: 2, after: typeof position === 'string' ? position : null, bind }),
            }
          : hasMore && position && typeof position !== 'string'
            ? {
                more: true,
                cursor: encodeActivityCursor({ v: 1, before: [position.createdAt.toISOString(), position.id], bind }),
              }
            : {}),
      };
    },
  });
}

type SequenceWriteInput = {
  op: 'append' | 'edit' | 'remove';
  in?: string;
  item?: string;
  version?: number;
  title?: string;
  body?: string;
  links?: { url: string; title?: string }[];
  properties?: Record<string, unknown>;
  type?: string;
  occurredAt?: string;
  position?: string;
  after?: string;
  before?: string;
};

const sequenceLinksSchema = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      url: { type: 'string', minLength: 1 },
      title: {
        type: 'string',
        maxLength: MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE,
        description: `At most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE} UTF-16 code units (an emoji counts as two).`,
      },
    },
    required: ['url'],
    additionalProperties: false,
  },
  maxItems: MAX_KNOWLEDGE_SEQUENCE_ITEM_LINKS,
  description: `Append or edit: up to ${MAX_KNOWLEDGE_SEQUENCE_ITEM_LINKS} http(s) links; each title at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE} UTF-16 code units (an emoji counts as two).`,
} satisfies JSONSchema7;

/**
 * `maxLength` is only a hint: JSON Schema validators count code points, while storage counts UTF-16 code units, so
 * this checks both title fields with storage's own measure and refuses as a tool validation error.
 */
function withSequenceTitleLimits(json: JSONSchema7): StandardSchemaWithJSON<unknown> {
  const base = toStandardSchema(json);
  const titleIssues = (value: unknown): StandardSchemaV1.Issue[] => {
    const input = value as { title?: unknown; links?: unknown };
    const issues: StandardSchemaV1.Issue[] = [];
    const message = `must be at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE} UTF-16 code units (an emoji counts as two)`;
    if (typeof input.title === 'string' && !knowledgeSequenceTitleFits(input.title)) {
      issues.push({ message: `title ${message}`, path: ['title'] });
    }
    if (Array.isArray(input.links)) {
      input.links.forEach((link: { title?: unknown }, index) => {
        if (typeof link?.title === 'string' && !knowledgeSequenceTitleFits(link.title)) {
          issues.push({ message: `link title ${message}`, path: ['links', index, 'title'] });
        }
      });
    }
    return issues;
  };
  const check = (result: StandardSchemaV1.Result<unknown>): StandardSchemaV1.Result<unknown> => {
    if (result.issues) return result;
    const issues = titleIssues(result.value);
    return issues.length ? { issues } : result;
  };
  return {
    '~standard': {
      ...base['~standard'],
      validate: value => {
        const result = base['~standard'].validate(value);
        return result instanceof Promise ? result.then(check) : check(result);
      },
    },
  };
}

function sequenceTool(host: KnowledgePageToolHost, canRead: boolean) {
  return createTool({
    id: 'knowledge_sequence',
    description:
      'Write items on a sequence page (a time-ordered log, or an ordered list). You edit and remove only items your agent id wrote, in any run that can still write the scope; an owner of the scope may remove any item. ' +
      'op "append": adds an item to the sequence `in` (needs contributor): any of `title`, `body`, `links`, `properties`, and optionally `type`, ' +
      '`occurredAt` (any valid ISO date-time, past or future; defaults to now on a timeline), and on an ordered list `position`, `after` or `before` (an item ref). ' +
      'op "edit": replaces the content of your `item` (its ref) at `version`, the version you last read. op "remove": removes your `item` at `version`. ' +
      (canRead ? 'Read items and their refs with knowledge_read.' : 'Item refs come back from append.'),
    inputSchema: withSequenceTitleLimits({
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['append', 'edit', 'remove'] },
        in: { type: 'string', minLength: 1, description: `Append: the sequence page. ${pageRefDescription}` },
        item: { type: 'string', minLength: 1, description: 'Edit or remove: the item ref (`<page ref>@<id>`).' },
        version: { type: 'integer', minimum: 1, description: 'Edit or remove: the version you last read.' },
        title: {
          type: 'string',
          maxLength: MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE,
          description: `One line, at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE} UTF-16 code units (an emoji counts as two); put detail in the body.`,
        },
        body: { type: 'string', description: 'Markdown.' },
        links: sequenceLinksSchema,
        properties: { type: 'object', description: 'A JSON object of structured fields.' },
        type: { type: 'string', description: 'The item kind, e.g. "deploy".' },
        occurredAt: {
          type: 'string',
          pattern: KNOWLEDGE_SEQUENCE_TIME_PATTERN,
          description: 'Append: when it happened, an ISO 8601 date-time with a zone.',
        },
        position: {
          type: 'string',
          pattern: KNOWLEDGE_SEQUENCE_POSITION.source,
          description: 'Append or edit, ordered lists: an explicit position key ([0-9a-z], not ending in 0).',
        },
        after: { type: 'string', description: 'Append or edit, ordered lists: place after this item ref.' },
        before: { type: 'string', description: 'Append or edit, ordered lists: place before this item ref.' },
      },
      required: ['op'],
      additionalProperties: false,
    }),
    execute: async (input, context) => {
      const args = input as SequenceWriteInput;
      const agentId = (context as KnowledgeRunContext | undefined)?.agent?.agentId;
      if (!agentId)
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_SEQUENCE_AGENT_REQUIRED',
          "knowledge_sequence needs the run's agent id: items belong to the agent that wrote them.",
        );
      // Checked before the run starts, so a malformed call materializes no scope.
      if (args.op === 'append' && !args.in)
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_SEQUENCE_TARGET_REQUIRED',
          'Appending an item needs in: the sequence page.',
        );
      if (args.op !== 'append' && (!args.item || args.version === undefined))
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_SEQUENCE_ITEM_VERSION_REQUIRED',
          `op "${args.op}" needs item and version.`,
        );
      if ([args.position, args.after, args.before].filter(field => field !== undefined).length > 1)
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_SEQUENCE_POSITION_CONFLICT',
          'knowledge_sequence: give at most one of position, after and before.',
        );
      let occurredAt = sequenceTime('knowledge_sequence', 'occurredAt', args.occurredAt);
      const run = await start(host, context, true);
      const sequences = run.storage.sequences;
      if (!sequences || !writesSequences(run.storage)) throw new KnowledgeUnsupportedCapabilityError('sequences');
      const writer = `agent:${agentId}`;
      const activity = run.provenance;

      // Best effort across processes: recheck each write, but bound repairs under continuous edits.
      const embedItem = async (sequenceId: string, item: KnowledgeSequenceItemRecord) => {
        if (!host.semantic) return;
        await embed(host, index => index.indexItems(sequenceId, [item]), itemEmbedFailed(item));
        let indexed = item;
        for (let repairs = 0; repairs <= 3; repairs++) {
          let now: KnowledgeSequenceItemRecord | undefined;
          try {
            now = (await sequences.getItemsByExternalId({ sequenceId, externalIds: [item.externalId] })).get(
              item.externalId,
            );
          } catch (error) {
            host.warn?.(`Knowledge semantic index recheck failed for sequence item ${item.id}: ${String(error)}`);
            return;
          }
          if (!now || now.deletedAt) {
            await embed(host, index => index.removeItems(sequenceId, [item.id]), UNEMBED_FAILED);
            return;
          }
          if (now.version <= indexed.version) return;
          if (repairs === 3) {
            host.warn?.(
              `Knowledge semantic index reconciliation exhausted 3 repairs for sequence item ${item.id}; search ranking may be stale`,
            );
            return;
          }
          indexed = now;
          await embed(host, index => index.indexItems(sequenceId, [indexed]), itemEmbedFailed(indexed));
        }
      };

      // The sequence page a ref names, refusing one that isn't a sequence.
      const sequencePage = async (ref: string) => {
        const page = await run.page(ref);
        const sequence = await sequenceOf(run, page);
        if (!sequence)
          throw new KnowledgeToolInputError(
            'KNOWLEDGE_WRITE_NOT_SEQUENCE',
            `Knowledge page "${ref}" is not a sequence.`,
          );
        return { page, sequence };
      };
      // An item by its ref, on `page` when given; unknown and unreadable read the same.
      const itemAt = async (ref: string, on?: KnowledgePage) => {
        const match = ITEM_REF.exec(ref);
        if (!match)
          throw new KnowledgeToolInputError(
            'KNOWLEDGE_SEQUENCE_ITEM_REF_INVALID',
            `"${ref}" is not an item ref (\`<page ref>@<id>\`).`,
          );
        const { page, sequence } = on
          ? { page: on, sequence: (await sequenceOf(run, on))! }
          : await sequencePage(match[1]!);
        if (on && (await run.page(match[1]!)).id !== on.id)
          throw new KnowledgeToolInputError(
            'KNOWLEDGE_SEQUENCE_ITEM_ELSEWHERE',
            `Item "${ref}" is on another sequence.`,
          );
        const item = await sequences.getItem({ sequenceId: page.id, id: match[2]!, read: run.read });
        if (!item) throw new KnowledgeNotFoundError(ref);
        return { page, sequence, item };
      };
      const anchor = async (ref: string | undefined, page: KnowledgePage) =>
        ref === undefined ? undefined : (await itemAt(ref, page)).item.externalId;
      // Writes only while the page still sits in the scope the run was authorized on: a move between
      // the check and the write refuses it instead of writing under the old scope's role. The store
      // rechecks under the page and sequence locks (importers take only the sequence lock) that the
      // sequence still names the item schema the write was checked against and that the targeted
      // item is still the one the access checks passed, so no one can change them before it commits.
      // The ref comes back from the same write, so it names where the page is now.
      const expected = (page: KnowledgePage) => ({ pageId: page.id, read: run.read, scopeId: page.scopeId });
      const content = () => ({
        title: args.title ?? null,
        body: args.body ?? null,
        links: args.links ?? null,
        properties: args.properties ?? null,
        type: args.type ?? null,
      });

      if (args.op === 'append') {
        const { page, sequence } = await sequencePage(args.in!);
        const home = await run.scopeOf(page);
        await run.requireItemWrite(home, args.type, 'Appending');
        const resolvedSchema = await itemWriteSchema(host, sequence);
        if (!occurredAt && sequence.orderBy === 'timeline') occurredAt = new Date();
        const after = args.after !== undefined ? await anchor(args.after, page) : undefined;
        const before = args.before !== undefined ? await anchor(args.before, page) : undefined;
        const [bodyLinks] = await knowledgeItemBodyLinks(run.storage, page, [args.body]);
        const { pageId, read, scopeId } = expected(page);
        const { results, ref } = await run.storage.writeSequenceItems({
          pageId,
          read,
          expect: { scopeId, itemSchema: sequence.itemSchema },
          write: {
            op: 'upsert',
            items: [
              {
                externalId: `agent:${encodeKnowledgeScopeId(agentId)}/${createKnowledgeUlid()}`,
                occurredAt: occurredAt ?? null,
                ...content(),
                ...(args.position !== undefined ? { position: args.position } : {}),
                ...(after !== undefined ? { after } : {}),
                ...(before !== undefined ? { before } : {}),
                writtenBy: writer,
                resolvedSchema,
                bodyLinks,
              },
            ],
            activity,
          },
        });
        const result = results[0]!;
        // The item is saved: a failed refresh only leaves its links stale, so it warns.
        const saved = result.item;
        let warning: string | undefined;
        if (saved)
          await updateKnowledgeLinks(
            message => {
              warning = message;
              host.warn?.(message);
            },
            () => refreshKnowledgeItemLinks(run.storage, [{ sequenceId: page.id, itemId: saved.id }]),
          );
        await embedItem(page.id, result.item);
        return { item: itemSummary(result.item, ref), ...(warning ? { warning } : {}) };
      }

      const itemRef = args.item!;
      const { page, sequence, item } = await itemAt(itemRef);
      const home = await run.scopeOf(page);
      const own = item.writtenBy === writer && item.externalId.startsWith(`agent:${encodeKnowledgeScopeId(agentId)}/`);
      const verb = args.op === 'edit' ? 'Editing' : 'Removing';
      // An owner of the scope, or of the item's type where `itemTypeAccess` lists it, may remove anyone's item.
      const moderating =
        args.op === 'remove' && knowledgeRoleAtLeast((await run.itemRole(home, item.type)).role, 'owner');
      // Not yours (and, to remove, not an owner here): reads as if it weren't there.
      if (!own && !moderating) throw new KnowledgeNotFoundError(itemRef);
      if (item.deletedAt) throw new KnowledgeNotFoundError(itemRef);
      if (!moderating) await run.requireItemWrite(home, item.type, verb);
      if (args.op === 'edit' && (args.type ?? null) !== item.type) await run.requireItemWrite(home, args.type, verb);
      // Ownership and type again on the locked record: the write must change the item the checks passed.
      const { pageId, read, scopeId } = expected(page);
      const target = {
        externalId: item.externalId,
        type: item.type,
        ...(moderating ? { anyWriter: true as const } : { writtenBy: writer }),
      };
      // Unknown and no longer yours read the same.
      const asItemRef = (error: unknown): never => {
        if ((error as Error | undefined)?.name === 'KnowledgeNotFoundError') throw new KnowledgeNotFoundError(itemRef);
        throw error;
      };

      if (args.op === 'remove') {
        const { ref } = await run.storage
          .writeSequenceItems({
            pageId,
            read,
            expect: { scopeId, item: target },
            write: {
              op: 'remove',
              items: [{ externalId: item.externalId, writtenBy: writer, expectedVersion: args.version }],
              activity,
            },
          })
          .catch(asItemRef);
        await embed(host, index => index.removeItems(page.id, [item.id]), UNEMBED_FAILED);
        return { removed: `${ref}@${item.id}` };
      }
      const resolvedSchema = await itemWriteSchema(host, sequence);
      const after = args.after !== undefined ? await anchor(args.after, page) : undefined;
      const before = args.before !== undefined ? await anchor(args.before, page) : undefined;
      const [bodyLinks] = await knowledgeItemBodyLinks(run.storage, page, [args.body]);
      const { results, ref } = await run.storage
        .writeSequenceItems({
          pageId,
          read,
          expect: { scopeId, itemSchema: sequence.itemSchema, item: target },
          write: {
            op: 'upsert',
            items: [
              {
                externalId: item.externalId,
                // The store keeps the date the item has under its lock; this one only fills the field.
                occurredAt: item.occurredAt,
                editedAt: new Date(),
                ...content(),
                ...(args.position !== undefined ? { position: args.position } : {}),
                ...(after !== undefined ? { after } : {}),
                ...(before !== undefined ? { before } : {}),
                writtenBy: writer,
                expectedVersion: args.version,
                resolvedSchema,
                bodyLinks,
              },
            ],
            activity,
          },
        })
        .catch(asItemRef);
      const result = results[0]!;
      // A version-checked edit is never ignored as stale (see the planner); one that raced a removal is.
      if (result.status === 'ignored') throw new KnowledgeNotFoundError(itemRef);
      const saved = result.item;
      let warning: string | undefined;
      if (saved)
        await updateKnowledgeLinks(
          message => {
            warning = message;
            host.warn?.(message);
          },
          () => refreshKnowledgeItemLinks(run.storage, [{ sequenceId: page.id, itemId: saved.id }]),
        );
      await embedItem(page.id, result.item);
      return { item: itemSummary(result.item, ref), ...(warning ? { warning } : {}) };
    },
  });
}

/** The schema-4 Knowledge tools. @internal */
export function buildKnowledgePageTools(host: KnowledgePageToolHost, groups: KnowledgePageToolGroups): Tools {
  const tools: Tools = {};
  if (groups.read) {
    tools.knowledge_list = listTool(host);
    tools.knowledge_search = searchTool(host);
    tools.knowledge_read = readTool(host, groups.write);
    tools.knowledge_activity = activityTool(host);
  }
  if (groups.write) {
    if (groups.read && host.actions?.enabled) {
      const actions = host.actions;
      const reader = readTool(host, groups.write);
      tools.knowledge_call = createTool({
        id: 'knowledge_call',
        description:
          'Invoke an action listed by knowledge_read. Use its stable ref and exact action name; omit action only for the explicit default. Explain why in reason.',
        inputSchema: {
          type: 'object',
          properties: {
            ref: { type: 'string', minLength: 1 },
            action: { type: 'string', minLength: 1 },
            args: { type: 'object' },
            reason: { type: 'string', minLength: 1 },
          },
          required: ['ref', 'args', 'reason'],
          additionalProperties: false,
        } satisfies JSONSchema7,
        execute: async (input, context) =>
          dispatchKnowledgeAction(
            actions,
            input as KnowledgeCallInput,
            tx =>
              tx
                ? KnowledgeRun.start(host.runtime.forTransaction(tx), tx, context, {
                    principals: host.principals,
                    author: host.author,
                  })
                : start(host, context),
            async ref => reader.execute!({ page: ref }, context),
            host.schemas,
            async page => {
              if (host.semantic)
                await embed(host, index => index.indexPage(page), knowledgeEmbedFailedWarning(`page ${page.id}`));
            },
            context,
          ),
      });
    }
    tools.knowledge_page = pageTool(host, groups.read);
    tools.knowledge_note = noteTool(host);
    tools.knowledge_sequence = sequenceTool(host, groups.read);
  }
  if (groups.pins) tools.knowledge_pin = pinTool(host, groups.read);
  if (groups.read) {
    for (const tool of Object.values(tools)) {
      const execute = tool.execute;
      if (!execute) continue;
      tool.execute = async (...args) => {
        try {
          return await execute(...args);
        } catch (error) {
          if (error instanceof KnowledgeNotFoundError) {
            error.message += ' Use knowledge_read without a page to list your held scopes and access.';
          }
          throw error;
        }
      };
    }
  }
  return tools;
}
