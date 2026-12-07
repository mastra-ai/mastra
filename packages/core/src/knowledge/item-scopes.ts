/**
 * Scope `itemScopes`: item types of a sequence guarded by another scope. One resolver gives the read
 * filter a run carries, the guard a write must pass, and what the held-scopes signal shows, so the
 * three can't disagree.
 *
 * @experimental Knowledge APIs are experimental and may change without notice.
 */
import { knowledgeScopeReadable } from '../storage/domains/knowledge/pages';
import type { KnowledgeHiddenItemTypes, KnowledgePage, KnowledgeReadScope } from '../storage/domains/knowledge/pages';
import { knowledgeReadScopeFor } from './access';
import { bindKnowledgePattern, knowledgePatternPrefix, matchKnowledgePattern } from './declarations';
import type { CompiledKnowledgeDeclaration, CompiledKnowledgeScopes, KnowledgeScopePattern } from './declarations';
import { decodeKnowledgeScopeValue } from './scope-address';

type ScopeRead = Exclude<KnowledgeReadScope, 'all'>;
type LookupScopes = (addresses: string[]) => Promise<KnowledgePage[]>;
type Except = NonNullable<KnowledgeHiddenItemTypes['except']>;

/** The guard scope address of item `type` in the scope at `address`, or null when the type isn't mapped there. */
export function knowledgeItemGuard(compiled: CompiledKnowledgeScopes, address: string, type: string): string | null {
  const match = compiled.match(address);
  if (!match) return null;
  const concrete = compiled.concrete.get(address)?.itemScopes.get(type);
  if (concrete) return concrete;
  const pattern = match.compiled.itemScopes.get(type);
  return pattern ? bindKnowledgePattern(pattern, match.params) : null;
}

/** Whether any declaration or concrete address maps an item type. */
function hasItemScopes(compiled: CompiledKnowledgeScopes): boolean {
  for (const declaration of compiled.declarations.values()) if (declaration.itemScopes.size) return true;
  for (const entry of compiled.concrete.values()) if (entry.itemScopes.size) return true;
  return false;
}

/** S-space address for a fully bound declaration (with a template child's `/<name>`), or its prefix when partly bound. */
function scopeTarget(
  declaration: CompiledKnowledgeDeclaration,
  params: Record<string, string>,
): { address: string } | { prefix: string } | null {
  const own = declaration.child ? declaration.child.parent.pattern : declaration.pattern;
  if (own.params.every(param => params[param] !== undefined)) {
    const bound = own.params.length ? bindKnowledgePattern(own, params) : own.type;
    if (bound === null) return null;
    return { address: declaration.child ? `${bound}/${declaration.child.name}` : bound };
  }
  const prefix = knowledgePatternPrefix(own, params);
  return prefix === null ? null : { prefix };
}

/**
 * The S-space params a reader's reach on the guard's declaration fixes for guard `pattern`, or null
 * when the reach can't reach any guard of that shape. `prefix` binds the leading segments it spells.
 */
function guardParamsFromPrefix(pattern: KnowledgeScopePattern, prefix: string): Record<string, string> | null {
  if (!prefix.startsWith(`${pattern.type}:`)) return null;
  const fixed = prefix
    .slice(pattern.type.length + 1)
    .split(':')
    .slice(0, -1);
  const params: Record<string, string> = {};
  for (const [i, value] of fixed.entries()) {
    const segment = pattern.segments[i];
    if (!segment) return null;
    if ('literal' in segment) {
      if (segment.literal !== value) return null;
    } else {
      const decoded = value ? decodeKnowledgeScopeValue(value) : null;
      if (decoded === null) return null;
      params[segment.param] = decoded;
    }
  }
  return params;
}

/**
 * The item types `read` must hide for a run holding `principals`. A mapped type is hidden in every
 * home scope except those whose guard the run reads and that is materialized and live; a guard the
 * run reaches only through `belongsTo` hides (fails closed). A `sensitive` type no scope maps is
 * hidden except where the run is an owner of the home scope.
 */
export async function knowledgeHiddenItemTypes(
  compiled: CompiledKnowledgeScopes,
  principals: readonly string[],
  read: ScopeRead,
  sensitiveTypes: readonly string[],
  lookupScopes: LookupScopes,
  isCurrent: (scope: KnowledgePage) => boolean,
): Promise<KnowledgeHiddenItemTypes[]> {
  if (!sensitiveTypes.length && !hasItemScopes(compiled)) return [];

  // Guard pattern reach → candidate S-space targets with the guard address each one needs live.
  const readByDeclaration = new Map<string, { addresses: string[]; prefixes: string[] }>();
  const entryFor = (key: string) => {
    let entry = readByDeclaration.get(key);
    if (!entry) readByDeclaration.set(key, (entry = { addresses: [], prefixes: [] }));
    return entry;
  };
  for (const address of read.addresses) {
    const match = compiled.match(address);
    if (match) entryFor(match.declaration).addresses.push(address);
  }
  for (const { declaration, prefix } of read.prefixes) entryFor(declaration).prefixes.push(prefix);

  const pending: Array<{
    entry: KnowledgeHiddenItemTypes;
    guard?: string;
    target?: { address: string } | { prefix: string };
  }> = [];
  const hidden: KnowledgeHiddenItemTypes[] = [];
  for (const declaration of compiled.declarations.values()) {
    for (const [type, guard] of declaration.itemScopes) {
      const entry: KnowledgeHiddenItemTypes = {
        declaration: declaration.key,
        types: [type],
        except: { addresses: [], prefixes: [], parentIds: [] },
      };
      hidden.push(entry);
      const guardDeclaration = compiled.match(bindKnowledgePattern(guard, sampleParams(guard))!)?.declaration;
      const reach = guardDeclaration ? readByDeclaration.get(guardDeclaration) : undefined;
      for (const address of reach?.addresses ?? []) {
        const params = matchKnowledgePattern(guard, address);
        if (params) pending.push({ entry, guard: address, target: scopeTarget(declaration, params) ?? undefined });
      }
      for (const prefix of reach?.prefixes ?? []) {
        const params = guardParamsFromPrefix(guard, prefix);
        // A reach that leaves some guard params free can't name one guard to check live: fails closed
        // (the type hides; run.itemTypeAccess refuses writes the same way).
        if (!params || !guard.params.every(param => params[param] !== undefined)) continue;
        const address = bindKnowledgePattern(guard, params);
        if (address) pending.push({ entry, guard: address, target: scopeTarget(declaration, params) ?? undefined });
      }
    }
  }

  for (const [address, entry] of compiled.concrete) {
    const match = compiled.match(address);
    if (!match) continue;
    for (const [type, guard] of entry.itemScopes) {
      const only: KnowledgeHiddenItemTypes = { declaration: match.declaration, types: [type], only: [address] };
      pending.push({ entry: only, guard });
    }
  }

  // Sensitive types: hidden where no scope maps them, except where the run is owner.
  if (sensitiveTypes.length) {
    const owner = await knowledgeReadScopeFor(compiled, principals, lookupScopes, 'owner');
    for (const declaration of compiled.declarations.values()) {
      const types = sensitiveTypes.filter(type => !declaration.itemScopes.has(type));
      if (!types.length) continue;
      const except: Except = {
        addresses: owner.addresses.filter(address => compiled.match(address)?.declaration === declaration.key),
        prefixes: owner.prefixes.filter(entry => entry.declaration === declaration.key).map(entry => entry.prefix),
        parentIds: owner.children.filter(entry => entry.declaration === declaration.key).map(entry => entry.parentId),
      };
      // A concrete address that maps a sensitive type takes it out of the sensitive rule.
      const byConcrete = new Map<string, string[]>();
      for (const [address, entry] of compiled.concrete) {
        if (compiled.match(address)?.declaration !== declaration.key) continue;
        for (const type of entry.itemScopes.keys()) {
          if (types.includes(type)) byConcrete.set(type, [...(byConcrete.get(type) ?? []), address]);
        }
      }
      const plain = types.filter(type => !byConcrete.has(type));
      if (plain.length) hidden.push({ declaration: declaration.key, types: plain, except });
      for (const [type, addresses] of byConcrete) {
        hidden.push({
          declaration: declaration.key,
          types: [type],
          except: { ...except, addresses: [...except.addresses, ...addresses] },
        });
      }
    }
  }

  if (pending.length) {
    const guards = [...new Set(pending.flatMap(item => (item.guard ? [item.guard] : [])))];
    const live = new Map<string, KnowledgePage>();
    for (const scope of await lookupScopes(guards)) {
      if (!scope.deletedAt && isCurrent(scope)) live.set(scope.address!, scope);
    }
    for (const item of pending) {
      const guardScope = item.guard ? live.get(item.guard) : undefined;
      if (item.entry.only) {
        // A concrete mapping: hidden unless the run reads that live guard.
        if (!guardScope || !knowledgeScopeReadable(guardScope, read)) hidden.push(item.entry);
        continue;
      }
      if (!guardScope || !item.target) continue;
      if ('address' in item.target) item.entry.except!.addresses.push(item.target.address);
      else item.entry.except!.prefixes.push(item.target.prefix);
    }
  }
  return hidden.map(dedupe);
}

function sampleParams(pattern: KnowledgeScopePattern): Record<string, string> {
  return Object.fromEntries(pattern.params.map((param, i) => [param, `p${i}`]));
}

function dedupe(entry: KnowledgeHiddenItemTypes): KnowledgeHiddenItemTypes {
  if (!entry.except) return entry;
  return {
    ...entry,
    except: {
      addresses: [...new Set(entry.except.addresses)],
      prefixes: [...new Set(entry.except.prefixes)],
      parentIds: [...new Set(entry.except.parentIds)],
    },
  };
}

/** Every item type mapped in the scope at `address`: concrete entries over its pattern's. */
export function knowledgeItemGuards(compiled: CompiledKnowledgeScopes, address: string): Map<string, string> {
  const guards = new Map<string, string>();
  const match = compiled.match(address);
  if (!match) return guards;
  for (const [type, pattern] of match.compiled.itemScopes) {
    const bound = bindKnowledgePattern(pattern, match.params);
    if (bound) guards.set(type, bound);
  }
  for (const [type, guard] of compiled.concrete.get(address)?.itemScopes ?? []) guards.set(type, guard);
  return guards;
}
