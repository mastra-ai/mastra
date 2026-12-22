import * as p from '@clack/prompts';
import color from 'picocolors';
import { getPublicPackages } from '../pkg/getPublicPackages.js';
import type { PreSelectedPackages } from '../types.js';

function getAvailablePackagesForBump(packages: string[], major: string[] = [], minor: string[] = []): string[] {
  return packages.filter(pkg => !major.includes(pkg) && !minor.includes(pkg));
}

export async function promptForVersionBumps(preSelectedPackages: PreSelectedPackages): Promise<PreSelectedPackages> {
  const allPackages = await getPublicPackages();

  const changedPackages = Array.from(
    new Set([...preSelectedPackages.major, ...preSelectedPackages.minor, ...preSelectedPackages.patch]),
  );
  const unchangedPackages = allPackages.filter(pkg => !changedPackages.includes(pkg.packageJson.name));

  const result = await p.group(
    {
      packages: () => {
        return p.autocompleteMultiselect({
          message: `Which packages would you like to include?`,
          options: [
            ...changedPackages.map(pkg => ({ value: pkg, label: pkg, hint: 'changed' })),
            ...unchangedPackages.map(pkg => ({ value: pkg.packageJson.name, label: pkg.packageJson.name })),
          ],
          placeholder: 'Type to search...',
          maxItems: 20,
          required: true,
          initialValues: changedPackages,
        });
      },
      major: ({ results }): Promise<string[]> => {
        const packages = (results.packages ?? []) as string[];
        return p.multiselect({
          message: `Which packages should have a ${color.red('major')} bump?`,
          options: packages.map((value: string) => ({ value })),
          initialValues: preSelectedPackages.major.filter(pkg => packages.includes(pkg)),
          required: false,
          showInstructions: true,
        }) as Promise<string[]>;
      },
      minor: ({ results }): Promise<string[]> => {
        const packages = (results.packages ?? []) as string[];
        const possiblePackages = getAvailablePackagesForBump(packages, results.major as string[] | undefined);

        if (possiblePackages.length === 0) {
          return Promise.resolve([] as string[]);
        }

        return p.multiselect({
          message: `Which packages should have a ${color.yellow('minor')} bump?`,
          options: possiblePackages.map(value => ({ value })),
          initialValues: preSelectedPackages.minor.filter(pkg => packages.includes(pkg)),
          required: false,
          showInstructions: true,
        }) as Promise<string[]>;
      },
      patch: async ({ results }): Promise<string[]> => {
        const packages = (results.packages ?? []) as string[];
        const possiblePackages = getAvailablePackagesForBump(
          packages,
          results.major as string[] | undefined,
          results.minor as string[] | undefined,
        );

        if (possiblePackages.length === 0) {
          return Promise.resolve([] as string[]);
        }
        const note = possiblePackages.join(',');

        p.log.step(`These packages will have a ${color.green('patch')} bump.\n${color.dim(note)}`);
        return possiblePackages;
      },
    },
    {
      onCancel: () => {
        p.cancel('Version selection cancelled.');
        process.exit(0);
      },
    },
  );

  return result as PreSelectedPackages;
}
