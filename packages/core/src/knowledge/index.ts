import { randomUUID } from 'node:crypto';
import { MastraBase } from '../base';
import type { Mastra } from '../mastra';
import type { MastraCompositeStore } from '../storage';
import {
  checkKnowledgeSchemas,
  KnowledgeConflictError,
  KnowledgeUnsupportedCapabilityError,
  MAX_KNOWLEDGE_PAGE_LIST_LIMIT,
} from '../storage/domains/knowledge';
import type {
  KnowledgeImporterPage,
  KnowledgeImporterRefusalRecord,
  KnowledgePropertySchema,
  KnowledgeReadScope,
  KnowledgeStorage,
} from '../storage/domains/knowledge';
import type {
  KnowledgePageSearchHit,
  SearchKnowledgePagesInput,
  KnowledgeNote,
  KnowledgePage,
} from '../storage/domains/knowledge/pages';
import { augmentWithInit, getStorageSource } from '../storage/storageWithInit';
import type { ToolAction } from '../tools';
import { knowledgeAccessGrants, knowledgeScopeDenials } from './access';
import type { KnowledgeScopeDenial } from './access';
import { KnowledgeActions } from './bindings';
import type { BindKnowledgeAction } from './bindings';
import { emitKnowledgeChanges } from './changes';
import type { KnowledgeChangeEvent, KnowledgeChangeListener } from './changes';
import type { KnowledgeConfig } from './config';
import { KnowledgeDeclarationError, knowledgeRoleAtLeast, strongerKnowledgeRole } from './declarations';
import type {
  KnowledgeRole,
  KnowledgeScopeDeclaration as ScopeDeclaration,
  KnowledgeScopeDeclarationInfo,
} from './declarations';
import { DEFAULT_KNOWLEDGE_PAGE_SEARCH_LIMIT, searchKnowledgeExplorerPages } from './explorer-pages';
import type { HeldScopeEntry } from './held-scopes-state-processor';
import {
  addKnowledgeNote,
  moveKnowledgePage,
  relinkKnowledgePage,
  removeKnowledgeNote,
  removeKnowledgePage,
  restoreDeletedKnowledgePage,
  updateKnowledgeNote,
  upsertKnowledgePage,
} from './host-writes';
import type {
  KnowledgeAddNoteInput,
  KnowledgeHostWriter,
  KnowledgeMovePageInput,
  KnowledgeRelinkPageInput,
  KnowledgeRemovePageInput,
  KnowledgeRestoreDeletedPageInput,
  KnowledgeUpdateNoteInput,
  KnowledgeUpsertPageInput,
  KnowledgeUpsertPageResult,
} from './host-writes';
import { KnowledgeImporterDefinitionError, knowledgeImporterRegistry, runKnowledgeImport } from './importers';
import type {
  KnowledgeImporterClass,
  KnowledgeImporterHost,
  RunKnowledgeImportOptions,
  RunKnowledgeImportResult,
} from './importers';
import { createLocalKnowledgeImporterHost } from './importers/local-host';
import type { KnowledgeImporterServiceHost, LocalKnowledgeImporterHostOptions } from './importers/local-host';
export type { KnowledgeImporterServiceHost, KnowledgeImporterServiceStartOptions } from './importers/local-host';

/** Reads a Knowledge's host writer for {@link createKnowledgeImporterHost}; set in the class's static block. */
let hostWriterOf: (knowledge: Knowledge) => KnowledgeHostWriter;
import { checkInstallationAccess, installKnowledgeTemplate } from './installations';
import type { InstallKnowledgeTemplate, KnowledgeInstallation } from './installations';
export type { InstallKnowledgeTemplate, KnowledgeInstallation, KnowledgeTemplate } from './installations';
import { buildKnowledgeInstructions } from './instructions';
import type { KnowledgeInstructionsOption } from './instructions';
import { knowledgeListedItemTypes } from './item-types';
import { authorizeRoute, reindexKnowledgeLinks } from './links';
import { buildKnowledgePageTools, heldScopes } from './page-tools';
import { DEFAULT_MAX_PINS, DEFAULT_PINNED_MAX_TOKENS, MIN_PIN_EXCERPT_TOKENS, knowledgeDeliveredPins } from './pinned';
import type { PinBudget, PinEntry } from './pinned';
import { reembedKnowledge } from './reembed';
import type { KnowledgeReembedOptions, KnowledgeReembedResult } from './reembed';
import { KnowledgeRun, KnowledgeRunScopesError, knowledgeRunPrincipals } from './run';
import type { KnowledgeRunContext } from './run';
import { KnowledgeSchemaRuntime } from './schema-runtime';
import type { KnowledgeResolvedItemSchema } from './schema-runtime';
import { deleteKnowledgeScope } from './scope-delete';
import type { KnowledgeDeleteScopeInput } from './scope-delete';
import { KnowledgeScopeRuntime } from './scope-runtime';
import type { KnowledgeAccessExplanation } from './scope-runtime';
import { fuse, readSemanticPageHit } from './search';

export type { KnowledgeDeleteScopeInput } from './scope-delete';

/** Overrides which tool groups `createTools` and `getInstructions` cover. */
type KnowledgeToolSelection = { read?: boolean; write?: boolean; pinnedContext?: boolean };

/** Options for {@link Knowledge.createTools}. */
export type KnowledgeCreateToolsOptions = KnowledgeToolSelection & {
  /**
   * **Host-only.** Fixed principals for every call, for hosts that run the tools outside an agent run
   * (an MCP server acting for an external agent). Each must match a declared scope type (checked at each call, once the store's declarations have loaded). When set, the
   * call's own run scopes and Memory ids are ignored, and access follows the scope rules for these
   * principals. Never take them from the request.
   */
  principals?: readonly string[];
  /** Author recorded on writes made through these tools. Defaults to `agent:<id>` of the run, or `agent`. */
  author?: string;
  /**
   * Refuse page edits, moves, merges and deletes that don't pass `expectedVersion`, instead of using
   * the version the tool just read. For unattended writers, so a write planned from an older read
   * can't overwrite a newer change. Creating a page needs no version. Defaults to `false`.
   */
  requireExpectedVersion?: boolean;
};

/** @experimental Knowledge APIs are experimental and may change without notice. */
export class Knowledge extends MastraBase {
  readonly id: string;
  readonly hasOwnStorage: boolean;

  readonly description?: string;

  #storage?: MastraCompositeStore;
  #storageSource?: MastraCompositeStore;
  #storagePromise?: Promise<KnowledgeStorage>;
  #runtime: KnowledgeScopeRuntime;
  readonly #schemas: KnowledgeSchemaRuntime;
  #tools: { read: boolean; write: boolean; maxTokens?: number; allowBulkEdits?: boolean };
  readonly #pins: false | Partial<PinBudget>;
  #instructions?: KnowledgeInstructionsOption;
  #actions: KnowledgeActions;
  #importers?: KnowledgeConfig['importers'];
  #semantic?: KnowledgeSemanticIndex;
  #listeners = new Set<KnowledgeChangeListener>();

  /** Config pins are never dropped, so a scope with more of them than the budget holds is a setup mistake. */
  #warnOnPinOvercommit(budget: PinBudget) {
    const { declarations, concrete } = this.#runtime.compiled;
    const entries: Array<[string, ScopeDeclaration['pinnedContext']]> = [
      ...[...declarations.values()].map(
        compiled => [compiled.key, compiled.declaration.pinnedContext] as [string, ScopeDeclaration['pinnedContext']],
      ),
      ...[...concrete].map(
        ([address, entry]) => [address, entry.declaration.pinnedContext] as [string, ScopeDeclaration['pinnedContext']],
      ),
    ];
    for (const [key, pins] of entries) {
      const count = pins?.length ?? 0;
      if (count === 0) continue;
      if (count > budget.maxPins || budget.maxTokens / count < MIN_PIN_EXCERPT_TOKENS) {
        this.logger.warn(
          `Knowledge scope "${key}" has ${count} pinnedContext pages for a budget of ${budget.maxPins} pins / ${budget.maxTokens} tokens; pinnedContext pages are never dropped, so each will be cut to about ${Math.floor(budget.maxTokens / count)} tokens and stored pins won't fit. Pin fewer pages or raise pinnedContext.maxTokens.`,
        );
      }
    }
  }

  constructor(config: KnowledgeConfig) {
    super({ component: 'STORAGE', name: config?.name ?? config?.id ?? 'Knowledge' });
    if (!config?.scopes || typeof config.scopes !== 'object') {
      throw new KnowledgeDeclarationError(
        'Knowledge needs `scopes`: declare the scopes its runs hold, e.g. `scopes: { ...knowledgeMemoryScopes() }`, or `{}` for none.',
      );
    }
    this.id = config.id ?? randomUUID();
    this.description = config.description;
    const tools = config.tools;
    this.#tools =
      typeof tools === 'object'
        ? {
            read: Boolean(tools.read),
            write: Boolean(tools.write),
            maxTokens: typeof tools.read === 'object' ? tools.read.maxTokens : undefined,
            allowBulkEdits: typeof tools.write === 'object' && tools.write.allowBulkEdits === true,
          }
        : { read: Boolean(tools), write: Boolean(tools) };
    const maxTokens = this.#tools.maxTokens;
    if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens < 100)) {
      throw new Error(`Knowledge \`tools.read.maxTokens\` must be a whole number of at least 100; got ${maxTokens}.`);
    }
    this.#pins = config.pinnedContext === true ? {} : config.pinnedContext ? { ...config.pinnedContext } : false;
    this.#instructions = config.instructions;
    if (config.importers) {
      knowledgeImporterRegistry(config.importers.map(importer => importer.constructor as KnowledgeImporterClass));
      const ids = new Set<string>();
      for (const importer of config.importers) {
        if (ids.has(importer.binding.id)) {
          throw new KnowledgeImporterDefinitionError(`Two importers have the binding id "${importer.binding.id}".`);
        }
        ids.add(importer.binding.id);
      }
    }
    this.#importers = config.importers;
    this.#actions = new KnowledgeActions(config.importers, config.ownerTransport);
    if (Boolean(config.vector) !== Boolean(config.embedder)) {
      throw new Error('Knowledge semantic search needs both `vector` and `embedder`; pass both or neither.');
    }
    if (config.vector && config.embedder) {
      this.#semantic = new KnowledgeSemanticIndex(
        config.vector,
        config.embedder,
        () => this.getStorage(),
        config.embedderOptions,
      );
    }
    this.#schemas = new KnowledgeSchemaRuntime(
      config.propertySchemas === undefined ? {} : checkKnowledgeSchemas(config.propertySchemas),
      () => this.getStorage(),
      message => this.logger.warn(message),
    );
    this.#runtime = new KnowledgeScopeRuntime(
      config.scopes,
      () => this.getStorage(),
      message => this.logger.warn(message),
      () => this.#schemas.sensitiveItemTypes(),
      this.#schemas,
    );
    if (this.#pins) this.#warnOnPinOvercommit(this.#pinBudget());
    this.hasOwnStorage = config.storage !== undefined;
    if (config.storage) {
      this.#storageSource = getStorageSource(config.storage);
      this.#storage = augmentWithInit(config.storage);
    }
  }

  /**
   * What a holder of `principals` reads: the principals themselves plus every scope their declared
   * rules reach in one hop. Undeclared principals throw; an empty list reads nothing. Never `'all'`.
   * Pass the result as `read` to the store's read methods.
   */
  /**
   * The property schema `name` resolves to: config `propertySchemas` first, then the store's own
   * (`getSchemas()`), or null when neither declares it. Pass it as `resolvedSchema` to item writes.
   *
   * @experimental
   */
  async schema(name: string): Promise<KnowledgePropertySchema | null> {
    return this.#schemas.schema(name);
  }

  /**
   * A sequence's stored `itemSchema` name as reads return it: `{ name, resolved, schemaMissing }`,
   * or null when it names none. Resolved now, so readers see the current schema.
   *
   * @experimental
   */
  async itemSchema(name: string | null): Promise<KnowledgeResolvedItemSchema | null> {
    return this.#schemas.itemSchema(name);
  }

  async installTemplate(
    input: InstallKnowledgeTemplate,
    confirmedProvisioningId?: string,
  ): Promise<KnowledgeInstallation> {
    input = structuredClone(input);
    const result = await installKnowledgeTemplate(
      {
        storage: await this.getStorage(),
        runtime: this.#runtime,
        actions: this.#actions,
        schemas: this.#schemas,
        importers: this.#importers ?? [],
      },
      input,
      confirmedProvisioningId,
    );
    await this.#deliverInstallation(input, result);
    return result;
  }

  async upgradeTemplate(input: TemplateUpgrade, review?: TemplateReview) {
    input = structuredClone(input);
    const result = await upgradeTemplate(
      {
        storage: await this.getStorage(),
        runtime: this.#runtime,
        actions: this.#actions,
        schemas: this.#schemas,
        importers: this.#importers ?? [],
      },
      input,
      review,
    );
    if ('receipt' in result) await this.#deliverInstallation(input.installation, result.receipt);
    return result;
  }

  async #deliverInstallation(input: InstallKnowledgeTemplate, receipt: KnowledgeInstallation) {
    await this.#indexInstallation(receipt);
    const storage = await this.getStorage();
    await storage.transaction(async tx => {
      const run = await KnowledgeRun.start(this.#runtime.forTransaction(tx), tx, undefined, {
        principals: input.principals,
      });
      const parent = await tx.getPage({ id: input.parentId, read: run.directRead });
      if (!parent || parent.deletedAt || !(await run.canReadPage(parent)))
        throw new KnowledgeConflictError('installation destination');
      const scope = await run.scopeOf(parent);
      if ((await run.roleOn(scope)) !== 'owner') throw new KnowledgeConflictError('installation owner');
      await run.requirePageRole(scope, parent, 'owner');
      await checkInstallationAccess(run, receipt, parent.scopeId);
    });
  }

  async #indexInstallation(receipt: KnowledgeInstallation) {
    const semantic = this.#semantic;
    if (!semantic || !receipt.pages.length) return;
    let expired = false;
    const refresh = async () => {
      // On receipt replay, refresh current content rather than restoring old vectors.
      for (const { id } of receipt.pages) {
        if (expired) return;
        try {
          const page = await (await this.getStorage()).getPage({ id, read: 'all' });
          if (!expired && page && !page.deletedAt) await semantic.indexPage(page);
        } catch (error) {
          this.logger.warn(`Knowledge template indexing failed for ${id}: ${String(error)}`);
        }
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        expired = true;
        resolve();
      }, 2000);
    });
    try {
      await Promise.race([refresh(), timeout]);
    } finally {
      clearTimeout(timer);
    }
    if (expired)
      this.logger.warn('Knowledge template indexing timed out. Run reembed() to refresh incomplete vectors.');
  }

  async bindAction(input: BindKnowledgeAction) {
    const storage = await this.getStorage();
    if (!storage.getCapabilities().pageRecordsV1) throw new KnowledgeUnsupportedCapabilityError('pageRecordsV1');
    return this.#actions.bind(storage, this.#schemas, input);
  }

  async publishRoute(input: { sourceId: string; targetId: string; principals: readonly string[] }) {
    const store = await this.getStorage();
    if (!store.routes) throw new KnowledgeUnsupportedCapabilityError('discovery routes');
    const run = await KnowledgeRun.start(this.#runtime, store, undefined, { principals: input.principals });
    await authorizeRoute(run, input.sourceId, input.targetId);
    const edge = { id: randomUUID(), sourceId: input.sourceId, targetId: input.targetId };
    await store.routes.publish(edge);
    return edge;
  }

  async removeRoute(input: { id: string; principals: readonly string[] }) {
    const store = await this.getStorage();
    if (!store.routes) throw new KnowledgeUnsupportedCapabilityError('discovery routes');
    const edge = (await store.routes.list()).find(edge => edge.id === input.id);
    if (!edge) throw new Error('Discovery route not found.');
    const run = await KnowledgeRun.start(this.#runtime, store, undefined, { principals: input.principals });
    await authorizeRoute(run, edge.sourceId, edge.targetId);
    await store.routes.remove(edge.id);
  }

  async readScopeFor(principals: readonly string[]): Promise<KnowledgeReadScope> {
    const { read } = await KnowledgeRun.start(this.#runtime, await this.getStorage(), undefined, { principals });
    return read;
  }

  /**
   * Why a run holding `runScopes` can or can't reach a scope or page: its role there and the rules
   * that give it. `runScopes` are canonical run scopes, as passed to an agent run; undeclared ones throw
   * like they do at run start. `target` is a scope address, or a page id or `<scope>#<key>[/<key>…]`.
   *
   * **Host-only.** It tells a missing page from a hidden one, which runs must never learn. Never
   * expose it through an agent tool, or through a server route without admin-level auth.
   *
   * @experimental
   */
  async explainAccess(
    runScopes: readonly string[],
    target: { scope: string } | { page: string },
  ): Promise<KnowledgeAccessExplanation> {
    await this.#runtime.resolve();
    return this.#runtime.explainAccess(runScopes, target);
  }

  /**
   * Reads the store's scope declarations into the ones {@link scopeGrants}, {@link scopeDeclaration}
   * and {@link scopeLabel} use, reusing a read from the last 30 seconds. Call it before those when
   * nothing else async ran first, e.g. at the start of a browsing request. Checks nothing and grants
   * nothing.
   *
   * @experimental
   */
  async resolveScopeDeclarations(): Promise<void> {
    await this.#runtime.resolve();
  }

  /**
   * Who the declared rules give a role on one scope: each principal scope address (bound for this
   * scope's params) with its strongest role, `self` rules left out. `parentAddress` is the
   * address of the scope page's tree parent, needed for rules that bind through `belongsTo`. Reads the
   * declarations as last resolved, not storage (see {@link Knowledge.resolveScopeDeclarations}). For
   * browsing UIs that draw access between scopes.
   *
   * Declared grants, not effective access: a `none` rule can remove them for runs holding its
   * principal. See {@link Knowledge.scopeDenials} and {@link Knowledge.explainAccess}.
   *
   * @experimental
   */
  scopeGrants(scope: { address: string; parentAddress?: string | null }): KnowledgeScopeGrant[] {
    const strongest = new Map<string, KnowledgeRole>();
    for (const grant of knowledgeAccessGrants(this.#runtime.compiled, 'any', scope)) {
      if (grant.via === 'self') continue;
      strongest.set(grant.principal, strongerKnowledgeRole(strongest.get(grant.principal) ?? null, grant.role));
    }
    return [...strongest].map(([principal, role]) => ({ principal, role }));
  }

  /**
   * The `none` rules declared on one scope (a child scope includes its parent's): each principal
   * bound for this scope's params, a wildcard param left as `$name`, with the declaration it sits on.
   * A run holding a matching principal gets no role on the scope, whatever grants it. Reads the
   * declarations as last resolved, not storage.
   *
   * @experimental
   */
  scopeDenials(scope: { address: string; parentAddress?: string | null }): KnowledgeScopeDenial[] {
    return knowledgeScopeDenials(this.#runtime.compiled, scope);
  }

  /**
   * After renaming a scope declaration key in `scopes`, moves the scopes stored under the old key
   * (and its template children, `from/<name>`) to the new one, in one atomic step. Until then this
   * instance refuses to run: stored scopes under an undeclared key would otherwise silently lose
   * prefix and `belongsTo` reach. Refuses when `from` is still declared, `to` isn't, or any stored
   * address doesn't match the `to` pattern; nothing changes then. Returns how many scopes moved.
   *
   * In a rolling deploy, instances with the new config fail until the rename runs, and instances
   * still on the old config lose reach to those scopes after it; deploy, then rename right away.
   *
   * @experimental
   */
  async renameScopeDeclaration(from: string, to: string): Promise<number> {
    await this.#runtime.resolve();
    return this.#runtime.renameScopeDeclaration(from, to);
  }

  #groups(override?: KnowledgeToolSelection): { read: boolean; write: boolean; pins: boolean } {
    const pinnedContext = override?.pinnedContext;
    return {
      read: override?.read ?? this.#tools.read,
      write: override?.write ?? this.#tools.write,
      pins: pinnedContext ?? this.#pins !== false,
    };
  }

  /** Tools for explicit wiring; defaults to the groups configured on this Knowledge. */
  createTools(options?: KnowledgeCreateToolsOptions): Record<string, ToolAction<any, any, any>> {
    const principals = options?.principals ? this.#hostPrincipals(options.principals) : undefined;
    return buildKnowledgePageTools(
      {
        runtime: this.#runtime,
        actions: this.#actions,
        getStorage: () => this.getStorage(),
        semantic: this.#semantic,
        schemas: this.#schemas,
        warn: message => this.logger.warn(message),
        maxTokens: this.#tools.maxTokens,
        ...(this.#tools.allowBulkEdits ? { allowBulkEdits: true } : {}),
        ...(principals ? { principals } : {}),
        ...(options?.author ? { author: options.author } : {}),
        ...(options?.requireExpectedVersion ? { requireExpectedVersion: true } : {}),
      },
      this.#groups(options),
    );
  }

  /**
   * Host-only page and note search under the caller's trusted read scope.
   * Uses hybrid ranking when vector and embedder are configured, otherwise keyword search.
   * Provider failures warn and return keyword results. Defaults to 20 results, at most 100.
   * @experimental
   */
  async searchPages(input: SearchKnowledgePagesInput): Promise<KnowledgePageSearchHit[]> {
    const store = await this.getStorage();
    if (input.scopeIds?.length === 0) return [];
    if (!this.#semantic) return searchKnowledgeExplorerPages(store, input);
    const limit = input.limit ?? DEFAULT_KNOWLEDGE_PAGE_SEARCH_LIMIT;
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('Knowledge list limit must be a positive integer');
    const max = Math.min(limit, MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const [lexical, semantic] = await Promise.all([
      searchKnowledgeExplorerPages(store, { ...input, limit: max }),
      !input.query.trim()
        ? Promise.resolve([])
        : this.#semantic.search(
            input.query,
            max,
            candidate => readSemanticPageHit(store, candidate, input.read, input.scopeIds, input.properties),
            {
              unavailable: error =>
                this.logger.warn(`Knowledge semantic search failed; returning keyword results only: ${String(error)}`),
            },
          ),
    ]);
    return fuse([lexical, semantic], max);
  }

  /**
   * Creates or updates the page at `scope#path`, for apps that sync content in from outside an agent
   * run (a docs site, a CMS). The path is the page's identity, so running a sync again updates the
   * same pages; an unchanged page is not written. Notes on the page are kept. The page is embedded
   * when Knowledge has `vector` and `embedder`, and change listeners are told.
   *
   * **Host-only.** No run scopes and no access rules are checked; who reads the page is decided by
   * the scope's access rules as usual (`explainAccess` explains run access, not host writes). Never
   * expose it through an agent tool, or through a server route without admin-level auth. A scope
   * first created here gets its `belongsTo` parent when a run holding that parent first uses it.
   *
   * @experimental
   */
  async upsertPage(input: KnowledgeUpsertPageInput): Promise<KnowledgeUpsertPageResult> {
    const { function: fn, ...page } = input;
    if (!fn) return upsertKnowledgePage(this.#hostWriter(), page);
    const storage = await this.getStorage();
    if (!storage.getCapabilities().pageRecordsV1) throw new KnowledgeUnsupportedCapabilityError('pageRecordsV1');
    // Check the reference first, so a bad one never leaves an ordinary page behind.
    const reference = this.#actions.reference(fn);
    const result = await upsertKnowledgePage(this.#hostWriter(), page, existing =>
      this.#actions.checkPage(storage, existing),
    );
    const bound = await this.#actions.bindPage(storage, this.#schemas, result.page, reference);
    if (bound === result.page) return result;
    return { page: bound, status: result.status === 'created' ? 'created' : 'updated' };
  }

  /**
   * Host-only: soft-delete a count-confirmed scope, retaining nested scopes and their ancestors.
   * Returns `status: 'refused'` before writes when the scope is missing, its identity changed, or
   * the page count changed; `status: 'completed'` includes deletion and retention counts.
   * Batch failures throw and may follow committed batches; confirm a new count before retrying.
   * Vector cleanup is best effort. Failed cleanup or an in-flight embedding that finishes after
   * deletion can leave orphan vectors; search re-reads stored content and omits deleted content.
   * @experimental
   */
  deleteScope(input: KnowledgeDeleteScopeInput) {
    return deleteKnowledgeScope(this.#hostWriter(), input);
  }

  /**
   * Deletes the page at `scope#path`, or with this `id`; `null` when there is no page at the path.
   * Refuses a page declared in config, and a page with child pages unless `withChildren` and
   * `expectedPages` (the subtree's page count, at most 10,000) are given; then the whole subtree goes,
   * deepest first in chunks of 1,000 pages, and the root page is returned. A failed chunk stops the
   * delete with every page left still under its parent; on stores with transactions the failed chunk
   * deletes none of its pages, on others the pages it already deleted stay deleted and are counted.
   * The error gives the `expectedPages` that finishes it. Host-only, like {@link Knowledge.upsertPage}. Not retried: a
   * concurrent write to the same page between the read and the delete throws, so remove from one
   * sync worker or retry the call. Pass `expected` to delete only the page you read, at the version
   * you read: anything else at the path throws `KnowledgeConflictError` and nothing is deleted.
   *
   * @experimental
   */
  removePage(input: KnowledgeRemovePageInput): Promise<KnowledgePage | null> {
    return removeKnowledgePage(this.#hostWriter(), input);
  }

  /**
   * Restore one ordinary deleted page under its original ID. Pins are not restored.
   * Host only: the required check must confirm access and ownership against the locked location.
   * Throws KnowledgePageRestoreError on refusal or KnowledgeUnsupportedCapabilityError on older stores.
   * @experimental
   */
  restoreDeletedPage(input: KnowledgeRestoreDeletedPageInput): Promise<KnowledgePage> {
    return restoreDeletedKnowledgePage(this.#hostWriter(), input);
  }

  /**
   * Moves the page at `scope#path`, with its subtree, under the page at `parent` (a key path; left
   * out, the top of the scope), in `toScope` when given. The page keeps its id, notes, pins and
   * vectors; paths below it change, and links by path are re-resolved. Throws
   * `KnowledgeNotFoundError` for a missing page or parent, and refuses a page declared in config, a
   * move into its own subtree, a key the new parent already has, and a move past the depth limit.
   * Host-only, like {@link Knowledge.upsertPage}. Not retried: a concurrent write to the page
   * between the read and the move throws. Pass `expected` to move only the page you read, at the
   * version you read: anything else at the path throws `KnowledgeConflictError` and nothing moves.
   *
   * @experimental
   */
  movePage(input: KnowledgeMovePageInput): Promise<KnowledgePage> {
    return moveKnowledgePage(this.#hostWriter(), input);
  }

  /**
   * Updates the link index for one page after a write that didn't go through `upsertPage`,
   * `removePage` or `movePage` (for example a write by id through the store), running the same link
   * steps those methods run: `change` says what the write changed. Cheaper than
   * {@link Knowledge.reindexLinks}, which reads every page. Throws `KnowledgeNotFoundError` for an id
   * no page has; a failed link update throws, and `reindexLinks()` repairs it. Host-only, like
   * {@link Knowledge.upsertPage}.
   *
   * @experimental
   */
  relinkPage(input: KnowledgeRelinkPageInput): Promise<void> {
    return relinkKnowledgePage(this.#hostWriter(), input);
  }

  /**
   * Adds a note to the page at `scope#path`; throws when there is no page there. Readers of the
   * `stamps` scopes (default: the page's scope) see it. Keep the returned id to edit or remove it.
   * Host-only, like {@link Knowledge.upsertPage}.
   *
   * @experimental
   */
  addNote(input: KnowledgeAddNoteInput): Promise<KnowledgeNote> {
    return addKnowledgeNote(this.#hostWriter(), input);
  }

  /**
   * Replaces a note's text. Notes are immutable, so this adds the new note and then removes the old
   * one: the result has a **new id**. If removing the old note fails after the add, both exist;
   * call `removeNote` with the old id. Host-only, like {@link Knowledge.upsertPage}.
   *
   * @experimental
   */
  updateNote(input: KnowledgeUpdateNoteInput): Promise<KnowledgeNote> {
    return updateKnowledgeNote(this.#hostWriter(), input);
  }

  /**
   * Removes a note; `null` when it is already gone. Host-only, like {@link Knowledge.upsertPage}.
   *
   * @experimental
   */
  removeNote(input: { id: string; author?: string }): Promise<KnowledgeNote | null> {
    return removeKnowledgeNote(this.#hostWriter(), input);
  }

  /**
   * The app's importers: `host` applies flushes to this Knowledge's storage, and `run` runs one
   * binding's importer through it. Undefined without `importers` in the config. Host-only, like
   * {@link Knowledge.upsertPage}: never expose `run` without admin-level auth.
   *
   * @experimental
   */
  get importers(): KnowledgeImporters | undefined {
    const importers = this.#importers;
    if (!importers) return undefined;
    const declared = new Map(
      importers.map(importer => [
        importer.binding.importer,
        (importer.constructor as KnowledgeImporterClass).definition.propertySchemas,
      ]),
    );
    const host = createKnowledgeImporterHost(this, {
      bindings: importers.map(importer => importer.binding),
      propertySchemas: importer => declared.get(importer),
    });
    return {
      host,
      run: (bindingId, options) => runKnowledgeImport({ ...options, importers, host, bindingId }),
      refusals: async (bindingId, options = {}) => {
        const limit = options.limit ?? 100;
        if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
          throw new TypeError(`refusals limit must be a whole number from 1 to 500, got ${limit}`);
        }
        const storage = (await this.getStorage()).importers;
        if (!storage?.listRefusals) throw new Error('This Knowledge store keeps no importer refusal list.');
        const page = await storage.listRefusals(bindingId, { ...options, limit });
        return { items: page.items, next: page.next };
      },
    };
  }

  static {
    hostWriterOf = knowledge => knowledge.#hostWriter();
  }

  #hostWriter(): KnowledgeHostWriter {
    return {
      runtime: this.#runtime,
      getStorage: () => this.getStorage(),
      semantic: this.#semantic,
      warn: (message: string) => this.logger.warn(message),
      schemas: this.#schemas,
      schema: name => this.#schemas.schema(name),
      invalidateSchemas: () => this.#schemas.invalidate(),
    };
  }

  /**
   * Rebuilds the page link index from every page body, for pages written before the index existed
   * or straight to the store. Needs no vector store. Returns how many pages were indexed.
   *
   * @experimental
   */
  async reindexLinks(): Promise<number> {
    return reindexKnowledgeLinks(await this.getStorage());
  }

  /**
   * Refresh up to 1,000 live page IDs in an existing generation. Serialize work for the same page.
   * A pause returns empty lists, even if some pages were saved. Retry the same IDs: completed
   * pages return as unchanged without another embedding call.
   * Return only current IDs from isCurrent and compare revisions again before acknowledging them.
   * Retry unreported IDs with reconcileSearchSource for removals, refusals and failed writes.
   * @experimental
   */
  async reconcileSearchPages(options: {
    pageIds: string[];
    isCurrent: (ids: string[]) => Promise<string[]>;
    pauseOnError?: KnowledgeReembedOptions['pauseOnError'];
  }): Promise<{ indexed: string[]; unchanged: string[]; paused?: true; rateLimited?: true }> {
    if (!this.#semantic) throw new Error('Knowledge has no semantic index configured.');
    await this.getStorage();
    try {
      return await this.#semantic
        .forBackfill(false, options.pauseOnError)
        .reconcilePages(options.pageIds, options.isCurrent);
    } catch (error) {
      const reason = pauseReason(error);
      if (!reason) throw error;
      return { indexed: [], unchanged: [], [reason]: true };
    }
  }

  /**
   * Reconcile one host-owned source, or inspect its eligibility without paying for embeddings.
   * Serialize calls for the same source. With inspectOnly, missing work returns retry without mutation.
   * pauseOnError follows reembed semantics; 429 returns rateLimited, other unhandled errors throw.
   * Retry the same reference after a pause. The manifest records the completed chunk prefix.
   * Check the caller's generation and revision in isCurrent, then compare-and-set them again
   * when acknowledging the result. This call does not activate a replacement index.
   * Retirement calls isCurrent while holding source locks. Keep it nonblocking and independent
   * of the storage pool and locked rows so it cannot wait on its own transaction.
   * @experimental
   */
  async reconcileSearchSource(options: {
    source: import('./semantic-manifest').Source;
    isCurrent: () => Promise<boolean>;
    inspectOnly?: boolean;
    pauseOnError?: KnowledgeReembedOptions['pauseOnError'];
  }): Promise<{
    status: 'retry' | 'removed' | 'indexed' | 'unchanged';
    storedChunks: number;
    eligible: boolean;
    digest?: string;
    overChunkCap: boolean;
    paused?: true;
    rateLimited?: true;
  }> {
    if (!this.#semantic) throw new Error('Knowledge has no semantic index configured.');
    await this.getStorage();
    const index = this.#semantic.forBackfill(false, options.pauseOnError);
    try {
      return await index.reconcileSource(options.source, options.isCurrent, !!options.inspectOnly);
    } catch (error) {
      const reason = pauseReason(error);
      if (!reason) throw error;
      return {
        ...(await index.reconcileSource(options.source, options.isCurrent, true)),
        status: 'retry' as const,
        [reason]: true,
      };
    }
  }

  /**
   * Retry removal without calling the embedder. Pass nextCursor back as cursor until complete.
   * Counts cover this page only. Sum remaining (retryable IDs), pending (possible late writes),
   * unverified (no exact readback), unresolved (failed checks), and restores (notes needing reindex).
   * generationWork marks index retirement or setup outside this sweep. Completion means the scan
   * ended, not that all vectors are gone. Repeat after concurrent changes or outstanding work.
   * @experimental
   */
  async cleanupEmbeddings(options: { limit?: number; cursor?: string } = {}) {
    if (!this.#semantic) throw new Error('Knowledge cleanup needs a configured semantic index.');
    return (await this.#semantic.manifest()).sweep(options);
  }

  /**
   * Embeds pages and notes that already exist, without changing them: content written before a
   * `vector` and `embedder` were configured, or before switching embedders. Each call handles up to
   * `limit` pages (default 50, at most 500) with their notes and returns `nextCursor`; pass it to the
   * next call until it's absent. Handling a page again overwrites its vectors, so a run can stop and
   * resume. Source failures are listed; if the embedder keeps rate limiting, the call stops
   * early with `rateLimited: true` and a cursor that resumes where it stopped, mid-page if need be; wait before resuming. The
   * cursor is not a snapshot: pages added or removed during a run can be missed or handled twice, and
   * only a full run without failures activates a replacement index. Throws without `vector` and `embedder`.
   *
   * `pauseOnError` serializes embedding batches within this call only. Return true from the predicate
   * to stop before SDK retries and receive `paused: true`
   * and `nextCursor`. Earlier work can already be stored. A paused run does not activate a replacement.
   * HTTP 429 keeps its normal retry behavior. Pass `nextCursor` as `cursor` with the same scope and option. Other runs,
   * foreground writes and searches continue independently.
   *
   * @experimental
   */
  async reembed(options?: KnowledgeReembedOptions): Promise<KnowledgeReembedResult> {
    if (!this.#semantic) throw new Error('Knowledge has no `vector` and `embedder` to embed into.');
    let cursor = options?.cursor;
    // Resolve storage before a scoped clone copies the initial emptiness check.
    const storage = await this.getStorage();
    const full = options?.scope === undefined;
    const index =
      full || options?.pauseOnError ? this.#semantic.forBackfill(full, options?.pauseOnError) : this.#semantic;
    const manifest = await index.manifest();
    const current = await manifest.state();
    let failed = false;
    // A paused probe has no page position yet. Bind its retry to this generation
    // and start from the probe again, before rebuilding or sending any page text.
    const probeCursor = `${current?.state.generation ?? 'empty'}.probe`;
    if (full && (!cursor || cursor === probeCursor)) {
      cursor = undefined;
      try {
        await index.preflight(manifest, current?.state.ready === false);
      } catch (error) {
        const reason = pauseReason(error);
        if (!reason) throw error;
        return {
          embedded: { pages: 0, notes: 0, items: 0 },
          failed: [],
          overChunkCap: [],
          [reason]: true,
          nextCursor: probeCursor,
        };
      }
    }
    let first = !cursor;
    if (full && cursor) {
      const [generation, status, position, ...rest] = cursor.split('.');
      if (
        !position ||
        rest.length ||
        generation !== (current?.state.generation ?? 'empty') ||
        !['first', 'ok', 'failed', 'failed-first'].includes(status!)
      )
        throw new Error('Invalid Knowledge reembed cursor. Restart knowledge.reembed().');
      cursor = position;
      failed = status === 'failed' || status === 'failed-first';
      first = status === 'first' || status === 'failed-first';
    }
    if (full) manifest.beginScan(current?.state.generation, first);
    if (full && !cursor && current && (await manifest.reconcile(current.state.indexName)) >= 1000) {
      await manifest.open(current.state.dimension, true);
    }
    const result = await reembedKnowledge(storage, index, { ...options, cursor });
    if (!full) return result;
    const state = (await manifest.state())?.state;
    manifest.checkScan(state);
    failed ||= result.failed.length > 0;
    if (result.nextCursor) {
      // A failed scan cannot activate, but it can still select its first dimension.
      const status = manifest.awaitingFirstPublication ? (failed ? 'failed-first' : 'first') : failed ? 'failed' : 'ok';
      result.nextCursor = `${state?.generation ?? 'empty'}.${status}.${result.nextCursor}`;
    } else if (state && !failed) {
      // A final scope walk can finish without sending a single input.
      if (!state.ready) {
        try {
          await index.verifyDimension(manifest, state.dimension);
        } catch (error) {
          const reason = pauseReason(error);
          if (!reason) throw error;
          return { ...result, [reason]: true, nextCursor: options?.cursor ?? probeCursor };
        }
      }
      await manifest.activate(state.indexName);
    }
    return result;
  }

  /** The usage block that goes with `createTools(options)`. */
  getInstructions(options?: KnowledgeToolSelection): string {
    return buildKnowledgeInstructions(this.#groups(options), this.#instructions);
  }

  /** Whether attached agents get pinned context delivered every turn. */
  get pinnedContextEnabled(): boolean {
    return this.#pins !== false;
  }

  /** Which tool groups `createTools()` and `getInstructions()` include by default. @internal */
  get __toolGroups(): { read: boolean; write: boolean } {
    const { read, write } = this.#groups();
    return { read, write };
  }

  /** Whether the resolved mint declarations need metadata.persona. @internal */
  async __needsAgentPersona(): Promise<boolean> {
    await this.#runtime.resolve();
    return [...this.#runtime.compiled.declarations.values()].some(
      declaration =>
        declaration.declaration.mint === 'run-identity' &&
        declaration.pattern.params.some(param => param === 'role' || param === 'teamId'),
    );
  }

  /**
   * The run's principals as a stable key, or `undefined` when the run has no Knowledge view (no scopes,
   * or an undeclared scope). Loads the store's declarations first, so a scope only the store declares
   * counts; a failure loading them rejects. @internal
   */
  async __principalsKey(context: KnowledgeRunContext): Promise<string | undefined> {
    await this.#runtime.resolve();
    try {
      return knowledgeRunPrincipals(this.#runtime, context).sort().join('\n');
    } catch (error) {
      if (error instanceof KnowledgeRunScopesError || error instanceof KnowledgeDeclarationError) return undefined;
      throw error;
    }
  }

  /**
   * The pinned pages a host-run caller with these principals receives, rendered as an agent run
   * receives them: only pages they can read, within this instance's pin budget. For hosts that serve
   * Knowledge outside an agent run, alongside {@link Knowledge.createTools} with `principals`. Pass the
   * same `read` as that `createTools` call, so entries name read tools only when the caller has them.
   */
  async getPinnedContext(options: { principals: readonly string[]; read?: boolean }): Promise<PinEntry[]> {
    const principals = this.#hostPrincipals(options.principals);
    const run = await KnowledgeRun.start(this.#runtime, await this.getStorage(), undefined, { principals });
    return knowledgeDeliveredPins(run, this.#pinBudget(run), this.#groups({ read: options.read }).read);
  }

  // Starting the run refreshes scope declarations. Snapshot their budget before reading any pins.
  #pinBudget(run?: KnowledgeRun): PinBudget {
    const options = this.#pins || {};
    return {
      maxPins: options.maxPins ?? DEFAULT_MAX_PINS,
      maxTokens: options.maxTokens ?? run?.storage.pinnedMaxTokens ?? DEFAULT_PINNED_MAX_TOKENS,
    };
  }

  // Only the shape is checked here: whether each principal matches a declared scope type is checked
  // when a call starts its run, after the store's declarations have loaded.
  #hostPrincipals(principals: readonly string[]): string[] {
    const unique = [...new Set(principals)];
    if (unique.length === 0) throw new Error('Knowledge `principals` needs at least one scope address.');
    return unique;
  }

  /** The pinned pages a run receives this turn. @internal */
  async __deliveredPins(context: KnowledgeRunContext): Promise<PinEntry[]> {
    const run = await KnowledgeRun.start(this.#runtime, await this.getStorage(), context);
    return knowledgeDeliveredPins(run, this.#pinBudget(run), this.#groups().read);
  }

  /** The scopes a run holds a role on this turn, with that role. @internal */
  async __heldScopes(context: KnowledgeRunContext): Promise<HeldScopeEntry[]> {
    const run = await KnowledgeRun.start(this.#runtime, await this.getStorage(), context);
    return Promise.all(
      (await heldScopes(run)).flatMap(({ address, page, role, can }) => {
        if (!role) return [];
        return [
          (async (): Promise<HeldScopeEntry> => {
            // Listed item types whose role here differs from the scope's: read only, or writable.
            const readOnly: string[] = [];
            const writable: string[] = [];
            for (const type of page ? knowledgeListedItemTypes(run.runtime.compiled, address) : []) {
              const { role: typeRole } = await run.itemRole(page!, type);
              const typeCan = knowledgeRoleAtLeast(typeRole, 'contributor') ? 'write' : typeRole ? 'read' : 'none';
              if (can === 'write' && typeCan === 'read') readOnly.push(type);
              if (can === 'read' && typeCan === 'write') writable.push(type);
            }
            return {
              address,
              role,
              ...(readOnly.length ? { readOnlyItemTypes: readOnly } : {}),
              ...(writable.length ? { writableItemTypes: writable } : {}),
            };
          })(),
        ];
      }),
    );
  }

  /** @internal */
  __registerMastra(_mastra: Mastra): void {}

  /** @internal */
  __sharesStorageWith(other: Knowledge): boolean {
    if (!this.#storageSource || !other.#storageSource) return false;
    if (this.#storageSource === other.#storageSource) return true;

    const domain = this.#storageSource.stores?.knowledge;
    const otherDomain = other.#storageSource.stores?.knowledge;
    return (
      domain !== undefined &&
      otherDomain !== undefined &&
      domain.getStorageIsolationKey() === otherDomain.getStorageIsolationKey()
    );
  }

  /** @internal */
  __usesStorage(storage: MastraCompositeStore): boolean {
    const source = getStorageSource(storage);
    if (this.#storageSource === source) return true;

    const domain = this.#storageSource?.stores?.knowledge;
    const sourceDomain = source.stores?.knowledge;
    return (
      domain !== undefined &&
      sourceDomain !== undefined &&
      domain.getStorageIsolationKey() === sourceDomain.getStorageIsolationKey()
    );
  }

  /** @internal */
  setStorage(storage: MastraCompositeStore, source: MastraCompositeStore = storage): void {
    if (this.hasOwnStorage) return;
    this.#storageSource = getStorageSource(source);
    this.#storage = augmentWithInit(storage);
    this.#storagePromise = undefined;
  }

  async getStorage(): Promise<KnowledgeStorage> {
    if (!this.#storagePromise) {
      const promise = this.#resolveStorage().catch(error => {
        if (this.#storagePromise === promise) {
          this.#storagePromise = undefined;
        }
        throw error;
      });
      this.#storagePromise = promise;
    }
    return this.#storagePromise;
  }

  async #resolveStorage(): Promise<KnowledgeStorage> {
    if (!this.#storage) {
      throw new Error(
        'Knowledge requires a storage provider. Configure storage on the Knowledge instance or on the owning Mastra instance.',
      );
    }
    const storage = await this.#storage.getStore('knowledge');
    if (!storage) {
      throw new Error('The configured storage provider does not provide a Knowledge storage domain.');
    }
    await this.#semantic?.prepare(storage);
    return emitKnowledgeChanges(
      storage,
      change => this.#emit(change),
      () => this.#listeners.size > 0,
      error => this.logger.error('Knowledge change event failed after a committed write', { error }),
    );
  }

  #emit(change: Omit<KnowledgeChangeEvent, 'knowledgeId' | 'at'>) {
    if (this.#listeners.size === 0) return;
    const event = { ...change, knowledgeId: this.id, at: new Date() } as KnowledgeChangeEvent;
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch (error) {
        this.logger.error('Knowledge change listener threw', { error });
      }
    }
  }

  /**
   * Calls `listener` after each committed write made through this instance's store
   * (`getStorage()`): tool writes, host writes, importer runs and scope creation. Writes in a
   * transaction are reported once it commits. Writes made on a store obtained some other way aren't seen. Events carry ids, not content and not access: anything that relays
   * them to people must re-read each page under that person's read scope. Returns an unsubscribe.
   */
  onChange(listener: KnowledgeChangeListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * The declaration a scope page was created from, by its `declaration` key (template children
   * included, e.g. `account:$orgId:$accountId/internal`), for display. Access rules are left out;
   * use `explainAccess` for those. `undefined` for an unknown key. Reads the declarations as last
   * resolved, not storage; see {@link Knowledge.resolveScopeDeclarations}.
   */
  scopeDeclaration(key: string): KnowledgeScopeDeclarationInfo | undefined {
    const compiled = this.#runtime.compiled.declarations.get(key);
    if (!compiled) return undefined;
    const { description, displayLabel, belongsTo } = compiled.declaration;
    return {
      key,
      ...(description !== undefined && { description }),
      ...(displayLabel !== undefined && { displayLabel }),
      ...(belongsTo !== undefined && { belongsTo }),
      children: compiled.children.map(child => ({
        key: child.key,
        name: child.child!.name,
        ...(child.declaration.description !== undefined && { description: child.declaration.description }),
        ...(child.declaration.displayLabel !== undefined && { displayLabel: child.declaration.displayLabel }),
      })),
    };
  }

  /**
   * The display label for a canonical scope address (template children included), with the
   * declaration's `$params` filled in from the address's decoded values: `'$orgId policy'` on
   * `policy:$orgId` gives `'acme policy'` for `policy:acme`. A concrete address's own `displayLabel`
   * wins over its pattern's. `undefined` when the address matches no declaration or has no label.
   * Reads the declarations as last resolved, like {@link Knowledge.scopeDeclaration}.
   */
  scopeLabel(address: string): string | undefined {
    const match = this.#runtime.compiled.match(address);
    const label = match?.concrete?.displayLabel ?? match?.compiled.declaration.displayLabel;
    if (label === undefined) return undefined;
    return label.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (token, name: string) =>
      Object.hasOwn(match!.params, name) ? match!.params[name]! : token,
    );
  }
}

export * from '../storage/domains/knowledge';
export { KnowledgeSignalProvider, type KnowledgeWakeTarget } from './delivery';
export {
  knowledgeInbox,
  type KnowledgeAudience,
  type KnowledgeSubscription,
  type KnowledgeDeliveryPolicy,
  type KnowledgeOutbox,
} from './subscriptions';
export { coordinateKnowledge, type KnowledgeCommand, type KnowledgeReceipt } from './coordination';
export * from './issuance';
export type { KnowledgeInstructionParts, KnowledgeInstructionsOption } from './instructions';
/** Read-only readers over the schema-4 page store, for browsing UIs. */
export {
  DEFAULT_KNOWLEDGE_PAGE_GRAPH_LIMITS,
  listKnowledgeTreeChildren,
  MAX_KNOWLEDGE_EXPLORER_PAGE_LINKS,
  MAX_KNOWLEDGE_LINK_COUNT_PAGES,
  readKnowledgeItemLinks,
  readKnowledgePage,
  readKnowledgePageLinkCounts,
  readKnowledgePageLinks,
  readKnowledgePageActivity,
  readKnowledgePageGraph,
  readKnowledgeScopeGrants,
  readKnowledgeScopeDenials,
  searchKnowledgeExplorerPages,
} from './explorer-pages';
export type {
  KnowledgeExplorerPage,
  KnowledgeExplorerSequence,
  KnowledgeExplorerStore,
  KnowledgeGraphScopeGrant,
  KnowledgeGraphScopeDenial,
  KnowledgeItemLinks,
  KnowledgePageGraph,
  KnowledgePageGraphEdge,
  KnowledgePageGraphLimits,
  KnowledgePageLinks,
  KnowledgePageView,
  KnowledgeTreeChildren,
  KnowledgeTreePage,
} from './explorer-pages';
export type { KnowledgeConfig } from './config';
export { defineKnowledgeConfig } from './define-knowledge-config';
export type { DefineKnowledgeConfigInput, KnowledgeDefinition, KnowledgeShape } from './define-knowledge-config';
export type { PinEntry as KnowledgePinnedEntry } from './pinned';
export { knowledgeItemBodyLinks } from './links';
export { knowledgeAgentScopes, knowledgePersonaScopes } from './agent-scopes';
export { knowledgeScopeAddress, knowledgeMemoryScopes, KnowledgeDeclarationError } from './declarations';
export { decodeKnowledgeScopeId, encodeKnowledgeScopeId } from './scope-address';
export { PageRecordInvalidError, validateKnowledgePageRecord } from './page-record';
export type { KnowledgeResolvedItemSchema } from './schema-runtime';
export type {
  KnowledgePageTemplate,
  KnowledgePinnedList,
  KnowledgeScopeDeclaration,
  KnowledgeScopeDeclarationInfo,
  KnowledgeScopeDeclarations,
  KnowledgeAccessRule,
  KnowledgeItemTypeAccess,
  KnowledgeRole,
} from './declarations';
import { KnowledgeSemanticIndex, pauseReason } from './semantic';
import { upgradeTemplate } from './upgrades';
import type { TemplateReview, TemplateUpgrade } from './upgrades';
export type { TemplateReview, TemplateUpgrade } from './upgrades';
export type { KnowledgeAccessExplanation } from './scope-runtime';
export type { KnowledgeAccessDenial, KnowledgeAccessGrant, KnowledgeScopeDenial } from './access';
export { KnowledgeExclusiveScopeError } from './access';

/** One principal scope's strongest declared role on a scope. See {@link Knowledge.scopeGrants}. @experimental */
export interface KnowledgeScopeGrant {
  /** The principal scope address, e.g. `role:acme:support`. */
  principal: string;
  role: KnowledgeRole;
}
export type { KnowledgeChangeEvent, KnowledgeChangeListener } from './changes';
export type { KnowledgeReembedOptions, KnowledgeReembedResult } from './reembed';
export type {
  KnowledgeAddNoteInput,
  KnowledgeMovePageInput,
  KnowledgeRelinkPageInput,
  KnowledgeRemovePageInput,
  KnowledgeRestoreDeletedPageInput,
  KnowledgeUpdateNoteInput,
  KnowledgeUpsertPageInput,
  KnowledgeUpsertPageResult,
} from './host-writes';
export type { BindKnowledgeAction, KnowledgeAction } from './bindings';
export { KnowledgeOwnerRecovery } from './owner-recovery';
export { KnowledgeOwnerTransport, knowledgeOwnerEndpoint } from './owner-transport';
export type { KnowledgeOwnerCapability, KnowledgeOwnerTicket } from './owner-transport';
export type { KnowledgeActionContext, KnowledgeCallInput } from './dispatch';
export * from './importers';

/** @experimental */
export type KnowledgeImporterHostOptions = LocalKnowledgeImporterHostOptions;

/**
 * An importer host over this Knowledge's storage, for a host that applies flushes for bindings it
 * keeps itself and runs no importer code (a service that importers in other processes flush to).
 * Pass `bindings` as a function to read them at each run start. An app that runs its own importers
 * uses `new Knowledge({ importers: [...] })` and `knowledge.importers` instead.
 *
 * Host-only, like {@link Knowledge.upsertPage}: never expose it without admin-level auth.
 *
 * @experimental
 */
export function createKnowledgeImporterHost(
  knowledge: Knowledge,
  options: KnowledgeImporterHostOptions,
): KnowledgeImporterServiceHost {
  return createLocalKnowledgeImporterHost(hostWriterOf(knowledge), options);
}

/** @experimental */
export interface KnowledgeImporters {
  host: KnowledgeImporterHost;
  run(
    bindingId: string,
    options?: Omit<RunKnowledgeImportOptions, 'importers' | 'host' | 'bindingId'>,
  ): Promise<RunKnowledgeImportResult>;
  /**
   * The binding's refused records no later flush has landed, a page at a time (`limit` 1 to 500,
   * default 100), with no item content. Pass `next` as `after` for the next page. Throws when the
   * store keeps no refusal list.
   */
  refusals(
    bindingId: string,
    options?: {
      after?: string;
      limit?: number;
      runId?: string;
      reason?: KnowledgeImporterRefusalRecord['reason'];
    },
  ): Promise<KnowledgeImporterPage<KnowledgeImporterRefusalRecord>>;
}
export { KnowledgePageRestoreError } from '../storage/domains/knowledge/base';
