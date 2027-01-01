import { randomUUID } from 'node:crypto';
import { KnowledgeUnsupportedCapabilityError } from '../../storage/domains/knowledge/base';
import type { KnowledgeStorage } from '../../storage/domains/knowledge/base';
import { KnowledgeImporterRunStateError } from '../../storage/domains/knowledge/importers';
import type {
  KnowledgeImportersStorage,
  KnowledgeImporterRunRecord,
  KnowledgeImporterNodeRecord,
  KnowledgeImporterRunStatus,
} from '../../storage/domains/knowledge/importers';
import type { KnowledgePage, KnowledgeReadScope } from '../../storage/domains/knowledge/pages';
import { readKnowledgeRegistration } from '../../storage/domains/knowledge/schemas';
import type { KnowledgePropertySchema } from '../../storage/domains/knowledge/schemas';
import { unwrapKnowledgeStorage } from '../changes';
import type { KnowledgeHostWriter } from '../host-writes';
import { mergeKnowledgeItemLinkTargets } from '../links';
import { KnowledgeImporterHostError } from './define';
import {
  MAX_KNOWLEDGE_IMPORT_BODY_LIST,
  MAX_KNOWLEDGE_IMPORT_FINGERPRINT_READ,
  MAX_KNOWLEDGE_IMPORT_ITEM_READ,
  MAX_KNOWLEDGE_IMPORT_KNOWLEDGE_LIST,
  KnowledgeImporterHostConflictError,
  canonicalJson,
  knowledgeImporterFlushDigest,
  normalizeKnowledgeImporterFinish,
  parseKnowledgeImporterFlushBody,
} from './host';
import type {
  KnowledgeImporterCapabilities,
  KnowledgeImporterHost,
  KnowledgeImporterItemView,
  KnowledgeImporterPageView,
  KnowledgeImporterRunBinding,
  KnowledgeImporterRunStart,
  KnowledgeImporterStartRunOptions,
  NormalizedKnowledgeImporterFinish,
} from './host';
import { applyKnowledgeImportSequenceOps } from './sequence-sink';
import type { KnowledgeImportItemEmbedJob } from './sequence-sink';
import {
  applyKnowledgeImportFlush,
  coalesceKnowledgeImportOps,
  KNOWLEDGE_IMPORT_ITEM_LINKS_PENDING_KEY,
  KNOWLEDGE_IMPORT_SETTLE_RESTART_KEY,
  KNOWLEDGE_IMPORT_SETTLE_SEEN_KEY,
  knowledgeImportBodyHash,
  knowledgeImportBodyQueue,
  knowledgeImportBodyTicket,
  parseKnowledgeImportTarget,
} from './sink';
import type { ImportWork, KnowledgeImportEmbedJob } from './sink';
import { isKnowledgeImporterBodyOp, isKnowledgeImporterSequenceOp } from './types';
import type {
  KnowledgeImportBodyCounts,
  KnowledgeImportBodyFill,
  KnowledgeImportCounts,
  KnowledgeImporterFinishRequest,
  KnowledgeImporterFlush,
  KnowledgeImporterFlushReceipt,
  KnowledgeImporterPageOp,
  KnowledgeImporterSequenceOp,
  KnowledgeImportItemCounts,
  KnowledgeImporterRunReceipt,
} from './types';
import { storableText } from './unstorable-text';

/** @experimental */
export interface LocalKnowledgeImporterHostOptions {
  /**
   * The bindings this host applies flushes for: a list, or a function read at each run start, so a
   * host that keeps bindings in its own config picks up changes without a new host.
   */
  bindings: readonly KnowledgeImporterRunBinding[] | (() => Promise<readonly KnowledgeImporterRunBinding[]>);
  /**
   * The property schemas a binding's importer declares, by its importer id. Each run start saves them
   * to the store under `<importer id>/<name>` (`saveImporterSchemas`) before the run starts, so any
   * Knowledge on the store resolves them; a change other than an addition refuses the start.
   * Each flush asks it again: only a schema the importer declares now wins over a config schema of the
   * same short name, so a rollback stops shadowing config.
   */
  propertySchemas?: (importer: string) => Readonly<Record<string, KnowledgePropertySchema>> | undefined;
  /**
   * Recorded as the writer of imported pages, and used to tell a page this binding wrote from anyone
   * else's. Give each binding its own author, and write nothing else with it: a page at an item's path
   * with this author is replaced without keeping its text. Default `importer:<bindingId>`.
   */
  author?: (binding: KnowledgeImporterRunBinding) => string;
  /**
   * How long one flush may spend in its transaction, from the wait for a connection to the last
   * statement, before it rolls back and the runner resends it. Also capped by the run's deadline.
   * Enforced only on stores with `enforcesTransactionDeadline` (PostgreSQL); COMMIT itself isn't
   * bounded. Default 45 seconds, under the runner's 60-second host-call timeout.
   */
  flushBudgetMs?: number;
  /**
   * A running run whose last heartbeat (or start, before its first) is older than this is taken
   * to have lost its runner: the next start of its binding ends it as `failed` (`stopped`) and
   * starts. A run past its deadline is reclaimed the same way. Default 5 minutes.
   */
  staleRunAfterMs?: number;
  /**
   * Wall-clock budget for one flush's settle slice; it stops before the next node once this has
   * passed. Default 10 seconds, well inside `flushBudgetMs`. Settle work is also capped at 200
   * nodes examined and 50 moves per flush. At 0 or less nothing settles, and a run doesn't chain
   * for linking pages a flush left to re-resolve.
   */
  settleBudgetMs?: number;
  /**
   * Strict liveness for a host whose runners live elsewhere (r352 S1). A run is live only while
   * `store.now() < (heartbeatAt ?? startedAt) + leaseMs` and before its deadline, by the store's
   * clock; a heartbeat, a new flush or a finish that finds it otherwise is refused as
   * `run_not_active` and writes nothing, and a lapsed run is never revived. Each flush transaction
   * is cut off at the lease end too. Replaces `staleRunAfterMs`. Unset: the in-process rules
   * (`staleRunAfterMs` reclaim at the next start).
   */
  leaseMs?: number;
}

/** Start options of a service host: a claim admitted in the run's start transaction (r352 S4). @experimental */
export interface KnowledgeImporterServiceStartOptions extends KnowledgeImporterStartRunOptions {
  /**
   * The writer generation the claim was issued for. The start is refused (`stale_generation`)
   * unless it is the current one and the active write path is `'new'`.
   */
  generation?: number;
  /**
   * Called inside the start transaction, under the writer guard and before the scope is
   * materialized and the run row written, with the transaction-bound storage. Throw to refuse the
   * start: everything rolls back, the caller's own writes through `tx` included. A start that
   * finds another run of the binding going rolls back the same way and reports `skipped`.
   */
  admit?: (tx: KnowledgeStorage) => Promise<void>;
}

/**
 * A {@link KnowledgeImporterHost} for a service that applies flushes for runners elsewhere: it can
 * also cancel runs and end those whose lease or deadline passed. @experimental
 */
export interface KnowledgeImporterServiceHost extends KnowledgeImporterHost {
  startRun(bindingId: string, options?: KnowledgeImporterServiceStartOptions): Promise<KnowledgeImporterRunStart>;
  /**
   * Asks a running run to stop: its heartbeat answers `cancel: true` and its new flushes are
   * refused. A finish admitted afterwards is recorded as canceled. No-op on an ended run.
   */
  requestCancel(runId: string): Promise<{ status: KnowledgeImporterRunStatus } | null>;
  /**
   * Ends every running run past its lease (`leaseMs`, else `staleRunAfterMs`) or deadline, by the
   * store's clock: `canceled` when a cancel was requested, otherwise `failed` with
   * `lease_expired` or `deadline_exceeded`. Safe to call from a schedule and from several workers.
   */
  expireRuns(): Promise<{ expired: string[] }>;
  /**
   * Forgets a binding the app deleted: its tracking, cursor state and runs. Its pages stay where
   * they are as ordinary pages; nothing reserves its target, so any binding can write there next,
   * taking over the pages it finds at its items' paths. A run of it still going is refused at its
   * next flush. No-op for a binding that was never stored.
   */
  retireBinding(bindingId: string): Promise<void>;
  /**
   * A run's status and, once it ended, the receipt its finish stored (the app's, or the host's for a
   * run it ended), with the chaining decision schedulers act on. Null for an unknown run. An ended run
   * with no stored finish reads as `receipt: null`; this host always stores one, so that is for a host
   * that ends runs itself.
   */
  readRun(
    runId: string,
  ): Promise<{ status: KnowledgeImporterRunStatus; receipt: KnowledgeImporterRunReceipt | null } | null>;
}

const DEFAULT_FLUSH_BUDGET_MS = 45_000;
const DEFAULT_STALE_RUN_AFTER_MS = 5 * 60_000;
const DEFAULT_SETTLE_BUDGET_MS = 10_000;
const SETTLE_CANDIDATES = 200;
const SETTLE_MOVES = 50;
/** Settle flushes in a row that may time out before a run stops settling (O3 §C″). */
const SETTLE_MAX_TIMEOUTS = 3;

/**
 * Host bookkeeping kept beside the importer's own state, under a prefix the importer can't write:
 * where the settle pass stopped, `<runId>:<n>` settle timeouts in a row for the current run, and
 * the restart request another binding's flush left (see {@link KNOWLEDGE_IMPORT_SETTLE_RESTART_KEY}).
 */
const RESERVED_STATE_PREFIX = 'mastra:';
const SETTLE_CURSOR_KEY = 'mastra:settle:cursor';
const SETTLE_TIMEOUTS_KEY = 'mastra:settle:timeouts';

const settleTimeouts = (state: Record<string, string>, runId: string): number => {
  const value = state[SETTLE_TIMEOUTS_KEY] ?? '';
  const at = value.lastIndexOf(':');
  return at > 0 && value.slice(0, at) === runId ? Number(value.slice(at + 1)) || 0 : 0;
};

const SETTLE_TIMEOUT_RECORD_MS = 5_000;

const timedOut = (error: unknown): boolean => {
  const e = error as { name?: string; code?: string; cause?: unknown } | undefined;
  if (!e) return false;
  if (e.name === 'KnowledgeTransactionDeadlineError' || e.name === 'TransactionDeadlineError') return true;
  if (e.code === '57014' || e.code === '55P03') return true;
  return e.cause !== undefined && e.cause !== error && timedOut(e.cause);
};
/** Re-index rounds after a page changed under its embed; a page rewritten faster than this is left to its own writes' jobs. */
const MAX_REINDEX_ROUNDS = 3;

/** Unwinds a claimed start's transaction when another run of the binding is going (r352 S4). */
class SkippedClaim extends Error {
  constructor(readonly runId: string) {
    super('Another run of the binding is going.');
  }
}

/**
 * Unwinds a transaction that holds the writer guard shared but found `firstWriteAt` unset where it
 * must mark it: marking under a shared lock can deadlock against another holder, so the work is
 * redone holding it exclusively (O2 lock preselection).
 */
class NeedsExclusiveGuard extends Error {
  constructor() {
    super('The first write must be marked under the exclusive writer guard.');
  }
}

/**
 * Unwinds a flush whose transaction deadline runs past where its run stops being live (r352 S1):
 * it is redone with `cutoff` as its deadline.
 */
class LeaseCutoff extends Error {
  constructor(readonly cutoff: number) {
    super('The flush transaction outlives its run lease.');
  }
}

/** Attempts to bound a flush by its run's lease before it is refused as retryable. */
const MAX_LEASE_BOUND_ATTEMPTS = 3;
/**
 * Taken off a redone flush's cutoff, so that a slower read of the store's clock on the next
 * attempt, which maps it earlier, doesn't unwind it again.
 */
const LEASE_CUTOFF_MARGIN_MS = 250;

/**
 * The local time (epoch ms) by which the store's clock reaches `end`. The local clock is read
 * before the store's, so the round trip only moves the result earlier, never later.
 */
async function localTimeOf(importers: KnowledgeImportersStorage, end: number): Promise<number> {
  const anchor = Date.now();
  const storeNow = (await importers.now()).getTime();
  return anchor + (end - storeNow);
}

/** Carries `admit`'s own error out of the start transaction it rolled back. */
class AdmitRefusal extends Error {
  constructor(readonly refusal: unknown) {
    super('The claim was refused.');
  }
}

/** What this host takes: sequence and body ops only over a store that has their storage. */
const localCapabilities = (storage: KnowledgeStorage): KnowledgeImporterCapabilities => ({
  contract: 2,
  sequences: !!storage.sequences,
  pageRewrites: !!storage.getCapabilities().pageRewrites,
  bodies: !!(
    storage.importers?.listPageFills &&
    storage.importers.declarePageFills &&
    storage.importers.lockPageFills &&
    storage.importers.dropPageFills &&
    storage.importers.takeEditedPageFills
  ),
});

const conflict = (code: KnowledgeImporterHostConflictError['code'], message: string) =>
  new KnowledgeImporterHostConflictError(code, message);

/** O2 run-state refusals as the host contract names them. */
function runStateConflict(error: KnowledgeImporterRunStateError): KnowledgeImporterHostConflictError {
  switch (error.reason) {
    case 'seq':
      return conflict('seq_mismatch', 'The flush seq is not the committed seq + 1.');
    case 'generation':
    case 'stale_guard':
      return conflict('stale_generation', 'The run belongs to an older writer generation.');
    default:
      return conflict('run_not_active', 'The run is not running.');
  }
}

/** Failures a resend can get past: lock and serialization aborts, deadlines, lost connections. */
function transient(error: unknown): boolean {
  const e = error as { name?: string; code?: string } | undefined;
  return (
    e?.name === 'KnowledgeTransactionDeadlineError' ||
    e?.name === 'TransactionRolledBackError' ||
    ['40001', '40P01', '55P03', '57014', '08006', '08003', 'SQLITE_BUSY', 'ECONNRESET'].includes(e?.code ?? '')
  );
}

/** How often a read of items tries again while a flush keeps changing them under it. */
const MAX_KNOWLEDGE_IMPORT_READ_ATTEMPTS = 5;

const sameNodes = (a: KnowledgeImporterNodeRecord[], b: KnowledgeImporterNodeRecord[]) => {
  const key = (nodes: KnowledgeImporterNodeRecord[]) =>
    JSON.stringify(
      nodes
        .map(({ updatedAt: _updatedAt, ...node }) => node)
        .sort((x, y) => (x.sourceId < y.sourceId ? -1 : x.sourceId > y.sourceId ? 1 : 0)),
    );
  return key(a) === key(b);
};

function hostError(error: unknown): unknown {
  if (error instanceof KnowledgeImporterHostConflictError || error instanceof KnowledgeImporterHostError) return error;
  if (error instanceof KnowledgeImporterRunStateError) return runStateConflict(error);
  const failure = new KnowledgeImporterHostError(
    'The importer host could not apply the request; nothing was applied.',
    transient(error) ? 503 : 422,
  );
  (failure as { cause?: unknown }).cause = error;
  return failure;
}

/**
 * The body as the item sent it. The page is edited once its body no longer hashes to what the sink
 * last wrote. Unedited, a body with link markers is its template, and any other body is the page body
 * without the links section the sink appended after a blank line. A node saved before body hashes
 * falls back to that section alone: such a page counts as edited only once the section changed.
 */
function sentBody(
  node: Pick<KnowledgeImporterNodeRecord, 'template' | 'linkSection' | 'bodyHash'>,
  body: string,
): { body: string; edited: boolean } {
  if (node.bodyHash && knowledgeImportBodyHash(body) !== node.bodyHash) return { body, edited: true };
  if (node.template !== null) {
    return body === node.linkSection ? { body: node.template, edited: false } : { body, edited: true };
  }
  const section = node.linkSection;
  if (section === null) return { body, edited: false };
  if (body === section) return { body: '', edited: false };
  return body.endsWith(`\n\n${section}`)
    ? { body: body.slice(0, body.length - section.length - 2), edited: false }
    : { body, edited: true };
}

const pageView = (page: KnowledgePage): KnowledgeImporterPageView => ({
  id: page.id,
  parentId: page.parentId,
  key: page.key ?? null,
  name: page.name,
  description: page.description ?? null,
  body: page.body ?? '',
  version: page.version,
  updatedAt: page.updatedAt.toISOString(),
  updatedBy: page.updatedBy.author,
});

/** A committed receipt as replayed; receipts written before the `merged` count existed read it as 0. */
const storedReceipt = (receipt: unknown): KnowledgeImporterFlushReceipt => {
  const stored = receipt as KnowledgeImporterFlushReceipt;
  return { ...stored, merged: stored.merged ?? 0 };
};

/** Sequence item counts are stored flat beside the page counts, as `items.<count>`. */
const ITEM_COUNTS = ['created', 'updated', 'unchanged', 'removed', 'refused'] as const;
const flatItemCounts = (items: KnowledgeImportItemCounts) =>
  Object.fromEntries(ITEM_COUNTS.map(key => [`items.${key}`, items[key]]));

const BODY_COUNTS = ['filled', 'skippedEdited', 'stale'] as const;
const flatBodyCounts = (bodies: KnowledgeImportBodyCounts) =>
  Object.fromEntries(BODY_COUNTS.map(key => [`bodies.${key}`, bodies[key]]));

const receiptCounts = (counts: Record<string, number>): KnowledgeImportCounts => ({
  created: counts.created ?? 0,
  updated: counts.updated ?? 0,
  unchanged: counts.unchanged ?? 0,
  moved: counts.moved ?? 0,
  removed: counts.removed ?? 0,
  stubbed: counts.stubbed ?? 0,
  merged: counts.merged ?? 0,
  refused: counts.refused ?? 0,
  ...(ITEM_COUNTS.some(key => `items.${key}` in counts)
    ? {
        items: {
          created: counts['items.created'] ?? 0,
          updated: counts['items.updated'] ?? 0,
          unchanged: counts['items.unchanged'] ?? 0,
          removed: counts['items.removed'] ?? 0,
          refused: counts['items.refused'] ?? 0,
        },
      }
    : {}),
  ...(BODY_COUNTS.some(key => `bodies.${key}` in counts)
    ? {
        bodies: {
          filled: counts['bodies.filled'] ?? 0,
          skippedEdited: counts['bodies.skippedEdited'] ?? 0,
          stale: counts['bodies.stale'] ?? 0,
        },
      }
    : {}),
});

/**
 * A run's stored finish: the normalized request, compared on replay, and the host's chaining
 * decision. `by: 'host'` marks a run the host ended (no app finish is accepted for it), and
 * `canceled` a finish admitted after a cancel, recorded as canceled whatever it reported.
 */
type StoredFinish = NormalizedKnowledgeImporterFinish & { chain: boolean; by?: 'host'; canceled?: true };

const runReceipt = (run: KnowledgeImporterRunRecord): KnowledgeImporterRunReceipt => {
  const { chain, by: _by, canceled, ...finish } = run.finish as StoredFinish;
  const reported = canceled ? { outcome: 'canceled' as const, backlog: false, error: null } : {};
  return { runId: run.id, ...finish, ...reported, counts: receiptCounts(run.counts), chain: chain ?? false };
};

/** The app's normalized request a stored finish replays against. */
const replayIdentity = (finish: unknown) => {
  const { chain: _chain, by: _by, canceled: _canceled, ...rest } = finish as StoredFinish;
  return rest;
};

/** The finish a host records for a run it ended (r352 S2/S3). */
const hostFinish = (
  run: KnowledgeImporterRunRecord,
  code: 'stopped' | 'lease_expired' | 'deadline_exceeded',
): StoredFinish => {
  const canceled = run.cancelRequestedAt !== null;
  return {
    ...normalizeKnowledgeImporterFinish({
      runId: run.id,
      generation: run.generation,
      outcome: canceled ? 'canceled' : 'failed',
      backlog: false,
      lastSeq: run.lastSeq,
      ...(canceled ? {} : { error: { code, retryable: true } }),
    }),
    chain: false,
    by: 'host',
  };
};

/**
 * A {@link KnowledgeImporterHost} over the app's own Knowledge storage: each flush is one storage
 * transaction holding its page writes, node map, state, run changes and receipt. Embeds run after
 * commit; a failed embed is a warning and never fails the flush.
 *
 * @internal Reached through `Knowledge`; the writer is Knowledge's own.
 */
export function createLocalKnowledgeImporterHost(
  writer: KnowledgeHostWriter,
  options: LocalKnowledgeImporterHostOptions,
): KnowledgeImporterServiceHost {
  const author = options.author ?? (binding => `importer:${binding.id}`);
  const leaseMs = options.leaseMs;
  const settleBudgetMs = options.settleBudgetMs ?? DEFAULT_SETTLE_BUDGET_MS;
  /** The clock leases are judged by: the store's under `leaseMs`, else this process's. */
  const clock = async (importers: KnowledgeImportersStorage) => (leaseMs !== undefined ? importers.now() : new Date());
  /** Why a running run is no longer live at `now`, or null while it is. */
  const lapsed = (
    run: KnowledgeImporterRunRecord,
    now: Date,
    after = leaseMs,
  ): 'lease_expired' | 'deadline_exceeded' | null => {
    if (run.deadlineAt && run.deadlineAt.getTime() <= now.getTime()) return 'deadline_exceeded';
    if (after !== undefined && now.getTime() >= (run.heartbeatAt ?? run.startedAt).getTime() + after) {
      return 'lease_expired';
    }
    return null;
  };
  /** Store time (epoch ms) at which a running run stops being live under `leaseMs`. */
  const liveUntil = (run: KnowledgeImporterRunRecord) =>
    Math.min(
      (run.heartbeatAt ?? run.startedAt).getTime() + (leaseMs ?? Infinity),
      run.deadlineAt?.getTime() ?? Infinity,
    );
  const listBindings = async () =>
    typeof options.bindings === 'function' ? await options.bindings() : options.bindings;

  // Runs already told their store can't place items by path; cleared when the run ends.
  const pathWarned = new Set<string>();

  const storageAndImporters = async (): Promise<{
    storage: KnowledgeStorage;
    importers: KnowledgeImportersStorage;
  }> => {
    const storage = await writer.getStorage();
    const importers = storage.importers;
    if (!importers || !storage.getCapabilities().supportsTransactions) {
      throw new KnowledgeImporterHostError('This Knowledge storage adapter does not support importers.', 501);
    }
    return { storage, importers };
  };

  const bindingFor = async (bindingId: string) => {
    const bindings = await listBindings();
    const binding = bindings.find(b => b.id === bindingId);
    if (!binding) throw new KnowledgeImporterHostError(`No importer binding "${bindingId}".`, 404);
    return binding;
  };

  /**
   * A running run's binding target, for a read-only call: refused like `heartbeat` for a run that
   * isn't running or is an older generation. `scope` is null while the target scope doesn't exist.
   */
  const readableTarget = async (runId: string, generation: number) => {
    const { storage, importers } = await storageAndImporters();
    const run = await importers.getRun(runId);
    if (!run || run.status !== 'running') throw conflict('run_not_active', 'The run is not running.');
    const guard = await importers.readWriterGuard();
    if (run.generation !== generation || guard.generation !== generation) {
      throw conflict('stale_generation', 'The run belongs to an older writer generation.');
    }
    if (run.cancelRequestedAt) throw conflict('run_not_active', 'The run was canceled.');
    if (lapsed(run, await clock(importers))) throw conflict('run_not_active', 'The run is past its lease or deadline.');
    const binding = await importers.getBinding(run.bindingId);
    if (!binding) throw conflict('run_not_active', 'The run has no binding.');
    const target = parseKnowledgeImportTarget(binding.target);
    const [scope] = await storage.getScopesByAddress([target.scope]);
    return {
      storage,
      importers,
      bindingId: run.bindingId,
      anchorPageId: binding.anchorPageId,
      target,
      scope: scope ?? null,
    };
  };

  const runEmbeds = async (storage: KnowledgeStorage, jobs: KnowledgeImportEmbedJob[]) => {
    const semantic = writer.semantic;
    if (!semantic) return;
    for (const job of jobs) {
      try {
        if (job.kind === 'remove') {
          await semantic.removePage(job.pageId);
          continue;
        }
        // Vector stores have no compare-and-set, so an embed of an older version can publish after a
        // newer write's. Re-read after publishing and index again while the page moved on (O3 §E″).
        let indexed = 0;
        for (let round = 0; round < MAX_REINDEX_ROUNDS; round++) {
          const page = await storage.getPage({ id: job.pageId, read: 'all' });
          if (!page || page.deletedAt || page.version <= indexed) break;
          await semantic.indexPage(page);
          indexed = page.version;
        }
      } catch (error) {
        writer.warn(`Knowledge importer: indexing page ${job.pageId} failed after commit: ${String(error)}`);
      }
    }
  };

  // Batch each sequence's items, then recheck after publishing. Repairs stay bounded and best effort.
  const runItemEmbeds = async (storage: KnowledgeStorage, jobs: KnowledgeImportItemEmbedJob[]) => {
    const semantic = writer.semantic;
    const sequences = storage.sequences;
    if (!semantic || !sequences) return;
    for (const job of jobs) {
      try {
        let items = await sequences.getItemsByExternalId({
          sequenceId: job.sequenceId,
          externalIds: job.externalIds,
        });
        for (let repairs = 0; items.size; repairs++) {
          const batch = [...items.values()];
          await semantic.indexItems(job.sequenceId, batch).catch(error => {
            const stored = (error as { knowledgeStoredItems?: number }).knowledgeStoredItems;
            if (stored === undefined) throw error;
            writer.warn(
              `Knowledge importer: indexing items of sequence ${job.sequenceId} failed after commit: ${String(error)}`,
            );
            // A later batch can fail after earlier vectors publish; reconcile that prefix anyway.
            items = new Map([...items].slice(0, stored));
          });
          const latest = await sequences.getItemsByExternalId({
            sequenceId: job.sequenceId,
            externalIds: [...items.keys()],
          });
          const removed = [...items].filter(([id]) => !latest.get(id) || latest.get(id)?.deletedAt);
          // A store that can't delete vectors (Astra) must not stop the repair of live items below.
          await semantic
            .removeItems(
              job.sequenceId,
              removed.map(([, item]) => item.id),
            )
            .catch(error =>
              writer.warn(
                `Knowledge importer: removing vectors of ${removed.length} removed items of sequence ${job.sequenceId} failed after commit: ${String(error)}`,
              ),
            );
          const changed = new Map(
            [...items].flatMap(([id, indexed]) => {
              const item = latest.get(id);
              return item && !item.deletedAt && item.version > indexed.version ? [[id, item] as const] : [];
            }),
          );
          if (!changed.size) break;
          if (repairs === MAX_REINDEX_ROUNDS) {
            writer.warn(
              `Knowledge importer: sequence ${job.sequenceId} items ${[...changed.keys()].join(', ')} changed during indexing; stopped after ${MAX_REINDEX_ROUNDS} repairs.`,
            );
            break;
          }
          items = changed;
        }
      } catch (error) {
        writer.warn(
          `Knowledge importer: indexing ${job.externalIds.length} items of sequence ${job.sequenceId} failed after commit: ${String(error)}`,
        );
      }
    }
  };

  /**
   * Ends the binding's running run when its runner is gone (O3 §D): past its deadline, or no
   * heartbeat within `staleRunAfterMs`. Called under the writer guard and registration lock; the run row is
   * locked and rechecked so a heartbeat that commits first keeps it alive. Its runner's later
   * flushes and finish are refused as `run_not_active`; exact replays still return receipts.
   */
  const staleAfter = leaseMs ?? options.staleRunAfterMs ?? DEFAULT_STALE_RUN_AFTER_MS;
  /**
   * Ends `run` if it isn't live; the caller holds the guard and the run's lock. The caller clears the
   * run's path-warning marker once its transaction commits: a rollback brings the run back.
   */
  const expireLocked = async (importers: KnowledgeImportersStorage, run: KnowledgeImporterRunRecord) => {
    const why = lapsed(run, await clock(importers), staleAfter);
    if (!why) return false;
    // In-process hosts keep their `stopped` code; a service host says why it ended the run.
    const finish = hostFinish(run, leaseMs !== undefined ? why : 'stopped');
    await importers.abandonRun({
      runId: run.id,
      finish,
      status: finish.outcome === 'canceled' ? 'canceled' : 'failed',
    });
    return true;
  };
  /** Ends the binding's runs that aren't live, returning the ones it ended. */
  const reclaimStaleRuns = async (importers: KnowledgeImportersStorage, bindingId: string) => {
    const ended: string[] = [];
    for (const candidate of await importers.listRuns(bindingId)) {
      if (candidate.status !== 'running') continue;
      const run = await importers.lockRun(candidate.id);
      if (!run || run.status !== 'running') continue;
      if (await expireLocked(importers, run)) ended.push(run.id);
    }
    return ended;
  };

  /**
   * Counts a settle flush that timed out, outside its rolled-back transaction. Best effort, and
   * only for a run still live by the same checks a flush passes: same generation, not canceled, not
   * past its lease or deadline. Under a lease the write is also bounded by where the locked run
   * stops being live, so a timeout caused by the lease ending never writes after it.
   */
  const countSettleTimeout = async (runId: string, generation: number) => {
    try {
      const { storage } = await storageAndImporters();
      const fenced = leaseMs !== undefined && storage.getCapabilities().enforcesTransactionDeadline === true;
      // Bounded: the flush already ran out of time, and the reply shouldn't wait on another lock.
      let deadlineAt = Date.now() + SETTLE_TIMEOUT_RECORD_MS;
      for (let attempt = 1; attempt <= MAX_LEASE_BOUND_ATTEMPTS; attempt++) {
        try {
          await storage.transaction(
            async tx => {
              const importers = tx.importers!;
              const guard = await importers.lockWriterGuard('share');
              const run = await importers.lockRun(runId);
              if (!run || run.status !== 'running' || run.cancelRequestedAt) return;
              if (run.generation !== generation || guard.generation !== generation) return;
              if (lapsed(run, await clock(importers))) return;
              if (fenced) {
                const cutoff = await localTimeOf(importers, liveUntil(run));
                if (cutoff < deadlineAt) throw new LeaseCutoff(cutoff);
              }
              const n = settleTimeouts(await importers.getState(run.bindingId), runId) + 1;
              await importers.setState(run.bindingId, { [SETTLE_TIMEOUTS_KEY]: `${runId}:${n}` });
            },
            { deadlineAt },
          );
          return;
        } catch (error) {
          if (!(error instanceof LeaseCutoff)) throw error;
          deadlineAt = error.cutoff - LEASE_CUTOFF_MARGIN_MS;
          if (deadlineAt <= Date.now()) return;
        }
      }
    } catch (error) {
      writer.warn(`Knowledge importer: recording a settle timeout for run ${runId} failed: ${String(error)}`);
    }
  };

  return {
    async startRun(
      bindingId: string,
      start?: KnowledgeImporterServiceStartOptions,
    ): Promise<KnowledgeImporterRunStart> {
      const binding = await bindingFor(bindingId);
      const runId = start?.runId ?? randomUUID();
      const claimed = start?.admit !== undefined || start?.generation !== undefined;
      try {
        const { scope } = parseKnowledgeImportTarget(binding.target);
        const { storage, importers: rootImporters } = await storageAndImporters();
        // Saved before, not inside, the start transaction: a refused change starts nothing.
        const declared = options.propertySchemas?.(binding.importer);
        if (declared && Object.keys(declared).length > 0) {
          try {
            await storage.saveImporterSchemas({ importer: binding.importer, propertySchemas: { ...declared } });
          } catch (error) {
            if (error instanceof KnowledgeUnsupportedCapabilityError)
              throw conflict('unsupported', 'The host does not support importer schema persistence.');
            throw error;
          }
          writer.invalidateSchemas();
        }
        // O2 preselection: exclusive only until the first write is marked, chosen before locking.
        let exclusive = !(await rootImporters.readWriterGuard()).firstWriteAt;
        // Declarations are read now: inside the transaction the scope is materialized through it alone.
        await writer.runtime.resolve();
        const attempt = () =>
          storage.transaction(async tx => {
            const importers = tx.importers!;
            const guard = await importers.lockWriterGuard(exclusive ? 'update' : 'share');
            if (
              claimed &&
              (guard.activePath !== 'new' || (start?.generation !== undefined && guard.generation !== start.generation))
            ) {
              throw conflict('stale_generation', 'The claim belongs to another writer generation or write path.');
            }
            await importers.registerBinding({ id: binding.id, importer: binding.importer, target: binding.target });
            const ended = await reclaimStaleRuns(importers, binding.id);
            // r352 S4: the claim, the scope and the run row commit together or not at all.
            if (start?.admit) {
              try {
                // The adapter's own view: its transaction helpers find it by identity.
                await start.admit(unwrapKnowledgeStorage(tx));
              } catch (error) {
                throw new AdmitRefusal(error);
              }
            }
            const { wrote } = await writer.runtime.materializeScopeIn(tx, scope, { author: author(binding) });
            if (wrote && !guard.firstWriteAt) {
              if (!exclusive) throw new NeedsExclusiveGuard();
              await importers.markFirstWrite();
            }
            const run = await importers.startRun({
              bindingId: binding.id,
              runId,
              generation: guard.generation,
              ...(start?.fireKey !== undefined ? { fireKey: start.fireKey } : {}),
              ...(start?.deadline !== undefined ? { deadlineAt: new Date(start.deadline) } : {}),
            });
            if (run.status !== 'started' && start?.admit) throw new SkippedClaim(run.run.id);
            const saved: Record<string, string> = run.status === 'started' ? await importers.getState(binding.id) : {};
            const state: Record<string, string> = Object.fromEntries(
              Object.entries(saved).filter(([key]) => !key.startsWith(RESERVED_STATE_PREFIX)),
            );
            return { run, state, ended };
          });
        let result: Awaited<ReturnType<typeof attempt>>;
        try {
          result = await attempt();
        } catch (error) {
          if (!(error instanceof NeedsExclusiveGuard)) throw error;
          // The first write was cleared since it was read (a reset or a writer-generation advance):
          // redo the start, `admit` included, under the exclusive guard.
          exclusive = true;
          result = await attempt();
        }
        for (const runId of result.ended) pathWarned.delete(runId);
        if (result.run.status !== 'started') return { status: 'skipped', runId: result.run.run.id };
        return {
          status: 'started',
          runId: result.run.run.id,
          generation: result.run.run.generation,
          state: result.state,
          lastSeq: result.run.run.lastSeq,
          binding,
          capabilities: localCapabilities(storage),
        };
      } catch (error) {
        if (error instanceof SkippedClaim) return { status: 'skipped', runId: error.runId };
        if ((error as Error | undefined)?.name === 'KnowledgeImporterBindingConflictError') {
          throw new KnowledgeImporterHostError(
            `Importer binding "${binding.id}" was recorded with another importer or target.`,
            409,
          );
        }
        if (error instanceof TypeError) throw new KnowledgeImporterHostError(error.message, 400);
        // The caller's own refusal reaches it unchanged, not as a storage failure.
        if (error instanceof AdmitRefusal) throw error.refusal;
        throw hostError(error);
      }
    },

    async flush(flush: KnowledgeImporterFlush): Promise<KnowledgeImporterFlushReceipt> {
      let body: ReturnType<typeof parseKnowledgeImporterFlushBody>;
      try {
        body = parseKnowledgeImporterFlushBody(flush);
      } catch (error) {
        throw new KnowledgeImporterHostError(`Malformed flush: ${(error as Error).message}`, 400);
      }
      const reserved = Object.keys(body.state ?? {}).find(key => key.startsWith(RESERVED_STATE_PREFIX));
      if (reserved !== undefined) {
        throw new KnowledgeImporterHostError(`Malformed flush: state key "${reserved}" is reserved for the host.`, 400);
      }
      const digest = await knowledgeImporterFlushDigest(body);
      if (digest !== flush.digest) throw conflict('digest_mismatch', 'The digest does not match the flush content.');

      const { storage, importers: rootImporters } = await storageAndImporters();
      const flushStarted = Date.now();
      const budgetAt = flushStarted + (options.flushBudgetMs ?? DEFAULT_FLUSH_BUDGET_MS);
      // Measure the transaction, including retries under a shorter lease. The final stage includes rollback.
      const elapsed = { begin: 0, locks: 0, checks: 0, pages: 0, items: 0, receipt: 0 };
      let stage: keyof typeof elapsed = 'begin';
      let since = performance.now();
      const enter = (next: keyof typeof elapsed) => {
        const now = performance.now();
        elapsed[stage] += now - since;
        since = now;
        stage = next;
      };
      // Keep the last write attempt's counters outside its transaction so rollback cannot erase them.
      let currentWrite: { tx: KnowledgeStorage; work: ImportWork } | undefined;
      const warnTimeout = (error: unknown, failedStage = stage) => {
        if (timedOut(error)) {
          enter(stage);
          const timings = Object.entries(elapsed)
            .map(([name, ms]) => `${name}Ms=${Math.round(ms)}`)
            .join(' ');
          const counters = currentWrite
            ? ` fallbackReason=${currentWrite.work.fallbackReason} moves=${currentWrite.work.moves} linkingVisits=${currentWrite.work.linkingVisits} sqlStatements=${currentWrite.tx.getTransactionStatementCount?.() ?? 'unknown'}`
            : '';
          writer.warn(
            `Knowledge importer flush timeout: run=${flush.runId} seq=${flush.seq} stage=${failedStage} ${timings}${counters}`,
          );
        }
      };
      // A committed receipt never changes, so its replay must not depend on the run still being live:
      // a lost ack is resent after the run's deadline or after it finished. Look it up first, bounded by
      // the flush budget alone.
      const replayed = await storage
        .transaction(tx => tx.importers!.getFlush(flush.runId, flush.generation, flush.seq), { deadlineAt: budgetAt })
        .catch(error => {
          warnTimeout(error);
          throw hostError(error);
        });
      if (replayed) {
        if (replayed.digest !== digest) throw conflict('digest_mismatch', 'This seq was committed with other content.');
        return storedReceipt(replayed.receipt);
      }
      const pageOps: KnowledgeImporterPageOp[] = [];
      const sequenceOps: KnowledgeImporterSequenceOp[] = [];
      const fills: KnowledgeImportBodyFill[] = [];
      // Declared items whose text is still to come, unless a later op in the flush says otherwise.
      const awaiting = new Set<string>();
      for (const op of body.ops) {
        if (isKnowledgeImporterSequenceOp(op)) sequenceOps.push(op);
        else if (op.op === 'fillBody') {
          const { op: _op, ...fill } = op;
          fills.push(fill);
        } else if (op.op === 'declareBody') {
          awaiting.add(op.item.sourceId);
          pageOps.push({ op: 'declare', item: op.item });
        } else {
          if (op.op !== 'declare') awaiting.delete(op.op === 'remove' ? op.sourceId : op.item.sourceId);
          pageOps.push(op);
        }
      }
      const bodyOps = body.ops.some(isKnowledgeImporterBodyOp);
      // A store without sequence storage takes no sequence items or declarations: the whole flush is
      // refused before anything applies.
      const declaresSequence = pageOps.some(op => op.op !== 'remove' && op.item.sequence);
      if ((sequenceOps.length > 0 || declaresSequence) && !storage.sequences) {
        throw conflict('unsupported', 'This host takes no sequences; nothing in the flush was applied.');
      }
      if (bodyOps && !localCapabilities(storage).bodies) {
        throw conflict('unsupported', 'This host takes no text for pages saved before it; nothing was applied.');
      }
      const [peek, peekRun] = await Promise.all([
        rootImporters.readWriterGuard(),
        rootImporters.getRun(flush.runId),
      ]).catch(error => {
        warnTimeout(error);
        throw hostError(error);
      });
      if (leaseMs === undefined && peekRun?.deadlineAt && peekRun.deadlineAt.getTime() <= Date.now()) {
        throw conflict('run_not_active', 'The run is past its deadline.');
      }
      // Resolved before the transaction, since a bindings function may do its own I/O, but only
      // surfaced once the locked checks below find new work: a concurrent identical flush may commit
      // meanwhile, and its replay must not depend on the bindings function.
      const resolvedAuthor: { author: string } | { error: unknown } = peekRun
        ? await bindingFor(peekRun.bindingId)
            .then(binding => ({ author: author(binding) }))
            .catch((error: unknown) => ({ error }))
        : { error: conflict('run_not_active', 'The run is not running.') };
      // One absolute deadline for the whole write transaction (O3 §C‴), capped by the run's.
      let deadlineAt = Math.min(budgetAt, peekRun?.deadlineAt?.getTime() ?? Infinity);
      // r352 S1 fence: under a lease, the transaction also stops where the run stops being live. The
      // peeked run only gives a first guess; the locked run decides, and a transaction whose deadline
      // runs past it is redone with that cutoff before it writes (`LeaseCutoff` below).
      const fenced = leaseMs !== undefined && storage.getCapabilities().enforcesTransactionDeadline === true;
      if (fenced && peekRun) {
        const cutoff = await localTimeOf(rootImporters, liveUntil(peekRun)).catch(error => {
          warnTimeout(error);
          throw hostError(error);
        });
        // A cutoff already past is left to the locked check, after the receipt recheck.
        if (cutoff > Date.now()) deadlineAt = Math.min(deadlineAt, cutoff);
      }
      let embeds: KnowledgeImportEmbedJob[] = [];
      let itemEmbeds: KnowledgeImportItemEmbedJob[] = [];
      // Only a timeout after the settle slice started counts against settling (O3 §C″).
      let settling = false;
      // Logged once the flush commits: a rollback after the op-by-op save applies nothing.
      let fallbackWarning: string | undefined;
      let pathsUnsupported = false;
      try {
        const write = (deadlineAt: number) =>
          storage.transaction(
            async tx => {
              const work: ImportWork = { moves: 0, linkingVisits: 0, fallbackReason: 'none' };
              currentWrite = { tx: unwrapKnowledgeStorage(tx), work };
              enter('locks');
              await tx.lockStructure();
              fallbackWarning = undefined;
              pathsUnsupported = false;
              const importers = tx.importers!;
              // Guard before run (O2 lock order); exclusive only until the first write is marked.
              const guard = await importers.lockWriterGuard(peek.firstWriteAt ? 'share' : 'update');
              const run = await importers.lockRun(flush.runId);
              enter('checks');
              const stored = await importers.getFlush(flush.runId, flush.generation, flush.seq);
              if (stored) {
                if (stored.digest !== digest) {
                  throw conflict('digest_mismatch', 'This seq was committed with other content.');
                }
                return storedReceipt(stored.receipt);
              }
              if (!run || run.status !== 'running') throw conflict('run_not_active', 'The run is not running.');
              if (run.generation !== flush.generation || guard.generation !== flush.generation) {
                throw conflict('stale_generation', 'The run belongs to an older writer generation.');
              }
              if (run.cancelRequestedAt) throw conflict('run_not_active', 'The run was canceled.');
              if (lapsed(run, await clock(importers))) {
                throw conflict('run_not_active', 'The run is past its lease or deadline.');
              }
              if (fenced) {
                // Mapped from the locked run, which no heartbeat can renew while this holds its lock.
                const cutoff = await localTimeOf(importers, liveUntil(run));
                if (cutoff < deadlineAt) throw new LeaseCutoff(cutoff);
              }
              if (flush.seq !== run.lastSeq + 1)
                throw conflict('seq_mismatch', 'The flush seq is not the committed seq + 1.');

              if ('error' in resolvedAuthor) throw resolvedAuthor.error;
              const binding = await importers.getBinding(run.bindingId, { checkRefusals: true });
              if (!binding) throw conflict('run_not_active', 'The run has no binding.');
              const [scope] = await tx.getScopesByAddress([parseKnowledgeImportTarget(binding.target).scope]);
              if (!scope) throw new KnowledgeImporterHostError('The binding target scope does not exist.', 503);
              const hostState = await importers.getState(binding.id);
              const timeouts = settleTimeouts(hostState, run.id);
              const restart = hostState[KNOWLEDGE_IMPORT_SETTLE_RESTART_KEY] ?? '';
              const restarting = restart !== (hostState[KNOWLEDGE_IMPORT_SETTLE_SEEN_KEY] ?? '');
              const declared = options.propertySchemas?.(binding.importer);
              const names = new Set(
                pageOps.flatMap(op =>
                  op.op !== 'remove' && op.item.rewriteFrom && op.item.schema ? [op.item.schema] : [],
                ),
              );
              let registrations: Record<string, unknown> | undefined;
              if (names.size) {
                if (!storage.getCapabilities().pageRewrites)
                  throw conflict('unsupported', 'Page rewrites are not supported.');
                registrations = await tx.getSchemas();
                for (const name of names) {
                  const fullName = `${binding.importer}/${name}`;
                  const expected = declared && Object.hasOwn(declared, name) ? declared[name] : undefined;
                  const actual = Object.hasOwn(registrations, fullName)
                    ? readKnowledgeRegistration(registrations[fullName], fullName)
                    : undefined;
                  if (
                    !expected ||
                    !actual ||
                    actual.revision !== expected.revision ||
                    !!actual.strict !== !!expected.strict
                  ) {
                    writer.warn(
                      `Knowledge importer: ${fullName} changed before rewrite (declared ${expected?.revision}, registered ${actual?.revision}).`,
                    );
                    throw conflict('schema_changed', 'Importer schema changed before rewrite. Start a new run.');
                  }
                }
              }
              enter('pages');
              const applied = await applyKnowledgeImportFlush({
                work,
                schemas: writer.schemas,
                registrations,
                storage: tx,
                importers,
                binding,
                scope,
                runId: run.id,
                ops: pageOps.map(op => {
                  if (op.op === 'remove' || !declared || !op.item.schema || !Object.hasOwn(declared, op.item.schema))
                    return op;
                  const schema = `${binding.importer}/${op.item.schema}`;
                  return op.op === 'upsert'
                    ? { op: 'upsert' as const, item: { ...op.item, schema } }
                    : { op: 'declare' as const, item: { ...op.item, schema } };
                }),
                awaiting,
                ...(fills.length ? { fills } : {}),
                provenance: { author: resolvedAuthor.author },
                // After a settle slice timed out, the next uses half as many nodes; after three in a
                // row the run stops settling (O3 §C″).
                ...(timeouts < SETTLE_MAX_TIMEOUTS
                  ? {
                      settle: {
                        // Another binding queued repairs that may sit before the saved cursor.
                        after: restarting ? null : hostState[SETTLE_CURSOR_KEY] || null,
                        candidates: Math.max(1, SETTLE_CANDIDATES >> timeouts),
                        moves: SETTLE_MOVES,
                        until: Math.min(Date.now() + settleBudgetMs, deadlineAt),
                        onStart: () => {
                          settling = true;
                        },
                        state: hostState,
                      },
                    }
                  : {}),
              });
              if (applied.fallback) {
                fallbackWarning = `Knowledge importer: flush ${flush.seq} of run ${run.id} saved op by op instead of batched (${applied.fallback})`;
              }
              pathsUnsupported = !!applied.pathsUnsupported;
              // Sequence declarations and items land after the pages they name, in the same transaction.
              const refusedPages = new Set(applied.refused.map(refusal => refusal.sourceId));
              // A sequence write that runs out of time is not the settle pass's timeout; a deadline at
              // commit still is, as the settle work it rolls back may be what ran long.
              const wasSettling = settling;
              settling = false;
              enter('items');
              const sequenced = await applyKnowledgeImportSequenceOps({
                storage: tx,
                importers,
                bindingId: binding.id,
                importer: binding.importer,
                declared,
                // From the op that wins for each page, as the page sink applies them.
                declarations: coalesceKnowledgeImportOps(pageOps).flatMap(op =>
                  op.op !== 'remove' && op.item.sequence && !refusedPages.has(op.item.sourceId) ? [op.item] : [],
                ),
                ops: sequenceOps,
                writtenBy: resolvedAuthor.author,
                schema: name => writer.schema(name),
              });
              enter('receipt');
              settling = wasSettling;
              // Pages a person saved since the last run are reported by the first flush of this one.
              const edited =
                bodyOps || flush.seq === 1
                  ? ((await importers.takeEditedPageFills?.(knowledgeImportBodyQueue(binding.id))) ?? 0)
                  : 0;
              const bodies =
                applied.bodies || edited
                  ? {
                      filled: applied.bodies?.filled ?? 0,
                      skippedEdited: (applied.bodies?.skippedEdited ?? 0) + edited,
                      stale: applied.bodies?.stale ?? 0,
                    }
                  : undefined;
              const refused = [...applied.refused, ...sequenced.refused];
              const settled = applied.settle;
              const hostUpdates: Record<string, string> = {};
              if (settled && (settled.cursor ?? '') !== (hostState[SETTLE_CURSOR_KEY] ?? '')) {
                hostUpdates[SETTLE_CURSOR_KEY] = settled.cursor ?? '';
              }
              if (timeouts > 0 && timeouts < SETTLE_MAX_TIMEOUTS) hostUpdates[SETTLE_TIMEOUTS_KEY] = '';
              // Only a slice that ran from the start has seen the repairs queued before this flush read
              // the state; a restart requested since then still differs and starts the next one over.
              if (restarting && settled?.fromStart) hostUpdates[KNOWLEDGE_IMPORT_SETTLE_SEEN_KEY] = restart;
              if (applied.itemLinksPending !== undefined) {
                hostUpdates[KNOWLEDGE_IMPORT_ITEM_LINKS_PENDING_KEY] = applied.itemLinksPending;
              } else if (applied.itemLinksAdded) {
                const saved = hostState[KNOWLEDGE_IMPORT_ITEM_LINKS_PENDING_KEY];
                hostUpdates[KNOWLEDGE_IMPORT_ITEM_LINKS_PENDING_KEY] = JSON.stringify(
                  saved
                    ? mergeKnowledgeItemLinkTargets(JSON.parse(saved), applied.itemLinksAdded)
                    : applied.itemLinksAdded,
                );
              }
              const state = { ...body.state, ...hostUpdates };
              if (Object.keys(state).length) await importers.setState(binding.id, state);
              if (importers.recordRefusals && (refused.length > 0 || binding.hasRefusals !== false)) {
                await importers.recordRefusals({
                  bindingId: binding.id,
                  importer: binding.importer,
                  runId: run.id,
                  refused: refused.map(r => ({
                    sourceId: storableText(r.sourceId),
                    externalId: r.externalId === undefined ? null : storableText(r.externalId),
                    reason: r.reason,
                    field: r.field ?? null,
                  })),
                  accepted: [
                    ...applied.accepted.map(page => ({
                      ...page,
                      externalId: null,
                      declared: sequenced.declared.has(page.sourceId),
                    })),
                    ...sequenced.accepted,
                  ].map(r => ({
                    ...r,
                    sourceId: storableText(r.sourceId),
                    externalId: r.externalId === null ? null : storableText(r.externalId),
                  })),
                });
              }
              const changes = applied.changes.map(change => ({ runId: run.id, ...change }));
              if (importers.recordRunChanges) await importers.recordRunChanges(changes);
              else for (const change of changes) await importers.recordRunChange(change);
              const receipt: KnowledgeImporterFlushReceipt = {
                seq: flush.seq,
                ...applied.counts,
                ...(sequenceOps.length > 0 ? { items: sequenced.items } : {}),
                ...(bodies ? { bodies } : {}),
                refused: refused.map(({ sourceId, externalId, reason }) => ({
                  sourceId: storableText(sourceId),
                  ...(externalId !== undefined ? { externalId: storableText(externalId) } : {}),
                  reason,
                })),
                pending: settled?.pending ?? false,
                ...(settled?.linksPending ? { linksPending: settled.linksPending } : {}),
                ...(applied.fallback ? { fallback: applied.fallback } : {}),
              };
              await importers.recordFlush({
                runId: run.id,
                generation: flush.generation,
                seq: flush.seq,
                digest,
                receipt,
                counts: {
                  ...applied.counts,
                  ...(sequenceOps.length > 0 ? flatItemCounts(sequenced.items) : {}),
                  ...(bodies ? flatBodyCounts(bodies) : {}),
                  refused: refused.length,
                  settled: settled?.settled ?? 0,
                  ...(applied.linksRepaired ? { linksRepaired: applied.linksRepaired } : {}),
                  ...(applied.itemsRepaired ? { itemsRepaired: applied.itemsRepaired } : {}),
                  ...(applied.fallback ? { fallbacks: 1 } : {}),
                },
              });
              if ((applied.applied || sequenced.applied) && !guard.firstWriteAt) await importers.markFirstWrite();
              embeds = applied.embeds;
              itemEmbeds = sequenced.embeds;
              return receipt;
            },
            { deadlineAt },
          );
        let receipt: KnowledgeImporterFlushReceipt | undefined;
        for (let attempt = 1; receipt === undefined; attempt++) {
          try {
            currentWrite = undefined;
            enter('begin');
            receipt = await write(deadlineAt);
          } catch (error) {
            // A binding error surfaced under the lock was captured before transaction entry.
            warnTimeout(error, 'error' in resolvedAuthor && error === resolvedAuthor.error ? 'begin' : stage);
            if (!(error instanceof LeaseCutoff)) throw error;
            if (attempt >= MAX_LEASE_BOUND_ATTEMPTS) {
              throw new KnowledgeImporterHostError('The flush could not be bounded by its run lease; resend it.', 503);
            }
            deadlineAt = Math.min(budgetAt, error.cutoff - LEASE_CUTOFF_MARGIN_MS);
          }
        }
        if (fallbackWarning) writer.warn(fallbackWarning);
        if (pathsUnsupported && !pathWarned.has(flush.runId)) {
          pathWarned.add(flush.runId);
          writer.warn(
            `Knowledge importer: run ${flush.runId} refused items placed by path or key: placing them needs a store that supports page re-key; ${Object.getPrototypeOf(storage).constructor.name} does not`,
          );
        }
        await runEmbeds(storage, embeds);
        await runItemEmbeds(storage, itemEmbeds);
        return receipt;
      } catch (error) {
        if (settling && timedOut(error)) await countSettleTimeout(flush.runId, flush.generation);
        throw hostError(error);
      }
    },

    async heartbeat(runId: string, generation: number): Promise<{ cancel: boolean }> {
      try {
        const { storage, importers } = await storageAndImporters();
        if (leaseMs === undefined) {
          const run = await importers.heartbeat(runId);
          return { cancel: !run || run.generation !== generation || run.cancelRequestedAt !== null };
        }
        // r352 S1: renewed only when admitted under the run's lock, by the store's clock, so a
        // lapsed run is never revived, even by a heartbeat that takes the lock before the sweep.
        return await storage.transaction(async tx => {
          const locked = tx.importers!;
          const guard = await locked.lockWriterGuard('share');
          const run = await locked.lockRun(runId);
          if (!run || run.status !== 'running') throw conflict('run_not_active', 'The run is not running.');
          if (run.generation !== generation || guard.generation !== generation) {
            throw conflict('stale_generation', 'The run belongs to an older writer generation.');
          }
          if (lapsed(run, await clock(locked)))
            throw conflict('run_not_active', 'The run is past its lease or deadline.');
          if (run.cancelRequestedAt) return { cancel: true };
          await locked.heartbeat(runId);
          return { cancel: false };
        });
      } catch (error) {
        throw hostError(error);
      }
    },

    async readFingerprints({ runId, generation, sourceIds }) {
      if (sourceIds.length > MAX_KNOWLEDGE_IMPORT_FINGERPRINT_READ) {
        throw new KnowledgeImporterHostError(
          `Read at most ${MAX_KNOWLEDGE_IMPORT_FINGERPRINT_READ} fingerprints at a time.`,
          400,
        );
      }
      try {
        const { storage, importers } = await storageAndImporters();
        const run = await importers.getRun(runId);
        if (!run || run.status !== 'running') throw conflict('run_not_active', 'The run is not running.');
        if (run.generation !== generation) {
          throw conflict('stale_generation', 'The run belongs to an older writer generation.');
        }
        const unique = [...new Set(sourceIds)];
        const nodes = (
          importers.getNodes
            ? await importers.getNodes(run.bindingId, unique)
            : (await Promise.all(unique.map(id => importers.getNode(run.bindingId, id)))).filter(n => !!n)
        ).filter(node => typeof node.fingerprint === 'string' && !node.stub);
        if (!nodes.length) return {};
        // Only items whose page is still live in the target scope (as the sink's stateOf): a page a
        // person deleted, merged away or moved out reads as no fingerprint, so the importer sends the
        // item again and the sink recreates it.
        const binding = await importers.getBinding(run.bindingId);
        if (!binding) throw conflict('run_not_active', 'The run has no binding.');
        const [scope] = await storage.getScopesByAddress([parseKnowledgeImportTarget(binding.target).scope]);
        if (!scope) return {};
        const pageIds = nodes.map(node => node.pageId);
        const pages = await storage.getPages({ ids: pageIds, read: 'all' });
        const live = new Set(
          pages.filter(page => !page.deletedAt && !page.mergedInto && page.scopeId === scope.id).map(page => page.id),
        );
        // No prototype, so a sourceId such as `__proto__` is a key like any other.
        const out: Record<string, string> = Object.create(null);
        for (const node of nodes) if (live.has(node.pageId)) out[node.sourceId] = node.fingerprint!;
        return out;
      } catch (error) {
        throw hostError(error);
      }
    },

    async listBodies({ runId, generation, limit = MAX_KNOWLEDGE_IMPORT_BODY_LIST, cursor }) {
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_KNOWLEDGE_IMPORT_BODY_LIST) {
        throw new KnowledgeImporterHostError(`limit must be 1 to ${MAX_KNOWLEDGE_IMPORT_BODY_LIST}.`, 400);
      }
      try {
        const { importers, bindingId } = await readableTarget(runId, generation);
        if (!importers.listPageFills) {
          throw conflict('unsupported', 'This host keeps no list of pages waiting for their text.');
        }
        const { items, next } = await importers.listPageFills({
          ...knowledgeImportBodyQueue(bindingId),
          limit,
          ...(cursor !== undefined ? { after: cursor } : {}),
        });
        return {
          items: items.map(page => ({ sourceId: page.sourceId, ticket: knowledgeImportBodyTicket(page) })),
          ...(next !== null ? { nextCursor: next } : {}),
        };
      } catch (error) {
        throw hostError(error);
      }
    },

    async readItems({ runId, generation, sourceIds }) {
      const unique = [...new Set(sourceIds)];
      if (unique.length > MAX_KNOWLEDGE_IMPORT_ITEM_READ) {
        throw new KnowledgeImporterHostError(`Read at most ${MAX_KNOWLEDGE_IMPORT_ITEM_READ} items at a time.`, 400);
      }
      try {
        const { storage, importers, scope, bindingId } = await readableTarget(runId, generation);
        // No prototype, so a sourceId such as `__proto__` is a key like any other.
        const out: Record<string, KnowledgeImporterItemView> = Object.create(null);
        if (!scope || !unique.length) return out;
        const readNodes = async () =>
          importers.getNodes
            ? await importers.getNodes(bindingId, unique)
            : (await Promise.all(unique.map(id => importers.getNode(bindingId, id)))).filter(n => !!n);
        const readPages = async (of: KnowledgeImporterNodeRecord[]) =>
          new Map(
            (await Promise.all(of.map(node => storage.getPage({ id: node.pageId, read: 'all' })))).flatMap(page =>
              page ? [[page.id, page] as const] : [],
            ),
          );
        // Nodes and pages are separate reads, and a flush can commit between them. Every flush that
        // writes a body saves its node too, so the pages match the nodes once the nodes read the same
        // after the pages as before them.
        let nodes = await readNodes();
        let pages = await readPages(nodes);
        for (let attempt = 1; ; attempt++) {
          const again = await readNodes();
          if (sameNodes(nodes, again)) break;
          if (attempt >= MAX_KNOWLEDGE_IMPORT_READ_ATTEMPTS) {
            throw new KnowledgeImporterHostError('The items changed while they were read; read them again.', 503);
          }
          nodes = again;
          pages = await readPages(nodes);
        }
        if (!nodes.length) return out;
        for (const node of nodes) {
          const page = pages.get(node.pageId);
          // Inside the target scope only, so the read never shows a page the scope's viewer can't see.
          // As the sink's stateOf: merged first (a merged page is also deleted), else deleted is gone.
          if (!page || page.scopeId !== scope.id) continue;
          const merged = !!page.mergedInto;
          if (!merged && page.deletedAt) continue;
          const state = merged ? 'merged' : node.stub ? 'stub' : 'live';
          const sent = state === 'live' ? sentBody(node, page.body ?? '') : null;
          out[node.sourceId] = {
            pageId: node.pageId,
            kind: node.kind,
            state,
            name: merged ? null : page.name,
            parent: node.parentSourceId,
            links: node.links.map(link => ({
              sourceId: link.sourceId,
              ...(link.rel !== null ? { rel: link.rel } : {}),
            })),
            fingerprint: node.fingerprint ?? null,
            body: sent ? (sent.edited ? (page.body ?? '') : sent.body) : null,
            edited: sent?.edited ?? false,
          };
        }
        return out;
      } catch (error) {
        throw hostError(error);
      }
    },

    async readKnowledge({ runId, generation, read: request }) {
      const limitOf = (limit: number | undefined) => {
        if (limit === undefined) return MAX_KNOWLEDGE_IMPORT_KNOWLEDGE_LIST;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_KNOWLEDGE_IMPORT_KNOWLEDGE_LIST) {
          throw new KnowledgeImporterHostError(
            `limit must be a whole number from 1 to ${MAX_KNOWLEDGE_IMPORT_KNOWLEDGE_LIST}.`,
            400,
          );
        }
        return limit;
      };
      const limit = request.op === 'getPage' ? undefined : limitOf(request.limit);
      try {
        const { storage, scope, target, anchorPageId } = await readableTarget(runId, generation);
        // `importer:<bindingId>` holds viewer on the target scope and nothing else: reads go through
        // the store's own read check with just that scope. Within it, only the target page and the
        // pages under it are the binding's to read; any other page reads as missing.
        if (!scope) {
          if (request.op === 'getPage') return { op: 'getPage', page: null };
          if (request.op === 'listPages') return { op: 'listPages', pages: [] };
          return { op: 'pageActivity', events: [] };
        }
        const read: KnowledgeReadScope = { addresses: [target.scope], prefixes: [], children: [] };
        const live = (page: KnowledgePage | null) =>
          page && page.scopeId === scope.id && !page.deletedAt && !page.mergedInto ? page : null;
        // The sink writes under the pinned anchor wherever a person moved it, so reads follow it too.
        // A pinned anchor that is gone reads as nothing until a flush makes it again: whatever page now
        // sits at the configured path isn't the binding's yet.
        const anchor = anchorPageId
          ? live(await storage.getPage({ id: anchorPageId, read }))
          : await storage.getPageByPath({ scopeId: scope.id, path: target.path, read });
        const inTarget = async (page: KnowledgePage | null) => {
          const at = live(page);
          if (!at || !live(anchor)) return null;
          if (at.id === anchor!.id) return at;
          const parents = at.parentId ? await storage.getPageParents({ parentId: at.parentId, read }) : [];
          return parents.some(parent => parent.id === anchor!.id) ? at : null;
        };
        if (request.op === 'getPage') {
          const page =
            'id' in request
              ? await storage.getPage({ id: request.id, read })
              : request.path.length
                ? await storage.getPageByPath({ scopeId: scope.id, path: request.path, read })
                : null;
          const visible = await inTarget(page);
          return { op: 'getPage', page: visible ? pageView(visible) : null };
        }
        if (request.op === 'listPages') {
          const under = request.under
            ? await inTarget(await storage.getPage({ id: request.under, read }))
            : live(anchor);
          if (!under) return { op: 'listPages', pages: [] };
          const out = await storage.listChildPages({
            parentId: under.id,
            read,
            limit,
            ...(request.cursor ? { cursor: request.cursor } : {}),
          });
          return {
            op: 'listPages',
            pages: out.pages.flatMap(page => (live(page) ? [pageView(page)] : [])),
            ...(out.nextCursor ? { nextCursor: out.nextCursor } : {}),
          };
        }
        if (!(await inTarget(await storage.getPage({ id: request.pageId, read }))))
          return { op: 'pageActivity', events: [] };
        const out = await storage.listPageActivity({
          read,
          pageId: request.pageId,
          limit,
          ...(request.cursor ? { cursor: request.cursor } : {}),
        });
        return {
          op: 'pageActivity',
          events: out.events.map(event => ({
            id: event.id,
            action: event.action,
            pageId: event.pageId,
            noteId: event.noteId ?? null,
            author: event.provenance.author,
            at: event.createdAt.toISOString(),
          })),
          ...(out.nextCursor ? { nextCursor: out.nextCursor } : {}),
        };
      } catch (error) {
        throw hostError(error);
      }
    },

    async requestCancel(runId: string) {
      const { storage } = await storageAndImporters();
      try {
        // r352 S5: the same lock order as finish, so a cancel and a finish serialize.
        return await storage.transaction(async tx => {
          const importers = tx.importers!;
          await importers.lockWriterGuard('share');
          const run = await importers.lockRun(runId);
          if (!run) return null;
          if (run.status !== 'running') return { status: run.status };
          await importers.requestCancel(runId);
          return { status: run.status };
        });
      } catch (error) {
        throw hostError(error);
      }
    },

    async retireBinding(bindingId: string) {
      const { storage } = await storageAndImporters();
      try {
        // Under the writer guard, like a flush: one in flight commits before this, or finds its run gone.
        await storage.transaction(async tx => {
          await tx.importers!.lockWriterGuard('share');
          await tx.importers!.retireBinding(bindingId);
        });
      } catch (error) {
        throw hostError(error);
      }
    },

    async expireRuns() {
      const { storage, importers: root } = await storageAndImporters();
      const expired: string[] = [];
      try {
        const candidates: string[] = [];
        for (const stored of await root.listBindings()) {
          for (const run of await root.listRuns(stored.id)) if (run.status === 'running') candidates.push(run.id);
        }
        for (const runId of candidates) {
          const ended = await storage.transaction(async tx => {
            const importers = tx.importers!;
            await importers.lockWriterGuard('share');
            const run = await importers.lockRun(runId);
            return !!run && run.status === 'running' && (await expireLocked(importers, run));
          });
          if (ended) {
            expired.push(runId);
            pathWarned.delete(runId);
          }
        }
        return { expired };
      } catch (error) {
        throw hostError(error);
      }
    },

    async readRun(runId: string) {
      const { importers } = await storageAndImporters();
      const run = await importers.getRun(runId);
      if (!run) return null;
      return { status: run.status, receipt: run.status === 'running' || !run.finish ? null : runReceipt(run) };
    },

    async finishRun(request: KnowledgeImporterFinishRequest): Promise<KnowledgeImporterRunReceipt> {
      let normalized: NormalizedKnowledgeImporterFinish;
      try {
        normalized = normalizeKnowledgeImporterFinish(request);
      } catch (error) {
        throw new KnowledgeImporterHostError(`Malformed finish: ${(error as Error).message}`, 400);
      }
      const { storage } = await storageAndImporters();
      try {
        const receipt = await storage.transaction(async tx => {
          const importers = tx.importers!;
          const guard = await importers.lockWriterGuard('share');
          const run = await importers.lockRun(request.runId);
          if (!run) throw conflict('run_not_active', 'No such run.');
          if (run.finish !== null) {
            // r352 S3: the app never finished a run the host ended, so no app finish matches it.
            if ((run.finish as StoredFinish).by === 'host') {
              throw conflict('run_not_active', 'The host ended the run.');
            }
            if (
              run.generation === request.generation &&
              canonicalJson(replayIdentity(run.finish)) === canonicalJson(normalized)
            ) {
              return runReceipt(run);
            }
            throw conflict('finish_mismatch', 'The run already finished differently.');
          }
          if (run.status !== 'running') throw conflict('run_not_active', 'The run is not running.');
          if (run.generation !== request.generation || guard.generation !== request.generation) {
            throw conflict('stale_generation', 'The run belongs to an older writer generation.');
          }
          // A service host refuses a finish once the lease or deadline passed (r352 S1/S3); in
          // process, a runner stopped by its deadline still records `stopped` here.
          if (leaseMs !== undefined && lapsed(run, await clock(importers))) {
            throw conflict('run_not_active', 'The run is past its lease or deadline.');
          }
          if (run.lastSeq !== request.lastSeq) throw conflict('seq_mismatch', 'lastSeq is not the committed seq.');
          // r352 S5: a finish admitted after a committed cancel is recorded as canceled; its replay
          // identity stays the request the app sent.
          if (run.cancelRequestedAt) {
            const canceled = await importers.finishRun({
              runId: run.id,
              generation: request.generation,
              lastSeq: request.lastSeq,
              status: 'canceled',
              finish: { ...normalized, chain: false, canceled: true } satisfies StoredFinish,
            });
            return runReceipt(canceled);
          }
          // Chain on settle work left only when this run's settling made progress and didn't give up,
          // so a parent that never arrives can't chain runs forever (O3 §C′). Linking pages left to
          // re-resolve chain too when the run re-resolved some (each run re-resolves up to 1,000), and
          // only while settling has time: a run that re-resolved none doesn't chain for them.
          const last = run.lastSeq > 0 ? await importers.getFlush(run.id, run.generation, run.lastSeq) : null;
          const lastReceipt = last?.receipt as KnowledgeImporterFlushReceipt | undefined;
          const pending = lastReceipt?.pending === true;
          const linksPending = (lastReceipt?.linksPending ?? 0) > 0;
          const binding = await importers.getBinding(run.bindingId);
          const gaveUp =
            !!binding && settleTimeouts(await importers.getState(binding.id), run.id) >= SETTLE_MAX_TIMEOUTS;
          const linksRepaired = (run.counts.linksRepaired ?? 0) > 0;
          const chain =
            request.replay !== true &&
            (normalized.backlog ||
              (normalized.outcome === 'succeeded' &&
                pending &&
                !gaveUp &&
                ((run.counts.settled ?? 0) > 0 ||
                  (linksPending && linksRepaired && settleBudgetMs > 0) ||
                  ((run.counts.itemsRepaired ?? 0) > 0 && settleBudgetMs > 0))));
          const finished = await importers.finishRun({
            runId: run.id,
            generation: request.generation,
            lastSeq: request.lastSeq,
            status: normalized.outcome,
            finish: { ...normalized, chain } satisfies StoredFinish,
          });
          return runReceipt(finished);
        });
        pathWarned.delete(request.runId);
        return receipt;
      } catch (error) {
        throw hostError(error);
      }
    },
  };
}
