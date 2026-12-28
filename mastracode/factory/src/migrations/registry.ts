import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import workPhaseRunners from './0001_work_phase_runners.js';
import selfReviewSwitch from './0002_self_review_switch.js';
import autoRunSwitch from './0003_auto_run_switch.js';
import workPhaseOutcomes from './0004_work_phase_outcomes.js';
import reviewOutcomes from './0005_review_outcomes.js';
import workReviewTools from './0006_work_review_tools.js';
import workBuildHandOff from './0007_work_build_hand_off.js';
import intakeRoutes from './0008_intake_routes.js';
import workPhaseIcons from './0009_work_phase_icons.js';
import workReviewExit from './0010_work_review_exit.js';
import { MIGRATION_ID_PATTERN, migrationNumber } from './define.js';
import type { FactoryMigration } from './define.js';

/**
 * The migrations this build knows how to run, in order.
 *
 * To add one: write `NNNN_snake_name.ts` in this directory with the next number, import it here
 * in order, and append `{ id, sha256 }` for that file to `manifest.json`. A shipped file never
 * changes: editing it changes its hash and fails the registry test. Fix a shipped migration with
 * a new number. The hash covers that file only: the board migrations' files wrap transforms in
 * `boards/work-migrations.ts` and `board-migration.ts`, and `0006_intake_routes` runs
 * `ensureIntakeRoutesWith` in `storage/domains/boards/base.ts`, all shared with the read path, so
 * changing what those do needs a new migration too.
 */
export const FACTORY_MIGRATIONS: readonly FactoryMigration[] = [
  workPhaseRunners,
  selfReviewSwitch,
  autoRunSwitch,
  workPhaseOutcomes,
  reviewOutcomes,
  workReviewTools,
  workBuildHandOff,
  intakeRoutes,
  workPhaseIcons,
  workReviewExit,
];

export interface MigrationManifestEntry {
  id: string;
  sha256: string;
}

export interface MigrationManifest {
  entries: MigrationManifestEntry[];
}

/** Problems with a registry's order, numbering, and prerequisites, and its match to the manifest. */
export function validateRegistry(migrations: readonly FactoryMigration[], manifest?: MigrationManifest): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  migrations.forEach((migration, index) => {
    if (seen.has(migration.id)) {
      problems.push(`Duplicate migration id "${migration.id}".`);
    }
    seen.add(migration.id);
    if (!MIGRATION_ID_PATTERN.test(migration.id)) {
      problems.push(`Migration id "${migration.id}" must look like 0001_snake_name.`);
    } else if (migrationNumber(migration.id) !== index + 1) {
      problems.push(
        `Migration "${migration.id}" is at position ${index + 1}; numbers must run 0001, 0002, ... in order.`,
      );
    }
    for (const prerequisite of migration.prerequisites ?? []) {
      const at = migrations.findIndex(other => other.id === prerequisite);
      if (at === -1) {
        problems.push(`Migration "${migration.id}" needs unknown migration "${prerequisite}".`);
      } else if (at >= index) {
        problems.push(`Migration "${migration.id}" needs "${prerequisite}", which runs after it.`);
      }
    }
  });
  if (manifest) {
    const length = Math.max(migrations.length, manifest.entries.length);
    for (let index = 0; index < length; index++) {
      const registered = migrations[index]?.id;
      const shipped = manifest.entries[index]?.id;
      if (registered === shipped) continue;
      if (shipped === undefined) {
        problems.push(`Migration "${registered}" is registered but missing from manifest.json.`);
      } else if (registered === undefined) {
        problems.push(`manifest.json lists "${shipped}", which is not registered.`);
      } else {
        problems.push(`Position ${index + 1}: registry has "${registered}", manifest.json has "${shipped}".`);
      }
    }
  }
  return problems;
}

export function hashMigrationSource(source: string | Buffer): string {
  return createHash('sha256').update(source).digest('hex');
}

/** Problems where a manifest entry no longer matches its `NNNN_name.ts` file in `dir`. */
export async function verifyManifestFiles(dir: string, manifest: MigrationManifest): Promise<string[]> {
  const problems: string[] = [];
  for (const entry of manifest.entries) {
    let source: Buffer;
    try {
      source = await readFile(join(dir, `${entry.id}.ts`));
    } catch {
      problems.push(`manifest.json lists "${entry.id}" but ${entry.id}.ts is missing.`);
      continue;
    }
    if (hashMigrationSource(source) !== entry.sha256) {
      problems.push(`${entry.id}.ts changed after it shipped. Add a new numbered migration instead.`);
    }
  }
  return problems;
}
