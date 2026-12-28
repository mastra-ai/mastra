// Every workflow step that mints a Dane installation token through
// ./.github/actions/app-auth declares its own scope. Two scopes are easy to
// copy-paste by accident and reach far beyond one job:
// - `owner:` without `repositories:` mints a token for every repository in the org.
// - `permission-administration` can create and reconfigure repositories org-wide.
//
// `--inventory` prints what each credential pair is asked for across the whole
// tree instead: the union of permissions and repositories behind one private
// key is what an app has to be granted, and reading it off the workflows keeps
// it right as they change.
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

const PERMISSION_PREFIX = 'permission-';

// `${{ secrets.DANE_APP_PRIVATE_KEY }}` identifies the credential as
// `DANE_APP_PRIVATE_KEY`; anything else is reported as written.
const credentialName = value => {
  const expression = String(value ?? '').match(/^\s*\$\{\{\s*(?:vars|secrets)\.([A-Za-z0-9_]+)\s*\}\}\s*$/);
  return expression ? expression[1] : isBlank(value) ? '' : String(value).trim();
};

const trimmed = value => (isBlank(value) ? '' : String(value).trim());

// Every app-auth step in one workflow, with the scope it asks for. `inputs` is
// kept verbatim: the checks below treat a declared-but-blank permission as
// present, while the inventory reports only permissions that grant something.
export function collectCallSites(file, body) {
  let workflow;
  try {
    workflow = parse(body, { merge: true });
  } catch (error) {
    return { sites: [], parseError: `${file}: could not parse YAML: ${error.message.split('\n')[0]}` };
  }
  const sites = [];
  for (const [jobId, job] of Object.entries(workflow?.jobs ?? {})) {
    for (const [index, step] of (job?.steps ?? []).entries()) {
      if (String(step?.uses ?? '').replace(/\/+$/, '') !== APP_AUTH) continue;
      const inputs = step.with ?? {};
      const permissions = {};
      for (const [input, value] of Object.entries(inputs)) {
        if (input.startsWith(PERMISSION_PREFIX) && !isBlank(value)) {
          permissions[input.slice(PERMISSION_PREFIX.length)] = trimmed(value);
        }
      }
      sites.push({
        file,
        job: jobId,
        step: step.name ?? step.id ?? `#${index + 1}`,
        clientId: credentialName(inputs['client-id']),
        privateKey: credentialName(inputs['private-key']),
        owner: trimmed(inputs.owner),
        repositories: trimmed(inputs.repositories),
        permissions,
        inputs,
      });
    }
  }
  return { sites, parseError: null };
}

const workflowNames = directory =>
  readdirSync(directory)
    .filter(name => /\.ya?ml$/.test(name))
    .sort();

export function checkWorkflow(file, body, exceptions = SCOPE_EXCEPTIONS) {
  const { sites, parseError } = collectCallSites(file, body);
  if (parseError) return { problems: [parseError], used: [] };
  const problems = [];
  const used = [];
  for (const site of sites) {
    const { job: jobId, inputs } = site;
    const key = exceptionKey(file, jobId);
    const excepted = exceptions.has(key);
    const where = `${file}: job "${jobId}", step "${site.step}"`;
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
  return { problems, used };
}

export function checkWorkflows(directory, exceptions = SCOPE_EXCEPTIONS) {
  const problems = [];
  const used = new Set();
  const names = workflowNames(directory);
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

// Every app-auth step in the directory, in file then step order.
export function collectWorkflows(directory) {
  const sites = [];
  const parseErrors = [];
  for (const name of workflowNames(directory)) {
    const file = path.join(directory, name);
    const result = collectCallSites(file, readFileSync(file, 'utf8'));
    sites.push(...result.sites);
    if (result.parseError) parseErrors.push(result.parseError);
  }
  return { sites, parseErrors };
}

// `write` wins over `read`; an unrecognised value is kept so it shows up rather
// than being silently ranked.
const PERMISSION_RANK = { read: 1, write: 2 };
const widest = (a, b) => ((PERMISSION_RANK[b] ?? 3) > (PERMISSION_RANK[a] ?? 3) ? b : a);

const cell = value => String(value).replaceAll('|', '\\|');

// What one credential pair has to be granted is the union over its call sites,
// which is the number an app owner needs and the one nobody can read off a
// single workflow.
export function summarizeCredentials(sites) {
  const groups = new Map();
  for (const site of sites) {
    const key = `${site.privateKey || '(no private-key input)'} + ${site.clientId || '(no client-id input)'}`;
    if (!groups.has(key)) {
      groups.set(key, { key, sites: [], permissions: {}, repositories: new Set(), owners: new Set(), orgWide: false });
    }
    const group = groups.get(key);
    group.sites.push(site);
    for (const [name, level] of Object.entries(site.permissions)) {
      group.permissions[name] = group.permissions[name] ? widest(group.permissions[name], level) : level;
    }
    if (site.repositories) group.repositories.add(site.repositories);
    if (site.owner) group.owners.add(site.owner);
    if (site.owner && !site.repositories) group.orgWide = true;
  }
  return [...groups.values()].sort((a, b) => a.key.localeCompare(b.key));
}

const permissionList = permissions =>
  Object.entries(permissions)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, level]) => `${name}: ${level}`);

export function formatInventory(sites, parseErrors = []) {
  const groups = summarizeCredentials(sites);
  const files = new Set(sites.map(site => site.file));
  const lines = [
    '## app-auth call sites',
    '',
    `${sites.length} app-auth step${sites.length === 1 ? '' : 's'} across ${files.size} workflow${files.size === 1 ? '' : 's'}, ` +
      'grouped by the credential pair each one authenticates with. The union under a heading is what ' +
      'an app behind that pair has to be granted.',
  ];
  for (const error of parseErrors) lines.push('', `> Could not read: ${error}`);
  if (groups.length === 0) lines.push('', 'No app-auth steps found.');
  for (const group of groups) {
    const permissions = permissionList(group.permissions);
    const scope = group.orgWide
      ? `**every repository in ${[...group.owners].join(', ') || 'the org'}** (\`owner:\` with no \`repositories:\`)`
      : [...group.repositories].map(value => `\`${value}\``).join(', ') || '(none declared)';
    lines.push(
      '',
      `### ${group.key}`,
      '',
      `- Permissions: ${permissions.length ? permissions.map(entry => `**${entry}**`).join(', ') : '(none declared)'}`,
      `- Repository access: ${scope}`,
      '',
      '| Workflow | Job | Step | Repositories | Permissions |',
      '| --- | --- | --- | --- | --- |',
    );
    for (const site of group.sites) {
      const repositories = site.repositories
        ? `\`${cell(site.repositories)}\``
        : site.owner
          ? `_org-wide (\`owner: ${cell(site.owner)}\`)_`
          : '_(none)_';
      lines.push(
        `| \`${cell(path.basename(site.file))}\` | \`${cell(site.job)}\` | ${cell(site.step)} | ${repositories} | ` +
          `${permissionList(site.permissions).map(cell).join(', ') || '_(none)_'} |`,
      );
    }
  }
  return lines.join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const directory = args.find(argument => !argument.startsWith('--')) ?? '.github/workflows';
  if (args.includes('--inventory')) {
    const { sites, parseErrors } = collectWorkflows(directory);
    // Reporting only. A workflow that cannot be parsed is the check's to fail.
    console.log(formatInventory(sites, parseErrors));
    process.exit(0);
  }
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
