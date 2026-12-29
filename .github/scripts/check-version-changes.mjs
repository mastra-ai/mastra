#!/usr/bin/env node
// Checks that the changes from one commit to another (or to the git index) are only a
// stable version bump: package.json versions and dependency ranges, CHANGELOG.md files,
// and consumed .changeset files. Anything else, including a package changing its name,
// visibility, scripts or dependencies, fails.
//
// The release jobs copy this file out of the dispatched commit before checking out
// anything else, so it never runs from the commit it is checking.
//
// Usage: check-version-changes.mjs <from> <to>    (<to> may be ":index" for staged changes)
import { execFileSync } from 'node:child_process';

const [from, to] = process.argv.slice(2);
if (!from || !to) {
  console.log('::error::Usage: check-version-changes.mjs <from> <to|:index>');
  process.exit(2);
}
const staged = to === ':index';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const range = staged ? ['--cached', from] : [from, to];
const fail = message => {
  console.log(`::error::${message}`);
  process.exit(1);
};

const manifests = [];
let consumedChangesets = false;
const fields = git('diff', '--raw', '--no-renames', '--no-abbrev', '-z', ...range).split('\0');
for (let i = 0; i + 1 < fields.length; i += 2) {
  const [meta, path] = [fields[i], fields[i + 1]];
  const [, newMode, , , status] = meta.split(' ');
  if (status !== 'D' && newMode !== '100644') fail(`${path} has mode ${newMode}; only regular files may change.`);
  if (status === 'M' && (path === 'package.json' || path.endsWith('/package.json'))) manifests.push(path);
  else if ((status === 'A' || status === 'M') && (path === 'CHANGELOG.md' || path.endsWith('/CHANGELOG.md'))) continue;
  // Versioning consumes pending changesets (top-level .md files); leaving prerelease mode
  // also deletes pre.json and the changesets archived in .changeset/pre/. config.json,
  // README.md and anything nested deeper stay.
  else if (
    status === 'D' &&
    (path === '.changeset/pre.json' || /^\.changeset\/(?:pre\/)?(?!README\.md$)[^/]+\.md$/.test(path))
  )
    consumedChangesets = true;
  else fail(`${path} (${status}) changed; only package.json versions, CHANGELOG.md and consumed .changeset files may.`);
}

const read = (rev, path) => JSON.parse(git('show', staged && rev === to ? `:${path}` : `${rev}:${path}`));
const deps = new Set(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sortedKeys = o => Object.keys(o ?? {}).sort();
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
for (const path of manifests) {
  const before = read(from, path);
  const after = read(to, path);
  const ok =
    same(sortedKeys(before), sortedKeys(after)) &&
    Object.keys(before).every(key =>
      key === 'version'
        ? matches(/^[0-9A-Za-z.+-]+$/, after.version)
        : deps.has(key)
          ? same(sortedKeys(before[key]), sortedKeys(after[key])) &&
            Object.keys(before[key] ?? {}).every(
              dep =>
                before[key][dep] === after[key][dep] ||
                matches(/^(workspace:)?[0-9A-Za-z.^~<>=|* -]+$/, after[key][dep]),
            )
          : same(before[key], after[key]),
    );
  if (!ok) fail(`${path} changes more than its version and dependency ranges.`);
}
// Removing changesets without bumping anything would ship a release that applied none of
// them, e.g. a commit that only deletes pre.json and the archive.
if (consumedChangesets && !manifests.some(path => read(from, path).version !== read(to, path).version))
  fail('Changesets were removed without versioning any package.');
console.log(`Version changes checked: ${manifests.length} package.json files, versions and dependency ranges only.`);
