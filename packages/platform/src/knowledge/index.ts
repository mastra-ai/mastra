import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import { Knowledge } from '@mastra/core/knowledge';
import * as coreKnowledge from '@mastra/core/knowledge';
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
  KnowledgeSequenceItemBatchResult,
  KnowledgeSequenceItemUpsertResult,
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

/**
 * The scopes one app declares in code, with their access rules. Sending the same declarations again, as
 * every boot does, changes nothing. A key that already exists in Platform, or a scope whose rules changed,
 * is refused with `KnowledgeScopeDeclarationConflictError`, and Knowledge calls fail until that is
 * resolved. Declaring new scopes needs an organization key with `org:settings:manage`.
 *
 * @experimental
 */
export interface KnowledgeCodeScopes {
  /**
   * This app's name on the instance: up to 64 letters, digits, dots, dashes or underscores, starting with
   * a letter or digit. Keep it the same across deploys, and give each app that shares the instance its
   * own: when an app's new declarations leave out a scope it declared before, and no other app declares
   * it, the scope is no longer managed in code.
   */
  app: string;
  /**
   * Every scope the app declares, keyed by scope pattern. An empty object declares nothing: scopes the
   * app declared before, and no other app declares, are no longer managed in code, so admins can edit or
   * delete them.
   */
  declarations: KnowledgeScopeDeclarations;
  /**
   * Applies changes to scopes already managed in code. Set it to the config version a conflict reported;
   * a stale version is refused, so two deploys can't overwrite each other. Remove it once the change is
   * applied.
   */
  expectedVersion?: number;
}

export interface PlatformKnowledgeOptions extends Omit<
  KnowledgeConfig,
  'storage' | 'vector' | 'embedder' | 'embedderOptions' | 'scopes' | 'importers'
> {
  /** A token, or a function called before every request so long-lived clients never hold an expired one. */
  accessToken?: PlatformAccessToken;
  /** A scoped app token, instead of accessToken. Never falls back to host credentials. */
  appToken?: string;
  /** Concrete scopes for this app token run. Omit for all grants, or pass [] for none. */
  scopes?: readonly string[];
  /**
   * Scopes this app declares in code. They are stored on the Knowledge instance before the first
   * Knowledge call and shown there as managed in code. Can't be combined with `appToken`.
   *
   * @experimental
   */
  codeScopes?: KnowledgeCodeScopes;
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

// The generic transport revives `{ __knowledgeDate }` anywhere in a value, as the service has always read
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

// Revive only page dates in the pages a result carries. Properties can contain literal objects that
// look like date tags; the rest of the result revives as usual.
function decodePages(text: string): unknown {
  const { result } = JSON.parse(text) as { result: unknown };
  const pages = new Set(pagesIn(result));
  const revive = (value: unknown): unknown => {
    if (dateTag(value)) return new Date(value.__knowledgeDate);
    if (!value || typeof value !== 'object') return value;
    const record = value as Record<string, unknown>;
    const keys = pages.has(value) ? pageDates.filter(key => key in record) : Object.keys(record);
    for (const key of keys) record[key] = revive(record[key]);
    return value;
  };
  return revive(result);
}

const pageDates = ['createdAt', 'updatedAt', 'occurredAt', 'deletedAt'];

// Where the pages are in a page-returning result: the result itself, a list, `{ pages }`,
// `{ scope }`, or search hits that carry `page`.
function pagesIn(result: unknown): unknown[] {
  if (Array.isArray(result))
    return result.map(entry => (entry && typeof entry === 'object' && 'page' in entry ? entry.page : entry));
  if (result && typeof result === 'object') {
    if ('pages' in result && Array.isArray(result.pages)) return result.pages;
    if ('scope' in result) return [result.scope];
  }
  return [result];
}

// Operations whose results are or carry pages.
const pageResults = new Set<string>([
  'getPage',
  'getPageByPath',
  'getPages',
  'getPagesAtPaths',
  'findPagesByName',
  'listPages',
  'listChildPages',
  'createPage',
  'updatePage',
  'movePage',
  'mergePages',
  'deletePage',
  'searchPages',
  'getScopesByAddress',
  'listChildScopes',
  'materializeScope',
  'materializeScopeWithExpectedParent',
]);

// Sequence reads whose whole result is a Map.
const mapResults = new Set<string>(['getItemsByExternalId', 'getItemLinkRevisions']);

function mapResult(value: unknown): Map<unknown, unknown> {
  const entries = (value as { __knowledgeMap?: unknown } | null)?.__knowledgeMap;
  if (!Array.isArray(entries) || !entries.every(entry => Array.isArray(entry) && entry.length === 2)) {
    throw new Error('Knowledge service returned an invalid map');
  }
  return new Map(entries as [unknown, unknown][]);
}

const KNOWLEDGE_ERROR_ID = /^KNOWLEDGE_[A-Z][A-Z_]*$/;

/** Input the service refused under a stable ID. Its message may quote page text, so logs get the ID instead. */
class HostedKnowledgeInputError extends MastraError {
  constructor(
    id: Uppercase<string>,
    text: string,
    readonly status: number,
  ) {
    super({ id, domain: ErrorDomain.TOOL, category: ErrorCategory.USER, text });
  }

  override toJSON() {
    return { ...super.toJSON(), message: this.id };
  }

  override toJSONDetails() {
    return { ...super.toJSONDetails(), message: this.id };
  }
}

function sequencePropertiesError({
  name,
  message,
  itemType,
  key,
}: {
  name: string | undefined;
  message: string;
  itemType?: unknown;
  key?: unknown;
}) {
  if (
    name !== 'KnowledgeSequenceItemPropertiesError' ||
    typeof key !== 'string' ||
    (itemType !== null && typeof itemType !== 'string')
  )
    return;
  const error = new coreStorage.KnowledgeSequenceItemPropertiesError(itemType, key, '');
  error.message = message;
  return error;
}

type SequenceUpsert = Omit<Parameters<KnowledgeSequencesStorage['upsertItems']>[0], 'refusals'>;

/** Reads and guarded upserts cross the wire. Locks and raw mutations stay on the service. */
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
  upsertItems(input: SequenceUpsert & { refusals: 'report' }): Promise<KnowledgeSequenceItemBatchResult[]>;
  upsertItems(input: SequenceUpsert & { refusals?: 'throw' }): Promise<KnowledgeSequenceItemUpsertResult[]>;
  async upsertItems(
    input: SequenceUpsert & { refusals?: 'throw' | 'report' },
  ): Promise<KnowledgeSequenceItemBatchResult[]> {
    if (!input.items.length) return [];
    const results = (await this.storage.sequenceWrite(
      'upsertSequenceItems',
      input,
    )) as KnowledgeSequenceItemBatchResult[];
    return results.map(result => {
      if (result.status !== 'refused') return result;
      const { error } = result;
      if ('externalId' in error)
        return {
          status: 'refused',
          error: new coreStorage.KnowledgeSequencePageItemError(input.sequenceId, error.externalId),
        };
      const propertiesError = sequencePropertiesError(error);
      if (propertiesError) return { status: 'refused', error: propertiesError };
      if ('field' in error && typeof error.field === 'string') {
        return {
          status: 'refused',
          error: Object.assign(new coreStorage.KnowledgeSequenceItemInvalidError(error.field, error.message), error),
        };
      }
      return { status: 'refused', error: new TypeError(error.message) };
    });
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
 * Platform, not in code), `not-code-owned` (the scope is new, and `codeScopes.expectedVersion` only
 * changes scopes already in code), or `stale-version` (the `codeScopes.expectedVersion` the app sent
 * is no longer the instance's config version).
 *
 * @experimental
 */
export class KnowledgeScopeDeclarationConflictError extends Error {
  override readonly name = 'KnowledgeScopeDeclarationConflictError';
  constructor(
    /** The instance's config version now; pass it as `codeScopes.expectedVersion` to change code-owned scopes. */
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
      `PlatformKnowledge could not declare its scopes${detail ? `: ${withoutFullStop(detail)}` : ''}. Declaring new scopes or changing ` +
        'code-managed ones needs an organization key with org:settings:manage and write access to the Knowledge instance.',
    );
  }
}

/**
 * The Knowledge service can't store scopes declared in code yet, or can't take an empty set of them.
 * Declarations are never dropped silently: Knowledge calls fail until the service supports them or the
 * app stops sending them.
 *
 * @experimental
 */
export class KnowledgeScopeDeclarationUnsupportedError extends Error {
  override readonly name = 'KnowledgeScopeDeclarationUnsupportedError';
  constructor(
    message = "This Knowledge service can't store scopes declared in code. Remove the PlatformKnowledge `codeScopes` option " +
      'and manage these scopes in Platform, or wait for the service to support it.',
  ) {
    super(message);
  }
}

/** Service details usually end in a full stop; the messages here add their own. */
const withoutFullStop = (detail: string) => detail.replace(/\.$/, '');

const NEW_SCOPE_FIRST =
  'deploy it first without `codeScopes.expectedVersion`, with your other declarations unchanged. Then deploy the changes to them.';

function scopeConflictMessage(
  configVersion: number | undefined,
  conflicts: ReadonlyArray<{ key: string; reason: string }>,
  detail?: string,
): string {
  const lines = conflicts.map(({ key, reason }) => {
    if (reason === 'changed') {
      return `- "${key}" is managed in code and the app changed it. To apply the change, set \`codeScopes.expectedVersion\` to ${configVersion} in PlatformKnowledge for one deploy.`;
    }
    if (reason === 'stale-version') {
      return `- "${key}": the instance config changed since the version the app sent. To change a scope that is already in code, read the config again and set \`codeScopes.expectedVersion\` to ${configVersion}. If this scope is new, ${NEW_SCOPE_FIRST}`;
    }
    if (reason === 'not-code-owned') {
      return `- "${key}" is new, and \`codeScopes.expectedVersion\` only changes scopes that are already in code. To add this scope, ${NEW_SCOPE_FIRST}`;
    }
    if (reason === 'manual') {
      return `- "${key}" is managed in Platform, not in code. Declare it under another key, or remove it from Platform's Knowledge settings first.`;
    }
    return `- "${key}": ${reason}.`;
  });
  return [
    `PlatformKnowledge scopes conflict with the Knowledge instance${configVersion === undefined ? '' : ` (config version ${configVersion})`}${detail ? `: ${withoutFullStop(detail)}` : ''}.`,
    ...lines,
    'Nothing was changed, and Knowledge calls fail until the declared scopes match.',
  ].join('\n');
}

/** The input of the service's `declareScopes` operation; `source` is the declaring app's name. */
type ScopeDeclaration = { source: string; scopes: KnowledgeScopeDeclarations; expectedVersion?: number };

const CODE_SCOPES_APP = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function isPlainObject(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

function scopeDeclaration(codeScopes: KnowledgeCodeScopes): ScopeDeclaration {
  const { app, declarations, expectedVersion } = codeScopes ?? {};
  if (typeof app !== 'string' || !CODE_SCOPES_APP.test(app)) {
    throw new TypeError(
      'PlatformKnowledge `codeScopes.app` takes the name of the app that declares the scopes: up to 64 letters, ' +
        'digits, dots, dashes or underscores, starting with a letter or digit.',
    );
  }
  // A scope missing from the set leaves code, so anything JSON would drop or empty is refused here.
  if (!isPlainObject(declarations)) {
    throw new TypeError(
      'PlatformKnowledge `codeScopes.declarations` takes a plain object of scope declarations keyed by scope pattern.',
    );
  }
  for (const [key, value] of Object.entries(declarations)) {
    if (!isPlainObject(value)) {
      throw new TypeError(
        `PlatformKnowledge \`codeScopes.declarations\` needs an object for "${key}". To drop a scope from code, leave its key out.`,
      );
    }
  }
  if (expectedVersion !== undefined && (!Number.isInteger(expectedVersion) || expectedVersion < 0)) {
    throw new TypeError('PlatformKnowledge `codeScopes.expectedVersion` takes the config version a conflict reported.');
  }
  // Copied, so later edits to the app's object can't change what is sent.
  return {
    source: app,
    scopes: structuredClone({ ...declarations }),
    ...(expectedVersion !== undefined && { expectedVersion }),
  };
}
type PageWrite = 'createPage' | 'updatePage' | 'movePage';

class RemoteKnowledgeStorage extends KnowledgeStorage {
  override pinnedMaxTokens: number | undefined = undefined;
  readonly #unsupported = new Set<BatchOperation | ItemLinkOperation | 'getSchemas'>();
  readonly #sequences = new RemoteKnowledgeSequences(this);
  // Sequence operations an older service answered as unknown. Each is turned off on its own, so one
  // missing operation leaves the others usable; a service without getSequence has no sequences at all.
  #missingSequenceOps = new Set<string>();

  #noActivityRange = false;
  #noItemSearchOptions = false;
  #noExpectedParent = false;

  // Scopes declared in code go to the service before anything that depends on them. A refusal
  // (conflict, no permission, a service without the operation) stays: every later call fails with it.
  #declaration: ScopeDeclaration | undefined;
  #declared: Promise<void> | undefined;

  constructor(
    private readonly endpoint: string,
    private readonly token: PlatformAccessToken,
    private readonly runScopes?: readonly string[],
    declaration?: ScopeDeclaration,
  ) {
    super({ storageIsolationKey: endpoint });
    this.#declaration = declaration;
    // Forwarded operations are set on the instance itself, so every method, including ones it inherits
    // from KnowledgeStorage, reaches the service when it calls them on `this`.
    for (const operation of operations) {
      if (operation === 'listPageActivity' || operation === 'materializeScope') continue;
      if (operation === 'listPages' || operation === 'searchPages') {
        own(this, operation, async (input: Parameters<KnowledgePageStore[typeof operation]>[0]) => {
          // JSON.stringify would silently change a non-finite number to null.
          if (input.properties !== undefined) coreStorage.checkKnowledgeSearchProperties(input.properties);
          return this.request(operation, input);
        });
      } else if (operation === 'createPage' || operation === 'updatePage' || operation === 'movePage') {
        own(this, operation, async (input: Parameters<KnowledgeStorage[PageWrite]>[0]) => {
          if (!input.record) return this.request(operation, input);
          const { schema, type, properties, requireStrictPages } = input.record;
          if (operation === 'createPage' && requireStrictPages !== undefined)
            throw new KnowledgeUnsupportedCapabilityError('requireStrictPages');
          // The service binds the schema. Keep caller properties as JSON, not transport dates.
          const record = { schema, type, properties: properties && JSON.parse(JSON.stringify(properties)) };
          return this.request(operation, { ...input, record });
        });
      } else {
        own(this, operation, (input?: unknown) => this.request(operation, input));
      }
    }
    own(this, 'listPageActivity', (input: Parameters<KnowledgeStorage['listPageActivity']>[0]) =>
      this.#listPageActivity(input),
    );
    own(this, 'materializeScope', (input: Parameters<KnowledgeStorage['materializeScope']>[0]) =>
      this.#materializeScope(input),
    );
    for (const operation of sequenceWriteOperations) {
      own(this, operation, async (input: Parameters<KnowledgeStorage[typeof operation]>[0]) => {
        if ('page' in input && input.page.record !== undefined)
          throw new KnowledgeUnsupportedCapabilityError('sequence page records');
        return this.sequenceWrite(operation, input);
      });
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

  async request(operation: string, input?: unknown): Promise<unknown> {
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
        else if (status === 400 && Object.keys(declaration.scopes).length === 0) {
          // Older services answer an empty set as a bad request that doesn't say what was wrong with it.
          refusal = new KnowledgeScopeDeclarationUnsupportedError(
            `The Knowledge service refused an empty \`codeScopes.declarations\`: ${withoutFullStop((error as Error).message)}. ` +
              "An older service can't drop an app's last scope. No scopes were released, and Knowledge calls fail until " +
              'you put back the declarations you had before, or the service supports this.',
          );
        }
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
    // Older services must reject narrowed requests rather than silently use all grants.
    const route = this.runScopes ? `scoped.${operation}` : operation;
    const response = await fetch(`${this.endpoint}/operations/${route}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        // This client merges the instance's scope declarations (`getScopeDeclarations`) into its own, so
        // the service leaves its read views as they are rather than widening them for older clients.
        'x-mastra-knowledge-store-declarations': 'merged',
      },
      body: encode({ input: this.runScopes ? { scopes: this.runScopes, input } : input }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (!response.ok) {
      let body: {
        name?: string;
        code?: unknown;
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
        field?: unknown;
        itemType?: unknown;
        sequenceId?: unknown;
        externalId?: unknown;
        expectedVersion?: unknown;
        currentVersion?: unknown;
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
      if (name === 'KnowledgeUnsupportedCapabilityError')
        throw Object.assign(new KnowledgeUnsupportedCapabilityError(operation, message), { status: response.status });
      if (name === 'PageRecordInvalidError')
        throw Object.assign(new TypeError(message), { name, field: body.field, status: response.status });
      if (name === 'KnowledgeSchemaRequiredError') throw new coreStorage.KnowledgeSchemaRequiredError();
      if (name === 'KnowledgeSequenceNotFoundError' && typeof body.pageId === 'string') {
        throw new coreStorage.KnowledgeSequenceNotFoundError(body.pageId);
      }
      if (name === 'KnowledgeSequenceItemInvalidError' && typeof body.field === 'string') {
        throw new coreStorage.KnowledgeSequenceItemInvalidError(body.field, message);
      }
      const propertiesError = sequencePropertiesError({ name, message, key: body.key, itemType: body.itemType });
      if (propertiesError) throw propertiesError;
      if (typeof body.sequenceId === 'string' && typeof body.externalId === 'string') {
        if (name === 'KnowledgeSequencePageItemError') {
          throw new coreStorage.KnowledgeSequencePageItemError(body.sequenceId, body.externalId);
        }
        if (
          name === 'KnowledgeSequenceItemVersionError' &&
          typeof body.expectedVersion === 'number' &&
          (body.currentVersion === null || typeof body.currentVersion === 'number')
        ) {
          throw new coreStorage.KnowledgeSequenceItemVersionError(
            body.sequenceId,
            body.externalId,
            body.expectedVersion,
            body.currentVersion,
          );
        }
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
      if (typeof body.code === 'string' && KNOWLEDGE_ERROR_ID.test(body.code)) {
        throw new HostedKnowledgeInputError(body.code as Uppercase<string>, message, response.status);
      }
      throw Object.assign(new Error(message), { status: response.status });
    }
    if (pageResults.has(operation)) return decodePages(text);
    const { result, pinnedMaxTokens } = decode<{ result?: unknown; pinnedMaxTokens?: unknown }>(text);
    // Older services omit the setting. Never replace a good cached budget with a malformed refresh.
    if (
      operation === 'getScopeDeclarations' &&
      result &&
      typeof result === 'object' &&
      !Array.isArray(result) &&
      typeof pinnedMaxTokens === 'number' &&
      Number.isInteger(pinnedMaxTokens) &&
      pinnedMaxTokens >= 500 &&
      pinnedMaxTokens <= 8000
    ) {
      this.pinnedMaxTokens = pinnedMaxTokens;
    }
    return result;
  }

  async sequenceRequest(operation: SequenceOperation, input: unknown): Promise<unknown> {
    // Older services accept searchItems but ignore the filter and repeat the first page.
    if (
      operation === 'searchItems' &&
      input &&
      typeof input === 'object' &&
      (('properties' in input && input.properties !== undefined) || ('cursor' in input && input.cursor !== undefined))
    ) {
      if (!this.#noItemSearchOptions) {
        try {
          return await this.request('searchSequenceItemsWithOptions', input);
        } catch (error) {
          if (!isUnknownOperation(error)) throw error;
          this.#noItemSearchOptions = true;
        }
      }
      throw new KnowledgeUnsupportedCapabilityError('item search property filters and cursors');
    }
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

  async sequenceWrite(operation: string, input: unknown): Promise<unknown> {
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
      supportsItemSearchOptions: !this.#noItemSearchOptions,
      supportsActivityAscending: !this.#noActivityRange,
      supportsExpectedParent: !this.#noExpectedParent,
      supportsSchemaInspection: false,
      supportsExplicitReset: false,
      // The service's stores keep a pin's kind and depth, so listing pins round-trip.
      supportsPinKinds: true,
      pageRecordsV1: true,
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
  readonly #app?: RemoteKnowledgeStorage;
  readonly sequences: Pick<
    NonNullable<KnowledgeStorage['sequences']>,
    'getSequence' | 'getItem' | 'getItemsByExternalId' | 'listItems' | 'searchItems' | 'upsertItems'
  >;
  readonly writeSequenceItems: KnowledgeStorage['writeSequenceItems'];
  readonly getPage: KnowledgeStorage['getPage'];
  readonly getNote: KnowledgeStorage['getNote'];
  readonly listPageActivity: KnowledgeStorage['listPageActivity'];
  override createTools(options?: Parameters<Knowledge['createTools']>[0]): ReturnType<Knowledge['createTools']> {
    const app = this.#app;
    if (!app) return super.createTools(options);
    const tools = super.createTools({
      read: options?.read,
      write: options?.write,
      pinnedContext: false,
    });
    for (const [name, tool] of Object.entries(tools))
      own(tool, 'execute', (input: unknown) => app.request(`tool.${name}`, input));
    return tools;
  }

  override getInstructions(options?: Parameters<Knowledge['getInstructions']>[0]) {
    return super.getInstructions(this.#app ? { ...options, pinnedContext: false } : options);
  }
  readonly #importerClasses: readonly PlatformKnowledgeImporterClass[];
  readonly #deniedCredentialEnv: readonly string[];
  #importerWarnings: string[] = [];
  readonly #apiUrl: string;
  readonly #instanceId: string;

  constructor(options: PlatformKnowledgeOptions = {}) {
    // `MASTRA_KNOWLEDGE_ACCESS_TOKEN` is a Knowledge-only credential, narrower than the general
    // Platform token, so it's preferred when set.
    const scoped = 'appToken' in options;
    if (options.scopes !== undefined && (!scoped || !Array.isArray(options.scopes)))
      throw new TypeError('Pass scopes as an array with appToken');
    if (scoped && (!options.appToken?.startsWith('mkt_') || 'accessToken' in options))
      throw new TypeError('Pass a valid appToken instead of accessToken');
    if (scoped)
      for (const key of Object.keys(options))
        if (!['appToken', 'apiUrl', 'instanceId', 'id', 'tools', 'pinnedContext', 'scopes'].includes(key))
          throw new KnowledgeUnsupportedCapabilityError(key);
    const token = scoped
      ? options.appToken
      : (options.accessToken ??
        (process.env.MASTRA_KNOWLEDGE_ACCESS_TOKEN?.trim() || undefined) ??
        process.env.MASTRA_PLATFORM_ACCESS_TOKEN ??
        process.env.MASTRA_PLATFORM_SECRET_KEY);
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
      appToken: _appToken,
      projectId: _projectId,
      instanceId: _instanceId,
      apiUrl: _apiUrl,
      scopes,
      codeScopes,
      importers = [],
      deniedCredentialEnv = [],
      ...config
    } = options;
    const declaration = codeScopes === undefined ? undefined : scopeDeclaration(codeScopes);
    const endpoint = `${apiUrl.replace(/\/$/, '')}/v1/knowledge/${encodeURIComponent(instanceId)}`;
    const remote = new RemoteKnowledgeStorage(
      scoped ? `${endpoint}/app` : endpoint,
      token,
      scopes && [...scopes],
      declaration,
    );
    const storage = new MastraCompositeStore({
      id: `platform-knowledge-${instanceId}`,
      domains: { knowledge: remote },
    });
    super({
      ...config,
      // Hosts register Knowledge under its id, so it must be the same on every boot.
      id: config.id ?? `platform-knowledge-${instanceId}`,
      tools: config.tools ?? { read: true },
      // The instance serves every scope declaration and access grant through `getScopeDeclarations`, so
      // there is one place that says who reads what. Scopes from the `codeScopes` option are stored on the
      // instance first (see RemoteKnowledgeStorage) and come back through it; giving them to Core here
      // too would let code rules silently win over the instance's for a key both declare.
      scopes: {},
      storage,
    });
    const sequences = new RemoteKnowledgeSequences(remote);
    this.sequences = {
      getSequence: sequences.getSequence,
      getItem: sequences.getItem,
      getItemsByExternalId: sequences.getItemsByExternalId,
      listItems: sequences.listItems,
      searchItems: sequences.searchItems,
      upsertItems: sequences.upsertItems.bind(sequences),
    };
    this.writeSequenceItems = remote.writeSequenceItems.bind(remote);
    this.getPage = remote.getPage.bind(remote);
    this.getNote = remote.getNote.bind(remote);
    this.listPageActivity = remote.listPageActivity.bind(remote);
    if (scoped) {
      this.#app = remote;
      // An attached agent must not derive local principals or load host declarations.
      // Discovery and pins come from the service, not from the agent's run context.
      own(this, '__needsAgentPersona', async () => false);
      // A missing key skips pin delivery. Never reuse a memo across calls: hosted grants can change between steps.
      own(this, '__principalsKey', async () => (this.pinnedContextEnabled ? crypto.randomUUID() : undefined));
      own(this, '__heldScopes', async () => []);
      own(this, '__deliveredPins', () => remote.request('getPinnedContext', { read: this.__toolGroups.read }));
      for (const name of [
        'searchPages',
        'upsertPage',
        'movePage',
        'removePage',
        'addNote',
        'updateNote',
        'removeNote',
        'getPinnedContext',
      ] as const)
        own(this, name, (input: unknown) => remote.request(name, input));
      for (const name of [
        'deleteScope',
        'reembed',
        'reindexLinks',
        'relinkPage',
        'explainAccess',
        'readScopeFor',
        'getStorage',
      ])
        own(this, name, async () => {
          throw new KnowledgeUnsupportedCapabilityError(name);
        });
    }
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

  /** Deployment metadata for importers that can re-read selected refusals. @experimental */
  importerReplayProtocol(id: string): 'replay-v1' | undefined {
    return coreKnowledge.supportsKnowledgeImporterReplay?.(this.#importerClasses.find(entry => entry.id === id))
      ? 'replay-v1'
      : undefined;
  }

  /**
   * Answers Mastra Platform's trigger for one importer run. Mount it at
   * `POST /_mastra/knowledge-importers/run` with `registerApiRoute`. The run token authorizes the claim and the host verifies any replay selection. The run is claimed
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
      onEnd: result => {
        if ('outcome' in result && result.outcome === 'failed') {
          this.logger.error('Knowledge importer run failed', { runId: result.runId, code: result.error?.code });
        } else if ('status' in result && result.status === 'unfinished') {
          this.logger.error('Knowledge importer run could not report completion', { runId: result.runId });
        }
      },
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
