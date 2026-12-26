import type {
  KnowledgePage,
  KnowledgeProvenance,
  KnowledgeReadScope,
  KnowledgeStorage,
} from '../storage/domains/knowledge';
import {
  KnowledgeConflictError,
  KnowledgeUnsupportedCapabilityError,
  parseKnowledgePageRef,
} from '../storage/domains/knowledge';
import type { KnowledgePageFacts } from '../storage/domains/knowledge/pages';
import {
  assertKnowledgeExclusive,
  knowledgeAccessDenials,
  knowledgeAccessGrants,
  knowledgeReadScopeFor,
  knowledgeRoleOn,
} from './access';
import type { KnowledgeAccessDenial, KnowledgeAccessGrant } from './access';
import {
  compileKnowledgeScopes,
  KnowledgeDeclarationError,
  knowledgeRunScopes,
  strongerKnowledgeRole,
} from './declarations';
import type {
  CompiledKnowledgeScopes,
  KnowledgeRole,
  KnowledgeScopeDeclaration,
  KnowledgeScopeDeclarations,
} from './declarations';
import { knowledgeHiddenItemTypes, knowledgeTypeRules } from './item-types';
import { refreshKnowledgeLinksTo, updateKnowledgeLinks } from './links';
import { knowledgePageRules } from './page-types';
import { KnowledgeNotFoundError } from './run';
import type { KnowledgeSchemaRuntime } from './schema-runtime';

/** Why a run can or can't reach a scope or page. See {@link Knowledge.explainAccess}. @experimental */
export interface KnowledgeAccessExplanation {
  /** The run's strongest role on the target's scope; null when it can't read it. */
  role: KnowledgeRole | null;
  /** Every rule that gives one of the run's principals a role there, including grants a denial overrides. */
  reasons: KnowledgeAccessGrant[];
  /** Every `none` rule that hides the target's scope from one of the run's principals; [] when none does. */
  denials: KnowledgeAccessDenial[];
  /** The resolved page and its home scope address, for page targets that exist. */
  page?: { id: string; scope: string };
  /**
   * `missing`: no such page. `hidden`: the page exists but the run can't read its scope. `no-rule`: a
   * scope no rule gives the run. `denied`: a `none` rule hides the scope from one of the run's principals.
   */
  reason?: 'missing' | 'hidden' | 'no-rule' | 'denied';
}

type ScopeMatch = NonNullable<ReturnType<CompiledKnowledgeScopes['match']>>;
type HeldPrincipals = Map<string, Array<{ principal: string; params: ScopeMatch['params'] }>>;
/** The addresses a write-run start looked up, and the scope pages it found or wrote since. */
type KnownScopes = { looked: Set<string>; byAddress: Map<string, KnowledgePage>; byId: Map<string, KnowledgePage> };
type MaterializeRun = {
  /** Held principals a write may place scopes under: the run's, minus scopes its `none` rules hide. */
  held: HeldPrincipals;
  /** The run's principals, to check `none` rules against. */
  principals: readonly string[];
  known?: KnownScopes;
  /** Writes through this storage (a transaction view) instead of the runtime's own. */
  storage?: KnowledgeStorage;
  /** Set when a store call may have written a row. */
  wrote?: boolean;
};

/** How long the store's scope declarations are reused before {@link KnowledgeScopeRuntime.resolve} reads them again. */
export const KNOWLEDGE_STORE_DECLARATIONS_TTL_MS = 30_000;

/** Declaration fields that read and authorize the same whether or not the scope exists yet. */
const DEFERRABLE = new Set(['access', 'belongsTo', 'exclusive', 'pinnedContextPriority']);

/** Declaration-backed access and lazy scope creation shared by the Knowledge lifecycle and tools. @internal */
export class KnowledgeScopeRuntime {
  readonly #config: KnowledgeScopeDeclarations;
  readonly #configCompiled: CompiledKnowledgeScopes;
  /** The last resolved declarations, keyed by what the store supplied. */
  #resolved: { stored: string; compiled: CompiledKnowledgeScopes; skipped: Map<string, string> };
  #declarationsChecked?: Promise<void>;
  /** The store's declarations as last read, shared by concurrent calls until they expire. */
  #stored?: { readAt: number; declarations: Promise<KnowledgeScopeDeclarations> };

  constructor(
    declarations: KnowledgeScopeDeclarations,
    private readonly getStorage: () => Promise<KnowledgeStorage>,
    private readonly warn: (message: string) => void,
    /** Item and page types some property schema marks `sensitive`. */
    readonly sensitiveTypes: () => Promise<string[]> = async () => [],
    private readonly schemas?: KnowledgeSchemaRuntime,
  ) {
    this.#config = structuredClone(declarations);
    this.#configCompiled = compileKnowledgeScopes(structuredClone(declarations));
    this.#resolved = { stored: '{}', compiled: this.#configCompiled, skipped: new Map() };
  }

  #snapshotParents?: Map<string, ReturnType<KnowledgeStorage['getPage']>>;

  schemaFingerprints() {
    return this.schemas?.fingerprints();
  }

  async forPagePolicy(snapshot: KnowledgeStorage, fingerprints?: Record<string, string>) {
    const schemas = this.schemas?.inPolicySnapshot(snapshot);
    if (!schemas) throw new Error('Page policy requires a schema runtime.');
    const { sensitive, unresolved } = await schemas.policySchemas(fingerprints);
    const runtime = new KnowledgeScopeRuntime(
      this.#config,
      async () => snapshot,
      this.warn,
      async () => sensitive,
      schemas,
    );
    runtime.#snapshotParents = new Map();
    return { runtime, unresolved };
  }

  /** The declarations as last resolved: the config's, plus the store's from the latest {@link resolve}. */
  get compiled(): CompiledKnowledgeScopes {
    return this.#resolved.compiled;
  }

  /**
   * Reads the store's scope declarations and merges them under the config's: a key the config
   * declares keeps the config's declaration. Called once at the start of every call. The store's
   * answer is reused for {@link KNOWLEDGE_STORE_DECLARATIONS_TTL_MS}, so a declaration the store adds
   * or changes applies within that window, and right away after {@link invalidate}. A store
   * declaration that doesn't compile next to the others is skipped with a warning. Recompiles only
   * when the store's answer changes.
   */
  async resolve(): Promise<CompiledKnowledgeScopes> {
    const entry = this.#readStored();
    const stored = await entry.declarations;
    // Replaced while this read was in flight, by invalidate() or a newer read once the window
    // passed: its answer may predate the change, so take the current one instead.
    if (this.#stored !== entry) return this.resolve();
    const key = JSON.stringify(stored);
    if (key === this.#resolved.stored) return this.#resolved.compiled;
    let merged = this.#config;
    let compiled = this.#configCompiled;
    // Declarations can name types declared after them, or each other, so the whole record is tried
    // first. When that fails, ones that compile on their own are added until a pass adds none, then
    // the rest without each one in turn, which keeps a group that only compiles together next to one
    // that doesn't compile.
    let pending = Object.entries(stored).filter(([name]) => !Object.hasOwn(this.#config, name));
    const failures = new Map<string, unknown>();
    const skippedReasons = new Map<string, string>();
    const add = (entries: typeof pending, failed?: string) => {
      const next = { ...merged, ...Object.fromEntries(entries) };
      try {
        compiled = compileKnowledgeScopes(structuredClone(next));
        merged = next;
        return true;
      } catch (error) {
        if (failed) failures.set(failed, error);
        return false;
      }
    };
    if (!add(pending)) {
      while (pending.length) {
        const skipped = pending.filter(entry => !add([entry], entry[0]));
        if (skipped.length < pending.length) {
          pending = skipped;
          continue;
        }
        const left = skipped.findIndex((_, i) => skipped.length > 1 && add(skipped.filter((__, j) => j !== i)));
        if (left !== -1) {
          pending = [skipped[left]!];
          continue;
        }
        for (const [name] of skipped) {
          const error = failures.get(name);
          const reason = error instanceof Error ? error.message : String(error);
          skippedReasons.set(name, reason);
          this.warn(`Knowledge skipped the store's scope declaration "${name}": ${reason}`);
        }
        break;
      }
    }
    this.#resolved = { stored: key, compiled, skipped: skippedReasons };
    this.#declarationsChecked = undefined;
    return compiled;
  }

  /** Makes the next {@link resolve} read the store's declarations again. */
  invalidate(): void {
    this.#stored = undefined;
  }

  #readStored(): { readAt: number; declarations: Promise<KnowledgeScopeDeclarations> } {
    const now = Date.now();
    // `now >= readAt` keeps a clock that moved backwards from extending the window.
    if (this.#stored && now >= this.#stored.readAt && now - this.#stored.readAt < KNOWLEDGE_STORE_DECLARATIONS_TTL_MS) {
      return this.#stored;
    }
    const entry = {
      readAt: now,
      declarations: this.getStorage().then(storage => storage.getScopeDeclarations()),
    };
    this.#stored = entry;
    // A failed read isn't kept, so the next call tries again.
    entry.declarations.catch(() => {
      if (this.#stored === entry) this.#stored = undefined;
    });
    return entry;
  }

  validatePrincipals(principals: readonly string[]): void {
    for (const principal of principals) {
      if (!this.compiled.match(principal)) {
        throw new KnowledgeDeclarationError(`Knowledge run scope "${principal}" does not match a declared scope type.`);
      }
    }
    assertKnowledgeExclusive(this.compiled, principals);
  }

  /**
   * Fails when stored scope pages carry declaration keys neither the config nor the store declares: a
   * renamed or removed key would otherwise silently cut those scopes off from prefix and `belongsTo`
   * reach. Checked once per set of resolved declarations; only a pass is remembered, so a store error
   * is retried next time.
   */
  checkDeclarations(): Promise<void> {
    if (!this.#declarationsChecked) {
      const check = this.#checkDeclarations();
      this.#declarationsChecked = check;
      check.catch(() => {
        if (this.#declarationsChecked === check) this.#declarationsChecked = undefined;
      });
    }
    return this.#declarationsChecked;
  }

  async #checkDeclarations(): Promise<void> {
    const storage = await this.getStorage();
    const orphans = (await storage.listScopeDeclarations()).filter(
      ({ declaration }) => !this.compiled.declarations.has(declaration),
    );
    if (orphans.length === 0) return;
    const list = (entries: typeof orphans) =>
      entries
        .map(({ declaration, scopes }) => `"${declaration}" (${scopes} scope${scopes === 1 ? '' : 's'})`)
        .join(', ');
    // A store declaration that didn't compile leaves its stored scopes, its children's included,
    // without a declaration too. Name it and why, since the fix is in the store, not the config.
    const skippedKey = (declaration: string) => {
      const key = declaration.split('/')[0]!;
      return this.#resolved.skipped.has(key) ? key : undefined;
    };
    const undeclared = orphans.filter(({ declaration }) => !skippedKey(declaration));
    const messages: string[] = [];
    if (undeclared.length) {
      messages.push(
        `Knowledge storage has scopes created from declarations this config doesn't declare: ${list(undeclared)}. ` +
          'Restore each key in scopes, rename it with knowledge.renameScopeDeclaration(from, to), ' +
          'or keep the key with no access rules to retire it.',
      );
    }
    for (const key of new Set(orphans.map(({ declaration }) => skippedKey(declaration)).filter(k => k !== undefined))) {
      const stranded = orphans.filter(({ declaration }) => skippedKey(declaration) === key);
      messages.push(
        `Knowledge skipped the store's scope declaration "${key}", so its stored scopes have none: ${list(stranded)}. ` +
          `${this.#resolved.skipped.get(key)} Fix that declaration in the store, or declare the key, with its children, in scopes to override it.`,
      );
    }
    throw new KnowledgeDeclarationError(messages.join(' '));
  }

  /** Re-keys stored scopes from declaration `from` to `to`. See {@link Knowledge.renameScopeDeclaration}. */
  async renameScopeDeclaration(from: string, to: string): Promise<number> {
    if (this.compiled.declarations.has(from)) {
      throw new KnowledgeDeclarationError(
        `Can't rename scope declaration "${from}": it is still declared. Remove it from scopes first.`,
      );
    }
    if (!this.compiled.declarations.has(to)) {
      throw new KnowledgeDeclarationError(`Can't rename scope declaration to "${to}": it isn't declared in scopes.`);
    }
    const storage = await this.getStorage();
    const renamed = await storage.renameScopeDeclaration({
      from,
      to,
      check: scopes => {
        const mismatched = scopes.filter(scope => this.compiled.match(scope.address)?.declaration !== scope.to);
        if (mismatched.length === 0) return;
        throw new KnowledgeDeclarationError(
          `Can't rename scope declaration "${from}" to "${to}": ` +
            mismatched
              .slice(0, 5)
              .map(scope => `"${scope.address}" doesn't match "${scope.to}"`)
              .join(', ') +
            (mismatched.length > 5 ? `, and ${mismatched.length - 5} more` : '') +
            '. Nothing was renamed.',
        );
      },
    });
    this.#declarationsChecked = undefined;
    this.invalidate();
    return renamed;
  }

  /**
   * Whether a stored scope row belongs to the declaration its address matches today. Rows written
   * before scope params matched exactly one segment can carry another (`org:acme:viewer` stored
   * under `org:$orgId`); they must not pick up the rules of the declaration that now matches them.
   */
  #isCurrent(scope: KnowledgePage): boolean {
    return !scope.declaration || this.compiled.match(scope.address!)?.declaration === scope.declaration;
  }

  #assertCurrent(scope: KnowledgePage): void {
    if (this.#isCurrent(scope)) return;
    throw new KnowledgeDeclarationError(
      `Knowledge scope "${scope.address}" was created from "${scope.declaration}", which no longer matches it ` +
        `(scope params match one segment; encode colons in ids as %3A). It can't be used as a scope of ` +
        `"${this.compiled.match(scope.address!)?.declaration}".`,
    );
  }

  /** Refuses a stored scope row whose address now matches a different declaration, as materializing it would. */
  assertCurrentScope(scope: KnowledgePage): void {
    this.#assertCurrent(scope);
  }

  hasRoutes() {
    const { declarations, concrete } = this.compiled;
    return [...declarations.values(), ...concrete.values()].some(entry => entry.declaration.discovery === 'routes');
  }

  /**
   * Whether page-level visibility applies on this store. A store that can't filter pages keeps plain
   * scope checks, unless the config declares page-type access or routes, or a property schema marks a
   * type `sensitive`. Reads then refuse instead.
   */
  async enforcesPageVisibility(storage: KnowledgeStorage): Promise<boolean> {
    const { pageProjectionsV1, remotePagePolicy } = storage.getCapabilities();
    return !!(pageProjectionsV1 || remotePagePolicy) || this.hasPageRestrictions();
  }

  async hasPageRestrictions() {
    if (this.hasRoutes()) return true;
    const { declarations, concrete } = this.compiled;
    if ([...declarations.values(), ...concrete.values()].some(entry => entry.declaration.pageTypeAccess)) return true;
    return (await this.sensitiveTypes()).length > 0;
  }

  requiresRoute(address: string) {
    const match = this.compiled.match(address);
    return (match?.concrete?.discovery ?? match?.compiled.declaration.discovery) === 'routes';
  }

  async readScopeFor(principals: readonly string[]): Promise<Exclude<KnowledgeReadScope, 'all'>> {
    this.validatePrincipals(principals);
    await this.checkDeclarations();
    const storage = await this.getStorage();
    // belongsTo parents resolve through current rows only, so a stale row can't parent new children.
    const read = await knowledgeReadScopeFor(this.compiled, principals, async addresses =>
      (await storage.getScopesByAddress(addresses)).filter(scope => this.#isCurrent(scope)),
    );
    const stale = new Set(
      read.addresses.length
        ? (await storage.getScopesByAddress(read.addresses))
            .filter(scope => !this.#isCurrent(scope))
            .map(scope => scope.address!)
        : [],
    );
    const current = stale.size ? { ...read, addresses: read.addresses.filter(address => !stale.has(address)) } : read;
    const hiddenItemTypes = await knowledgeHiddenItemTypes(
      this.compiled,
      principals,
      await this.sensitiveTypes(),
      async addresses =>
        addresses.length ? (await storage.getScopesByAddress(addresses)).filter(scope => this.#isCurrent(scope)) : [],
    );
    return hiddenItemTypes.length ? { ...current, hiddenItemTypes } : current;
  }

  /**
   * The role `principals` have on items of `type` in a scope, by that type's `itemTypeAccess` rules (or the
   * `sensitive` rule), or `undefined` when the type isn't listed there and the scope's role applies.
   */
  async itemTypeRoleOn(
    principals: readonly string[],
    scope: KnowledgePage,
    type: string,
  ): Promise<KnowledgeRole | null | undefined> {
    this.validatePrincipals(principals);
    if (!scope.isScope || !scope.address) throw new Error('Knowledge roles require a scope page.');
    const rules = knowledgeTypeRules(this.compiled, scope.address, type, await this.sensitiveTypes());
    if (!rules) return undefined;
    if (!this.#isCurrent(scope)) return null;
    const storage = await this.getStorage();
    return knowledgeRoleOn(
      this.compiled,
      principals,
      { address: scope.address, parentAddress: await this.#currentParentAddress(storage, scope) },
      rules,
    );
  }

  async pageRoleOn(
    principals: readonly string[],
    scope: KnowledgePage,
    page: KnowledgePageFacts,
    unresolved?: Set<string>,
  ): Promise<KnowledgeRole | null> {
    const ceiling = await this.roleOn(principals, scope);
    if (!ceiling || !scope.address || !page.type) return ceiling;
    const storage = await this.getStorage();
    if (!(await this.enforcesPageVisibility(storage))) return ceiling;
    const rules = await knowledgePageRules(this.compiled, scope.address, page, this.schemas);
    if (rules === null) {
      if (page.schema) unresolved?.add(page.schema);
      return null;
    }
    if (!rules) return ceiling;
    return knowledgeRoleOn(
      this.compiled,
      principals,
      { address: scope.address, parentAddress: await this.#currentParentAddress(storage, scope) },
      rules,
      ceiling,
    );
  }

  async roleOn(principals: readonly string[], scope: KnowledgePage): Promise<KnowledgeRole | null> {
    this.validatePrincipals(principals);
    if (!scope.isScope || !scope.address) throw new Error('Knowledge roles require a scope page.');
    if (!this.#isCurrent(scope)) return null;
    const storage = await this.getStorage();
    return knowledgeRoleOn(this.compiled, principals, {
      address: scope.address,
      parentAddress: await this.#currentParentAddress(storage, scope),
    });
  }

  #parent(storage: KnowledgeStorage, id: string) {
    const cached = this.#snapshotParents?.get(id);
    if (cached) return cached;
    const row = storage.getPage({ id, read: 'all' });
    this.#snapshotParents?.set(id, row);
    return row;
  }

  // A stale parent row (its address now matches another declaration) must not bind belongsTo rules.
  async #currentParentAddress(storage: KnowledgeStorage, scope: KnowledgePage): Promise<string | null | undefined> {
    if (scope.address && this.compiled.match(scope.address)?.compiled.child) {
      if (!scope.parentId) return undefined;
      const owner = await this.#parent(storage, scope.parentId);
      if (!owner || !this.#isCurrent(owner) || owner.address !== scope.address.slice(0, scope.address.lastIndexOf('/')))
        return undefined;
      scope = owner;
    }
    if (!scope.parentId) return null;
    const parent = await this.#parent(storage, scope.parentId);
    return parent && this.#isCurrent(parent) ? (parent.address ?? undefined) : undefined;
  }

  async explainAccess(
    runScopes: readonly string[],
    target: { scope: string } | { page: string },
  ): Promise<KnowledgeAccessExplanation> {
    const principals = knowledgeRunScopes(this.compiled, runScopes);
    this.validatePrincipals(principals);
    const storage = await this.getStorage();

    let scope: KnowledgePage | undefined;
    let page: KnowledgePage | null = null;
    if ('scope' in target) {
      if (!this.compiled.match(target.scope)) {
        throw new KnowledgeDeclarationError(
          `Knowledge scope "${target.scope}" does not match a declared scope type.`,
          'KNOWLEDGE_UNDECLARED_SCOPE',
        );
      }
      [scope] = await storage.getScopesByAddress([target.scope]);
    } else {
      if (target.page.indexOf('#') > 0) {
        const parsed = parseKnowledgePageRef(target.page);
        if (parsed) [scope] = await storage.getScopesByAddress([parsed.scope]);
        page =
          parsed && scope ? await storage.getPageByPath({ scopeId: scope.id, path: parsed.path, read: 'all' }) : null;
      } else {
        page = await storage.getPage({ id: target.page, read: 'all' });
        if (page?.deletedAt) page = null;
        scope = page
          ? page.isScope
            ? page
            : ((await storage.getPage({ id: page.scopeId, read: 'all' })) ?? undefined)
          : undefined;
      }
      if (!page || !scope?.address) return { role: null, reasons: [], denials: [], reason: 'missing' };
    }

    const address = scope?.address ?? (target as { scope: string }).scope;
    const current = !scope || this.#isCurrent(scope);
    const where = current
      ? { address, parentAddress: scope ? await this.#currentParentAddress(storage, scope) : undefined }
      : undefined;
    // 'any' lists the declared grants for held principals without the denial check, so a denied scope
    // still shows what the denial overrides.
    const denials = where ? knowledgeAccessDenials(this.compiled, principals, where) : [];
    const reasons = where
      ? knowledgeAccessGrants(this.compiled, 'any', where).filter(grant => principals.includes(grant.principal))
      : [];
    let role: KnowledgeRole | null = null;
    if (!denials.length) for (const reason of reasons) role = strongerKnowledgeRole(role, reason.role);
    return {
      role,
      reasons,
      denials,
      ...(page ? { page: { id: page.id, scope: address } } : {}),
      ...(role
        ? {}
        : { reason: denials.length ? ('denied' as const) : page ? ('hidden' as const) : ('no-rule' as const) }),
    };
  }

  /**
   * The `<scope>#<key path>` of a page its scope's declaration lists in `pages`, or undefined for an
   * ordinary page. Template pages belong to config: tools can't move them or merge them away.
   */
  async templatePageRef(page: KnowledgePage): Promise<string | undefined> {
    if (page.isScope || !page.key || !page.parentId) return undefined;
    const storage = await this.getStorage();
    const parents = await storage.getPageParents({ parentId: page.parentId, read: 'all' });
    const scope = parents.at(-1);
    if (!scope?.isScope || !scope.address) return undefined;
    const path = [page.key];
    for (const parent of parents.slice(0, -1)) {
      if (!parent.key) return undefined;
      path.push(parent.key);
    }
    path.reverse();
    let templates = this.compiled.match(scope.address)?.compiled.declaration.pages;
    for (const key of path) {
      const template = templates?.find(entry => entry.key === key);
      if (!template) return undefined;
      templates = template.pages;
    }
    return `${scope.address}#${path.join('/')}`;
  }

  async materializeScope(
    address: string,
    principals: readonly string[],
    provenance: KnowledgeProvenance,
    options: { placeUnder?: readonly string[] } = {},
  ): Promise<KnowledgePage> {
    this.validatePrincipals(principals);
    await this.checkDeclarations();
    return this.#materialize(address, principals, provenance, [], {
      // `placeUnder` (a trusted host's bound parents) only places the scope; `none` rules check `principals`.
      held: options.placeUnder ? this.#held(options.placeUnder) : await this.#heldFor(principals),
      principals,
    });
  }

  /**
   * {@link materializeScope} through `storage`, a transaction view, so the scope's rows commit or
   * roll back with the caller's transaction. Declarations must already be resolved
   * ({@link resolve}): nothing here reads the runtime's own storage, so a one-connection pool
   * can't deadlock against the open transaction. `wrote` is false only when no row can have changed.
   * `principals` place it as {@link materializeScope} would, creating a held `belongsTo` parent in the same transaction.
   */
  async materializeScopeIn(
    storage: KnowledgeStorage,
    address: string,
    provenance: KnowledgeProvenance,
    principals: readonly string[] = [],
  ): Promise<{ scope: KnowledgePage; wrote: boolean }> {
    const run: MaterializeRun = { held: await this.#heldFor(principals, storage), principals, storage, wrote: false };
    const scope = await this.#materialize(address, principals, provenance, [], run);
    return { scope, wrote: run.wrote === true };
  }

  /**
   * {@link materializeScope} for each address in turn (a write-run start's principals), reading
   * scopes from one lookup. `#materialize` skips the store call for a scope that exists, needs no new
   * `belongsTo` link, has its child scopes and declares no template pages; warnings fire as before.
   */
  async materializeScopes(
    addresses: readonly string[],
    principals: readonly string[],
    provenance: KnowledgeProvenance,
    options: { deferOnWrite?: boolean } = {},
  ): Promise<void> {
    this.validatePrincipals(principals);
    await this.checkDeclarations();
    const storage = await this.getStorage();
    const wanted = new Set<string>();
    for (const address of addresses) {
      wanted.add(address);
      const match = this.compiled.match(address);
      if (match?.compiled.child) wanted.add(address.slice(0, address.lastIndexOf('/')));
      else for (const child of match?.compiled.children ?? []) wanted.add(`${address}/${child.child!.name}`);
    }
    const known: KnownScopes = { looked: wanted, byAddress: new Map(), byId: new Map() };
    for (const row of await storage.getScopesByAddress([...wanted])) {
      known.byAddress.set(row.address!, row);
      known.byId.set(row.id, row);
    }
    const run: MaterializeRun = { held: await this.#heldFor(principals), principals, known };
    const now = options.deferOnWrite
      ? addresses.filter(address => known.byAddress.has(address) || !this.defersOnWrite(address))
      : addresses;
    for (const address of now) {
      try {
        await this.#materialize(address, principals, provenance, [], run);
      } catch (error) {
        // A held scope the run's `none` rules hide gets no row from this run; the run starts without it.
        if (!(error instanceof KnowledgeNotFoundError)) throw error;
      }
    }
  }

  /**
   * Whether a write run leaves this held scope, if absent, for its first write instead of creating it
   * at start. It waits only when its declaration and any concrete-address declaration set nothing
   * besides `access`, `belongsTo`, `exclusive` and `pinnedContextPriority` (fields whose effect doesn't need the
   * scope's row), and `access` grants `self` the `owner` role (so no parent grant could add a role);
   * otherwise it is created at start. Reads never create scopes either way.
   */
  defersOnWrite(address: string): boolean {
    const match = this.compiled.match(address);
    const declaration = match?.compiled.declaration;
    return (
      !!declaration &&
      [declaration, match!.concrete ?? {}].every(entry => Object.keys(entry).every(key => DEFERRABLE.has(key))) &&
      !!declaration.access?.some(rule => rule.principal === 'self' && rule.role === 'owner')
    );
  }

  /**
   * The parent address a first write would place a not-yet-created scope under, as `#materialize`
   * chooses it: a template child's own parent, or the one held `belongsTo` candidate. Undefined when
   * the scope would stay unlinked.
   */
  async firstWriteParentAddress(address: string, principals: readonly string[]): Promise<string | undefined> {
    const match = this.compiled.match(address);
    if (!match) return undefined;
    if (match.compiled.child) return address.slice(0, address.lastIndexOf('/'));
    if (!match.compiled.belongsTo) return undefined;
    const candidates = this.#belongsToCandidates(match, await this.#heldFor(principals));
    return candidates.length === 1 && candidates[0] !== address ? candidates[0] : undefined;
  }

  /** The run's distinct principals grouped by declaration key, matched once. */
  #held(principals: readonly string[]): HeldPrincipals {
    const held: HeldPrincipals = new Map();
    for (const principal of new Set(principals)) {
      const match = this.compiled.match(principal);
      if (!match) continue;
      const group = held.get(match.compiled.key) ?? [];
      group.push({ principal, params: match.params });
      held.set(match.compiled.key, group);
    }
    return held;
  }

  /** {@link #held} without the principals whose own scope `principals`' `none` rules hide. */
  async #heldFor(principals: readonly string[], storage?: KnowledgeStorage): Promise<HeldPrincipals> {
    const parentBound = principals.filter(address => {
      const match = this.compiled.match(address);
      return match && [...match.compiled.denials, ...match.concreteDenials].some(denial => denial.parentBound.length);
    });
    const parentAddresses = new Map<string, string | null | undefined>();
    if (parentBound.length) {
      const store = storage ?? (await this.getStorage());
      const scopes = await store.getScopesByAddress(parentBound);
      const ids = [...new Set(scopes.flatMap(scope => (scope.parentId ? [scope.parentId] : [])))];
      const parents = ids.length ? await store.getPages({ ids, read: 'all' }) : [];
      for (const address of parentBound) {
        const scope = scopes.find(scope => scope.address === address);
        const parent = parents.find(parent => parent.id === scope?.parentId);
        parentAddresses.set(
          address,
          !scope?.parentId ? null : parent && this.#isCurrent(parent) ? parent.address : undefined,
        );
      }
    }
    return this.#held(
      principals.filter(principal => !this.#denied(principals, principal, parentAddresses.get(principal))),
    );
  }

  /** Whether `principals`' `none` rules hide the scope at `address` (placed under `parentAddress`). */
  #denied(principals: readonly string[], address: string, parentAddress?: string | null): boolean {
    return knowledgeAccessDenials(this.compiled, principals, { address, parentAddress }).length > 0;
  }

  #belongsToCandidates(match: ScopeMatch, held: HeldPrincipals): string[] {
    const belongsTo = match.compiled.belongsTo!;
    return (held.get(belongsTo.key) ?? [])
      .filter(candidate =>
        belongsTo.params.every(
          param => match.params[param] === undefined || candidate.params[param] === match.params[param],
        ),
      )
      .map(candidate => candidate.principal);
  }

  async #materialize(
    address: string,
    principals: readonly string[],
    provenance: KnowledgeProvenance,
    ancestors: readonly string[],
    run: MaterializeRun,
    retried = false,
  ): Promise<KnowledgePage> {
    const match = this.compiled.match(address);
    if (!match)
      throw new KnowledgeDeclarationError(
        `Knowledge scope "${address}" does not match a declared scope type.`,
        'KNOWLEDGE_UNDECLARED_SCOPE',
      );
    if (ancestors.includes(address))
      throw new KnowledgeDeclarationError(`Knowledge scope placement cycle at "${address}".`);
    // Parent-bound rules need the owner's placement before a template child can be checked.
    if (!match.compiled.child && !match.compiled.belongsTo && this.#denied(run.principals, address))
      throw new KnowledgeNotFoundError(address);
    const storage = run.storage ?? (await this.getStorage());
    const known = run.known;
    const lookUp = async (scope: string) =>
      known?.looked.has(scope) || known?.byAddress.has(scope)
        ? known.byAddress.get(scope)
        : (await storage.getScopesByAddress([scope]))[0];
    if (match.compiled.child) {
      const parentAddress = address.slice(0, address.lastIndexOf('/'));
      const owner = await this.#materialize(parentAddress, principals, provenance, [...ancestors, address], run);
      if (this.#denied(run.principals, address, await this.#currentParentAddress(storage, owner)))
        throw new KnowledgeNotFoundError(address);
      const child = known?.byAddress.get(address) ?? (await storage.getScopesByAddress([address]))[0];
      if (!child) throw new Error(`Knowledge template child "${address}" was not materialized.`);
      return child;
    }

    const existing = await lookUp(address);
    if (existing) this.#assertCurrent(existing);
    let parentId = existing?.parentId;
    const potentialDenials = knowledgeAccessDenials(this.compiled, run.principals, { address });
    const checkParent = [...match.compiled.denials, ...match.concreteDenials].some(
      denial =>
        denial.parentBound.length > 0 &&
        potentialDenials.some(match => match.rule === denial.principal.key && match.declaredOn === denial.declaredOn),
    );
    if (checkParent && !storage.getCapabilities().supportsExpectedParent) {
      throw new KnowledgeUnsupportedCapabilityError('atomic scope placement');
    }
    const belongsTo = match.compiled.belongsTo;
    if (belongsTo) {
      const candidates = this.#belongsToCandidates(match, run.held);
      if (candidates.length > 1) {
        this.warn(
          `Knowledge scope "${address}" has ambiguous belongsTo placement: ${candidates.join(', ')}. Keeping its existing placement.`,
        );
      } else if (candidates[0]) {
        if (existing?.parentId) {
          let parent = known?.byId.get(existing.parentId) ?? null;
          if (!parent) {
            parent = await storage.getPage({ id: existing.parentId, read: 'all' });
            if (parent) known?.byId.set(parent.id, parent);
          }
          if (parent?.address !== candidates[0]) {
            this.warn(
              `Knowledge scope "${address}" already belongs to "${parent?.address}"; ignoring requested parent "${candidates[0]}".`,
            );
          }
        } else if (!ancestors.includes(candidates[0]) && candidates[0] !== address) {
          try {
            parentId = (await this.#materialize(candidates[0], principals, provenance, [...ancestors, address], run))
              .id;
          } catch (error) {
            if (!(error instanceof KnowledgeNotFoundError)) throw error;
          }
        } else {
          this.warn(
            `Knowledge scope "${address}" cannot be placed under "${candidates[0]}" because that would form a cycle.`,
          );
        }
      }
    }
    const declaration = match.compiled.declaration;
    let parentAddress: string | null | undefined;
    if (belongsTo) {
      const parent = parentId
        ? (known?.byId.get(parentId) ?? (await storage.getPage({ id: parentId, read: 'all' })))
        : null;
      parentAddress = !parentId ? null : parent && this.#isCurrent(parent) ? parent.address : undefined;
      if (this.#denied(run.principals, address, parentAddress)) throw new KnowledgeNotFoundError(address);
    }
    const children = match.compiled.children.filter(
      child => !this.#denied(run.principals, `${address}/${child.child!.name}`, parentAddress),
    );
    // Placed already: nothing to link, and no template pages to restore or child scopes to create.
    if (
      known &&
      existing &&
      parentId === existing.parentId &&
      !declaration.pages?.length &&
      children.every(child => known.byAddress.has(`${address}/${child.child!.name}`))
    ) {
      return existing;
    }
    const templateCount = declaration.pages?.length ?? 0;
    const result = await storage.materializeScope({
      address,
      declaration: match.declaration,
      name: address,
      description: match.concrete?.description ?? declaration.description,
      parentId,
      ...(checkParent ? { expectedParentId: parentId ?? null } : {}),
      children: children.map(child => ({
        address: `${address}/${child.child!.name}`,
        declaration: child.key,
        name: child.child!.name,
        description: child.declaration.description,
      })),
      pages: declaration.pages,
      provenance,
    });
    this.#assertCurrent(result.scope);
    if (checkParent && result.parentConflict) {
      const parent = result.scope.parentId ? await storage.getPage({ id: result.scope.parentId, read: 'all' }) : null;
      const parentAddress = !result.scope.parentId
        ? null
        : parent && this.#isCurrent(parent)
          ? parent.address
          : undefined;
      if (this.#denied(run.principals, address, parentAddress)) throw new KnowledgeNotFoundError(address);
      if (retried) throw new KnowledgeConflictError(`Knowledge scope "${address}" changed parent during placement.`);
      known?.byAddress.set(address, result.scope);
      known?.byId.set(result.scope.id, result.scope);
      return this.#materialize(address, principals, provenance, ancestors, run, true);
    }
    // The store reports only a created scope page; template pages, child scopes or a new parent
    // link may still have landed on an existing one, so count any of those as a write.
    if (
      !existing ||
      result.created ||
      templateCount > 0 ||
      children.length > 0 ||
      result.scope.parentId !== existing.parentId
    ) {
      run.wrote = true;
    }
    if (result.created) {
      // A new scope (and its config pages) can resolve body links written before it existed.
      await updateKnowledgeLinks(this.warn, () =>
        refreshKnowledgeLinksTo(storage, [result.scope], { withDescendants: true }),
      );
    }
    if (result.parentConflict) {
      this.warn(`Knowledge scope "${address}" was already linked by another run; keeping its persisted parent.`);
    }
    if (run.known) {
      run.known.byAddress.set(address, result.scope);
      run.known.byId.set(result.scope.id, result.scope);
    }
    return result.scope;
  }
}
