import { FactoryStorageDomain } from '@mastra/core/storage';
import type { CollectionSchema, FactoryStorageOps } from '@mastra/core/storage';

/**
 * `edit` replaces a skill the app serves and stops applying when that skill is removed. `created` is a skill
 * the project added itself, served even when the app has no skill of that name.
 */
export type SkillOverrideKind = 'edit' | 'created';

/** A project's SKILL.md for one Factory skill: an edited copy of an app skill, or a skill the project created. */
export interface SkillOverrideRecord {
  orgId: string;
  projectId: string;
  skillName: string;
  /** The full SKILL.md, frontmatter included. */
  content: string;
  /** sha256 of the original SKILL.md an edit was made against; empty for a created skill. */
  baseHash: string;
  kind: SkillOverrideKind;
  /**
   * The skill's other files by skill-relative path (`references/…`, `scripts/…`, `assets/…`). Always set for a
   * created skill. For an edit, `null` until the project changes the files: the original's are served. Then the
   * edit holds its own copy, and a `null` value serves the original's bytes for that path (binary files).
   */
  files: SkillFiles | null;
  updatedBy: string;
  updatedAt: Date;
}

/** Skill-relative path → text content, or `null` for the original's bytes (binary files an edit keeps). */
export type SkillFiles = Record<string, string | null>;

/** Every override of one project, read at one revision. */
export interface SkillOverrideSnapshot {
  revision: number;
  overrides: SkillOverrideRecord[];
}

interface ProjectScope {
  orgId: string;
  projectId: string;
}

interface SkillScope extends ProjectScope {
  skillName: string;
}

interface CreatedSkillWrite extends SkillScope {
  content: string;
  files?: Record<string, string>;
  updatedBy: string;
}

interface EditWrite extends SkillScope {
  content: string;
  baseHash: string;
  /** Replaces the edit's own copy of the files; `null` goes back to the original's. Omitted keeps them. */
  files?: SkillFiles | null;
  updatedBy: string;
}

export const SKILL_OVERRIDES_SCHEMA: CollectionSchema = {
  name: 'factory_skill_overrides',
  columns: {
    id: { type: 'uuid-pk' },
    org_id: { type: 'text' },
    factory_project_id: { type: 'text' },
    skill_name: { type: 'text' },
    content: { type: 'text' },
    base_hash: { type: 'text' },
    // Added after the first release; rows stored before it are edits.
    kind: { type: 'text', default: 'edit' },
    // Added after created skills; null on rows stored before it and on edits serving the original's files.
    files: { type: 'json', nullable: true },
    updated_by: { type: 'text' },
    updated_at: { type: 'timestamp' },
  },
  uniqueIndexes: [
    { name: 'factory_skill_overrides_scope_key', columns: ['org_id', 'factory_project_id', 'skill_name'] },
  ],
};

/**
 * One row per project whose `revision` is incremented in the same transaction as every save and
 * revert, so skill sources can tell an unchanged override set from one indexed row read.
 */
export const SKILL_OVERRIDE_REVISIONS_SCHEMA: CollectionSchema = {
  name: 'factory_skill_override_revisions',
  columns: {
    id: { type: 'uuid-pk' },
    org_id: { type: 'text' },
    factory_project_id: { type: 'text' },
    revision: { type: 'integer', default: 0 },
    updated_at: { type: 'timestamp' },
  },
  uniqueIndexes: [{ name: 'factory_skill_override_revisions_scope_key', columns: ['org_id', 'factory_project_id'] }],
};

interface SkillOverrideDbRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  factory_project_id: string;
  skill_name: string;
  content: string;
  base_hash: string;
  kind: string;
  files: SkillFiles | null;
  updated_by: string;
  updated_at: Date;
}

interface RevisionDbRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  factory_project_id: string;
  revision: number;
  updated_at: Date;
}

function toRecord(row: SkillOverrideDbRow): SkillOverrideRecord {
  return {
    orgId: row.org_id,
    projectId: row.factory_project_id,
    skillName: row.skill_name,
    content: row.content,
    baseHash: row.base_hash,
    kind: row.kind === 'created' ? 'created' : 'edit',
    files: row.kind === 'created' ? (row.files ?? {}) : row.files,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

const projectWhere = ({ orgId, projectId }: ProjectScope) => ({ org_id: orgId, factory_project_id: projectId });

export class SkillOverridesStorage extends FactoryStorageDomain {
  constructor() {
    super('skill-overrides');
  }

  async init(): Promise<void> {
    await this.ensureCollections([SKILL_OVERRIDES_SCHEMA, SKILL_OVERRIDE_REVISIONS_SCHEMA]);
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.ops.deleteMany('factory_skill_overrides', {});
    await this.ops.deleteMany('factory_skill_override_revisions', {});
  }

  get #db(): FactoryStorageOps {
    return this.ops;
  }

  /** 0 until the project's first save. */
  async revision(scope: ProjectScope): Promise<number> {
    const row = await this.#db.findOne<RevisionDbRow>('factory_skill_override_revisions', projectWhere(scope));
    return row?.revision ?? 0;
  }

  async list(scope: ProjectScope): Promise<SkillOverrideRecord[]> {
    const rows = await this.#db.findMany<SkillOverrideDbRow>('factory_skill_overrides', projectWhere(scope), {
      orderBy: [['skill_name', 'asc']],
    });
    return rows.map(toRecord);
  }

  /**
   * Reads the revision before the rows, so a write landing in between pairs newer rows with an
   * older revision: the caller re-reads at the next check instead of caching stale rows as current.
   */
  async snapshot(scope: ProjectScope): Promise<SkillOverrideSnapshot> {
    const revision = await this.revision(scope);
    return { revision, overrides: await this.list(scope) };
  }

  async get({ skillName, ...scope }: SkillScope): Promise<SkillOverrideRecord | null> {
    const row = await this.#db.findOne<SkillOverrideDbRow>('factory_skill_overrides', {
      ...projectWhere(scope),
      skill_name: skillName,
    });
    return row ? toRecord(row) : null;
  }

  /**
   * Saves the project's edit of an app skill, replacing any stored row. An edit's own copy of the files is kept
   * unless `files` replaces it; a created skill's files never carry over into an edit.
   */
  async upsert({ content, baseHash, files, updatedBy, skillName, ...scope }: EditWrite): Promise<SkillOverrideRecord> {
    await this.#ensureRevisionRow(scope);
    return this.storage.withTransaction(async ops => {
      const now = await this.#bumpRevision(ops, scope);
      const skill = { ...projectWhere(scope), skill_name: skillName };
      const existing =
        files === undefined ? await ops.findOne<SkillOverrideDbRow>('factory_skill_overrides', skill) : null;
      const row = await ops.upsertOne<SkillOverrideDbRow>(
        'factory_skill_overrides',
        ['org_id', 'factory_project_id', 'skill_name'],
        {
          ...skill,
          content,
          base_hash: baseHash,
          kind: 'edit',
          files: files === undefined ? (existing?.kind === 'edit' ? existing.files : null) : files,
          updated_by: updatedBy,
          updated_at: now,
        },
      );
      return toRecord(row);
    });
  }

  /**
   * Stores a skill the project created, or returns `null` when the project already created one by that name.
   * An edit stored under the name is replaced: its skill is gone from the app, so nothing served it.
   */
  create(input: CreatedSkillWrite): Promise<SkillOverrideRecord | null> {
    return this.#writeCreated({ files: {}, ...input }, existing => existing?.kind !== 'created');
  }

  /**
   * Saves a new SKILL.md for a skill the project created, or returns `null` when it has no created skill by
   * that name, so a save that loses a race with a delete doesn't create the skill again. Its files are kept
   * unless `files` replaces them.
   */
  updateCreated(input: CreatedSkillWrite): Promise<SkillOverrideRecord | null> {
    return this.#writeCreated(input, existing => existing?.kind === 'created');
  }

  /** Writes a created skill when `canWrite` accepts the row stored under its name, else returns `null`. */
  async #writeCreated(
    { content, files, updatedBy, skillName, ...scope }: CreatedSkillWrite,
    canWrite: (existing: SkillOverrideDbRow | null) => boolean,
  ): Promise<SkillOverrideRecord | null> {
    await this.#ensureRevisionRow(scope);
    return this.storage.withTransaction(async ops => {
      // Lock the revision row first, so concurrent writes of one name serialize and each sees the last.
      const result: { written?: SkillOverrideDbRow } = {};
      await ops.updateAtomic<RevisionDbRow>('factory_skill_override_revisions', projectWhere(scope), async row => {
        const skill = { ...projectWhere(scope), skill_name: skillName };
        const existing = await ops.findOne<SkillOverrideDbRow>('factory_skill_overrides', skill);
        if (!canWrite(existing)) return null;
        const now = new Date();
        result.written = await ops.upsertOne<SkillOverrideDbRow>(
          'factory_skill_overrides',
          ['org_id', 'factory_project_id', 'skill_name'],
          {
            ...skill,
            content,
            base_hash: '',
            kind: 'created',
            files: files ?? existing?.files ?? {},
            updated_by: updatedBy,
            updated_at: now,
          },
        );
        return { revision: row.revision + 1, updated_at: now };
      });
      return result.written ? toRecord(result.written) : null;
    });
  }

  /** False when the skill had no override; the revision only moves when a row was removed. */
  async delete({ skillName, ...scope }: SkillScope): Promise<boolean> {
    await this.#ensureRevisionRow(scope);
    return this.storage.withTransaction(async ops => {
      // Lock the revision row first so the delete and the bump commit together.
      let deleted = false;
      await ops.updateAtomic<RevisionDbRow>('factory_skill_override_revisions', projectWhere(scope), async row => {
        deleted =
          (await ops.deleteMany('factory_skill_overrides', { ...projectWhere(scope), skill_name: skillName })) > 0;
        return deleted ? { revision: row.revision + 1, updated_at: new Date() } : null;
      });
      return deleted;
    });
  }

  /**
   * Created outside the write transaction: on Postgres a lost insert race would abort the
   * transaction, while `upsertOne` here retries it as an update.
   */
  async #ensureRevisionRow(scope: ProjectScope): Promise<void> {
    if (await this.#db.findOne('factory_skill_override_revisions', projectWhere(scope))) return;
    await this.#db.upsertOne<RevisionDbRow>('factory_skill_override_revisions', ['org_id', 'factory_project_id'], {
      ...projectWhere(scope),
      updated_at: new Date(),
    });
  }

  /** Locks the project's revision row, so concurrent writers to one project serialize behind it. */
  async #bumpRevision(ops: FactoryStorageOps, scope: ProjectScope): Promise<Date> {
    const now = new Date();
    const row = await ops.updateAtomic<RevisionDbRow>('factory_skill_override_revisions', projectWhere(scope), row => ({
      revision: row.revision + 1,
      updated_at: now,
    }));
    if (!row) throw new Error('Skill override revision row is missing');
    return now;
  }
}
