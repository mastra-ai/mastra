import { assembleReleasePlan } from '@changesets/assemble-release-plan';
import { readConfig } from '@changesets/config';
import type { NewChangeset } from '@changesets/types';
import { getPackages } from '@manypkg/get-packages';
import { PnpmTool } from '@manypkg/tools';
import { rootDir } from '../config.js';

// Get the release plan which calculates all new versions
export async function getReleasePlan(changesets: NewChangeset[]) {
  try {
    const packages = await getPackages(rootDir, {
      tools: [PnpmTool],
    });
    const { config, errors } = await readConfig(rootDir, packages);
    if (errors) {
      throw new Error(`Invalid .changeset/config.json:\n${errors.join('\n')}`);
    }

    return assembleReleasePlan(changesets, packages, config, undefined);
  } catch (error) {
    console.error('Error assembling release plan:', error);
    return null;
  }
}
