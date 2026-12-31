// Pre mode archives consumed changesets in .changeset/pre/, and a stable release
// applies every archived file. The PR changeset checks only look at
// .changeset/*.md, so anything else under .changeset/pre/ would skip release
// validation and the major-bump approval gate.
import { execFileSync } from 'node:child_process';

const [base, head] = process.argv.slice(2);
if (!base || !head) {
  console.error('Usage: node .github/scripts/check-archived-changesets.mjs <base> <head>');
  process.exit(2);
}

const diff = execFileSync(
  'git',
  ['diff', '--name-status', '-z', '-M100%', '-l0', `${base}...${head}`, '--', '.changeset'],
  { encoding: 'utf8' },
).split('\0');

const isArchived = file => file.startsWith('.changeset/pre/');
// version-prerelease.sh creates this patch in the same commit that archives it.
const docsPatch = '---\n"@mastra/mcp-docs-server": patch\n---\n\nRefresh the bundled documentation snapshot.\n';
let movedPending = false;
let generatedDocs;
const problems = [];
for (let i = 0; i < diff.length - 1;) {
  const status = diff[i++];
  const paths = status.startsWith('R') || status.startsWith('C') ? [diff[i++], diff[i++]] : [diff[i++]];
  if (!paths.some(isArchived)) continue;

  const [from, to] = paths;
  const name = from.slice('.changeset/'.length);
  const archivedByRelease = status === 'R100' && !name.includes('/') && to === `.changeset/pre/${name}`;
  if (archivedByRelease) {
    if (name.endsWith('.md')) movedPending = true;
    continue;
  }
  if (status === 'D') continue;
  if (status === 'A' && !generatedDocs && /^\.changeset\/pre\/[\w-]+\.md$/.test(from)) {
    const content = execFileSync('git', ['show', `${head}:${from}`], { encoding: 'utf8' });
    if (content === docsPatch) {
      generatedDocs = from;
      continue;
    }
  }
  problems.push(`${status}\t${paths.join(' -> ')}`);
}
if (generatedDocs && !movedPending) problems.push(`A\t${generatedDocs}`);

if (problems.length > 0) {
  console.error(
    [
      'Only the release process may write to .changeset/pre/, by moving a pending changeset there unchanged.',
      'Add new changesets directly in .changeset/ instead:',
      ...problems.map(problem => `  ${problem}`),
    ].join('\n'),
  );
  process.exit(1);
}
console.log('All .changeset/pre/ changes are unchanged release archives.');
