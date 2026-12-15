/**
 * Scope `itemTypeAccess`: access to sequence items by item type. One resolver gives the read filter a run
 * carries, the role a write must pass, and what the held-scopes signal shows, so the three can't
 * disagree.
 *
 * Reading or writing any item needs read on the sequence page's scope first (the store's scope read
 * does that); a type's rules then decide the role on its items there. With `inheritAccess` (the
 * default) a type starts from the scope's rules, and a type rule replaces the scope's rule for the
 * same principal; without it the type starts empty. A `sensitive` type no scope lists is reached
 * only by owners of the scope.
 *
 * @experimental Knowledge APIs are experimental and may change without notice.
 */
import type { KnowledgeHiddenItemTypes, KnowledgeReadScope } from '../storage/domains/knowledge/pages';
import { knowledgeReach } from './access';
import type { KnowledgeRuleSource, KnowledgeScopeLookup, KnowledgeScopeRules } from './access';
import type { CompiledKnowledgeItemType, CompiledKnowledgeRule, CompiledKnowledgeScopes } from './declarations';
import { bindKnowledgePattern } from './declarations';

type ScopeRead = Exclude<KnowledgeReadScope, 'all'>;

/** Who a rule names at a scope with `params`: its principal bound there, else its pattern, or `self`. */
const principalAt = (rule: CompiledKnowledgeRule, params: Record<string, string>) =>
  rule.principal ? (bindKnowledgePattern(rule.principal, params) ?? rule.principal.key) : 'self';

/**
 * The scope rules a type keeps: all but those for principals its own rules name, or none when sealed.
 * At an address (`params`), a pattern and a literal naming the same principal there match.
 */
function inherited(
  base: CompiledKnowledgeRule[],
  type: CompiledKnowledgeItemType,
  params: Record<string, string> = {},
): CompiledKnowledgeRule[] {
  if (!type.inheritAccess) return [];
  const named = new Set(type.rules.map(rule => principalAt(rule, params)));
  return base.filter(rule => !named.has(principalAt(rule, params)));
}

const ownersOnly = (rules: CompiledKnowledgeRule[]) => rules.filter(rule => rule.role === 'owner');

/**
 * The rules that decide the role on items of `type` in the scope at `address`, or null when the
 * type isn't listed there and isn't `sensitive` (the scope's own rules apply).
 */
export function knowledgeTypeRules(
  compiled: CompiledKnowledgeScopes,
  address: string,
  type: string,
  sensitiveTypes: readonly string[],
  field: 'itemTypeAccess' | 'pageTypeAccess' = 'itemTypeAccess',
): KnowledgeScopeRules | null {
  const match = compiled.match(address);
  if (!match) return null;
  const listed = match.compiled[field].get(type);
  if (listed) {
    return {
      rules: [...inherited(match.compiled.rules, listed, match.params), ...listed.rules],
      concreteRules: inherited(match.concreteRules, listed, match.params),
    };
  }
  const added = compiled.concrete.get(address)?.[field].get(type);
  if (added) {
    return {
      rules: inherited(match.compiled.rules, added, match.params),
      concreteRules: [...inherited(match.concreteRules, added, match.params), ...added.rules],
    };
  }
  if (sensitiveTypes.includes(type)) {
    return { rules: ownersOnly(match.compiled.rules), concreteRules: ownersOnly(match.concreteRules) };
  }
  return null;
}

/** Every item type listed for the scope at `address`: its pattern's and those its address adds. */
export function knowledgeListedItemTypes(compiled: CompiledKnowledgeScopes, address: string): string[] {
  const match = compiled.match(address);
  if (!match) return [];
  return [...match.compiled.itemTypeAccess.keys(), ...(compiled.concrete.get(address)?.itemTypeAccess.keys() ?? [])];
}

function except(reach: ScopeRead): NonNullable<KnowledgeHiddenItemTypes['except']> {
  return {
    addresses: [...new Set(reach.addresses)],
    prefixes: [...new Set(reach.prefixes.map(entry => entry.prefix))],
    parentIds: [...new Set(reach.children.map(entry => entry.parentId))],
  };
}

/**
 * The item types `read` must hide for a run holding `principals`: for every listed (or unlisted
 * `sensitive`) type, hidden in every scope of its declaration except those its rules give the run
 * a role on. The store applies this after the scope read, so a type's rules never open a page the
 * run can't read.
 */
export async function knowledgeHiddenItemTypes(
  compiled: CompiledKnowledgeScopes,
  principals: readonly string[],
  sensitiveTypes: readonly string[],
  lookupScopes: KnowledgeScopeLookup,
): Promise<KnowledgeHiddenItemTypes[]> {
  const hidden: KnowledgeHiddenItemTypes[] = [];
  // Every type of a declaration can reach the same belongsTo parents: look each one up once.
  const found = new Map<string, { id: string; address?: string } | null>();
  const lookupOnce: KnowledgeScopeLookup = async addresses => {
    const missing = addresses.filter(address => !found.has(address));
    if (missing.length) {
      for (const address of missing) found.set(address, null);
      for (const scope of await lookupScopes(missing)) if (scope.address) found.set(scope.address, scope);
    }
    return addresses.flatMap(address => found.get(address) ?? []);
  };
  // Item filters narrow the already-authorized scope read; scope denials cannot bind an item-only prefix.
  const reach = (sources: KnowledgeRuleSource[]) =>
    knowledgeReach(compiled, principals, sources, lookupOnce, 'viewer', false);

  for (const declaration of compiled.declarations.values()) {
    const concrete = [...compiled.concrete].filter(
      ([address]) => address !== declaration.key && compiled.match(address)?.compiled === declaration,
    );

    for (const [type, entry] of declaration.itemTypeAccess) {
      const sources: KnowledgeRuleSource[] = [
        { declaration, rules: [...inherited(declaration.rules, entry), ...entry.rules] },
        ...concrete.map(([address, extra]) => ({
          declaration,
          rules: inherited(extra.rules, entry, compiled.match(address)!.params),
          address,
        })),
      ];
      hidden.push({ declaration: declaration.key, types: [type], except: except(await reach(sources)) });
    }

    // Types a concrete address adds: decided at that address alone. The declaration's rules reach it
    // as they reach any scope of it (belongsTo included); `only` keeps the decision to the address.
    for (const [address, extra] of concrete) {
      const { params } = compiled.match(address)!;
      for (const [type, entry] of extra.itemTypeAccess) {
        const visible = await reach([
          { declaration, rules: inherited(declaration.rules, entry, params) },
          { declaration, rules: [...inherited(extra.rules, entry, params), ...entry.rules], address },
        ]);
        hidden.push({ declaration: declaration.key, types: [type], only: [address], except: except(visible) });
      }
    }

    const sensitive = sensitiveTypes.filter(type => !declaration.itemTypeAccess.has(type));
    if (!sensitive.length) continue;
    const owners = except(
      await reach([
        { declaration, rules: ownersOnly(declaration.rules) },
        ...concrete.map(([address, extra]) => ({ declaration, rules: ownersOnly(extra.rules), address })),
      ]),
    );
    // A concrete address that lists a sensitive type decides it there with that entry.
    for (const type of sensitive) {
      const listedAt = concrete.filter(([, extra]) => extra.itemTypeAccess.has(type)).map(([address]) => address);
      hidden.push({
        declaration: declaration.key,
        types: [type],
        except: listedAt.length ? { ...owners, addresses: [...owners.addresses, ...listedAt] } : owners,
      });
    }
  }
  return hidden;
}
