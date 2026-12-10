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
  CompiledKnowledgeRule,
  CompiledKnowledgeScopes,
  KnowledgeRole,
} from './declarations';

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
): Promise<Exclude<KnowledgeReadScope, 'all'>> {
  const addresses = new Set<string>();
  const prefixes = new Map<string, { declaration: string; prefix: string }>();
  const parents = new Map<string, Set<string>>();

  for (const principal of new Set(principals)) {
    const held = compiled.match(principal);
    for (const { declaration, rules, address } of sources) {
      for (const rule of rules) {
        if (!knowledgeRoleAtLeast(rule.role, minRole)) continue;
        if (rule.reach.kind === 'self') {
          if (held && held.compiled === declaration && (!address || address === principal)) addresses.add(principal);
          continue;
        }
        const params = matchKnowledgePattern(rule.principal!, principal);
        if (!params) continue;
        if (address) {
          if (bindKnowledgePattern(rule.principal!, compiled.match(address)!.params) === principal) {
            addresses.add(address);
          }
          continue;
        }
        if (rule.reach.kind === 'exact') {
          const target = bindDeclaration(declaration, params);
          if (target !== null) addresses.add(target);
        } else if (rule.reach.kind === 'prefix') {
          const prefix = knowledgePatternPrefix(declaration.pattern, params);
          if (prefix !== null) prefixes.set(`${declaration.key}\n${prefix}`, { declaration: declaration.key, prefix });
        } else {
          const parent = bindKnowledgePattern(declaration.belongsTo!, params);
          if (parent === null) continue;
          if (!parents.has(parent)) parents.set(parent, new Set());
          parents.get(parent)!.add(declaration.key);
        }
      }
    }
  }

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

/**
 * Every rule that gives one of `principals` (or, with `'any'`, any principal) a role on one scope.
 * `parentAddress` is the address of the scope page's tree parent, needed for rules that bind through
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
  const belongsToParams =
    match.compiled.belongsTo && scope.parentAddress
      ? matchKnowledgePattern(match.compiled.belongsTo, scope.parentAddress)
      : null;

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
 * The strongest role `principals` give on one scope, or null. `parentAddress` is the address of the
 * scope page's tree parent, needed for rules that bind through `belongsTo`.
 *
 * @experimental
 */
export function knowledgeRoleOn(
  compiled: CompiledKnowledgeScopes,
  principals: readonly string[],
  scope: { address: string; parentAddress?: string | null },
  rules?: KnowledgeScopeRules,
): KnowledgeRole | null {
  let role: KnowledgeRole | null = null;
  for (const grant of knowledgeAccessGrants(compiled, principals, scope, rules))
    role = strongerKnowledgeRole(role, grant.role);
  return role;
}
