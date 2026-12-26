import { getRunAgentScopes, withoutIdentityAgentScopes } from '../agent/scopes';
import type {
  KnowledgePage,
  KnowledgePagePolicyInput,
  KnowledgePageRoute,
  KnowledgeProvenance,
  KnowledgeReadScope,
  KnowledgeStorage,
} from '../storage/domains/knowledge';
import {
  KnowledgeUnsupportedCapabilityError,
  canonicalKnowledgeName,
  knowledgeItemTypeHidden,
  knowledgeScopeReadable,
  parseKnowledgePageRef,
} from '../storage/domains/knowledge';
import type { KnowledgePageFacts } from '../storage/domains/knowledge/pages';
import { knowledgeRoleOn } from './access';
import { mintKnowledgeAgentScopes } from './agent-scopes';
import {
  KnowledgeDeclarationError,
  knowledgeRoleAtLeast,
  knowledgeRunScopes,
  knowledgeScopeAddress,
} from './declarations';
import type { KnowledgeRole } from './declarations';
import { knowledgePageRefs } from './page-refs';
import { canReadKnowledgePage, discoverable, projectKnowledgePages } from './page-visibility';
import type { KnowledgeScopeRuntime } from './scope-runtime';
import { KnowledgeToolInputError } from './tool-input-error';

/** What tools receive as their second argument. */
export type KnowledgeRunContext = {
  agent?: { threadId?: string; resourceId?: string; agentId?: string; persona?: unknown };
  requestContext?: { get(key: string): unknown };
};

/** A page reference the run can't resolve; identical for missing and unreadable pages. */
export class KnowledgeNotFoundError extends KnowledgeToolInputError {
  // Read-enabled tools append a recovery hint before rethrowing this same error.
  declare message: string;

  constructor(ref: string, closeMatches: string[] = []) {
    super(
      'KNOWLEDGE_PAGE_NOT_FOUND',
      `Knowledge page "${ref}" not found or not readable. ` +
        'Check the reference and your held scopes and access.' +
        (closeMatches.length ? ` Close matches: ${closeMatches.join('; ')}.` : ''),
    );
    this.name = 'KnowledgeNotFoundError';
  }
}

/** A scope page named where only an ordinary page can go: it can't be moved, merged or deleted. */
export class KnowledgeScopePageRefusedError extends Error {
  constructor(ref: string) {
    super(`"${ref}" is a scope page; scope pages can't be moved, merged or deleted.`);
    this.name = 'KnowledgeScopePageRefusedError';
  }
}

/** A page name that matches more than one readable page; `candidates` are their refs. */
export class KnowledgeAmbiguousNameError extends Error {
  constructor(
    name: string,
    readonly candidates: string[],
  ) {
    super(`Knowledge page name "${name}" is ambiguous; use one of these refs: ${candidates.join(', ')}.`);
    this.name = 'KnowledgeAmbiguousNameError';
  }
}

/** A run with no scopes and no Memory identity: it has no Knowledge view. @internal */
export class KnowledgeRunScopesError extends Error {
  constructor() {
    super('Knowledge tools need run scopes: give the agent or the call `scopes`, or run it with Memory.');
    this.name = 'KnowledgeRunScopesError';
  }
}

const NAME_CANDIDATES = 5;
const CLOSE_MATCHES = 3;

/**
 * One call's view of Knowledge: the run's principals, its read scope and its provenance. Built per
 * tool call from the run's own scopes, so access always follows the current declarations.
 * @internal
 */
export class KnowledgeRun {
  private constructor(
    readonly runtime: KnowledgeScopeRuntime,
    readonly storage: KnowledgeStorage,
    readonly principals: string[],
    readonly read: Exclude<KnowledgeReadScope, 'all'>,
    readonly provenance: KnowledgeProvenance,
    private readonly writes: boolean,
  ) {}

  readonly typedPageRoles = new Map<string, KnowledgeRole>();

  static async resolvePagePolicy(
    runtime: KnowledgeScopeRuntime,
    storage: KnowledgeStorage,
    input: KnowledgePagePolicyInput,
    unresolved: Set<string>,
  ) {
    await runtime.resolve();
    if (runtime.hasRoutes() || input.read.scopeDiscovery || storage.getCapabilities().remotePagePolicy)
      throw new KnowledgeUnsupportedCapabilityError('local page policy');
    const principals = [...input.principals];
    const read = await runtime.readScopeFor(principals);
    const run = new KnowledgeRun(runtime, storage, principals, read, { author: 'host' }, false);
    await projectKnowledgePages(run, { limit: input.read, invalidRegistrations: new Set(unresolved), unresolved });
    const visiblePageIds = read.visiblePageIds!;
    const typedPageRoles = Object.fromEntries(
      visiblePageIds.flatMap(id => {
        const role = run.typedPageRoles.get(id);
        return role ? [[id, role] as const] : [];
      }),
    );
    return {
      visiblePageIds,
      projectionEdges: read.projectionEdges!,
      typedPageRoles,
      unresolvedSchemaNames: [...unresolved],
      restricted: unresolved.size > 0 || !storage.listSchemaDefinitions || (await runtime.hasPageRestrictions()),
    };
  }

  static async start(
    runtime: KnowledgeScopeRuntime,
    storage: KnowledgeStorage,
    context: KnowledgeRunContext | undefined,
    options: { write?: boolean; principals?: readonly string[]; author?: string } = {},
  ): Promise<KnowledgeRun> {
    await runtime.resolve();
    let principals: string[];
    if (options.principals) {
      // Host-vouched: checked against the declarations just resolved, the store's included.
      principals = [...options.principals];
      runtime.validatePrincipals(principals);
    } else {
      principals = knowledgeRunPrincipals(runtime, context);
    }
    const author = options.author ?? (context?.agent?.agentId ? `agent:${context.agent.agentId}` : 'agent');
    const provenance: KnowledgeProvenance = {
      author,
      ...(context?.agent?.threadId ? { sourceThreadId: context.agent.threadId } : {}),
    };
    // Held scopes are host-vouched, so a writing run materializes (and late-links) them. Reads create
    // nothing: a scope with no pages yet reads the same as one that doesn't exist. A held scope that
    // `defersOnWrite` and doesn't exist yet is left to `targetScope`/`page(ref, createAt)` when a write lands there.
    const project = async () => {
      const read = await runtime.readScopeFor(principals);
      const run = new KnowledgeRun(runtime, storage, principals, { ...read }, provenance, !!options.write);
      await projectKnowledgePages(run);
      // A projected subtree cannot prove that a merge or delete has no hidden typed children.
      if (options.write && run.read.policyVersion && run.read.visiblePageIds)
        throw new KnowledgeUnsupportedCapabilityError('remote page policy writes');
      return run;
    };
    if (options.write) {
      // Check before materializing, then resolve again with the newly created parent IDs.
      if (storage.getCapabilities().remotePagePolicy) await project();
      await runtime.materializeScopes(principals, principals, provenance, { deferOnWrite: true });
    }
    return project();
  }

  /** The strongest role on a scope page, or null. */
  async roleOn(scope: KnowledgePage): Promise<KnowledgeRole | null> {
    return this.runtime.roleOn(this.principals, scope);
  }

  /** The home scope page of a page the run can read. */
  async scopeOf(page: KnowledgePage): Promise<KnowledgePage> {
    if (page.isScope) return page;
    const scope = await this.storage.getPage({ id: page.scopeId, read: this.read });
    if (!scope) throw new Error(`Knowledge page "${page.id}" has no readable home scope.`);
    return scope;
  }

  async pageRole(scope: KnowledgePage, page: KnowledgePageFacts, unresolved?: Set<string>) {
    if (!this.read.policyVersion) return this.runtime.pageRoleOn(this.principals, scope, page, unresolved);
    if (!this.read.visiblePageIds) return this.roleOn(scope);
    if (!('id' in page) || typeof page.id !== 'string' || this.read.projectionEdges?.[page.id]?.scopeId !== scope.id)
      return null;
    return this.typedPageRoles.get(page.id) ?? null;
  }

  async requirePageRole(scope: KnowledgePage, page: KnowledgePageFacts, min: KnowledgeRole) {
    if (page.type && !knowledgeRoleAtLeast(await this.pageRole(scope, page), min))
      throw new Error('Insufficient access to this page type.');
  }
  async canReadPage(page: KnowledgePage) {
    return canReadKnowledgePage(this, page);
  }

  entries?: Map<string, KnowledgePage>;
  readonly publications: KnowledgePageRoute[][] = [];
  readonly routeDependencies = new Map<string, KnowledgePage>();
  readonly authorizedParents = new WeakMap<KnowledgePage, KnowledgePage[]>();
  get directRead() {
    if (this.read.policyVersion) return this.read;
    const { visiblePageIds, projectionEdges, plainPagesOnly, scopeDiscovery, ...scope } = this.read;
    return scope;
  }
  /** Throws unless the run holds at least `min` on `scope`. */
  async require(scope: KnowledgePage, min: KnowledgeRole, action: string): Promise<void> {
    const role = await this.roleOn(scope);
    if (!knowledgeRoleAtLeast(role, min)) {
      throw new Error(`${action} needs ${min} on "${scope.address}"; this run has ${role ? role : 'no role'} there.`);
    }
  }

  /**
   * The run's role on items of `type` in a sequence whose home scope is `home`: by the type's
   * `itemTypeAccess` rules where the scope lists it (`listed`), else the scope's own role. Null wherever
   * the run's read filter hides the type, so writes never go where reads can't.
   */
  async itemRole(
    home: KnowledgePage,
    type: string | null | undefined,
  ): Promise<{ listed: boolean; role: KnowledgeRole | null }> {
    if (type && home.address) {
      if (knowledgeItemTypeHidden(home, type, this.read)) return { listed: true, role: null };
      const role = await this.runtime.itemTypeRoleOn(this.principals, home, type);
      if (role !== undefined) return { listed: true, role };
    }
    return { listed: false, role: await this.roleOn(home) };
  }

  /**
   * Throws unless the run may write an item of `type` in a sequence whose home scope is `home`:
   * contributor on the scope, or on the type where `itemTypeAccess` lists it. Never names a role on a type
   * the run can't read. `verb` starts the refusal, e.g. "Appending".
   */
  async requireItemWrite(home: KnowledgePage, type: string | null | undefined, verb: string): Promise<void> {
    const { listed, role } = await this.itemRole(home, type);
    if (!listed) return this.require(home, 'contributor', `${verb} an item`);
    if (knowledgeRoleAtLeast(role, 'contributor')) return;
    if (!role) throw new Error(`${verb} a "${type}" item isn't allowed in "${home.address}" for this run.`);
    throw new Error(
      `${verb} a "${type}" item needs contributor on "${type}" items in "${home.address}"; this run has ${role} there.`,
    );
  }

  /**
   * A scope a write names (create home, move destination, note stamp). Unmaterialized scopes are
   * created only when the run's rules already give it at least `min` there, so a model can't spawn
   * scope pages it couldn't write to.
   */
  async targetScope(address: string, min: KnowledgeRole, action: string): Promise<KnowledgePage> {
    const match = this.runtime.compiled.match(address);
    if (!match)
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_UNDECLARED_SCOPE',
        `Knowledge scope "${address}" does not match a declared scope type.`,
      );
    let [scope] = await this.storage.getScopesByAddress([address]);
    if (!scope) {
      const role = knowledgeRoleOn(this.runtime.compiled, this.principals, { address });
      if (!knowledgeRoleAtLeast(role, min)) throw new KnowledgeNotFoundError(address);
      scope = await this.runtime.materializeScope(address, this.principals, this.provenance);
    }
    const role = await this.roleOn(scope);
    if (!role) throw new KnowledgeNotFoundError(address);
    if (!knowledgeRoleAtLeast(role, min)) {
      throw new Error(`${action} needs ${min} on "${address}"; this run has ${role} there.`);
    }
    return scope;
  }

  /**
   * Whether `address` is a held scope that start left for its first write
   * ({@link KnowledgeScopeRuntime.defersOnWrite}), doesn't exist yet, and where the run's rules give it at least
   * `min`: a caller can then create it inside its own write, so a refused write leaves no empty scope.
   */
  async defersScopeToWrite(address: string, min: KnowledgeRole): Promise<boolean> {
    if (!this.writes || !this.principals.includes(address) || !this.runtime.defersOnWrite(address)) return false;
    if ((await this.storage.getScopesByAddress([address])).length) return false;
    return knowledgeRoleAtLeast(knowledgeRoleOn(this.runtime.compiled, this.principals, { address }), min);
  }

  /**
   * The scope addresses `ref` points into by its spelling, as {@link page} reads it: the scope of a
   * `<scope>#<key>` path, a scope address, or held deferred addresses whose canonical name matches. A caller
   * can check a scope against them before a write lookup creates any of them.
   */
  addressesOf(ref: string): string[] {
    if (ref.indexOf('#') > 0) {
      const parsed = parseKnowledgePageRef(ref);
      return parsed ? [parsed.scope] : [];
    }
    if (this.runtime.compiled.match(ref)) return [ref];
    const name = canonicalKnowledgeName(ref);
    return this.principals.filter(
      address => canonicalKnowledgeName(address) === name && this.runtime.defersOnWrite(address),
    );
  }

  /**
   * Resolves a page reference through the run's read view: a page id, a scope address,
   * `<scope>#<key>[/<key>…]` (walked key by key), or an exact name (ambiguous names are refused with candidate ids).
   * A scope that hasn't been created yet is not found, unless `createAt` is given and the run's rules give it at
   * least that role there: model-supplied references never create scope pages on a read. In a write run, a held
   * scope that start left for its first write ({@link KnowledgeScopeRuntime.defersOnWrite}) is created by any
   * reference to it, even without `createAt`, as start would have created it, unless `refusesScope`: the
   * caller refuses scope pages, so naming the scope is refused without creating it, or `createsNothing`: the
   * caller only looks (a link check), so the reference resolves as in a read run.
   */
  async page(
    ref: string,
    createAt?: KnowledgeRole,
    options: { refusesScope?: boolean; createsNothing?: boolean } = {},
  ): Promise<KnowledgePage> {
    const writes = this.writes && !options.createsNothing;
    const byId = await this.storage.getPage({ id: ref, read: this.directRead });
    if (byId && !byId.deletedAt && (await this.canReadPage(byId))) return byId;

    if (ref.indexOf('#') > 0) {
      const parsed = parseKnowledgePageRef(ref);
      const scope = parsed ? await this.#readableScope(parsed.scope, createAt) : undefined;
      const page =
        parsed && scope
          ? await this.storage.getPageByPath({ scopeId: scope.id, path: parsed.path, read: this.read })
          : null;
      if (!page || !(await discoverable(this, page))) throw new KnowledgeNotFoundError(ref);
      return page;
    }

    if (this.runtime.compiled.match(ref)) {
      if (this.runtime.requiresRoute(ref)) {
        const [scope] = await this.storage.getScopesByAddress([ref]);
        if (!scope || !(await discoverable(this, scope))) throw new KnowledgeNotFoundError(ref);
      }
      // A held scope start left for its first write keeps scope precedence for its address: a write run
      // creates it, as start would have, unless the caller refuses scope pages, and a read run finds nothing;
      // none falls back to a page with that name.
      const deferred = this.principals.includes(ref) && this.runtime.defersOnWrite(ref);
      if (options.refusesScope) {
        // Only a deferred scope is left uncreated; any other is resolved exactly as without the intent.
        const scope = await this.#readableScope(ref, deferred ? undefined : createAt);
        if (scope) return scope;
        if (deferred) throw new KnowledgeScopePageRefusedError(ref);
      } else {
        const scope = await this.#readableScope(ref, createAt ?? (deferred && writes ? 'viewer' : undefined));
        if (scope) return scope;
      }
      if (deferred) throw new KnowledgeNotFoundError(ref);
    }
    // A name like a held deferred address (`Thread:t-1`) would match its scope page by name had start created
    // it. A write run creates it first; a read run, or a caller that refuses scope pages, creates nothing, so
    // the address joins the lookup as a candidate, listed last. Either way an ambiguity names the same refs as main, but not always in its order:
    // names list newest first, and the scope may now be newer than a page that took its name earlier.
    const name = canonicalKnowledgeName(ref);
    const variants = this.principals.filter(
      address =>
        !this.runtime.requiresRoute(address) &&
        address !== ref &&
        canonicalKnowledgeName(address) === name &&
        this.runtime.defersOnWrite(address),
    );
    let absent: string[] = [];
    if (writes && !options.refusesScope) for (const address of variants) await this.#readableScope(address, 'viewer');
    else if (variants.length) {
      const existing = new Set((await this.storage.getScopesByAddress(variants)).map(scope => scope.address));
      absent = variants.filter(address => !existing.has(address));
    }

    const named: KnowledgePage[] = [];
    const candidates = await this.storage.findPagesByName({ name: ref, read: this.read, limit: NAME_CANDIDATES });

    for (const page of candidates) if (await discoverable(this, page)) named.push(page);
    if (named.length === 1 && !absent.length) return named[0]!;
    if (named.length + absent.length > 1) {
      const { refs } = await knowledgePageRefs(this.storage, this.read, named, this.authorizedParents);
      throw new KnowledgeAmbiguousNameError(ref, [...named.map(page => refs.get(page.id) ?? page.id), ...absent]);
    }
    // The name would have found only the scope page, which the caller refuses.
    if (absent.length && options.refusesScope) throw new KnowledgeScopePageRefusedError(ref);
    throw new KnowledgeNotFoundError(ref);
  }

  /**
   * {@link page}, but a miss names up to a few readable pages whose name or path matches the ref's last
   * segment, by full ref, so a model that guessed a path can read the right one next. Costs one search on a miss.
   */
  async pageOrCloseMatches(ref: string): Promise<KnowledgePage> {
    try {
      return await this.page(ref);
    } catch (error) {
      if (!(error instanceof KnowledgeNotFoundError)) throw error;
      const hash = ref.indexOf('#');
      const parsed = hash > 0 ? parseKnowledgePageRef(ref) : null;
      const last = parsed ? parsed.path[parsed.path.length - 1]! : ref;
      const query = last.replace(/[-_]+/g, ' ').trim();
      if (!query) throw error;
      const scope = parsed ? (await this.storage.getScopesByAddress([parsed.scope]))[0] : undefined;
      const hits = await this.storage.searchPages({
        query,
        read: this.read,
        ...(scope && (await discoverable(this, scope)) ? { scopeIds: [scope.id] } : {}),
        limit: CLOSE_MATCHES * 2,
      });
      const pages: KnowledgePage[] = [];
      for (const page of new Map(hits.map(hit => [hit.page.id, hit.page])).values()) {
        if (!page.isScope && (await this.canReadPage(page))) pages.push(page);
        if (pages.length === CLOSE_MATCHES) break;
      }
      if (pages.length === 0) throw error;
      const { refs } = await knowledgePageRefs(this.storage, this.read, pages, this.authorizedParents);
      throw new KnowledgeNotFoundError(
        ref,
        pages.map(page => `${refs.get(page.id) ?? page.id} (${page.name})`),
      );
    }
  }

  async #readableScope(address: string, createAt: KnowledgeRole | undefined): Promise<KnowledgePage | null> {
    let [scope] = await this.storage.getScopesByAddress([address]);
    // A write materializes a declared scope, with its template pages, when the run's rules let it write there.
    if (
      !scope &&
      createAt &&
      knowledgeRoleAtLeast(knowledgeRoleOn(this.runtime.compiled, this.principals, { address }), createAt)
    ) {
      scope = await this.runtime.materializeScope(address, this.principals, this.provenance);
    }
    return scope && knowledgeScopeReadable(scope, this.read) ? scope : null;
  }
}

/**
 * The run's principals in canonical form: its resolved run scopes plus its Memory identity. Every one
 * must match a declared scope type.
 * @internal
 */
export function knowledgeRunPrincipals(
  runtime: KnowledgeScopeRuntime,
  context: KnowledgeRunContext | undefined,
): string[] {
  // Identity comes only from the resolved Memory ids below. Core already strips resource:/thread: from
  // the run's scopes; one written there anyway is raw Memory syntax, not a canonical address.
  const raw = withoutIdentityAgentScopes(getRunAgentScopes(context?.requestContext));
  // Memory ids are app-chosen and may contain colons (`slack:U123`), so they're bound encoded rather
  // than parsed back out of a raw `resource:<id>` string.
  const memory: string[] = [];
  if (context?.agent?.resourceId)
    memory.push(knowledgeScopeAddress('resource:$resourceId', { resourceId: context.agent.resourceId }));
  if (context?.agent?.threadId)
    memory.push(knowledgeScopeAddress('thread:$threadId', { threadId: context.agent.threadId }));
  if (raw.length === 0 && memory.length === 0) {
    throw new KnowledgeRunScopesError();
  }
  for (const address of memory) {
    if (!runtime.compiled.match(address)) {
      throw new KnowledgeDeclarationError(
        `Knowledge run scope "${address}" does not match a declared scope type. Declare it in Knowledge \`scopes\` (for Memory's resource:/thread: scopes, spread \`...knowledgeMemoryScopes()\`).`,
      );
    }
  }
  const scopes = knowledgeRunScopes(runtime.compiled, raw);
  const minted = mintKnowledgeAgentScopes(runtime.compiled, scopes, context?.agent);
  return [...new Set([...scopes, ...memory, ...minted])];
}
