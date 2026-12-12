import type { StorageOrderBy, ThreadOrderBy, ThreadSortDirection } from '../types';
import { StorageDomain } from './base';

// ============================================================================
// Version Resolution Options
// ============================================================================

/**
 * Options for resolving which version of an entity to use.
 * Either pick by status (draft/published/archived) or by a specific version ID — not both.
 */
export type VersionResolutionOptions =
  | { status?: 'draft' | 'published' | 'archived'; versionId?: never }
  | { versionId: string; status?: never };

// ============================================================================
// Generic Version Types
// ============================================================================

/**
 * Base interface for version metadata fields that exist on every version row.
 * The `TFkField` parameter controls the name of the foreign key field.
 */
export interface VersionBase {
  /** UUID identifier for this version */
  id: string;
  /** Sequential version number (1, 2, 3, ...) */
  versionNumber: number;
  /** Array of field names that changed from the previous version */
  changedFields?: string[];
  /** Optional message describing the changes */
  changeMessage?: string;
  /** When this version was created */
  createdAt: Date;
}

/**
 * Base interface for version creation input.
 * Same as VersionBase but without the server-assigned `createdAt` timestamp.
 */
export interface CreateVersionInputBase extends Omit<VersionBase, 'createdAt'> {}

/**
 * Sort direction for version listings.
 */
export type VersionSortDirectionGeneric = ThreadSortDirection;

/**
 * Fields that can be used for ordering version listings.
 */
export type VersionOrderByGeneric = 'versionNumber' | 'createdAt';

/**
 * Input for listing versions with pagination and sorting.
 */
export interface ListVersionsInputBase {
  /** Page number (0-indexed) */
  page?: number;
  /**
   * Number of items per page, or `false` to fetch all records without pagination limit.
   * Defaults to 20 if not specified.
   */
  perPage?: number | false;
  /** Sorting options */
  orderBy?: {
    field?: VersionOrderByGeneric;
    direction?: VersionSortDirectionGeneric;
  };
}

/**
 * Output for listing versions with pagination info.
 */
export interface ListVersionsOutputBase<TVersion> {
  /** Array of versions for the current page */
  versions: TVersion[];
  /** Total number of versions */
  total: number;
  /** Current page number */
  page: number;
  /** Items per page */
  perPage: number | false;
  /** Whether there are more pages */
  hasMore: boolean;
}

// ============================================================================
// Entity base — the "thin record" must have these fields
// ============================================================================

export interface VersionedEntityBase {
  id: string;
  activeVersionId?: string;
}

// ============================================================================
// Constants for validation (shared across all versioned domains)
// ============================================================================

const ENTITY_ORDER_BY_SET: Record<ThreadOrderBy, true> = {
  createdAt: true,
  updatedAt: true,
};

const SORT_DIRECTION_SET: Record<ThreadSortDirection, true> = {
  ASC: true,
  DESC: true,
};

const VERSION_ORDER_BY_SET: Record<VersionOrderByGeneric, true> = {
  versionNumber: true,
  createdAt: true,
};

// ============================================================================
// VersionedStorageDomain — generic base class
// ============================================================================

/**
 * Generic base class for versioned storage domains (agents, prompt blocks, scorer definitions).
 *
 * Type parameters:
 * - `TEntity`       — Thin record type (e.g. StorageAgentType)
 * - `TSnapshot`     — Snapshot config type (e.g. StorageAgentSnapshotType)
 * - `TResolved`     — Entity + snapshot merged (e.g. StorageResolvedAgentType)
 * - `TVersion`      — Version row (e.g. AgentVersion)
 * - `TCreateVersion` — Input for creating a version
 * - `TListVersionsInput` — Input for listing versions
 * - `TListVersionsOutput` — Output for listing versions
 * - `TCreateInput`  — Input for creating an entity
 * - `TUpdateInput`  — Input for updating an entity
 * - `TListInput`    — Input for listing entities
 * - `TListOutput`   — Output for listing entities (paginated thin records)
 * - `TListResolvedOutput` — Output for listing resolved entities
 */
export abstract class VersionedStorageDomain<
  TEntity extends VersionedEntityBase,
  TSnapshot,
  TResolved extends TEntity,
  TVersion extends VersionBase,
  TCreateVersion extends CreateVersionInputBase,
  TListVersionsInput extends ListVersionsInputBase,
  TListVersionsOutput extends ListVersionsOutputBase<TVersion>,
  TCreateInput,
  TUpdateInput,
  TListInput,
  TListOutput,
  TListResolvedOutput,
> extends StorageDomain {
  /**
   * The key name used in list outputs (e.g. 'agents', 'promptBlocks', 'scorerDefinitions').
   * Subclasses must provide this so the generic resolution logic can build the correct output shape.
   */
  protected abstract readonly listKey: string;

  /**
   * The set of version metadata field names (including the FK field) to strip
   * when extracting snapshot config from a version row.
   * e.g. ['id', 'agentId', 'versionNumber', 'changedFields', 'changeMessage', 'createdAt']
   */
  protected abstract readonly versionMetadataFields: string[];

  // ==========================================================================
  // Entity CRUD (abstract — implemented by concrete store classes)
  // ==========================================================================

  abstract getById(id: string): Promise<TEntity | null>;
  abstract create(input: TCreateInput): Promise<TEntity>;
  abstract update(input: TUpdateInput): Promise<TEntity>;
  abstract delete(id: string): Promise<void>;
  abstract list(args?: TListInput): Promise<TListOutput>;

  // ==========================================================================
  // Version methods (abstract — implemented by concrete store classes)
  // ==========================================================================

  abstract createVersion(input: TCreateVersion): Promise<TVersion>;
  abstract getVersion(id: string): Promise<TVersion | null>;
  abstract getVersionByNumber(entityId: string, versionNumber: number): Promise<TVersion | null>;
  abstract getLatestVersion(entityId: string): Promise<TVersion | null>;
  abstract listVersions(input: TListVersionsInput): Promise<TListVersionsOutput>;
  abstract deleteVersion(id: string): Promise<void>;
  abstract deleteVersionsByParentId(entityId: string): Promise<void>;
  abstract countVersions(entityId: string): Promise<number>;

  /**
   * Fetches multiple versions by ID in one call, so that a caller has one seam to batch through.
   * The default implementation issues one `getVersion()` per ID; adapters backed by a database can
   * override this with a single batched query (e.g. `WHERE id IN (...)`), and the PostgreSQL and
   * LibSQL agent and skill stores do. A caller must not assume the call is one query: it is batched
   * only where an adapter says so.
   * Missing IDs are omitted from the result and order is unspecified.
   */
  async getVersions(ids: string[]): Promise<TVersion[]> {
    if (ids.length === 0) {
      return [];
    }
    const results: (TVersion | null)[] = await Promise.all(ids.map(id => this.getVersion(id)));
    return results.filter((version): version is TVersion => version !== null);
  }

  /**
   * Fetches the latest version of each of the given entities in a single call, keyed by entity id.
   * Entities that have no version are absent from the map.
   *
   * The default implementation issues one `getLatestVersion()` per entity. The PostgreSQL and
   * LibSQL agent stores override it with a single query, and the in-memory one answers it in a
   * single pass over the versions it holds; every other adapter, and every other domain, reads one
   * version per entity. A caller that needs a bounded read asks the adapter it runs on, rather than
   * assume one.
   */
  async getLatestVersions(entityIds: string[]): Promise<Map<string, TVersion>> {
    const latestVersions = new Map<string, TVersion>();

    if (entityIds.length === 0) {
      return latestVersions;
    }

    const versions = await Promise.all(entityIds.map(entityId => this.getLatestVersion(entityId)));
    versions.forEach((version, index) => {
      if (version) {
        latestVersions.set(entityIds[index]!, version);
      }
    });

    return latestVersions;
  }

  // ==========================================================================
  // Concrete resolution methods
  // ==========================================================================

  /**
   * Strips version metadata fields from a version row, leaving only snapshot config fields.
   */
  protected extractSnapshotConfig(version: TVersion): Partial<TSnapshot> {
    const result: Record<string, unknown> = {};
    const metadataSet = new Set(this.versionMetadataFields);

    for (const [key, value] of Object.entries(version)) {
      if (!metadataSet.has(key)) {
        result[key] = value;
      }
    }

    return result as Partial<TSnapshot>;
  }

  /**
   * Resolves an entity by merging its thin record with the active or latest version config.
   * - `{ status: 'draft' }` — resolve with the latest version.
   * - `{ status: 'published' }` (default) — resolve with the active version, falling back to latest.
   * - `{ versionId: '...' }` — resolve with a specific version by ID.
   */
  async getByIdResolved(id: string, options?: VersionResolutionOptions): Promise<TResolved | null> {
    const entity = await this.getById(id);

    if (!entity) {
      return null;
    }

    return this.resolveEntity(entity, options);
  }

  /**
   * Lists entities with version resolution.
   * When `status` is `'draft'`, each entity is resolved with its latest version.
   * When `status` is `'published'` (default), each entity is resolved with its active version.
   */
  async listResolved(args?: TListInput): Promise<TListResolvedOutput> {
    const result = await this.list(args);

    const status = (args as Record<string, unknown> | undefined)?.status as
      | 'draft'
      | 'published'
      | 'archived'
      | undefined;
    const entities = (result as Record<string, unknown>)[this.listKey] as TEntity[];

    let resolved: TResolved[];
    if (status === 'draft') {
      // Every row resolves with its latest version, read through the batched call rather than one
      // read per row.
      const latestVersions = await this.getLatestVersions(entities.map(entity => entity.id));
      resolved = entities.map(entity => {
        const latestVersion = latestVersions.get(entity.id);
        return latestVersion ? this.mergeVersion(entity, latestVersion) : (entity as unknown as TResolved);
      });
    } else {
      // Published/archived: batch-fetch all active versions in one call, then fall back
      // to the latest version only for entities whose active version is missing.
      const activeVersionIds = [
        ...new Set(entities.map(entity => entity.activeVersionId).filter((id): id is string => !!id)),
      ];
      const versions = await this.getVersions(activeVersionIds);
      const versionsById = new Map(versions.map(version => [version.id, version]));

      const resolvedByActiveVersion = new Map<string, TResolved>();
      const needingLatestVersion: TEntity[] = [];

      for (const entity of entities) {
        const activeVersion = entity.activeVersionId ? versionsById.get(entity.activeVersionId) : undefined;

        if (activeVersion) {
          resolvedByActiveVersion.set(entity.id, this.mergeVersion(entity, activeVersion));
          continue;
        }

        if (entity.activeVersionId) {
          this.logger?.warn?.(
            `Entity ${entity.id} has activeVersionId ${entity.activeVersionId} but version not found. Falling back to latest version.`,
          );
        }

        needingLatestVersion.push(entity);
      }

      // Every row that needs it is resolved from one batched read, not a read each.
      const latestVersions = await this.getLatestVersions(needingLatestVersion.map(entity => entity.id));

      resolved = entities.map(entity => {
        const resolvedByActive = resolvedByActiveVersion.get(entity.id);
        if (resolvedByActive) {
          return resolvedByActive;
        }

        const latestVersion = latestVersions.get(entity.id);
        return latestVersion ? this.mergeVersion(entity, latestVersion) : (entity as unknown as TResolved);
      });
    }

    return {
      ...result,
      [this.listKey]: resolved,
    } as TListResolvedOutput;
  }

  /**
   * Lists entities resolved with their latest version — the version a draft-resolved read returns,
   * and the one a stored-agent list shows.
   *
   * The row filter and the version each row resolves with are separate here: `args` selects rows
   * (asked for no `status`, it lists every row whatever its status), and each row then resolves
   * with its latest version. `listResolved` instead filters rows by the status it is given and
   * resolves them with their active version, which is why a list that shows the version an author
   * is working on needs this method.
   *
   * The versions are read in one call ({@link getLatestVersions}) rather than one per row; whether
   * that call is one query is the adapter's, as documented there.
   */
  async listResolvedLatest(args?: TListInput): Promise<TListResolvedOutput> {
    const result = await this.list(args);
    const entities = (result as Record<string, unknown>)[this.listKey] as TEntity[];

    if (entities.length === 0) {
      return result as TListResolvedOutput;
    }

    const latestVersions = await this.getLatestVersions(entities.map(entity => entity.id));

    return {
      ...result,
      [this.listKey]: entities.map(entity => {
        const latestVersion = latestVersions.get(entity.id);
        return latestVersion ? this.mergeVersion(entity, latestVersion) : (entity as unknown as TResolved);
      }),
    } as TListResolvedOutput;
  }

  /**
   * Resolves a single entity by merging it with its active or latest version.
   * - `{ versionId: '...' }` — resolve with a specific version by ID.
   * - `{ status: 'published' }` (default) — use activeVersionId, fall back to latest.
   * - `{ status: 'draft' }` — always use the latest version.
   */
  protected async resolveEntity(entity: TEntity, options?: VersionResolutionOptions): Promise<TResolved> {
    const status = options?.status || 'published';
    let version: TVersion | null = null;

    if (options?.versionId) {
      // Specific version resolution: fetch by exact version ID
      version = await this.getVersion(options.versionId);
    } else if (status === 'draft') {
      // Draft resolution: always use the latest version (which may be ahead of activeVersionId)
      version = await this.getLatestVersion(entity.id);
    } else {
      // Published/archived resolution: use activeVersionId, fall back to latest
      if (entity.activeVersionId) {
        version = await this.getVersion(entity.activeVersionId);

        if (!version) {
          this.logger?.warn?.(
            `Entity ${entity.id} has activeVersionId ${entity.activeVersionId} but version not found. Falling back to latest version.`,
          );
        }
      }

      if (!version) {
        version = await this.getLatestVersion(entity.id);
      }
    }

    return version ? this.mergeVersion(entity, version) : (entity as unknown as TResolved);
  }

  /**
   * Merges an entity's thin record with a version's snapshot config.
   */
  protected mergeVersion(entity: TEntity, version: TVersion): TResolved {
    const snapshotConfig = this.extractSnapshotConfig(version);
    return {
      ...entity,
      ...snapshotConfig,
      resolvedVersionId: version.id,
    } as unknown as TResolved;
  }

  // ==========================================================================
  // Protected Helper Methods
  // ==========================================================================

  protected parseOrderBy(
    orderBy?: StorageOrderBy,
    defaultDirection: ThreadSortDirection = 'DESC',
  ): { field: ThreadOrderBy; direction: ThreadSortDirection } {
    return {
      field: orderBy?.field && orderBy.field in ENTITY_ORDER_BY_SET ? orderBy.field : 'createdAt',
      direction: orderBy?.direction && orderBy.direction in SORT_DIRECTION_SET ? orderBy.direction : defaultDirection,
    };
  }

  protected parseVersionOrderBy(
    orderBy?: TListVersionsInput['orderBy'],
    defaultDirection: VersionSortDirectionGeneric = 'DESC',
  ): { field: VersionOrderByGeneric; direction: VersionSortDirectionGeneric } {
    return {
      field: orderBy?.field && orderBy.field in VERSION_ORDER_BY_SET ? orderBy.field : 'versionNumber',
      direction: orderBy?.direction && orderBy.direction in SORT_DIRECTION_SET ? orderBy.direction : defaultDirection,
    };
  }
}
