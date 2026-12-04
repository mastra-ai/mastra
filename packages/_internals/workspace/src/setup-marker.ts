import { createHash } from 'node:crypto';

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
 * up. Written even when there were no such commands, so a consumer can tell
 * "ran nothing" from "never built".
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
    `( cd "${repoDir}" && sh -c ${shellQuote(command)} ) || ` +
    `{ mkdir -p "${SETUP_MARKER_DIR}" && grep -qxF -- '${repoDir}' "${SETUP_FAILED_MARKER_PATH}" 2>/dev/null || ` +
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
  /** The clone step. */
  cloneCommand: string;
  /** Steps that pin the clone to a commit (fetch, checkout), in order. */
  pinCommands: string[];
  /** Setup commands, each run inside `repoDir`. */
  setupCommands: string[];
  /** The step that writes this repository's setup marker. */
  markerCommand: string;
  /**
   * When true a clone or pin failure writes {@link repoCloneFailedPath} and
   * the later steps of this repository are skipped, and a setup failure is
   * recorded as in {@link guardedSetupCommand}. Every step exits 0, so the
   * build carries on with the other repositories.
   */
  continueOnFailure: boolean;
  /** Seconds a guarded clone or pin step waits before its one retry. Defaults to 5. */
  retryDelaySeconds?: number;
}

/**
 * Every build step of one repository: clone, pin, setup, marker.
 *
 * Without the guard these are the plain steps and any failure fails the
 * build. With it, a repository that can't be cloned (no access, deleted, a
 * bad commit) fails on its own. The first pin step clones again when the
 * cached clone step failed, so access granted later is picked up by the next
 * build of a new commit; an unpinned repository retries only when the clone
 * step itself reruns.
 */
export function guardedRepoSteps({
  repoDir,
  cloneCommand,
  pinCommands,
  setupCommands,
  markerCommand,
  continueOnFailure,
  retryDelaySeconds = 5,
}: GuardedRepoStepsOptions): string[] {
  if (!REPO_DIR_PATTERN.test(repoDir)) {
    throw new TypeError(`Repository directory "${repoDir}" must match ${REPO_DIR_PATTERN}.`);
  }
  const setup = setupCommands.map(command => guardedSetupCommand({ repoDir, command, continueOnFailure }));
  if (!continueOnFailure) return [cloneCommand, ...pinCommands, ...setup, markerCommand];
  const failed = repoCloneFailedPath(repoDir);
  const errors = `${failed}.err`;
  // git's stderr lands in a scratch file that becomes the failure file only
  // when the command fails; the build log still gets it on failure.
  // A failing clone or pin is tried once more, so a network blip doesn't fail
  // the repository; the second attempt's error is the one at the end of the file.
  const recorded = (command: string, cleanup = '') =>
    `mkdir -p "${CLONE_FAILED_MARKER_DIR}" && { ( ${command} || { sleep ${retryDelaySeconds}; ${cleanup}${command}; } ) 2> "${errors}" && rm -f "${errors}" || { cat "${errors}" >&2; ${cleanup}mv "${errors}" "${failed}"; }; }`;
  const clone = `rm -f "${failed}" && ${recorded(cloneCommand, `rm -rf "${repoDir}"; `)}`;
  const skipIfFailed = (step: string) => `[ -e "${failed}" ] || { ${step}; }`;
  const pins = pinCommands.map((command, index) =>
    index === 0
      ? `if [ -e "${failed}" ]; then ${clone}; fi; ${skipIfFailed(recorded(command))}`
      : skipIfFailed(recorded(command)),
  );
  return [clone, ...pins, ...setup.map(skipIfFailed), skipIfFailed(markerCommand)];
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
