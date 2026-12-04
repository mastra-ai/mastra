import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import {
  SkillsStorage,
  createStorageErrorId,
  normalizePerPage,
  calculatePagination,
  TABLE_SKILLS,
  TABLE_SKILL_VERSIONS,
  TABLE_SCHEMAS,
  TABLE_FAVORITES,
} from '@mastra/core/storage';
import type {
  StorageSkillType,
  StorageCreateSkillInput,
  StorageUpdateSkillInput,
  StorageListSkillsInput,
  StorageListSkillsOutput,
  CreateIndexOptions,
} from '@mastra/core/storage';
import type {
  SkillVersion,
  CreateSkillVersionInput,
  ListSkillVersionsInput,
  ListSkillVersionsOutput,
} from '@mastra/core/storage/domains/skills';
import { skillSnapshotFieldValuesEqual } from '@mastra/core/storage/domains/skills';
import { schemaNamePrefix } from '../../../shared/schema-name';
import { PgDB, resolvePgConfig, generateTableSQL, generateIndexSQL } from '../../db';
import type { DbClient, PgDomainConfig } from '../../db';
import { normalizeDefaultIndexNames } from '../../db/constraint-utils';
import { toPgJson } from '../../db/sanitize-json';
import { getTableName, getSchemaName, parseJsonResilient } from '../utils';

const SNAPSHOT_FIELDS = [
  'name',
  'description',
  'instructions',
  'license',
  'compatibility',
  'source',
  'references',
  'scripts',
  'assets',
  'files',
  'metadata',
  'tree',
] as const;

export class SkillsPG extends SkillsStorage {
  #db: PgDB;
  #schema: string;
  #skipDefaultIndexes?: boolean;
  #indexes?: CreateIndexOptions[];

  static readonly MANAGED_TABLES = [TABLE_SKILLS, TABLE_SKILL_VERSIONS] as const;

  constructor(config: PgDomainConfig) {
    super();
    const { client, readClient, schemaName, skipDefaultIndexes, indexes } = resolvePgConfig(config);
    this.#db = new PgDB({ client, readClient, schemaName, skipDefaultIndexes });
    this.#schema = schemaName || 'public';
    this.#skipDefaultIndexes = skipDefaultIndexes;
    this.#indexes = indexes?.filter(idx => (SkillsPG.MANAGED_TABLES as readonly string[]).includes(idx.table));
  }

  static getDefaultIndexDefs(schemaPrefix: string): CreateIndexOptions[] {
    return normalizeDefaultIndexNames([
      {
        name: `${schemaPrefix}idx_skill_versions_skill_version`,
        table: TABLE_SKILL_VERSIONS,
        columns: ['skillId', 'versionNumber'],
        unique: true,
      },
    ]);
  }

  static getExportDDL(schemaName?: string): string[] {
    const statements: string[] = [];
    const parsedSchema = schemaName ? schemaNamePrefix(schemaName) : '';
    const schemaPrefix = parsedSchema && parsedSchema !== 'public' ? `${parsedSchema}_` : '';

    for (const tableName of SkillsPG.MANAGED_TABLES) {
      statements.push(
        generateTableSQL({
          tableName,
          schema: TABLE_SCHEMAS[tableName],
          schemaName,
          includeAllConstraints: true,
        }),
      );
    }

    for (const idx of SkillsPG.getDefaultIndexDefs(schemaPrefix)) {
      statements.push(generateIndexSQL(idx, schemaName));
    }

    return statements;
  }

  getDefaultIndexDefinitions(): CreateIndexOptions[] {
    const schemaPrefix = this.#schema !== 'public' ? `${schemaNamePrefix(this.#schema)}_` : '';
    return SkillsPG.getDefaultIndexDefs(schemaPrefix);
  }

  async createDefaultIndexes(): Promise<void> {
    if (this.#skipDefaultIndexes) {
      return;
    }
    for (const indexDef of this.getDefaultIndexDefinitions()) {
      try {
        await this.#db.createIndex(indexDef);
      } catch {
        // Indexes are performance optimizations, continue on failure
      }
    }
  }

  async init(): Promise<void> {
    await this.#db.createTable({
      tableName: TABLE_SKILLS,
      schema: TABLE_SCHEMAS[TABLE_SKILLS],
    });
    await this.#db.createTable({
      tableName: TABLE_SKILL_VERSIONS,
      schema: TABLE_SCHEMAS[TABLE_SKILL_VERSIONS],
    });
    // Add new columns for backwards compatibility with intermediate schema versions
    await this.#db.alterTable({
      tableName: TABLE_SKILLS,
      schema: TABLE_SCHEMAS[TABLE_SKILLS],
      ifNotExists: ['visibility', 'favoriteCount'],
    });
    await this.#db.alterTable({
      tableName: TABLE_SKILL_VERSIONS,
      schema: TABLE_SCHEMAS[TABLE_SKILL_VERSIONS],
      ifNotExists: ['files'],
    });
    await this.createDefaultIndexes();
    await this.createCustomIndexes();
  }

  async createCustomIndexes(): Promise<void> {
    if (!this.#indexes || this.#indexes.length === 0) {
      return;
    }
    for (const indexDef of this.#indexes) {
      try {
        await this.#db.createIndex(indexDef);
      } catch (error) {
        this.logger?.warn?.(`Failed to create custom index ${indexDef.name}:`, error);
      }
    }
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#db.clearTable({ tableName: TABLE_SKILL_VERSIONS });
    await this.#db.clearTable({ tableName: TABLE_SKILLS });
  }

  // ==========================================================================
  // Skill CRUD Methods
  // ==========================================================================

  async getById(id: string): Promise<StorageSkillType | null> {
    return this.#getById(this.#db.readClient, id);
  }

  /**
   * Same lookup against an explicit client. Mutation paths pass the writer so a
   * lagging read replica cannot yield stale or missing rows mid-update.
   */
  async #getById(client: DbClient, id: string): Promise<StorageSkillType | null> {
    try {
      const tableName = getTableName({ indexName: TABLE_SKILLS, schemaName: getSchemaName(this.#schema) });
      const result = await client.oneOrNone(`SELECT * FROM ${tableName} WHERE id = $1`, [id]);

      if (!result) {
        return null;
      }

      return this.parseSkillRow(result);
    } catch (error) {
      if (error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'GET_SKILL_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { skillId: id },
        },
        error,
      );
    }
  }

  async create(input: { skill: StorageCreateSkillInput }): Promise<StorageSkillType> {
    const { skill } = input;
    let draftInserted = false;
    try {
      const tableName = getTableName({ indexName: TABLE_SKILLS, schemaName: getSchemaName(this.#schema) });
      const now = new Date();
      const nowIso = now.toISOString();

      const visibility = skill.visibility ?? (skill.authorId ? 'private' : undefined);

      // 1. Create the thin skill record (no metadata on entity)
      await this.#db.client.none(
        `INSERT INTO ${tableName} (
          id, status, "activeVersionId", "authorId", visibility, "favoriteCount",
          "createdAt", "createdAtZ", "updatedAt", "updatedAtZ"
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [skill.id, 'draft', null, skill.authorId ?? null, visibility ?? null, 0, nowIso, nowIso, nowIso, nowIso],
      );
      draftInserted = true;

      // 2. Extract snapshot fields and create version 1
      const { id: _id, authorId: _authorId, visibility: _visibility, ...snapshotConfig } = skill;
      const versionId = crypto.randomUUID();
      await this.createVersion({
        id: versionId,
        skillId: skill.id,
        versionNumber: 1,
        ...snapshotConfig,
        changedFields: [...SNAPSHOT_FIELDS],
        changeMessage: 'Initial version',
      });

      return {
        id: skill.id,
        status: 'draft',
        activeVersionId: undefined,
        authorId: skill.authorId,
        visibility,
        favoriteCount: 0,
        createdAt: now,
        updatedAt: now,
      };
    } catch (error) {
      // Best-effort cleanup, only for a draft this call inserted. If our INSERT failed
      // (e.g. duplicate id), the row belongs to a concurrent creator and must be kept.
      if (draftInserted) {
        try {
          const tableName = getTableName({
            indexName: TABLE_SKILLS,
            schemaName: getSchemaName(this.#schema),
          });
          await this.#db.client.none(
            `DELETE FROM ${tableName} WHERE id = $1 AND status = 'draft' AND "activeVersionId" IS NULL`,
            [skill.id],
          );
        } catch {
          // Ignore cleanup errors
        }
      }

      if (error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'CREATE_SKILL', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { skillId: skill.id },
        },
        error,
      );
    }
  }

  async update(input: StorageUpdateSkillInput): Promise<StorageSkillType> {
    const { id, ...updates } = input;
    try {
      const tableName = getTableName({ indexName: TABLE_SKILLS, schemaName: getSchemaName(this.#schema) });

      const existingSkill = await this.#getById(this.#db.client, id);
      if (!existingSkill) {
        throw new MastraError({
          id: createStorageErrorId('PG', 'UPDATE_SKILL', 'NOT_FOUND'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          text: `Skill ${id} not found`,
          details: { skillId: id },
        });
      }

      const { authorId, visibility, activeVersionId, status, ...rawConfigFields } = updates;
      let versionCreated = false;

      // Filter out undefined keys: callers may spread partial snapshots into
      // update() and rely on "omit = no change" semantics. Forwarding
      // undefined would overwrite populated columns with undefined and trip
      // pg-promise's "undefined cannot be passed as argument" guard.
      const configFields: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(rawConfigFields)) {
        if (value !== undefined) configFields[key] = value;
      }

      // Check if any snapshot config fields are present
      const hasConfigUpdate = SNAPSHOT_FIELDS.some(field => field in configFields);

      if (hasConfigUpdate) {
        const latestVersion = await this.#getLatestVersion(this.#db.client, id);
        if (!latestVersion) {
          throw new MastraError({
            id: createStorageErrorId('PG', 'UPDATE_SKILL', 'NO_VERSIONS'),
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.SYSTEM,
            text: `No versions found for skill ${id}`,
            details: { skillId: id },
          });
        }

        const {
          id: _versionId,
          skillId: _skillId,
          versionNumber: _versionNumber,
          changedFields: _changedFields,
          changeMessage: _changeMessage,
          createdAt: _createdAt,
          ...latestConfig
        } = latestVersion;

        const newConfig = { ...latestConfig, ...configFields };
        const changedFields = SNAPSHOT_FIELDS.filter(
          field =>
            field in configFields &&
            !skillSnapshotFieldValuesEqual(
              configFields[field as keyof typeof configFields],
              latestConfig[field as keyof typeof latestConfig],
            ),
        );

        if (changedFields.length > 0) {
          versionCreated = true;
          const newVersionId = crypto.randomUUID();
          await this.createVersion({
            id: newVersionId,
            skillId: id,
            versionNumber: latestVersion.versionNumber + 1,
            ...newConfig,
            changedFields: [...changedFields],
            changeMessage: `Updated ${changedFields.join(', ')}`,
          });
        }
      }

      // Update metadata fields on the skill record (no metadata column on entity)
      const setClauses: string[] = [];
      const values: any[] = [];
      let paramIndex = 1;

      if (authorId !== undefined) {
        setClauses.push(`"authorId" = $${paramIndex++}`);
        values.push(authorId);
      }

      if (visibility !== undefined) {
        setClauses.push(`visibility = $${paramIndex++}`);
        values.push(visibility);
      }

      if (activeVersionId !== undefined) {
        setClauses.push(`"activeVersionId" = $${paramIndex++}`);
        values.push(activeVersionId);
        // Auto-set status to 'published' when activeVersionId is set, consistent with InMemory and LibSQL
        if (status === undefined) {
          setClauses.push(`status = $${paramIndex++}`);
          values.push('published');
        }
      }

      if (status !== undefined) {
        setClauses.push(`status = $${paramIndex++}`);
        values.push(status);
      }

      // Always update timestamps
      const now = new Date().toISOString();
      setClauses.push(`"updatedAt" = $${paramIndex++}`);
      values.push(now);
      setClauses.push(`"updatedAtZ" = $${paramIndex++}`);
      values.push(now);

      values.push(id);

      await this.#db.client.none(`UPDATE ${tableName} SET ${setClauses.join(', ')} WHERE id = $${paramIndex}`, values);

      const updatedSkill = await this.#getById(this.#db.client, id);
      if (!updatedSkill) {
        throw new MastraError({
          id: createStorageErrorId('PG', 'UPDATE_SKILL', 'NOT_FOUND_AFTER_UPDATE'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.SYSTEM,
          text: `Skill ${id} not found after update`,
          details: { skillId: id },
        });
      }
      return updatedSkill;
    } catch (error) {
      if (error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'UPDATE_SKILL', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { skillId: id },
        },
        error,
      );
    }
  }

  async delete(id: string): Promise<void> {
    try {
      const tableName = getTableName({ indexName: TABLE_SKILLS, schemaName: getSchemaName(this.#schema) });
      await this.deleteVersionsByParentId(id);
      await this.#db.client.none(`DELETE FROM ${tableName} WHERE id = $1`, [id]);
    } catch (error) {
      if (error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'DELETE_SKILL', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { skillId: id },
        },
        error,
      );
    }
  }

  async list(args?: StorageListSkillsInput): Promise<StorageListSkillsOutput> {
    const {
      page = 0,
      perPage: perPageInput,
      orderBy,
      authorId,
      visibility,
      status,
      entityIds,
      pinFavoritedFor,
      favoritedOnly,
      metadata,
    } = args || {};
    const { field, direction } = this.parseOrderBy(orderBy);

    if (page < 0) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'LIST_SKILLS', 'INVALID_PAGE'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { page },
        },
        new Error('page must be >= 0'),
      );
    }

    const perPage = normalizePerPage(perPageInput, 100);
    const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);

    try {
      // Empty entityIds is short-circuit: no rows possible.
      if (entityIds && entityIds.length === 0) {
        return {
          skills: [],
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      const tableName = getTableName({ indexName: TABLE_SKILLS, schemaName: getSchemaName(this.#schema) });
      const favoritesTable = getTableName({ indexName: TABLE_FAVORITES, schemaName: getSchemaName(this.#schema) });

      // Build WHERE conditions (referenced via alias `s` for skills, `sr` for favorites).
      const conditions: string[] = [];
      const queryParams: any[] = [];
      let paramIdx = 1;

      const joinUserId = pinFavoritedFor;
      const useJoin = Boolean(joinUserId);
      let joinSqlIdx: number | null = null;
      if (useJoin) {
        joinSqlIdx = paramIdx++;
      }

      if (status) {
        conditions.push(`s.status = $${paramIdx++}`);
        queryParams.push(status);
      }

      if (authorId !== undefined) {
        conditions.push(`s."authorId" = $${paramIdx++}`);
        queryParams.push(authorId);
      }

      if (visibility !== undefined) {
        conditions.push(`s.visibility = $${paramIdx++}`);
        queryParams.push(visibility);
      }

      if (metadata && Object.keys(metadata).length > 0) {
        // Metadata lives on version rows; match against the resolved version
        // (active, falling back to latest; latest when listing drafts).
        const versionsTable = getTableName({
          indexName: TABLE_SKILL_VERSIONS,
          schemaName: getSchemaName(this.#schema),
        });
        const latestVersionId = `(SELECT lv.id FROM ${versionsTable} lv WHERE lv."skillId" = s.id ORDER BY lv."versionNumber" DESC LIMIT 1)`;
        const resolvedVersionId =
          status === 'draft' ? latestVersionId : `COALESCE(s."activeVersionId", ${latestVersionId})`;
        conditions.push(
          `EXISTS (SELECT 1 FROM ${versionsTable} mv WHERE mv."skillId" = s.id AND mv.id = ${resolvedVersionId} AND mv.metadata @> $${paramIdx++}::jsonb)`,
        );
        queryParams.push(toPgJson(metadata));
      }

      if (entityIds && entityIds.length > 0) {
        const placeholders = entityIds.map(() => `$${paramIdx++}`).join(', ');
        conditions.push(`s.id IN (${placeholders})`);
        queryParams.push(...entityIds);
      }

      if (useJoin && favoritedOnly) {
        conditions.push('sr."userId" IS NOT NULL');
      } else if (favoritedOnly) {
        // Defensive: favoritedOnly with no userId can never match a real row.
        conditions.push('1=0');
      }

      const joinClause =
        useJoin && joinSqlIdx !== null
          ? `LEFT JOIN ${favoritesTable} sr ON sr."entityType" = 'skill' AND sr."entityId" = s.id AND sr."userId" = $${joinSqlIdx}`
          : '';
      const joinParams: any[] = useJoin && joinUserId ? [joinUserId] : [];

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      // Get total count (mirrors join + where, no ORDER BY / LIMIT).
      const countResult = await this.#db.readClient.one(
        `SELECT COUNT(*) as count FROM ${tableName} s ${joinClause} ${whereClause}`,
        [...joinParams, ...queryParams],
      );
      const total = parseInt(countResult.count, 10);

      if (total === 0) {
        return {
          skills: [],
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      // Compose ORDER BY: favorited-first when JOIN active, then existing field, then id ASC tie-break.
      const orderByParts: string[] = [];
      if (useJoin) {
        orderByParts.push(`(sr."userId" IS NOT NULL) DESC`);
      }
      orderByParts.push(`s."${field}" ${direction}`);
      orderByParts.push(`s."id" ASC`);
      const orderByClause = `ORDER BY ${orderByParts.join(', ')}`;

      const limitValue = perPageInput === false ? total : perPage;
      const limitIdx = paramIdx++;
      const offsetIdx = paramIdx++;
      const dataResult = await this.#db.readClient.manyOrNone(
        `SELECT s.* FROM ${tableName} s ${joinClause} ${whereClause} ${orderByClause} LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        [...joinParams, ...queryParams, limitValue, offset],
      );

      const skills = (dataResult || []).flatMap(row => {
        try {
          return [this.parseSkillRow(row)];
        } catch (err) {
          this.logger?.warn?.('[PG] Failed to map skill row, skipping', { id: row?.id, error: err });
          return [];
        }
      });

      return {
        skills,
        total,
        page,
        perPage: perPageForResponse,
        hasMore: perPageInput === false ? false : offset + perPage < total,
      };
    } catch (error) {
      if (error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'LIST_SKILLS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  // ==========================================================================
  // Skill Version Methods
  // ==========================================================================

  async createVersion(input: CreateSkillVersionInput): Promise<SkillVersion> {
    try {
      const tableName = getTableName({
        indexName: TABLE_SKILL_VERSIONS,
        schemaName: getSchemaName(this.#schema),
      });
      const now = new Date();
      const nowIso = now.toISOString();

      await this.#db.client.none(
        `INSERT INTO ${tableName} (
          id, "skillId", "versionNumber",
          name, description, instructions, license, compatibility,
          source, "references", scripts, assets, files, metadata, tree,
          "changedFields", "changeMessage",
          "createdAt", "createdAtZ"
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
        [
          input.id,
          input.skillId,
          input.versionNumber,
          input.name,
          input.description ?? null,
          input.instructions ?? null,
          input.license ?? null,
          input.compatibility ? toPgJson(input.compatibility) : null,
          input.source ? toPgJson(input.source) : null,
          input.references ? toPgJson(input.references) : null,
          input.scripts ? toPgJson(input.scripts) : null,
          input.assets ? toPgJson(input.assets) : null,
          input.files ? toPgJson(input.files) : null,
          input.metadata ? toPgJson(input.metadata) : null,
          input.tree ? toPgJson(input.tree) : null,
          input.changedFields ? toPgJson(input.changedFields) : null,
          input.changeMessage ?? null,
          nowIso,
          nowIso,
        ],
      );

      return {
        ...input,
        createdAt: now,
      };
    } catch (error) {
      if (error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'CREATE_SKILL_VERSION', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { versionId: input.id, skillId: input.skillId },
        },
        error,
      );
    }
  }

  async getVersion(id: string): Promise<SkillVersion | null> {
    try {
      const tableName = getTableName({
        indexName: TABLE_SKILL_VERSIONS,
        schemaName: getSchemaName(this.#schema),
      });
      const result = await this.#db.readClient.oneOrNone(`SELECT * FROM ${tableName} WHERE id = $1`, [id]);

      if (!result) {
        return null;
      }

      return this.parseVersionRow(result);
    } catch (error) {
      if (error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'GET_SKILL_VERSION', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { versionId: id },
        },
        error,
      );
    }
  }

  async getVersions(ids: string[]): Promise<SkillVersion[]> {
    if (ids.length === 0) {
      return [];
    }
    try {
      const tableName = getTableName({
        indexName: TABLE_SKILL_VERSIONS,
        schemaName: getSchemaName(this.#schema),
      });
      const placeholders = ids.map((_, i) => `$${i + 1}`).join(', ');
      const rows = await this.#db.readClient.manyOrNone(
        `SELECT * FROM ${tableName} WHERE id IN (${placeholders})`,
        ids,
      );
      return rows.map(row => this.parseVersionRow(row));
    } catch (error) {
      if (error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'GET_SKILL_VERSIONS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { count: ids.length },
        },
        error,
      );
    }
  }

  async getVersionByNumber(skillId: string, versionNumber: number): Promise<SkillVersion | null> {
    try {
      const tableName = getTableName({
        indexName: TABLE_SKILL_VERSIONS,
        schemaName: getSchemaName(this.#schema),
      });
      const result = await this.#db.readClient.oneOrNone(
        `SELECT * FROM ${tableName} WHERE "skillId" = $1 AND "versionNumber" = $2`,
        [skillId, versionNumber],
      );

      if (!result) {
        return null;
      }

      return this.parseVersionRow(result);
    } catch (error) {
      if (error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'GET_SKILL_VERSION_BY_NUMBER', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { skillId, versionNumber },
        },
        error,
      );
    }
  }

  async getLatestVersion(skillId: string): Promise<SkillVersion | null> {
    return this.#getLatestVersion(this.#db.readClient, skillId);
  }

  /**
   * Same lookup against an explicit client. Mutation paths pass the writer so a
   * lagging read replica cannot yield stale or missing rows mid-update.
   */
  async #getLatestVersion(client: DbClient, skillId: string): Promise<SkillVersion | null> {
    try {
      const tableName = getTableName({
        indexName: TABLE_SKILL_VERSIONS,
        schemaName: getSchemaName(this.#schema),
      });
      const result = await client.oneOrNone(
        `SELECT * FROM ${tableName} WHERE "skillId" = $1 ORDER BY "versionNumber" DESC LIMIT 1`,
        [skillId],
      );

      if (!result) {
        return null;
      }

      return this.parseVersionRow(result);
    } catch (error) {
      if (error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'GET_LATEST_SKILL_VERSION', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { skillId },
        },
        error,
      );
    }
  }

  async listVersions(input: ListSkillVersionsInput): Promise<ListSkillVersionsOutput> {
    const { skillId, page = 0, perPage: perPageInput, orderBy } = input;

    if (page < 0) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'LIST_SKILL_VERSIONS', 'INVALID_PAGE'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { page },
        },
        new Error('page must be >= 0'),
      );
    }

    const perPage = normalizePerPage(perPageInput, 20);
    const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);

    try {
      const { field, direction } = this.parseVersionOrderBy(orderBy);
      const tableName = getTableName({
        indexName: TABLE_SKILL_VERSIONS,
        schemaName: getSchemaName(this.#schema),
      });

      const countResult = await this.#db.readClient.one(
        `SELECT COUNT(*) as count FROM ${tableName} WHERE "skillId" = $1`,
        [skillId],
      );
      const total = parseInt(countResult.count, 10);

      if (total === 0) {
        return {
          versions: [],
          total: 0,
          page,
          perPage: perPageForResponse,
          hasMore: false,
        };
      }

      const limitValue = perPageInput === false ? total : perPage;
      const dataResult = await this.#db.readClient.manyOrNone(
        `SELECT * FROM ${tableName} WHERE "skillId" = $1 ORDER BY "${field}" ${direction} LIMIT $2 OFFSET $3`,
        [skillId, limitValue, offset],
      );

      const versions = (dataResult || []).flatMap(row => {
        try {
          return [this.parseVersionRow(row)];
        } catch (err) {
          this.logger?.warn?.('[PG] Failed to map skill version row, skipping', { id: row?.id, error: err });
          return [];
        }
      });

      return {
        versions,
        total,
        page,
        perPage: perPageForResponse,
        hasMore: perPageInput === false ? false : offset + perPage < total,
      };
    } catch (error) {
      if (error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'LIST_SKILL_VERSIONS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { skillId },
        },
        error,
      );
    }
  }

  async deleteVersion(id: string): Promise<void> {
    try {
      const tableName = getTableName({
        indexName: TABLE_SKILL_VERSIONS,
        schemaName: getSchemaName(this.#schema),
      });
      await this.#db.client.none(`DELETE FROM ${tableName} WHERE id = $1`, [id]);
    } catch (error) {
      if (error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'DELETE_SKILL_VERSION', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { versionId: id },
        },
        error,
      );
    }
  }

  async deleteVersionsByParentId(entityId: string): Promise<void> {
    try {
      const tableName = getTableName({
        indexName: TABLE_SKILL_VERSIONS,
        schemaName: getSchemaName(this.#schema),
      });
      await this.#db.client.none(`DELETE FROM ${tableName} WHERE "skillId" = $1`, [entityId]);
    } catch (error) {
      if (error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'DELETE_SKILL_VERSIONS_BY_SKILL_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { skillId: entityId },
        },
        error,
      );
    }
  }

  async countVersions(skillId: string): Promise<number> {
    try {
      const tableName = getTableName({
        indexName: TABLE_SKILL_VERSIONS,
        schemaName: getSchemaName(this.#schema),
      });
      const result = await this.#db.readClient.one(`SELECT COUNT(*) as count FROM ${tableName} WHERE "skillId" = $1`, [
        skillId,
      ]);
      return parseInt(result.count, 10);
    } catch (error) {
      if (error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'COUNT_SKILL_VERSIONS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { skillId },
        },
        error,
      );
    }
  }

  // ==========================================================================
  // Private Helper Methods
  // ==========================================================================

  private parseSkillRow(row: any): StorageSkillType {
    return {
      id: row.id as string,
      status: row.status as StorageSkillType['status'],
      activeVersionId: row.activeVersionId as string | undefined,
      authorId: row.authorId as string | undefined,
      visibility: row.visibility as StorageSkillType['visibility'],
      favoriteCount: row.favoriteCount === null || row.favoriteCount === undefined ? 0 : Number(row.favoriteCount),
      createdAt: new Date(row.createdAtZ || row.createdAt),
      updatedAt: new Date(row.updatedAtZ || row.updatedAt),
    };
  }

  private parseVersionRow(row: any): SkillVersion {
    return {
      id: row.id as string,
      skillId: row.skillId as string,
      versionNumber: row.versionNumber as number,
      name: row.name as string,
      description: row.description as string,
      instructions: row.instructions as string,
      license: row.license as string | undefined,
      compatibility: parseJsonResilient(row.compatibility, 'compatibility'),
      source: parseJsonResilient(row.source, 'source'),
      references: parseJsonResilient(row.references, 'references'),
      scripts: parseJsonResilient(row.scripts, 'scripts'),
      assets: parseJsonResilient(row.assets, 'assets'),
      files: parseJsonResilient(row.files, 'files'),
      metadata: parseJsonResilient(row.metadata, 'metadata'),
      tree: parseJsonResilient(row.tree, 'tree'),
      changedFields: parseJsonResilient(row.changedFields, 'changedFields'),
      changeMessage: row.changeMessage as string | undefined,
      createdAt: new Date(row.createdAtZ || row.createdAt),
    };
  }
}
