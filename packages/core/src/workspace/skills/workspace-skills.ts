/**
 * WorkspaceSkills - Skills implementation.
 *
 * Provides discovery and search operations for skills stored
 * in skills paths. All operations are async.
 */

import { isGlobPattern, resolvePathPattern } from '../glob';
import type { ReaddirEntry } from '../glob';
import type { IndexDocument, SearchResult } from '../search';
import { extractSkillFrontmatter, SKILL_LIMITS, validateSkillMetadata } from './schemas';
import type { SkillDescriptionOverflow } from './schemas';
import type { SkillSource as SkillSourceInterface } from './skill-source';
import type {
  ContentSource,
  Skill,
  SkillMetadata,
  SkillSearchResult,
  SkillSearchOptions,
  WorkspaceSkills,
  SkillsResolver,
  SkillsContext,
} from './types';

// =============================================================================
// Internal Types
// =============================================================================

/**
 * Minimal search engine interface - only the methods we actually use.
 * This allows both the real SearchEngine and test mocks to be used.
 */
interface SkillSearchEngine {
  index(doc: IndexDocument): Promise<void>;
  remove?(id: string): Promise<void>;
  search(
    query: string,
    options?: { topK?: number; minScore?: number; mode?: 'bm25' | 'vector' | 'hybrid' },
  ): Promise<SearchResult[]>;
  clear(): void;
}

interface RemovableSkillSearchEngine extends SkillSearchEngine {
  remove(id: string): Promise<void>;
}

interface InternalSkill extends Skill {
  /** Content for BM25 indexing (instructions + all references) */
  indexableContent: string;
}

interface SharedSearchState {
  documentIds: Set<string>;
}

/** @internal Prefix of every search document ID owned by a request-scoped skills view. */
export const SKILL_SCOPE_DOCUMENT_PREFIX = 'skill-scope:';

/** Search document ID suffix for a skill's name + description document. */
const SKILL_METADATA_SOURCE = 'SKILL.md#metadata';

const SOURCE_PRIORITY: Record<string, number> = { local: 0, managed: 1, external: 2 };

/** Same-named skills in tie-break order: local > managed > external, then by path. */
function sortBySourcePriority(skills: InternalSkill[]): InternalSkill[] {
  return [...skills].sort((a, b) => {
    const aPri = SOURCE_PRIORITY[a.source.type] ?? 99;
    const bPri = SOURCE_PRIORITY[b.source.type] ?? 99;
    if (aPri !== bPri) return aPri - bPri;
    return a.path.localeCompare(b.path);
  });
}

// =============================================================================
// WorkspaceSkillsImpl
// =============================================================================

/**
 * Configuration for WorkspaceSkillsImpl
 */
export interface WorkspaceSkillsImplConfig {
  /**
   * Source for loading skills.
   */
  source: SkillSourceInterface;
  /**
   * Paths to scan for skills.
   * Can be a static array or a function that returns paths based on context.
   */
  skills: SkillsResolver;
  /** Search engine for skill search (optional) */
  searchEngine?: SkillSearchEngine;
  /** Validate skills on load (default: true) */
  validateOnLoad?: boolean;
  /**
   * How to handle a skill description longer than the 1024-character limit.
   * Default: 'error' (the skill is not loaded)
   */
  skillDescriptionOverflow?: SkillDescriptionOverflow;
  /** Assert that the owning workspace can still serve skill operations. */
  assertAvailable?: () => void;
  /**
   * Check SKILL.md file mtime in addition to directory mtime for staleness detection.
   * Enables detection of in-place file edits (e.g., fixing validation errors).
   * Increases stat calls - recommended for local development only.
   * Default: false
   */
  checkSkillFileMtime?: boolean;
  /** @internal Namespace used to isolate a dynamic resolver's search documents. */
  searchNamespace?: string;
  /** @internal Search document registry shared by request-scoped views. */
  sharedSearchState?: SharedSearchState;
  /**
   * @internal Called before this view re-indexes after `releaseSearchIndex()`,
   * so the owner can re-admit it into its bounded cache first.
   */
  onIndexReadmit?: () => Promise<void>;
  /**
   * @internal Called when this view's last in-flight index-dependent operation
   * finishes, so the owner can evict it if the cache is over its bound.
   */
  onIndexIdle?: () => Promise<void>;
}

/**
 * Implementation of WorkspaceSkills interface.
 */
export class WorkspaceSkillsImpl implements WorkspaceSkills {
  readonly #source: SkillSourceInterface;
  readonly #skillsResolver: SkillsResolver;
  readonly #searchEngine?: SkillSearchEngine;
  readonly #validateOnLoad: boolean;
  readonly #skillDescriptionOverflow: SkillDescriptionOverflow;
  readonly #assertAvailable?: () => void;
  readonly #checkSkillFileMtime: boolean;
  readonly #searchNamespace?: string;
  readonly #sharedSearchState: SharedSearchState;
  readonly #onIndexReadmit?: () => Promise<void>;
  readonly #onIndexIdle?: () => Promise<void>;

  /** Search documents were released by the owner; re-index on next search use. */
  #indexReleased = false;
  #readmitPromise: Promise<void> | null = null;
  /** Index-dependent operations currently in flight on this view. */
  #inFlight = 0;
  readonly #resolvedChildren = new Set<WorkspaceSkillsImpl>();

  /** Request-scoped views for dynamic resolvers, cached by request and canonical path set. */
  readonly #scopedByRequest = new WeakMap<object, Promise<WorkspaceSkills>>();
  readonly #scopedByPaths = new Map<string, Promise<WorkspaceSkills>>();

  /** Map of skill name -> array of candidates (supports same-named skills from different sources) */
  #skills: Map<string, InternalSkill[]> = new Map();

  /** Map of remapped location -> skill path, registered by SkillsProcessor formatLocation overrides */
  #locationAliases: Map<string, string> = new Map();

  /** Whether skills have been discovered */
  #initialized = false;

  /** Promise for ongoing initialization (prevents concurrent discovery) */
  #initPromise: Promise<void> | null = null;

  /** Timestamp of last skills discovery (for staleness check) */
  #lastDiscoveryTime = 0;

  /** Currently resolved skills paths (used to detect changes) */
  #resolvedPaths: string[] = [];

  /** Cached glob-resolved directories and per-pattern resolve timestamps */
  #globDirCache: Map<string, string[]> = new Map();
  #globResolveTimes: Map<string, number> = new Map();
  static readonly GLOB_RESOLVE_INTERVAL = 5_000; // Re-walk glob dirs every 5s
  // Staleness walks issue a stat/readdir per skill root and a stat per skill
  // directory; over remote sandbox filesystems each of those is a network
  // round-trip costing hundreds of milliseconds. 30s bounds how often any
  // caller (turn-boundary processors and skill tools alike) pays that walk,
  // so skill edits are picked up within at most 30s of the last check.
  static readonly STALENESS_CHECK_COOLDOWN = 30_000;

  /** In-flight refresh, shared by concurrent refresh() callers */
  #refreshPromise: Promise<void> | null = null;

  /** In-flight maybeRefresh, shared so overlapping callers run one staleness walk */
  #maybeRefreshPromise: Promise<void> | null = null;

  constructor(config: WorkspaceSkillsImplConfig) {
    this.#source = config.source;
    this.#skillsResolver = config.skills;
    this.#searchEngine = config.searchEngine;
    this.#validateOnLoad = config.validateOnLoad ?? true;
    this.#skillDescriptionOverflow = config.skillDescriptionOverflow ?? 'error';
    this.#assertAvailable = config.assertAvailable;
    this.#checkSkillFileMtime = config.checkSkillFileMtime ?? false;
    this.#searchNamespace = config.searchNamespace;
    this.#sharedSearchState = config.sharedSearchState ?? { documentIds: new Set() };
    this.#onIndexReadmit = config.onIndexReadmit;
    this.#onIndexIdle = config.onIndexIdle;
  }

  /**
   * @internal True while this view (or a path-scoped child) is inside an
   * index-dependent operation. Owners must not release a busy view's index.
   */
  get isIndexBusy(): boolean {
    if (this.#inFlight > 0) return true;
    for (const child of this.#resolvedChildren) {
      if (child.isIndexBusy) return true;
    }
    return false;
  }

  async #withIndexPinned<T>(fn: () => Promise<T>): Promise<T> {
    this.#inFlight++;
    try {
      return await fn();
    } finally {
      this.#inFlight--;
      if (this.#inFlight === 0) {
        await this.#onIndexIdle?.();
      }
    }
  }

  /**
   * @internal Drop every search document this view (and its path-scoped
   * children) indexed. The catalog stays intact; the next search-dependent
   * operation re-admits the view via `onIndexReadmit` and re-indexes.
   */
  async releaseSearchIndex(): Promise<void> {
    if (!this.#searchEngine) return;
    this.#indexReleased = true;
    for (const candidates of this.#skills.values()) {
      for (const skill of candidates) {
        await this.#removeSkillFromIndex(skill);
      }
    }
    for (const child of this.#resolvedChildren) {
      await child.releaseSearchIndex();
    }
  }

  /**
   * Re-index the current catalog if the search documents were released.
   * Returns true when a re-index happened (the index is then fully current).
   */
  async #readmitIndexIfReleased(): Promise<boolean> {
    if (!this.#indexReleased || !this.#searchEngine) return false;
    this.#readmitPromise ??= (async () => {
      // Clear before admitting so an eviction that lands while admission is in
      // flight is not overwritten and short-circuits the loop below.
      this.#indexReleased = false;
      await this.#onIndexReadmit?.();
      for (const candidates of this.#skills.values()) {
        for (const skill of candidates) {
          if (this.#indexReleased) break;
          await this.#indexSkill(skill);
        }
      }
      // Evicted again while re-indexing: a skill that was mid-index when
      // release ran may have landed after release removed it. Sweep so the
      // evicted namespace holds no documents.
      if (this.#indexReleased) {
        for (const candidates of this.#skills.values()) {
          for (const skill of candidates) {
            await this.#removeSkillFromIndex(skill);
          }
        }
      }
    })().finally(() => {
      this.#readmitPromise = null;
    });
    await this.#readmitPromise;
    return true;
  }

  async getScoped(context?: SkillsContext): Promise<WorkspaceSkills> {
    if (Array.isArray(this.#skillsResolver)) {
      return this;
    }

    const requestContext = context?.requestContext;
    if (requestContext && typeof requestContext === 'object') {
      const cached = this.#scopedByRequest.get(requestContext);
      if (cached) return cached;

      const scoped = this.#createScoped(context).catch(error => {
        this.#scopedByRequest.delete(requestContext);
        throw error;
      });
      this.#scopedByRequest.set(requestContext, scoped);
      return scoped;
    }

    return this.#createScoped(context);
  }

  async #createScoped(context?: SkillsContext): Promise<WorkspaceSkills> {
    const paths = await this.#resolvePaths(context);
    const key = [...paths].sort().join('\n');
    const cached = this.#scopedByPaths.get(key);
    if (cached) return cached;

    const child = new WorkspaceSkillsImpl({
      source: this.#source,
      skills: paths,
      searchEngine: this.#searchEngine,
      validateOnLoad: this.#validateOnLoad,
      skillDescriptionOverflow: this.#skillDescriptionOverflow,
      assertAvailable: this.#assertAvailable,
      checkSkillFileMtime: this.#checkSkillFileMtime,
      // Nest under this instance's namespace so views built for different
      // resolved sources never share search documents for the same path set.
      searchNamespace: this.#searchNamespace
        ? `${this.#searchNamespace}/${encodeURIComponent(key)}`
        : encodeURIComponent(key),
      sharedSearchState: this.#sharedSearchState,
      onIndexReadmit: this.#onIndexReadmit,
      onIndexIdle: this.#onIndexIdle,
    });
    this.#resolvedChildren.add(child);
    const scoped = Promise.resolve<WorkspaceSkills>(child);
    this.#scopedByPaths.set(key, scoped);
    return scoped;
  }

  // ===========================================================================
  // Discovery
  // ===========================================================================

  async list(): Promise<SkillMetadata[]> {
    await this.#ensureInitialized();

    const results: SkillMetadata[] = [];
    for (const candidates of this.#skills.values()) {
      const canonicalCandidates = await this.#dedupeCanonicalCandidates(candidates);
      for (const skill of canonicalCandidates) {
        results.push({
          name: skill.name,
          path: skill.path,
          description: skill.description,
          license: skill.license,
          compatibility: skill.compatibility,
          'user-invocable': skill['user-invocable'],
          metadata: skill.metadata,
        });
      }
    }
    return results;
  }

  async get(name: string): Promise<Skill | null> {
    await this.#ensureInitialized();
    // Try name-based lookup first, then fall back to path-based (escape hatch),
    // then to registered location aliases (formatLocation overrides)
    const skill = (await this.#resolveByName(name)) ?? this.#resolveByPath(name) ?? this.#resolveByAlias(name);
    if (!skill) return null;

    // Return without internal indexableContent field
    const { indexableContent: _, ...skillData } = skill;
    return skillData;
  }

  async has(name: string): Promise<boolean> {
    await this.#ensureInitialized();
    return ((await this.#resolveByName(name)) ?? this.#resolveByPath(name) ?? this.#resolveByAlias(name)) !== null;
  }

  /**
   * Register an alternate location string that resolves to the skill at `skillPath`.
   * Called by SkillsProcessor when a `formatLocation` override remaps the advertised
   * location, so the `skill` and `skill_read` tools can resolve the remapped
   * location back to the underlying skill.
   *
   * Both the exact location and its `/SKILL.md`-stripped form are registered so
   * lookups succeed whether or not the model preserves the suffix.
   */
  registerLocationAlias(location: string, skillPath: string): void {
    this.#locationAliases.set(location, skillPath);
    const normalized = location.replace(/\/SKILL\.md$/, '');
    if (normalized !== location) {
      this.#locationAliases.set(normalized, skillPath);
    }
  }

  // ===========================================================================
  // Skill Resolution (Private)
  // ===========================================================================

  /**
   * Resolve a skill by name with tie-breaking when multiple candidates exist.
   * Priority: local > managed > external, then alphabetical path.
   */
  async #resolveByName(name: string): Promise<InternalSkill | null> {
    const candidates = this.#skills.get(name);
    if (!candidates || candidates.length === 0) return null;
    return this.#tieBreak(candidates);
  }

  /**
   * Resolve a skill by exact path (escape hatch for disambiguation).
   * Searches across all candidate arrays.
   * Accepts paths with or without a trailing `/SKILL.md` suffix, since
   * SkillsProcessor.formatLocation() exposes `${path}/SKILL.md` to the LLM.
   */
  #resolveByPath(skillPath: string): InternalSkill | null {
    const normalized = skillPath.replace(/\/SKILL\.md$/, '');
    for (const candidates of this.#skills.values()) {
      const match = candidates.find(s => s.path === normalized);
      if (match) return match;
    }
    return null;
  }

  /**
   * Resolve a skill via a registered location alias (formatLocation override).
   * Tried last so canonical names and paths always win over aliases.
   */
  #resolveByAlias(location: string): InternalSkill | null {
    const target =
      this.#locationAliases.get(location) ?? this.#locationAliases.get(location.replace(/\/SKILL\.md$/, ''));
    if (!target) return null;
    return this.#resolveByPath(target);
  }

  async #getCanonicalSkillPath(skillPath: string): Promise<string> {
    if (!this.#source.realpath) return skillPath;

    try {
      return await this.#source.realpath(skillPath);
    } catch {
      return skillPath;
    }
  }

  async #dedupeCanonicalCandidates(candidates: InternalSkill[]): Promise<InternalSkill[]> {
    const canonicalGroups = new Map<string, InternalSkill[]>();
    for (const candidate of candidates) {
      const canonicalPath = await this.#getCanonicalSkillPath(candidate.path);
      const group = canonicalGroups.get(canonicalPath) ?? [];
      group.push(candidate);
      canonicalGroups.set(canonicalPath, group);
    }

    return [...canonicalGroups.values()].map(group => sortBySourcePriority(group)[0]!);
  }

  /**
   * Pick the winning skill from an array of same-named candidates.
   * When there's only one candidate, returns it directly (no warning).
   * When there are multiple, de-duplicates alias paths that point to the same
   * canonical skill, then applies source-type priority and warns.
   *
   * Priority: local (0) > managed (1) > external (2).
   * Throws if source-type priority can't resolve the tie (e.g., two distinct local skills with same name).
   */
  async #tieBreak(candidates: InternalSkill[]): Promise<InternalSkill | null> {
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0]!;

    const deduped = await this.#dedupeCanonicalCandidates(candidates);

    if (deduped.length === 1) return deduped[0]!;

    const sorted = sortBySourcePriority(deduped);

    const winner = sorted[0]!;
    const runnerUp = sorted[1]!;

    // Error if source-type priority can't break the tie
    if (winner.source.type === runnerUp.source.type) {
      const paths = sorted
        .filter(s => s.source.type === winner.source.type)
        .map(s => `"${s.path}"`)
        .join(', ');
      throw new Error(
        `[WorkspaceSkills] Cannot resolve skill "${winner.name}": multiple ${winner.source.type} skills found at ${paths}. ` +
          `Rename one or move it to a different source type.`,
      );
    }

    console.warn(
      `[WorkspaceSkills] Multiple skills named "${winner.name}" found. ` +
        `Using "${winner.path}" (source: ${winner.source.type}). ` +
        `Other candidates: ${sorted
          .slice(1)
          .map(s => `"${s.path}" (${s.source.type})`)
          .join(', ')}`,
    );

    return winner;
  }

  /**
   * Same-named candidates for search: the tie-break winner, or every distinct skill of the
   * winning source type when two of them share the name. `get()` refuses such a name, but
   * search must not fail over one ambiguous skill, and each result carries its own path.
   */
  async #searchCandidates(candidates: InternalSkill[]): Promise<InternalSkill[]> {
    if (candidates.length <= 1) return candidates;

    const deduped = await this.#dedupeCanonicalCandidates(candidates);
    const sorted = sortBySourcePriority(deduped);
    return sorted.filter(s => s.source.type === sorted[0]!.source.type);
  }

  async refresh(): Promise<void> {
    this.#assertAvailable?.();

    // Coalesce concurrent refresh() calls onto one in-flight rebuild.
    // Invariant: #refreshPromise is never non-null-and-satisfied - the
    // success path clears it synchronously inside #doRefresh, so a caller
    // arriving in the settle microtask gap starts a fresh rebuild instead of
    // coalescing onto one that may have used stale paths.
    if (this.#refreshPromise) {
      return this.#refreshPromise;
    }
    const inFlight = this.#withIndexPinned(() => this.#doRefresh()).finally(() => {
      // Rejection path only; the success path already cleared it.
      if (this.#refreshPromise === inFlight) {
        this.#refreshPromise = null;
      }
    });
    this.#refreshPromise = inFlight;
    return inFlight;
  }

  /**
   * Rebuild the catalog into fresh state and swap it in atomically.
   *
   * The current #skills map keeps serving list()/get() for the whole
   * re-discovery; only when the new catalog is complete is #skills swapped,
   * so readers always see a complete catalog (old or new, never partial).
   * The shared search engine is then reconciled entry-by-entry (it also
   * holds workspace content and cannot be rebuilt wholesale).
   */
  async #doRefresh(): Promise<void> {
    // Loop: a coalesced maybeRefresh may swap #resolvedPaths while a rebuild
    // is in flight (the in-flight walk captured the old paths). Re-run the
    // rebuild until the paths it used are still current at completion, so a
    // paths-changed caller is never satisfied by a stale-path rebuild.
    for (;;) {
      const pathsAtStart = this.#resolvedPaths;
      const newSkills = new Map<string, InternalSkill[]>();
      await this.#discoverSkills(newSkills);

      // Snapshot the currently indexed skills just before the swap
      const oldSkills = this.#skills;
      this.#skills = newSkills;
      this.#initialized = true;

      await this.#reconcileIndex(oldSkills, newSkills);

      if (this.#resolvedPaths === pathsAtStart) {
        // Clear the coalescing handle in the same synchronous step as the
        // success decision. If this waited for the wrapper's .finally (one
        // microtask after settle), a paths-changed refresh() landing in that
        // gap would coalesce onto this already-finished rebuild and its new
        // paths would never be discovered.
        this.#refreshPromise = null;
        return;
      }
    }
  }

  /**
   * Reconcile the shared search index after a catalog swap:
   * remove entries for skills that disappeared, re-index skills whose
   * content changed, index new skills. Unchanged skills are left alone.
   * Transient index states during reconcile are acceptable; catalog
   * consistency is guaranteed by the map swap, not by the index.
   */
  async #reconcileIndex(
    oldSkills: Map<string, InternalSkill[]>,
    newSkills: Map<string, InternalSkill[]>,
  ): Promise<void> {
    // A released view re-indexes the whole (already swapped) catalog instead.
    if (await this.#readmitIndexIfReleased()) return;

    const flatten = (map: Map<string, InternalSkill[]>): Map<string, InternalSkill> => {
      const byPath = new Map<string, InternalSkill>();
      for (const candidates of map.values()) {
        for (const skill of candidates) {
          byPath.set(skill.path, skill);
        }
      }
      return byPath;
    };

    const oldByPath = flatten(oldSkills);
    const newByPath = flatten(newSkills);

    for (const [path, oldSkill] of oldByPath) {
      if (!newByPath.has(path)) {
        await this.#removeSkillFromIndex(oldSkill);
      }
    }

    for (const [path, newSkill] of newByPath) {
      const oldSkill = oldByPath.get(path);
      const unchanged =
        oldSkill &&
        oldSkill.instructions === newSkill.instructions &&
        oldSkill.name === newSkill.name &&
        oldSkill.description === newSkill.description &&
        oldSkill.references.length === newSkill.references.length &&
        oldSkill.references.every((r, i) => r === newSkill.references[i]);
      if (unchanged) continue;

      if (oldSkill) {
        // Remove first so reference docs dropped by the new version don't linger
        await this.#removeSkillFromIndex(oldSkill);
      }
      await this.#indexSkill(newSkill);
    }
  }

  async maybeRefresh(context?: SkillsContext): Promise<void> {
    // Ensure initial discovery is complete
    await this.#ensureInitialized();

    // Coalesce overlapping revalidations (e.g. skills processor and
    // skill-search in the same turn) onto one staleness walk
    if (this.#maybeRefreshPromise) {
      return this.#maybeRefreshPromise;
    }
    this.#maybeRefreshPromise = this.#doMaybeRefresh(context).finally(() => {
      this.#maybeRefreshPromise = null;
    });
    return this.#maybeRefreshPromise;
  }

  async #doMaybeRefresh(context?: SkillsContext): Promise<void> {
    // Resolve current paths (may be dynamic based on context)
    const currentPaths = await this.#resolvePaths(context);

    // Check if paths have changed (for dynamic resolvers)
    const pathsChanged = !this.#arePathsEqual(this.#resolvedPaths, currentPaths);
    if (pathsChanged) {
      // Paths changed - need full refresh with new paths
      this.#resolvedPaths = currentPaths;
      await this.refresh();
      return;
    }

    // Check if any skills path has been modified since last discovery
    const isStale = await this.#isSkillsPathStale();
    if (isStale) {
      await this.refresh();
    }
  }

  async addSkill(skillPath: string): Promise<void> {
    await this.#ensureInitialized();
    return this.#withIndexPinned(() => this.#doAddSkill(skillPath));
  }

  async #doAddSkill(skillPath: string): Promise<void> {
    await this.#readmitIndexIfReleased();

    // Determine SKILL.md path and dirName
    let skillFilePath: string;
    let dirName: string;
    if (isSkillFilePath(skillPath)) {
      skillFilePath = skillPath;
      dirName = splitPathSegments(this.#getParentPath(skillPath)).pop() || 'unknown';
    } else {
      skillFilePath = this.#joinPath(skillPath, 'SKILL.md');
      dirName = splitPathSegments(skillPath).pop() || 'unknown';
    }

    // Determine source from existing resolved paths
    const source = this.#inferSource(skillPath);

    // Parse and add to cache
    const skill = await this.#parseSkillFile(skillFilePath, dirName, source);

    // Remove old index entries if skill already exists at same path (for update case)
    const candidates = this.#skills.get(skill.name) ?? [];
    const existingIdx = candidates.findIndex(s => s.path === skill.path);
    if (existingIdx >= 0) {
      await this.#removeSkillFromIndex(candidates[existingIdx]!);
      candidates[existingIdx] = skill;
    } else {
      candidates.push(skill);
    }
    this.#skills.set(skill.name, candidates);
    await this.#indexSkill(skill);

    // Update discovery time so maybeRefresh() doesn't trigger full scan
    this.#lastDiscoveryTime = Date.now();
  }

  async removeSkill(skillName: string): Promise<void> {
    await this.#ensureInitialized();

    // Resolve by name (tie-break winner), then fall back to path-based lookup
    const skill = (await this.#resolveByName(skillName)) ?? this.#resolveByPath(skillName);
    if (!skill) return;

    // Remove from search index
    await this.#removeSkillFromIndex(skill);

    // Remove from candidates array
    const candidates = this.#skills.get(skill.name);
    if (candidates) {
      const idx = candidates.findIndex(s => s.path === skill.path);
      if (idx >= 0) candidates.splice(idx, 1);
      if (candidates.length === 0) {
        this.#skills.delete(skill.name);
      }
    }

    // Update discovery time so maybeRefresh() doesn't trigger full scan
    this.#lastDiscoveryTime = Date.now();
  }

  /**
   * Resolve skills paths from the resolver (static array or function).
   */
  async #resolvePaths(context?: SkillsContext): Promise<string[]> {
    if (Array.isArray(this.#skillsResolver)) {
      return this.#skillsResolver;
    }
    return this.#skillsResolver(context ?? {});
  }

  /**
   * Compare two path arrays for equality (order-independent).
   */
  #arePathsEqual(a: string[], b: string[]): boolean {
    if (a.length !== b.length) return false;
    const sortedA = [...a].sort();
    const sortedB = [...b].sort();
    return sortedA.every((path, i) => path === sortedB[i]);
  }

  // ===========================================================================
  // Search
  // ===========================================================================

  async search(query: string, options: SkillSearchOptions = {}): Promise<SkillSearchResult[]> {
    await this.#ensureInitialized();

    if (!this.#searchEngine) {
      // Fall back to simple text matching if no search engine
      return this.#simpleSearch(query, options);
    }
    return this.#withIndexPinned(() => this.#indexedSearch(query, options));
  }

  async #indexedSearch(query: string, options: SkillSearchOptions): Promise<SkillSearchResult[]> {
    await this.#readmitIndexIfReleased();

    const { topK = 5, minScore, skillNames, includeReferences = true, mode } = options;

    // Ask the search engine for enough rows to survive post-search filtering and
    // canonical alias de-duplication before applying the final topK.
    const totalIndexedDocuments = this.#searchNamespace
      ? this.#sharedSearchState.documentIds.size
      : [...this.#skills.values()].reduce(
          (count, candidates) =>
            count + candidates.reduce((skillCount, skill) => skillCount + 2 + skill.references.length, 0),
          0,
        );
    const expandedTopK = Math.max(skillNames ? topK * 3 : topK, totalIndexedDocuments);

    // Delegate to SearchEngine
    const searchResults = await this.#searchEngine!.search(query, {
      topK: expandedTopK,
      minScore,
      mode,
    });

    const results: SkillSearchResult[] = [];
    const seenCanonicalSources = new Set<string>();

    for (const result of searchResults) {
      const skillPath = result.metadata?.skillPath as string;
      const source = result.metadata?.source as string;

      if (!skillPath || !source) continue;
      if (this.#searchNamespace && result.metadata?.skillScope !== this.#searchNamespace) continue;

      // Map path back to the canonical skill winner for filtering and results.
      const matchedSkill = this.#resolveByPath(skillPath);
      if (!matchedSkill) continue;

      // A hit maps onto a winner only when it is that winner or an alias of it
      // (same canonical path); hits from losing same-named copies are dropped.
      const winners = await this.#searchCandidates(this.#skills.get(matchedSkill.name) ?? [matchedSkill]);
      let skill = winners.find(s => s.path === matchedSkill.path);
      if (!skill) {
        const canonicalPath = await this.#getCanonicalSkillPath(matchedSkill.path);
        for (const winner of winners) {
          if ((await this.#getCanonicalSkillPath(winner.path)) === canonicalPath) {
            skill = winner;
            break;
          }
        }
      }
      if (!skill) continue;

      // Filter by skill names if specified
      if (skillNames && !skillNames.includes(skill.name)) {
        continue;
      }

      // Filter out references if not included
      if (!includeReferences && source !== 'SKILL.md') {
        continue;
      }

      const canonicalSourceKey = `${skill.path}:${source}`;
      if (seenCanonicalSources.has(canonicalSourceKey)) {
        continue;
      }
      seenCanonicalSources.add(canonicalSourceKey);

      // The name + description document isn't part of SKILL.md, so its line
      // numbers would point at the wrong lines of the file.
      const isMetadataHit = result.id === this.#searchDocumentId(skillPath, SKILL_METADATA_SOURCE);

      results.push({
        skillName: skill.name,
        skillPath: skill.path,
        source,
        // The metadata document starts with the name, which the result already carries
        content: isMetadataHit ? skill.description : result.content,
        score: result.score,
        lineRange: isMetadataHit ? undefined : result.lineRange,
        scoreDetails: result.scoreDetails,
      });

      if (results.length >= topK) break;
    }

    return results;
  }

  // ===========================================================================
  // Single-item Accessors
  // ===========================================================================

  async getReference(skillName: string, referencePath: string): Promise<string | null> {
    await this.#ensureInitialized();

    const skill = (await this.#resolveByName(skillName)) ?? this.#resolveByPath(skillName);
    if (!skill) return null;

    return this.#readReference(skill.path, referencePath);
  }

  /** Reads a reference file from a known skill directory, without resolving a name. */
  async #readReference(skillPath: string, referencePath: string): Promise<string | null> {
    const safeRefPath = this.#assertRelativePath(referencePath, 'reference');
    const refFilePath = this.#joinPath(skillPath, safeRefPath);

    if (!(await this.#source.exists(refFilePath))) {
      return null;
    }

    try {
      const content = await this.#source.readFile(refFilePath);
      return typeof content === 'string' ? content : content.toString('utf-8');
    } catch {
      return null;
    }
  }

  async getScript(skillName: string, scriptPath: string): Promise<string | null> {
    await this.#ensureInitialized();

    const skill = (await this.#resolveByName(skillName)) ?? this.#resolveByPath(skillName);
    if (!skill) return null;

    const safeScriptPath = this.#assertRelativePath(scriptPath, 'script');
    const scriptFilePath = this.#joinPath(skill.path, safeScriptPath);

    if (!(await this.#source.exists(scriptFilePath))) {
      return null;
    }

    try {
      const content = await this.#source.readFile(scriptFilePath);
      return typeof content === 'string' ? content : content.toString('utf-8');
    } catch {
      return null;
    }
  }

  async getAsset(skillName: string, assetPath: string): Promise<Buffer | null> {
    await this.#ensureInitialized();

    const skill = (await this.#resolveByName(skillName)) ?? this.#resolveByPath(skillName);
    if (!skill) return null;

    const safeAssetPath = this.#assertRelativePath(assetPath, 'asset');
    const assetFilePath = this.#joinPath(skill.path, safeAssetPath);

    if (!(await this.#source.exists(assetFilePath))) {
      return null;
    }

    try {
      const content = await this.#source.readFile(assetFilePath);
      return typeof content === 'string' ? Buffer.from(content, 'utf-8') : content;
    } catch {
      return null;
    }
  }

  // ===========================================================================
  // Listing Accessors
  // ===========================================================================

  async listReferences(skillName: string): Promise<string[]> {
    await this.#ensureInitialized();
    const skill = (await this.#resolveByName(skillName)) ?? this.#resolveByPath(skillName);
    return skill?.references ?? [];
  }

  async listScripts(skillName: string): Promise<string[]> {
    await this.#ensureInitialized();
    const skill = (await this.#resolveByName(skillName)) ?? this.#resolveByPath(skillName);
    return skill?.scripts ?? [];
  }

  async listAssets(skillName: string): Promise<string[]> {
    await this.#ensureInitialized();
    const skill = (await this.#resolveByName(skillName)) ?? this.#resolveByPath(skillName);
    return skill?.assets ?? [];
  }

  // ===========================================================================
  // Private Methods
  // ===========================================================================

  /**
   * Ensure skills have been discovered.
   * Uses a promise to prevent concurrent discovery.
   */
  async #ensureInitialized(): Promise<void> {
    this.#assertAvailable?.();

    if (this.#initialized) {
      return;
    }

    // If initialization is already in progress, wait for it
    if (this.#initPromise) {
      await this.#initPromise;
      return;
    }

    // Start initialization and store the promise
    this.#initPromise = (async () => {
      try {
        // Resolve paths on first initialization (uses empty context)
        if (this.#resolvedPaths.length === 0) {
          this.#resolvedPaths = await this.#resolvePaths();
        }
        const newSkills = new Map<string, InternalSkill[]>();
        await this.#discoverSkills(newSkills);
        const oldSkills = this.#skills;
        this.#skills = newSkills;
        this.#initialized = true;
        await this.#reconcileIndex(oldSkills, newSkills);
      } finally {
        this.#initPromise = null;
      }
    })();

    await this.#initPromise;
  }

  /**
   * Add a skill to a candidates map, keyed by name.
   * Replaces an existing entry at the same path (update case), otherwise appends.
   */
  #addToSkillsMap(skill: InternalSkill, target: Map<string, InternalSkill[]>): void {
    const candidates = target.get(skill.name) ?? [];
    const idx = candidates.findIndex(s => s.path === skill.path);
    if (idx >= 0) {
      candidates[idx] = skill;
    } else {
      candidates.push(skill);
    }
    target.set(skill.name, candidates);
  }

  /**
   * Discover skills from all skills paths.
   * Uses currently resolved paths (must be set before calling).
   *
   * Paths can be plain directories, glob patterns, or direct
   * skill references (e.g., '/skills/my-skill/SKILL.md').
   *
   * Uses resolvePathPattern for unified glob resolution. File matches
   * pointing to SKILL.md are loaded directly; directory matches are
   * tried as direct skills first, then scanned for subdirectories.
   */
  async #discoverSkills(target: Map<string, InternalSkill[]>): Promise<void> {
    // Clear glob cache so discovery gets fresh results
    this.#globDirCache.clear();
    this.#globResolveTimes.clear();

    // Adapt SkillSource.readdir to the ReaddirEntry interface used by resolvePathPattern
    const readdir = async (dir: string): Promise<ReaddirEntry[]> => {
      const entries = await this.#source.readdir(dir);
      return entries.map(e => ({ name: e.name, type: e.type, isSymlink: e.isSymlink }));
    };

    for (const rawSkillsPath of this.#resolvedPaths) {
      // Strip trailing slash for consistent path handling (e.g. '/skills/' → '/skills')
      const skillsPath =
        rawSkillsPath.length > 1 && rawSkillsPath.endsWith('/') ? rawSkillsPath.slice(0, -1) : rawSkillsPath;
      const source = this.#determineSource(skillsPath);

      if (isGlobPattern(skillsPath)) {
        // Glob pattern: resolve to matching entries, then discover skills from each
        const resolved = await resolvePathPattern(skillsPath, readdir, { dot: true, maxDepth: 4 });

        // Cache directories for staleness checks: matched dirs directly,
        // and parent dirs for matched files (e.g. **/SKILL.md → parent skill dir)
        const dirs = new Set<string>();
        for (const entry of resolved) {
          if (entry.type === 'directory') {
            dirs.add(entry.path);
          } else {
            dirs.add(this.#getParentPath(entry.path));
          }
        }
        this.#globDirCache.set(skillsPath, [...dirs]);
        this.#globResolveTimes.set(skillsPath, Date.now());

        // Process glob-resolved entries in parallel (independent discoveries)
        const results = await Promise.allSettled(
          resolved.map(async entry => {
            if (entry.type === 'file') {
              // File match (e.g., **/SKILL.md) — load as direct skill
              await this.#discoverDirectSkill(entry.path, source, target);
            } else {
              // Directory match — try as direct skill first, then scan subdirectories
              const isDirect = await this.#discoverDirectSkill(entry.path, source, target);
              if (!isDirect) {
                await this.#discoverSkillsInPath(entry.path, source, target);
              }
            }
          }),
        );

        for (const [index, result] of results.entries()) {
          const entry = resolved[index];
          if (entry && result.status === 'rejected') {
            const error = result.reason;
            if (isProgrammingError(error)) throw error;
            if (error instanceof Error) {
              console.error(`[WorkspaceSkills] Failed to load skill from ${entry.path}:`, error.message);
            }
          }
        }
      } else {
        // Check if the path is a direct skill reference (directory with SKILL.md or SKILL.md file)
        const isDirect = await this.#discoverDirectSkill(skillsPath, source, target);
        if (!isDirect) {
          // Plain path: scan subdirectories for skills
          await this.#discoverSkillsInPath(skillsPath, source, target);
        }
      }
    }
    // Track when discovery completed for staleness check
    this.#lastDiscoveryTime = Date.now();
  }

  /**
   * Discover skills in a single path
   */
  async #discoverSkillsInPath(
    skillsPath: string,
    source: ContentSource,
    target: Map<string, InternalSkill[]>,
  ): Promise<void> {
    try {
      if (!(await this.#source.exists(skillsPath))) {
        return;
      }
    } catch (error) {
      // Programming errors (bad argument types, mis-wired content sources) must
      // surface rather than be mistaken for an inaccessible path.
      if (isProgrammingError(error)) throw error;

      const msg = error instanceof Error ? error.message : String(error);
      let hint = '';

      // If an absolute path like "/skills" fails, check if the relative equivalent exists
      if (skillsPath.startsWith('/') && msg.includes('Permission denied')) {
        const relativePath = skillsPath.slice(1);
        try {
          if (await this.#source.exists(relativePath)) {
            hint = ` (did you mean to use the relative path "${relativePath}"?)`;
          }
        } catch {
          // ignore — just skip the hint
        }
      }

      console.warn(`[WorkspaceSkills] Cannot access skills path "${skillsPath}": ${msg}${hint}`);
      return;
    }

    try {
      const entries = await this.#source.readdir(skillsPath);

      // Process all skill directories in parallel (each is independent)
      const results = await Promise.allSettled(
        entries
          .filter(entry => entry.type === 'directory')
          .map(async entry => {
            const entryPath = this.#joinPath(skillsPath, entry.name);
            const skillFilePath = this.#joinPath(entryPath, 'SKILL.md');

            if (await this.#source.exists(skillFilePath)) {
              const skill = await this.#parseSkillFile(skillFilePath, entry.name, source);
              return skill;
            }
            return null;
          }),
      );

      // Apply results sequentially to preserve overwrite semantics.
      // Discovery only collects into the target map; the live search index
      // is reconciled after the catalog swap (see #reconcileIndex).
      for (const result of results) {
        if (result.status === 'fulfilled' && result.value) {
          this.#addToSkillsMap(result.value, target);
        } else if (result.status === 'rejected') {
          const error = result.reason;
          if (isProgrammingError(error)) throw error;
          if (error instanceof Error) {
            console.error(`[WorkspaceSkills] Failed to load skill from ${skillsPath}:`, error.message);
          }
        }
      }
    } catch (error) {
      if (isProgrammingError(error)) throw error;
      if (error instanceof Error) {
        console.error(`[WorkspaceSkills] Failed to scan skills directory ${skillsPath}:`, error.message);
      }
    }
  }

  /**
   * Attempt to discover a skill from a direct path reference.
   *
   * Handles two cases:
   * - Path ends with `/SKILL.md` → parse directly, extract dirName from parent
   * - Path is a directory containing `SKILL.md` → parse it as a single skill
   *
   * Returns `true` if the path was a direct skill reference (skip subdirectory scan),
   * `false` to fall through to the normal subdirectory scan.
   */
  async #discoverDirectSkill(
    skillsPath: string,
    source: ContentSource,
    target: Map<string, InternalSkill[]>,
  ): Promise<boolean> {
    try {
      // Case 1: Path points directly to a SKILL.md file
      if (isSkillFilePath(skillsPath)) {
        if (!(await this.#source.exists(skillsPath))) {
          return true; // It was a direct reference, just doesn't exist — skip subdirectory scan
        }

        const skillDir = this.#getParentPath(skillsPath);
        const dirName = splitPathSegments(skillDir).pop() || skillDir;

        try {
          const skill = await this.#parseSkillFile(skillsPath, dirName, source);
          this.#addToSkillsMap(skill, target);
        } catch (error) {
          if (error instanceof Error) {
            console.error(`[WorkspaceSkills] Failed to load skill from ${skillsPath}:`, error.message);
          }
        }
        return true;
      }

      // Case 2: Path is a directory that directly contains SKILL.md
      if (await this.#source.exists(skillsPath)) {
        const skillFilePath = this.#joinPath(skillsPath, 'SKILL.md');
        if (await this.#source.exists(skillFilePath)) {
          const dirName = splitPathSegments(skillsPath).pop() || skillsPath;

          try {
            const skill = await this.#parseSkillFile(skillFilePath, dirName, source);
            this.#addToSkillsMap(skill, target);
          } catch (error) {
            if (error instanceof Error) {
              console.error(`[WorkspaceSkills] Failed to load skill from ${skillFilePath}:`, error.message);
            }
          }
          return true;
        }
      }

      return false;
    } catch (error) {
      if (isProgrammingError(error)) throw error;
      return false;
    }
  }

  /**
   * Check if any skills path directory has been modified since last discovery.
   * Compares directory mtime to lastDiscoveryTime.
   * For glob patterns, checks the walk root and expanded directories.
   */
  async #isSkillsPathStale(): Promise<boolean> {
    if (this.#lastDiscoveryTime === 0) {
      // Never discovered, consider stale
      return true;
    }

    // Skip the expensive stat calls if discovery happened very recently
    // (e.g., right after a surgical addSkill/removeSkill). This avoids
    // a timing race where the filesystem write updates directory mtime
    // to the same second as #lastDiscoveryTime, and also avoids slow
    // stat calls to external mounts immediately after a known-good update.
    if (Date.now() - this.#lastDiscoveryTime < WorkspaceSkillsImpl.STALENESS_CHECK_COOLDOWN) {
      return false;
    }

    for (const skillsPath of this.#resolvedPaths) {
      let pathsToCheck: string[];

      if (isGlobPattern(skillsPath)) {
        // Use cached glob dirs, re-resolve periodically to discover new entries
        const now = Date.now();
        const lastResolved = this.#globResolveTimes.get(skillsPath) ?? 0;
        if (now - lastResolved > WorkspaceSkillsImpl.GLOB_RESOLVE_INTERVAL || !this.#globDirCache.has(skillsPath)) {
          const readdir = async (dir: string): Promise<ReaddirEntry[]> => {
            const entries = await this.#source.readdir(dir);
            return entries.map(e => ({ name: e.name, type: e.type, isSymlink: e.isSymlink }));
          };
          const resolved = await resolvePathPattern(skillsPath, readdir, { dot: true, maxDepth: 4 });
          // For staleness checks we need directories: matched dirs directly,
          // and parent dirs for matched files (e.g. **/SKILL.md → parent skill dir)
          const dirs = new Set<string>();
          for (const entry of resolved) {
            if (entry.type === 'directory') {
              dirs.add(entry.path);
            } else {
              dirs.add(this.#getParentPath(entry.path));
            }
          }
          const dirList = [...dirs];
          this.#globDirCache.set(skillsPath, dirList);
          this.#globResolveTimes.set(skillsPath, now);
        }
        pathsToCheck = this.#globDirCache.get(skillsPath) ?? [];
      } else {
        pathsToCheck = [skillsPath];
      }

      for (const pathToCheck of pathsToCheck) {
        try {
          const stat = await this.#source.stat(pathToCheck);
          const mtime = stat.modifiedAt.getTime();

          if (mtime > this.#lastDiscoveryTime) {
            return true;
          }

          // Skip subdirectory scan for non-directory paths (direct skill references)
          if (stat.type !== 'directory') {
            continue;
          }

          // If this directory is itself a skill root, check its SKILL.md mtime.
          // This covers direct skill paths and file-level glob expansions (e.g., **/SKILL.md).
          if (this.#checkSkillFileMtime) {
            const directSkillFilePath = this.#joinPath(pathToCheck, 'SKILL.md');
            try {
              const directSkillFileStat = await this.#source.stat(directSkillFilePath);
              if (
                directSkillFileStat.type === 'file' &&
                directSkillFileStat.modifiedAt.getTime() > this.#lastDiscoveryTime
              ) {
                return true;
              }
            } catch {
              // Not a direct skill dir (or SKILL.md unavailable), continue to subdirectory scan.
            }
          }

          // Also check subdirectories (skill directories) for changes — in parallel
          const entries = await this.#source.readdir(pathToCheck);
          const dirEntries = entries.filter(entry => entry.type === 'directory');

          if (dirEntries.length > 0) {
            const statResults = await Promise.all(
              dirEntries.map(async entry => {
                const entryPath = this.#joinPath(pathToCheck, entry.name);
                try {
                  const entryStat = await this.#source.stat(entryPath);
                  if (entryStat.modifiedAt.getTime() > this.#lastDiscoveryTime) {
                    return true;
                  }

                  // Optionally check SKILL.md file mtime - editing file content may not update directory mtime.
                  // This doubles stat calls per skill, so it's opt-in for local development scenarios.
                  if (this.#checkSkillFileMtime) {
                    const skillFilePath = this.#joinPath(entryPath, 'SKILL.md');
                    try {
                      const skillFileStat = await this.#source.stat(skillFilePath);
                      return (
                        skillFileStat.type === 'file' && skillFileStat.modifiedAt.getTime() > this.#lastDiscoveryTime
                      );
                    } catch {
                      // SKILL.md doesn't exist or can't be stat'd, skip
                    }
                  }
                } catch {
                  // Couldn't stat entry, skip it
                }
                return false;
              }),
            );
            if (statResults.some(stale => stale)) {
              return true;
            }
          }
        } catch {
          // Couldn't stat path (doesn't exist or error), skip to next
          continue;
        }
      }
    }

    return false;
  }

  /**
   * Parse a SKILL.md file
   */
  async #parseSkillFile(filePath: string, dirName: string, source: ContentSource): Promise<InternalSkill> {
    const rawContent = await this.#source.readFile(filePath);
    const content = typeof rawContent === 'string' ? rawContent : rawContent.toString('utf-8');

    const { metadata: frontmatter, instructions: body } = extractSkillFrontmatter(content);

    // Extract required fields
    // Get skill directory path (parent of SKILL.md) - needed for SkillMetadata
    const skillPath = this.#getParentPath(filePath);

    const metadata: SkillMetadata = {
      ...frontmatter,
      path: skillPath,
    };

    // Validate if enabled (includes token/line count warnings)
    if (this.#validateOnLoad) {
      const validation = this.#validateSkillMetadata(metadata, dirName, body);
      if (!validation.valid) {
        throw new Error(`Invalid skill metadata in ${filePath}:\n${validation.errors.join('\n')}`);
      }
    }

    if (
      this.#skillDescriptionOverflow === 'truncate' &&
      typeof metadata.description === 'string' &&
      metadata.description.length > SKILL_LIMITS.MAX_DESCRIPTION_LENGTH
    ) {
      metadata.description = metadata.description.slice(0, SKILL_LIMITS.MAX_DESCRIPTION_LENGTH);
    }

    // Discover reference, script, and asset files (parallel — independent subdirs)
    const [references, scripts, assets] = await Promise.all([
      this.#discoverFilesInSubdir(skillPath, 'references'),
      this.#discoverFilesInSubdir(skillPath, 'scripts'),
      this.#discoverFilesInSubdir(skillPath, 'assets'),
    ]);

    // Build indexable content (instructions + references)
    const indexableContent = await this.#buildIndexableContent(body, skillPath, references);

    return {
      ...metadata,
      instructions: body,
      source,
      references,
      scripts,
      assets,
      indexableContent,
    };
  }

  /**
   * Validate skill metadata (delegates to shared validation function)
   */
  #validateSkillMetadata(
    metadata: SkillMetadata,
    dirName: string,
    instructions?: string,
  ): { valid: boolean; errors: string[]; warnings: string[] } {
    const result = validateSkillMetadata({
      metadata,
      directoryName: dirName,
      instructions,
      descriptionOverflow: this.#skillDescriptionOverflow,
    });

    // Log warnings if any
    if (result.warnings.length > 0) {
      for (const warning of result.warnings) {
        console.warn(`[WorkspaceSkills] ${metadata.name}: ${warning}`);
      }
    }

    return result;
  }

  /**
   * Discover files in a subdirectory of a skill (references/, scripts/, assets/)
   */
  async #discoverFilesInSubdir(skillPath: string, subdir: 'references' | 'scripts' | 'assets'): Promise<string[]> {
    const subdirPath = this.#joinPath(skillPath, subdir);
    const files: string[] = [];

    if (!(await this.#source.exists(subdirPath))) {
      return files;
    }

    try {
      await this.#walkDirectory(subdirPath, subdirPath, (relativePath: string) => {
        files.push(relativePath);
      });
    } catch {
      // Failed to read subdirectory
    }

    return files;
  }

  /**
   * Walk a directory recursively and call callback for each file.
   * Limited to maxDepth (default 20) to prevent stack overflow on deep hierarchies.
   */
  async #walkDirectory(
    basePath: string,
    dirPath: string,
    callback: (relativePath: string) => void,
    depth: number = 0,
    maxDepth: number = 20,
  ): Promise<void> {
    if (depth >= maxDepth) {
      return;
    }

    const entries = await this.#source.readdir(dirPath);

    for (const entry of entries) {
      const entryPath = this.#joinPath(dirPath, entry.name);

      if (entry.type === 'directory' && !entry.isSymlink) {
        await this.#walkDirectory(basePath, entryPath, callback, depth + 1, maxDepth);
      } else {
        // Get relative path from base
        const relativePath = entryPath.substring(basePath.length + 1);
        callback(relativePath);
      }
    }
  }

  /**
   * Build indexable content from instructions and references
   */
  async #buildIndexableContent(instructions: string, skillPath: string, references: string[]): Promise<string> {
    const parts = [instructions];

    // Read all reference files in parallel (independent reads, order preserved by map)
    const refContents = await Promise.all(
      references.map(async refPath => {
        const fullPath = this.#joinPath(skillPath, 'references', refPath);
        try {
          const rawContent = await this.#source.readFile(fullPath);
          return typeof rawContent === 'string' ? rawContent : rawContent.toString('utf-8');
        } catch {
          return null; // Skip files that can't be read
        }
      }),
    );

    for (const content of refContents) {
      if (content !== null) parts.push(content);
    }

    return parts.join('\n\n');
  }

  #searchDocumentId(skillPath: string, source: string): string {
    const id = `skill:${skillPath}:${source}`;
    return this.#searchNamespace ? `${SKILL_SCOPE_DOCUMENT_PREFIX}${this.#searchNamespace}:${id}` : id;
  }

  /**
   * Remove a skill's entries from the search index.
   */
  async #removeSkillFromIndex(skill: InternalSkill): Promise<void> {
    if (!this.#searchEngine?.remove) return;

    const ids = [
      this.#searchDocumentId(skill.path, 'SKILL.md'),
      this.#searchDocumentId(skill.path, SKILL_METADATA_SOURCE),
      ...skill.references.map(r => this.#searchDocumentId(skill.path, r)),
    ];
    for (const id of ids) {
      try {
        await this.#searchEngine.remove(id);
        this.#sharedSearchState.documentIds.delete(id);
      } catch {
        // Best-effort removal; entry may already be gone
      }
    }
  }

  /**
   * Infer the ContentSource for a skill path by matching against resolved paths.
   */
  #inferSource(skillPath: string): ContentSource {
    for (const rp of this.#resolvedPaths) {
      if (skillPath === rp || skillPath.startsWith(rp + '/')) {
        return this.#determineSource(rp);
      }
    }
    return this.#determineSource(skillPath);
  }

  /**
   * Index a skill for search
   */
  async #indexSkill(skill: InternalSkill): Promise<void> {
    // A released view must not write under its namespace until re-admitted;
    // an in-flight reconcile racing an eviction would otherwise leak documents.
    if (!this.#searchEngine || this.#indexReleased) return;

    // Index the main skill instructions
    const skillDocumentId = this.#searchDocumentId(skill.path, 'SKILL.md');
    await this.#searchEngine.index({
      id: skillDocumentId,
      content: skill.instructions,
      metadata: {
        skillPath: skill.path,
        source: 'SKILL.md',
        ...(this.#searchNamespace ? { skillScope: this.#searchNamespace } : {}),
      },
    });
    this.#sharedSearchState.documentIds.add(skillDocumentId);

    // Index name + description as their own document so searches can find a
    // skill by what it is for. Kept separate from the body so body line ranges
    // stay accurate; shares source 'SKILL.md' so results de-dup per skill.
    const metadataDocumentId = this.#searchDocumentId(skill.path, SKILL_METADATA_SOURCE);
    await this.#searchEngine.index({
      id: metadataDocumentId,
      content: `${skill.name}\n${skill.description}`,
      metadata: {
        skillPath: skill.path,
        source: 'SKILL.md',
        ...(this.#searchNamespace ? { skillScope: this.#searchNamespace } : {}),
      },
    });
    this.#sharedSearchState.documentIds.add(metadataDocumentId);

    // Index each reference file in parallel (independent reads + index calls)
    await Promise.all(
      skill.references.map(async refPath => {
        const fullPath = this.#joinPath(skill.path, 'references', refPath);
        try {
          const rawContent = await this.#source.readFile(fullPath);
          const content = typeof rawContent === 'string' ? rawContent : rawContent.toString('utf-8');
          const referenceDocumentId = this.#searchDocumentId(skill.path, refPath);
          await this.#searchEngine!.index({
            id: referenceDocumentId,
            content,
            metadata: {
              skillPath: skill.path,
              source: `references/${refPath}`,
              ...(this.#searchNamespace ? { skillScope: this.#searchNamespace } : {}),
            },
          });
          this.#sharedSearchState.documentIds.add(referenceDocumentId);
        } catch {
          // Skip files that can't be read
        }
      }),
    );

    // Released while the writes above were in flight: take them back out so
    // the evicted namespace holds nothing.
    if (this.#indexReleased) {
      await this.#removeSkillFromIndex(skill);
    }
  }

  /**
   * Simple text search fallback when no search engine is configured
   */
  async #simpleSearch(query: string, options: SkillSearchOptions): Promise<SkillSearchResult[]> {
    const { topK = 5, skillNames, includeReferences = true } = options;

    const skills: Skill[] = [];
    for (const candidates of this.#skills.values()) {
      for (const skill of await this.#searchCandidates(candidates)) {
        if (!skillNames || skillNames.includes(skill.name)) skills.push(skill);
      }
    }

    // Score by the share of query words found (case-insensitive), so keyword
    // queries rank skills instead of needing every word or the exact phrase.
    // Words found in the name or description count double: they say what the
    // skill is for. Words of one or two letters ("a", "do") appear in almost
    // every skill, so they're ignored unless the query has nothing longer, or
    // the word is part of a skill's name ("ci", "pr", "db").
    const nameWords = new Set(skills.flatMap(skill => skill.name.toLowerCase().split(/[-_\s]+/)));
    const allTerms = [
      ...new Set(
        query
          .toLowerCase()
          .split(/\s+/)
          // "review," or "(test)" should match "review" and "test"
          .map(word => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
          .filter(Boolean),
      ),
    ];
    const longTerms = allTerms.filter(term => term.length > 2 || nameWords.has(term));
    const terms = longTerms.length > 0 ? longTerms : allTerms;

    if (terms.length === 0) {
      return this.#listSkillDocuments(skills, topK, includeReferences);
    }

    const skillHits: SkillSearchResult[] = [];
    for (const skill of skills) {
      const lowerAbout = `${skill.name}\n${skill.description}`.toLowerCase();
      const lowerBody = skill.instructions.toLowerCase();
      let aboutMatches = 0;
      let weighted = 0;
      for (const term of terms) {
        if (lowerAbout.includes(term)) {
          aboutMatches++;
          weighted += 1;
        } else if (lowerBody.includes(term)) {
          weighted += 0.5;
        }
      }
      if (weighted > 0) {
        skillHits.push({
          skillName: skill.name,
          skillPath: skill.path,
          source: 'SKILL.md',
          // Preview the description when it matched: it says what the skill is for
          content: aboutMatches > 0 ? skill.description : skill.instructions.substring(0, 200),
          score: weighted / terms.length,
        });
      }
    }
    // Stable sort keeps discovery order for equal scores
    skillHits.sort((a, b) => b.score - a.score);

    // Reference files are read from the filesystem, which may be remote, so read
    // as few as possible. A reference scores at most 0.5, so skip them when topK
    // skills already score higher. Otherwise read the best-matching skills'
    // references first and stop after topK reference hits.
    const referenceHits: SkillSearchResult[] = [];
    if (includeReferences && skillHits.filter(hit => hit.score > 0.5).length < topK) {
      const skillsByPath = new Map(skills.map(skill => [skill.path, skill]));
      const byRank = skillHits.map(hit => skillsByPath.get(hit.skillPath)!);
      for (const hit of skillHits) skillsByPath.delete(hit.skillPath);
      byRank.push(...skillsByPath.values());
      search: for (const skill of byRank) {
        for (const refPath of skill.references) {
          const content = await this.#readReference(skill.path, `references/${refPath}`);
          if (!content) continue;
          const lower = content.toLowerCase();
          const matched = terms.filter(term => lower.includes(term)).length;
          if (matched === 0) continue;
          referenceHits.push({
            skillName: skill.name,
            skillPath: skill.path,
            source: `references/${refPath}`,
            content: content.substring(0, 200),
            score: (0.5 * matched) / terms.length,
          });
          if (referenceHits.length >= topK) break search;
        }
      }
    }

    return [...skillHits, ...referenceHits].sort((a, b) => b.score - a.score).slice(0, topK);
  }

  /** Empty-query search: every skill and reference file, in discovery order. */
  async #listSkillDocuments(skills: Skill[], topK: number, includeReferences: boolean): Promise<SkillSearchResult[]> {
    const results: SkillSearchResult[] = [];
    for (const skill of skills) {
      if (results.length >= topK) break;
      results.push({
        skillName: skill.name,
        skillPath: skill.path,
        source: 'SKILL.md',
        content: skill.instructions.substring(0, 200),
        score: 1,
      });
      if (!includeReferences) continue;
      for (const refPath of skill.references) {
        if (results.length >= topK) break;
        const content = await this.#readReference(skill.path, `references/${refPath}`);
        if (content) {
          results.push({
            skillName: skill.name,
            skillPath: skill.path,
            source: `references/${refPath}`,
            content: content.substring(0, 200),
            score: 0.8,
          });
        }
      }
    }
    return results;
  }

  /**
   * Determine the source type based on the path
   */
  #determineSource(skillsPath: string): ContentSource {
    // Use path segment matching to avoid false positives (e.g., my-node_modules).
    // Consumer-supplied absolute paths may use either separator ('\' on Windows).
    const segments = splitPathSegments(skillsPath);
    if (segments.includes('node_modules')) {
      return { type: 'external', packagePath: skillsPath };
    }
    const normalized = skillsPath.replace(/\\/g, '/');
    if (normalized.includes('/.mastra/skills') || normalized.startsWith('.mastra/skills')) {
      return { type: 'managed', mastraPath: skillsPath };
    }
    return { type: 'local', projectPath: skillsPath };
  }

  /**
   * Join path segments (workspace paths use forward slashes)
   */
  #joinPath(...segments: string[]): string {
    return segments
      .map((seg, i) => (i === 0 ? stripTrailingSlashes(seg) : stripLeadingAndTrailingSlashes(seg)))
      .filter(Boolean)
      .join('/');
  }

  /**
   * Validate and normalize a relative path to prevent directory traversal.
   * Throws if the path contains traversal segments (..) or is absolute.
   */
  #assertRelativePath(input: string, label: string): string {
    const normalized = input.replace(/\\/g, '/');
    const segments = normalized.split('/').filter(seg => Boolean(seg) && seg !== '.');
    if (normalized.startsWith('/') || segments.some(seg => seg === '..')) {
      throw new Error(`Invalid ${label} path: ${input}`);
    }
    return segments.join('/');
  }

  /**
   * Get parent path
   */
  #getParentPath(path: string): string {
    const lastSlash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    return lastSlash > 0 ? path.substring(0, lastSlash) : '/';
  }
}

// =============================================================================
// ResolvedSourceWorkspaceSkills
// =============================================================================

/**
 * Resolves the skill source per request (e.g. from a dynamic workspace
 * filesystem resolver).
 */
export type SkillSourceResolver = (context: SkillsContext) => Promise<SkillSourceInterface> | SkillSourceInterface;

export interface ResolvedSourceWorkspaceSkillsConfig extends Omit<
  WorkspaceSkillsImplConfig,
  'source' | 'searchEngine' | 'searchNamespace' | 'sharedSearchState'
> {
  /** Resolves the skill source for a request. */
  source: SkillSourceResolver;
  /** Search engine whose documents can be removed when a resolved source is evicted. */
  searchEngine?: RemovableSkillSearchEngine;
  /**
   * Maximum number of resolved sources to keep discovery caches and search
   * documents for. Least-recently-used sources beyond this are evicted and
   * their search documents removed. Defaults to 16.
   */
  maxCachedSources?: number;
}

const DEFAULT_MAX_CACHED_SOURCES = 16;
let nextResolvedSkillsOwnerId = 0;

/**
 * WorkspaceSkills backed by a per-request skill source.
 *
 * `getScoped()` resolves the source for the request and returns a
 * `WorkspaceSkillsImpl` bound to it. Views are cached per resolved source
 * instance and per request context. Sources are keyed by object identity only
 * (never by a user-supplied `id`) so two tenants can never share a view by
 * accident. Each source gets its own search namespace so same-named skills
 * from different sources never bleed into each other's search results.
 *
 * The per-source cache is a bounded LRU: when a source is evicted, every
 * document it indexed into the shared search engine is removed, so a resolver
 * that returns a new filesystem on every request cannot grow the index
 * without bound. An evicted view that is still in use re-admits itself (and
 * re-indexes) on its next search, so callers never observe missing results.
 * Resolvers that return a stable instance per tenant keep that tenant's
 * discovery cache warm across requests.
 *
 * Calls made directly on this instance (without `getScoped`) resolve the
 * source with an empty context, mirroring how workspace tools resolve the
 * filesystem when no request context is available.
 */
export class ResolvedSourceWorkspaceSkills implements WorkspaceSkills {
  readonly #resolver: SkillSourceResolver;
  readonly #config: Omit<ResolvedSourceWorkspaceSkillsConfig, 'source' | 'maxCachedSources'>;
  readonly #maxCachedSources: number;
  readonly #ownerId = nextResolvedSkillsOwnerId++;
  readonly #sharedSearchState: SharedSearchState = { documentIds: new Set() };

  readonly #scopedByRequest = new WeakMap<object, Promise<WorkspaceSkills>>();
  /** Map insertion order doubles as LRU order; hits re-insert. */
  readonly #bySource = new Map<SkillSourceInterface, WorkspaceSkillsImpl>();
  #nextSourceId = 0;

  constructor(config: ResolvedSourceWorkspaceSkillsConfig) {
    const { source, maxCachedSources, ...rest } = config;
    this.#resolver = source;
    this.#config = rest;
    if (rest.searchEngine && typeof rest.searchEngine.remove !== 'function') {
      throw new TypeError('ResolvedSourceWorkspaceSkills searchEngine must implement remove()');
    }
    if (maxCachedSources !== undefined && (!Number.isSafeInteger(maxCachedSources) || maxCachedSources < 1)) {
      throw new RangeError(`maxCachedSources must be a positive integer, received ${String(maxCachedSources)}`);
    }
    this.#maxCachedSources = maxCachedSources ?? DEFAULT_MAX_CACHED_SOURCES;
  }

  async getScoped(context?: SkillsContext): Promise<WorkspaceSkills> {
    const requestContext = context?.requestContext;
    if (requestContext && typeof requestContext === 'object') {
      const cached = this.#scopedByRequest.get(requestContext);
      if (cached) return cached;

      const scoped = this.#createScoped(context).catch(error => {
        this.#scopedByRequest.delete(requestContext);
        throw error;
      });
      this.#scopedByRequest.set(requestContext, scoped);
      return scoped;
    }

    return this.#createScoped(context ?? {});
  }

  async #createScoped(context: SkillsContext): Promise<WorkspaceSkills> {
    const source = await this.#resolver(context);

    let impl = this.#bySource.get(source);
    if (impl) {
      await this.#admit(source, impl);
    } else {
      impl = new WorkspaceSkillsImpl({
        ...this.#config,
        source,
        searchNamespace: `owner-${this.#ownerId}/source-${this.#nextSourceId++}`,
        sharedSearchState: this.#sharedSearchState,
        // A view evicted from the LRU may still be held by a caller (or by a
        // request-context cache). When it next needs its search documents it
        // re-admits itself here before re-indexing, so the bound still holds
        // and live views never silently lose search.
        onIndexReadmit: () => this.#admit(source, impl!),
        onIndexIdle: () => this.#trimOverflow(),
      });
      await this.#admit(source, impl);
    }

    return impl.getScoped(context);
  }

  /**
   * Insert or bump a source to most-recently-used, evicting overflow.
   *
   * Only idle views are evicted: a view inside an in-flight search/refresh
   * keeps its documents until it finishes, so concurrent live views beyond the
   * bound still return results. The cache may therefore briefly exceed
   * `maxCachedSources` under concurrency; it settles back on the next admit.
   */
  async #admit(source: SkillSourceInterface, impl: WorkspaceSkillsImpl): Promise<void> {
    this.#bySource.delete(source);
    this.#bySource.set(source, impl);
    await this.#trimOverflow(impl);
  }

  /** Release least-recently-used idle views until the cache is within bound. */
  async #trimOverflow(keep?: WorkspaceSkillsImpl): Promise<void> {
    let overflow = this.#bySource.size - this.#maxCachedSources;
    for (const [candidateSource, candidate] of [...this.#bySource]) {
      if (overflow <= 0) break;
      if (candidate === keep || candidate.isIndexBusy) continue;
      this.#bySource.delete(candidateSource);
      overflow--;
      await candidate.releaseSearchIndex();
    }
  }

  async list(): Promise<SkillMetadata[]> {
    return (await this.getScoped()).list();
  }

  async get(name: string): Promise<Skill | null> {
    return (await this.getScoped()).get(name);
  }

  async has(name: string): Promise<boolean> {
    return (await this.getScoped()).has(name);
  }

  async refresh(): Promise<void> {
    return (await this.getScoped()).refresh();
  }

  async maybeRefresh(context?: SkillsContext): Promise<void> {
    return (await this.getScoped(context)).maybeRefresh(context);
  }

  async search(query: string, options?: SkillSearchOptions): Promise<SkillSearchResult[]> {
    return (await this.getScoped()).search(query, options);
  }

  async getReference(skillName: string, referencePath: string): Promise<string | null> {
    return (await this.getScoped()).getReference(skillName, referencePath);
  }

  async getScript(skillName: string, scriptPath: string): Promise<string | null> {
    return (await this.getScoped()).getScript(skillName, scriptPath);
  }

  async getAsset(skillName: string, assetPath: string): Promise<Buffer | null> {
    return (await this.getScoped()).getAsset(skillName, assetPath);
  }

  async listReferences(skillName: string): Promise<string[]> {
    return (await this.getScoped()).listReferences(skillName);
  }

  async listScripts(skillName: string): Promise<string[]> {
    return (await this.getScoped()).listScripts(skillName);
  }

  async listAssets(skillName: string): Promise<string[]> {
    return (await this.getScoped()).listAssets(skillName);
  }
}

/**
 * Whether an error is a Node `ERR_INVALID_ARG*` error (e.g. a non-string path
 * handed to `fs`/`path`). Only coded errors qualify: a bare `TypeError` can also
 * come from `fetch` network failures in fetch-backed content sources, which must
 * keep the warn-and-continue path.
 */
function isProgrammingError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.startsWith('ERR_INVALID_ARG');
}

/**
 * Split a path into segments, tolerating both POSIX (`/`) and Windows (`\`)
 * separators. Workspace-internal paths use forward slashes, but consumer-supplied
 * absolute paths (e.g. via `new Workspace({ skills: [...] })`) may use backslashes
 * on Windows.
 */
function splitPathSegments(path: string): string[] {
  return path.split(/[\\/]+/);
}

/**
 * Whether a path points directly at a `SKILL.md` file, tolerating both separators.
 */
function isSkillFilePath(path: string): boolean {
  return path === 'SKILL.md' || /[\\/]SKILL\.md$/.test(path);
}

function stripTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47 /* "/" */) {
    end--;
  }
  return end === s.length ? s : s.slice(0, end);
}

function stripLeadingAndTrailingSlashes(s: string): string {
  let start = 0;
  while (start < s.length && s.charCodeAt(start) === 47 /* "/" */) {
    start++;
  }
  let end = s.length;
  while (end > start && s.charCodeAt(end - 1) === 47 /* "/" */) {
    end--;
  }
  return start === 0 && end === s.length ? s : s.slice(start, end);
}
