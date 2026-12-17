import { assembleReleasePlan } from '@changesets/assemble-release-plan';
import { readConfig } from '@changesets/config';
import { readChangesets } from '@changesets/read';
import type { NewChangeset } from '@changesets/types';
import { getPackages } from '@manypkg/get-packages';
import { PnpmTool } from '@manypkg/tools';
import { rootDir } from '../config.js';

// Get the release plan which calculates all new versions
export async function getReleasePlan(changesets?: NewChangeset[]) {
  try {
    const packages = await getPackages(rootDir, {
      tools: [PnpmTool],
    });
    changesets = changesets || (await readChangesets(rootDir));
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

// Get the new version for a specific package using the release plan
export async function getNewVersionForPackage(
  packageName: string,
  changesets?: NewChangeset[],
): Promise<string | null> {
  try {
    const releasePlan = await getReleasePlan(changesets);
    if (!releasePlan) {
      return null;
    }

    // Find the package in the release plan
    const packageRelease = releasePlan.releases.find(release => release.name === packageName);

    if (packageRelease) {
      return packageRelease.newVersion ?? null;
    }

    // If not in release plan, get current version
    const { packages } = await getPackages(rootDir);
    const pkg = packages.find(p => p.packageJson.name === packageName);

    return pkg ? pkg.packageJson.version : null;
  } catch (error: any) {
    console.error(`Error calculating new version for ${packageName}:`, error.message);
    return null;
  }
}
