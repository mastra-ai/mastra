import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { defineMigration } from './define.js';
import type { FactoryMigration } from './define.js';
import { FACTORY_MIGRATIONS, hashMigrationSource, validateRegistry, verifyManifestFiles } from './registry.js';
import type { MigrationManifest } from './registry.js';

const migrationsDir = dirname(fileURLToPath(import.meta.url));

function data(id: string, prerequisites?: string[]): FactoryMigration {
  return defineMigration({
    id,
    kind: 'data',
    scope: 'project',
    prerequisites,
    rollout: { stage: 'expand' },
    batch: async () => null,
    residual: async () => 0,
  });
}

function manifestOf(...ids: string[]): MigrationManifest {
  return { entries: ids.map(id => ({ id, sha256: 'x' })) };
}

describe('shipped registry', () => {
  it('matches manifest.json, and every shipped file still has its shipped hash', async () => {
    const manifest = JSON.parse(await readFile(join(migrationsDir, 'manifest.json'), 'utf8')) as MigrationManifest;
    expect(validateRegistry(FACTORY_MIGRATIONS, manifest)).toEqual([]);
    expect(await verifyManifestFiles(migrationsDir, manifest)).toEqual([]);

    const files = (await readdir(migrationsDir))
      .filter(name => /^\d{4}_[a-z0-9_]+\.ts$/.test(name))
      .map(name => name.slice(0, -3));
    expect(files).toEqual(manifest.entries.map(entry => entry.id));
  });

  it('ships the board-format and intake route migrations, per project, each after the one before', () => {
    expect(
      FACTORY_MIGRATIONS.map(migration => ({
        id: migration.id,
        kind: migration.kind,
        scope: migration.scope,
        prerequisites: migration.prerequisites ?? [],
      })),
    ).toEqual([
      { id: '0001_work_phase_runners', kind: 'data', scope: 'project', prerequisites: [] },
      { id: '0002_self_review_switch', kind: 'data', scope: 'project', prerequisites: ['0001_work_phase_runners'] },
      { id: '0003_auto_run_switch', kind: 'data', scope: 'project', prerequisites: ['0002_self_review_switch'] },
      { id: '0004_work_phase_outcomes', kind: 'data', scope: 'project', prerequisites: ['0003_auto_run_switch'] },
      { id: '0005_review_outcomes', kind: 'data', scope: 'project', prerequisites: ['0004_work_phase_outcomes'] },
      { id: '0006_work_review_tools', kind: 'data', scope: 'project', prerequisites: ['0005_review_outcomes'] },
      { id: '0007_work_build_hand_off', kind: 'data', scope: 'project', prerequisites: ['0006_work_review_tools'] },
      { id: '0008_intake_routes', kind: 'data', scope: 'project', prerequisites: ['0007_work_build_hand_off'] },
      { id: '0009_work_phase_icons', kind: 'data', scope: 'project', prerequisites: ['0008_intake_routes'] },
      { id: '0010_work_review_exit', kind: 'data', scope: 'project', prerequisites: ['0009_work_phase_icons'] },
    ]);
  });
});

describe('validateRegistry', () => {
  it('accepts an ordered, contiguous registry that matches its manifest', () => {
    const registry = [data('0001_a'), data('0002_b', ['0001_a'])];
    expect(validateRegistry(registry, manifestOf('0001_a', '0002_b'))).toEqual([]);
  });

  it('rejects a duplicate id', () => {
    expect(validateRegistry([data('0001_a'), data('0001_a')])).toContain('Duplicate migration id "0001_a".');
  });

  it('rejects a gap in the numbers', () => {
    expect(validateRegistry([data('0001_a'), data('0003_c')])).toEqual([
      'Migration "0003_c" is at position 2; numbers must run 0001, 0002, ... in order.',
    ]);
  });

  it('rejects out-of-order registration', () => {
    const problems = validateRegistry([data('0002_b'), data('0001_a')]);
    expect(problems).toContain('Migration "0002_b" is at position 1; numbers must run 0001, 0002, ... in order.');
    expect(problems).toContain('Migration "0001_a" is at position 2; numbers must run 0001, 0002, ... in order.');
  });

  it('rejects a missing prerequisite', () => {
    expect(validateRegistry([data('0001_a', ['0000_gone'])])).toEqual([
      'Migration "0001_a" needs unknown migration "0000_gone".',
    ]);
  });

  it('rejects a prerequisite that runs later', () => {
    expect(validateRegistry([data('0001_a', ['0002_b']), data('0002_b')])).toEqual([
      'Migration "0001_a" needs "0002_b", which runs after it.',
    ]);
  });

  it('rejects a registry entry missing from the manifest', () => {
    expect(validateRegistry([data('0001_a'), data('0002_b')], manifestOf('0001_a'))).toEqual([
      'Migration "0002_b" is registered but missing from manifest.json.',
    ]);
  });

  it('rejects a manifest entry missing from the registry', () => {
    expect(validateRegistry([data('0001_a')], manifestOf('0001_a', '0002_b'))).toEqual([
      'manifest.json lists "0002_b", which is not registered.',
    ]);
  });

  it('rejects a registry that disagrees with the manifest at a position', () => {
    expect(validateRegistry([data('0001_a')], manifestOf('0001_other'))).toEqual([
      'Position 1: registry has "0001_a", manifest.json has "0001_other".',
    ]);
  });
});

describe('defineMigration', () => {
  it('rejects a project-scoped schema migration', () => {
    expect(() =>
      defineMigration({
        id: '0001_a',
        kind: 'schema',
        scope: 'project' as 'global',
        rollout: { stage: 'expand' },
        collections: [{ name: 't', columns: { id: { type: 'text', primaryKey: true } } }],
      }),
    ).toThrow('Schema migration "0001_a" must be global: project schema changes are not supported.');
  });

  it.each(['1_a', '0001-a', '0001_A', 'add_field', '00001_a'])('rejects malformed id %s', id => {
    expect(() => data(id)).toThrow(`Migration id "${id}" must look like 0001_snake_name.`);
  });

  it('rejects a rollout stage other than expand', () => {
    expect(() =>
      defineMigration({
        id: '0001_a',
        kind: 'data',
        scope: 'global',
        rollout: { stage: 'contract' as 'expand' },
        batch: async () => null,
        residual: async () => 0,
      }),
    ).toThrow('Migration "0001_a" must declare rollout stage "expand".');
  });
});

describe('verifyManifestFiles', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('fails once a shipped migration file is edited, or goes missing', async () => {
    dir = await mkdtemp(join(tmpdir(), 'factory-migrations-'));
    const file = join(dir, '0001_add_field.ts');
    const source = "export default 'first';\n";
    await writeFile(file, source);
    const manifest: MigrationManifest = { entries: [{ id: '0001_add_field', sha256: hashMigrationSource(source) }] };

    expect(await verifyManifestFiles(dir, manifest)).toEqual([]);

    await writeFile(file, "export default 'edited';\n");
    expect(await verifyManifestFiles(dir, manifest)).toEqual([
      '0001_add_field.ts changed after it shipped. Add a new numbered migration instead.',
    ]);

    await rm(file);
    expect(await verifyManifestFiles(dir, manifest)).toEqual([
      'manifest.json lists "0001_add_field" but 0001_add_field.ts is missing.',
    ]);
  });
});
