import { KNOWLEDGE_SCHEMA_NAME } from '../../storage/domains/knowledge/schemas';
import { parseKnowledgeSequenceTime } from '../../storage/domains/knowledge/sequences';
import type {
  KnowledgeImportBodyFill,
  KnowledgeImporterErrorCode,
  KnowledgeImporterFinishRequest,
  KnowledgeImporterFlush,
  KnowledgeImporterFlushReceipt,
  KnowledgeImporterOp,
  KnowledgeImporterRunReceipt,
  KnowledgeImporterState,
} from './types';
import { LONE_SURROGATE } from './unstorable-text';

/**
 * Run options from the host's trusted caller. A remote host may ignore them: its run ID, fire key
 * and deadline come from the run it dispatched.
 */
export interface KnowledgeImporterStartRunOptions {
  /** A caller-chosen run ID, e.g. the one a scheduler already recorded. */
  runId?: string;
  /** De-duplicates fires of one schedule tick, e.g. `${bindingId}:${scheduledAt}`. */
  fireKey?: string;
  /** Epoch ms after which the host refuses the run's flushes. */
  deadline?: number;
}

export type KnowledgeImporterRunStart =
  | {
      status: 'started';
      runId: string;
      generation: number;
      /** The state the last committed flush left. */
      state: KnowledgeImporterState;
      /** 0 before the first flush. */
      lastSeq: number;
      /**
       * The binding as the host recorded it for this run. A remote host sends it because the app
       * trusts only what the host returns here; the runner picks the importer from it.
       */
      binding?: KnowledgeImporterRunBinding;
      /**
       * The largest flush request the host takes, in bytes of the request encoded as JSON. The
       * runner keeps under the lower of this and its own `maxFlushBytes`. Ignored unless a positive
       * whole number.
       */
      maxFlushBytes?: number;
      /** What this host takes. Absent from hosts older than contract 2: treat as `{ contract: 1, sequences: false }`. */
      capabilities?: KnowledgeImporterCapabilities;
    }
  /** Another run of the binding is going; the host recorded this one as skipped. */
  | { status: 'skipped'; runId: string };

/** What a host takes, sent with each run start so an importer knows before its first flush. @experimental */
export interface KnowledgeImporterCapabilities {
  pageRewrites?: boolean;
  /** The importer contract version; 2 adds capabilities and the `unsupported` refusal. */
  contract: number;
  /** Takes `sequenceItem` and `removeSequenceItem` ops. */
  sequences: boolean;
  /** Takes `declareBody` and `fillBody` ops, and has `listBodies`. Absent means no. @experimental */
  bodies?: boolean;
}

/**
 * A run's binding as a host hands it over. The runner picks the definition by `importer`, checks
 * `settings` with `parseSettings` (failure: `settings_invalid`) and `credentials` with
 * `checkCredentials` (failure: `credential_missing`). Credential values are resolved by the host
 * side in the app's own process; they never come from a remote server.
 */
export interface KnowledgeImporterRunBinding {
  id: string;
  /** The definition's id. */
  importer: string;
  /** `<scope>#<path>`. */
  target: string;
  settings: unknown;
  credentials: Record<string, string>;
}

/**
 * The runner's only way to Knowledge. Core's local host applies flushes to the app's own storage;
 * a remote host (hosted Knowledge) applies them on its server. Both must pass
 * `importerHostConformance`.
 *
 * Rules every host keeps:
 * - `flush` is all or nothing, and its `state` commits with its ops in one transaction.
 * - A flush's seq is exactly the last committed seq + 1. The host recomputes the digest and refuses
 *   a mismatch before applying anything.
 * - Flush replay identity is `(runId, generation, seq)`: the same digest returns the stored
 *   receipt and applies nothing; a different digest is refused.
 * - `finishRun` needs `lastSeq` equal to the committed seq and is valid once. A replay whose
 *   normalized request (`normalizeKnowledgeImporterFinish`) equals the stored one returns the
 *   stored receipt; any other is refused, and the stored outcome doesn't change.
 * - After a run ends (finished, canceled or expired) a new seq is refused, while an exact replay
 *   of a committed seq still returns its receipt.
 * - Run counts are summed from flush receipts.
 * - A run start carries `capabilities`. A flush with ops the host doesn't take is refused whole as
 *   `unsupported` before anything applies, so neither its ops nor its state commit and its seq stays free.
 *
 * Refusals throw `KnowledgeImporterHostConflictError`. Any other host failure throws
 * `KnowledgeImporterHostError` with the HTTP status when there is one: the runner resends the same
 * flush (same seq and digest) after a 5xx or a network error, and ends the run on any other.
 *
 * @experimental
 */
export interface KnowledgeImporterHost {
  startRun(bindingId: string, options?: KnowledgeImporterStartRunOptions): Promise<KnowledgeImporterRunStart>;
  flush(flush: KnowledgeImporterFlush): Promise<KnowledgeImporterFlushReceipt>;
  /**
   * Keeps the run alive; `cancel: true` tells the runner to stop without saving more state. A host
   * that enforces a lease may instead refuse a heartbeat for a run it no longer holds, with
   * `KnowledgeImporterHostConflictError` (`stale_generation` or `run_not_active`). The runner
   * ignores a failed heartbeat; its next flush or finish gets the same refusal and ends the run.
   */
  heartbeat(runId: string, generation: number): Promise<{ cancel: boolean }>;
  finishRun(request: KnowledgeImporterFinishRequest): Promise<KnowledgeImporterRunReceipt>;
  /**
   * The fingerprints the run's binding holds for these items, by sourceId; an item with none is left
   * out. Read-only. A host without it makes `ctx.items.fingerprints` read nothing, so the importer
   * fetches every item again. At most {@link MAX_KNOWLEDGE_IMPORT_FINGERPRINT_READ} sourceIds a call.
   * Refuses a run that isn't running, like `heartbeat`.
   * @experimental
   */
  readFingerprints?(request: {
    runId: string;
    generation: number;
    sourceIds: string[];
  }): Promise<Record<string, string>>;
  /**
   * What the run's binding committed for these items, by sourceId, for `ctx.items.lookup`: earlier
   * runs' flushes and this run's landed ones, never ops still buffered in the runner. An item with no
   * page in the binding's target scope (never imported, removed, deleted, moved out) is left out.
   * At most {@link MAX_KNOWLEDGE_IMPORT_ITEM_READ} sourceIds a call. Read-only; refuses a run that
   * isn't running, like `heartbeat`. A host without it leaves `ctx.items.lookup` unavailable.
   * @experimental
   */
  readItems?(request: {
    runId: string;
    generation: number;
    sourceIds: string[];
  }): Promise<Record<string, KnowledgeImporterItemView>>;
  /**
   * One read of the binding's target for `ctx.knowledge`: the target page and the pages under it,
   * as principal `importer:<bindingId>` holding `viewer` on the target scope only. The grant is
   * computed from the binding's target at each call, never stored. Any other page reads as missing. Refuses a run that isn't running.
   * A host without it leaves `ctx.knowledge` undefined.
   * @experimental
   */
  readKnowledge?(request: {
    runId: string;
    generation: number;
    read: KnowledgeImporterKnowledgeRead;
  }): Promise<KnowledgeImporterKnowledgeReadResult>;
  /**
   * The binding's pages that still wait for their text, by sourceId, for `ctx.items.bodies.list`. At
   * most {@link MAX_KNOWLEDGE_IMPORT_BODY_LIST} a call, which is also the default. Read-only; refuses
   * a run that isn't running.
   * @experimental
   */
  listBodies?(request: { runId: string; generation: number; limit?: number; cursor?: string }): Promise<{
    items: { sourceId: string; ticket: string }[];
    nextCursor?: string;
  }>;
}

/** The most sourceIds one `readFingerprints` call takes. */
export const MAX_KNOWLEDGE_IMPORT_FINGERPRINT_READ = 500;
/** The most sourceIds one `readItems` call (and one `ctx.items.lookup`) takes: each may carry a whole body. */
export const MAX_KNOWLEDGE_IMPORT_ITEM_READ = 100;
/** The most waiting pages one `listBodies` call returns. */
export const MAX_KNOWLEDGE_IMPORT_BODY_LIST = 500;
/** The most pages or events one `ctx.knowledge` list returns. */
export const MAX_KNOWLEDGE_IMPORT_KNOWLEDGE_LIST = 100;

/** One item as the binding committed it, read back by `ctx.items.lookup`. @experimental */
export interface KnowledgeImporterItemView {
  pageId: string;
  kind: string | null;
  /**
   * `live`: the binding's page. `stub`: kept after the source removed the item, because pages are
   * nested under it. `merged`: a person merged the page into another; the item's writes are skipped,
   * and nothing of the page that absorbed it is read.
   */
  state: 'live' | 'stub' | 'merged';
  /** The page name; null when `merged`. */
  name: string | null;
  /** The parent sourceId the item was last written with. */
  parent: string | null;
  /** The links the item last declared, by target sourceId, resolved or not. */
  links: { sourceId: string; rel?: string }[];
  fingerprint: string | null;
  /**
   * The body as the item sent it (link markers in place, without the links section the host
   * appended) while the page is unedited; once a person edited it, the current page body whole.
   * Null unless `live`.
   */
  body: string | null;
  /** The page body is no longer what the host wrote. False unless `live`. */
  edited: boolean;
}

/** A page of the target subtree as `ctx.knowledge` reads it. JSON-safe. @experimental */
export interface KnowledgeImporterPageView {
  id: string;
  parentId: string | null;
  key: string | null;
  name: string;
  description: string | null;
  body: string;
  version: number;
  /** ISO 8601. */
  updatedAt: string;
  /** Who last wrote the page, e.g. `importer:<bindingId>` or `user:pat`. */
  updatedBy: string;
}

/** One change to a page of the target subtree, newest first. JSON-safe. @experimental */
export interface KnowledgeImporterActivityView {
  id: string;
  action: string;
  pageId: string;
  noteId: string | null;
  author: string;
  /** ISO 8601. */
  at: string;
}

/** @experimental */
export type KnowledgeImporterKnowledgeRead =
  /** By page id, or by key path from the scope page (`['crm', 'acme']` for `<scope>#crm/acme`). */
  | { op: 'getPage'; id: string }
  | { op: 'getPage'; path: string[] }
  /** Live child pages of `under`, default the binding's target page. */
  | { op: 'listPages'; under?: string; cursor?: string; limit?: number }
  | { op: 'pageActivity'; pageId: string; cursor?: string; limit?: number };

/** @experimental */
export type KnowledgeImporterKnowledgeReadResult =
  | { op: 'getPage'; page: KnowledgeImporterPageView | null }
  | { op: 'listPages'; pages: KnowledgeImporterPageView[]; nextCursor?: string }
  | { op: 'pageActivity'; events: KnowledgeImporterActivityView[]; nextCursor?: string };

export type KnowledgeImporterHostConflictCode =
  /** seq isn't the committed seq + 1, or finish's lastSeq isn't the committed seq. */
  | 'seq_mismatch'
  | 'schema_changed'
  /** The digest doesn't match the flush's content, or a committed seq is replayed with other content. */
  | 'digest_mismatch'
  /** The run belongs to an older generation, or the binding's writer moved on. */
  | 'stale_generation'
  /** The run has ended, been canceled, expired or never started. */
  | 'run_not_active'
  /** A finish replay that differs from the recorded finish. */
  | 'finish_mismatch'
  /** The flush holds ops this host doesn't take (sequence ops on a host without sequences). Nothing was applied. */
  | 'unsupported';

/** A host refused a flush or a finish (409 over HTTP). Retrying the same request won't help. @experimental */
export class KnowledgeImporterHostConflictError extends Error {
  readonly status = 409;
  constructor(
    readonly code: KnowledgeImporterHostConflictCode,
    message: string,
  ) {
    super(message);
    this.name = 'KnowledgeImporterHostConflictError';
  }
}

export const KNOWLEDGE_IMPORTER_ERROR_CODES = [
  'source_auth_failed',
  'source_unreachable',
  'source_rate_limited',
  'source_bad_response',
  'source_not_found',
  'settings_invalid',
  'credential_missing',
  'importer_missing_from_deploy',
  'importer_error',
  'flush_too_large',
  'stopped',
  'lease_expired',
  'deadline_exceeded',
] as const satisfies readonly KnowledgeImporterErrorCode[];

export type NormalizedKnowledgeImporterFinish = Omit<KnowledgeImporterRunReceipt, 'runId' | 'counts' | 'chain'>;

/**
 * The finish request as a host stores and compares it: missing optional fields become null.
 * Throws a TypeError for a request no host should accept.
 */
export function normalizeKnowledgeImporterFinish(
  request: KnowledgeImporterFinishRequest,
): NormalizedKnowledgeImporterFinish {
  const { outcome, backlog, lastSeq, error } = request;
  if (outcome !== 'succeeded' && outcome !== 'failed' && outcome !== 'canceled') {
    throw new TypeError(`Unknown importer run outcome "${String(outcome)}".`);
  }
  if (typeof backlog !== 'boolean') throw new TypeError('Importer finish needs backlog: true or false.');
  if (backlog && outcome !== 'succeeded') throw new TypeError('Only a succeeded importer run can report backlog.');
  if (!Number.isSafeInteger(lastSeq) || lastSeq < 0) throw new TypeError('Importer finish needs lastSeq >= 0.');
  const hasError = error !== undefined && error !== null;
  if ((outcome === 'failed') !== hasError) {
    throw new TypeError('A failed importer run needs an error code, and only a failed run has one.');
  }
  if (!hasError) return { outcome, backlog, lastSeq, error: null };
  if (!isPlainObject(error)) throw new TypeError('Importer finish error must be an object.');
  const unknownErrorKeys = Object.keys(error).filter(key => !['code', 'retryable', 'httpStatus'].includes(key));
  if (unknownErrorKeys.length) throw new TypeError(`Importer finish error has unknown field "${unknownErrorKeys[0]}".`);
  if (!(KNOWLEDGE_IMPORTER_ERROR_CODES as readonly string[]).includes(error.code)) {
    throw new TypeError(`Unknown importer error code "${String(error.code)}".`);
  }
  if (error.retryable !== undefined && typeof error.retryable !== 'boolean') {
    throw new TypeError('Importer error retryable must be a boolean.');
  }
  const { httpStatus } = error;
  if (httpStatus !== undefined && (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599)) {
    throw new TypeError('Importer error httpStatus must be an HTTP status code.');
  }
  return {
    outcome,
    backlog,
    lastSeq,
    error: { code: error.code, retryable: error.retryable ?? null, httpStatus: httpStatus ?? null },
  };
}

/**
 * RFC 8785 (JCS) canonical JSON: object members sorted by UTF-16 code units, no whitespace, numbers
 * and strings as ECMAScript serializes them. Members whose value is undefined are left out, as
 * JSON.stringify leaves them out of what goes over the wire; array holes and undefined items are
 * null, as JSON.stringify writes them. Strings with a lone UTF-16 surrogate are refused (RFC 8785
 * §3.2.2.2).
 */
export function canonicalJson(value: unknown): string {
  return writeCanonicalJson(value, wellFormed);
}

function writeCanonicalJson(value: unknown, check: (text: string) => string): string {
  // An explicit stack instead of recursion, so any depth JSON.parse can produce serializes.
  const out: string[] = [];
  const open = new Set<object>();
  const stack: Array<{ value: unknown } | { text: string } | { leave: object }> = [{ value }];
  while (stack.length) {
    const task = stack.pop()!;
    if ('text' in task) {
      out.push(task.text);
      continue;
    }
    if ('leave' in task) {
      open.delete(task.leave);
      continue;
    }
    const current = task.value;
    if (current === null) {
      out.push('null');
      continue;
    }
    switch (typeof current) {
      case 'boolean':
        out.push(current ? 'true' : 'false');
        continue;
      case 'number':
        if (!Number.isFinite(current)) throw new TypeError('Canonical JSON has no NaN or Infinity.');
        out.push(JSON.stringify(current));
        continue;
      case 'string':
        out.push(JSON.stringify(check(current)));
        continue;
      case 'object': {
        if (open.has(current)) throw new TypeError("Canonical JSON can't hold a cycle.");
        open.add(current);
        const next: Array<{ value: unknown } | { text: string } | { leave: object }> = [];
        if (Array.isArray(current)) {
          // Index every slot, as JSON.stringify does: a hole or undefined is null on the wire.
          next.push({ text: '[' });
          for (let index = 0; index < current.length; index++) {
            if (index) next.push({ text: ',' });
            const item: unknown = current[index];
            next.push(item === undefined ? { text: 'null' } : { value: item });
          }
          next.push({ text: ']' });
        } else {
          const record = current as Record<string, unknown>;
          const keys = Object.keys(record)
            .filter(key => record[key] !== undefined)
            .sort();
          next.push({ text: '{' });
          keys.forEach((key, index) => {
            next.push({ text: `${index ? ',' : ''}${JSON.stringify(check(key))}:` }, { value: record[key] });
          });
          next.push({ text: '}' });
        }
        next.push({ leave: current });
        for (let index = next.length - 1; index >= 0; index--) stack.push(next[index]!);
        continue;
      }
      default:
        throw new TypeError(`Canonical JSON can't hold a ${typeof current}.`);
    }
  }
  return out.join('');
}

/**
 * A flush's digest: lowercase hex SHA-256 of the canonical JSON of `{ ops, state }`, with an absent
 * `state` as null. Runners send it; hosts recompute it from the body they received. The body is
 * checked with `parseKnowledgeImporterFlushBody` first, so only payloads that survive a JSON round
 * trip unchanged get a digest. A lone UTF-16 surrogate in an item is written as the lowercase
 * escape JSON.stringify gives it (`\ud800`), so the host can refuse that one item.
 */
export async function knowledgeImporterFlushDigest(flush: {
  ops: KnowledgeImporterOp[];
  state?: KnowledgeImporterState;
}): Promise<string> {
  const { ops, state } = parseKnowledgeImporterFlushBody(flush);
  const bytes = new TextEncoder().encode(writeCanonicalJson({ ops, state: state ?? null }, text => text));
  const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function wellFormed(value: string): string {
  if (LONE_SURROGATE.test(value)) throw new TypeError('Canonical JSON refuses strings with a lone UTF-16 surrogate.');
  return value;
}

type FieldKind =
  | 'string'
  | 'nonEmpty'
  | 'isoTime'
  | 'nullableString'
  | 'links'
  | 'aliases'
  | 'urlLinks'
  | 'jsonObject'
  | 'sequence'
  | 'segments'
  | 'rewriteFrom';

const DECLARATION_FIELDS: Record<string, { kind: FieldKind; required?: boolean }> = {
  sourceId: { kind: 'nonEmpty', required: true },
  kind: { kind: 'string' },
  title: { kind: 'string', required: true },
  parent: { kind: 'nullableString' },
  fallbackParent: { kind: 'nonEmpty' },
  path: { kind: 'segments' },
  key: { kind: 'string' },
  schema: { kind: 'nonEmpty' },
  rewriteFrom: { kind: 'rewriteFrom' },
  type: { kind: 'nonEmpty' },
  properties: { kind: 'jsonObject' },
  sequence: { kind: 'sequence' },
};

// Shape only: the store checks the content rule, limits and schemas when the item is applied.
const SEQUENCE_ITEM_FIELDS: Record<string, { kind: FieldKind; required?: boolean }> = {
  externalId: { kind: 'nonEmpty', required: true },
  occurredAt: { kind: 'isoTime' },
  editedAt: { kind: 'isoTime' },
  type: { kind: 'nonEmpty' },
  title: { kind: 'string' },
  body: { kind: 'string' },
  links: { kind: 'urlLinks' },
  properties: { kind: 'jsonObject' },
  position: { kind: 'nonEmpty' },
  after: { kind: 'nonEmpty' },
  before: { kind: 'nonEmpty' },
};

const SEQUENCE_DECLARATION_FIELDS: Record<string, { kind: FieldKind; required?: boolean }> = {
  orderBy: { kind: 'nonEmpty' },
  itemSchema: { kind: 'nonEmpty' },
};

const BODY_FILL_FIELDS: Record<string, { kind: FieldKind; required?: boolean }> = {
  ticket: { kind: 'nonEmpty', required: true },
  body: { kind: 'string', required: true },
  links: { kind: 'links' },
  fingerprint: { kind: 'string' },
};

const ITEM_FIELDS: Record<string, { kind: FieldKind; required?: boolean }> = {
  ...DECLARATION_FIELDS,
  description: { kind: 'string' },
  body: { kind: 'string', required: true },
  links: { kind: 'links' },
  aliases: { kind: 'aliases' },
  fingerprint: { kind: 'string' },
  occurredAt: { kind: 'isoTime' },
};

function checkString(value: unknown, where: string, nonEmpty = false): string {
  if (typeof value !== 'string') throw new TypeError(`${where} must be a string.`);
  if (nonEmpty && !value) throw new TypeError(`${where} must not be empty.`);
  return value;
}

function checkDenseArray(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${where} must be an array.`);
  for (let index = 0; index < value.length; index++) {
    if (!(index in value)) throw new TypeError(`${where}[${index}] is empty.`);
  }
  return value;
}

/**
 * A copy of plain JSON that survives the wire unchanged: dense arrays, plain objects, finite
 * numbers and strings. Undefined members are left out, as JSON.stringify leaves them.
 */
function checkJson(value: unknown, where: string): unknown {
  // An explicit stack instead of recursion, so any depth JSON.parse can produce is copied. Paths
  // are built only for an error, so a deep value costs no path strings.
  type Frame = { parent?: Frame; key: string | number };
  const pathOf = (frame: Frame | undefined): string => {
    const keys: Array<string | number> = [];
    for (let at = frame; at?.parent; at = at.parent) keys.push(at.key);
    return (
      where +
      keys
        .reverse()
        .map(key => (typeof key === 'number' ? `[${key}]` : `.${key}`))
        .join('')
    );
  };
  const root: Frame = { key: '' };
  const holder: Record<string, unknown> = {};
  const open = new Set<object>();
  const stack: Array<
    { value: unknown; frame: Frame; set: (copy: unknown) => void } | { leave: object; finish?: () => void }
  > = [{ value, frame: root, set: copy => (holder.value = copy) }];
  while (stack.length) {
    const task = stack.pop()!;
    if ('leave' in task) {
      open.delete(task.leave);
      task.finish?.();
      continue;
    }
    const { value: current, frame, set } = task;
    if (current === null || typeof current === 'boolean') {
      set(current);
      continue;
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) throw new TypeError(`${pathOf(frame)} holds a non-finite number.`);
      set(current);
      continue;
    }
    if (typeof current === 'string') {
      set(current);
      continue;
    }
    if (typeof current === 'object' && open.has(current)) throw new TypeError(`${pathOf(frame)} holds a cycle.`);
    if (Array.isArray(current)) {
      checkDenseArray(current, pathOf(frame));
      const copy: unknown[] = new Array(current.length);
      set(copy);
      open.add(current);
      stack.push({ leave: current });
      for (let index = current.length - 1; index >= 0; index--) {
        stack.push({
          value: current[index],
          frame: { parent: frame, key: index },
          set: inner => (copy[index] = inner),
        });
      }
      continue;
    }
    if (!isPlainObject(current)) throw new TypeError(`${pathOf(frame)} must be plain JSON.`);
    // Built on a null prototype so a "__proto__" key stays data, then spread to a plain object.
    const members: Record<string, unknown> = Object.create(null);
    open.add(current);
    stack.push({ leave: current, finish: () => set({ ...members }) });
    const keys = Object.keys(current).filter(key => current[key] !== undefined);
    for (const key of keys) members[key] = undefined;
    for (let index = keys.length - 1; index >= 0; index--) {
      const key = keys[index]!;
      stack.push({
        value: current[key],
        frame: { parent: frame, key },
        set: inner => (members[key] = inner),
      });
    }
  }
  return holder.value;
}

function checkFields<T>(
  value: unknown,
  fields: Record<string, { kind: FieldKind; required?: boolean }>,
  where: string,
): T {
  if (!isPlainObject(value)) throw new TypeError(`${where} must be an object.`);
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(fields, key)) throw new TypeError(`${where} has unknown field "${key}".`);
  }
  for (const [key, { kind, required }] of Object.entries(fields)) {
    const field = value[key];
    const at = `${where}.${key}`;
    if (field === undefined) {
      if (required) throw new TypeError(`${at} is required.`);
      continue;
    }
    switch (kind) {
      case 'string':
        out[key] = checkString(field, at);
        break;
      case 'nonEmpty':
        out[key] = checkString(field, at, true);
        break;
      case 'isoTime': {
        // Items are ordered by these, so a string that parses wrong would look like data in the wrong place.
        const time = checkString(field, at, true);
        if (!parseKnowledgeSequenceTime(time)) {
          throw new TypeError(`${at} must be an ISO 8601 date-time, got "${time}".`);
        }
        out[key] = time;
        break;
      }
      case 'nullableString':
        out[key] = field === null ? null : checkString(field, at, true);
        break;
      case 'aliases':
        out[key] = checkDenseArray(field, at).map((alias, index) => checkString(alias, `${at}[${index}]`, true));
        break;
      case 'rewriteFrom':
        out[key] = checkDenseArray(field, at).map((pair, index) =>
          checkFields(
            pair,
            {
              revision: { kind: 'nullableString', required: true },
              type: { kind: 'nullableString', required: true },
            },
            `${at}[${index}]`,
          ),
        );
        break;
      case 'segments':
        // Empty arrays and segments are well-formed here; the sink refuses them per op as `invalid`.
        out[key] = checkDenseArray(field, at).map((segment, index) => checkString(segment, `${at}[${index}]`));
        break;
      case 'links':
        out[key] = checkDenseArray(field, at).map((link, index) =>
          checkFields(
            link,
            { sourceId: { kind: 'nonEmpty', required: true }, rel: { kind: 'string' } },
            `${at}[${index}]`,
          ),
        );
        break;
      case 'urlLinks':
        out[key] = checkDenseArray(field, at).map((link, index) =>
          checkFields(
            link,
            { url: { kind: 'nonEmpty', required: true }, title: { kind: 'string' } },
            `${at}[${index}]`,
          ),
        );
        break;
      case 'jsonObject':
        if (!isPlainObject(field)) throw new TypeError(`${at} must be a JSON object.`);
        out[key] = checkJson(field, at);
        break;
      case 'sequence': {
        const sequence = checkFields<{ orderBy?: string; itemSchema?: string }>(field, SEQUENCE_DECLARATION_FIELDS, at);
        if (sequence.orderBy !== undefined && sequence.orderBy !== 'timeline' && sequence.orderBy !== 'position') {
          throw new TypeError(`${at}.orderBy must be "timeline" or "position".`);
        }
        if (sequence.itemSchema !== undefined && !KNOWLEDGE_SCHEMA_NAME.test(sequence.itemSchema)) {
          throw new TypeError(`${at}.itemSchema must be a schema name the importer or Knowledge config declares.`);
        }
        out[key] = sequence;
        break;
      }
    }
  }
  return { ...out } as T;
}

/**
 * Checks a flush body the way every host and runner must before hashing or applying it: known ops
 * and fields only, strings where strings belong, no array holes, string-only state without lone
 * surrogates. Lone surrogates in an item pass: the sink refuses that item and saves the rest.
 * Returns a copy with undefined optional fields left out, so what passes hashes the same
 * before and after a JSON round trip. Throws a TypeError otherwise.
 *
 * @experimental
 */
export function parseKnowledgeImporterFlushBody(body: { ops: unknown; state?: unknown }): {
  ops: KnowledgeImporterOp[];
  state?: KnowledgeImporterState;
} {
  const ops = checkDenseArray(body.ops, 'ops').map((op, index): KnowledgeImporterOp => {
    const where = `ops[${index}]`;
    if (!isPlainObject(op)) throw new TypeError(`${where} must be an object.`);
    switch (op.op) {
      case 'upsert':
      case 'declare':
      case 'declareBody': {
        const extra = Object.keys(op).find(key => key !== 'op' && key !== 'item');
        if (extra) throw new TypeError(`${where} has unknown field "${extra}".`);
        const fields = op.op === 'upsert' ? ITEM_FIELDS : DECLARATION_FIELDS;
        return { op: op.op, item: checkFields(op.item, fields, `${where}.item`) } as KnowledgeImporterOp;
      }
      case 'fillBody': {
        const { op: _op, ...fill } = op;
        return { op: 'fillBody', ...checkFields<KnowledgeImportBodyFill>(fill, BODY_FILL_FIELDS, where) };
      }
      case 'remove': {
        const extra = Object.keys(op).find(key => key !== 'op' && key !== 'sourceId');
        if (extra) throw new TypeError(`${where} has unknown field "${extra}".`);
        return { op: 'remove', sourceId: checkString(op.sourceId, `${where}.sourceId`, true) };
      }
      case 'sequenceItem': {
        const extra = Object.keys(op).find(key => key !== 'op' && key !== 'sequence' && key !== 'sequenceItem');
        if (extra) throw new TypeError(`${where} has unknown field "${extra}".`);
        return {
          op: 'sequenceItem',
          sequence: checkString(op.sequence, `${where}.sequence`, true),
          sequenceItem: checkFields(op.sequenceItem, SEQUENCE_ITEM_FIELDS, `${where}.sequenceItem`),
        };
      }
      case 'removeSequenceItem': {
        const extra = Object.keys(op).find(key => key !== 'op' && key !== 'sequence' && key !== 'externalId');
        if (extra) throw new TypeError(`${where} has unknown field "${extra}".`);
        return {
          op: 'removeSequenceItem',
          sequence: checkString(op.sequence, `${where}.sequence`, true),
          externalId: checkString(op.externalId, `${where}.externalId`, true),
        };
      }
      default:
        throw new TypeError(
          `${where}.op must be "upsert", "declare", "declareBody", "fillBody", "remove", "sequenceItem" or "removeSequenceItem".`,
        );
    }
  });
  if (body.state === undefined || body.state === null) return { ops };
  if (!isPlainObject(body.state)) throw new TypeError('state must be an object of strings.');
  // Object.fromEntries defines own properties, so a JSON key like "__proto__" is kept as data.
  const state: KnowledgeImporterState = Object.fromEntries(
    Object.entries(body.state).map(([key, value]) => [wellFormed(key), wellFormed(checkString(value, `state.${key}`))]),
  );
  return { ops, state };
}
