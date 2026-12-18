import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// Use the CLI's own parsers and workspace discovery so ignore glob semantics stay in sync.
const require = createRequire(import.meta.url);
const resolveFromCli = createRequire(require.resolve('@changesets/cli/package.json'));
const importFromCli = specifier => import(pathToFileURL(resolveFromCli.resolve(specifier)).href);
const { getPackages } = await importFromCli('@manypkg/get-packages');
const { readConfig } = await importFromCli('@changesets/config');
const { readChangesets } = await importFromCli('@changesets/read');

const cwd = process.cwd();
const packages = await getPackages(cwd);
const { config, errors: configErrors } = await readConfig(cwd, packages);
if (configErrors) {
  console.error(`.changeset/config.json is invalid:\n${configErrors.join('\n')}`);
  process.exit(1);
}
const changesets = await readChangesets(cwd);
const packageNames = new Set(packages.packages.map(pkg => pkg.packageJson.name));
const ignored = new Set(config.ignore);
const errors = [];

for (const changeset of changesets) {
  for (const release of changeset.releases) {
    if (!packageNames.has(release.name)) {
      errors.push(`.changeset/${changeset.id}.md: unknown workspace package "${release.name}".`);
    } else if (ignored.has(release.name)) {
      errors.push(
        `.changeset/${changeset.id}.md: package "${release.name}" is ignored by Changesets. Remove it from the changeset; delete the file if no release entries remain.`,
      );
    }
  }
}

if (errors.length > 0) {
  console.error(errors.join('\n'));
  process.exitCode = 1;
} else {
  console.log('All changeset packages exist and are not ignored.');
}
