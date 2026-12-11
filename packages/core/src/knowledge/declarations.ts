/**
 * Knowledge scope declarations: the scope types (patterns such as `team:$orgId:$teamId`) and concrete
 * addresses a Knowledge instance knows, who gets which role on them, where their pages sit in the
 * tree, and which child scopes, pages and pins come with them. Compiled and checked once at
 * construction so typos fail at startup instead of silently granting nothing.
 *
 * @experimental Knowledge APIs are experimental and may change without notice.
 */

import { knowledgePageKeyProblem } from '@internal/core/knowledge-compat';
import { MAX_KNOWLEDGE_PIN_LIST_DEPTH, parseKnowledgePageRef } from '../storage/domains/knowledge/pages';
import { KNOWLEDGE_SEQUENCE_ITEM_TYPE, MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPES } from '../storage/domains/knowledge/schemas';
import { knowledgePageLabelSeparatorProblem } from './page-path';
import { decodeKnowledgeScopeValue, encodeKnowledgeScopeValue } from './scope-address';

/** @experimental */
export type KnowledgeRole = 'viewer' | 'contributor' | 'editor' | 'owner';

/** Roles from weakest to strongest; a role implies every role before it. @experimental */
export const KNOWLEDGE_ROLES: readonly KnowledgeRole[] = ['viewer', 'contributor', 'editor', 'owner'];

/** @experimental */
export function knowledgeRoleAtLeast(role: KnowledgeRole | null | undefined, min: KnowledgeRole): boolean {
  return role != null && KNOWLEDGE_ROLES.indexOf(role) >= KNOWLEDGE_ROLES.indexOf(min);
}

/** @experimental */
export function strongerKnowledgeRole(a: KnowledgeRole | null | undefined, b: KnowledgeRole): KnowledgeRole {
  return a != null && KNOWLEDGE_ROLES.indexOf(a) >= KNOWLEDGE_ROLES.indexOf(b) ? a : b;
}

/**
 * Runs holding `principal` get `role` on the declared scope. `self` is the scope itself; `$params` in
 * the principal are bound from the scope's address, or through its `belongsTo`.
 *
 * @experimental
 */
export interface KnowledgeAccessRule {
  principal: 'self' | (string & {});
  role: KnowledgeRole;
}

/**
 * Access to one item type ({@link KnowledgeScopeDeclaration.itemTypeAccess}).
 *
 * @experimental
 */
export interface KnowledgeItemTypeAccess {
  /**
   * Start from the scope's own rules (default `true`): a rule here replaces the scope's rule for the
   * same principal, and principals not named here keep their scope role. `false` starts empty, so
   * only the principals named here reach items of this type.
   */
  inheritAccess?: boolean;
  /** Rules with the shape of the scope's `access`; `$params` bind the same way. */
  access: KnowledgeAccessRule[];
}

/** @experimental */
export interface KnowledgeScopeDeclaration {
  /** Shown to the model and in UIs. */
  description?: string;
  /** A short name for the scope type in UIs, e.g. `Organization`. Not shown to the model. */
  displayLabel?: string;
  access?: KnowledgeAccessRule[];
  /** Opts this agent pattern into binding identities from the running Agent. */
  mint?: 'run-identity';
  /** Tree placement only; grants nothing. A scope pattern, e.g. `org:$orgId`. */
  belongsTo?: string;
  /** Child scopes created with this scope, at `<address>/<name>`. */
  children?: Array<{
    name: string;
    description?: string;
    displayLabel?: string;
    access?: KnowledgeAccessRule[];
    itemTypeAccess?: Record<string, KnowledgeItemTypeAccess>;
  }>;
  /**
   * Access to sequence items by item type, in sequences whose page lives in this scope, e.g.
   * `{ refund: { access: [{ principal: 'team:$orgId:finance', role: 'contributor' }] } }`. Each type's
   * rules have the shape of `access`. Reading or writing any item still needs read on this scope;
   * a type's rules decide the role on its items from there. Types not listed keep this scope's
   * access. At most 50 entries.
   */
  itemTypeAccess?: Record<string, KnowledgeItemTypeAccess>;
  /** Keyed pages created with this scope; they may nest (`pages` inside a page, same scope). */
  pages?: KnowledgePageTemplate[];
  /**
   * Pinned into the context of every run holding this scope: pages by ref (`<scope>#<key path>`), or
   * listings of the page tree under a scope or page ({@link KnowledgePinnedList}).
   */
  pinnedContext?: Array<string | KnowledgePinnedList>;
  /** Ordering of stored pins delivered through this scope; higher first. Default 0. */
  pinnedContextPriority?: number;
}

/**
 * What `knowledge.scopeDeclaration(key)` returns: a declaration's display fields, without access rules.
 * @experimental
 */
export interface KnowledgeScopeDeclarationInfo {
  key: string;
  description?: string;
  displayLabel?: string;
  belongsTo?: string;
  children: Array<{ key: string; name: string; description?: string; displayLabel?: string }>;
}

/**
 * A pinned listing: the readable pages under `list`, as `knowledge_list` returns them (ref, name and
 * child count each), kept current in the run's pinned context.
 * @experimental
 */
export interface KnowledgePinnedList {
  /** A scope (`docs:$orgId`) or a keyed page under one (`docs:$orgId#guides`). */
  list: string;
  /** Levels below `list` to include, 1 to 3. Default 1. */
  depth?: number;
}

/**
 * A pinnedContext entry as scope pattern and key path (empty for a listing of the scope itself), or
 * null when it isn't one.
 */
export function knowledgePinTarget(
  entry: string | KnowledgePinnedList,
): { scope: string; path: string[]; depth?: number } | null {
  if (typeof entry === 'string') return parseKnowledgePageRef(entry);
  const ref = entry.list;
  if (typeof ref !== 'string' || !ref) return null;
  const depth = entry.depth ?? 1;
  if (!Number.isInteger(depth) || depth < 1 || depth > MAX_KNOWLEDGE_PIN_LIST_DEPTH) return null;
  if (!ref.includes('#')) return { scope: ref, path: [], depth };
  const parsed = parseKnowledgePageRef(ref);
  return parsed && { ...parsed, depth };
}

/**
 * A keyed page created with its scope. `key` is unique among its siblings and can't contain `/`, `#`
 * or `%`; nested `pages` sit under it, addressed `<scope>#<key>/<child key>`.
 * @experimental
 */
export interface KnowledgePageTemplate {
  key: string;
  name: string;
  description?: string;
  pages?: KnowledgePageTemplate[];
}

/** @experimental */
export type KnowledgeScopeDeclarations = Record<string, KnowledgeScopeDeclaration>;

/** @experimental */
export class KnowledgeDeclarationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KnowledgeDeclarationError';
  }
}

/**
 * Declarations for Memory's identity scopes and a tenant scope: `thread:$threadId` (self owner,
 * placed under the resource), `resource:$resourceId` (self owner, placed under the tenant) and the
 * tenant pattern (default `org:$orgId`, self editor). `org: false` leaves the tenant out; `orgRole:
 * 'contributor'` makes the tenant append-only.
 *
 * @experimental
 */
export function knowledgeMemoryScopes(
  options: { org?: string | false; orgRole?: 'editor' | 'contributor' } = {},
): KnowledgeScopeDeclarations {
  const org = options.org ?? 'org:$orgId';
  const declarations: KnowledgeScopeDeclarations = {
    'thread:$threadId': {
      access: [{ principal: 'self', role: 'owner' }],
      belongsTo: 'resource:$resourceId',
      pinnedContextPriority: 2,
    },
    'resource:$resourceId': {
      access: [{ principal: 'self', role: 'owner' }],
      ...(org ? { belongsTo: org } : {}),
      pinnedContextPriority: 1,
    },
  };
  if (org)
    declarations[org] = {
      access: [{ principal: 'self', role: options.orgRole ?? 'editor' }],
      pinnedContextPriority: 0,
    };
  return declarations;
}

type Segment = { param: string } | { literal: string };

/** A parsed scope pattern or concrete address. */
export interface KnowledgeScopePattern {
  key: string;
  type: string;
  segments: Segment[];
  params: string[];
}

/** How a rule's principal reaches its target scopes. */
export type KnowledgeRuleReach =
  /** The principal is the scope itself. */
  | { kind: 'self' }
  /** The target's params bound from the principal give an exact address (concrete target or every param bound). */
  | { kind: 'exact' }
  /** The principal binds a leading run of the target's params: every target address with that prefix. */
  | { kind: 'prefix' }
  /** The principal binds the target's `belongsTo`: every target scope placed under that scope. */
  | { kind: 'belongsTo' };

export interface CompiledKnowledgeRule {
  /** Null for `self`. */
  principal: KnowledgeScopePattern | null;
  role: KnowledgeRole;
  reach: KnowledgeRuleReach;
}

export interface CompiledKnowledgeDeclaration {
  /** The declaration key, stored on materialized scope pages. */
  key: string;
  pattern: KnowledgeScopePattern;
  declaration: KnowledgeScopeDeclaration;
  rules: CompiledKnowledgeRule[];
  belongsTo?: KnowledgeScopePattern;
  /** Set on template children: the parent declaration and the child's name. */
  child?: { parent: CompiledKnowledgeDeclaration; name: string };
  children: CompiledKnowledgeDeclaration[];
  /** Item type access by type, from `itemTypeAccess`. */
  itemTypeAccess: Map<string, CompiledKnowledgeItemType>;
}

/** One `itemTypeAccess` entry: the type's own rules and whether it starts from the scope's rules. */
export interface CompiledKnowledgeItemType {
  inheritAccess: boolean;
  rules: CompiledKnowledgeRule[];
}

export interface KnowledgeScopeMatch {
  declaration: string;
  compiled: CompiledKnowledgeDeclaration;
  params: Record<string, string>;
  /** Extra rules from a concrete-address declaration of this exact address. */
  concreteRules: CompiledKnowledgeRule[];
  concrete?: KnowledgeScopeDeclaration;
}

export interface CompiledKnowledgeScopes {
  /** Every declaration, including template children, by key. */
  declarations: Map<string, CompiledKnowledgeDeclaration>;
  /** Concrete-address declarations and their compiled rules, by address. */
  concrete: Map<
    string,
    {
      declaration: KnowledgeScopeDeclaration;
      rules: CompiledKnowledgeRule[];
      /** Item types this address adds to its pattern's `itemTypeAccess`. */
      itemTypeAccess: Map<string, CompiledKnowledgeItemType>;
    }
  >;
  match(address: string): KnowledgeScopeMatch | null;
}

const TYPE_PATTERN = /^[a-z][a-z0-9_-]*$/;
const PARAM_PATTERN = /^\$[A-Za-z_][A-Za-z0-9_]*$/;
const CHILD_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

function parsePattern(key: string, what: string): KnowledgeScopePattern {
  const colon = key.indexOf(':');
  const type = colon === -1 ? key : key.slice(0, colon);
  if (colon === -1 || !TYPE_PATTERN.test(type)) {
    throw new KnowledgeDeclarationError(`${what} "${key}" must look like type:value with a lowercase type.`);
  }
  const segments: Segment[] = key
    .slice(colon + 1)
    .split(':')
    .map(part => {
      if (!part || part.includes('/') || part.includes('#')) {
        throw new KnowledgeDeclarationError(
          `${what} "${key}" has an empty or invalid segment; segments can't contain "/" or "#".`,
        );
      }
      if (part.startsWith('$')) {
        if (!PARAM_PATTERN.test(part))
          throw new KnowledgeDeclarationError(`${what} "${key}" has an invalid param ${part}.`);
        return { param: part.slice(1) };
      }
      return { literal: part };
    });
  const params = segments.flatMap(segment => ('param' in segment ? [segment.param] : []));
  if (new Set(params).size !== params.length) {
    throw new KnowledgeDeclarationError(`${what} "${key}" repeats a param.`);
  }
  // Literals are compared as written while param values are decoded, so a `%` in a literal would be
  // ambiguous. Concrete addresses and principals are canonical: `%` there is an escape.
  if (params.length > 0 && segments.some(segment => 'literal' in segment && segment.literal.includes('%'))) {
    throw new KnowledgeDeclarationError(
      `${what} "${key}" has a literal containing "%"; only params take encoded values.`,
    );
  }
  return { key, type, segments, params };
}

/** Binds raw param values from a canonical address; null when it isn't canonical or doesn't fit. */
export function matchKnowledgePattern(pattern: KnowledgeScopePattern, address: string): Record<string, string> | null {
  return matchPattern(pattern, address);
}

function matchPattern(pattern: KnowledgeScopePattern, address: string): Record<string, string> | null {
  const prefix = `${pattern.type}:`;
  if (!address.startsWith(prefix)) return null;
  const parts = address.slice(prefix.length).split(':');
  // One segment per param, never more: a value can't hold a raw colon, so `org:x:viewer` is not an
  // `org:$orgId` address (it would otherwise be `self` there). Colons in ids are encoded as %3A.
  if (parts.length !== pattern.segments.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.segments.length; i++) {
    const segment = pattern.segments[i]!;
    if ('literal' in segment) {
      if (parts[i] !== segment.literal) return null;
      continue;
    }
    const value = parts[i];
    if (!value) return null;
    const decoded = decodeKnowledgeScopeValue(value);
    if (decoded === null) return null;
    params[segment.param] = decoded;
  }
  return params;
}

/**
 * A canonical address from raw param values, the form Knowledge APIs, pins, tools and Agent scopes take.
 * @experimental
 */
export function knowledgeScopeAddress(pattern: string, params: Record<string, string>): string {
  const bound = bindKnowledgePattern(parsePattern(pattern, 'Knowledge scope pattern'), params);
  if (bound === null)
    throw new KnowledgeDeclarationError(`Knowledge scope pattern "${pattern}" needs non-empty values for every param.`);
  return bound;
}

/**
 * Agent scopes are canonical addresses, the form Knowledge stores and `encodeKnowledgeScopeId` builds, so
 * each scope has one spelling: `%` is always an escape and a raw `:`, `/` or `#` inside a value is refused. @internal
 */
export function knowledgeRunScopes(compiled: CompiledKnowledgeScopes, scopes: readonly string[]): string[] {
  return [
    ...new Set(
      scopes.map(scope => {
        for (const declaration of compiled.declarations.values()) {
          if (declaration.child) continue;
          if (matchPattern(declaration.pattern, scope)) return scope;
        }
        throw new KnowledgeDeclarationError(
          `Knowledge run scope "${scope}" does not match a declared scope type. Declare it in Knowledge \`scopes\` (for Memory's resource:/thread: scopes, spread \`...knowledgeMemoryScopes()\`), and encode ids containing ":", "/", "#" or "%" with encodeKnowledgeScopeId.`,
        );
      }),
    ),
  ];
}

/** Encodes raw param values into a pattern; null when a value is missing or empty. */
export function bindKnowledgePattern(pattern: KnowledgeScopePattern, params: Record<string, string>): string | null {
  const values: string[] = [];
  for (const [i, segment] of pattern.segments.entries()) {
    if ('literal' in segment) {
      values.push(segment.literal);
      continue;
    }
    const value = params[segment.param];
    if (value === undefined || value === '') return null;
    values.push(encodeKnowledgeScopeValue(value));
  }
  return `${pattern.type}:${values.join(':')}`;
}

/**
 * The address prefix a partial binding reaches: segments up to the last bound param, ending at a
 * segment boundary. Only valid for a leading run of bound params; reserved characters in raw
 * values (including colons) are encoded so they cannot change tenant or segment boundaries.
 */
export function knowledgePatternPrefix(pattern: KnowledgeScopePattern, params: Record<string, string>): string | null {
  let prefix = `${pattern.type}:`;
  for (const segment of pattern.segments) {
    if ('literal' in segment) {
      prefix += `${segment.literal}:`;
      continue;
    }
    const value = params[segment.param];
    if (value === undefined) break;
    if (value === '') return null;
    prefix += `${encodeKnowledgeScopeValue(value)}:`;
  }
  return prefix;
}

/** Sample address for a pattern, used to check that a principal pattern fits its declared type. */
function sampleAddress(pattern: KnowledgeScopePattern): string {
  return bindKnowledgePattern(pattern, Object.fromEntries(pattern.params.map((param, i) => [param, `p${i}`])))!;
}

function patternsOverlap(a: KnowledgeScopePattern, b: KnowledgeScopePattern): boolean {
  if (a.type !== b.type) return false;
  for (let i = 0; i < Math.min(a.segments.length, b.segments.length); i++) {
    const left = a.segments[i]!;
    const right = b.segments[i]!;
    if ('literal' in left && 'literal' in right && left.literal !== right.literal) return false;
  }
  return a.segments.length === b.segments.length;
}

/**
 * Compiles and checks declarations: disjoint patterns per type, valid keys, every rule principal of a
 * declared type with params the target can bind, and every rule reach indexable (an address prefix
 * or a `belongsTo` parent).
 *
 * @experimental
 */
export function compileKnowledgeScopes(declarations: KnowledgeScopeDeclarations): CompiledKnowledgeScopes {
  const byType = new Map<string, CompiledKnowledgeDeclaration[]>();
  const all = new Map<string, CompiledKnowledgeDeclaration>();
  const concreteEntries: Array<[string, KnowledgeScopeDeclaration]> = [];

  for (const [key, declaration] of Object.entries(declarations)) {
    const pattern = parsePattern(key, 'Knowledge scope key');
    if (declaration.mint !== undefined) {
      if (declaration.mint !== 'run-identity' || pattern.type !== 'agent' || pattern.params.length === 0) {
        throw new KnowledgeDeclarationError(
          `Knowledge scope "${key}" can mint only an agent pattern with mint: 'run-identity'.`,
        );
      }
      for (const param of pattern.params) {
        if (!['agentId', 'orgId', 'resourceId', 'role', 'teamId'].includes(param)) {
          throw new KnowledgeDeclarationError(`Knowledge scope "${key}" cannot mint unknown parameter $${param}.`);
        }
      }
    }
    if (pattern.params.length === 0) {
      concreteEntries.push([key, declaration]);
      continue;
    }
    const existing = byType.get(pattern.type) ?? [];
    const overlap = existing.find(candidate => patternsOverlap(candidate.pattern, pattern));
    if (overlap) {
      throw new KnowledgeDeclarationError(
        `Knowledge scope patterns "${overlap.key}" and "${key}" overlap; patterns of a type must be pairwise disjoint.`,
      );
    }
    const compiled: CompiledKnowledgeDeclaration = {
      key,
      pattern,
      declaration,
      rules: [],
      children: [],
      itemTypeAccess: new Map(),
    };
    byType.set(pattern.type, [...existing, compiled]);
    all.set(key, compiled);
  }

  const concrete = new Map<
    string,
    {
      declaration: KnowledgeScopeDeclaration;
      rules: CompiledKnowledgeRule[];
      itemTypeAccess: Map<string, CompiledKnowledgeItemType>;
    }
  >();
  for (const [address, declaration] of concreteEntries) {
    const pattern = parsePattern(address, 'Knowledge scope key');
    const owner = byType.get(pattern.type)?.find(candidate => matchKnowledgePattern(candidate.pattern, address));
    if (!owner) {
      throw new KnowledgeDeclarationError(
        `Knowledge scope "${address}" doesn't match a declared pattern; declare its pattern first.`,
      );
    }
    const unsupported = (['belongsTo', 'children', 'pages'] as const).filter(field => declaration[field] !== undefined);
    if (unsupported.length) {
      throw new KnowledgeDeclarationError(
        `Knowledge scope "${address}" is an address of "${owner.key}" and can only add displayLabel, description, access, itemTypeAccess, pinnedContext and pinnedContextPriority; declare ${unsupported.join(', ')} on "${owner.key}".`,
      );
    }
    concrete.set(address, { declaration, rules: [], itemTypeAccess: new Map() });
  }

  const checkTemplates = (owner: string, templates: KnowledgePageTemplate[] | undefined, under: string) => {
    const keys = new Set<string>();
    for (const template of templates ?? []) {
      const problem = knowledgePageKeyProblem(template.key) ?? knowledgePageLabelSeparatorProblem('key', template.key);
      if (problem) throw new KnowledgeDeclarationError(`${problem} (page template on "${owner}").`);
      if (keys.has(template.key)) {
        throw new KnowledgeDeclarationError(
          `Knowledge page template key "${template.key}" on "${owner}" is declared twice under ${under}; keys are unique among siblings.`,
        );
      }
      keys.add(template.key);
      checkTemplates(owner, template.pages, `"${template.key}"`);
    }
  };
  for (const compiled of all.values()) checkTemplates(compiled.key, compiled.declaration.pages, 'the scope');

  for (const compiled of [...all.values()]) {
    const names = new Set<string>();
    for (const child of compiled.declaration.children ?? []) {
      if (names.has(child.name)) {
        throw new KnowledgeDeclarationError(
          `Knowledge child scope "${child.name}" of "${compiled.key}" is declared twice.`,
        );
      }
      names.add(child.name);
      if (!CHILD_NAME_PATTERN.test(child.name)) {
        throw new KnowledgeDeclarationError(
          `Knowledge child scope "${child.name}" of "${compiled.key}" must be lowercase letters, digits, - or _.`,
        );
      }
      const key = `${compiled.key}/${child.name}`;
      const childCompiled: CompiledKnowledgeDeclaration = {
        key,
        pattern: compiled.pattern,
        declaration: {
          description: child.description,
          displayLabel: child.displayLabel,
          access: child.access,
          itemTypeAccess: child.itemTypeAccess,
        },
        rules: [],
        child: { parent: compiled, name: child.name },
        children: [],
        itemTypeAccess: new Map(),
      };
      compiled.children.push(childCompiled);
      all.set(key, childCompiled);
    }
  }

  const typedPattern = (key: string, what: string) => parsePattern(key, what);

  const compiledScopes: CompiledKnowledgeScopes = {
    declarations: all,
    concrete,
    match(address) {
      const slash = address.lastIndexOf('/');
      if (slash !== -1) {
        const parent = compiledScopes.match(address.slice(0, slash));
        const child = parent?.compiled.children.find(candidate => candidate.child!.name === address.slice(slash + 1));
        if (parent && child)
          return { declaration: child.key, compiled: child, params: parent.params, concreteRules: [] };
      }
      const colon = address.indexOf(':');
      if (colon === -1) return null;
      const extra = concrete.get(address);
      for (const typed of byType.get(address.slice(0, colon)) ?? []) {
        const params = matchKnowledgePattern(typed.pattern, address);
        if (!params) continue;
        return {
          declaration: typed.key,
          compiled: typed,
          params,
          concreteRules: extra?.rules ?? [],
          ...(extra ? { concrete: extra.declaration } : {}),
        };
      }
      return null;
    },
  };

  const principalPattern = (principal: string, target: string): KnowledgeScopePattern => {
    const pattern = typedPattern(principal, `Knowledge rule principal on "${target}"`);
    if (!compiledScopes.match(sampleAddress(pattern))) {
      throw new KnowledgeDeclarationError(
        `Knowledge rule principal "${principal}" on "${target}" is not a declared scope type; declare it or fix the typo.`,
      );
    }
    return pattern;
  };

  const compileRules = (
    target: string,
    rules: KnowledgeAccessRule[] | undefined,
    targetParams: string[],
    belongsTo: KnowledgeScopePattern | undefined,
    isConcrete: boolean,
  ): CompiledKnowledgeRule[] =>
    (rules ?? []).map(rule => {
      if (!KNOWLEDGE_ROLES.includes(rule.role)) {
        throw new KnowledgeDeclarationError(`Knowledge rule on "${target}" has unknown role "${rule.role}".`);
      }
      if (rule.principal === 'self') return { principal: null, role: rule.role, reach: { kind: 'self' } };
      const principal = principalPattern(rule.principal, target);
      const bound = principal.params;
      const unbindable = bound.filter(param => !targetParams.includes(param) && !belongsTo?.params.includes(param));
      if (unbindable.length) {
        throw new KnowledgeDeclarationError(
          `Knowledge rule principal "${rule.principal}" on "${target}" uses ${unbindable.map(p => `$${p}`).join(', ')}, which "${target}" can't bind from its address or belongsTo.`,
        );
      }
      if (isConcrete || (bound.length === targetParams.length && bound.every(param => targetParams.includes(param)))) {
        return { principal, role: rule.role, reach: { kind: 'exact' } };
      }
      const leading = targetParams.slice(0, bound.length);
      if (bound.every(param => leading.includes(param)))
        return { principal, role: rule.role, reach: { kind: 'prefix' } };
      if (
        belongsTo &&
        belongsTo.params.length === bound.length &&
        bound.every(param => belongsTo.params.includes(param))
      ) {
        return { principal, role: rule.role, reach: { kind: 'belongsTo' } };
      }
      throw new KnowledgeDeclarationError(
        `Knowledge rule principal "${rule.principal}" on "${target}" would reach scopes that aren't an address prefix; reorder "${target}"'s params so the bound ones come first, or bind them through belongsTo.`,
      );
    });

  for (const compiled of all.values()) {
    const parentDeclaration = compiled.child?.parent.declaration ?? compiled.declaration;
    if (!compiled.child && parentDeclaration.belongsTo) {
      const belongsTo = typedPattern(parentDeclaration.belongsTo, `Knowledge belongsTo on "${compiled.key}"`);
      if (!compiledScopes.match(sampleAddress(belongsTo))) {
        throw new KnowledgeDeclarationError(
          `Knowledge belongsTo "${parentDeclaration.belongsTo}" on "${compiled.key}" is not a declared scope type.`,
        );
      }
      compiled.belongsTo = belongsTo;
    }
    compiled.rules = compileRules(
      compiled.key,
      compiled.declaration.access,
      compiled.pattern.params,
      compiled.belongsTo,
      compiled.pattern.params.length === 0,
    );
  }
  for (const [address, entry] of concrete) {
    const match = compiledScopes.match(address)!;
    if (match.compiled.key === address) continue;
    entry.rules = compileRules(address, entry.declaration.access, Object.keys(match.params), undefined, true);
  }

  const checkPins = (owner: string, pins: Array<string | KnowledgePinnedList> | undefined, params: string[]) => {
    for (const entry of pins ?? []) {
      const parsed = knowledgePinTarget(entry);
      const ref = typeof entry === 'string' ? entry : String(entry.list);
      if (!parsed) {
        throw new KnowledgeDeclarationError(
          typeof entry === 'string'
            ? `Knowledge pinnedContext entry "${ref}" on "${owner}" must be "<scope>#<key>[/<key>…]" naming a keyed page, e.g. "policy:$orgId#refund-policy" or "org:$orgId#policies/refund"; keys can't be empty or contain "/", "#" or "%".`
            : `Knowledge pinnedContext listing "${ref}" on "${owner}" must name a scope or "<scope>#<key>[/<key>…]", e.g. { list: "docs:$orgId#guides", depth: 1 }, with depth 1 to ${MAX_KNOWLEDGE_PIN_LIST_DEPTH}; keys can't be empty or contain "/", "#" or "%".`,
        );
      }
      const pattern = typedPattern(parsed.scope, `Knowledge pinnedContext scope on "${owner}"`);
      if (!compiledScopes.match(sampleAddress(pattern))) {
        throw new KnowledgeDeclarationError(
          `Knowledge pinnedContext entry "${ref}" on "${owner}" points at an undeclared scope type; declare it or fix the typo.`,
        );
      }
      const unbound = pattern.params.filter(param => !params.includes(param));
      if (unbound.length) {
        throw new KnowledgeDeclarationError(
          `Knowledge pinnedContext entry "${ref}" on "${owner}" uses ${unbound.map(p => `$${p}`).join(', ')}, which "${owner}" can't bind; pinnedContext params come from the holding scope's address.`,
        );
      }
    }
  };
  for (const compiled of all.values()) {
    if (!compiled.child) checkPins(compiled.key, compiled.declaration.pinnedContext, compiled.pattern.params);
  }

  const checkItemTypeAccess = (
    owner: string,
    itemTypeAccess: unknown,
    compileTypeRules: (target: string, access: KnowledgeAccessRule[]) => CompiledKnowledgeRule[],
  ) => {
    const compiledTypes = new Map<string, CompiledKnowledgeItemType>();
    if (itemTypeAccess === undefined) return compiledTypes;
    if (!itemTypeAccess || typeof itemTypeAccess !== 'object' || Array.isArray(itemTypeAccess)) {
      throw new KnowledgeDeclarationError(
        `Knowledge itemTypeAccess on "${owner}" must map item types to { access, inheritAccess? }.`,
      );
    }
    const entries = Object.entries(itemTypeAccess as Record<string, unknown>);
    if (entries.length > MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPES) {
      throw new KnowledgeDeclarationError(
        `Knowledge itemTypeAccess on "${owner}" list ${entries.length} item types; at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPES}.`,
      );
    }
    for (const [type, entry] of entries) {
      if (!KNOWLEDGE_SEQUENCE_ITEM_TYPE.test(type)) {
        throw new KnowledgeDeclarationError(
          `Knowledge itemTypeAccess key "${type}" on "${owner}" must be an item type key: lowercase letters, digits, "_" or "-", at most 64.`,
        );
      }
      const { access, inheritAccess } = (entry ?? {}) as Partial<KnowledgeItemTypeAccess>;
      if (!entry || typeof entry !== 'object' || !Array.isArray(access)) {
        throw new KnowledgeDeclarationError(
          `Knowledge itemTypeAccess "${type}" on "${owner}" must be { access: [...], inheritAccess? } with access rules like the scope's.`,
        );
      }
      if (inheritAccess !== undefined && typeof inheritAccess !== 'boolean') {
        throw new KnowledgeDeclarationError(
          `Knowledge itemTypeAccess "${type}" on "${owner}" has a non-boolean inheritAccess.`,
        );
      }
      compiledTypes.set(type, {
        inheritAccess: inheritAccess ?? true,
        rules: compileTypeRules(`${owner} itemTypeAccess.${type}`, access),
      });
    }
    return compiledTypes;
  };
  for (const compiled of all.values()) {
    compiled.itemTypeAccess = checkItemTypeAccess(compiled.key, compiled.declaration.itemTypeAccess, (target, access) =>
      compileRules(target, access, compiled.pattern.params, compiled.belongsTo, compiled.pattern.params.length === 0),
    );
  }
  for (const [address, entry] of concrete) {
    const match = compiledScopes.match(address)!;
    if (match.compiled.key === address) continue;
    const added = checkItemTypeAccess(address, entry.declaration.itemTypeAccess, (target, access) =>
      compileRules(target, access, Object.keys(match.params), undefined, true),
    );
    for (const type of added.keys()) {
      if (match.compiled.itemTypeAccess.has(type)) {
        throw new KnowledgeDeclarationError(
          `Knowledge itemTypeAccess "${type}" on "${address}" redefines a type "${match.compiled.key}" already lists; a concrete address may only add types.`,
        );
      }
    }
    entry.itemTypeAccess = added;
  }
  for (const [address, entry] of concrete) {
    checkPins(address, entry.declaration.pinnedContext, Object.keys(compiledScopes.match(address)!.params));
  }
  return compiledScopes;
}
