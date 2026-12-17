import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { LibSQLFactoryStorage } from '@mastra/libsql';
import { PgFactoryStorage } from '@mastra/pg';
import { describe, expect, it, onTestFinished } from 'vitest';

import { SKILL_OVERRIDE_REVISIONS_SCHEMA, SKILL_OVERRIDES_SCHEMA, SkillOverridesStorage } from './base.js';

// Set FACTORY_TEST_POSTGRES_URL to a disposable database to also run on PostgreSQL.
const postgresUrl = process.env.FACTORY_TEST_POSTGRES_URL;

describe.each(['libsql', ...(postgresUrl ? ['postgres'] : [])])('SkillOverridesStorage on %s', backend => {
  async function makeStorage() {
    const storage =
      backend === 'postgres'
        ? new PgFactoryStorage({ id: 'skill-overrides-test', connectionString: postgresUrl! })
        : new LibSQLFactoryStorage({ id: 'skill-overrides-test', url: ':memory:' });
    const overrides = storage.registerDomain(new SkillOverridesStorage());
    await storage.init();
    onTestFinished(() => storage.close());
    // The Postgres database is shared across runs, so every test gets its own org.
    return { overrides, orgId: `org-${randomUUID()}` };
  }

  const save = (
    overrides: SkillOverridesStorage,
    scope: { orgId: string; projectId: string },
    skillName: string,
    content: string,
  ) => overrides.upsert({ ...scope, skillName, content, baseHash: 'base', updatedBy: 'user-1' });

  it('keeps each project’s edits to itself', async () => {
    const { overrides, orgId } = await makeStorage();
    const a = { orgId, projectId: 'project-a' };
    const b = { orgId, projectId: 'project-b' };

    await save(overrides, a, 'factory-build', 'edited in A');

    expect((await overrides.list(a)).map(o => [o.skillName, o.content])).toEqual([['factory-build', 'edited in A']]);
    expect(await overrides.list(b)).toEqual([]);
    expect(await overrides.get({ ...b, skillName: 'factory-build' })).toBeNull();
    expect(await overrides.revision(b)).toBe(0);
  });

  it('moves the revision on every save and revert, and not on a revert of nothing', async () => {
    const { overrides, orgId } = await makeStorage();
    const scope = { orgId, projectId: 'project-a' };

    await save(overrides, scope, 'factory-build', 'first');
    expect(await overrides.revision(scope)).toBe(1);
    const second = await save(overrides, scope, 'factory-build', 'second');
    expect(await overrides.revision(scope)).toBe(2);
    expect(await overrides.get({ ...scope, skillName: 'factory-build' })).toEqual(second);

    expect(await overrides.delete({ ...scope, skillName: 'factory-build' })).toBe(true);
    expect(await overrides.revision(scope)).toBe(3);
    expect(await overrides.list(scope)).toEqual([]);

    expect(await overrides.delete({ ...scope, skillName: 'factory-build' })).toBe(false);
    expect(await overrides.revision(scope)).toBe(3);
  });

  it('creates a skill once per project, replacing only an edit stored under its name', async () => {
    const { overrides, orgId } = await makeStorage();
    const scope = { orgId, projectId: 'project-a' };
    const create = (content: string) =>
      overrides.create({ ...scope, skillName: 'release-notes', content, updatedBy: 'user-1' });

    const first = await create('first');
    expect(first).toMatchObject({ skillName: 'release-notes', content: 'first', kind: 'created', baseHash: '' });
    expect(await overrides.revision(scope)).toBe(1);
    expect(await create('second')).toBeNull();
    expect(await overrides.revision(scope)).toBe(1);
    expect(await overrides.get({ ...scope, skillName: 'release-notes' })).toEqual(first);

    // An edit left behind by a removed app skill gives way to a created skill.
    await save(overrides, scope, 'old-app-skill', 'edited');
    expect((await overrides.get({ ...scope, skillName: 'old-app-skill' }))?.kind).toBe('edit');
    expect(
      await overrides.create({ ...scope, skillName: 'old-app-skill', content: 'mine', updatedBy: 'user-2' }),
    ).toMatchObject({
      kind: 'created',
      content: 'mine',
      updatedBy: 'user-2',
    });
  });

  it('updates a created skill only while it exists, and never turns an edit into one', async () => {
    const { overrides, orgId } = await makeStorage();
    const scope = { orgId, projectId: 'project-a' };
    const update = (skillName: string, content: string) =>
      overrides.updateCreated({ ...scope, skillName, content, updatedBy: 'user-2' });

    expect(await update('release-notes', 'nothing yet')).toBeNull();
    await overrides.create({ ...scope, skillName: 'release-notes', content: 'first', updatedBy: 'user-1' });
    expect(await update('release-notes', 'second')).toMatchObject({
      kind: 'created',
      content: 'second',
      updatedBy: 'user-2',
    });
    expect(await overrides.revision(scope)).toBe(2);

    // Deleted first, a late save finds nothing and stores nothing.
    await overrides.delete({ ...scope, skillName: 'release-notes' });
    expect(await update('release-notes', 'late')).toBeNull();
    expect(await overrides.get({ ...scope, skillName: 'release-notes' })).toBeNull();

    await save(overrides, scope, 'factory-plan', 'edited');
    expect(await update('factory-plan', 'not mine')).toBeNull();
    expect(await overrides.get({ ...scope, skillName: 'factory-plan' })).toMatchObject({
      kind: 'edit',
      content: 'edited',
    });
  });

  it("stores a created skill's files, keeping them through a save that doesn't replace them", async () => {
    const { overrides, orgId } = await makeStorage();
    const scope = { orgId, projectId: 'project-a', skillName: 'release-notes' };
    const files = { 'references/checks/preflight.md': '- tests pass', 'scripts/tag.sh': 'git tag "$1"' };

    expect(await overrides.create({ ...scope, content: 'first', files, updatedBy: 'user-1' })).toMatchObject({
      files,
    });
    await overrides.updateCreated({ ...scope, content: 'second', updatedBy: 'user-1' });
    expect(await overrides.get(scope)).toMatchObject({ content: 'second', files });

    const replaced = { 'assets/template.md': '# Notes' };
    await overrides.updateCreated({ ...scope, content: 'third', files: replaced, updatedBy: 'user-1' });
    expect((await overrides.list(scope)).map(o => o.files)).toEqual([replaced]);

    await save(overrides, scope, 'factory-plan', 'edited');
    expect((await overrides.get({ ...scope, skillName: 'factory-plan' }))?.files).toBeNull();
  });

  it("keeps an edit's own copy of the files through a save that doesn't replace them, until reset", async () => {
    const { overrides, orgId } = await makeStorage();
    const scope = { orgId, projectId: 'project-a', skillName: 'factory-plan' };
    const edit = (content: string, files?: Record<string, string | null> | null) =>
      overrides.upsert({
        ...scope,
        content,
        baseHash: 'hash',
        updatedBy: 'user-1',
        ...(files !== undefined ? { files } : {}),
      });
    const files = { 'references/style.md': 'Ours.', 'assets/logo.png': null };

    expect((await edit('first')).files).toBeNull();
    expect((await edit('second', files)).files).toEqual(files);
    expect(await edit('third')).toMatchObject({ content: 'third', files });
    expect((await edit('fourth', null)).files).toBeNull();
  });

  it('creates one skill when the same name is created concurrently', async () => {
    const { overrides, orgId } = await makeStorage();
    const scope = { orgId, projectId: 'project-a' };
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        overrides.create({ ...scope, skillName: 'release-notes', content: `content ${i}`, updatedBy: 'user-1' }),
      ),
    );
    expect(results.filter(result => result !== null)).toHaveLength(1);
    expect(await overrides.revision(scope)).toBe(1);
  });

  it('counts every concurrent save once', async () => {
    const { overrides, orgId } = await makeStorage();
    const scope = { orgId, projectId: 'project-a' };

    await Promise.all(Array.from({ length: 8 }, (_, i) => save(overrides, scope, `skill-${i % 3}`, `content ${i}`)));

    expect(await overrides.revision(scope)).toBe(8);
    expect((await overrides.list(scope)).map(o => o.skillName)).toEqual(['skill-0', 'skill-1', 'skill-2']);
  });
});

describe('SkillOverridesStorage upgrade', () => {
  it('reads skills stored before files existed as having none', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'skill-overrides-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const url = `file:${path.join(dir, 'factory.db')}`;
    const { files: _files, ...columns } = SKILL_OVERRIDES_SCHEMA.columns;
    class PreviousSkillOverridesStorage extends SkillOverridesStorage {
      override async init() {
        await this.ensureCollections([{ ...SKILL_OVERRIDES_SCHEMA, columns }, SKILL_OVERRIDE_REVISIONS_SCHEMA]);
      }
      storeCreated(row: Record<string, unknown>) {
        return this.ops.upsertOne('factory_skill_overrides', ['org_id', 'factory_project_id', 'skill_name'], row);
      }
    }
    const scope = { orgId: 'org-1', projectId: 'project-a', skillName: 'release-notes' };

    const before = new LibSQLFactoryStorage({ id: 'skill-overrides-before', url });
    const previous = before.registerDomain(new PreviousSkillOverridesStorage());
    await before.init();
    await previous.storeCreated({
      org_id: scope.orgId,
      factory_project_id: scope.projectId,
      skill_name: scope.skillName,
      content: 'old',
      base_hash: '',
      kind: 'created',
      updated_by: 'user-1',
      updated_at: new Date(),
    });
    await before.close();

    const after = new LibSQLFactoryStorage({ id: 'skill-overrides-after', url });
    onTestFinished(() => after.close());
    const overrides = after.registerDomain(new SkillOverridesStorage());
    await after.init();
    expect(await overrides.get(scope)).toMatchObject({ content: 'old', kind: 'created', files: {} });
  });
});
