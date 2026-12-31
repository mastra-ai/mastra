import { createHash } from 'node:crypto';
import { gitAuthFlag, repoCloneCommand } from './repo-clone';

/** Directory, relative to the template's build cwd, that holds every marker below. */
export const SETUP_MARKER_DIR = '.mastra-sandbox';

/**
 * Setup completion marker shared by repo templates and their consumers.
 *
 * A repo template writes this file beside the checkout as its last build
 * step, so it exists only in images where every setup command succeeded. Its
 * content is a digest of the setup commands the image ran, letting a sandbox
 * booted from the image tell whether the setup it is about to run already
 * happened. Relative to the template's build cwd, which is also the runtime
 * working directory the repo was cloned into.
 *
 * This is the single-repository marker. Templates built from a repository
 * list write one marker per repository instead ({@link repoSetupMarkerPath}).
 */
export const SETUP_MARKER_PATH = '.mastra-sandbox/setup';

/**
 * Marker for the workspace-level setup of a multi-repository template: the
 * commands that ran at the working directory after every repository was set
 * up. Written by the last of those commands, so a template without any has no
 * workspace marker.
 */
export const WORKSPACE_SETUP_MARKER_PATH = '.mastra-sandbox/workspace-setup';

/**
 * One line per repository directory whose setup failed while the build was
 * told to continue. Absent when nothing failed. Consumers check this before
 * trusting a per-repository marker: that marker means every step ran, not
 * that every step succeeded.
 */
export const SETUP_FAILED_MARKER_PATH = '.mastra-sandbox/setup-failed';

/** Per-repository marker of a multi-repository template, keyed by the clone directory name. */
export function repoSetupMarkerPath(repoDir: string): string {
  return `${SETUP_MARKER_DIR}/repos/${repoDir}`;
}

/** Blank entries never become build steps, so they never count toward the digest either. */
export function normalizeSetupCommands(setupCommand: string | readonly string[] | undefined): string[] {
  const list = setupCommand === undefined ? [] : Array.isArray(setupCommand) ? setupCommand : [setupCommand];
  return (list as string[]).filter(command => command.trim() !== '');
}

/** The marker content for a setup command list: `sha256:<hex>` over the commands joined by newlines. */
export function setupMarkerContent(setupCommand: string | readonly string[] | undefined): string {
  const digest = createHash('sha256').update(normalizeSetupCommands(setupCommand).join('\n')).digest('hex');
  return `sha256:${digest}`;
}

/** Shell step that writes the marker relative to the cwd. `content` is a digest, so it is shell-safe. */
export function setupMarkerCommand(content: string, markerPath: string = SETUP_MARKER_PATH): string {
  return `mkdir -p "$(dirname "${markerPath}")" && printf '%s' '${content}' > "${markerPath}"`;
}

/**
 * The workspace setup commands as build steps, the last one writing the
 * workspace marker before it runs. A failing command fails the build, so the
 * marker is only kept once every command ran. No commands, no steps: sessions
 * only look for the marker when there is a workspace setup command.
 */
export function workspaceSetupSteps(setupCommand: string | readonly string[] | undefined): string[] {
  const commands = normalizeSetupCommands(setupCommand);
  const marker = setupMarkerCommand(setupMarkerContent(commands), WORKSPACE_SETUP_MARKER_PATH);
  return commands.map((command, index) => (index === commands.length - 1 ? `${marker} && ${command}` : command));
}

/** A clone directory name is one path segment of word characters, dots and dashes, so it never needs quoting. */
const REPO_DIR_PATTERN = /^[\w.-]+$/;

export interface GuardedSetupCommandOptions {
  /** Clone directory the command runs in, relative to the build cwd. Shell-safe (`[\w.-]` only). */
  repoDir: string;
  /** The setup command, run verbatim inside `repoDir`. */
  command: string;
  /** When true a failure appends `repoDir` to {@link SETUP_FAILED_MARKER_PATH} instead of failing the step. */
  continueOnFailure: boolean;
}

/**
 * Shell step that runs one setup command inside a repository clone.
 *
 * Without the guard this is the plain `cd "<dir>" && <cmd>` step. With it,
 * the `cd` sits inside the parenthesized group so that the failure branch
 * runs back at the build cwd and the failure list lands at the workspace
 * level, never inside the repository.
 */
export function guardedSetupCommand({ repoDir, command, continueOnFailure }: GuardedSetupCommandOptions): string {
  if (!REPO_DIR_PATTERN.test(repoDir)) {
    throw new TypeError(`Repository directory "${repoDir}" must match ${REPO_DIR_PATTERN}.`);
  }
  if (!continueOnFailure) return `cd "${repoDir}" && ${command}`;
  // The command runs through `sh -c` so a trailing comment, heredoc or stray
  // quote inside it cannot swallow the guard, and the whole step stays on one
  // line (a Dockerfile RUN cannot span lines). One line per repository,
  // however many of its setup commands fail.
  return (
    `( cd "${repoDir}" && sh -c ${shellQuote(command)} ) && ${repoResultCommand(repoDir, 'setup', 'ok')} || ` +
    `{ ${repoResultCommand(repoDir, 'setup', 'failed')}; mkdir -p "${SETUP_MARKER_DIR}" && grep -qxF -- '${repoDir}' "${SETUP_FAILED_MARKER_PATH}" 2>/dev/null || ` +
    `printf '%s\\n' '${repoDir}' >> "${SETUP_FAILED_MARKER_PATH}"; }`
  );
}

/**
 * One file per repository directory the build could not clone, fetch or
 * check out while told to continue, holding the end of git's error output.
 * That repository's setup commands and marker are skipped, so consumers
 * check this before anything else about the repository.
 */
export const CLONE_FAILED_MARKER_DIR = '.mastra-sandbox/clone-failed';

/** The clone-failure file of one repository, keyed by the clone directory name. */
export function repoCloneFailedPath(repoDir: string): string {
  return `${CLONE_FAILED_MARKER_DIR}/${repoDir}`;
}

export interface GuardedRepoStepsOptions {
  /** Clone directory, relative to the build cwd. Shell-safe (`[\w.-]` only). */
  repoDir: string;
  /** Plain https clone URL, without credentials. */
  cloneUrl: string;
  /** Name of the build env var holding the repository's token, when it needs one. */
  tokenEnv?: string;
  /** Commit to fetch and check out. Omit to keep the default branch's head. */
  sha?: string;
  /** Setup commands, each run inside `repoDir`. */
  setupCommands: string[];
  /** This repository's setup marker: where it goes, and its content (a digest, so shell-safe). */
  marker: { path: string; content: string };
  /**
   * When true every step runs through the build helper
   * ({@link repoHelperInstallCommand}, installed once before the first
   * repository): a clone or checkout failure writes {@link repoCloneFailedPath}
   * and the later steps of this repository are skipped, a setup failure is
   * listed in {@link SETUP_FAILED_MARKER_PATH}, and every step exits 0 so the
   * build carries on with the other repositories.
   */
  continueOnFailure: boolean;
  /** Seconds a guarded clone or checkout waits before its one retry. Defaults to 5. */
  retryDelaySeconds?: number;
}

/** Where the build helper is installed, relative to the build cwd. */
export const REPO_HELPER_PATH = `${SETUP_MARKER_DIR}/mastra-repo`;

/**
 * The build helper: runs one build step of one repository. Every step exits
 * 0, so a repository that fails doesn't fail the build; each prints a result
 * line ({@link REPO_RESULT_PREFIX}) instead. A clone or checkout that fails is
 * tried once more after a pause, and its error is kept as the repository's
 * clone-failure file, which makes the repository's later steps skip.
 */
function repoHelperScript(): string {
  return `set -u
action=$1
dir=$2
shift 2
failed="${CLONE_FAILED_MARKER_DIR}/$dir"
errors="$failed.err"
delay=\${MASTRA_REPO_RETRY_DELAY:-5}
mkdir -p "${CLONE_FAILED_MARKER_DIR}"

url=
exit_code=
result() {
  where=',"path":"'"$PWD/$dir"'"'
  if [ -n "\${exit_code:-}" ]; then where="$where"',"exitCode":'"$exit_code"; fi
  if [ -n "$url" ]; then where="$where"',"url":"'"$(printf '%s' "$url" | tr -d '"\\\\')"'"'; fi
  if [ $# -gt 2 ]; then
    printf '${REPO_RESULT_PREFIX}{"repo":"%s","step":"%s","status":"%s"%s,"error":"%s"}\\n' "$dir" "$1" "$2" "$where" "$(tail -c 500 "$3" | tr '\\n\\r\\t' '   ' | tr -d '"\\\\\\000-\\037\\177')"
  else
    printf '${REPO_RESULT_PREFIX}{"repo":"%s","step":"%s","status":"%s"%s}\\n' "$dir" "$1" "$2" "$where"
  fi
}

# git, sending the token in the build env var named by $1 as a per-call header.
authed_git() {
  token_env=$1
  shift
  if [ -n "$token_env" ]; then
    git -c http.extraheader="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$(printenv "$token_env")" | base64 | tr -d '\\n')" "$@"
  else
    git "$@"
  fi
}

# Fetches one commit onto the shallow clone and checks it out.
fetch_checkout() {
  authed_git "$1" -C "$dir" fetch origin "$2" && git -C "$dir" checkout "$2"
}

cleanup() { :; }

recorded() {
  step=$1
  shift
  if { "$@" || { sleep "$delay"; cleanup; "$@"; }; } 2>"$errors"; then
    rm -f "$errors"
    result "$step" ok
  else
    cat "$errors" >&2
    cleanup
    mv "$errors" "$failed"
    result "$step" failed "$failed"
  fi
}

clone() {
  rm -f "$failed"
  url=$1
  cleanup() { rm -rf "$dir"; }
  recorded clone authed_git "$2" clone --depth=1 --single-branch "$1" "$dir"
  cleanup() { :; }
  url=
}

case "$action" in
  clone) clone "$1" "\${2:-}" ;;
  checkout)
    # A cached clone step that failed: clone again, so access granted since is picked up.
    if [ -e "$failed" ]; then clone "$1" "\${3:-}"; fi
    [ -e "$failed" ] || recorded checkout fetch_checkout "\${3:-}" "$2" ;;
  setup)
    [ -e "$failed" ] && exit 0
    if ( cd "$dir" && sh -c "$1" ); then
      result setup ok
    else
      exit_code=$?
      result setup failed
      grep -qxF -- "$dir" "${SETUP_FAILED_MARKER_PATH}" 2>/dev/null || printf '%s\\n' "$dir" >> "${SETUP_FAILED_MARKER_PATH}"
    fi ;;
  *)
    echo "mastra-repo: unknown step $action" >&2
    exit 2 ;;
esac
# The repository's last step writes its setup marker, unless the repository failed to clone.
if [ -n "\${MASTRA_REPO_MARKER_PATH:-}" ] && [ ! -e "$failed" ]; then
  mkdir -p "$(dirname "$MASTRA_REPO_MARKER_PATH")" && printf '%s' "$MASTRA_REPO_MARKER" > "$MASTRA_REPO_MARKER_PATH"
fi
`;
}

/**
 * The build step that installs the build helper. It goes once before the
 * first repository's steps, after the working directory is set: the steps
 * find the helper relative to the build cwd. It starts with a no-op that names
 * it, so the build log reads what the step does before the script's lines.
 */
export function repoHelperInstallCommand(): string {
  // Each script line is its own quoted argument, so the step stays on one line and reads as plain text.
  const lines = repoHelperScript()
    .replace(/\n$/, '')
    .split('\n')
    .map(line => shellQuote(line))
    .join(' ');
  return `: install the mastra-repo build helper && mkdir -p "${SETUP_MARKER_DIR}" && printf '%s\\n' ${lines} > "${REPO_HELPER_PATH}"`;
}

/**
 * One repository's build steps in three phases. A template runs every
 * repository's `clone` steps, then every `checkout` step, then every `setup`
 * step: build steps cache in a chain, and a clone names no commit, so a push
 * reruns only checkouts and setups, and an edited setup command reruns only
 * setups. Every repository is on disk when the setups run.
 */
export interface GuardedRepoSteps {
  /** Clone the default branch. */
  clone: string[];
  /** Fetch and check out the commit. Empty when no commit is pinned. */
  checkout: string[];
  /**
   * Each setup command. Without the guard a last step writes the setup
   * marker; with it, the repository's last step writes the marker itself.
   */
  setup: string[];
}

/**
 * Every build step of one repository: clone, checkout of the
 * commit, setup, and the setup marker.
 *
 * Without the guard these are the plain steps and any failure fails the
 * build. With it, each step is a call to the build helper, the repository's
 * last step also writes its setup marker, and a repository
 * that can't be cloned (no access, deleted, a bad commit) fails on its own.
 * The checkout step clones again when the cached clone step failed, so access
 * granted later is picked up by the next build of a new commit; an unpinned
 * repository retries only when the clone step itself reruns.
 */
export function guardedRepoSteps({
  repoDir,
  cloneUrl,
  tokenEnv,
  sha,
  setupCommands,
  marker,
  continueOnFailure,
  retryDelaySeconds = 5,
}: GuardedRepoStepsOptions): GuardedRepoSteps {
  if (!REPO_DIR_PATTERN.test(repoDir)) {
    throw new TypeError(`Repository directory "${repoDir}" must match ${REPO_DIR_PATTERN}.`);
  }
  if (!continueOnFailure) {
    const auth = tokenEnv ? `${gitAuthFlag(tokenEnv)} ` : '';
    return {
      clone: [repoCloneCommand({ cloneUrl, destination: repoDir, ...(tokenEnv ? { tokenEnv } : {}) })],
      checkout: [
        ...(sha ? [`git -C "${repoDir}" ${auth}fetch origin ${sha}`, `git -C "${repoDir}" checkout ${sha}`] : []),
      ],
      setup: [
        ...setupCommands.map(command => guardedSetupCommand({ repoDir, command, continueOnFailure })),
        setupMarkerCommand(marker.content, marker.path),
      ],
    };
  }
  const delay = retryDelaySeconds === 5 ? '' : `MASTRA_REPO_RETRY_DELAY=${retryDelaySeconds} `;
  const helper = (env: string, ...args: string[]) => `${env}${delay}sh ${REPO_HELPER_PATH} ${args.join(' ')}`;
  const token = tokenEnv ? [tokenEnv] : [];
  // The repository's last step also writes its setup marker, so the marker costs no build step of its own.
  const markerEnv = `MASTRA_REPO_MARKER_PATH="${marker.path}" MASTRA_REPO_MARKER='${marker.content}' `;
  const lastSetup = setupCommands.length - 1;
  const lastPhase = setupCommands.length > 0 ? 'setup' : sha ? 'checkout' : 'clone';
  return {
    clone: [helper(lastPhase === 'clone' ? markerEnv : '', 'clone', repoDir, shellQuote(cloneUrl), ...token)],
    checkout: sha
      ? [
          helper(
            lastPhase === 'checkout' ? markerEnv : '',
            'checkout',
            repoDir,
            shellQuote(cloneUrl),
            shellQuote(sha),
            ...token,
          ),
        ]
      : [],
    setup: setupCommands.map((command, index) =>
      helper(index === lastSetup ? markerEnv : '', 'setup', repoDir, shellQuote(command)),
    ),
  };
}

/**
 * Prefix of the line a guarded build step prints for each repository step it
 * ran, so a reader of the build log learns which repositories cloned and set
 * up. A cached step prints nothing: it did not run in this build.
 */
export const REPO_RESULT_PREFIX = '::mastra-repo-result ';

export type RepoResultStep = 'clone' | 'checkout' | 'setup';

/** One repository step's outcome, as printed in the build log. */
export interface RepoResult {
  /** The repository's clone directory. */
  repo: string;
  step: RepoResultStep;
  status: 'ok' | 'failed';
  /** The end of git's error output, for a failed clone or checkout. */
  error?: string;
  /** Where the repository was cloned, as an absolute path. */
  path?: string;
  /** The URL a clone step cloned from. */
  url?: string;
  /** The exit code of a failed setup command. */
  exitCode?: number;
}

/** Shell that prints one setup result line, for the setup step outside the build helper. */
function repoResultCommand(repoDir: string, step: RepoResultStep, status: RepoResult['status']) {
  return `printf '%s\\n' '${REPO_RESULT_PREFIX}{"repo":"${repoDir}","step":"${step}","status":"${status}"}'`;
}

const REPO_RESULT_STEPS = new Set<string>(['clone', 'checkout', 'setup']);

/** The repository result in a build log line, wherever the provider put it in the line. */
export function parseRepoResult(line: string): RepoResult | undefined {
  const start = line.indexOf(REPO_RESULT_PREFIX);
  if (start < 0) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(line.slice(start + REPO_RESULT_PREFIX.length).trim());
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const { repo, step, status, error, path, url, exitCode } = value as Record<string, unknown>;
  if (typeof repo !== 'string' || typeof step !== 'string' || !REPO_RESULT_STEPS.has(step)) return undefined;
  if (status !== 'ok' && status !== 'failed') return undefined;
  return {
    repo,
    step: step as RepoResultStep,
    status,
    ...(typeof error === 'string' && error.trim() ? { error: error.trim() } : {}),
    ...(typeof path === 'string' && path ? { path } : {}),
    ...(typeof url === 'string' && url ? { url } : {}),
    ...(typeof exitCode === 'number' ? { exitCode } : {}),
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
