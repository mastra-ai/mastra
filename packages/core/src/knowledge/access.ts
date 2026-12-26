/**
 * One-hop Knowledge access: from the scopes a caller holds (its principals) to the scopes it can read
 * and the role it has on a given scope. A held scope reaches every scope whose declared rules name
 * it; scopes reached that way never act as principals themselves, so access never chains.
 *
 * @experimental Knowledge APIs are experimental and may change without notice.
 */
import type { KnowledgeReadScope } from '../storage/domains/knowledge/pages';
import {
  bindKnowledgePattern,
  knowledgePatternPrefix,
  knowledgeRoleAtLeast,
  matchKnowledgePattern,
  strongerKnowledgeRole,
} from './declarations';
import type {
  CompiledKnowledgeDeclaration,
  CompiledKnowledgeDenial,
  CompiledKnowledgeRule,
  CompiledKnowledgeScopes,
  KnowledgeRole,
} from './declarations';
import { encodeKnowledgeScopeValue } from './scope-address';

/**
 * A run reached more than one key of an `exclusive` group, e.g. two clients or two agent ids. Refused
 * before any page is read. Servers map it to 403.
 *
 * @experimental
 */
export class KnowledgeExclusiveScopeError extends Error {
  constructor(
    message: string,
    /** The group's params, e.g. `['agentId']`. */
    readonly group: string[],
    /** Up to five of the conflicting scope addresses. */
    readonly addresses: string[],
  ) {
    super(message);
    this.name = 'KnowledgeExclusiveScopeError';
  }
}

/** A `none` rule hiding a scope from a held principal. @experimental */
export interface KnowledgeAccessDenial {
  /** The held principal the rule matches, e.g. `audience:acme:public`. */
  principal: string;
  /** The rule's principal as declared, e.g. `audience:$orgId:public`. */
  rule: string;
  /** The declaration key or concrete address the rule is declared on (the parent's, for an inherited rule). */
  declaredOn: string;
}

/**
 * The held principals each denial matches for a scope with `params` (and, through `belongsTo`,
 * `parentParams`). A denial param the caller can't supply counts as matching, so it fails closed.
 */
function denialsFor(
  denials: readonly CompiledKnowledgeDenial[],
  principals: readonly string[],
  params: Record<string, string>,
  parentParams: Record<string, string> | null | undefined,
): KnowledgeAccessDenial[] {
  const found: KnowledgeAccessDenial[] = [];
  for (const denial of denials) {
    for (const principal of principals) {
      const bound = matchKnowledgePattern(denial.principal, principal);
      if (!bound) continue;
      const fits =
        denial.bound.every(param => params[param] === undefined || params[param] === bound[param]) &&
        denial.parentBound.every(param => parentParams === undefined || parentParams?.[param] === bound[param]);
      if (fits) found.push({ principal, rule: denial.principal.key, declaredOn: denial.declaredOn });
    }
  }
  return found;
}

/** Whether `principals` are denied the scope at `address` (a full address, so concrete denials apply). */
function addressDenied(compiled: CompiledKnowledgeScopes, principals: readonly string[], address: string): boolean {
  const match = compiled.match(address);
  if (!match) return false;
  return (
    denialsFor([...match.compiled.denials, ...match.concreteDenials], principals, match.params, undefined).length > 0
  );
}

/** Looks up materialized scope pages by address, e.g. `storage.getScopesByAddress`. */
export type KnowledgeScopeLookup = (addresses: string[]) => Promise<Array<{ id: string; address?: string }>>;

/** A declaration's address with params bound, including the `/<name>` of a template child. */
function bindDeclaration(compiled: CompiledKnowledgeDeclaration, params: Record<string, string>): string | null {
  if (compiled.child) {
    const parent = bindDeclaration(compiled.child.parent, params);
    return parent === null ? null : `${parent}/${compiled.child.name}`;
  }
  return compiled.pattern.params.length ? bindKnowledgePattern(compiled.pattern, params) : compiled.key;
}

/** Every declaration's rules, plus the extra rules of concrete addresses of declared types. */
function* ruleSources(compiled: CompiledKnowledgeScopes): Generator<KnowledgeRuleSource> {
  for (const declaration of compiled.declarations.values()) yield { declaration, rules: declaration.rules };
  for (const [address, entry] of compiled.concrete) {
    const match = compiled.match(address);
    if (match && match.compiled.key !== address) yield { declaration: match.compiled, rules: entry.rules, address };
  }
}

interface KnowledgeReach {
  addresses: Set<string>;
  prefixes: Map<string, { declaration: string; prefix: string; params: Record<string, string> }>;
  parents: Map<string, Set<string>>;
}

/** What `sources` give `principals` at least `minRole` on without reading storage, `none` rules applied: whole grants drop out. */
function heldReach(
  compiled: CompiledKnowledgeScopes,
  principals: readonly string[],
  sources: Iterable<KnowledgeRuleSource> = ruleSources(compiled),
  minRole: KnowledgeRole = 'viewer',
  applyScopeDenials = true,
): KnowledgeReach {
  const held = [...new Set(principals)];
  const sourceList = [...sources];
  const reach: KnowledgeReach = { addresses: new Set(), prefixes: new Map(), parents: new Map() };
  const addAddress = (address: string | null) => {
    if (address !== null && (!applyScopeDenials || !addressDenied(compiled, held, address)))
      reach.addresses.add(address);
  };
  for (const principal of held) {
    const heldMatch = compiled.match(principal);
    for (const { declaration, rules, address } of sourceList) {
      for (const rule of rules) {
        if (!knowledgeRoleAtLeast(rule.role, minRole)) continue;
        if (rule.reach.kind === 'self') {
          if (heldMatch && heldMatch.compiled === declaration && (!address || address === principal))
            addAddress(principal);
          continue;
        }
        const params = matchKnowledgePattern(rule.principal!, principal);
        if (!params) continue;
        if (address) {
          if (bindKnowledgePattern(rule.principal!, compiled.match(address)!.params) === principal) addAddress(address);
          continue;
        }
        if (rule.reach.kind === 'exact') {
          addAddress(bindDeclaration(declaration, params));
        } else if (rule.reach.kind === 'prefix') {
          // Startup checks keep concrete `none` rules off declarations with prefix grants, and make every
          // `none` rule bind only params this grant binds, so the declaration's denials decide the whole prefix.
          if (applyScopeDenials && denialsFor(declaration.denials, held, params, undefined).length) continue;
          const prefix = knowledgePatternPrefix(declaration.pattern, params);
          if (prefix !== null) {
            reach.prefixes.set(`${declaration.key}\n${prefix}`, { declaration: declaration.key, prefix, params });
          }
        } else {
          if (applyScopeDenials && denialsFor(declaration.denials, held, {}, params).length) continue;
          const parent = bindKnowledgePattern(declaration.belongsTo!, params);
          if (parent === null) continue;
          if (!reach.parents.has(parent)) reach.parents.set(parent, new Set());
          reach.parents.get(parent)!.add(declaration.key);
        }
      }
    }
  }
  return reach;
}

/**
 * Throws {@link KnowledgeExclusiveScopeError} when `principals` hold or reach more than one key of an
 * `exclusive` group. Reads no storage: `belongsTo` grants never reach exclusive declarations (startup
 * refuses them), so held principals, addresses and prefixes are the whole reach that counts.
 */
export function assertKnowledgeExclusive(compiled: CompiledKnowledgeScopes, principals: readonly string[]): void {
  const reach = heldReach(compiled, principals);
  const keys = new Map<string, { label: string; params: string[]; byKey: Map<string, string> }>();
  const count = (declaration: CompiledKnowledgeDeclaration, params: Record<string, string>, address: string) => {
    for (const group of declaration.exclusive) {
      const values = group.params.map(param => params[param]);
      if (values.some(value => value === undefined)) continue;
      const entry = keys.get(group.id) ?? { label: group.label, params: group.params, byKey: new Map() };
      keys.set(group.id, entry);
      const key = JSON.stringify(values);
      if (!entry.byKey.has(key)) entry.byKey.set(key, address);
    }
  };
  for (const address of new Set([...principals, ...reach.addresses])) {
    const match = compiled.match(address);
    if (match) count(match.compiled, match.params, address);
  }
  for (const prefix of reach.prefixes.values()) {
    count(compiled.declarations.get(prefix.declaration)!, prefix.params, `${prefix.prefix}*`);
  }
  for (const entry of keys.values()) {
    if (entry.byKey.size < 2) continue;
    const addresses = [...entry.byKey.values()].slice(0, 5);
    throw new KnowledgeExclusiveScopeError(
      `Knowledge run reaches more than one "${entry.label}" (${addresses.join(', ')}); scopes in an exclusive group must stay apart. Run with one of them.`,
      entry.params,
      addresses,
    );
  }
}

/**
 * The scopes a caller holding `principals` can read: every scope a declared rule gives one of them a
 * role on. Undeclared principals add nothing, and no principals read nothing (never `'all'`).
 * `lookupScopes` resolves `belongsTo` parents to page ids; parents not materialized yet reach nothing.
 *
 * @experimental
 */
export async function knowledgeReadScopeFor(
  compiled: CompiledKnowledgeScopes,
  principals: readonly string[],
  lookupScopes: KnowledgeScopeLookup,
  minRole: KnowledgeRole = 'viewer',
): Promise<Exclude<KnowledgeReadScope, 'all'>> {
  return knowledgeReach(compiled, principals, [...ruleSources(compiled)], lookupScopes, minRole);
}

/** A set of rules on one declaration, or on one concrete address of it. */
export interface KnowledgeRuleSource {
  declaration: CompiledKnowledgeDeclaration;
  rules: CompiledKnowledgeRule[];
  /** Set when the rules apply to this one address only. */
  address?: string;
}

/** The scopes `sources` give one of `principals` at least `minRole` on, as a read scope. */
export async function knowledgeReach(
  compiled: CompiledKnowledgeScopes,
  principals: readonly string[],
  sources: KnowledgeRuleSource[],
  lookupScopes: KnowledgeScopeLookup,
  minRole: KnowledgeRole = 'viewer',
  applyScopeDenials = true,
): Promise<Exclude<KnowledgeReadScope, 'all'>> {
  const addresses = new Set<string>();
  const prefixes = new Map<string, { declaration: string; prefix: string }>();
  const parents = new Map<string, Set<string>>();

  const reach = heldReach(compiled, principals, sources, minRole, applyScopeDenials);
  for (const address of reach.addresses) addresses.add(address);
  for (const [key, prefix] of reach.prefixes)
    prefixes.set(key, { declaration: prefix.declaration, prefix: prefix.prefix });
  for (const [parent, declarations] of reach.parents) parents.set(parent, declarations);

  const children: Array<{ declaration: string; parentId: string }> = [];
  if (parents.size) {
    for (const scope of await lookupScopes([...parents.keys()])) {
      for (const declaration of parents.get(scope.address!) ?? []) children.push({ declaration, parentId: scope.id });
    }
  }
  return { addresses: [...addresses], prefixes: [...prefixes.values()], children };
}

/**
 * Rules to use in place of a scope's own: its declaration's and its concrete address's. Item type
 * access passes the rules of one type here.
 */
export interface KnowledgeScopeRules {
  rules: CompiledKnowledgeRule[];
  concreteRules: CompiledKnowledgeRule[];
}

/** One rule giving a held principal a role on a scope. @experimental */
export interface KnowledgeAccessGrant {
  /** The held principal the rule names (the scope itself for `self`). */
  principal: string;
  role: KnowledgeRole;
  /** The declaration key, or the concrete address whose own rules gave it. */
  rule: string;
  /** How the rule binds: the scope itself, its params, or its `belongsTo` parent. */
  via: 'self' | 'rule' | 'belongsTo';
}

function parentParamsFor(declaration: CompiledKnowledgeDeclaration, parentAddress?: string | null) {
  if (parentAddress === null) return null;
  const belongsTo = (declaration.child?.parent ?? declaration).belongsTo;
  return belongsTo && parentAddress ? (matchKnowledgePattern(belongsTo, parentAddress) ?? undefined) : undefined;
}

/**
 * Every rule that gives one of `principals` (or, with `'any'`, any principal) a role on one scope.
 * `parentAddress` is the address of the owner scope's tree parent (the owner itself for a non-template scope), needed for rules that bind through
 * `belongsTo`.
 *
 * @experimental
 */
export function knowledgeAccessGrants(
  compiled: CompiledKnowledgeScopes,
  principals: readonly string[] | 'any',
  scope: { address: string; parentAddress?: string | null },
  rules?: KnowledgeScopeRules,
): KnowledgeAccessGrant[] {
  const match = compiled.match(scope.address);
  if (!match) return [];
  const held = principals === 'any' ? null : new Set(principals);
  const belongsToParams = parentParamsFor(match.compiled, scope.parentAddress);

  if (held && knowledgeAccessDenials(compiled, [...held], scope).length) return [];
  const grants: KnowledgeAccessGrant[] = [];
  const sources = [
    { rules: rules?.rules ?? match.compiled.rules, label: match.compiled.key },
    { rules: rules?.concreteRules ?? match.concreteRules, label: scope.address },
  ];
  for (const { rules, label } of sources) {
    for (const rule of rules) {
      let principal: string | null;
      let via: KnowledgeAccessGrant['via'];
      if (rule.reach.kind === 'self') {
        principal = scope.address;
        via = 'self';
      } else if (rule.reach.kind === 'belongsTo') {
        principal = belongsToParams ? bindKnowledgePattern(rule.principal!, belongsToParams) : null;
        via = 'belongsTo';
      } else {
        principal = bindKnowledgePattern(rule.principal!, match.params);
        via = 'rule';
      }
      if (principal !== null && (!held || held.has(principal)))
        grants.push({ principal, role: rule.role, rule: label, via });
    }
  }
  return grants;
}

/**
 * The `none` rules that hide one scope from `principals`. A denied scope gets no role, whatever grants
 * it. `parentAddress` is the address of the owner scope's tree parent (the owner itself for a non-template scope), needed for rules that bind
 * through `belongsTo`.
 *
 * @experimental
 */
export function knowledgeAccessDenials(
  compiled: CompiledKnowledgeScopes,
  principals: readonly string[],
  scope: { address: string; parentAddress?: string | null },
): KnowledgeAccessDenial[] {
  const match = compiled.match(scope.address);
  if (!match) return [];
  const parentParams = parentParamsFor(match.compiled, scope.parentAddress);
  return denialsFor([...match.compiled.denials, ...match.concreteDenials], principals, match.params, parentParams);
}

/** One declared `none` principal on a scope. See `Knowledge.scopeDenials`. @experimental */
export interface KnowledgeScopeDenial {
  /** Bound for this scope's params; a wildcard param stays as `$name`, e.g. `agent:$agentId`. */
  principal: string;
  /** The declaration key or concrete address the rule sits on: this scope's own, or its parent's for an inherited denial on a child. */
  declaredOn: string;
}

/**
 * The declared `none` principals on one scope, bound for its params where they can be. `parentAddress`
 * is the address of the owner scope's tree parent (the owner itself for a non-template scope), for rules that bind through `belongsTo`.
 *
 * @experimental
 */
export function knowledgeScopeDenials(
  compiled: CompiledKnowledgeScopes,
  scope: { address: string; parentAddress?: string | null },
): KnowledgeScopeDenial[] {
  const match = compiled.match(scope.address);
  if (!match) return [];
  const parentParams = parentParamsFor(match.compiled, scope.parentAddress);
  const seen = new Set<string>();
  const found: KnowledgeScopeDenial[] = [];
  for (const denial of [...match.compiled.denials, ...match.concreteDenials]) {
    const values = denial.principal.segments.map(segment => {
      if ('literal' in segment) return segment.literal;
      const value = denial.bound.includes(segment.param)
        ? match.params[segment.param]
        : denial.parentBound.includes(segment.param)
          ? parentParams?.[segment.param]
          : undefined;
      return value ? encodeKnowledgeScopeValue(value) : `$${segment.param}`;
    });
    const principal = `${denial.principal.type}:${values.join(':')}`;
    const key = `${principal}\n${denial.declaredOn}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ principal, declaredOn: denial.declaredOn });
  }
  return found;
}

/**
 * The strongest role `principals` give on one scope, or null. `parentAddress` is the address of the
 * owner scope's tree parent (the owner itself for a non-template scope), needed for rules that bind through `belongsTo`.
 *
 * @experimental
 */
export function knowledgeRoleOn(
  compiled: CompiledKnowledgeScopes,
  principals: readonly string[],
  scope: { address: string; parentAddress?: string | null },
  rules?: KnowledgeScopeRules,
  ceiling?: KnowledgeRole,
): KnowledgeRole | null {
  let role: KnowledgeRole | null = null;
  for (const grant of knowledgeAccessGrants(compiled, principals, scope, rules))
    role = strongerKnowledgeRole(role, grant.role);
  return ceiling && knowledgeRoleAtLeast(role, ceiling) ? ceiling : role;
}
