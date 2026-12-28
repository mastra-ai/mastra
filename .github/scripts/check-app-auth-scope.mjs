// Every workflow step that mints a Dane installation token through
// ./.github/actions/app-auth declares its own scope. Two scopes are easy to
// copy-paste by accident and reach far beyond one job:
// - `owner:` without `repositories:` mints a token for every repository in the org.
// - `permission-administration` can create and reconfigure repositories org-wide.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

// Jobs that are allowed to keep one of the scopes above, as
// `<workflow file>:<job id>` mapped to the reason. Keyed by job and not by file
// so that the rest of the workflow stays checked: a file may hold one job that
// needs a wide token and others that must not have one.
//
// Adding an entry is a security decision, not a formality. The token can then
// reach every repository in the org, and with administration it can create,
// rename, archive and reconfigure them. Get a review from a repository admin,
// keep the job manual where you can, and explain in the workflow itself why the
// narrower scope does not work.
export const SCOPE_EXCEPTIONS = new Map([
  [
    'sync-templates.yml:create-template-repos',
    'Creates the missing mastra-ai/<template> repositories and pushes their first commit. ' +
      'A token cannot be scoped to a repository that does not exist yet, and creating one needs ' +
      'administration: write. Manual, opt-in and main-only; the sync job that runs on every push is scoped.',
  ],
]);

const APP_AUTH = './.github/actions/app-auth';

const isBlank = value => value === undefined || value === null || String(value).trim() === '';

// `file` may be a path or a bare name; exceptions are keyed by the file's name.
const exceptionKey = (file, jobId) => `${path.basename(file)}:${jobId}`;

export function checkWorkflow(file, text, exceptions = SCOPE_EXCEPTIONS) {
  let workflow;
  try {
    workflow = parse(text, { merge: true });
  } catch (error) {
    return { problems: [`${file}: could not parse YAML: ${error.message.split('\n')[0]}`], used: [] };
  }
  const problems = [];
  const used = [];
  for (const [jobId, job] of Object.entries(workflow?.jobs ?? {})) {
    for (const [index, step] of (job?.steps ?? []).entries()) {
      if (String(step?.uses ?? '').replace(/\/+$/, '') !== APP_AUTH) continue;
      const inputs = step.with ?? {};
      const key = exceptionKey(file, jobId);
      const excepted = exceptions.has(key);
      const where = `${file}: job "${jobId}", step "${step.name ?? step.id ?? `#${index + 1}`}"`;
      const orgWide = !isBlank(inputs.owner) && isBlank(inputs.repositories);
      const administration = 'permission-administration' in inputs;
      if (excepted && (orgWide || administration)) used.push(key);
      if (orgWide && !excepted) {
        problems.push(
          `${where}: \`owner: ${inputs.owner}\` without \`repositories:\` mints a token for every repository in the org. ` +
            'Add `repositories:` listing only the repositories this job writes to, or add this job to ' +
            'SCOPE_EXCEPTIONS in .github/scripts/check-app-auth-scope.mjs after a security review.',
        );
      }
      if (administration && !excepted) {
        problems.push(
          `${where}: \`permission-administration: ${inputs['permission-administration']}\` lets the token create and reconfigure repositories. ` +
            'Remove it, or add this job to SCOPE_EXCEPTIONS in .github/scripts/check-app-auth-scope.mjs after a security review.',
        );
      }
    }
  }
  return { problems, used };
}

export function checkWorkflows(directory, exceptions = SCOPE_EXCEPTIONS) {
  const problems = [];
  const used = new Set();
  const names = readdirSync(directory)
    .filter(name => /\.ya?ml$/.test(name))
    .sort();
  for (const name of names) {
    const file = path.join(directory, name);
    const result = checkWorkflow(file, readFileSync(file, 'utf8'), exceptions);
    problems.push(...result.problems);
    for (const key of result.used) used.add(key);
  }
  // An exception that no longer covers anything is a standing permission nobody
  // is using. Report it so the list cannot quietly outlive the job it was for.
  // Only for workflows actually in this directory: a file that is not here says
  // nothing about whether its job still needs the scope.
  const present = new Set(names);
  for (const key of exceptions.keys()) {
    if (present.has(key.slice(0, key.lastIndexOf(':'))) && !used.has(key)) {
      problems.push(
        `SCOPE_EXCEPTIONS has \`${key}\`, but no app-auth step in that job requests a wider scope. ` +
          'Either the job was renamed, or it no longer needs the exception: fix the key or remove the ' +
          'entry in .github/scripts/check-app-auth-scope.mjs.',
      );
    }
  }
  return { problems, used: [...used] };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const directory = process.argv[2] ?? '.github/workflows';
  const { problems, used } = checkWorkflows(directory);
  if (problems.length > 0) {
    console.error(
      [`Found ${problems.length} over-scoped app-auth token request(s):`, ...problems.map(p => `  ${p}`)].join('\n'),
    );
    process.exit(1);
  }
  // Print the exceptions every run, so a reviewer reading a green check still
  // sees which jobs hold a wide token and why.
  for (const key of used) console.log(`::notice::Allowed by SCOPE_EXCEPTIONS: ${key} — ${SCOPE_EXCEPTIONS.get(key)}`);
  console.log(`Every app-auth step in ${directory} is scoped to named repositories without administration.`);
}
