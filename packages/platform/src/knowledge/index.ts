import { Knowledge } from '@mastra/core/knowledge';
import type { KnowledgeConfig, KnowledgeScopeDeclarations } from '@mastra/core/knowledge';
import type { IMastraLogger } from '@mastra/core/logger';
import {
  MastraCompositeStore,
  KnowledgeStorage,
  KnowledgeUnsupportedCapabilityError,
  KnowledgeConflictError,
  KnowledgeMoveTooLargeError,
  KnowledgeNotFoundError,
  KnowledgePageDepthError,
  KnowledgePageHasChildrenError,
  KnowledgePageKeyConflictError,
  KnowledgeSequencesStorage,
} from '@mastra/core/storage';
// Read at run time: older cores in the peer range have no scope-deletion limit error, and a named
// import of something missing would stop the whole package from loading.
import * as coreStorage from '@mastra/core/storage';
import type {
  DeleteKnowledgeScopeChunkInput,
  DeleteKnowledgeScopeChunkResult,
  KnowledgeListedPin,
  KnowledgePageStore,
} from '@mastra/core/storage';
import type { PlatformAccessToken } from '@mastra/platform-workspace';
import { handleImporterRun } from './importer-run';

/**
 * The part of a core importer class (`class X extends KnowledgeImporter({ ... })`) that
 * PlatformKnowledge uses. It's declared here instead of using core's `KnowledgeImporterClass` because
 * older cores in this package's peer range don't have that type. Replace it with core's type in the
 * next breaking release.
 *
 * @experimental
 */
export interface PlatformKnowledgeImporterClass {
  new (...args: any[]): unknown;
  readonly id: string;
  toManifest(): { readonly id: string; readonly label: string };
}

export interface PlatformKnowledgeOptions extends Omit<
  KnowledgeConfig,
  'storage' | 'vector' | 'embedder' | 'embedderOptions' | 'scopes' | 'importers'
> {
  /** A token, or a function called before every request so long-lived clients never hold an expired one. */
  accessToken?: PlatformAccessToken;
  /**
   * Scopes this app declares in code, with their access rules. They are stored on the Knowledge
   * instance and shown there as managed in code. Sending the same declarations again, as every boot
   * does, changes nothing. A key that already exists in Platform, or a code-managed scope whose rules
   * changed, is refused with `KnowledgeScopeDeclarationConflictError`, and Knowledge calls fail until
   * that is resolved. Scopes left out of this option are never deleted. Declaring new scopes needs an
   * organization key with `org:settings:manage`.
   *
   * @experimental
   */
  scopes?: KnowledgeScopeDeclarations;
  /**
   * Applies changes to scopes this app already manages in code. Set `expectedVersion` to the config
   * version a conflict reported; a stale version is refused, so two deploys can't overwrite each
   * other. Remove it once the change is applied.
   *
   * @experimental
   */
  updateScopes?: { expectedVersion: number };
  projectId?: string;
  instanceId?: string;
  /**
   * Knowledge API URL. Falls back to `MASTRA_KNOWLEDGE_API_URL`, then `https://knowledge-api.mastra.ai`.
   */
  apiUrl?: string;
  /**
   * Importer classes this app offers Platform, e.g. `[HelpSpotImporter]`, so Platform can read their
   * manifests. Pass the classes, not instances: Platform supplies each binding's target, settings and
   * credentials. Needs a `@mastra/core` with Knowledge importers.
   *
   * @experimental
   */
  importers?: readonly PlatformKnowledgeImporterClass[];
  /**
   * Env var names an importer may never read, even if Platform names one for a credential. The app's
   * own `MASTRA_KNOWLEDGE_ACCESS_TOKEN`, `MASTRA_PLATFORM_ACCESS_TOKEN` and `MASTRA_PLATFORM_SECRET_KEY`
   * are always denied.
   *
   * @experimental
   */
  deniedCredentialEnv?: readonly string[];
}

// These are the schema-v4 page-store methods, not arbitrary object properties or storage lifecycle methods.
// `renameScopeDeclaration` is left to the base class, which rejects it: its `check` callback can't be
// serialized, so the hosted store couldn't validate affected scopes before re-keying them. `listItemLinkWindow`
// and `listItemLinksTo` are forwarded by the class itself (see `#itemLinks`), so an older service without them
// still reads as having no item links.
const operations = [
  'materializeScope',
  'getScopesByAddress',
  'listScopeDeclarations',
  'listChildScopes',
  'countChildScopes',
  'getPage',
  'getPages',
  'getPageByPath',
  'findPagesByName',
  'listChildPages',
  'countChildPages',
  'listPages',
  'createPage',
  'updatePage',
  'movePage',
  'mergePages',
  'deletePage',
  'getNote',
  'countNotes',
  'listNotes',
  'listNotesMentioning',
  'addNote',
  'restampNote',
  'removeNote',
  'restoreNote',
  'searchPages',
  'listPageActivity',
  'addPinAudience',
  'removePinAudience',
  'listPins',
  'countPageLinks',
  'listPageLinks',
  'replacePageBodyLinks',
  'listPageBodyLinkSources',
] as const satisfies readonly (keyof KnowledgePageStore)[];

// Fails to compile when a page-store method is neither forwarded nor deliberately left to the base class.
type UnforwardedOperation = Exclude<keyof KnowledgePageStore, (typeof operations)[number]>;
// Remote stores use ascending pagination until the service exposes the optional boundary lookup.
type LeftToBase = 'renameScopeDeclaration' | 'getPageActivityBoundary' | ItemLinkOperation;
const operationsAreExhaustive: [UnforwardedOperation] extends [LeftToBase]
  ? [LeftToBase] extends [UnforwardedOperation]
    ? true
    : never
  : never = true;
void operationsAreExhaustive;

// Optional batch reads Core uses when a store has them. A service without one answers 404 "Knowledge
// operation not found": the client then answers that call from the single-item operations and stops
// offering the method, so Core goes back to its own per-item reads.
const batchOperations = ['getPagesAtPaths', 'listPinsByTier'] as const;

// Item-link reads. A service without them answers 404 "Knowledge operation not found"; the client then
// refuses them as unsupported, which Core's readers treat as "no item links".
type ItemLinkOperation = 'listItemLinkWindow' | 'listItemLinksTo';
type BatchOperation = (typeof batchOperations)[number];

// Sequence reads, sent as `sequences.<method>`. A sequence record or item a read returns is checked
// for access by Core, as for pages. `replaceItemLinks` is forwarded too: it is one compare-and-set
// write (item version and link revision) that needs no lock held across requests.
const sequenceOperations = [
  'getSequence',
  'listSequenceSummaries',
  'getItemsByExternalId',
  'getItem',
  'listItems',
  'searchItems',
  'getItemLinkRevisions',
  'listItemLinkSources',
  'listImporterSchemas',
  'replaceItemLinks',
] as const satisfies readonly (keyof KnowledgeSequencesStorage)[];
type SequenceOperation = (typeof sequenceOperations)[number];

// What each sequence read answers when the service has no sequence operations yet: no sequences, so
// reads list no items as they did before this client forwarded them.
const noSequences: { [Operation in SequenceOperation]: () => unknown } = {
  getSequence: () => null,
  listSequenceSummaries: () => [],
  getItemsByExternalId: () => new Map(),
  getItem: () => null,
  listItems: () => ({ items: [], nextCursor: null }),
  searchItems: () => [],
  getItemLinkRevisions: () => new Map(),
  listItemLinkSources: () => [],
  listImporterSchemas: () => ({}),
  replaceItemLinks: () => false,
};

// Store-level writes the service runs in its own transaction: Core's tools check access first and
// pass what they checked, which the service rechecks under its locks.
const sequenceWriteOperations = ['createSequencePage', 'writeSequenceItems'] as const;

function own(target: object, key: string, value: unknown) {
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
}

function isUnknownOperation(error: unknown): boolean {
  return (error as { status?: unknown }).status === 404 && (error as Error).message === 'Knowledge operation not found';
}

// Dates cross the wire as `{ __knowledgeDate }` anywhere in a value, as the service has always read
// them. Maps are tagged `{ __knowledgeMap: entries }` only as the whole result of the operations that
// return one, and are revived only there, so caller data shaped like a Map tag stays plain JSON.
function dateTag(value: unknown): value is { __knowledgeDate: string } {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === 1 &&
    typeof (value as { __knowledgeDate?: unknown }).__knowledgeDate === 'string' &&
    !Number.isNaN(new Date((value as { __knowledgeDate: string }).__knowledgeDate).getTime())
  );
}

function encode(value: unknown): string {
  return JSON.stringify(value, function (key, item: unknown) {
    const original: unknown = key ? (this as Record<string, unknown>)[key] : item;
    if (original instanceof Date) return { __knowledgeDate: original.toISOString() };
    return original instanceof Map ? { __knowledgeMap: [...original] } : item;
  });
}

function decode<T>(text: string): T {
  return JSON.parse(text, (_key, value: unknown) => (dateTag(value) ? new Date(value.__knowledgeDate) : value)) as T;
}

// Sequence reads whose whole result is a Map.
const mapResults = new Set<string>(['getItemsByExternalId', 'getItemLinkRevisions']);

function mapResult(value: unknown): Map<unknown, unknown> {
  const entries = (value as { __knowledgeMap?: unknown } | null)?.__knowledgeMap;
  if (!Array.isArray(entries) || !entries.every(entry => Array.isArray(entry) && entry.length === 2)) {
    throw new Error('Knowledge service returned an invalid map');
  }
  return new Map(entries as [unknown, unknown][]);
}

/**
 * The hosted store's sequences: reads forwarded, raw writes and locks refused. Item writes go through
 * the store's `writeSequenceItems` instead, which the service runs under its own locks.
 */
class RemoteKnowledgeSequences extends KnowledgeSequencesStorage {
  constructor(private readonly storage: RemoteKnowledgeStorage) {
    super();
    for (const operation of sequenceOperations) {
      Object.defineProperty(this, operation, {
        value: (input?: unknown) => storage.sequenceRequest(operation, input),
        configurable: true,
        writable: true,
      });
    }
  }
  markSequence(): Promise<never> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('markSequence'));
  }
  lockSequence(): Promise<never> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('lockSequence'));
  }
  upsertItems(): Promise<never> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('upsertItems'));
  }
  removeItems(): Promise<never> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('removeItems'));
  }
  purgeItems(): Promise<never> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('purgeItems'));
  }
  saveImporterSchemas(): Promise<never> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('saveImporterSchemas'));
  }
  // Replaced per instance by the constructor with forwarding functions.
  declare getSequence: KnowledgeSequencesStorage['getSequence'];
  declare listSequenceSummaries: KnowledgeSequencesStorage['listSequenceSummaries'];
  declare getItemsByExternalId: KnowledgeSequencesStorage['getItemsByExternalId'];
  declare getItem: KnowledgeSequencesStorage['getItem'];
  declare listItems: KnowledgeSequencesStorage['listItems'];
  declare searchItems: KnowledgeSequencesStorage['searchItems'];
  declare getItemLinkRevisions: KnowledgeSequencesStorage['getItemLinkRevisions'];
  declare listItemLinkSources: KnowledgeSequencesStorage['listItemLinkSources'];
  declare listImporterSchemas: KnowledgeSequencesStorage['listImporterSchemas'];
  declare replaceItemLinks: KnowledgeSequencesStorage['replaceItemLinks'];
}

/**
 * Scopes the app declares in code conflict with the instance's. Each conflict names the scope key and
 * why: `changed` (the code changed a scope it declared earlier), `manual` (the scope was created in
 * Platform, not in code), `not-code-owned` (the key is Platform's), or `stale-version` (the
 * `updateScopes.expectedVersion` the app sent is no longer the instance's config version).
 *
 * @experimental
 */
export class KnowledgeScopeDeclarationConflictError extends Error {
  override readonly name = 'KnowledgeScopeDeclarationConflictError';
  constructor(
    /** The instance's config version now; pass it as `updateScopes.expectedVersion` to change code-owned scopes. */
    readonly configVersion: number | undefined,
    readonly conflicts: ReadonlyArray<{ key: string; reason: string }>,
    detail?: string,
  ) {
    super(scopeConflictMessage(configVersion, conflicts, detail));
  }
}

/**
 * The access token may not declare or change scopes: that takes an organization key with
 * `org:settings:manage` and write access to the Knowledge instance.
 *
 * @experimental
 */
export class KnowledgeScopeDeclarationForbiddenError extends Error {
  override readonly name = 'KnowledgeScopeDeclarationForbiddenError';
  constructor(detail?: string) {
    super(
      `PlatformKnowledge could not declare its scopes${detail ? `: ${detail}` : ''}. Declaring new scopes or changing ` +
        'code-managed ones needs an organization key with org:settings:manage and write access to the Knowledge instance.',
    );
  }
}

/**
 * The Knowledge service can't store scopes declared in code yet. Declared scopes are never dropped
 * silently: Knowledge calls fail until the service has the operation or the app stops declaring.
 *
 * @experimental
 */
export class KnowledgeScopeDeclarationUnsupportedError extends Error {
  override readonly name = 'KnowledgeScopeDeclarationUnsupportedError';
  constructor() {
    super(
      "This Knowledge service can't store scopes declared in code. Remove the PlatformKnowledge `scopes` option " +
        'and manage these scopes in Platform, or wait for the service to support it.',
    );
  }
}

function scopeConflictMessage(
  configVersion: number | undefined,
  conflicts: ReadonlyArray<{ key: string; reason: string }>,
  detail?: string,
): string {
  const lines = conflicts.map(({ key, reason }) => {
    if (reason === 'changed') {
      return `- "${key}" is managed in code and the app changed it. To apply the change, set \`updateScopes: { expectedVersion: ${configVersion} }\` in PlatformKnowledge for one deploy.`;
    }
    if (reason === 'stale-version') {
      return `- "${key}": the instance config changed since the version the app sent; read it again and set \`updateScopes: { expectedVersion: ${configVersion} }\`.`;
    }
    if (reason === 'manual' || reason === 'not-code-owned') {
      return `- "${key}" is managed in Platform, not in code. Declare it under another key, or remove it from Platform's Knowledge settings first.`;
    }
    return `- "${key}": ${reason}.`;
  });
  return [
    `PlatformKnowledge scopes conflict with the Knowledge instance${configVersion === undefined ? '' : ` (config version ${configVersion})`}${detail ? `: ${detail}` : ''}.`,
    ...lines,
    'Nothing was changed, and Knowledge calls fail until the declared scopes match.',
  ].join('\n');
}

type ScopeDeclaration = { scopes: KnowledgeScopeDeclarations; expectedVersion?: number };

class RemoteKnowledgeStorage extends KnowledgeStorage {
  readonly #unsupported = new Set<BatchOperation | ItemLinkOperation | 'getSchemas'>();
  readonly #sequences = new RemoteKnowledgeSequences(this);
  // Sequence operations an older service answered as unknown. Each is turned off on its own, so one
  // missing operation leaves the others usable; a service without getSequence has no sequences at all.
  #missingSequenceOps = new Set<string>();

  #noActivityRange = false;
  #noExpectedParent = false;

  // Scopes declared in code go to the service before anything that depends on them. A refusal
  // (conflict, no permission, a service without the operation) stays: every later call fails with it.
  #declaration: ScopeDeclaration | undefined;
  #declared: Promise<void> | undefined;

  constructor(
    private readonly endpoint: string,
    private readonly token: PlatformAccessToken,
    declaration?: ScopeDeclaration,
  ) {
    super({ storageIsolationKey: endpoint });
    this.#declaration = declaration;
    // Forwarded operations are set on the instance itself, so every method, including ones it inherits
    // from KnowledgeStorage, reaches the service when it calls them on `this`.
    for (const operation of operations) {
      if (operation === 'listPageActivity' || operation === 'materializeScope') continue;
      own(this, operation, (input?: unknown) => this.request(operation, input));
    }
    own(this, 'listPageActivity', (input: Parameters<KnowledgeStorage['listPageActivity']>[0]) =>
      this.#listPageActivity(input),
    );
    own(this, 'materializeScope', (input: Parameters<KnowledgeStorage['materializeScope']>[0]) =>
      this.#materializeScope(input),
    );
    for (const operation of sequenceWriteOperations) {
      own(this, operation, (input: unknown) => this.#sequenceWrite(operation, input));
    }
    // An optional batch read reads as absent once the service has answered that it doesn't have it.
    for (const operation of batchOperations) {
      Object.defineProperty(this, operation, {
        get: () => (this.#unsupported.has(operation) ? undefined : (input: never) => this.#batch(operation, input)),
        configurable: true,
      });
    }
    // Methods keep working when taken off the store, as callers may pass them around.
    for (
      let proto = Object.getPrototypeOf(this);
      proto && proto !== Object.prototype;
      proto = Object.getPrototypeOf(proto)
    ) {
      for (const key of Object.getOwnPropertyNames(proto)) {
        if (key === 'constructor' || Object.prototype.hasOwnProperty.call(this, key)) continue;
        const value = Object.getOwnPropertyDescriptor(proto, key)?.value;
        if (typeof value === 'function') own(this, key, value.bind(this));
      }
    }
  }

  private async request(operation: string, input?: unknown): Promise<unknown> {
    if (this.#declaration) await this.#declare(this.#declaration);
    return this.#send(operation, input);
  }

  #declare(declaration: ScopeDeclaration): Promise<void> {
    this.#declared ??= this.#send('declareScopes', declaration).then(
      () => {
        this.#declaration = undefined;
      },
      (error: unknown) => {
        const status = (error as { status?: unknown }).status;
        let refusal: unknown;
        if (isUnknownOperation(error)) refusal = new KnowledgeScopeDeclarationUnsupportedError();
        else if (error instanceof KnowledgeScopeDeclarationConflictError) refusal = error;
        else if (status === 403) refusal = new KnowledgeScopeDeclarationForbiddenError((error as Error).message);
        if (refusal === undefined) {
          // A failure that may pass (a timeout, a 5xx) is tried again on the next call.
          this.#declared = undefined;
          throw error;
        }
        this.#declared = Promise.reject(refusal);
        this.#declared.catch(() => {});
        throw refusal;
      },
    );
    return this.#declared;
  }

  async #send(operation: string, input?: unknown): Promise<unknown> {
    const token = typeof this.token === 'function' ? await this.token() : this.token;
    const response = await fetch(`${this.endpoint}/operations/${operation}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        // This client merges the instance's scope declarations (`getScopeDeclarations`) into its own, so
        // the service leaves its read views as they are rather than widening them for older clients.
        'x-mastra-knowledge-store-declarations': 'merged',
      },
      body: encode({ input }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (!response.ok) {
      let body: {
        name?: string;
        detail?: string;
        title?: string;
        error?: { name?: string; message?: string };
        key?: unknown;
        parentId?: unknown;
        pageId?: unknown;
        pages?: unknown;
        address?: unknown;
        configVersion?: unknown;
        conflicts?: unknown;
      } = {};
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === 'object') body = parsed;
      } catch {
        // Gateways can return non-JSON error pages.
      }
      const message =
        body.detail ||
        body.error?.message ||
        body.title ||
        (text
          ? `Knowledge request failed (${response.status}): ${text}`
          : `Knowledge request failed (${response.status})`);
      const name = body.name ?? body.error?.name;
      if (name === 'KnowledgeScopeDeclarationConflictError') {
        const conflicts = Array.isArray(body.conflicts)
          ? body.conflicts.flatMap((conflict: unknown) => {
              const { key, reason } = (conflict ?? {}) as { key?: unknown; reason?: unknown };
              return typeof key === 'string' && typeof reason === 'string' ? [{ key, reason }] : [];
            })
          : [];
        const configVersion = typeof body.configVersion === 'number' ? body.configVersion : undefined;
        throw Object.assign(new KnowledgeScopeDeclarationConflictError(configVersion, conflicts, body.detail), {
          status: response.status,
        });
      }
      if (name === 'KnowledgeNotFoundError') {
        const error = new KnowledgeNotFoundError('record', operation);
        error.message = message;
        throw error;
      }
      if (name === 'KnowledgeConflictError') {
        const error = new KnowledgeConflictError(operation);
        error.message = message;
        throw error;
      }
      if (name === 'KnowledgePageKeyConflictError') {
        const key = typeof body.key === 'string' ? body.key : '';
        const parentId = typeof body.parentId === 'string' ? body.parentId : '';
        const error = new KnowledgePageKeyConflictError(key, parentId);
        error.message = message;
        throw error;
      }
      if (name === 'KnowledgePageHasChildrenError') {
        const error = new KnowledgePageHasChildrenError('');
        error.message = message;
        throw error;
      }
      if (name === 'KnowledgePageDepthError') {
        const error = new KnowledgePageDepthError('');
        error.message = message;
        throw Object.assign(error, { status: response.status });
      }
      if (name === 'KnowledgeMoveTooLargeError') {
        const pageId = typeof body.pageId === 'string' ? body.pageId : '';
        const pages = typeof body.pages === 'number' ? body.pages : 0;
        const error = new KnowledgeMoveTooLargeError(pageId, pages);
        error.message = message;
        throw Object.assign(error, { status: response.status });
      }
      if (name === 'KnowledgeScopeDeleteTooLargeError') {
        const address = typeof body.address === 'string' ? body.address : '';
        const TooLarge = (coreStorage as { KnowledgeScopeDeleteTooLargeError?: new (address: string) => Error })
          .KnowledgeScopeDeleteTooLargeError;
        const error = TooLarge ? new TooLarge(address) : Object.assign(new Error(message), { name, address });
        error.message = message;
        throw Object.assign(error, { status: response.status });
      }
      throw Object.assign(new Error(message), { status: response.status });
    }
    return decode<{ result?: unknown }>(text).result;
  }

  async sequenceRequest(operation: SequenceOperation, input: unknown): Promise<unknown> {
    if (this.#missingSequenceOps.has(operation)) return noSequences[operation]();
    // Without replaceItemLinks no item-link rewrite can succeed. Reporting no revisions makes Core
    // skip those items, as it does on a store without sequences, instead of retrying a write that
    // looks lost.
    if (operation === 'getItemLinkRevisions' && this.#missingSequenceOps.has('replaceItemLinks')) return new Map();
    try {
      const result = await this.request(`sequences.${operation}`, input);
      return mapResults.has(operation) ? mapResult(result) : result;
    } catch (error) {
      if (!isUnknownOperation(error)) throw error;
      this.#missingSequenceOps.add(operation);
      return noSequences[operation]();
    }
  }

  async #sequenceWrite(operation: string, input: unknown): Promise<unknown> {
    if (this.#missingSequenceOps.has(operation)) throw new KnowledgeUnsupportedCapabilityError('sequences');
    try {
      return await this.request(operation, input);
    } catch (error) {
      if (!isUnknownOperation(error)) throw error;
      this.#missingSequenceOps.add(operation);
      throw new KnowledgeUnsupportedCapabilityError('sequences');
    }
  }

  #writesSequences(): boolean {
    return (
      !this.#missingSequenceOps.has('getSequence') &&
      !this.#missingSequenceOps.has('createSequencePage') &&
      !this.#missingSequenceOps.has('writeSequenceItems')
    );
  }

  override get sequences(): KnowledgeSequencesStorage | undefined {
    return this.#missingSequenceOps.has('getSequence') ? undefined : this.#sequences;
  }

  async #listPageActivity(input: Parameters<KnowledgeStorage['listPageActivity']>[0]) {
    if (!input.since && !input.until && !input.before && input.order !== 'asc' && input.after === undefined) {
      return this.request('listPageActivity', input);
    }
    // Older services may accept the original operation but ignore the range or cursor.
    if (!this.#noActivityRange) {
      try {
        return await this.request('listPageActivityRange', input);
      } catch (error) {
        if (!isUnknownOperation(error)) throw error;
        this.#noActivityRange = true;
      }
    }
    throw new KnowledgeUnsupportedCapabilityError('listPageActivity date range');
  }

  async #materializeScope(input: Parameters<KnowledgeStorage['materializeScope']>[0]) {
    if (input.expectedParentId === undefined) return this.request('materializeScope', input);
    // An older service could ignore expectedParentId, including an explicit null (no parent).
    if (!this.#noExpectedParent) {
      try {
        return await this.request('materializeScopeWithExpectedParent', input);
      } catch (error) {
        if (!isUnknownOperation(error)) throw error;
        this.#noExpectedParent = true;
      }
    }
    throw new KnowledgeUnsupportedCapabilityError('atomic scope placement');
  }

  async #batch(operation: BatchOperation, input: never): Promise<unknown> {
    try {
      return await this.request(operation, input);
    } catch (error) {
      if (!isUnknownOperation(error)) throw error;
      this.#unsupported.add(operation);
      return operation === 'getPagesAtPaths' ? this.#pagesAtPaths(input) : this.#pinsByTier(input);
    }
  }

  #pagesAtPaths({ lookups, read }: Parameters<NonNullable<KnowledgeStorage['getPagesAtPaths']>>[0]) {
    return Promise.all(lookups.map(lookup => this.request('getPageByPath', { ...lookup, read })));
  }

  /** What `listPinsByTier` returns, from `listPins` tier by tier, as Core reads them without it. */
  async #pinsByTier({
    tiers,
    count,
    limit = Infinity,
    ...filters
  }: Parameters<NonNullable<KnowledgeStorage['listPinsByTier']>>[0]) {
    const pins: KnowledgeListedPin[] = [];
    const seen = new Set<string>();
    for (const audience of tiers) {
      let cursor: string | undefined;
      do {
        const page = (await this.request('listPins', {
          ...filters,
          audience,
          cursor,
          ...(Number.isFinite(limit) && { limit: limit - pins.length }),
        })) as { pins: KnowledgeListedPin[]; nextCursor?: string };
        for (const pin of page.pins) {
          if (seen.has(pin.id) || pins.length >= limit) continue;
          seen.add(pin.id);
          pins.push(pin);
        }
        cursor = page.nextCursor;
      } while (cursor && pins.length < limit);
      if (pins.length >= limit) break;
    }
    if (!count) return { pins };
    const audience = [...new Set(tiers.flat())];
    const { total } = (await this.request('listPins', { ...filters, audience, limit: 1, count: true })) as {
      total?: number;
    };
    return { pins, total };
  }

  /** The links in and out of a set of items. Refused as unsupported by a service without it. */
  override listItemLinkWindow(
    input: Parameters<KnowledgeStorage['listItemLinkWindow']>[0],
  ): ReturnType<KnowledgeStorage['listItemLinkWindow']> {
    return this.#itemLinks('listItemLinkWindow', input) as ReturnType<KnowledgeStorage['listItemLinkWindow']>;
  }

  /** The items that link to a page. Refused as unsupported by a service without it. */
  override listItemLinksTo(
    input: Parameters<KnowledgeStorage['listItemLinksTo']>[0],
  ): ReturnType<KnowledgeStorage['listItemLinksTo']> {
    return this.#itemLinks('listItemLinksTo', input) as ReturnType<KnowledgeStorage['listItemLinksTo']>;
  }

  async #itemLinks(operation: ItemLinkOperation, input: unknown): Promise<unknown> {
    if (!this.#unsupported.has(operation)) {
      try {
        return await this.request(operation, input);
      } catch (error) {
        if (!isUnknownOperation(error)) throw error;
        this.#unsupported.add(operation);
      }
    }
    throw new KnowledgeUnsupportedCapabilityError(operation);
  }

  /**
   * The instance's named property schemas: its config's `propertySchemas` and the ones its importers
   * saved, as the service resolves them. A service without the operation answers 404 "Knowledge operation
   * not found"; the client then reads the importer-saved schemas only, as the base store does.
   */
  override async getSchemas(): Promise<Record<string, unknown>> {
    if (!this.#unsupported.has('getSchemas')) {
      try {
        const result = await this.request('getSchemas');
        if (!result || typeof result !== 'object' || Array.isArray(result)) {
          throw new Error('Knowledge service answered getSchemas without a schema record');
        }
        return result as Record<string, unknown>;
      } catch (error) {
        if (!isUnknownOperation(error)) throw error;
        this.#unsupported.add('getSchemas');
      }
    }
    return super.getSchemas();
  }

  /**
   * The scope declarations the instance supplies, such as the ones its importers write to, with their
   * access rules. A service that doesn't have the operation yet answers 404 "Knowledge operation not
   * found" and supplies none. Any other failure, including another 404 (a missing instance, a wrong
   * URL), and anything but a declaration record is a broken response, not "none".
   */
  override async getScopeDeclarations(): Promise<KnowledgeScopeDeclarations> {
    let result: unknown;
    try {
      result = await this.request('getScopeDeclarations');
    } catch (error) {
      if (isUnknownOperation(error)) return {};
      throw error;
    }
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new Error('Knowledge service answered getScopeDeclarations without a declaration record');
    }
    return result as KnowledgeScopeDeclarations;
  }

  /**
   * Deletes one chunk of a scope on the service, which runs it in its own transaction; the client can't
   * hold one across requests. A service without the operation can't delete scopes.
   */
  override async deleteScopeChunk(input: DeleteKnowledgeScopeChunkInput): Promise<DeleteKnowledgeScopeChunkResult> {
    try {
      return (await this.request('deleteScopeChunk', input)) as DeleteKnowledgeScopeChunkResult;
    } catch (error) {
      if (isUnknownOperation(error)) throw new KnowledgeUnsupportedCapabilityError('deleteScope');
      throw error;
    }
  }

  override getCapabilities() {
    return {
      contractVersion: 5,
      supportsIndexRecords: false,
      schemaVersion: 4,
      supportsActivityDateRange: !this.#noActivityRange,
      supportsActivityAscending: !this.#noActivityRange,
      supportsExpectedParent: !this.#noExpectedParent,
      supportsSchemaInspection: false,
      supportsExplicitReset: false,
      // The service's stores keep a pin's kind and depth, so listing pins round-trip.
      supportsPinKinds: true,
      // The service runs sequence page creation and item writes in its own transactions.
      supportsSequenceWrites: this.#writesSequences(),
    } as const;
  }

  override async dangerouslyClearAll(): Promise<void> {
    throw new Error('Hosted Knowledge cannot be cleared from the client');
  }
}

const DEFAULT_API_URL = 'https://knowledge-api.mastra.ai';

export class PlatformKnowledge extends Knowledge {
  readonly #importerClasses: readonly PlatformKnowledgeImporterClass[];
  readonly #deniedCredentialEnv: readonly string[];
  #importerWarnings: string[] = [];
  readonly #apiUrl: string;
  readonly #instanceId: string;

  constructor(options: PlatformKnowledgeOptions = {}) {
    // `MASTRA_KNOWLEDGE_ACCESS_TOKEN` is a Knowledge-only credential, narrower than the general
    // Platform token, so it's preferred when set.
    const token =
      options.accessToken ??
      (process.env.MASTRA_KNOWLEDGE_ACCESS_TOKEN?.trim() || undefined) ??
      process.env.MASTRA_PLATFORM_ACCESS_TOKEN ??
      process.env.MASTRA_PLATFORM_SECRET_KEY;
    const instanceId = options.instanceId ?? process.env.MASTRA_KNOWLEDGE_INSTANCE_ID;
    const apiUrl = options.apiUrl ?? (process.env.MASTRA_KNOWLEDGE_API_URL?.trim() || undefined) ?? DEFAULT_API_URL;
    if (!token) {
      throw new Error(
        'PlatformKnowledge requires a Knowledge token or Platform access token, and a Knowledge instance ID',
      );
    }
    if (!instanceId) {
      throw new Error(
        'PlatformKnowledge requires a Knowledge instance ID: set MASTRA_KNOWLEDGE_INSTANCE_ID or pass instanceId',
      );
    }
    const {
      accessToken: _accessToken,
      projectId: _projectId,
      instanceId: _instanceId,
      apiUrl: _apiUrl,
      scopes,
      updateScopes,
      importers = [],
      deniedCredentialEnv = [],
      ...config
    } = options;
    if (scopes !== undefined && (!scopes || typeof scopes !== 'object' || Array.isArray(scopes))) {
      throw new TypeError('PlatformKnowledge `scopes` takes scope declarations keyed by scope pattern.');
    }
    if (updateScopes !== undefined) {
      if (!scopes || Object.keys(scopes).length === 0) {
        throw new TypeError('PlatformKnowledge `updateScopes` needs the `scopes` it updates.');
      }
      if (!Number.isInteger(updateScopes?.expectedVersion) || updateScopes.expectedVersion < 0) {
        throw new TypeError(
          'PlatformKnowledge `updateScopes.expectedVersion` takes the config version a conflict reported.',
        );
      }
    }
    const declaration =
      scopes && Object.keys(scopes).length > 0
        ? { scopes, ...(updateScopes && { expectedVersion: updateScopes.expectedVersion }) }
        : undefined;
    const endpoint = `${apiUrl.replace(/\/$/, '')}/v1/knowledge/${encodeURIComponent(instanceId)}`;
    const storage = new MastraCompositeStore({
      id: `platform-knowledge-${instanceId}`,
      domains: { knowledge: new RemoteKnowledgeStorage(endpoint, token, declaration) },
    });
    super({
      ...config,
      // Hosts register Knowledge under its id, so it must be the same on every boot.
      id: config.id ?? `platform-knowledge-${instanceId}`,
      tools: config.tools ?? { read: true },
      // The instance serves every scope declaration and access grant through `getScopeDeclarations`, so
      // there is one place that says who reads what. Scopes from the `scopes` option are stored on the
      // instance first (see RemoteKnowledgeStorage) and come back through it; giving them to Core here
      // too would let code rules silently win over the instance's for a key both declare.
      scopes: {},
      storage,
    });
    this.#apiUrl = apiUrl;
    this.#instanceId = instanceId;
    // Older cores in the peer range have no importers on Knowledge: Platform could list the classes but
    // never run them, so refuse rather than start half-working.
    if (importers.length > 0 && !('importers' in Knowledge.prototype)) {
      throw new TypeError(
        'PlatformKnowledge `importers` needs a @mastra/core with Knowledge importers. Upgrade @mastra/core.',
      );
    }
    const classes: PlatformKnowledgeImporterClass[] = [];
    const seen = new Set<PlatformKnowledgeImporterClass>();
    for (const importer of importers) {
      if (typeof importer !== 'function' || typeof importer.toManifest !== 'function') {
        throw new TypeError(
          'PlatformKnowledge `importers` takes importer classes, e.g. `[HelpSpotImporter]`, not instances: Platform supplies each binding.',
        );
      }
      // Every class is judged once, so a dropped class listed again doesn't warn again.
      if (seen.has(importer)) continue;
      seen.add(importer);
      if (classes.some(known => known.id === importer.id)) {
        this.#importerWarnings.push(
          `PlatformKnowledge has two importer classes with the id "${importer.id}"; keeping the first one listed. Give each class its own id.`,
        );
        continue;
      }
      classes.push(importer);
    }
    this.#importerClasses = Object.freeze(classes);
    this.#deniedCredentialEnv = Object.freeze([...deniedCredentialEnv]);
  }

  // The logger a Knowledge starts with drops warnings, so they wait for the first one the app's Mastra
  // hands over. Mastra hands one over more than once while it starts; warn only the first time.
  override __setLogger(logger: IMastraLogger): void {
    super.__setLogger(logger);
    for (const message of this.#importerWarnings) this.logger.warn(message);
    this.#importerWarnings = [];
  }

  /**
   * The importer classes from the `importers` option, each id once, in the order given.
   *
   * @experimental
   */
  get importerClasses(): readonly PlatformKnowledgeImporterClass[] {
    return this.#importerClasses;
  }

  /**
   * Answers Mastra Platform's trigger for one importer run. Mount it at
   * `POST /_mastra/knowledge-importers/run` with `registerApiRoute`. The request's run token is the only input: the run is claimed
   * from this instance's Knowledge API, its credentials are read from the app's environment, and it
   * runs one of `importerClasses` in the background. Answers 202 once started, 401 without a run
   * token, 404 for another instance's run.
   *
   * @experimental
   */
  handleImporterRun(request: Request): Promise<Response> {
    return handleImporterRun(request, {
      apiUrl: this.#apiUrl,
      instanceId: this.#instanceId,
      importers: this.#importerClasses,
      deniedCredentialEnv: this.#deniedCredentialEnv,
      onDeniedCredential: name =>
        this.logger.warn(`Knowledge importer run asked for ${name}, which importers may not read`),
      onError: error => this.logger.error('Knowledge importer run failed', { error }),
    });
  }
}

export { encode as encodeKnowledgeTransport, decode as decodeKnowledgeTransport };
export { operations as knowledgeOperations };
export {
  sequenceOperations as knowledgeSequenceOperations,
  sequenceWriteOperations as knowledgeSequenceWriteOperations,
};
