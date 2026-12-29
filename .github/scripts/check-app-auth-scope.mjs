// Every workflow step that mints a Dane installation token goes through
// ./.github/actions/app-auth and declares its own scope. This check fails when:
// - `owner:` is set without `repositories:`, which mints a token for every
//   repository in the org.
// - `permission-administration` is requested, which can create and reconfigure
//   repositories org-wide.
// - a permission outside ALLOWED_PERMISSIONS is requested, such as
//   `permission-members: write` or `permission-organization-administration`.
// - no permission is requested, which gets every permission the app has.
// - a token is minted any other way: a GitHub App token action used directly,
//   or an app private key referenced anywhere but an app-auth step. Those
//   would bypass every rule above.
// - every secret is handed over without being named: `secrets: inherit` to a
//   workflow outside .github/workflows, or the whole `secrets` context in an
//   expression such as `toJSON(secrets)`.
// - a workflow_run or pull_request_target job checks out the PR's code or
//   downloads another run's artifacts outside PR_CODE_EXCEPTIONS. Those
//   triggers run with this repository's secrets and a write token.
// - a job's `if:` tests `github.ref ==` a literal, but its first step does not
//   compare the ref exactly. Expressions ignore case, so `refs/heads/MAIN`
//   passes `github.ref == 'refs/heads/main'`.
// Input names are compared in lowercase, as the runner matches them.
//
// `--inventory` prints what each credential pair is asked for across the whole
// tree instead: the union of permissions and repositories behind one private
// key is what an app has to be granted, and reading it off the workflows keeps
// it right as they change.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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

// workflow_run and pull_request_target jobs that are allowed to run or read
// the PR's code, as `<workflow file>:<job id>` mapped to the reason. These
// triggers get this repository's secrets even for a fork's PR, so the job must
// treat what it reads as untrusted. Same review bar as SCOPE_EXCEPTIONS.
export const PR_CODE_EXCEPTIONS = new Map([
  [
    'secrets.test-workspaces.yml:check-changes',
    "Downloads Prebuild's list of changed workspaces and reads it as data, after checking it is for the head commit.",
  ],
  [
    'secrets.test-workspaces.yml:test-cloud',
    "Runs the PR's own workspace tests with the cloud test keys. Same-repository PRs only, and only on a commit " +
      'someone with write access approved (check-changes decides).',
  ],
]);

// Permissions an app-auth step may request, and the levels allowed for each.
// Anything else fails until it is added here in review. `administration` is not
// here: it goes through SCOPE_EXCEPTIONS per job.
export const ALLOWED_PERMISSIONS = new Map([
  ['contents', ['read', 'write']],
  ['issues', ['read', 'write']],
  ['pull-requests', ['read', 'write']],
  ['checks', ['read', 'write']],
  ['statuses', ['read', 'write']],
  ['members', ['read']],
]);

const APP_AUTH = './.github/actions/app-auth';
// Actions that mint a GitHub App token, such as actions/create-github-app-token
// or tibdex/github-app-token. Only app-auth may use one.
const TOKEN_ACTION = /(^|\/)[\w.-]*app-token(@|$)/i;
// A secret holding an app private key, e.g. `secrets.DANE_APP_PRIVATE_KEY`.
const PRIVATE_KEY_SECRET = /secrets\s*(\.\s*|\[\s*['"])[\w-]*private[_-]?key/i;

const isBlank = value => value === undefined || value === null || String(value).trim() === '';

// `file` may be a path or a bare name; exceptions are keyed by the file's name.
const exceptionKey = (file, jobId) => `${path.basename(file)}:${jobId}`;

const usesAppAuth = step => String(step?.uses ?? '').replace(/\/+$/, '') === APP_AUTH;

// The runner matches `with:` names regardless of case, and app-auth forwards
// them in lowercase, so `Permission-Administration:` still requests
// administration. Compare names in lowercase too.
const lowercaseKeys = inputs =>
  Object.fromEntries(Object.entries(inputs ?? {}).map(([name, value]) => [name.toLowerCase(), value]));

// `secrets` used as a whole rather than as `secrets.NAME` or `secrets['NAME']`,
// e.g. `toJSON(secrets)` or `secrets[inputs.name]`. That hands over every
// secret, the app private key included, without naming it. Only a literal name
// is exempt; part of a longer name, like `inputs.my-secrets`, is not the context.
// The runner reads context names regardless of case, so `SECRETS` counts too.
const WHOLE_SECRETS = /(?<![\w.-])secrets(?![\w-])(?!\s*(\.\s*\w|\[\s*(['"])[^'"]+\2\s*\]))/i;

// Yields every string in `value` with the path of keys that leads to it.
function* strings(value, keys = []) {
  if (typeof value === 'string') yield [value, keys];
  else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) yield* strings(child, [...keys, key]);
  }
}

function checkAppAuthStep(where, inputs, excepted) {
  const problems = [];
  const orgWide = !isBlank(inputs.owner) && isBlank(inputs.repositories);
  const administration = 'permission-administration' in inputs;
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
  const permissions = Object.keys(inputs).filter(name => name.startsWith('permission-'));
  if (permissions.length === 0) {
    problems.push(
      `${where}: requests no \`permission-*\`, so the token gets every permission the app has. ` +
        'List only the permissions this job uses.',
    );
  }
  for (const name of permissions) {
    if (name === 'permission-administration') continue;
    const level = String(inputs[name]).trim();
    const allowed = ALLOWED_PERMISSIONS.get(name.slice('permission-'.length));
    if (!allowed?.includes(level)) {
      problems.push(
        `${where}: \`${name}: ${level}\` is not allowed. App-auth steps may request ` +
          [...ALLOWED_PERMISSIONS].map(([permission, levels]) => `${permission} (${levels.join('/')})`).join(', ') +
          '. Anything wider needs a security review and an entry in ALLOWED_PERMISSIONS in .github/scripts/check-app-auth-scope.mjs.',
      );
    }
  }
  return { problems, used: excepted && (orgWide || administration) };
}

// A step that mints a token with its own action is never checked by the rules
// above.
function checkTokenActions(where, steps) {
  const problems = [];
  for (const [index, step] of (steps ?? []).entries()) {
    const uses = String(step?.uses ?? '');
    if (TOKEN_ACTION.test(uses)) {
      problems.push(
        `${where(step, index)}: \`uses: ${uses}\` mints an app token outside ${APP_AUTH}, so its scope is never checked. ` +
          `Use ${APP_AUTH} instead.`,
      );
    }
  }
  return problems;
}

// An app private key read anywhere but app-auth's `private-key` input (an env
// var, a script, another action) can mint a token this check never sees.
function checkPrivateKeys(file, workflow) {
  const problems = [];
  for (const [value, keys] of strings(workflow)) {
    if (!PRIVATE_KEY_SECRET.test(value)) continue;
    const [jobsKey, jobId, stepsKey, index, withKey, input] = keys;
    const allowed =
      keys.length === 6 &&
      jobsKey === 'jobs' &&
      stepsKey === 'steps' &&
      withKey === 'with' &&
      input === 'private-key' &&
      usesAppAuth(workflow.jobs[jobId].steps[index]);
    if (!allowed) {
      problems.push(
        `${file}: \`${keys.join('.')}\` reads an app private key outside ${APP_AUTH}'s \`private-key\` input. ` +
          `Mint the token with ${APP_AUTH} instead, so its scope is checked.`,
      );
    }
  }
  return problems;
}

// Only expressions are checked: `secrets` in plain text, such as a step name, is
// harmless.
// Yields the code of each `${{ }}` expression in `value`, with the contents of
// its string literals replaced by `s`, so `'Secrets'` is not read as the
// context and a `}}` inside a string does not end the expression. Strings are
// single-quoted, with `''` as an escaped quote.
function* expressionCode(value) {
  let start = value.indexOf('${{');
  while (start !== -1) {
    let code = '';
    let i = start + 3;
    for (; i < value.length && !value.startsWith('}}', i); i++) {
      if (value[i] !== "'") {
        code += value[i];
        continue;
      }
      for (i++; i < value.length; i++) {
        if (value[i] === "'" && value[i + 1] === "'") i++;
        else if (value[i] === "'") break;
      }
      code += "'s'";
    }
    yield code;
    start = value.indexOf('${{', i + 2);
  }
}

function checkWholeSecrets(file, workflow) {
  const problems = [];
  for (const [value, keys] of strings(workflow)) {
    if ([...expressionCode(value)].some(code => WHOLE_SECRETS.test(code))) {
      problems.push(
        `${file}: \`${keys.join('.')}\` passes the whole \`secrets\` context, which includes the app private key. ` +
          'Name only the secrets it needs.',
      );
    }
  }
  return problems;
}

const PRIVILEGED_TRIGGERS = ['workflow_run', 'pull_request_target'];
// The PR's branch or commit as a workflow_run or pull_request_target event names
// it, or as a PR ref (refs/pull/N/head or refs/pull/N/merge).
const PR_HEAD =
  /github\.(event\.(workflow_run\.(head_|pull_requests\b)|pull_request\.(head\b|merge_commit_sha\b))|head_ref\b)|refs\/pull\//i;

const triggers = on => (typeof on === 'string' ? [on] : Array.isArray(on) ? on.map(String) : Object.keys(on ?? {}));

// This run's own ID, which selects this run's artifacts, not the PR's.
const CURRENT_RUN_ID = /^\$\{\{\s*github\.run_id\s*\}\}$/i;
const isCurrentRepository = value =>
  isBlank(value) || /^\$\{\{\s*github\.repository\s*\}\}$/i.test(String(value).trim());

// `gh run download` of anything but this run. Only `${{ github.run_id }}` as the first argument
// counts: Actions fills it in before the shell runs, so the script can't change it, unlike
// `$GITHUB_RUN_ID`. After it, only the name, pattern and directory flags are allowed, so no
// spelling of `-R`/`--repo` (`-Rx`, `--repo=x`, after a `\` line break) gets through.
// GH_REPO/GH_HOST set in the workflow, job or step env or anywhere in the script also count
// as another run.
const GH_TARGET = /^GH_(?:REPO|HOST)$/i;
const SHELL_WORD = /"(?:[^"\\]|\\.)*"|'[^']*'|\$\{\{[^}]*\}\}|[^\s"']+/g;
const DOWNLOAD_FLAG = /^(?:-[nDp]|--(?:name|dir|pattern))$/;
const DOWNLOAD_FLAG_WITH_VALUE = /^(?:-[nDp].|--(?:name|dir|pattern)=)/;
function downloadsThisRun(args) {
  // A quote left open means the command was cut inside a value; don't guess at the rest.
  if (args.replace(SHELL_WORD, '').trim()) return false;
  const words = args.match(SHELL_WORD) ?? [];
  if (!/^(["']?)\$\{\{\s*github\.run_id\s*\}\}\1$/i.test(words[0] ?? '')) return false;
  for (let i = 1; i < words.length; i++) {
    if (DOWNLOAD_FLAG.test(words[i]) && i + 1 < words.length) i++;
    else if (!DOWNLOAD_FLAG_WITH_VALUE.test(words[i])) return false;
  }
  return true;
}
function downloadsOtherRun(step, inheritedEnv) {
  const run = String(step?.run ?? '').replace(/\\\r?\n/g, ' ');
  const downloads = [...run.matchAll(/\bgh\s+run\s+download\b([^\n;&|]*)/g)];
  if (downloads.length === 0) return false;
  const envs = [...inheritedEnv, step?.env];
  const redirected =
    envs.some(env => Object.keys(env && typeof env === 'object' ? env : {}).some(name => GH_TARGET.test(name))) ||
    /\bGH_(?:REPO|HOST)\b/i.test(run);
  if (redirected) return true;
  // The command ends at the first `;`, `&`, `|` or line break outside quotes and comments, so a
  // value like `-D "out;part"` doesn't hide the flags after it.
  const code = shellCode(run);
  return downloads.some(match => {
    const start = match.index + match[0].length - match[1].length;
    const end = code.slice(start).search(/[\n;&|]/);
    return !downloadsThisRun(run.slice(start, end === -1 ? run.length : start + end).trim());
  });
}

// A job started by workflow_run or pull_request_target has the repository's
// secrets and a write token, so the PR's code must not reach it: not checked
// out, and not as another run's artifacts.
function checkPrCode(file, jobId, job, excepted, workflowEnv) {
  const problems = [];
  for (const [index, step] of (job?.steps ?? []).entries()) {
    const where = `${file}: job "${jobId}", step "${step?.name ?? step?.id ?? `#${index + 1}`}"`;
    const uses = String(step?.uses ?? '');
    const inputs = lowercaseKeys(step?.with);
    let what;
    if (/^actions\/checkout@/i.test(uses) && [inputs.ref, inputs.repository].some(v => PR_HEAD.test(String(v ?? '')))) {
      what = "checks out the PR's code";
    } else if (
      /^actions\/download-artifact@/i.test(uses) &&
      !isBlank(inputs['run-id']) &&
      !(CURRENT_RUN_ID.test(String(inputs['run-id']).trim()) && isCurrentRepository(inputs.repository))
    ) {
      what = "downloads another run's artifacts, which the PR's code can write";
    } else if (downloadsOtherRun(step, [workflowEnv, job?.env])) {
      what = "downloads another run's artifacts, which the PR's code can write";
    }
    if (what && !excepted) {
      problems.push(
        `${where}: ${what}, in a job started by ${PRIVILEGED_TRIGGERS.join(' or ')}, which has this repository's ` +
          'secrets. Do it in the pull_request workflow instead, or add this job to PR_CODE_EXCEPTIONS in ' +
          '.github/scripts/check-app-auth-scope.mjs after a security review.',
      );
    }
    if (what && excepted) return { problems, used: true };
  }
  return { problems, used: false };
}

// `github.ref == 'refs/heads/main'` in an `if:` also matches `refs/heads/MAIN`:
// expressions compare strings without regard to case. The job's first step has
// to compare the ref exactly, in the shell, and fail.
const REF_EQUALS = /github\.ref(?:_name)?\s*==\s*'([^']*)'|'([^']*)'\s*==\s*github\.ref(?:_name)?\b/gi;
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The variables in the guard's shell that hold the real ref: $GITHUB_REF or
// $GITHUB_REF_NAME, or an env entry set to exactly `${{ github.ref }}` or
// `${{ github.ref_name }}`.
function refVariables(step) {
  const names = ['GITHUB_REF', 'GITHUB_REF_NAME'];
  for (const [name, value] of Object.entries(step?.env ?? {})) {
    if (/^\$\{\{\s*github\.ref(_name)?\s*\}\}$/i.test(String(value).trim())) names.push(name);
  }
  return names;
}

// `exit 1` as a command: at the start of a line or after `;`, `{`, `then` or `&&`.
const EXIT_COMMAND = /(?:^|[\n;{]|&&|\bthen\b)\s*exit\s+1\b/;

// The run script with comments removed and quoted text blanked (same length, so indexes line
// up with the original). Bash ignores a quoted `#`, and words in strings aren't commands.
function shellCode(script) {
  let out = '';
  let quote = null;
  for (let i = 0; i < script.length; i++) {
    const c = script[i];
    if (quote) {
      if (c === '\\' && quote === '"' && i + 1 < script.length) {
        out += '  ';
        i++;
      } else if (c === quote) {
        quote = null;
        out += c;
      } else {
        out += c === '\n' ? '\n' : ' ';
      }
    } else if (c === '"' || c === "'") {
      quote = c;
      out += c;
    } else if (c === '#' && (i === 0 || /\s/.test(script[i - 1]))) {
      while (i < script.length && script[i] !== '\n') {
        out += ' ';
        i++;
      }
      if (i < script.length) out += '\n';
    } else {
      out += c;
    }
  }
  return out;
}

function checkRefGuard(file, jobId, job) {
  const refs = [...String(job?.if ?? '').matchAll(REF_EQUALS)].map(match => match[1] ?? match[2]);
  if (refs.length === 0) return [];
  const first = job?.steps?.[0];
  const run = String(first?.run ?? '');
  // A guard that can be skipped or whose failure is ignored doesn't stop the job.
  const runs = first && first.if === undefined && !first['continue-on-error'];
  const variables = refVariables(first).map(escape).join('|');
  // The exit has to be what runs on a mismatch: a command in `if [ ... != ref ]; then ... fi`
  // (before any else/elif), or chained as `[ ... != ref ] && exit 1` / `&& { ...; exit 1; }`
  // followed by another command.
  // Words inside quotes and comments don't count, so `echo "else"` or `# exit 1` can't fool it.
  const guarded = ref => {
    if (!runs) return false;
    const test = new RegExp(
      `\\[\\[?\\s*["']?\\$\\{?(?:${variables})\\}?["']?\\s*!=\\s*["']${escape(ref)}["']\\s*\\]\\]?`,
      'g',
    );
    const code = shellCode(run);
    for (const match of run.matchAll(test)) {
      // Only a comparison that is itself code, not inside a comment or a string.
      if (code.slice(match.index, match.index + 1) !== run[match.index]) continue;
      const before = code.slice(0, match.index);
      const after = code.slice(match.index + match[0].length);
      if (/(?:^|[\s;])if\s*$/.test(before)) {
        const then = after.match(/^\s*(?:;|\n)\s*then\b/);
        if (!then) continue;
        const body = after.slice(then[0].length).split(/\b(?:fi|else|elif)\b/)[0];
        if (EXIT_COMMAND.test(body)) return true;
      } else {
        // `[ ... != ref ] && exit 1` returns the comparison's status, 1, when the ref is right.
        // As the script's last command that fails every run, so a new command has to follow it,
        // after `;` or a line break. A bare `;` or a further `&& ...` still ends on that status.
        const chain = after.match(/^\s*&&\s*(?:exit\s+1\b|\{[^}]*(?:^|[\s;{])exit\s+1\b[^}]*\})/);
        if (chain && /^[ \t]*(?:;|\n)\s*[^\s;&|]/.test(after.slice(chain[0].length))) return true;
      }
    }
    return false;
  };
  return refs
    .filter(ref => !guarded(ref))
    .map(
      ref =>
        `${file}: job "${jobId}" runs only when \`github.ref == '${ref}'\`, which also matches other casings of it. ` +
        `Make its first step (with no \`if:\` or \`continue-on-error\`) compare the ref exactly and exit 1 ` +
        `(\`REF: \${{ github.ref }}\` then \`[ "$REF" != "${ref}" ]\`), as sync-templates.yml does.`,
    );
}

export function checkWorkflow(file, text, exceptions = SCOPE_EXCEPTIONS, prCodeExceptions = PR_CODE_EXCEPTIONS) {
  let workflow;
  try {
    workflow = parse(text, { merge: true });
  } catch (error) {
    return { problems: [`${file}: could not parse YAML: ${error.message.split('\n')[0]}`], used: [] };
  }
  const problems = [];
  const used = [];
  const privileged = triggers(workflow?.on).some(name => PRIVILEGED_TRIGGERS.includes(name));
  for (const [jobId, job] of Object.entries(workflow?.jobs ?? {})) {
    const where = (step, index) => `${file}: job "${jobId}", step "${step?.name ?? step?.id ?? `#${index + 1}`}"`;
    if (privileged) {
      const key = exceptionKey(file, jobId);
      const result = checkPrCode(file, jobId, job, prCodeExceptions.has(key), workflow?.env);
      problems.push(...result.problems);
      if (result.used) used.push(key);
    }
    problems.push(...checkRefGuard(file, jobId, job));
    for (const [index, step] of (job?.steps ?? []).entries()) {
      if (!usesAppAuth(step)) continue;
      const key = exceptionKey(file, jobId);
      const result = checkAppAuthStep(where(step, index), lowercaseKeys(step.with), exceptions.has(key));
      problems.push(...result.problems);
      if (result.used) used.push(key);
    }
    problems.push(...checkTokenActions(where, job?.steps));
    // A local reusable workflow is scanned as its own file; any other callee is
    // never read, so it must not receive every secret.
    if (
      String(job?.secrets ?? '').toLowerCase() === 'inherit' &&
      !String(job?.uses ?? '').startsWith('./.github/workflows/')
    ) {
      problems.push(
        `${file}: job "${jobId}" passes \`secrets: inherit\` to ${job?.uses ?? 'a workflow'}, which this check does not read, ` +
          'so it gets the app private key. Pass only the secrets it needs.',
      );
    }
  }
  problems.push(...checkPrivateKeys(file, workflow));
  problems.push(...checkWholeSecrets(file, workflow));
  return { problems, used };
}

// Composite actions under .github/actions can mint tokens too. Only app-auth
// itself may use a token action or take a private key.
export function checkAction(file, text) {
  if (path.basename(path.dirname(file)) === path.basename(APP_AUTH)) return [];
  let action;
  try {
    action = parse(text, { merge: true });
  } catch (error) {
    return [`${file}: could not parse YAML: ${error.message.split('\n')[0]}`];
  }
  const where = (step, index) => `${file}: step "${step?.name ?? step?.id ?? `#${index + 1}`}"`;
  const problems = checkTokenActions(where, action?.runs?.steps);
  for (const [index, step] of (action?.runs?.steps ?? []).entries()) {
    if (usesAppAuth(step)) {
      problems.push(
        `${where(step, index)}: composite actions cannot use ${APP_AUTH}, because the scope check reads it per workflow job. ` +
          'Mint the token in the workflow and pass it in.',
      );
    }
  }
  return problems;
}

export function checkActions(directory) {
  const problems = [];
  if (!existsSync(directory)) return problems;
  for (const name of readdirSync(directory).sort()) {
    for (const file of ['action.yml', 'action.yaml'].map(f => path.join(directory, name, f))) {
      if (existsSync(file)) problems.push(...checkAction(file, readFileSync(file, 'utf8')));
    }
  }
  return problems;
}

export function checkWorkflows(directory, exceptions = SCOPE_EXCEPTIONS, prCodeExceptions = PR_CODE_EXCEPTIONS) {
  const problems = [];
  const used = new Set();
  const names = readdirSync(directory)
    .filter(name => /\.ya?ml$/.test(name))
    .sort();
  for (const name of names) {
    const file = path.join(directory, name);
    const result = checkWorkflow(file, readFileSync(file, 'utf8'), exceptions, prCodeExceptions);
    problems.push(...result.problems);
    for (const key of result.used) used.add(key);
  }
  // An exception that no longer covers anything is a standing permission nobody
  // is using. Report it so the list cannot quietly outlive the job it was for.
  // Only for workflows actually in this directory: a file that is not here says
  // nothing about whether its job still needs the scope.
  const present = new Set(names);
  for (const [list, keys, unused] of [
    ['SCOPE_EXCEPTIONS', exceptions.keys(), 'no app-auth step in that job requests a wider scope'],
    ['PR_CODE_EXCEPTIONS', prCodeExceptions.keys(), "that job no longer reads the PR's code"],
  ]) {
    for (const key of keys) {
      if (present.has(key.slice(0, key.lastIndexOf(':'))) && !used.has(key)) {
        problems.push(
          `${list} has \`${key}\`, but ${unused}. ` +
            'Either the job was renamed, or it no longer needs the exception: fix the key or remove the ' +
            'entry in .github/scripts/check-app-auth-scope.mjs.',
        );
      }
    }
  }
  return { problems, used: [...used] };
}

const PERMISSION_PREFIX = 'permission-';

// `${{ secrets.DANE_APP_PRIVATE_KEY }}` identifies the credential as
// `DANE_APP_PRIVATE_KEY`; anything else is reported as written.
const credentialName = value => {
  const expression = String(value ?? '').match(/^\s*\$\{\{\s*(?:vars|secrets)\.([A-Za-z0-9_]+)\s*\}\}\s*$/i);
  return expression ? expression[1] : isBlank(value) ? '' : String(value).trim();
};

const trimmed = value => (isBlank(value) ? '' : String(value).trim());

const workflowNames = directory =>
  readdirSync(directory)
    .filter(name => /\.ya?ml$/.test(name))
    .sort();

// Every app-auth step in one workflow, with the scope it asks for. Only
// permissions that grant something are listed; the check above is what fails a
// step that declares none.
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
      if (!usesAppAuth(step)) continue;
      const inputs = lowercaseKeys(step.with);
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
      });
    }
  }
  return { sites, parseError: null };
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

// One table row per site: a multi-line `repositories: |` value would otherwise split it.
const cell = value =>
  String(value)
    .replace(/\s*\r?\n\s*/g, ' ')
    .replaceAll('|', '\\|');

// What one credential pair has to be granted is the union over its call sites,
// which is the number an app owner needs and the one nobody can read off a
// single workflow.
export function summarizeCredentials(sites) {
  const groups = new Map();
  for (const site of sites) {
    const key = `${site.privateKey || '(no private-key input)'} + ${site.clientId || '(no client-id input)'}`;
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        sites: [],
        permissions: {},
        repositories: new Set(),
        owners: new Set(),
        orgWide: false,
        // A step with neither owner nor repositories gets only its own repository.
        currentRepository: false,
        // A step that declares no permission gets every permission the app has.
        allPermissions: false,
      });
    }
    const group = groups.get(key);
    group.sites.push(site);
    for (const [name, level] of Object.entries(site.permissions)) {
      group.permissions[name] = group.permissions[name] ? widest(group.permissions[name], level) : level;
    }
    if (site.repositories) group.repositories.add(site.repositories);
    if (site.owner) group.owners.add(site.owner);
    if (site.owner && !site.repositories) group.orgWide = true;
    if (!site.owner && !site.repositories) group.currentRepository = true;
    if (Object.keys(site.permissions).length === 0) group.allPermissions = true;
  }
  return [...groups.values()].sort((a, b) => a.key.localeCompare(b.key));
}

const permissionList = permissions =>
  Object.entries(permissions)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, level]) => `${name}: ${level}`);

const permissionSummary = (group, permissions) => {
  const listed = permissions.map(entry => `**${entry}**`).join(', ');
  if (!group.allPermissions) return listed;
  return (
    '**every permission the app has** (a step below declares none)' +
    (listed ? `; the other steps ask for ${listed}` : '')
  );
};

export function formatInventory(sites, parseErrors = []) {
  const groups = summarizeCredentials(sites);
  const files = new Set(sites.map(site => site.file));
  const lines = [
    '## app-auth call sites',
    '',
    `${sites.length} app-auth step${sites.length === 1 ? '' : 's'} across ${files.size} workflow${files.size === 1 ? '' : 's'}, ` +
      'grouped by the credential pair each one authenticates with. The union under a heading is what ' +
      'an app behind that pair has to be granted.',
    '',
    'A token can never exceed what the app installation is granted, and a step that names no ' +
      'permission gets all of it. The installation grants are set in the app settings, not here, so ' +
      'check them against these totals.',
  ];
  for (const error of parseErrors) lines.push('', `> Could not read: ${error}`);
  if (groups.length === 0) lines.push('', 'No app-auth steps found.');
  for (const group of groups) {
    const permissions = permissionList(group.permissions);
    const scope = group.orgWide
      ? `**every repository in ${[...group.owners].join(', ') || 'the org'}** (\`owner:\` with no \`repositories:\`)`
      : [
          ...[...group.repositories].map(value => `\`${cell(value)}\``),
          ...(group.currentRepository ? ['the repository the workflow runs in'] : []),
        ].join(', ');
    lines.push(
      '',
      `### ${group.key}`,
      '',
      `- Permissions: ${permissionSummary(group, permissions)}`,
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
          : '_this repository_';
      lines.push(
        `| \`${cell(path.basename(site.file))}\` | \`${cell(site.job)}\` | ${cell(site.step)} | ${repositories} | ` +
          `${permissionList(site.permissions).map(cell).join(', ') || '_(none: every permission the app has)_'} |`,
      );
    }
  }
  return lines.join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2).filter(argument => !argument.startsWith('--'));
  const directory = args[0] ?? '.github/workflows';
  if (process.argv.includes('--inventory')) {
    const { sites, parseErrors } = collectWorkflows(directory);
    // Reporting only. A workflow that cannot be parsed is the check's to fail.
    console.log(formatInventory(sites, parseErrors));
    process.exit(0);
  }
  // Actions are checked when named, or by default when no workflow directory is.
  const actions = args[1] ?? (args[0] ? undefined : '.github/actions');
  const { problems, used } = checkWorkflows(directory);
  if (actions) problems.push(...checkActions(actions));
  if (problems.length > 0) {
    console.error([`Found ${problems.length} app token problem(s):`, ...problems.map(p => `  ${p}`)].join('\n'));
    process.exit(1);
  }
  // Print the exceptions every run, so a reviewer reading a green check still
  // sees which jobs hold a wide token and why.
  for (const key of used) {
    const list = SCOPE_EXCEPTIONS.has(key) ? 'SCOPE_EXCEPTIONS' : 'PR_CODE_EXCEPTIONS';
    console.log(`::notice::Allowed by ${list}: ${key} — ${SCOPE_EXCEPTIONS.get(key) ?? PR_CODE_EXCEPTIONS.get(key)}`);
  }
  console.log(
    `Every app token in ${directory}${actions ? ` and ${actions}` : ''} is minted by app-auth, ` +
      'scoped to named repositories and limited to ALLOWED_PERMISSIONS.',
  );
}
