import { createHash } from 'node:crypto';
import type { ComputeStateSignalArgs, ComputeStateSignalResult, Processor } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';

const STATE_ID = 'factory-environment';

export type EnvironmentRepositorySetupStatus = 'ok' | 'failed' | 'skipped' | 'not built';

/** One repository of the booted environment as the agent is told about it: never a token or a clone URL. */
export interface SessionEnvironmentRepositoryState {
  slug: string;
  /** Absolute directory of the checkout under the workspace root. */
  dir: string;
  /** The branch the checkout ended on after boot; `null` when it stays detached. */
  branch: string | null;
  defaultBranch: string;
  /**
   * `ok` ran or was already set up, `failed` exited non-zero, `skipped` has no
   * setup command, `not built` is waiting for the next environment build.
   */
  setupStatus: EnvironmentRepositorySetupStatus;
  /** Why the environment build couldn't provide this repository; never a credential. */
  buildError?: string;
  /** The change request this session opened in the repository, once it has. */
  changeRequestUrl?: string;
  /**
   * The commit the environment build ran this repository's setup command on,
   * when the session's sandbox was created from that build.
   */
  builtCommit?: string;
  /** The checkout's commit at boot, kept only when it differs from `builtCommit`. */
  checkoutCommit?: string;
}

export interface SessionEnvironmentState {
  /** The workspace root, the session's working directory; repositories sit beneath it. */
  workingDirectory: string;
  repositories: SessionEnvironmentRepositoryState[];
  /** One free-form line the boot wants the agent to know (never a credential), rendered last. */
  note?: string;
}

// The boot records what it materialized, keyed by the factory session id (the
// agent's resource id); the processor reads it on the next model step. Boot
// runs on every sandbox start, so a replacement process re-learns the state
// the first time the session's sandbox starts again.
const environments = new Map<string, { state: SessionEnvironmentState; teardown: SessionEnvironmentTeardown[] }>();

/** A repository's teardown command and the directory it runs in; kept beside the state, never rendered. */
export interface SessionEnvironmentTeardown {
  slug: string;
  dir: string;
  command: string;
}

// Change request URLs set in this process since the session's current boot
// began, by repository slug in lower case. A boot builds its state from rows
// it read earlier, so `recordSessionEnvironment` merges these over it and a
// change request opened during the boot is not lost. Only the URL is kept:
// the boot reads the branch from the checkout itself.
const unrecordedChangeRequests = new Map<string, Map<string, string>>();

/**
 * Mark the start of a boot, before it reads the stored rows. A URL set before
 * this point was stored before it was set here, so the boot's read already
 * has it; keeping it would let it override a newer row stored by another
 * process. Call it only for the session's current workspace, right before the
 * read starts.
 */
export function beginSessionEnvironmentBoot(sessionId: string): void {
  unrecordedChangeRequests.delete(sessionId);
}

/**
 * Record the state a boot materialized, replacing the previous one. Change
 * request URLs set in this process since the boot began are merged over it.
 */
export function recordSessionEnvironment(
  sessionId: string,
  state: SessionEnvironmentState,
  teardown: SessionEnvironmentTeardown[] = [],
): void {
  const urls = unrecordedChangeRequests.get(sessionId);
  unrecordedChangeRequests.delete(sessionId);
  // A URL set here wins over the stored row the boot applied: it was set by
  // this process after the boot read the rows, so it is the newer one.
  const repositories = urls
    ? state.repositories.map(repo => {
        const changeRequestUrl = urls.get(repo.slug.toLowerCase());
        return changeRequestUrl ? { ...repo, changeRequestUrl } : repo;
      })
    : state.repositories;
  environments.set(sessionId, { state: urls ? { ...state, repositories } : state, teardown });
}

/**
 * Record what a source-control tool did in one environment repository (the
 * branch it pushed, the change request it opened) so the next signal snapshot
 * tells the agent. A change request URL is also kept until the next
 * `recordSessionEnvironment` or boot start, so a boot in progress does not
 * replace it with older rows. Otherwise a no-op when the session's
 * environment is not recorded in this process or the slug is not part of it.
 * Callers store the row before calling this.
 */
export function updateSessionEnvironmentRepository(
  sessionId: string,
  slug: string,
  patch: { branch?: string; changeRequestUrl?: string },
): void {
  if (patch.changeRequestUrl !== undefined) {
    const urls = unrecordedChangeRequests.get(sessionId) ?? new Map<string, string>();
    urls.set(slug.toLowerCase(), patch.changeRequestUrl);
    unrecordedChangeRequests.set(sessionId, urls);
  }
  const entry = environments.get(sessionId);
  if (!entry) return;
  const wanted = slug.toLowerCase();
  const repositories = entry.state.repositories.map(repo => {
    if (repo.slug.toLowerCase() !== wanted) return repo;
    return {
      ...repo,
      ...(patch.branch !== undefined ? { branch: patch.branch } : {}),
      ...(patch.changeRequestUrl !== undefined ? { changeRequestUrl: patch.changeRequestUrl } : {}),
    };
  });
  entry.state = { ...entry.state, repositories };
}

/** Set or clear the environment's note; a no-op when the session's environment is not recorded here. */
export function setSessionEnvironmentNote(sessionId: string, note: string | null): void {
  const entry = environments.get(sessionId);
  if (!entry) return;
  const { note: _previous, ...rest } = entry.state;
  entry.state = note ? { ...rest, note } : rest;
}

// What the agent is told about the build its sandbox booted from; kept apart
// from the state, which every boot records afresh.
const buildNotes = new Map<string, string>();

/** Set or clear what the agent is told about the environment build its sandbox runs. */
export function setSessionEnvironmentBuildNote(sessionId: string, note: string | null): void {
  if (note) buildNotes.set(sessionId, note);
  else buildNotes.delete(sessionId);
}

// What the agent is told when its sandbox runs on a different VM from the last start.
// Kept apart from the state so sessions without an environment get it too,
// and so an idle unload, which clears the state, keeps a note not yet sent.
const sandboxNotes = new Map<string, { text: string; replacement: string }>();
// Sessions whose current note went out in a snapshot at least once.
const sentSandboxNotes = new Set<string>();

/**
 * Set or withdraw what the agent is told about its sandbox being replaced. A
 * session with no recorded environment still gets a snapshot with only this
 * note. `replacement` names the replacement, for example the new VM id; it
 * only enters the snapshot's cache key, so two replacements in a row with
 * the same text are both sent. Withdrawing (`null`) only drops a note the
 * processor already sent: a start between the replacement and the next
 * model step must not lose it.
 */
export function setSessionSandboxNote(sessionId: string, note: string | null, replacement = ''): void {
  if (note) {
    sandboxNotes.set(sessionId, { text: note, replacement });
    sentSandboxNotes.delete(sessionId);
  } else if (sentSandboxNotes.has(sessionId)) {
    clearSessionSandboxNote(sessionId);
  }
}

/** Drop the note, sent or not, when the VM is replaced on purpose or the session is retired. */
export function clearSessionSandboxNote(sessionId: string): void {
  sandboxNotes.delete(sessionId);
  sentSandboxNotes.delete(sessionId);
}

/**
 * Forget the session's environment state, its teardown commands, its build
 * note and the change request URLs not yet recorded; the next boot reads
 * those back from storage.
 */
export function clearSessionEnvironment(sessionId: string): void {
  environments.delete(sessionId);
  buildNotes.delete(sessionId);
  unrecordedChangeRequests.delete(sessionId);
}

export function peekSessionEnvironment(sessionId: string): SessionEnvironmentState | undefined {
  return environments.get(sessionId)?.state;
}

/** Teardown commands of the booted environment, in position order. */
export function peekSessionEnvironmentTeardown(sessionId: string): SessionEnvironmentTeardown[] {
  return environments.get(sessionId)?.teardown ?? [];
}

export function __clearSessionEnvironmentsForTests(): void {
  environments.clear();
  buildNotes.clear();
  unrecordedChangeRequests.clear();
  sandboxNotes.clear();
  sentSandboxNotes.clear();
}

function escapeText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

// Unlike factory runs, a user session carries no `factoryProjectId` in its
// controller state, and the environment is recorded for both, so only the
// session id is required.
function sessionIdFromContext(requestContext: RequestContext | undefined): string | null {
  if (!requestContext || typeof requestContext.get !== 'function') return null;
  const controller = requestContext.get('controller') as { sessionId?: unknown } | undefined;
  return typeof controller?.sessionId === 'string' && controller.sessionId ? controller.sessionId : null;
}

// An untrusted checkout (a pull request under review) can carry attacker-written
// AGENTS.md files, which the SDK deliberately never loads from the working tree.
function isUntrustedCheckout(requestContext: RequestContext | undefined): boolean {
  const controller = requestContext?.get('controller') as
    | { getState?: () => { untrustedCheckout?: unknown } }
    | undefined;
  return controller?.getState?.().untrustedCheckout === true;
}

// Cache keys of the snapshots a session without an environment gets.
const SANDBOX_NOTE_KEY_PREFIX = 'sandbox:';
const NO_SANDBOX_NOTE_KEY = `${SANDBOX_NOTE_KEY_PREFIX}none`;

function environmentCacheKey(state: SessionEnvironmentState): string {
  return `environment:${createHash('sha256').update(JSON.stringify(state)).digest('hex').slice(0, 16)}`;
}

/**
 * Tells the agent which repositories its sandbox holds and where: the
 * workspace root is the session's working directory and every environment
 * repository is a directory beneath it. Snapshot mode only; a new snapshot
 * is emitted when the booted set changes (a start after an environment edit).
 * A session without an environment gets a snapshot holding just its sandbox
 * note while the note is set, and a neutral one that replaces it once the
 * note clears.
 */
export class FactoryEnvironmentStateProcessor implements Processor<'factory-environment'> {
  readonly id = STATE_ID;
  readonly stateId = STATE_ID;

  /**
   * The snapshot for the session's environment and notes; nothing while the
   * one in the window still matches. Records that the sandbox note was sent.
   */
  async computeStateSignal(args: ComputeStateSignalArgs): Promise<ComputeStateSignalResult> {
    const sessionId = sessionIdFromContext(args.requestContext);
    if (!sessionId) return;
    const state = environments.get(sessionId)?.state;
    const noteEntry = sandboxNotes.get(sessionId);
    const sandboxNote = noteEntry?.text;
    // The replacement goes into the key, never into the contents.
    const noteKey = noteEntry
      ? createHash('sha256')
          .update(JSON.stringify([noteEntry.replacement, noteEntry.text]))
          .digest('hex')
          .slice(0, 16)
      : undefined;
    // Every path below either sends a snapshot holding the note or finds one
    // in the window, so from here on the model has it.
    if (sandboxNote) sentSandboxNotes.add(sessionId);
    const hasBase = Boolean(args.lastSnapshot) && args.contextWindow.hasSnapshot;
    const windowKey = hasBase
      ? (args.tracking?.currentCacheKey ?? args.lastSnapshot?.metadata?.state?.cacheKey)
      : undefined;
    const inWindow = (cacheKey: string) => windowKey === cacheKey;
    if (!state) {
      // A note-only snapshot stays in the window after its note clears, and
      // a later note with the same text would match it and never be sent. A
      // neutral snapshot with its own key replaces it. A session that never
      // had a note has no such snapshot and gets nothing.
      const noteOnlyInWindow = windowKey?.startsWith(SANDBOX_NOTE_KEY_PREFIX) && windowKey !== NO_SANDBOX_NOTE_KEY;
      if (!sandboxNote && !noteOnlyInWindow) return;
      const cacheKey = noteKey ? `${SANDBOX_NOTE_KEY_PREFIX}${noteKey}` : NO_SANDBOX_NOTE_KEY;
      if (inWindow(cacheKey)) return;
      return {
        id: STATE_ID,
        cacheKey,
        mode: 'snapshot',
        tagName: 'factory-environment',
        contents: sandboxNote ? escapeText(sandboxNote) : 'No sandbox replacement to report.',
      };
    }
    const untrusted = isUntrustedCheckout(args.requestContext);
    const buildNote = buildNotes.get(sessionId);
    const cacheKey =
      environmentCacheKey(state) +
      (buildNote ? `:${environmentCacheKey({ ...state, note: buildNote })}` : '') +
      (noteKey ? `:sandbox-${noteKey}` : '') +
      (untrusted ? ':untrusted' : '');
    if (inWindow(cacheKey)) return;
    const lines = state.repositories.map(
      (repo, index) =>
        `${index + 1}. ${escapeText(repo.slug)} at ${escapeText(repo.dir)} on ${escapeText(repo.branch ?? '(detached)')} (default ${escapeText(repo.defaultBranch)}, setup ${repo.setupStatus})` +
        (repo.builtCommit ? `, setup ran at ${escapeText(repo.builtCommit.slice(0, 12))}` : '') +
        (repo.builtCommit && repo.checkoutCommit
          ? `; the checkout is at ${escapeText(repo.checkoutCommit.slice(0, 12))}, so build output and installed dependencies may be out of date`
          : '') +
        (repo.changeRequestUrl ? `, change request ${escapeText(repo.changeRequestUrl)}` : '') +
        (repo.buildError ? `\n   ${escapeText(repo.buildError)}` : ''),
    );
    const only = state.repositories.length === 1 ? state.repositories[0] : undefined;
    const contents =
      (only
        ? `Factory environment: 1 repository, ${escapeText(only.slug)} at ${escapeText(only.dir)}, your working directory.\n`
        : `Factory environment: ${state.repositories.length} repositories under ${escapeText(state.workingDirectory)}, your working directory.\n`) +
      lines.join('\n') +
      (only ? '' : '\nRun git and project commands inside the repository directory they belong to.') +
      (untrusted
        ? ''
        : "\nA directory's AGENTS.md loads after you open a file there with view or an edit tool, not through execute_command. Before your first change in a directory, read any AGENTS.md in it or its parent directories you have not seen yet.") +
      (buildNote ? `\n${escapeText(buildNote)}` : '') +
      (sandboxNote ? `\n${escapeText(sandboxNote)}` : '') +
      (state.note ? `\n${escapeText(state.note)}` : '');
    return {
      id: STATE_ID,
      cacheKey,
      mode: 'snapshot',
      tagName: 'factory-environment',
      contents,
      value: { environment: state },
      attributes: { workingDirectory: only?.dir ?? state.workingDirectory, repositories: state.repositories.length },
      metadata: { value: { environment: state } },
    };
  }
}
