import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { estimateTokenCount } from 'tokenx';

import { KnowledgeUnsupportedCapabilityError } from '../../storage/domains/knowledge/base';
import type { KnowledgeStorage } from '../../storage/domains/knowledge/base';
import type {
  KnowledgeImporterBindingRecord,
  KnowledgeImporterChangeKind,
  KnowledgeImporterNodeLink,
  KnowledgeImporterNodeRecord,
  KnowledgeImportersStorage,
  KnowledgePageFillState,
} from '../../storage/domains/knowledge/importers';
import { parseKnowledgeSequenceTime } from '../../storage/domains/knowledge/json';
import {
  knowledgeLimits,
  MAX_KNOWLEDGE_PAGE_DEPTH,
  MAX_KNOWLEDGE_PAGE_DESCRIPTION_TOKENS,
  MAX_KNOWLEDGE_PAGE_LIST_LIMIT,
  MAX_KNOWLEDGE_PAGE_SEGMENT_LENGTH,
} from '../../storage/domains/knowledge/pages';
import type { KnowledgeNote, KnowledgePage, KnowledgeProvenance } from '../../storage/domains/knowledge/pages';
import {
  KnowledgeSchemaRequiredError,
  KnowledgeSequenceItemInvalidError,
  KnowledgeSequenceItemPropertiesError,
  KnowledgeSequenceSchemaInvalidError,
} from '../../storage/domains/knowledge/schemas';
import type { KnowledgePropertySchema } from '../../storage/domains/knowledge/schemas';
import type { KnowledgeItemLinkTargets } from '../links';
import {
  KnowledgeLinkRefreshIncompleteError,
  KnowledgeLinkRepairUnsupportedError,
  MAX_KNOWLEDGE_LINK_REFRESH_SOURCES,
  MAX_KNOWLEDGE_LINK_REPAIR_SOURCES,
  canRepairKnowledgeLinksInBatch,
  mergeKnowledgeItemLinkTargets,
  repairKnowledgeItemLinks,
  repairKnowledgeLinks,
  knowledgeSubtree,
  refreshKnowledgeLinksTo,
  syncKnowledgePageBodyLinks,
} from '../links';
import {
  ensureKnowledgePagePath,
  knowledgeImportKey,
  knowledgePageKeySeparatorProblem,
  knowledgePagePathProblem,
} from '../page-path';
import { hasPageFacts, pageRecord, PageRecordInvalidError } from '../page-record';
import type { KnowledgeSchemaRuntime } from '../schema-runtime';
import {
  DELETE_AFTER_WRITE,
  ImportOverlay,
  LINKING_NODES_OVERFLOW,
  importChainPaths,
  importPathKey,
  KnowledgeImportBatchUnsupportedError,
  KnowledgeImportNotGatheredError,
  canBatchImportFlush,
  emptyImportOverlayMissing,
  gatherImportRows,
  KnowledgeImportRereadRequiredError,
} from './overlay';
import type { ImportGatherPlan, ImportOverlayMissing, ImportOverlayRows } from './overlay';
import type {
  KnowledgeImportBodyCounts,
  KnowledgeImportBodyFill,
  KnowledgeImportCounts,
  KnowledgeImportDeclaration,
  KnowledgeImportItem,
  KnowledgeImportRefusal,
  KnowledgeImportRefusalReason,
  KnowledgeImporterPageOp,
} from './types';
import { unstorableFieldFinder } from './unstorable-text';

/**
 * Applies one flush's ops to pages and the node map, on a transaction view. Pages are found by id
 * through the node map: the binding tracks its anchor (the folder at its target) and the pages its
 * nodes point at. A page already at a new item's path is taken over by that item's node, whoever
 * wrote it, and kept as a stub rather than deleted when the item is removed.
 *
 * @internal
 */

/** The body a page keeps when its item is gone at the source but pages are still nested under it. */
export const REMOVED_PARENT_BODY = 'Removed from the source. Kept because pages are still nested under it.';
export const REMOVED_FOLDER_BODY = 'Removed from the source. Kept because another importer writes under it.';
export const REMOVED_ADOPTED_BODY = 'Removed from the source. Kept because the page was here before the import.';
const REMOVED_BODIES = new Set([REMOVED_PARENT_BODY, REMOVED_FOLDER_BODY, REMOVED_ADOPTED_BODY]);
/** Heads the note that keeps the body a page had before an importer took it over. */
export const ORIGINAL_BODY_NOTE = 'The body this page had before an importer took it over:\n\n';
/** Every heading a kept-body note has been written with, newest first; removal recognizes them all. */
const ORIGINAL_BODY_NOTE_HEADINGS = [ORIGINAL_BODY_NOTE, 'Written by hand before an importer took over this page:\n\n'];
/** How kept-body note ids start. Stores match it too, in `getPagesWrittenOnlyBy`. */
const ORIGINAL_BODY_NOTE_ID = 'knowledge-import-original:';
/**
 * Kept-body notes on a page have ids starting with this. Each takeover writes a new one and removes
 * the earlier, so removal finds the body from the latest takeover. Notes written before takeovers
 * had their own id used the prefix alone.
 */
const originalBodyNotePrefix = (pageId: string) => `${ORIGINAL_BODY_NOTE_ID}${pageId}`;
const isKeptBodyNote = (pageId: string, note: KnowledgeNote) => {
  const prefix = originalBodyNotePrefix(pageId);
  return note.id === prefix || note.id.startsWith(`${prefix}:`);
};

/** Embedding work for after commit. */
export type KnowledgeImportEmbedJob = { kind: 'index'; pageId: string } | { kind: 'remove'; pageId: string };

export interface KnowledgeImportChange {
  sourceId: string;
  pageId: string | null;
  change: KnowledgeImporterChangeKind;
  title: string;
  path: string;
}

export interface KnowledgeImportSinkResult {
  /** Pages whose wait for text this flush ended, and new pages whose text is still to come. */
  waits: { drop: string[]; declared: { pageId: string; sourceId: string }[] };
  /** What the flush's fills did; absent when it had none. */
  bodies?: KnowledgeImportBodyCounts;
  counts: Omit<KnowledgeImportCounts, 'refused' | 'items' | 'bodies'>;
  refused: KnowledgeImportRefusal[];
  /** Page ops applied or confirmed unchanged, excluding merged pages. */
  accepted: { sourceId: string; removed?: boolean }[];
  changes: KnowledgeImportChange[];
  embeds: KnowledgeImportEmbedJob[];
  /** Whether any op wrote a page or the node map: an empty or all-refused flush applies nothing. */
  applied: boolean;
  /** Present when the flush ran a settle slice. */
  settle?: KnowledgeImportSettleResult;
  /**
   * Why a store that supports batched flushes applied this one op by one instead: a call the
   * working copy doesn't model, lock churn, or a batched write refused. Absent when it batched, or
   * when the store can't.
   */
  fallback?: string;
  /** Set when the store can't change page keys, so it refused items placed by `path`. */
  pathsUnsupported?: true;
  /** How many linking pages' links this flush re-resolved in batches, its settle slice included; absent when none. */
  linksRepaired?: number;
  /** Timeline items whose links this flush re-resolved. */
  itemsRepaired?: number;
  /**
   * Set when the timeline items waiting for their links to be re-resolved changed: the host saves
   * it under {@link KNOWLEDGE_IMPORT_ITEM_LINKS_PENDING_KEY} with the flush's other state, '' once
   * none wait.
   */
  itemLinksPending?: string;
  /** Items to add to those waiting, when the flush had no host state to merge them into itself. */
  itemLinksAdded?: KnowledgeItemLinkTargets;
}

/** Bounds for one settle slice (O3 §C, §C′): a slice never drains everything. */
export interface KnowledgeImportSettleBudget {
  /** The unsettled node to start after: where the last slice stopped. Null starts a pass. */
  after: string | null;
  /** Unsettled nodes examined at most. */
  candidates: number;
  /** Page moves at most. */
  moves: number;
  /** Epoch ms: the slice stops before the next candidate once this has passed. */
  until: number;
  /** Called as the slice starts, so a host can tell a timeout while settling from one before it. */
  onStart?: () => void;
  /** The binding's state as the host read it for this flush, so the slice needn't read it again. */
  state?: Record<string, string>;
}

export interface KnowledgeImportSettleResult {
  /** The pass isn't through the binding's unsettled nodes: another slice should run. */
  pending: boolean;
  /** Where the next slice starts; null when the pass ended and the next one starts over. */
  cursor: string | null;
  /** Moves and relinks this slice landed. */
  settled: number;
  /** The slice ran from the first unsettled node, so it saw every repair queued before it started. */
  fromStart: boolean;
  /** Linking pages still waiting for their links to be re-resolved, past this flush's link budget. */
  linksPending?: number;
}

/**
 * Host state key another binding's flush sets, to a fresh value, when it queues link repairs on
 * this binding's pages. Those pages may sort before this binding's saved settle cursor, so its next
 * slice starts the pass over when the value differs from {@link KNOWLEDGE_IMPORT_SETTLE_SEEN_KEY}.
 * The binding's own flushes never write this key, so a flush that read the state earlier can't undo it.
 */
export const KNOWLEDGE_IMPORT_SETTLE_RESTART_KEY = 'mastra:settle:restart';
/** The {@link KNOWLEDGE_IMPORT_SETTLE_RESTART_KEY} value the binding's settling last started over for. */
export const KNOWLEDGE_IMPORT_SETTLE_SEEN_KEY = 'mastra:settle:seen';
/**
 * Host state key holding the pages, as a JSON array of ids in id order, whose body links a batched
 * link repair left for later: more pages linked to what a flush wrote than one flush rewrites. Each
 * settle slice rewrites some from their bodies as they are then, until none are left.
 */
const KNOWLEDGE_IMPORT_LINKS_PENDING_KEY = 'mastra:links:pending';

/**
 * Host state key holding what timeline items waiting for their links are looked up by
 * ({@link KnowledgeItemLinkTargets}, as JSON): a batched flush leaves them to its settle slice,
 * and what a slice doesn't reach waits for the next. The host writes it with the flush's other
 * state, so a flush spends no statement on it.
 */
export const KNOWLEDGE_IMPORT_ITEM_LINKS_PENDING_KEY = 'mastra:item-links:pending';

/** An unresolved link as the node map lists it, with its label. */
const encodeLink = (link: KnowledgeImporterNodeLink) => JSON.stringify([link.sourceId, link.rel]);
const LINKS_HEADING = 'Links:';

/**
 * The links section for these lines, or null for none. Lines are sorted, so a body written in one
 * flush and one completed by a later settle match.
 */
const linkSection = (lines: Iterable<string>): string | null => {
  const sorted = [...new Set(lines)].sort();
  return sorted.length ? `${LINKS_HEADING}\n${sorted.join('\n')}` : null;
};
/** A links section line as `linkLine` writes it: `- [[ref]]` or `- <rel>: [[ref]]`. */
const LINK_SECTION_LINE = /^- (?:[^\n]*: )?\[\[[^\n]+\]\]$/;
/** Whether this text is a links section: the heading, then only link lines. */
const isLinkSection = (text: string) => {
  const [heading, ...lines] = text.split('\n');
  return heading === LINKS_HEADING && lines.length > 0 && lines.every(line => LINK_SECTION_LINE.test(line));
};
const withSection = (text: string, section: string | null) =>
  section === null ? text : text ? `${text}\n\n${section}` : section;
/**
 * The source's own text in a body the sink wrote with `section` at its end, byte for byte; null when
 * the body no longer ends with that section, because someone edited the page since.
 */
const ownText = (body: string, section: string | null): string | null => {
  if (section === null) return body;
  if (body === section) return '';
  return body.endsWith(`\n\n${section}`) ? body.slice(0, body.length - section.length - 2) : null;
};

/** Decide passes a batched flush makes before it falls back: each reads what the last one lacked. */
const BATCH_DECIDE_PASSES = 4;

/** The batched flush can't land this one: its savepoint rolls back and the ops go one by one. */
class BatchFallback extends Error {
  constructor(readonly reason: string) {
    super(`Batched import flush fell back: ${reason}`);
    this.name = 'BatchFallback';
  }
}

/** A per-item refusal: its savepoint rolls back and the flush goes on. */
export class KnowledgeImportRefusalError extends Error {
  constructor(
    readonly reason: KnowledgeImportRefusalReason,
    readonly field?: string,
  ) {
    super(`Knowledge import op refused: ${reason}`);
    this.name = 'KnowledgeImportRefusalError';
  }
}

/** Splits `<scope>#<path>`; throws on a target the sink can't own. */
export function parseKnowledgeImportTarget(target: string): { scope: string; path: string[] } {
  const hash = target.indexOf('#');
  const scope = hash < 0 ? '' : target.slice(0, hash);
  const path = hash < 0 ? [] : target.slice(hash + 1).split('/');
  if (!scope || path.length === 0 || path.some(key => !key || /[#%]/.test(key))) {
    throw new TypeError(`Importer target "${target}" must be <scope>#<path> with non-empty keys.`);
  }
  return { scope, path };
}

/** The hash a node keeps of the page body the sink wrote, so a later edit to it can be told. */
export const knowledgeImportBodyHash = (body: string): string => createHash('sha256').update(body).digest('hex');

/**
 * A node's body hash after the sink rewrites its links section: the new body's when the page still
 * held what the sink last wrote, else the old one, so a person's edit stays told.
 */
const rehashed = (node: KnowledgeImporterNodeRecord, before: KnowledgePage, after: KnowledgePage) =>
  node.bodyHash && knowledgeImportBodyHash(before.body ?? '') === node.bodyHash
    ? knowledgeImportBodyHash(after.body ?? '')
    : (node.bodyHash ?? null);

const LINK_MARKER_OPEN = '\uE000';
const LINK_MARKER_CLOSE = '\uE001';
/** A link marker in a body: the sourceId between the two delimiters, with the space before it. */
const LINK_MARKER = /( ?)\uE000([^\uE000\uE001]+)\uE001/g;
const LINK_MARKER_DELIMITERS = /[\uE000\uE001]/g;

/**
 * Where in an item's body its link to `sourceId` goes: the host writes a link to that item's page
 * there. The sourceId must also be in the item's `links`. Two private-use characters delimit it, so
 * strip them from source text you put in a body (`text.replace(/[\uE000\uE001]/g, '')`), or the
 * source can place a link.
 * @experimental
 */
export function knowledgeImportLinkMarker(sourceId: string): string {
  return `${LINK_MARKER_OPEN}${sourceId.replace(LINK_MARKER_DELIMITERS, '')}${LINK_MARKER_CLOSE}`;
}

/** The longest fingerprint an item may carry. */
export const MAX_KNOWLEDGE_IMPORT_FINGERPRINT_LENGTH = 256;

const live = (page: KnowledgePage | null): page is KnowledgePage => !!page && !page.deletedAt && !page.mergedInto;

/** Source IDs the host keeps for the folders it makes on an item's path; importers can't send them. */
export const KNOWLEDGE_IMPORT_PATH_STUB_PREFIX = '~path:';

/**
 * An item's description cut to the page bound, ending in `…`. Every store refuses a longer one, and
 * that error would roll back the whole flush, leaving the cursor on this item for every later run.
 * Cuts between code points, at the last word break when one is in the back half.
 */
function fitKnowledgeImportDescription(description: string): string {
  if (estimateTokenCount(description) <= MAX_KNOWLEDGE_PAGE_DESCRIPTION_TOKENS) return description;
  const chars = [...description];
  const cut = (length: number) => {
    let text = chars.slice(0, length).join('');
    const lastBreak = text.search(/\s\S*$/);
    if (lastBreak > text.length / 2) text = text.slice(0, lastBreak);
    return `${text.trimEnd()}…`;
  };
  // The largest prefix whose cut fits; a bare `…` always does.
  let low = 0;
  let high = chars.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokenCount(cut(mid)) <= MAX_KNOWLEDGE_PAGE_DESCRIPTION_TOKENS) low = mid;
    else high = mid - 1;
  }
  return cut(low);
}

/**
 * Why an item can never land, whatever the store holds: a reserved `sourceId`, a newline in a link's
 * `rel` or in a page key (its `key`, a `path` segment, or the `sourceId` it is keyed by), or a `path` the host
 * can't place (with `parent` or `fallbackParent`, empty, an empty or blank segment, a page key too long to
 * link to, or deeper than a page can sit under a target `targetDepth` keys deep). Null when it can.
 */
export function knowledgeImportItemProblem(
  item: KnowledgeImportDeclaration,
  targetDepth: number,
  limit: number = MAX_KNOWLEDGE_PAGE_DEPTH,
): string | null {
  if (item.rewriteFrom && (!item.schema || !item.properties || !item.rewriteFrom.length))
    return 'rewriteFrom requires a schema, complete properties and predecessors';
  if (item.sourceId.startsWith(KNOWLEDGE_IMPORT_PATH_STUB_PREFIX)) {
    return `sourceId must not start with "${KNOWLEDGE_IMPORT_PATH_STUB_PREFIX}"`;
  }
  // A links section line holds a rel and page keys; a newline in either would split it.
  if ((item as Partial<KnowledgeImportItem>).links?.some(link => link.rel?.includes('\n'))) {
    return 'link rel must not contain a newline';
  }
  if (item.key === undefined && item.path === undefined && item.sourceId.includes('\n')) {
    return 'sourceId must not contain a newline when it is the page key';
  }
  const occurredAt = (item as Partial<KnowledgeImportItem>).occurredAt;
  if (occurredAt !== undefined && !parseKnowledgeSequenceTime(occurredAt)) {
    return 'occurredAt must be an ISO 8601 date-time';
  }
  const fingerprint = (item as Partial<KnowledgeImportItem>).fingerprint;
  if (fingerprint !== undefined && fingerprint.length > MAX_KNOWLEDGE_IMPORT_FINGERPRINT_LENGTH) {
    return `fingerprint must be at most ${MAX_KNOWLEDGE_IMPORT_FINGERPRINT_LENGTH} characters`;
  }
  if (item.key !== undefined) {
    if (item.path !== undefined) return 'key is not allowed with path';
    if (!item.key.trim()) return 'key must not be empty or blank';
    if (item.key.includes('\n')) return 'key must not contain a newline';
    if (item.key.includes('|')) return 'key must not contain "|"; a [[link]] reads the text after "|" as its label';
    if (knowledgeImportKey(item.key).length > MAX_KNOWLEDGE_PAGE_SEGMENT_LENGTH) {
      return `key must be at most ${MAX_KNOWLEDGE_PAGE_SEGMENT_LENGTH} characters encoded`;
    }
  }
  const { path } = item;
  if (path === undefined) return null;
  if (item.parent != null || item.fallbackParent !== undefined)
    return 'path is not allowed with parent or fallbackParent';
  return knowledgePagePathProblem(path, targetDepth, limit);
}

const ITEM_PROBLEM_FIELDS = new Set(['sourceId', 'key', 'path', 'occurredAt', 'fingerprint', 'rewriteFrom']);
/** The field a {@link knowledgeImportItemProblem} message is about, from a fixed list. */
function problemField(problem: string): string | undefined {
  if (problem.startsWith('link rel')) return 'links';
  const word = problem.split(' ', 1)[0]!;
  return ITEM_PROBLEM_FIELDS.has(word) ? word : undefined;
}

/** Core errors that mean "this op can't land here", by name: an adapter may carry its own core copy. */
function refusalFor(error: unknown): KnowledgeImportRefusalReason | undefined {
  if (error instanceof KnowledgeImportRefusalError) return error.reason;
  switch ((error as Error | undefined)?.name) {
    case 'KnowledgePageKeyConflictError':
      return 'occupied';
    case 'KnowledgeMoveTooLargeError':
    case 'KnowledgeConflictError':
    case 'KnowledgeNotFoundError':
    case 'KnowledgePageHasChildrenError':
      return 'conflict';
    case 'KnowledgePageDepthError':
      return 'invalid';
    default:
      return undefined;
  }
}

/**
 * Link-index work for a page the flush just wrote. Unlike host writes, a failure isn't logged and
 * skipped: it rolls the whole flush back (no pages, nodes or receipt), and the runner resends it.
 * Only a store without a link index, and a refresh that landed but stopped at its cap (more than 100
 * linking pages, or more than 99 pages sharing a name), are let through: resending would stop at
 * the same cap every time.
 */
async function syncLinks(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (error instanceof KnowledgeUnsupportedCapabilityError || error instanceof KnowledgeLinkRefreshIncompleteError) {
      return;
    }
    throw error;
  }
}

/** The op that wins for each source ID in a flush, in the order the winners were last given. */
export function coalesceKnowledgeImportOps(ops: KnowledgeImporterPageOp[]): KnowledgeImporterPageOp[] {
  const last = new Map<string, KnowledgeImporterPageOp>();
  for (const op of ops) {
    const id = op.op === 'remove' ? op.sourceId : op.item.sourceId;
    const before = last.get(id);
    // A declare after an upsert in the same flush keeps the upsert's body. A declare that sends a
    // placement of the other kind (a path after a parent or key, or a parent or key after a path)
    // replaces the upsert's placement; one that sends neither keeps it. A key goes with a parent
    // placement.
    if (op.op === 'declare' && before?.op === 'upsert') {
      const { parent, fallbackParent, path, key, ...rest } = before.item;
      const kept =
        op.item.path !== undefined
          ? rest
          : op.item.parent !== undefined || op.item.fallbackParent !== undefined || op.item.key !== undefined
            ? {
                ...rest,
                ...(parent !== undefined ? { parent } : {}),
                ...(fallbackParent !== undefined ? { fallbackParent } : {}),
                ...(key !== undefined ? { key } : {}),
              }
            : before.item;
      last.delete(id);
      last.set(id, { op: 'upsert', item: { ...kept, ...op.item } });
      continue;
    }
    last.delete(id);
    last.set(id, op);
  }
  return [...last.values()];
}

/** The ops as the sink applies them: the last op per sourceId, upserts parent-first, then removes. */
function order(ops: KnowledgeImporterPageOp[]): KnowledgeImporterPageOp[] {
  const last = coalesceKnowledgeImportOps(ops);
  const writes = last.filter(op => op.op !== 'remove') as Exclude<KnowledgeImporterPageOp, { op: 'remove' }>[];
  const removes = last.filter(op => op.op === 'remove');
  const pending = new Map(writes.map(op => [op.item.sourceId, op]));
  const sorted: KnowledgeImporterPageOp[] = [];
  const visit = (op: Exclude<KnowledgeImporterPageOp, { op: 'remove' }>, seen: Set<string>) => {
    if (!pending.has(op.item.sourceId) || seen.has(op.item.sourceId)) return;
    seen.add(op.item.sourceId);
    for (const dep of [op.item.parent, op.item.fallbackParent]) {
      const parent = dep ? pending.get(dep) : undefined;
      if (parent) visit(parent, seen);
    }
    pending.delete(op.item.sourceId);
    sorted.push(op);
  };
  for (const op of writes) visit(op, new Set());
  return [...sorted, ...removes];
}

export interface ImportWork {
  moves: number;
  linkingVisits: number;
  fallbackReason: 'none' | 'gather_passes' | 'linker_limit' | 'lock_churn' | 'other' | 'structured' | 'unsupported';
}

// Never copy an adapter error or an operation argument into a timeout warning.
function fallbackReason(reason: string): ImportWork['fallbackReason'] {
  if (reason === LINKING_NODES_OVERFLOW) return 'linker_limit';
  if (reason === 'gather passes') return 'gather_passes';
  if (reason === 'lock-churn') return 'lock_churn';
  return 'other';
}

export interface KnowledgeImportSinkInput {
  work?: ImportWork;
  schemas?: KnowledgeSchemaRuntime;
  registrations?: Record<string, unknown>;
  /** A transaction view. */
  storage: KnowledgeStorage;
  importers: KnowledgeImportersStorage;
  binding: KnowledgeImporterBindingRecord;
  /** The scope page of the binding's target, materialized before the flush. */
  scope: KnowledgePage;
  runId: string;
  ops: KnowledgeImporterPageOp[];
  /** The declared items whose text is still to come. */
  awaiting?: ReadonlySet<string>;
  /** First texts, applied after `ops`. */
  fills?: KnowledgeImportBodyFill[];
  provenance: KnowledgeProvenance;
  /** Run one settle slice after the ops. */
  settle?: KnowledgeImportSettleBudget;
}

type PageOpsInput = KnowledgeImportSinkInput & {
  /** The definitions the flush's pages were checked against. */
  definitions: Map<string, KnowledgePropertySchema>;
};

class RefusedFlush extends Error {
  readonly result: KnowledgeImportSinkResult;

  constructor(result: KnowledgeImportSinkResult) {
    super('Every page operation was refused.');
    // The savepoint rolls back page writes. Discard the work queued for after it commits, too.
    this.result = { ...result, applied: false, embeds: [], waits: { drop: [], declared: [] } };
  }
}

class StaleAnchor extends Error {}

/** A fill, with what its ticket names and this binding's node for that page. */
type BodyFill = KnowledgeImportBodyFill & { token: string; pageId: string; node?: KnowledgeImporterNodeRecord };

/** A page's wait for its text, as `ctx.items.bodies.list` hands it out. */
export const knowledgeImportBodyTicket = (page: { pageId: string; token: string }) => `${page.token}.${page.pageId}`;

const QUEUE_OWNER = 'core';
export const knowledgeImportBodyQueue = (bindingId: string) => ({ owner: QUEUE_OWNER, bindingId });

export async function applyKnowledgeImportFlush(flush: KnowledgeImportSinkInput): Promise<KnowledgeImportSinkResult> {
  const definitions = new Map<string, KnowledgePropertySchema>();
  // The store's registrations are read once for the whole flush, so the definitions it stores are the
  // ones its items are checked against. Definitions of earlier revisions are read once for each schema.
  const { storage } = flush;
  let registrations = flush.registrations ? Promise.resolve(flush.registrations) : undefined;
  const earlier = new Map<string, ReturnType<NonNullable<KnowledgeStorage['listSchemaDefinitions']>>>();
  const input = {
    ...flush,
    schemas: flush.schemas?.inTransaction({
      getSchemas: () => (registrations ??= storage.getSchemas()),
      getSchemaDefinition: storage.getSchemaDefinition && (key => storage.getSchemaDefinition!(key)),
      listSchemaDefinitions:
        storage.listSchemaDefinitions &&
        (({ name }) => {
          if (!earlier.has(name)) earlier.set(name, storage.listSchemaDefinitions!({ name }));
          return earlier.get(name)!;
        }),
    }),
    definitions,
  };
  const result = await applyOps(input);
  // Outside the savepoints in `applyOps`: a refused item must not take back a definition another page uses.
  if (definitions.size) await input.schemas?.saveDefinitions(input.storage, definitions);
  return result;
}

async function applyOps(input: PageOpsInput): Promise<KnowledgeImportSinkResult> {
  const { importers, binding, fills = [] } = input;
  const result = await applyPages(input);
  const { drop, declared } = result.waits;
  if (drop.length) await importers.dropPageFills?.([...new Set(drop)]);
  if (declared.length) {
    await importers.declarePageFills!({
      ...knowledgeImportBodyQueue(binding.id),
      pages: declared.map(page => ({ ...page, token: randomUUID() })),
    });
  }
  if (!fills.length) return result;
  // The page ops may have made the binding's folder.
  const current = (await importers.getBinding(binding.id)) ?? binding;
  const filled = await applyPageOps({ ...input, binding: current, ops: [], settle: undefined, fills }, false);
  if (filled.waits.drop.length) await importers.dropPageFills?.(filled.waits.drop);
  result.refused.push(...filled.refused);
  result.accepted.push(...filled.accepted);
  result.changes.push(...filled.changes);
  result.embeds.push(...filled.embeds);
  result.applied ||= filled.applied;
  result.bodies = filled.bodies;
  if (filled.fallback) result.fallback ??= filled.fallback;
  return result;
}

async function applyPages({ fills: _fills, ...input }: PageOpsInput): Promise<KnowledgeImportSinkResult> {
  const ops = order(input.ops);
  if (!ops.some(op => op.op !== 'remove')) return applyPageOps({ ...input, ops }, false);
  if (input.binding.anchorPageId) {
    try {
      return await applyPageOps({ ...input, ops }, false);
    } catch (error) {
      if (!(error instanceof StaleAnchor)) throw error;
    }
  }
  // Target creation and stale-anchor recovery are speculative until at least one item is accepted.
  try {
    return await input.storage.transaction(tx =>
      applyPageOps({ ...input, ops, storage: tx, importers: tx.importers! }, true),
    );
  } catch (error) {
    if (!(error instanceof RefusedFlush)) throw error;
    // The savepoint also rolled back independent removals. Apply those without creating a target.
    const removals = ops.filter(op => op.op === 'remove');
    if (!removals.length) return error.result;
    const removed = await applyPageOps({ ...input, ops: removals }, false);
    const ids = new Set(removals.map(op => op.sourceId));
    removed.refused.unshift(...error.result.refused.filter(item => !ids.has(item.sourceId)));
    if (error.result.pathsUnsupported) removed.pathsUnsupported = true;
    return removed;
  }
}

async function applyPageOps(input: PageOpsInput, speculative: boolean): Promise<KnowledgeImportSinkResult> {
  const { binding, scope, provenance } = input;
  // The flush's stores. A batched flush swaps in its working copy while it decides (overlay.ts).
  let { storage, importers } = input;
  const keepsTime = !!input.storage.sequences;
  let overlay: ImportOverlay | null = null;
  // Linking pages this flush may still re-resolve (MAX_KNOWLEDGE_LINK_REPAIR_SOURCES): batched link
  // repairs and the settle slice share it, and what's past it waits for the next flush's slice.
  let linkBudget = MAX_KNOWLEDGE_LINK_REPAIR_SOURCES;
  // How many linking pages wait for later slices, once this flush deferred some; 0 until then.
  let linksDeferred = 0;
  // What timeline items linking this flush's pages are looked up by, left to the settle slice.
  let itemTargets: KnowledgeItemLinkTargets = { refs: [], toPageIds: [] };
  /**
   * Link-index work for a written page: a sync of its body links, then maybe a refresh of the links to
   * it. Run now, or after the batched write in one repair when deciding over the working copy.
   */
  const links = async (
    sync: KnowledgePage | null,
    refresh?: { pages: KnowledgePage[]; withDescendants?: boolean; formerNames?: string[] },
  ) => {
    if (overlay) {
      if (sync) overlay.deferLinks({ sync });
      for (const page of refresh?.pages ?? []) {
        overlay.deferLinks({
          refresh: page,
          withDescendants: !!refresh!.withDescendants,
          formerNames: refresh!.formerNames,
        });
      }
      return;
    }
    await syncLinks(async () => {
      if (sync) await syncKnowledgePageBodyLinks(storage, sync);
      if (!refresh) return;
      try {
        await refreshKnowledgeLinksTo(storage, refresh.pages, {
          withDescendants: refresh.withDescendants,
          formerNames: refresh.formerNames,
        });
      } catch (error) {
        // Items past the refresh's one chunk wait for the settle slice, as in a batched flush.
        if (error instanceof KnowledgeLinkRefreshIncompleteError && error.items) {
          itemTargets = mergeKnowledgeItemLinkTargets(itemTargets, error.items);
        }
        throw error;
      }
    });
  };
  const target = parseKnowledgeImportTarget(binding.target);
  const result: KnowledgeImportSinkResult = {
    counts: { created: 0, updated: 0, unchanged: 0, moved: 0, removed: 0, stubbed: 0, merged: 0 },
    refused: [],
    accepted: [],
    changes: [],
    embeds: [],
    applied: false,
    waits: { drop: [], declared: [] },
  };
  // Ops that can never land are refused before anything is read, so both save paths skip them.
  const rekey = !!storage.getCapabilities().supportsPageRekey;
  const unstorable = unstorableFieldFinder(storage);
  let ops = input.ops.filter(op => {
    const sourceId = op.op === 'remove' ? op.sourceId : op.item.sourceId;
    // Pages keep these three as escaped JSON text, which holds any string.
    const lost = op.op === 'remove' ? unstorable({ sourceId }) : unstorable(op.item, ['properties', 'schema', 'type']);
    if (lost) {
      // Nothing could be saved under such an ID, so its removal is done.
      if (op.op === 'remove') result.accepted.push({ sourceId, removed: true });
      else result.refused.push({ sourceId, reason: 'invalid', field: lost });
      return false;
    }
    // The anchor sits at least one level below the scope; the depth under where it is now is checked
    // once it is read.
    const message =
      op.op === 'remove' ? null : knowledgeImportItemProblem(op.item, 1, knowledgeLimits(storage).pageDepth);
    const problem = op.op === 'remove' ? sourceId.startsWith(KNOWLEDGE_IMPORT_PATH_STUB_PREFIX) : !!message;
    // Placing by path or key needs a store that can change a page's key when its path changes.
    const unplaceable = op.op !== 'remove' && (op.item.path !== undefined || op.item.key !== undefined) && !rekey;
    if (!problem && !unplaceable) return true;
    if (!problem) result.pathsUnsupported = true;
    const field =
      op.op === 'remove' ? 'sourceId' : message ? problemField(message) : op.item.path !== undefined ? 'path' : 'key';
    result.refused.push({ sourceId, reason: 'invalid', ...(field ? { field } : {}) });
    return false;
  });
  // Core sends a batch page records only when the store says it saves them.
  const batchedRecords = !!input.storage.getCapabilities().supportsBatchedPageRecords;
  const validateRecord = async (
    item: Partial<Exclude<KnowledgeImporterPageOp, { op: 'remove' }>['item']>,
    current?: KnowledgePage,
    parent?: KnowledgePage,
    rewrite = false,
  ) => {
    if (!hasPageFacts(item) && !(current && hasPageFacts(current)) && !parent?.requireStrictPages) return;
    if (storage !== input.storage && !batchedRecords) throw new KnowledgeImportBatchUnsupportedError('structured page');
    try {
      return await pageRecord(
        storage,
        input.schemas,
        { ...item, rewrite },
        {
          importer: true,
          current,
          parent,
          expectedVersion: current?.version,
          definitions: input.definitions,
        },
      );
    } catch (error) {
      if (
        !(
          error instanceof PageRecordInvalidError ||
          error instanceof KnowledgeSequenceItemInvalidError ||
          error instanceof KnowledgeSequenceSchemaInvalidError ||
          error instanceof KnowledgeSchemaRequiredError
        )
      )
        throw error;
      if (rewrite && error instanceof KnowledgeSequenceItemPropertiesError) {
        throw new KnowledgeImportRefusalError('invalid', error.invalidType ? 'type' : `properties.${error.key}`);
      }
      throw new KnowledgeImportRefusalError(
        'invalid',
        rewrite && error instanceof PageRecordInvalidError ? error.field : undefined,
      );
    }
  };
  const preserve = (current: KnowledgePage, parent?: KnowledgePage) => validateRecord({}, current, parent);
  // An empty flush only settles: linking pages waiting for their links, then, once the anchor
  // exists, pages waiting to move under a parent.
  if (ops.length === 0 && !input.settle && !input.fills) return result;

  // The page's key path from its scope, or null when its chain is broken.
  const keyPath = async (
    page: KnowledgePage,
  ): Promise<{ keys: string[]; ids: string[]; versions: number[] } | null> => {
    const keys: string[] = [];
    const ids: string[] = [];
    const versions: number[] = [];
    if (page.isScope) return page.id === scope.id ? { keys, ids, versions } : null;
    const parents = page.parentId ? await storage.getPageParents({ parentId: page.parentId, read: 'all' }) : [];
    for (const at of [page, ...parents]) {
      if (at.isScope) return at.id === scope.id ? { keys, ids, versions } : null;
      if (!live(at) || at.key === undefined) return null;
      keys.unshift(at.key);
      ids.unshift(at.id);
      versions.unshift(at.version);
    }
    return null;
  };
  const sameKeys = (a: string[], b: string[]) => a.length === b.length && a.every((key, i) => key === b[i]);

  /**
   * Marks another binding's pages that link to `targets` for repair, and has its next settle slice
   * start the pass over: they may sort before its saved cursor.
   */
  const queueRepairs = async (bindingId: string, targets: string[]) => {
    await importers.markLinkingNodesUnsettled(bindingId, targets);
    if (bindingId !== binding.id) {
      await importers.setState(bindingId, { [KNOWLEDGE_IMPORT_SETTLE_RESTART_KEY]: randomUUID() });
    }
  };

  /**
   * Stops another binding tracking a page as its item, so this one can take it over: its node is
   * dropped and that binding's links to it are marked for repair. Says whether it was an item. A
   * page that is another binding's folder stays its folder: folders are shared, so taking one over
   * never stops that binding writing or removing under it.
   */
  /** What the op being applied does to pages waiting for their text; kept only once the op lands. */
  let waits: KnowledgeImportSinkResult['waits'] = { drop: [], declared: [] };
  const release = async (pageId: string) => {
    const node = await importers.getNodeByPage(pageId);
    if (!node) return false;
    await queueRepairs(node.bindingId, [node.sourceId]);
    await importers.deleteNode(node.bindingId, node.sourceId);
    waits.drop.push(pageId);
    return true;
  };

  // The anchor: pinned by id. A person may move it, and the binding keeps writing under it where
  // they put it. Gone (deleted, or moved into another scope), it is made again at the configured path
  // by the next flush that writes. Removals don't need it: they find their pages through the nodes.
  let anchorChanged = false;
  const anchor = await (async (): Promise<
    { page: KnowledgePage; keys: string[] } | KnowledgeImportRefusalReason | null
  > => {
    if (binding.anchorPageId) {
      const page = await storage.getPage({ id: binding.anchorPageId, read: 'all' });
      const path = live(page) ? await keyPath(page) : null;
      // Where no other writer runs beside this transaction, the page and its chain can't change.
      if (page && path && storage.getCapabilities().serializedWriteTransactions) return { page, keys: path.keys };
      if (page && path) {
        // Locked at the versions read, the page and its chain stand: a move, rename or delete of any
        // of them bumps its version, and a page gone since the read is missing from the lock.
        const read = new Map(path.ids.map((id, i) => [id, path.versions[i]]));
        // A store whose lock returns no versions (its older contract) gets the read again.
        const locked = await storage.lockPages(path.ids);
        if (
          Array.isArray(locked) &&
          locked.length === read.size &&
          locked.every(row => read.get(row.id) === row.version)
        ) {
          return { page, keys: path.keys };
        }
        const fresh = await storage.getPage({ id: page.id, read: 'all' });
        const freshPath = live(fresh) ? await keyPath(fresh) : null;
        if (fresh && freshPath) return { page: fresh, keys: freshPath.keys };
      }
      // Retry under the anchor-creation savepoint before changing the binding.
      if (!speculative && input.ops.some(op => op.op !== 'remove')) throw new StaleAnchor();
      anchorChanged = speculative;
      if (
        !(await importers.setBindingAnchor({ bindingId: binding.id, expected: binding.anchorPageId, pageId: null }))
      ) {
        throw new KnowledgeImportRefusalError('conflict');
      }
    }
    if (ops.every(op => op.op === 'remove')) return null;
    // The speculative transaction covers both creation and the resulting writes.
    anchorChanged = true;
    const tx = storage;
    await tx.lockStructure();
    // The pages that already exist along the configured path, from the scope down.
    const chain = async () => {
      const pages: KnowledgePage[] = [];
      for (let depth = 1; depth <= target.path.length; depth++) {
        const page = await tx.getPageByPath({ scopeId: scope.id, path: target.path.slice(0, depth), read: 'all' });
        if (!page) break;
        pages.push(page);
      }
      return pages;
    };
    // Lock the scope and that chain, then read it again: a container moved, renamed or removed
    // while we waited changes the chain, and we start over from a fresh read. Once it reads the
    // same under lock, nothing can be added under, moved or removed from it until commit.
    for (let round = 0; round < 3; round++) {
      const before = await chain();
      await tx.lockPages([scope.id, ...before.map(page => page.id)]);
      const locked = await chain();
      if (locked.length !== before.length || locked.some((page, i) => page.id !== before[i]!.id)) continue;
      let parent: KnowledgePage = locked.at(-1) ?? scope;
      // A page already at the target, whoever wrote it, becomes the binding's folder too, its
      // body and children kept. It stays whatever it was to other bindings: their folder, or an
      // item they keep updating.
      // One of this binding's own items left there by a rebind stops being an item: a page can't
      // be both the folder and an item under it.
      if (locked.length === target.path.length) {
        const own = await importers.getNodeByPage(parent.id);
        if (own?.bindingId === binding.id) {
          await importers.deleteNode(binding.id, own.sourceId);
          result.waits.drop.push(own.pageId);
        }
      }
      // Containers along the way are ordinary pages; only the last key is the binding's own.
      for (let depth = locked.length + 1; depth <= target.path.length; depth++) {
        const key = target.path[depth - 1]!;
        if (parent.requireStrictPages || knowledgePageKeySeparatorProblem(key))
          throw new KnowledgeImportRefusalError('invalid');
        parent = await tx.createPage({ parentId: parent.id, key, name: key, provenance });
        result.embeds.push({ kind: 'index', pageId: parent.id });
      }
      if (!(await importers.setBindingAnchor({ bindingId: binding.id, expected: null, pageId: parent.id }))) {
        throw new KnowledgeImportRefusalError('conflict');
      }
      result.applied = true;
      return { page: parent, keys: target.path };
    }
    throw new KnowledgeImportRefusalError('conflict');
  })().catch(error => {
    const reason = refusalFor(error);
    if (!reason) throw error;
    return reason;
  });

  if (typeof anchor === 'string') {
    for (const op of ops)
      result.refused.push({ sourceId: op.op === 'remove' ? op.sourceId : op.item.sourceId, reason: anchor });
    if (anchorChanged) throw new RefusedFlush(result);
    return result;
  }
  const anchorPage = anchor?.page ?? null;
  const anchorPath = anchor?.keys ?? [];
  // A path counts from where the anchor is now: a person may have moved it nearer the scope or
  // further down.
  ops = ops.filter(op => {
    if (op.op === 'remove' || !op.item.path) return true;
    if (anchorPath.length + op.item.path.length <= knowledgeLimits(storage).pageDepth) return true;
    result.refused.push({ sourceId: op.item.sourceId, reason: 'invalid', field: 'path' });
    return false;
  });

  /**
   * A page this binding owns, checked after locking: live, in the target's scope, mapped back to the
   * node. A person may have moved it out of the anchor, under anyone's pages: it is still the
   * binding's and is updated where they put it (`outside`).
   */
  const owned = async (
    pageId: string,
    sourceId?: string,
  ): Promise<{ page: KnowledgePage; keys: string[]; outside: boolean }> => {
    const read = async () => {
      const page = await storage.getPage({ id: pageId, read: 'all' });
      const path = live(page) ? await keyPath(page) : null;
      return page && path ? { page, path } : null;
    };
    const before = await read();
    if (!before) throw new KnowledgeImportRefusalError('conflict');
    await storage.lockPages(before.path.ids);
    const after = await read();
    if (!after) throw new KnowledgeImportRefusalError('conflict');
    const outside =
      !anchor ||
      !(sameKeys(after.path.keys.slice(0, anchorPath.length), anchorPath) && after.path.ids.includes(anchor.page.id));
    if (after.page.id !== anchor?.page.id) {
      const node = await importers.getNodeByPage(after.page.id);
      if (!node || node.bindingId !== binding.id || (sourceId !== undefined && node.sourceId !== sourceId)) {
        throw new KnowledgeImportRefusalError('conflict');
      }
    }
    return { page: after.page, keys: after.path.keys, outside };
  };

  const nodeOf = async (sourceId: string | null | undefined) =>
    sourceId ? importers.getNode(binding.id, sourceId) : null;

  // Someone deleted the node's page by hand, or moved it into another scope. The source is still the
  // source of truth, so the item is written again as if new at its configured path; a page in another
  // scope stays there as an ordinary page. A page merged into another is not gone but `merged`: its
  // content lives on in the page it was merged into, so the binding keeps the node and leaves both
  // pages alone. Its later upserts are skipped and counted, its removal does nothing, an existing
  // child stays where the merge put it, and a new child is placed as if it were missing.
  const stateOf = async (node: KnowledgeImporterNodeRecord): Promise<'live' | 'gone' | 'merged'> => {
    const page = await storage.getPage({ id: node.pageId, read: 'all' });
    if (page?.mergedInto) return 'merged';
    return !page || !!page.deletedAt || page.scopeId !== scope.id ? 'gone' : 'live';
  };
  /**
   * Drops the node of a page that is gone, so its item is written again as new. Pages that linked to
   * it still name its old path: this binding's linking items are marked unsettled so a settle slice
   * renders their links section from wherever the item lands, and Knowledge's own link index is
   * refreshed for the old page's refs. Keep that refresh: the sink's own removal does the same, and
   * a page deleted without going through `removePage` would otherwise leave stale index rows.
   */
  /** A page's live kept-body notes, oldest first. */
  const keptBodyNotes = async (pageId: string) => {
    const kept = [];
    let cursor: string | undefined;
    do {
      const out = await storage.listNotes({ pageId, read: 'all', ...(cursor ? { cursor } : {}) });
      kept.push(...out.notes.filter(note => isKeptBodyNote(pageId, note)));
      cursor = out.nextCursor;
    } while (cursor);
    return kept;
  };
  /**
   * Saves the body a page has as it is taken over, in place of any earlier takeover's. An empty body
   * keeps no note, so a removal stubs the page rather than bringing back a body a person cleared.
   * A body too long for a note can't be given back, so the item is refused and the page is left as it is.
   */
  const keepBody = async (pageId: string, body: string) => {
    for (const earlier of await keptBodyNotes(pageId)) {
      await storage.removeNote({ id: earlier.id, deletedBy: provenance.author, provenance });
    }
    if (!body) return;
    try {
      await storage.addNote({
        id: `${originalBodyNotePrefix(pageId)}:${randomUUID()}`,
        pageId,
        text: ORIGINAL_BODY_NOTE + body,
        stampScopeIds: [scope.id],
        mentions: [],
        provenance,
      });
    } catch (error) {
      if ((error as Error).name !== 'KnowledgeTokenBoundError') throw error;
      throw new KnowledgeImportRefusalError('occupied', 'body');
    }
  };
  /**
   * Whether only this binding wrote what the page holds now: it created the page and nobody else has
   * edited it, or nobody else has since `kept`, the page's kept-body note, was written. The page's
   * last writer doesn't tell: a rename by the importer can follow a person's edit. A page with
   * missing history doesn't count. Call it with the page locked. It reads the store itself, as a
   * batched save's working copy adds only this binding's own writes.
   */
  const writtenOnlyHere = async (page: KnowledgePage, kept: string | undefined) => {
    const { author } = provenance;
    if (!kept && page.createdBy.author !== author) return false;
    const gathered = overlay?.writtenOnly(page.id);
    if (gathered !== undefined) return gathered;
    const store = input.storage;
    if (store.getPagesWrittenOnlyBy) {
      const noteIds = kept ? [kept] : [];
      return (await store.getPagesWrittenOnlyBy({ pageIds: [page.id], noteIds, author })).length > 0;
    }
    const ascending = store.getCapabilities().supportsActivityAscending;
    const events = [];
    let cursor: string | undefined;
    do {
      const out = await store.listPageActivity({
        pageId: page.id,
        read: 'all',
        limit: MAX_KNOWLEDGE_PAGE_LIST_LIMIT,
        ...(ascending ? { order: 'asc' as const } : {}),
        ...(cursor ? { cursor } : {}),
      });
      events.push(...out.events);
      cursor = out.nextCursor;
    } while (cursor);
    if (!ascending) events.reverse();
    let only = false;
    // Someone else removing a kept-body note counts as an edit: removal may have put that text back
    // on the page, and then only the note showed it wasn't this binding's.
    for (const event of events) {
      if (event.action === 'page-created') only = event.provenance.author === author;
      else if (event.action === 'note-added' && event.noteId === kept) only = true;
      else if (
        event.provenance.author !== author &&
        (event.action === 'page-updated' ||
          (event.action === 'note-removed' && event.noteId?.startsWith(ORIGINAL_BODY_NOTE_ID)))
      )
        only = false;
    }
    return only;
  };

  const forget = async (node: KnowledgeImporterNodeRecord) => {
    const old = await storage.getPage({ id: node.pageId, read: 'all' });
    await importers.markLinkingNodesUnsettled(binding.id, [node.sourceId]);
    await importers.deleteNode(binding.id, node.sourceId);
    waits.drop.push(node.pageId);
    if (old) await links(null, { pages: [old] });
  };
  const liveNodeOf = async (sourceId: string | null | undefined) => {
    const node = await nodeOf(sourceId);
    return node && (await stateOf(node)) === 'live' ? node : null;
  };

  const ref = (keys: string[]) => `${target.scope}#${keys.join('/')}`;

  /** The folders an op's path made, counted as created once the op lands. */
  let madeFolders: { sourceId: string; page: KnowledgePage; keys: string[] }[] = [];
  /**
   * The page a path item goes under: the anchor, then each segment but the last. A live page at a
   * segment is used as it is, whoever wrote it; a missing one (a merged page reads as missing, as a
   * merged parent does for a new child) becomes an empty folder this binding owns, keyed
   * `~path:<keys>`, that the item sending that path takes over. Returns the node the item is under,
   * when it is this binding's.
   */
  const pathFolders = async (path: string[]) => {
    let at = anchor!;
    let parentSourceId: string | null = null;
    // Only the deepest folder found before a made one, or before the item, gives a parent source: its
    // holder is read then, not each folder's on the way.
    let holderOf: KnowledgePage | null = null;
    const readHolder = async () => {
      if (!holderOf) return;
      const holder = await importers.getNodeByPage(holderOf.id);
      parentSourceId = holder?.bindingId === binding.id ? holder.sourceId : null;
      holderOf = null;
    };
    at = await ensureKnowledgePagePath(storage, {
      scopeId: scope.id,
      from: at,
      segments: path.slice(0, -1),
      read: 'all',
      changed: () => new KnowledgeImportRefusalError('conflict'),
      found: page => {
        holderOf = page;
      },
      create: async (parent, key, segment, keys) => {
        if (parent.requireStrictPages) throw new KnowledgeImportRefusalError('invalid');
        if (knowledgePageKeySeparatorProblem(key)) throw new KnowledgeImportRefusalError('invalid');
        await readHolder();
        const sourceId = KNOWLEDGE_IMPORT_PATH_STUB_PREFIX + keys.slice(anchor!.keys.length).join('/');
        const page = await storage.createPage({ parentId: parent.id, key, name: segment, body: '', provenance });
        await importers.saveNode({
          bindingId: binding.id,
          sourceId,
          pageId: page.id,
          kind: null,
          parentSourceId,
          aliases: [],
          unresolvedLinks: [],
          links: [],
          linkSection: null,
          template: null,
          stub: false,
          adopted: false,
          unsettled: false,
        });
        await links(page, { pages: [page] });
        madeFolders.push({ sourceId, page, keys });
        parentSourceId = sourceId;
        return page;
      },
    });
    await readHolder();
    return { destination: at, parentSourceId };
  };

  // A link's line, or null while its target has no live page. A newline in the rel or the target's
  // key path would split the line so the section no longer reads as one, so that link waits too.
  const linkLine = async (
    link: KnowledgeImporterNodeLink,
    node: KnowledgeImporterNodeRecord | undefined,
  ): Promise<{ line: string; ref: string } | null> => {
    const page = node ? await storage.getPage({ id: node.pageId, read: 'all' }) : null;
    const path = live(page) ? await keyPath(page) : null;
    if (!path) return null;
    // A key saved with "|" before it was refused is escaped, so the link doesn't read it as a label.
    const target = `[[${ref(path.keys).replace(/\|/g, '\\|')}]]`;
    const line = `- ${link.rel ? `${link.rel}: ` : ''}${target}`;
    return line.includes('\n') ? null : { line, ref: target };
  };
  // The links section for where the links' targets are now, the links still waiting on one, and,
  // for a body with link markers, its text with each marker's link in place.
  const renderLinks = async (links: KnowledgeImporterNodeLink[], template: string | null = null) => {
    const lines: string[] = [];
    const unresolved: string[] = [];
    // Where the targets are, in one read before the pages and one after: another binding's flush
    // can take a target over and commit while this renders, and its node is then gone. A link
    // whose node did not survive to the second read waits, as it would have had it been read
    // last. A store without getNodes (it predates it) reads one getNode per target.
    const getNodes = async (sourceIds: string[]): Promise<KnowledgeImporterNodeRecord[]> => {
      if (!sourceIds.length) return [];
      if (importers.getNodes) return importers.getNodes(binding.id, sourceIds);
      const nodes: KnowledgeImporterNodeRecord[] = [];
      for (const sourceId of new Set(sourceIds)) {
        const node = await importers.getNode(binding.id, sourceId);
        if (node) nodes.push(node);
      }
      return nodes;
    };
    const read = async (sourceIds: string[]) => new Map((await getNodes(sourceIds)).map(node => [node.sourceId, node]));
    const before = await read(links.map(link => link.sourceId));
    const rendered: {
      link: KnowledgeImporterNodeLink;
      line: { line: string; ref: string } | null;
      pageId?: string;
    }[] = [];
    for (const link of links) {
      const node = before.get(link.sourceId);
      rendered.push({ link, line: await linkLine(link, node), pageId: node?.pageId });
    }
    const after = await read(rendered.filter(each => each.line).map(each => each.link.sourceId));
    const linked = new Set(links.map(link => link.sourceId));
    const inline = new Set(
      template === null ? [] : [...template.matchAll(LINK_MARKER)].map(m => m[2]!).filter(id => linked.has(id)),
    );
    const refs = new Map<string, string>();
    for (const { link, line, pageId } of rendered) {
      if (line && after.get(link.sourceId)?.pageId === pageId) {
        if (inline.has(link.sourceId)) refs.set(link.sourceId, line.ref);
        else lines.push(line.line);
      } else unresolved.push(encodeLink(link));
    }
    // A marker naming no link is left out; one whose item has no page yet is too, with its space.
    const text =
      template === null
        ? null
        : template.replace(LINK_MARKER, (_, space: string, sourceId: string) =>
            !inline.has(sourceId) ? space : refs.has(sourceId) ? `${space}${refs.get(sourceId)}` : '',
          );
    return { section: linkSection(lines), unresolved, text };
  };
  /**
   * `section` is what the sink wrote at the body's end and checks before rewriting it: the links
   * section, or the whole body for one with link markers, whose text changes with its targets too.
   */
  type Rendered = {
    body: string;
    links: KnowledgeImporterNodeLink[];
    section: string | null;
    unresolved: string[];
    template: string | null;
  };
  const renderBody = async (item: KnowledgeImportItem): Promise<Rendered> => {
    const links = (item.links ?? []).map(link => ({ sourceId: link.sourceId, rel: link.rel ?? null }));
    const own = item.body.trim();
    const template = own.search(LINK_MARKER_DELIMITERS) >= 0 ? own : null;
    const { section, unresolved, text } = await renderLinks(links, template);
    const body = withSection(text ?? own, section);
    return { body, links, section: template === null ? section : body, unresolved, template };
  };
  /**
   * Writes a node's links section again from where its targets are now. Only the section the sink
   * wrote is replaced; the source's text before it stays byte for byte. A body with link markers is
   * written whole again from its template, and left as it is when the store didn't keep the
   * template. A page edited past what the sink wrote is left as it is,
   * with nothing left waiting, until the source sends it again.
   */
  const relink = async (
    node: KnowledgeImporterNodeRecord,
    current: KnowledgePage,
  ): Promise<{ page: KnowledgePage; changed: boolean; section: string | null; unresolved: string[] }> => {
    const template = node.template;
    const own = ownText(current.body ?? '', node.linkSection);
    // A whole body written from a template the store didn't keep: it can't be written again.
    const lost = template === null && node.linkSection !== null && !isLinkSection(node.linkSection);
    if (own === null || lost || (template !== null && own !== '')) {
      return { page: current, changed: false, section: node.linkSection, unresolved: [] };
    }
    const { section, unresolved, text } = await renderLinks(node.links, template);
    const body = withSection(text ?? own, section);
    const written = template === null ? section : body;
    if (body === (current.body ?? '')) return { page: current, changed: false, section: written, unresolved };
    const page = await storage.updatePage({
      record: await preserve(current),
      id: current.id,
      expectedVersion: current.version,
      body,
      provenance,
    });
    await links(page);
    return { page, changed: true, section: written, unresolved };
  };
  // Away from its source parent: that parent hasn't arrived, or the page isn't under it yet.
  // A page a person moved out of the target is where they want it, not misplaced.
  const misplacedAt = async (node: KnowledgeImporterNodeRecord, page: KnowledgePage, outside: boolean) => {
    if (!node.parentSourceId || outside) return false;
    const parent = await nodeOf(node.parentSourceId);
    return !parent || page.parentId !== parent.pageId;
  };

  type Relinked = { sourceId: string; page: KnowledgePage; keys: string[] };
  /**
   * Moves an owned page, `self`'s, under `parentId`, then rewrites the links sections of this
   * binding's pages that link to it or to an imported page in its subtree. Generated links are
   * paths, so without this a linking page that isn't sent again would keep pointing at where they
   * were. Other bindings' pages can move with the subtree too: their linking pages are marked
   * unsettled, one statement per binding, and each binding's next settle slice rewrites them. Of
   * this binding's, all are marked unsettled in one statement; up to
   * {@link MAX_KNOWLEDGE_LINK_REFRESH_SOURCES} are rewritten here and the rest by the settle slices
   * that follow. `self` is left to the caller, which writes its body anyway. Returns the moved page
   * and the pages it rewrote; the caller counts them once its op lands.
   */
  // Set once a move leaves linking pages for settle to repair: they may sort before the settle
  // cursor, so a pass that reaches the end then starts again from the first unsettled node.
  let deferredLinkers = false;
  const moveOwned = async (
    self: string,
    page: KnowledgePage,
    parent: { page: KnowledgePage; keys: string[] },
    key?: string,
  ): Promise<{ page: KnowledgePage; keys: string[]; relinked: Relinked[] }> => {
    const targets: string[] = [];
    const othersTargets = new Map<string, string[]>();
    // Locked first, so the subtree read here is the one `movePage` carries.
    await storage.lockSubtree(page.id);
    for (const p of await knowledgeSubtree(storage, page)) {
      const node = await importers.getNodeByPage(p.id);
      if (!node) continue;
      if (node.bindingId === binding.id) targets.push(node.sourceId);
      else othersTargets.set(node.bindingId, [...(othersTargets.get(node.bindingId) ?? []), node.sourceId]);
    }
    const moved = await storage.movePage({
      record: await preserve(page, parent.page),
      id: page.id,
      expectedVersion: page.version,
      parentId: parent.page.id,
      ...(key !== undefined && key !== page.key ? { key } : {}),
      provenance,
    });
    if (input.work) input.work.moves++;
    const keys = [...parent.keys, moved.key!];

    const relinked: Relinked[] = [];
    for (const [other, theirs] of othersTargets) await queueRepairs(other, theirs);
    await importers.markLinkingNodesUnsettled(binding.id, targets);
    const linking = await importers.listLinkingNodes(binding.id, targets, {
      limit: MAX_KNOWLEDGE_LINK_REFRESH_SOURCES + 1,
    });
    if (linking.next || linking.items.filter(id => id !== self).length > MAX_KNOWLEDGE_LINK_REFRESH_SOURCES) {
      deferredLinkers = true;
    }
    for (const sourceId of linking.items.filter(id => id !== self).slice(0, MAX_KNOWLEDGE_LINK_REFRESH_SOURCES)) {
      if (input.work) input.work.linkingVisits++;
      const node = await importers.getNode(binding.id, sourceId);
      if (!node) continue;
      let current: Awaited<ReturnType<typeof owned>>;
      try {
        current = await owned(node.pageId, sourceId);
      } catch (error) {
        // It stays unsettled; a settle slice tries it again.
        if (!refusalFor(error)) throw error;
        deferredLinkers = true;
        continue;
      }
      const out = await relink(node, current.page);
      await importers.saveNode({
        ...node,
        bodyHash: rehashed(node, current.page, out.page),
        linkSection: out.section,
        unresolvedLinks: out.unresolved,
        unsettled: (await misplacedAt(node, out.page, current.outside)) || out.unresolved.length > 0,
      });
      if (out.changed) relinked.push({ sourceId, page: out.page, keys: current.keys });
    }
    return { page: moved, keys, relinked };
  };
  const recordRelinked = (relinked: Relinked[], embeds: KnowledgeImportEmbedJob[]) => {
    for (const { sourceId, page, keys } of relinked) {
      result.applied = true;
      result.counts.updated++;
      embeds.push({ kind: 'index', pageId: page.id });
      result.changes.push({ sourceId, pageId: page.id, change: 'updated', title: page.name, path: ref(keys) });
    }
  };

  /**
   * Frees `key` under `destination` for a path item's own page to move onto. A folder of this binding's
   * that holds the path is absorbed: its children move under the item's page in order, their nodes
   * point at the item, a body a person wrote in it is kept in a note on the item's page, and the empty
   * folder goes. A folder someone left notes on, or whose body would replace a body the item's page
   * already keeps, is not absorbed: the item is refused `occupied`, as for any other page at the path.
   * An item inside the folder, sent at the folder's path, leaves it first under a key no item uses, so
   * it never moves under itself; the move after this one gives it the folder's key. Returns whether it
   * kept a body (the item then holds a person's text, so its removal gives that back) and the item's
   * page as it is now.
   */
  const absorbAt = async (
    self: string,
    destination: { page: KnowledgePage; keys: string[] },
    key: string,
    page: KnowledgePage,
  ) => {
    const held = await storage.getPageByPath({ scopeId: scope.id, path: [...destination.keys, key], read: 'all' });
    if (!held || held.id === page.id) return { kept: false, page };
    await storage.lockPages([held.id]);
    const stub = await storage.getPage({ id: held.id, read: 'all' });
    if (!live(stub) || stub.parentId !== destination.page.id || stub.key !== key) {
      throw new KnowledgeImportRefusalError('occupied');
    }
    const holder = await importers.getNodeByPage(stub.id);
    if (holder?.bindingId !== binding.id || !holder.sourceId.startsWith(KNOWLEDGE_IMPORT_PATH_STUB_PREFIX)) {
      throw new KnowledgeImportRefusalError('occupied');
    }
    if (hasPageFacts(stub) || (await storage.listNotes({ pageId: stub.id, read: 'all', limit: 1 })).notes.length > 0) {
      throw new KnowledgeImportRefusalError('occupied');
    }
    if (stub.body && (await keptBodyNotes(page.id)).length > 0) throw new KnowledgeImportRefusalError('occupied');
    const children: KnowledgePage[] = [];
    let cursor: string | undefined;
    do {
      const out = await storage.listChildPages({ parentId: stub.id, read: 'all', ...(cursor ? { cursor } : {}) });
      children.push(...out.pages);
      cursor = out.nextCursor;
    } while (cursor);
    let inside = page.parentId;
    while (inside && inside !== stub.id)
      inside = (await storage.getPage({ id: inside, read: 'all' }))?.parentId ?? null;
    if (inside) {
      await storage.lockSubtree(page.id);
      page = await storage.movePage({
        record: await preserve(page, destination.page),
        id: page.id,
        expectedVersion: page.version,
        parentId: destination.page.id,
        key: `~absorbing-${randomUUID()}`,
        provenance,
      });
      if (input.work) input.work.moves++;
    }
    // The children end at the same paths once the item's page is at the folder's, so their links stand.
    for (const child of children.filter(child => child.id !== page.id)) {
      await storage.lockSubtree(child.id);
      await storage.movePage({
        record: await preserve(child, page),
        id: child.id,
        expectedVersion: child.version,
        parentId: page.id,
        provenance,
      });
      if (input.work) input.work.moves++;
      const node = await importers.getNodeByPage(child.id);
      if (node?.bindingId === binding.id && node.parentSourceId === holder.sourceId) {
        await importers.saveNode({ ...node, parentSourceId: self });
      }
    }
    if (stub.body) await keepBody(page.id, stub.body);
    const emptied = await storage.getPage({ id: stub.id, read: 'all' });
    await storage.deletePage({ id: stub.id, expectedVersion: emptied!.version, deletedBy: provenance.author });
    await importers.deleteNode(binding.id, holder.sourceId);
    return { kept: !!stub.body, page };
  };

  const write = async (
    item: KnowledgeImportDeclaration & Partial<Pick<KnowledgeImportItem, 'body' | 'description' | 'links' | 'aliases'>>,
    hasBody: boolean,
  ) => {
    let existing = await importers.getNode(binding.id, item.sourceId);
    const state = existing ? await stateOf(existing) : null;
    if (state === 'merged') return null;
    if (existing && state === 'gone') {
      await forget(existing);
      existing = null;
    }
    // Where it goes: its parent's page, else its holding item's page, else the anchor. Placed
    // anywhere but under its parent, it waits for a settle slice to move it there.
    const original = existing ? (await owned(existing.pageId, item.sourceId)).page : undefined;
    const rewrite =
      !!original?.schemaBinding &&
      !!item.rewriteFrom?.some(
        pair => pair.revision === (original.schemaBinding?.revision ?? null) && pair.type === (original.type ?? null),
      );
    const validate = (current?: KnowledgePage, parent?: KnowledgePage) =>
      validateRecord(item, current, parent, rewrite);
    const awaits = !hasBody && !!input.awaiting?.has(item.sourceId);
    let revived = false;
    if (item.path) await validate(original);
    const parentRecord = await nodeOf(item.parent);
    const parentState = parentRecord ? await stateOf(parentRecord) : null;
    const sourceParent = parentState === 'live' ? parentRecord : null;
    // A child that already exists stays where the merge of its parent put it, and no child waits
    // for a merged parent: it never comes back.
    const parentMerged = parentState === 'merged';
    const misplaced = !!item.parent && !sourceParent && !parentMerged;
    const parentNode = sourceParent ?? (await liveNodeOf(item.fallbackParent));
    // A flush with writes always has an anchor. A path item goes where its path says, unless a person
    // moved its page out of the target: it stays where they put it.
    let destination = parentNode ? await owned(parentNode.pageId, parentNode.sourceId) : anchor!;
    let key = knowledgeImportKey(item.key ?? item.sourceId);
    let parentSourceId = item.parent ?? null;
    if (item.path) {
      const current = existing ? await owned(existing.pageId, item.sourceId) : null;
      if (current?.outside) {
        key = current.page.key!;
        parentSourceId = existing!.parentSourceId;
      } else {
        ({ destination, parentSourceId } = await pathFolders(item.path));
        key = knowledgeImportKey(item.path.at(-1)!);
      }
    }
    if (existing && destination.page.id === existing.pageId) throw new KnowledgeImportRefusalError('invalid');

    let rendered: (Pick<Rendered, 'links' | 'section' | 'unresolved'> & { body?: string }) | undefined = hasBody
      ? await renderBody(item as KnowledgeImportItem)
      : undefined;
    // An upsert sets the page's time, or clears it when the item has none; a declare keeps it. A store
    // without sequences doesn't keep it, so it is neither written nor compared there.
    const occurredAt =
      hasBody && keepsTime
        ? (item as KnowledgeImportItem).occurredAt !== undefined
          ? parseKnowledgeSequenceTime((item as KnowledgeImportItem).occurredAt!)
          : null
        : undefined;
    // Use the provider code before path escaping. A blank title cannot rename an existing page.
    const pageName = (current?: KnowledgePage) => {
      if (item.title.trim()) return item.title;
      if (current?.name.trim()) return current.name;
      const leaf = item.path?.at(-1);
      if (leaf?.trim()) return leaf;
      if (item.key?.trim()) return item.key;
      return item.sourceId.trim() ? item.sourceId : encodeURIComponent(key);
    };
    let fields = {
      name: pageName(original),
      ...(item.description !== undefined ? { description: fitKnowledgeImportDescription(item.description) } : {}),
      ...(rendered ? { body: rendered.body } : {}),
      ...(occurredAt !== undefined ? { occurredAt } : {}),
    };
    let page: KnowledgePage;
    let change: KnowledgeImporterChangeKind | 'unchanged';
    let moved = false;
    let renamed = false;
    let formerName: string | undefined;
    let relinked: Relinked[] = [];
    let rewrote = false;
    let relinkedFrom: KnowledgePage | undefined;
    let adopted = existing?.adopted ?? false;

    // A page someone else wrote at the item's path is taken over: it keeps its id and children, and
    // the item's fields replace its own. The page's earlier body is kept in a note on the page, and comes
    // back when the source removes the item. A page another binding imported is taken too, and that
    // binding stops tracking it; its next import writes the item again where it belongs. A page only
    // this binding ever wrote is simply tracked again, with nothing to keep. Only the
    // page found at the path is locked; when the path is empty, the unique key on (parent, key)
    // refuses a page created there concurrently.
    const held = existing
      ? null
      : await storage.getPageByPath({ scopeId: scope.id, path: [...destination.keys, key], read: 'all' });
    let record = await validate(original ?? held ?? undefined, destination.page);
    if (held) {
      await storage.lockPages([held.id]);
      const fresh = await storage.getPage({ id: held.id, read: 'all' });
      if (!live(fresh) || fresh.parentId !== destination.page.id || fresh.key !== key) {
        throw new KnowledgeImportRefusalError('occupied');
      }
      const holder = await importers.getNodeByPage(fresh.id);
      // Text filled in later must never replace text already there, so only this binding's own
      // folder, as it was made, is taken over.
      if (awaits) {
        const folder =
          holder?.bindingId === binding.id && holder.sourceId.startsWith(KNOWLEDGE_IMPORT_PATH_STUB_PREFIX);
        if (!folder || fresh.body || fresh.version !== 1) throw new KnowledgeImportRefusalError('occupied');
      }
      fields.name = pageName(fresh);
      renamed = fields.name !== fresh.name;
      if (holder?.bindingId === binding.id) {
        // Another of this binding's items: two sources never share a page. A path or key item
        // reaches this; an item with neither is keyed by its own sourceId, which no other node has.
        if (!holder.sourceId.startsWith(KNOWLEDGE_IMPORT_PATH_STUB_PREFIX)) {
          throw new KnowledgeImportRefusalError('occupied');
        }
        // This binding's folder: the item takes it over in place, with its id, children and position.
        // Its children's nodes point at the item instead. A body a person wrote in it is kept in a
        // note, as for a person's page, and comes back on remove.
        const childIds: string[] = [];
        let cursor: string | undefined;
        do {
          const out = await storage.listChildPages({ parentId: fresh.id, read: 'all', ...(cursor ? { cursor } : {}) });
          childIds.push(...out.pages.map(child => child.id));
          cursor = out.nextCursor;
        } while (cursor);
        const childNodes = importers.getNodesByPages
          ? await importers.getNodesByPages(childIds)
          : (await Promise.all(childIds.map(id => importers.getNodeByPage(id)))).filter(n => !!n);
        await importers.deleteNode(binding.id, holder.sourceId);
        for (const child of childNodes) {
          if (child.bindingId === binding.id && child.parentSourceId === holder.sourceId) {
            await importers.saveNode({ ...child, parentSourceId: item.sourceId });
          }
        }
        if (fresh.body) await keepBody(fresh.id, fresh.body);
        adopted = !!fresh.body;
      } else {
        await release(fresh.id);
        // A note can hold someone's text while the page holds only this binding's: from an earlier
        // takeover, or a folder absorbed. That note stays, and removal gives its text back.
        const kept = holder ? undefined : (await keptBodyNotes(fresh.id)).at(-1)?.id;
        const ours = !holder && (await writtenOnlyHere(fresh, kept));
        adopted = !ours || !!kept;
        // Saved whatever this op sends: a later upsert, not this one, may be what replaces the body.
        if (!holder && !ours) await keepBody(fresh.id, fresh.body ?? '');
      }
      record = await validate(fresh, destination.page);
      page = await storage.updatePage({
        ...(record && { record }),
        id: fresh.id,
        expectedVersion: fresh.version,
        ...fieldsChanging(fields, fresh),
        provenance,
      });
      change = 'updated';
    } else if (!existing) {
      // A key taken from sourceId or the path is checked only for a new page: one saved before keeps
      // it. A title may hold "|"; links to the page go by key.
      if (knowledgePageKeySeparatorProblem(key)) throw new KnowledgeImportRefusalError('invalid');
      const { occurredAt: time, ...created } = fields;
      page = await storage.createPage({
        ...(record && { record }),
        parentId: destination.page.id,
        key,
        ...created,
        ...(time ? { occurredAt: time } : {}),
        body: fields.body ?? '',
        provenance,
      });
      change = 'created';
    } else {
      const current = await owned(existing.pageId, item.sourceId);
      page = current.page;
      // An item sent again after its removal takes the page over again: the body it has now, which
      // someone may have edited since, is the one its next removal gives back.
      if (existing.stub && existing.adopted && !REMOVED_BODIES.has(page.body ?? '')) {
        await keepBody(page.id, page.body ?? '');
      }
      // A page a person moved out of the target stays where they put it, and so does the child of
      // a merged-away parent.
      const rekey = (item.path !== undefined || item.key !== undefined) && !current.outside && page.key !== key;
      // A page saved with a "|" key keeps it; a new one from a later path is refused.
      if (rekey && knowledgePageKeySeparatorProblem(key)) throw new KnowledgeImportRefusalError('invalid');
      if (!current.outside && !parentMerged && (page.parentId !== destination.page.id || rekey)) {
        // A page can't move under its own subtree.
        if (
          destination.keys.length > current.keys.length &&
          sameKeys(destination.keys.slice(0, current.keys.length), current.keys)
        ) {
          throw new KnowledgeImportRefusalError('invalid');
        }
        if (item.path) {
          const absorbed = await absorbAt(item.sourceId, destination, key, page);
          page = absorbed.page;
          if (absorbed.kept) adopted = true;
        }
        ({ page, relinked } = await moveOwned(
          item.sourceId,
          page,
          destination,
          item.path !== undefined || item.key !== undefined ? key : undefined,
        ));
        moved = true;
        // Its own links into its subtree were rendered at the old path.
        if (hasBody) {
          rendered = await renderBody(item as KnowledgeImportItem);
          fields = { ...fields, body: rendered.body! };
        }
      }
      // A declare keeps the body, so its links section is written again here from where its targets
      // are now: it may be waiting on a repair a move deferred, and saving the node settles it.
      if (!hasBody) {
        relinkedFrom = page;
        const out = await relink(existing, page);
        page = out.page;
        rewrote = out.changed;
        rendered = { links: existing.links, section: out.section, unresolved: out.unresolved };
      }
      // Back after its removal, with the notice the removal left: it waits for its text again.
      if (awaits && existing.stub && REMOVED_BODIES.has(page.body ?? '')) {
        revived = true;
        fields = { ...fields, body: '' };
      }
      const same =
        (!rewrite || (record?.type === page.type && isDeepStrictEqual(record?.schemaBinding, page.schemaBinding))) &&
        (item.properties === undefined || isDeepStrictEqual(item.properties, page.properties)) &&
        fields.name === page.name &&
        (fields.description === undefined || fields.description === (page.description ?? '')) &&
        (fields.body === undefined || fields.body === (page.body ?? '')) &&
        !timeChanges(fields.occurredAt, page);
      if (!same) {
        renamed = fields.name !== page.name;
        if (renamed) formerName = page.name;
        page = await storage.updatePage({
          id: page.id,
          expectedVersion: page.version,
          ...(record && { record }),
          ...(rewrite && { rewrite: true }),
          ...fieldsChanging(fields, page),
          provenance,
        });
      }
      change = !same || rewrote ? 'updated' : moved ? 'moved' : 'unchanged';
    }

    await importers.saveNode({
      bindingId: binding.id,
      sourceId: item.sourceId,
      pageId: page.id,
      kind: item.kind ?? existing?.kind ?? null,
      parentSourceId,
      aliases: item.aliases ?? existing?.aliases ?? [],
      unresolvedLinks: rendered ? rendered.unresolved : (existing?.unresolvedLinks ?? []),
      links: rendered ? rendered.links : (existing?.links ?? []),
      linkSection: rendered ? rendered.section : (existing?.linkSection ?? null),
      template: hasBody ? (rendered as Rendered).template : (existing?.template ?? null),
      fingerprint: hasBody ? ((item as KnowledgeImportItem).fingerprint ?? null) : (existing?.fingerprint ?? null),
      // The body this item sent, or the empty one the sink created; a declare onto a page it already
      // had carries the hash on, and one that took over a page leaves it unknown.
      bodyHash:
        hasBody || revived || change === 'created'
          ? knowledgeImportBodyHash(page.body ?? '')
          : existing
            ? relinkedFrom
              ? rehashed(existing, relinkedFrom, page)
              : (existing.bodyHash ?? null)
            : null,
      stub: false,
      adopted,
      unsettled: misplaced || (rendered ? rendered.unresolved : (existing?.unresolvedLinks ?? [])).length > 0,
    });

    if (change !== 'created' && (hasBody || held)) waits.drop.push(page.id);
    if (awaits && (change === 'created' || revived || held)) {
      waits.declared.push({ pageId: page.id, sourceId: item.sourceId });
    }

    if (change !== 'unchanged' || existing?.stub) {
      await links(
        page,
        change === 'created' || renamed || moved
          ? { pages: [page], withDescendants: moved, formerNames: formerName === undefined ? [] : [formerName] }
          : undefined,
      );
    }
    return { page, change, moved, relinked };
  };

  const orderedOps = async (ops: KnowledgeImporterPageOp[]) => {
    // Removes child-first: deepest current page first, so a parent removed with its children is deleted, not stubbed.
    const depth = new Map<string, number>();
    for (const op of ops) {
      if (op.op !== 'remove') continue;
      const node = await importers.getNode(binding.id, op.sourceId);
      const page = node ? await storage.getPage({ id: node.pageId, read: 'all' }) : null;
      const path = live(page) ? await keyPath(page) : null;
      depth.set(op.sourceId, path?.keys.length ?? 0);
    }
    const writes = ops.filter(op => op.op !== 'remove');
    const removes = ops
      .filter((op): op is Extract<KnowledgeImporterPageOp, { op: 'remove' }> => op.op === 'remove')
      .sort((a, b) => depth.get(b.sourceId)! - depth.get(a.sourceId)!);

    return [...writes, ...removes];
  };

  const runOps = async (group: KnowledgeImporterPageOp[], ordered = false) => {
    for (const op of ordered ? group : await orderedOps(group)) {
      const sourceId = op.op === 'remove' ? op.sourceId : op.item.sourceId;
      const embeds: KnowledgeImportEmbedJob[] = [];
      madeFolders = [];
      waits = { drop: [], declared: [] };
      try {
        await storage.transaction(async tx => {
          await tx.lockStructure();
          if (op.op === 'remove') {
            const node = await importers.getNode(binding.id, sourceId);
            if (!node) return;
            const state = await stateOf(node);
            if (state === 'merged') return;
            if (state === 'gone') {
              await forget(node);
              result.accepted.push({ sourceId, removed: true });
              result.applied = true;
              return;
            }
            const current = await owned(node.pageId, sourceId);
            // Stub or delete is decided on the locked subtree: nothing can join or leave it until commit.
            await storage.lockSubtree(current.page.id);
            const children =
              (await storage.countChildPages({ parentIds: [current.page.id], read: 'all' }))[current.page.id] ?? 0;
            // A page the binding took over is never deleted, even as a leaf, and neither is a page that
            // is another binding's folder: that binding keeps writing under it.
            const folder = (await importers.listBindings()).some(
              other => other.id !== binding.id && other.anchorPageId === current.page.id,
            );
            if (children > 0 || node.adopted || folder) {
              if (node.stub) return;
              // A page it took over gets its earlier body back, as the note kept it.
              const note = node.adopted ? (await keptBodyNotes(current.page.id)).at(-1) : undefined;
              const heading = ORIGINAL_BODY_NOTE_HEADINGS.find(h => note?.text.startsWith(h));
              const original = heading ? note!.text.slice(heading.length) : note?.text;
              const page = await storage.updatePage({
                record: await preserve(current.page),
                id: current.page.id,
                expectedVersion: current.page.version,
                body:
                  original ||
                  (children > 0 ? REMOVED_PARENT_BODY : folder ? REMOVED_FOLDER_BODY : REMOVED_ADOPTED_BODY),
                provenance,
              });
              // The stub body is the sink's own write, so it is the new baseline an edit is told against.
              // It has no links section or link markers, so the item's template and links go with them.
              await importers.saveNode({
                ...node,
                stub: true,
                fingerprint: null,
                template: null,
                linkSection: null,
                links: [],
                unresolvedLinks: [],
                bodyHash: knowledgeImportBodyHash(page.body ?? ''),
              });
              waits.drop.push(page.id);
              await links(page);
              embeds.push({ kind: 'index', pageId: page.id });
              result.counts.stubbed++;
              result.changes.push({
                sourceId,
                pageId: page.id,
                change: 'stubbed',
                title: page.name,
                path: ref(current.keys),
              });
            } else {
              const deleted = await storage.deletePage({
                id: current.page.id,
                expectedVersion: current.page.version,
                deletedBy: provenance.author,
              });
              await importers.deleteNode(binding.id, sourceId);
              // Its linkers drop the link when settling reaches them, wherever the saved cursor is.
              if ((await importers.listLinkingNodes(binding.id, [sourceId], { limit: 1 })).items.length > 0) {
                await importers.markLinkingNodesUnsettled(binding.id, [sourceId]);
                await importers.setState(binding.id, { [KNOWLEDGE_IMPORT_SETTLE_RESTART_KEY]: randomUUID() });
                deferredLinkers = true;
              }
              await links(deleted, { pages: [deleted] });
              embeds.push({ kind: 'remove', pageId: deleted.id });
              result.counts.removed++;
              result.changes.push({
                sourceId,
                pageId: null,
                change: 'removed',
                title: deleted.name,
                path: ref(current.keys),
              });
            }
            result.accepted.push({ sourceId, removed: true });
            result.applied = true;
            return;
          }
          const written = await write(op.item, op.op === 'upsert');
          for (const folder of madeFolders) {
            result.applied = true;
            result.counts.created++;
            embeds.push({ kind: 'index', pageId: folder.page.id });
            result.changes.push({
              sourceId: folder.sourceId,
              pageId: folder.page.id,
              change: 'created',
              title: folder.page.name,
              path: ref(folder.keys),
            });
          }
          if (!written) {
            result.counts.merged++;
            return;
          }
          result.accepted.push({ sourceId });
          const { page, change, moved, relinked } = written;
          recordRelinked(relinked, embeds);
          if (change === 'unchanged') {
            result.counts.unchanged++;
            return;
          }
          result.applied = true;
          if (change !== 'moved') embeds.push({ kind: 'index', pageId: page.id });
          if (change === 'created') result.counts.created++;
          else if (change === 'updated') result.counts.updated++;
          if (moved) result.counts.moved++;
          const path = await keyPath(page);
          result.changes.push({
            sourceId,
            pageId: page.id,
            change,
            title: page.name,
            path: path ? ref(path.keys) : '',
          });
        });
        result.embeds.push(...embeds);
        result.waits.drop.push(...waits.drop);
        result.waits.declared.push(...waits.declared);
      } catch (error) {
        const reason = refusalFor(error);
        if (!reason) throw error;
        const field = error instanceof KnowledgeImportRefusalError ? error.field : undefined;
        result.refused.push({ sourceId, reason, ...(field && { field }) });
      }
    }
  };

  /**
   * Writes the first text of pages declared before it. A ticket that names no waiting page is stale.
   * With `lockAll`, the first fill locks every page's wait at once: the caller holds the pages already.
   */
  const runFills = async (fills: BodyFill[], lockAll: boolean) => {
    const bodies: KnowledgeImportBodyCounts = { filled: 0, skippedEdited: 0, stale: 0 };
    result.bodies = bodies;
    const known = fills.filter(fill => fill.node);
    const states = new Map<string, KnowledgePageFillState>();
    const stateOfWait = async (fill: BodyFill) => {
      // One by one, a refused fill releases its locks, so an earlier answer may be out of date.
      if (!lockAll || !states.has(fill.ticket)) {
        const pages = lockAll ? known : [fill];
        const locked = await input.importers.lockPageFills!({ ...knowledgeImportBodyQueue(binding.id), pages });
        pages.forEach((page, i) => states.set(page.ticket, locked[i]!));
      }
      return states.get(fill.ticket)!;
    };
    const done = new Set<string>();
    for (const fill of fills) {
      const { node, pageId } = fill;
      if (!node || done.has(pageId)) {
        bodies.stale++;
        continue;
      }
      const { sourceId } = node;
      if ((await stateOf(node)) !== 'live') {
        bodies.stale++;
        done.add(pageId);
        result.waits.drop.push(pageId);
        continue;
      }
      const item = { sourceId: '', title: '', body: fill.body, links: fill.links, fingerprint: fill.fingerprint };
      const lost = unstorable(item);
      if (lost) {
        result.refused.push({ sourceId, reason: 'invalid', field: lost });
        continue;
      }
      const problem = knowledgeImportItemProblem(item, 1);
      if (problem) {
        const field = problemField(problem);
        result.refused.push({ sourceId, reason: 'invalid', ...(field ? { field } : {}) });
        continue;
      }
      try {
        const written = await storage.transaction(async tx => {
          await tx.lockStructure();
          const current = await owned(pageId, sourceId);
          const state = await stateOfWait(fill);
          if (state !== 'waiting') return { state };
          const rendered = await renderBody(item);
          const record = await preserve(current.page);
          const page = await storage.updatePage({
            id: pageId,
            expectedVersion: current.page.version,
            body: rendered.body,
            ...(record && { record }),
            provenance,
          });
          await importers.saveNode({
            ...node,
            links: rendered.links,
            linkSection: rendered.section,
            unresolvedLinks: rendered.unresolved,
            template: rendered.template,
            fingerprint: fill.fingerprint ?? null,
            bodyHash: knowledgeImportBodyHash(page.body ?? ''),
            unsettled: node.unsettled || rendered.unresolved.length > 0,
          });
          await links(page);
          return { state, title: page.name, path: ref(current.keys) };
        });
        if (written.state === 'stale') {
          bodies.stale++;
          continue;
        }
        done.add(pageId);
        result.waits.drop.push(pageId);
        if (written.state === 'edited') {
          bodies.skippedEdited++;
          continue;
        }
        bodies.filled++;
        result.applied = true;
        result.accepted.push({ sourceId });
        result.embeds.push({ kind: 'index', pageId });
        result.changes.push({ sourceId, pageId, change: 'updated', title: written.title!, path: written.path! });
      } catch (error) {
        const reason = refusalFor(error);
        if (!reason) throw error;
        const field = error instanceof KnowledgeImportRefusalError ? error.field : undefined;
        result.refused.push({ sourceId, reason, ...(field && { field }) });
      }
    }
  };

  /** Fills pages in a few set-based statements where the store can, else one by one. */
  const saveFills = async (fills: KnowledgeImportBodyFill[]) => {
    const tickets = fills.map(fill => {
      const at = fill.ticket.indexOf('.');
      return { ...fill, token: fill.ticket.slice(0, at), pageId: at > 0 ? fill.ticket.slice(at + 1) : '' };
    });
    const pageIds = [...new Set(tickets.flatMap(fill => fill.pageId || []))];
    const found = importers.getNodesByPages
      ? await importers.getNodesByPages(pageIds)
      : (await Promise.all(pageIds.map(id => importers.getNodeByPage(id)))).filter(node => !!node);
    const nodes = new Map(found.filter(node => node.bindingId === binding.id).map(node => [node.pageId, node]));
    const known: BodyFill[] = tickets.map(fill => ({ ...fill, node: nodes.get(fill.pageId) }));
    const sourceIds = new Set([...nodes.values()].map(node => node.sourceId));
    if (!sourceIds.size) return runFills(known, false);
    for (const { node, links } of known) if (node) for (const link of links ?? []) sourceIds.add(link.sourceId);
    if (canBatchImportFlush(input.storage, input.importers)) {
      const plan = () => ({
        paths: [],
        positions: [],
        notes: [],
        subtrees: [],
        linkTargets: [],
        bindings: false,
        inPlace: true,
      });
      const fallback = await batchedOver(anchorPage, sourceIds, plan, () => runFills(known, true));
      if (!fallback) return;
      result.fallback = fallback;
    }
    await runFills(known, false);
  };

  const structured = !batchedRecords && ops.some(op => op.op !== 'remove' && hasPageFacts(op.item));
  if (structured || !canBatchImportFlush(input.storage, input.importers)) {
    if (input.work && ops.length) input.work.fallbackReason = structured ? 'structured' : 'unsupported';
    await runOps(ops);
  } else if (ops.length) await saveGroup(ops);
  if (input.fills) await saveFills(input.fills);

  // A gather that overflowed has rolled back its savepoint. Split in execution order inside
  // the same flush transaction. Resolve removal depths once, before any group moves a page.
  async function saveGroup(group: KnowledgeImporterPageOp[], ordered = false): Promise<void> {
    const fallback = await applyBatched(anchorPage, group, ordered);
    if (!fallback) return;
    if ((fallback === LINKING_NODES_OVERFLOW || fallback === DELETE_AFTER_WRITE) && group.length > 1) {
      const sorted = ordered ? group : await orderedOps(group);
      const mid = Math.floor(sorted.length / 2);
      await saveGroup(sorted.slice(0, mid), true);
      await saveGroup(sorted.slice(mid), true);
      return;
    }
    if (input.work) input.work.fallbackReason = fallbackReason(fallback);
    result.fallback = fallback;
    await runOps(group, ordered);
  }
  if (anchorChanged) {
    // A removal never needs a new target. Keep the anchor only for an accepted write.
    const refused = new Set(result.refused.map(item => item.sourceId));
    if (!input.ops.some(op => op.op !== 'remove' && !refused.has(op.item.sourceId))) {
      throw new RefusedFlush(result);
    }
  }
  if (input.settle) {
    const links = await settleLinks(input.settle);
    // Without its folder a binding can't tell which pages wait to move under a parent, so settling
    // waits for the next flush that writes and makes the folder again.
    if (anchor) input.settle.onStart?.();
    const deferredBefore = linksDeferred;
    const settled = anchor
      ? await settle(input.settle, anchor.page)
      : { pending: false, cursor: null, settled: 0, fromStart: false };
    // The slice's own batched repairs (late-parent moves) may defer pages too; deferring returns the
    // whole waiting count, those left above included.
    const left = linksDeferred !== deferredBefore ? linksDeferred : links.left;
    result.settle = {
      ...settled,
      pending: settled.pending || left > 0,
      settled: settled.settled + links.settled,
      ...(left ? { linksPending: left } : {}),
    };
  }
  // Timeline items linking what changed: the settle slice re-resolves what its budget covers,
  // after the slice's nodes; what's left, or all of them in a flush without a slice, waits.
  const hasTargets = itemTargets.refs.length > 0 || itemTargets.toPageIds.length > 0;
  if (!input.settle?.state) {
    // Without the host's state at hand, the host adds these to what it saved.
    if (hasTargets) result.itemLinksAdded = itemTargets;
  } else {
    const saved = input.settle.state[KNOWLEDGE_IMPORT_ITEM_LINKS_PENDING_KEY] ?? '';
    let waiting = saved ? mergeKnowledgeItemLinkTargets(JSON.parse(saved), itemTargets) : itemTargets;
    if (waiting.current || waiting.refs.length || waiting.toPageIds.length) {
      input.settle.onStart?.();
      // Each item costs a read and a write, so a slice re-resolves at most one chunk's worth.
      const repaired = await repairKnowledgeItemLinks(input.storage, waiting, {
        limit: MAX_KNOWLEDGE_LINK_REFRESH_SOURCES,
        until: input.settle.until,
      });
      waiting = repaired.left;
      result.itemsRepaired = repaired.repaired;
    }
    const pending = waiting.current || waiting.refs.length || waiting.toPageIds.length ? JSON.stringify(waiting) : '';
    if (pending !== saved) result.itemLinksPending = pending;
    if (pending && result.settle) result.settle.pending = true;
  }
  // Every batched repair takes the pages it re-resolves from the flush's link budget.
  if (linkBudget < MAX_KNOWLEDGE_LINK_REPAIR_SOURCES)
    result.linksRepaired = MAX_KNOWLEDGE_LINK_REPAIR_SOURCES - linkBudget;
  return result;

  /** Adds `pageIds` to the binding's pages waiting for their links to be re-resolved. */
  async function deferLinkRepairs(store: KnowledgeImportersStorage, pageIds: string[]): Promise<number> {
    const state = await store.getState(binding.id);
    const waiting = new Set<string>(
      state[KNOWLEDGE_IMPORT_LINKS_PENDING_KEY] ? JSON.parse(state[KNOWLEDGE_IMPORT_LINKS_PENDING_KEY]) : [],
    );
    for (const id of pageIds) waiting.add(id);
    await store.setState(binding.id, { [KNOWLEDGE_IMPORT_LINKS_PENDING_KEY]: JSON.stringify([...waiting].sort()) });
    return waiting.size;
  }

  /**
   * Re-resolves, from their bodies as they are now, the waiting pages this flush's link budget still
   * covers, before the slice's time is up, and counts the ones left.
   */
  async function settleLinks(budget: KnowledgeImportSettleBudget): Promise<{ left: number; settled: number }> {
    if (!canRepairKnowledgeLinksInBatch(input.storage)) return { left: 0, settled: 0 };
    // A flush that deferred pages spent its whole budget; the host's read of the state is from before.
    if (linksDeferred) return { left: linksDeferred, settled: 0 };
    const state = budget.state ?? (await input.importers.getState(binding.id));
    const waiting: string[] = state[KNOWLEDGE_IMPORT_LINKS_PENDING_KEY]
      ? JSON.parse(state[KNOWLEDGE_IMPORT_LINKS_PENDING_KEY])
      : [];
    if (!waiting.length) return { left: 0, settled: 0 };
    if (linkBudget <= 0 || Date.now() >= budget.until) return { left: waiting.length, settled: 0 };
    budget.onStart?.();
    // A batch at a time, read and re-resolved, while the slice has time: the rest keep waiting.
    let done = 0;
    const deferred: string[] = [];
    while (done < Math.min(waiting.length, linkBudget)) {
      if (done > 0 && Date.now() >= budget.until) break;
      const batch = waiting.slice(done, Math.min(done + MAX_KNOWLEDGE_LINK_REFRESH_SOURCES, linkBudget));
      const pages = await input.storage.getPages({ ids: batch, read: 'all' });
      // A waiting page that's gone since keeps no links, as in the repair itself.
      const found = new Set(pages.map(page => page.id));
      const gone = batch.filter(id => !found.has(id));
      if (gone.length) {
        await input.storage.applyPageWrites!({
          writes: gone.map(pageId => ({ op: 'replace-links' as const, pageId, links: [] })),
        });
      }
      const repaired = await repairKnowledgeLinks(
        input.storage,
        { synced: pages, refreshed: [] },
        { limit: linkBudget - done },
      );
      // The batch is within the budget, so nothing comes back deferred today; keep any that would.
      deferred.push(...repaired.deferred);
      done += batch.length;
    }
    linkBudget -= done;
    const left = [...deferred, ...waiting.slice(done)];
    await input.importers.setState(binding.id, {
      [KNOWLEDGE_IMPORT_LINKS_PENDING_KEY]: left.length ? JSON.stringify(left) : '',
    });
    return { left: left.length, settled: done };
  }

  /**
   * Decides every op over a working copy (overlay.ts) and writes what they decided in a few
   * set-based statements, all in one savepoint (batched-flush plan v3.1). Returns why it fell back,
   * with the savepoint rolled back and the result as before, or null once the ops landed.
   */
  async function applyBatched(
    folder: KnowledgePage | null,
    ops: KnowledgeImporterPageOp[],
    ordered: boolean,
  ): Promise<string | null> {
    const writeOps = new Map(ops.flatMap(op => (op.op === 'remove' ? [] : [[op.item.sourceId, op] as const])));
    const removed = ops.flatMap(op => (op.op === 'remove' ? [op.sourceId] : []));
    const sourceIds = new Set<string>(removed);
    for (const op of writeOps.values()) {
      sourceIds.add(op.item.sourceId);
      if (op.item.parent) sourceIds.add(op.item.parent);
      if (op.item.fallbackParent) sourceIds.add(op.item.fallbackParent);
      for (const link of ('links' in op.item ? op.item.links : undefined) ?? []) sourceIds.add(link.sourceId);
    }
    // Where each op's page will go, from the rows read so far: the paths it may find a page at, the
    // parents it may create under, the notes a takeover reads. A guess the ops prove wrong is a
    // read the working copy wasn't given, and the next pass gathers it.
    const plan = (rows: ImportOverlayRows): ImportGatherPlan => {
      const keysOf = (page: KnowledgePage | null | undefined): string[] | null => {
        const keys: string[] = [];
        for (let at = page; at && !at.isScope; at = at.parentId ? rows.pages.get(at.parentId) : null) {
          if (!live(at) || at.key === undefined) return null;
          keys.unshift(at.key);
          if (keys.length > knowledgeLimits(input.storage).pageDepth) return null;
        }
        return keys;
      };
      // The page at a key path: one read by path, else one whose read chain puts it there, else
      // undefined while neither has been read.
      const chains = importChainPaths(rows.pages, knowledgeLimits(input.storage).pageDepth);
      const pageAt = (keys: string[]) => {
        const key = importPathKey(scope.id, keys);
        return rows.paths.has(key) ? rows.paths.get(key) : chains.get(key);
      };
      // `id` is undefined while the page at a path item's folder path hasn't been read yet.
      type Place = { id: string | null | undefined; keys: string[] };
      const at = (sourceId: string | null | undefined, seen: Set<string>): Place | null => {
        if (!sourceId) return null;
        const node = rows.nodes.get(`${binding.id}\u0000${sourceId}`);
        const page = node ? rows.pages.get(node.pageId) : null;
        if (live(page ?? null) && page!.scopeId === scope.id) {
          const keys = keysOf(page);
          if (keys) return { id: page!.id, keys };
        }
        const op = writeOps.get(sourceId);
        if (!op || seen.has(sourceId)) return null;
        return { id: null, keys: [...destinationOf(op, new Set([...seen, sourceId])).keys, leafOf(op)] };
      };
      type WriteOp = Exclude<KnowledgeImporterPageOp, { op: 'remove' }>;
      const leafOf = (op: WriteOp) => knowledgeImportKey(op.item.path?.at(-1) ?? op.item.key ?? op.item.sourceId);
      const keyed = (op: WriteOp) => op.item.path !== undefined || op.item.key !== undefined;
      // A path item's folders are the pages at its path's prefixes, when they are there yet.
      const destinationOf = (op: WriteOp, seen: Set<string>): Place => {
        if (op.item.path) {
          const keys = [...anchorPath, ...op.item.path.slice(0, -1).map(knowledgeImportKey)];
          const id = op.item.path.length === 1 ? folder!.id : pageAt(keys);
          return { id, keys };
        }
        // Only removes have no folder, and only writes look for a destination.
        return at(op.item.parent, seen) ?? at(op.item.fallbackParent, seen) ?? { id: folder!.id, keys: anchorPath };
      };
      const out: ImportGatherPlan = {
        paths: [],
        positions: [],
        notes: [],
        holders: [],
        subtrees: [],
        linkTargets: [...removed],
        bindings: removed.length > 0,
        inPlace: removed.length === 0,
      };
      const nodeAt = (sourceId: string) => rows.nodes.get(`${binding.id}\u0000${sourceId}`);
      const left = new Set<string>();
      for (const op of writeOps.values()) {
        const destination = destinationOf(op, new Set([op.item.sourceId]));
        const leaf = [...destination.keys, leafOf(op)];
        const page = rows.pages.get(nodeAt(op.item.sourceId)?.pageId ?? '');
        // An item whose page is already under its destination (and, by path, at its key) is written
        // in place: no path, position or folder is read for it. Its folders are answered from its read
        // chain; by path, the folder's holder gives the item's parent source.
        if (
          destination.id &&
          live(page ?? null) &&
          page!.parentId === destination.id &&
          (!keyed(op) || page!.key === leafOf(op))
        ) {
          if (op.item.path && op.item.path.length > 1) out.holders!.push(destination.id);
          continue;
        }
        out.inPlace = false;
        out.paths.push({ scopeId: scope.id, path: leaf });
        if (destination.id) out.positions.push(destination.id);
        // An item whose page isn't under its destination (or, by path, at its key) moves, with its subtree.
        if (
          destination.id !== undefined &&
          live(page ?? null) &&
          (page!.parentId !== destination.id || (keyed(op) && page!.key !== leafOf(op)))
        ) {
          out.subtrees.push(page!.id);
          // The subtree read returns descendants only. The moving page also has incoming links.
          out.linkTargets.push(op.item.sourceId);
          if (page!.parentId) left.add(page!.parentId);
        }
        if (!op.item.path) continue;
        // Folders missing from the path are made under the deepest prefix that is there.
        out.positions.push(folder!.id);
        for (let i = anchorPath.length + 1; i < leaf.length; i++) {
          out.paths.push({ scopeId: scope.id, path: leaf.slice(0, i) });
          const prefix = pageAt(leaf.slice(0, i));
          if (prefix) out.positions.push(prefix);
        }
        // A page at the path is taken over or absorbed: its children and notes are read, and the notes
        // of the page whose body it may keep.
        const held = pageAt(leaf);
        if (held && held !== page?.id) {
          out.subtrees.push(held);
          out.notes.push(held);
          if (page) {
            // Absorbed, its children move under the item's page before that page moves onto the path.
            out.notes.push(page.id);
            out.positions.push(page.id);
            const keys = keysOf(page);
            if (keys) {
              for (const child of rows.pages.values()) {
                if (child?.parentId === held && live(child) && child.key !== undefined) {
                  out.paths.push({ scopeId: scope.id, path: [...keys, child.key] });
                }
              }
            }
          }
        }
      }
      // A page placed under a parent another page leaves goes after that parent's last child, which
      // may be the one leaving: its children are read too.
      for (const id of out.positions) if (left.has(id)) out.subtrees.push(id);
      for (const sourceId of removed) {
        const node = nodeAt(sourceId);
        if (!node) continue;
        out.subtrees.push(node.pageId);
        if (node.adopted) out.notes.push(node.pageId);
      }
      for (const node of rows.nodes.values()) if (node?.stub && node.adopted) out.notes.push(node.pageId);
      return out;
    };

    return batchedOver(folder, sourceIds, plan, () => runOps(ops, ordered));
  }

  /**
   * Runs `decide` over a working copy of the rows `plan` names, then writes what it decided in a few
   * set-based statements, all in one savepoint. Returns why it fell back, with the savepoint rolled
   * back and the result as before, or null once the writes landed.
   */
  async function batchedOver(
    folder: KnowledgePage | null,
    sourceIds: Set<string>,
    plan: (rows: ImportOverlayRows) => ImportGatherPlan,
    decide: () => Promise<void>,
  ): Promise<string | null> {
    const real = { storage: input.storage, importers: input.importers };
    const before = structuredClone(result);
    const workBefore = input.work && { ...input.work };
    const deferredBefore = deferredLinkers;
    const linkBudgetBefore = linkBudget;
    const linksDeferredBefore = linksDeferred;
    const itemTargetsBefore = itemTargets;
    const reset = () => {
      // Do not count decisions that the next gather or serial fallback will replay.
      if (input.work) Object.assign(input.work, workBefore);
      const copy = structuredClone(before);
      Object.assign(result, copy);
      deferredLinkers = deferredBefore;
      linkBudget = linkBudgetBefore;
      linksDeferred = linksDeferredBefore;
      itemTargets = itemTargetsBefore;
    };
    const missing: ImportOverlayMissing = emptyImportOverlayMissing();
    let locked = new Set<string>();
    // Set once a decide pass on rows read once went to create, move or delete: every later gather reads twice.
    let reread = false;
    try {
      return await real.storage.transaction(async tx => {
        await tx.lockStructure();
        for (let pass = 0; pass < BATCH_DECIDE_PASSES; pass++) {
          const rows = await gatherImportRows({
            storage: real.storage,
            importers: real.importers,
            bindingId: binding.id,
            sourceIds,
            pageIds: folder ? [folder.id] : [],
            plan,
            missing,
            locked,
            reread,
            ...(real.storage.getPagesWrittenOnlyBy && {
              writtenOnly: async notes =>
                new Set(
                  await real.storage.getPagesWrittenOnlyBy!({
                    pageIds: [...notes.keys()],
                    noteIds: [...notes]
                      .flatMap(([id, list]) => list.filter(n => isKeptBodyNote(id, n)).slice(-1))
                      .map(n => n.id),
                    author: provenance.author,
                  }),
                ),
            }),
          });
          if (!rows) throw new BatchFallback('lock-churn');
          locked = rows.locked;
          const working = new ImportOverlay(
            rows,
            undefined,
            knowledgeLimits(input.storage),
            batchedRecords ? input.storage.getCapabilities() : undefined,
          );
          reset();
          overlay = working;
          storage = working.storage;
          importers = working.importers;
          try {
            await decide();
          } catch (error) {
            // A new gather can time out before reset runs again.
            if (
              input.work &&
              (error instanceof KnowledgeImportNotGatheredError || error instanceof KnowledgeImportRereadRequiredError)
            ) {
              Object.assign(input.work, workBefore);
            }
            if (error instanceof KnowledgeImportNotGatheredError) {
              for (const [name, set] of Object.entries(working.missing)) {
                const into = missing[name as keyof ImportOverlayMissing];
                if (into instanceof Map) for (const [k, v] of set as Map<string, never>) into.set(k, v);
                else for (const k of set as Set<string>) (into as Set<string>).add(k);
              }
              continue;
            }
            if (error instanceof KnowledgeImportRereadRequiredError) {
              reread = true;
              continue;
            }
            if (error instanceof KnowledgeImportBatchUnsupportedError) throw new BatchFallback(error.call);
            throw error;
          } finally {
            overlay = null;
            storage = real.storage;
            importers = real.importers;
          }
          // A batched write the store refuses (a version or key that moved since the gather) falls
          // back; anything after it fails the flush as the per-op path would.
          try {
            if (working.writes.length) await real.storage.applyPageWrites!({ writes: working.writes });
          } catch (error) {
            // A position the batch computed from child pages alone may be held by a standalone item, and
            // a store may not place sequence children in a batch at all; op by op, the store places them.
            const name = (error as Error).name;
            if (
              !refusalFor(error) &&
              name !== 'KnowledgeSequenceItemInvalidError' &&
              name !== 'KnowledgePageBatchPlacementError'
            )
              throw error;
            throw new BatchFallback(`page writes: ${(error as Error).name}`);
          }
          for (const work of working.marks) await work(real.storage, real.importers);
          const nodes = working.nodeWrites(rows);
          try {
            if (nodes.deletes.length || nodes.saves.length) await real.importers.writeNodes!(nodes);
          } catch (error) {
            if (!refusalFor(error)) throw error;
            throw new BatchFallback(`node writes: ${(error as Error).name}`);
          }
          // Link-index work fails the whole flush, as it does op by op (`syncLinks`). Linking pages past
          // this flush's share wait for later settle slices; one a namesake or subtree cap could stop,
          // or a store without a read it needs, is saved op by op, which writes each page's links and
          // skips only what the store can't do.
          try {
            const repaired = await repairKnowledgeLinks(
              real.storage,
              {
                synced: working.links.flatMap(work => ('sync' in work ? [work.sync] : [])),
                refreshed: working.links.flatMap(work =>
                  'refresh' in work
                    ? [{ page: work.refresh, withDescendants: work.withDescendants, formerNames: work.formerNames }]
                    : [],
                ),
              },
              { limit: linkBudget },
            );
            linkBudget -= repaired.rewritten;
            itemTargets = mergeKnowledgeItemLinkTargets(itemTargets, repaired.items);
            if (repaired.deferred.length) {
              linksDeferred = await deferLinkRepairs(real.importers, repaired.deferred);
            }
          } catch (error) {
            if (error instanceof KnowledgeLinkRepairUnsupportedError) throw new BatchFallback(error.reason);
            if (error instanceof KnowledgeUnsupportedCapabilityError)
              throw new BatchFallback(`link repair: ${error.name}`);
            throw error;
          }
          return null;
        }
        throw new BatchFallback('gather passes');
      });
    } catch (error) {
      if (!(error instanceof BatchFallback)) throw error;
      reset();
      return error.reason;
    }
  }

  /**
   * One settle slice (O3 §C, §C′): visits the binding's unsettled nodes after `budget.after`, each
   * in its own savepoint, moving a page under a source parent that has arrived since and writing
   * links whose targets now resolve. Stops at the candidate, move or time cap and leaves the rest
   * for the next slice. A node it can't settle (refused, or still waiting) is skipped and stays
   * unsettled; the pass ends when it reaches the last unsettled node.
   */
  async function settle(
    budget: KnowledgeImportSettleBudget,
    folder: KnowledgePage,
  ): Promise<KnowledgeImportSettleResult> {
    if (!canBatchImportFlush(input.storage, input.importers)) return settleNodeByNode(budget);
    const fromStart = (budget.after ?? undefined) === undefined;
    // The window this slice may visit, read before the gather: up to the candidate cap.
    const window: KnowledgeImporterNodeRecord[] = [];
    let cursor = budget.after ?? undefined;
    let end = false;
    while (window.length < budget.candidates) {
      const page = await input.importers.listNodes(binding.id, {
        unsettled: true,
        ...(cursor !== undefined ? { after: cursor } : {}),
        limit: budget.candidates - window.length,
      });
      window.push(...page.items);
      cursor = page.items.at(-1)?.sourceId ?? cursor;
      if (!page.next) {
        end = true;
        break;
      }
    }
    if (!window.length) return settleNodeByNode(budget);
    // Movers are known before any chain is read: a node whose page isn't its parent node's page's
    // child. The slice ends after the move cap's last mover, as the node-by-node loop does, so it
    // gathers chains for at most that many destinations.
    const parents = new Map(
      (
        await input.importers.getNodes!(binding.id, [
          ...new Set(window.flatMap(node => (node.parentSourceId ? [node.parentSourceId] : []))),
        ])
      ).map(node => [node.sourceId, node]),
    );
    const pages = new Map(
      (await input.storage.getPages({ ids: window.map(node => node.pageId), read: 'all' })).map(page => [
        page.id,
        page,
      ]),
    );
    const visit: KnowledgeImporterNodeRecord[] = [];
    const movers: { sourceId: string; page: KnowledgePage; destination: string }[] = [];
    for (const node of window) {
      visit.push(node);
      const parent = node.parentSourceId ? parents.get(node.parentSourceId) : undefined;
      const page = pages.get(node.pageId);
      if (parent && page && page.parentId !== parent.pageId) {
        movers.push({ sourceId: node.sourceId, page, destination: parent.pageId });
        if (movers.length >= budget.moves) break;
      }
    }
    if (visit.length < window.length) end = false;
    const sourceIds = new Set<string>();
    for (const node of visit) {
      sourceIds.add(node.sourceId);
      if (node.parentSourceId) sourceIds.add(node.parentSourceId);
      for (const link of node.links) sourceIds.add(link.sourceId);
    }
    let outcome: KnowledgeImportSettleResult | null = null;
    const fallback = await batchedOver(
      folder,
      sourceIds,
      // Each mover's subtree and the nodes linking into it, its destination's chain and last child,
      // and the path it lands at, which a page already there would refuse.
      rows => ({
        paths: movers.flatMap(mover => {
          const keys: string[] = [];
          for (let at = rows.pages.get(mover.destination); at && !at.isScope;) {
            if (at.key === undefined) return [];
            keys.unshift(at.key);
            at = at.parentId ? rows.pages.get(at.parentId) : null;
          }
          return mover.page.key === undefined ? [] : [{ scopeId: scope.id, path: [...keys, mover.page.key] }];
        }),
        positions: movers.map(mover => mover.destination),
        notes: [],
        subtrees: movers.map(mover => mover.page.id),
        linkTargets: movers.map(mover => mover.sourceId),
        bindings: false,
      }),
      async () => {
        outcome = await settleWindow(budget, visit, end, fromStart);
      },
    );
    if (fallback === null && outcome) {
      const settledSlice: KnowledgeImportSettleResult = outcome;
      // The window's recheck reads the real store, so it waits for the batched node writes to land.
      if (!settledSlice.pending && deferredLinkers) {
        const behind = await input.importers.listNodes(binding.id, { unsettled: true, limit: 1 });
        if (behind.items.length > 0) return { ...settledSlice, pending: true };
      }
      return settledSlice;
    }
    if (input.work && fallback) input.work.fallbackReason = fallbackReason(fallback);
    result.fallback = result.fallback ? `${result.fallback}; settle: ${fallback}` : `settle: ${fallback}`;
    return settleNodeByNode(budget);
  }

  /**
   * The node-by-node loop over a window read ahead, for the batched slice: the same caps, the same
   * savepoint per node, over the working copy.
   */
  async function settleWindow(
    budget: KnowledgeImportSettleBudget,
    visit: KnowledgeImporterNodeRecord[],
    end: boolean,
    fromStart: boolean,
  ): Promise<KnowledgeImportSettleResult> {
    let after = budget.after ?? undefined;
    let moves = 0;
    let settled = 0;
    const resumeAt = () => (deferredLinkers ? null : (after ?? null));
    for (const node of visit) {
      if (moves >= budget.moves || Date.now() >= budget.until) {
        return { pending: true, cursor: resumeAt(), settled, fromStart };
      }
      after = node.sourceId;
      const embeds: KnowledgeImportEmbedJob[] = [];
      try {
        const outcome = await storage.transaction(async tx => {
          await tx.lockStructure();
          return settleNode(node.sourceId, embeds, moves < budget.moves);
        });
        if (outcome.moved) moves++;
        if (outcome.moved || outcome.relinked) settled++;
        result.embeds.push(...embeds);
      } catch (error) {
        if (!refusalFor(error)) throw error;
      }
    }
    if (!end) return { pending: true, cursor: resumeAt(), settled, fromStart };
    return { pending: false, cursor: null, settled, fromStart };
  }

  async function settleNodeByNode(budget: KnowledgeImportSettleBudget): Promise<KnowledgeImportSettleResult> {
    let after = budget.after ?? undefined;
    const fromStart = after === undefined;
    let examined = 0;
    let moves = 0;
    let settled = 0;
    for (;;) {
      const page = await importers.listNodes(binding.id, {
        unsettled: true,
        ...(after !== undefined ? { after } : {}),
        limit: Math.max(1, budget.candidates - examined),
      });
      for (const node of page.items) {
        if (examined >= budget.candidates || moves >= budget.moves || Date.now() >= budget.until) {
          return { pending: true, cursor: resumeAt(), settled, fromStart };
        }
        examined++;
        after = node.sourceId;
        const embeds: KnowledgeImportEmbedJob[] = [];
        try {
          const outcome = await storage.transaction(async tx => {
            await tx.lockStructure();
            return settleNode(node.sourceId, embeds, moves < budget.moves);
          });
          if (outcome.moved) moves++;
          if (outcome.moved || outcome.relinked) settled++;
          result.embeds.push(...embeds);
        } catch (error) {
          if (!refusalFor(error)) throw error;
        }
      }
      if (!page.next) {
        // Linker repairs this slice deferred may sit anywhere, even on nodes it already visited.
        if (deferredLinkers) {
          const behind = await importers.listNodes(binding.id, { unsettled: true, limit: 1 });
          if (behind.items.length > 0) return { pending: true, cursor: null, settled, fromStart };
        }
        return { pending: false, cursor: null, settled, fromStart };
      }
      if (examined >= budget.candidates) return { pending: true, cursor: resumeAt(), settled, fromStart };
    }

    // A slice that deferred linker repairs may have queued them behind its cursor; the next one
    // starts from the first unsettled node instead.
    function resumeAt() {
      return deferredLinkers ? null : (after ?? null);
    }
  }

  async function settleNode(
    sourceId: string,
    embeds: KnowledgeImportEmbedJob[],
    canMove: boolean,
  ): Promise<{ moved: boolean; relinked: boolean }> {
    const node = await importers.getNode(binding.id, sourceId);
    if (!node?.unsettled) return { moved: false, relinked: false };
    if ((await stateOf(node)) === 'merged') {
      await importers.saveNode({ ...node, unsettled: false });
      return { moved: false, relinked: false };
    }
    const current = await owned(node.pageId, sourceId);
    let { page, keys } = current;
    let moved = false;
    let relinked = false;

    // A parent that was merged away never comes back: its child stops waiting for it.
    const sourceParent = current.outside ? null : await nodeOf(node.parentSourceId);
    const parentMerged = !!sourceParent && (await stateOf(sourceParent)) === 'merged';
    const parent = parentMerged ? null : sourceParent;
    let misplaced = !current.outside && !!node.parentSourceId && !parent && !parentMerged;
    if (parent && canMove) {
      const destination = await owned(parent.pageId, parent.sourceId);
      if (page.parentId !== destination.page.id) {
        if (destination.keys.length > keys.length && sameKeys(destination.keys.slice(0, keys.length), keys)) {
          throw new KnowledgeImportRefusalError('invalid');
        }
        let rewrote: Relinked[];
        ({ page, keys, relinked: rewrote } = await moveOwned(sourceId, page, destination));
        recordRelinked(rewrote, embeds);
        moved = true;
        await links(null, { pages: [page], withDescendants: true });
      }
    } else if (parent) {
      misplaced = true;
    }

    // Its links section, for targets that arrived or moved since it was written.
    const before = page;
    const out = await relink(node, page);
    page = out.page;
    if (out.changed) {
      relinked = true;
      embeds.push({ kind: 'index', pageId: page.id });
    }
    await importers.saveNode({
      ...node,
      bodyHash: rehashed(node, before, page),
      linkSection: out.section,
      unresolvedLinks: out.unresolved,
      unsettled: misplaced || out.unresolved.length > 0,
    });
    if (moved || relinked) {
      result.applied = true;
      if (moved) result.counts.moved++;
      if (relinked) result.counts.updated++;
      result.changes.push({
        sourceId,
        pageId: page.id,
        change: relinked ? 'updated' : 'moved',
        title: page.name,
        path: ref(keys),
      });
    }
    return { moved, relinked };
  }
}

/** Whether an upsert's time (null: none) differs from the page's; undefined (a declare) never does. */
function timeChanges(time: Date | null | undefined, page: KnowledgePage): boolean {
  return time !== undefined && time?.getTime() !== page.occurredAt?.getTime();
}

/** An update's fields, sending the time only when it changes, so an unchanged time doesn't re-place the page. */
function fieldsChanging<T extends { occurredAt?: Date | null }>(fields: T, page: KnowledgePage): T {
  if (timeChanges(fields.occurredAt, page)) return fields;
  const { occurredAt: _time, ...rest } = fields;
  return rest as T;
}
