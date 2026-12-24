import { createHash } from 'node:crypto';
import path from 'node:path';
import type { WorkspaceUnavailableReason } from '@internal/factory-contract';
import {
  CLONE_FAILED_MARKER_DIR,
  SETUP_FAILED_MARKER_PATH,
  SETUP_MARKER_PATH,
  WORKSPACE_SETUP_MARKER_PATH,
  repoSetupMarkerPath,
  setupMarkerContent,
} from '@internal/workspace';

import type {
  FactorySandbox,
  FactorySandboxContext as CoreFactorySandboxContext,
  MastraSandbox,
  SandboxStartHook,
  WorkspaceFilesystem,
  WorkspaceSandbox,
} from '@mastra/core/workspace';
import { FilesystemError } from '@mastra/core/workspace';
import { resolveProjectEnvironment } from '../environment/session-environment.js';
import type { FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import type { SourceControlSession, SourceControlStorageHandle } from '../storage/domains/source-control/base.js';
import { timedPhase } from '../timing.js';
import { deriveLocalWorkdir, deriveRemoteRepoDir, repoDirUnder, repositoryDirectoryName } from './workdir.js';

/**
 * Everything factory knows about a session's sandbox needs: the whole contract
 * between factory and the host's FactorySandbox. Factory owns intent; the
 * provider owns resolving `sessionId` to a runnable VM. Defined in
 * `@mastra/core/workspace` so provider packages can implement it without
 * depending on factory.
 */
export type FactorySandboxContext = CoreFactorySandboxContext;

/**
 * The deploy's sandbox configuration: construct a session's sandbox from
 * intent. The sandbox identity is the session id; the provider must honor
 * id-keyed getOrCreate on `start()` (reconnect/resume an existing VM for the
 * id, create otherwise). Construction must be cheap and side-effect-free —
 * VMs are provisioned on `start()` only. Local sandboxes should root their
 * `workingDirectory` at a per-session directory (e.g.
 * `join(root, ctx.sessionId)`); the repo checks out as a subdirectory of it.
 *
 * Forward `ctx.sandboxId` to providers that reattach by physical id so resume
 * reattaches the original VM instead of provisioning a replacement.
 *
 * Returns a `MastraSandbox`, not the bare `WorkspaceSandbox` interface:
 * factory relies on the base class for the start lifecycle and the runtime
 * env, so providers extend it rather than reimplementing the contract.
 *
 * Factory attaches its own session setup to the returned sandbox, so the
 * callback never has to wire it up. A callback may still pass its own
 * `onStart`; it runs after factory's setup, against a prepared workspace.
 *
 * @example
 * ```typescript
 * sandbox: ({ sessionId, sandboxId }) => new E2BSandbox({ id: sessionId, sandboxId })
 * ```
 *
 * A FactorySandbox instance (for example `new E2BFactorySandbox({ apiKey })`)
 * additionally exposes settings and template builds to the environment.
 */
export type MastraFactorySandboxConfig = (ctx: FactorySandboxContext) => MastraSandbox;

/**
 * The `sandbox` option of `MastraFactoryConfig`: a FactorySandbox instance
 * (it owns the session sandbox constructor, the repo template and the
 * environment settings schema) or a bare callback, which the factory wraps as a `provider: 'custom'` sandbox with no settings.
 */
export type MastraFactorySandboxOption = FactorySandbox | MastraFactorySandboxConfig;

/**
 * What the start hook learned about the setup command before running the
 * session setup, and how to record its completion afterwards.
 */
export interface SessionSetupGate {
  /** True when the sandbox already carries a marker for the current setup command. */
  setupDone: boolean;
  /**
   * True when the environment build already ran this setup command and it
   * failed. The boot must not run it again: the same command on a session's
   * sandbox fails the same way and holds the session up while it does.
   */
  failedInBuild?: boolean;
  /**
   * True when the Factory's environment is built as a template and this
   * build has no result for the setup command (it predates the command, or
   * the repository joined after it). Setup commands run only in the
   * environment build, so the boot leaves it for the next build.
   */
  notBuilt?: boolean;
  /**
   * The end of git's error output when the environment build couldn't clone,
   * fetch or check out this repository. The build skipped its setup command;
   * the boot doesn't run it either.
   */
  cloneFailedInBuild?: string;
  /**
   * The commit the checkout was on when the sandbox started, read before any
   * sync moves it. On a sandbox created from the environment build, that is
   * the commit the build ran this repository's setup command on.
   */
  startCommit?: string;
  /**
   * Write the marker once the setup command succeeded and drop the command's
   * failure marker, so a later start does not skip it. Best-effort.
   */
  markSetupDone: () => Promise<void>;
  /**
   * Record in the sandbox that the setup command failed this session, so a
   * start from another process skips it as well. Best-effort.
   */
  markSetupFailed: () => Promise<void>;
}

/**
 * The session's setup work, run against a started sandbox on EVERY start.
 * Materialize and checkout are idempotent and must always run (a warm boot
 * still needs its pull); only the setup command consults `gate`.
 */
export type SessionSetupRun = (sandbox: WorkspaceSandbox, workdir: string, gate: SessionSetupGate) => Promise<void>;

/** One environment repository as the boot hook needs it: its slug and setup command. */
export interface SessionEnvironmentRepository {
  slug: string;
  setupCommand?: string;
}

/** What the environment hook learned about one repository before the boot runs. */
export interface SessionEnvironmentRepositoryGate extends SessionEnvironmentRepository {
  /** `<root>/<repoDir>`, the directory the template cloned this repository into. */
  dir: string;
  gate: SessionSetupGate;
}

/** The environment hook's view of the workspace: the root, every repository in position order, the workspace gate. */
export interface SessionEnvironmentGate {
  /** The workspace root, parent of every repository directory. */
  root: string;
  repos: SessionEnvironmentRepositoryGate[];
  /** Gate for `workspaceSetupCommand`; `setupDone` when there is no command or its marker matches. */
  workspace: SessionSetupGate;
  /** This start created the sandbox, so its checkouts began where the environment build left them. */
  created?: boolean;
}

/** The list-form session boot: run on every start, like `SessionSetupRun`. */
export type SessionEnvironmentSetupRun = (
  sandbox: WorkspaceSandbox,
  environment: SessionEnvironmentGate,
) => Promise<void>;

/**
 * Per-process session-id → sandbox instance memo.
 *
 * The provider contract is id-keyed getOrCreate, but provider find-then-create
 * has a real double-create race across independent instances. Memoizing the
 * instance per session makes the base class's per-instance start coalescing
 * apply process-wide per session — the same single-flight scope the fleet's
 * per-binding coalescing provided. Cross-replica races are accepted (the
 * fleet was also per-replica).
 */
interface SessionSandboxEntry {
  sandbox: WorkspaceSandbox;
  /**
   * The session's repo checkout root, recorded for passive readers (fs
   * routes, capture, authz). Local sandboxes derive it at construction;
   * remote sandboxes clone into the VM's own home, so it is undefined until
   * `resolveSessionWorkdir` probes the first started VM — passive readers
   * treat an unresolved workdir as "nothing materialized".
   */
  workdir?: string;
  /** The session's own repository, the only one `workdir` is ever recorded for. */
  ownRepo: string;
  /** Environment repositories in position order; the session's own repository is among them. */
  repos?: string[];
}

const sessionSandboxes = new Map<string, SessionSandboxEntry>();

/** One environment repository as the file readers see it. */
export interface SessionLayoutRepository {
  slug: string;
  /** Absolute checkout directory. */
  dir: string;
  /** Path prefix of this checkout under the layout root: empty for a single-repository session, `<dir>/` otherwise. */
  prefix: string;
}

/**
 * Where a session's files are read from. A session with one repository is
 * rooted at that checkout, as before environments existed; a session with
 * several is rooted at the workspace root with each checkout as a directory
 * beneath it.
 */
export interface SessionLayout {
  root: string;
  repos: SessionLayoutRepository[];
}

/** The layout of a memoized session, `undefined` until its workdir resolved. */
export function sessionLayout(entry: SessionSandboxEntry | undefined): SessionLayout | undefined {
  if (!entry?.workdir) return undefined;
  const slugs = entry.repos?.length ? entry.repos : [entry.ownRepo];
  if (slugs.length === 1) {
    return { root: entry.workdir, repos: [{ slug: slugs[0]!, dir: entry.workdir, prefix: '' }] };
  }
  const root = path.posix.dirname(entry.workdir);
  return {
    root,
    repos: slugs.map(slug => {
      const dir = slug.toLowerCase() === entry.ownRepo.toLowerCase() ? entry.workdir! : repoDirUnder(root, slug);
      return { slug, dir, prefix: `${path.posix.basename(dir)}/` };
    }),
  };
}

/**
 * Get the session's memoized sandbox entry, constructing (and memoizing) it on
 * first access. Construction is cheap and side-effect-free by contract; VMs
 * are provisioned on `start()` only. Local sandboxes get their workdir here;
 * remote workdirs are a runtime fact of the VM, resolved on first start.
 * Constructing the real instance drops the session's read-only attachment,
 * so file reads move to the instance the session runs on.
 */
export function getSessionSandbox(
  sessionId: string,
  repoFullName: string,
  construct: () => WorkspaceSandbox,
  repos?: string[],
): SessionSandboxEntry {
  const existing = sessionSandboxes.get(sessionId);
  if (existing) {
    // The environment can change between boots; the layout follows the latest.
    if (repos) existing.repos = repos;
    return existing;
  }
  dropSessionSandboxAttachment(sessionId);
  const sandbox = construct();
  const local = deriveLocalWorkdir(sandbox, repoFullName);
  const entry: SessionSandboxEntry = {
    sandbox,
    ownRepo: repoFullName,
    ...(local ? { workdir: local } : {}),
    ...(repos ? { repos } : {}),
  };
  sessionSandboxes.set(sessionId, entry);
  return entry;
}

/**
 * Resolve (and memoize on the session entry) the session's repo checkout
 * root. Local sandboxes answer synchronously from their configured
 * `workingDirectory`; remote sandboxes clone into the VM's own default cwd,
 * so the first resolution probes it with one `pwd` — the VM tells us where
 * home is, we never invent a path. Calling this against a stopped sandbox
 * lazily starts it (the probe is a command), so passive readers must peek
 * `entry.workdir` instead. The memo is the session's own checkout; another
 * environment repository lives beside it under the same root, so it is
 * answered from the memo's parent without a second probe.
 */
export async function resolveSessionWorkdir(
  sessionId: string,
  sandbox: WorkspaceSandbox,
  repoFullName: string,
): Promise<string> {
  const entry = sessionSandboxes.get(sessionId);
  const memo = entry && entry.sandbox === sandbox ? entry : undefined;
  if (memo && memo.ownRepo !== repoFullName) {
    // Passive readers take `workdir` as the session's own checkout, so a
    // sibling never lands in the memo: resolve the own checkout (cold memo
    // included) and answer the sibling beside it.
    const own = await resolveSessionWorkdir(sessionId, sandbox, memo.ownRepo);
    return repoDirUnder(path.posix.dirname(own), repoFullName);
  }
  if (memo?.workdir) return memo.workdir;
  const workdir =
    deriveLocalWorkdir(sandbox, repoFullName) ??
    deriveRemoteRepoDir(sandbox, repoFullName) ??
    repoDirUnder(await probeHome(sandbox), repoFullName);
  if (memo) memo.workdir = workdir;
  return workdir;
}

/** One `pwd` in the VM's default shell cwd — its home dir, by provider convention. */
async function probeHome(sandbox: WorkspaceSandbox): Promise<string> {
  if (!sandbox.executeCommand) {
    throw new Error(`Sandbox '${sandbox.id}' cannot resolve its workdir: no executeCommand implementation`);
  }
  const probe = await sandbox.executeCommand('pwd');
  const home = probe.stdout.trim().split('\n').pop()?.trim() ?? '';
  if (probe.exitCode !== 0 || !home.startsWith('/')) {
    throw new Error(
      `Sandbox '${sandbox.id}' default cwd probe failed (exit ${probe.exitCode}): ${
        probe.stderr.trim() || probe.stdout.trim() || 'empty output'
      }`,
    );
  }
  return home;
}

/**
 * The session's memoized sandbox (and its workdir) when one was already
 * constructed in this process, else undefined. Never constructs — passive
 * read paths use this so browsing files cannot provision a VM.
 */
export function peekSessionSandbox(sessionId: string): SessionSandboxEntry | undefined {
  return sessionSandboxes.get(sessionId);
}

/**
 * Drop the memoized instance (on stop/destroy/retirement or construction
 * failure) with its failed setup commands, last known VM id and any
 * read-only attachment.
 */
export function evictSessionSandbox(sessionId: string): void {
  sessionSandboxes.delete(sessionId);
  failedSetupCommands.delete(sessionId);
  sandboxVmIds.delete(sessionId);
  dropSessionSandboxAttachment(sessionId);
}

// The provider VM id each session's sandbox last ran on, so a start on a
// different VM can be told apart from a reconnect. Seeded from the stored id
// when the instance is constructed, which covers a cold process.
const sandboxVmIds = new Map<string, string | null>();

/** Seed the VM id the session ran on before this process constructed its sandbox. */
export function seedSessionSandboxVmId(sessionId: string, sandboxId: string | null): void {
  sandboxVmIds.set(sessionId, sandboxId);
}

/**
 * Record the VM id a start of the session's sandbox ran on and return the one
 * known before it, `null` when none is known.
 */
export function swapSessionSandboxVmId(sessionId: string, sandboxId: string | undefined): string | null {
  const previous = sandboxVmIds.get(sessionId) ?? null;
  sandboxVmIds.set(sessionId, sandboxId ?? null);
  return previous;
}

/** Forget the session's last VM id, so the next start is never reported as a replacement. */
export function forgetSessionSandboxVmId(sessionId: string): void {
  sandboxVmIds.delete(sessionId);
}

/** How many of this process's session sandboxes are running. */
export function countRunningSessionSandboxes(): number {
  let running = 0;
  for (const entry of sessionSandboxes.values()) if (entry.sandbox.status === 'running') running++;
  return running;
}

/** Test-only: reset the process-wide memo between tests. */
export function __clearSessionSandboxesForTests(): void {
  sessionSandboxes.clear();
  failedSetupCommands.clear();
  sandboxVmIds.clear();
  pendingMarkerDrops.clear();
  for (const sessionId of [...sessionAttachments.keys()]) dropSessionSandboxAttachment(sessionId);
}

/**
 * Why a session's sandbox can't be reached from this process. `unreadable` is
 * left out: it means the sandbox was reached and git failed, which only the
 * file readers can tell.
 */
export type SessionSandboxUnavailableReason = Exclude<WorkspaceUnavailableReason, 'unreadable'>;

/** A session sandbox attached for reading only, with what the file readers need. */
export interface SessionSandboxAttachment {
  sandbox: WorkspaceSandbox;
  layout: SessionLayout;
  /** The branch each layout repository is compared against, by slug. */
  baseBranches: Map<string, string>;
}

/** Where the attach path reads the session's repository and environment from. */
export interface SessionSandboxAttachDeps {
  sandbox?: FactorySandbox;
  /** The session's source-control storage; only resolved once an attach is actually tried. */
  sourceControl: () => Promise<Pick<SourceControlStorageHandle, 'projectRepositories' | 'repositories'> | null>;
  projects?: Pick<FactoryProjectsStorage, 'get'>;
}

/**
 * Providers whose `reattach: 'required'` refuses to provision. Docker, local
 * and callback sandboxes provision or run host hooks whatever the option says.
 */
const ATTACHABLE_PROVIDERS = new Set(['platform', 'e2b']);

/**
 * How long an attachment stays after its last use. The idle unloader only
 * tracks sessions that run, so a session that is only viewed needs its own
 * expiry. Expiring only drops the instance; the VM keeps its own idle policy.
 */
const ATTACHMENT_IDLE_MS = 10 * 60_000;

interface SessionSandboxAttachmentEntry {
  /** The stored VM id this attachment was built for. */
  sandboxId: string;
  inFlight: Promise<SessionSandboxAttachment>;
  idleTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Read-only attachments, kept apart from `sessionSandboxes` so that nothing
 * that runs or stops a session ever finds them.
 */
const sessionAttachments = new Map<string, SessionSandboxAttachmentEntry>();

/**
 * Attach to the session's stored VM so its files can be read from a process
 * that never opened the workspace. Never provisions: only Platform and E2B
 * are tried, only with a stored `sandboxId`, and always with
 * `reattach: 'required'`. Never runs Factory's clone, checkout or setup, nor
 * the host's `onStart` hook, and never calls `stop()`, which on E2B would
 * pause the VM under a live session.
 * Concurrent callers share one attach. Any attach or command failure drops
 * the attachment, so the next read attaches again; a failure other than a
 * lost VM is logged at warn.
 */
export async function attachSessionSandbox(
  session: SourceControlSession,
  deps: SessionSandboxAttachDeps,
): Promise<{ attachment: SessionSandboxAttachment } | { reason: SessionSandboxUnavailableReason }> {
  // E2B with 'required' and no id creates a VM, so no id means no attach.
  const sandboxId = session.sandboxId;
  if (!sandboxId) return { reason: 'not-started' };
  const factorySandbox = deps.sandbox;
  if (!factorySandbox || !ATTACHABLE_PROVIDERS.has(factorySandbox.provider)) return { reason: 'unsupported' };

  let entry = sessionAttachments.get(session.id);
  if (entry && entry.sandboxId !== sandboxId) {
    // The session moved to another VM since this attachment was built.
    dropSessionSandboxAttachment(session.id);
    entry = undefined;
  }
  if (!entry) {
    // Stored before the first await so concurrent callers join this attach.
    const created: SessionSandboxAttachmentEntry = {
      sandboxId,
      inFlight: openSessionSandboxAttachment(session, sandboxId, factorySandbox, deps, () => {
        if (sessionAttachments.get(session.id) === created) dropSessionSandboxAttachment(session.id);
      }),
    };
    sessionAttachments.set(session.id, created);
    entry = created;
  }

  const current = entry;
  try {
    const attachment = await current.inFlight;
    if (sessionAttachments.get(session.id) === current) {
      clearTimeout(current.idleTimer);
      current.idleTimer = setTimeout(() => {
        if (sessionAttachments.get(session.id) === current) dropSessionSandboxAttachment(session.id);
      }, ATTACHMENT_IDLE_MS);
      current.idleTimer.unref?.();
    }
    return { attachment };
  } catch (error) {
    if (sessionAttachments.get(session.id) === current) dropSessionSandboxAttachment(session.id);
    if (isReattachFailure(error)) return { reason: 'gone' };
    // Every read retries the attach, and the reason alone can't tell a
    // missing proxy URL from a storage or provider error.
    console.warn('[Mastra Factory] Read-only session sandbox attach failed', {
      sessionId: session.sessionId,
      error: boundedError(error),
    });
    return { reason: 'attach-failed' };
  }
}

/**
 * The VM behind a read-only attachment no longer exists. Its message names
 * no VM, so routes can pass it to the browser.
 */
export class SessionSandboxGoneError extends Error {
  override name = 'SessionSandboxGoneError';
  constructor() {
    super('Session workspace is not available: its sandbox no longer exists');
  }
}

/**
 * The filesystem with every method's failure passed through `readFailure`,
 * except a filesystem error such as `FileNotFoundError` or an `ENOENT`: those
 * describe a path, and `SandboxFilesystem` decides what to do from them.
 */
function withReadFailures(
  filesystem: WorkspaceFilesystem,
  readFailure: (error: unknown) => Error,
): WorkspaceFilesystem {
  return new Proxy(filesystem, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== 'function') return value;
      const mapped = (error: unknown): unknown =>
        error instanceof FilesystemError || (error as { code?: unknown } | null)?.code === 'ENOENT'
          ? error
          : readFailure(error);
      // Synchronous methods stay synchronous; only a rejected promise is mapped asynchronously.
      return (...args: unknown[]) => {
        let result: unknown;
        try {
          result = value.apply(target, args);
        } catch (error) {
          throw mapped(error);
        }
        return result instanceof Promise
          ? result.catch((error: unknown) => {
              throw mapped(error);
            })
          : result;
      };
    },
  });
}

/** True for a provider's lost-VM error under `reattach: 'required'`, or one already turned into {@link SessionSandboxGoneError}. */
function isReattachFailure(error: unknown): boolean {
  return (
    error instanceof SessionSandboxGoneError || (error as { code?: unknown } | null)?.code === 'SANDBOX_REATTACH_FAILED'
  );
}

/** An error's message for logs, cut in the middle past 2000 characters. */
export function boundedError(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  if (detail.length <= 2000) return detail;
  return `${detail.slice(0, 200)}...${detail.slice(-1797)}`;
}

/**
 * Forget a session's read-only attachment. The instance is dropped, never
 * stopped: it shares its VM with whatever runs the session.
 */
export function dropSessionSandboxAttachment(sessionId: string): void {
  const entry = sessionAttachments.get(sessionId);
  if (!entry) return;
  clearTimeout(entry.idleTimer);
  sessionAttachments.delete(sessionId);
}

/**
 * Build and start the attach instance. The context carries what the boot
 * would pass for the same session (ids, working directory, the project's
 * settings so E2B keeps the configured timeout) but no repository access, so
 * the instance has no template to build and no token to mint. The host's
 * `onStart` hook is replaced with a no-op before the start, and an instance
 * that can't take the replacement fails the attach.
 */
async function openSessionSandboxAttachment(
  session: SourceControlSession,
  sandboxId: string,
  factorySandbox: FactorySandbox,
  deps: SessionSandboxAttachDeps,
  onCommandError: () => void,
): Promise<SessionSandboxAttachment> {
  const storage = await deps.sourceControl();
  if (!storage) throw new Error(`Session ${session.sessionId} has no source-control storage`);
  const projectRepository = session.projectRepositoryId
    ? await storage.projectRepositories.get({ orgId: session.orgId, id: session.projectRepositoryId })
    : null;
  const repository = projectRepository
    ? await storage.repositories.get({ orgId: session.orgId, id: projectRepository.repositoryId })
    : null;
  if (!projectRepository || !repository)
    throw new Error(`Repository link ${session.projectRepositoryId} was not found`);
  const project =
    deps.projects && session.factoryProjectId
      ? await deps.projects.get({ orgId: session.orgId, id: session.factoryProjectId })
      : null;
  const resolved = project ? await resolveProjectEnvironment(storage, project) : undefined;
  // As in the boot: the environment applies only while it holds the session's own link.
  const environment = resolved?.repos.some(repo => repo.projectRepositoryId === projectRepository.id)
    ? resolved
    : undefined;

  const sandbox = factorySandbox.create(
    {
      sessionId: session.id,
      threadId: session.sessionId,
      ...(session.factoryProjectId ? { factoryId: session.factoryProjectId } : {}),
      ...(resolved ? { factoryName: resolved.factoryName } : {}),
      sandboxId,
      repoFullName: repository.slug,
      getRepositoryAccess: undefined,
      ...(environment?.workingDirectory ? { workingDirectory: environment.workingDirectory } : {}),
      reattach: 'required',
    },
    resolved?.settings ?? {},
  );
  // The provider copies the host's `onStart` into every instance, and core runs
  // it on a reconnect too. That hook is the host's setup for a workspace open; a
  // read from a process that doesn't own the VM must not run it. Replacing it
  // here holds for every later start of this instance, since only `setOnStart`
  // changes the hook. An instance that can't take the replacement would start
  // with a hook we can't see, so it isn't started at all.
  if (typeof sandbox.setOnStart !== 'function') {
    throw new Error(`Sandbox provider '${factorySandbox.provider}' doesn't let a read-only attach skip its start hook`);
  }
  sandbox.setOnStart(() => async () => {});
  const result = await sandbox._start();
  if (result?.outcome === 'created') {
    // 'required' must never provision; a provider that did is a bug, and its VM is left to its idle timeout.
    throw new Error(`Sandbox provider '${factorySandbox.provider}' created a VM for a read-only attach`);
  }

  const executeCommand = sandbox.executeCommand?.bind(sandbox);
  if (!executeCommand) throw new Error(`Sandbox '${sandbox.id}' cannot run commands`);
  // Route errors reach the browser by message, and a provider's message names
  // the VM and its internals, so a failed read is rethrown with a fixed one.
  const readFailure = (error: unknown): Error => {
    onCommandError();
    if (isReattachFailure(error)) return new SessionSandboxGoneError();
    console.warn('[Mastra Factory] Read on a read-only session sandbox failed', {
      sessionId: session.sessionId,
      error: boundedError(error),
    });
    return new Error('Session workspace could not be read', { cause: error });
  };
  sandbox.executeCommand = async (...args) => {
    try {
      return await executeCommand(...args);
    } catch (error) {
      throw readFailure(error);
    }
  };
  // `SandboxFilesystem` reads through the provider's native files API when it
  // has one, so those calls get the same mapping. The provider exposes it as a
  // getter, hence an own property that shadows it.
  const native = (sandbox as WorkspaceSandbox).filesystem;
  if (native) {
    Object.defineProperty(sandbox, 'filesystem', {
      configurable: true,
      value: withReadFailures(native, readFailure),
    });
  }

  // Probed in the VM; the stored `sandboxWorkdir` is never trusted.
  const workdir = await resolveSessionWorkdir(session.id, sandbox, repository.slug);
  const repos = environment?.repos ?? [];
  const layout = sessionLayout({
    sandbox,
    workdir,
    ownRepo: repository.slug,
    repos: repos.map(repo => repo.slug),
  })!;
  const baseBranches = new Map<string, string>();
  for (const repo of layout.repos) {
    const own = layout.repos.length === 1 || repo.slug.toLowerCase() === repository.slug.toLowerCase();
    const environmentRepo = repos.find(candidate => candidate.slug.toLowerCase() === repo.slug.toLowerCase());
    // A secondary checkout without a known branch compares against its own `origin/HEAD`, as the routes do.
    baseBranches.set(repo.slug, own ? session.baseBranch : (environmentRepo?.defaultBranch ?? 'HEAD'));
  }
  return { sandbox, layout, baseBranches };
}

/**
 * Setup commands that already failed once for a session. The first failure
 * fails the start loudly — the agent sees the real error in the tool result
 * that triggered it. Recording it lets the next start skip the known-bad
 * command instead of wedging the session behind a permanently failing
 * onStart: clone and checkout still run, and the agent can fix or re-run
 * the setup itself. Keyed by the exact command, one entry per failed command, so an
 * edited setup command runs fresh. Each failure also leaves a marker in the
 * sandbox, which the start hooks read back, so a restarted server or another
 * replica skips the command too.
 */
const failedSetupCommands = new Map<string, Set<string>>();

/**
 * Per-session failure markers, one empty file per failed command named by the
 * digest of its key. The template build owns `setup-failed`, so this is a
 * separate directory.
 */
const SESSION_FAILED_MARKER_DIR = '.mastra-sandbox/session-failed';

/**
 * The marker file name for a failure key. The key holds the user's setup
 * command; its sha256 digest keeps that text out of every shell command.
 */
function failedSetupMarkerName(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/** Write a failed command's marker under the workspace root. Best-effort, like `writeMarker`. */
async function writeFailedSetupMarker(sandbox: WorkspaceSandbox, root: string, key: string): Promise<void> {
  const dir = `${root}/${SESSION_FAILED_MARKER_DIR}`;
  await sandbox.executeCommand!(
    `mkdir -p ${shellQuote(dir)} && : > ${shellQuote(`${dir}/${failedSetupMarkerName(key)}`)}`,
  ).catch(() => {});
}

/**
 * The shell step that forgets a failure on disk once its command succeeded,
 * appended to the done-marker write so success costs one command. It runs
 * after the write whatever the write did, and the write's callers ignore the
 * exit code, so a failed removal never makes the done marker count as
 * unwritten. The marker can exist without the in-memory record, when a failed
 * probe could not read it back, so it is removed unconditionally.
 */
function failedSetupMarkerRemoval(root: string, key: string): string {
  return `; rm -f ${shellQuote(`${root}/${SESSION_FAILED_MARKER_DIR}/${failedSetupMarkerName(key)}`)}`;
}

/** Forget a failure in memory once its command succeeded. */
function forgetFailedSetupCommand(sessionId: string, key: string): void {
  failedSetupCommands.get(sessionId)?.delete(key);
}

/** Record every key whose marker is among `names`, the files listed in the marker directory. */
function restoreFailedSetupCommands(sessionId: string, keys: string[], names: Set<string>): void {
  for (const key of keys) if (names.has(failedSetupMarkerName(key))) recordFailedSetupCommand(sessionId, key);
}

/**
 * Remove the session's failure markers, so a recreated sandbox that keeps its
 * disk (local) runs every setup command again. Only for a running sandbox:
 * a command would start a stopped one. Best-effort; resolves `true` when the
 * markers are gone.
 */
export async function clearFailedSetupMarkers(entry: SessionSandboxEntry | undefined): Promise<boolean> {
  if (!entry?.workdir || entry.sandbox.status !== 'running' || !entry.sandbox.executeCommand) return false;
  const root = path.posix.dirname(entry.workdir);
  const result = await entry.sandbox
    .executeCommand(`rm -rf ${shellQuote(`${root}/${SESSION_FAILED_MARKER_DIR}`)}`)
    .catch(() => undefined);
  return result?.exitCode === 0;
}

// Sessions whose failure markers a Reset or Recreate could not remove, because
// the sandbox was not running. Kept across eviction: Recreate evicts the
// instance, and the next instance drops them on its first start.
const pendingMarkerDrops = new Set<string>();

/** Have the session's next start drop its failure markers before setup reads them. */
export function dropFailedSetupMarkersOnNextStart(sessionId: string): void {
  pendingMarkerDrops.add(sessionId);
}

/** Whether a Reset or Recreate left the markers for this start to drop; consumes the request. */
export function takeFailedSetupMarkerDrop(sessionId: string): boolean {
  return pendingMarkerDrops.delete(sessionId);
}

export function recordFailedSetupCommand(sessionId: string, command: string): void {
  const failed = failedSetupCommands.get(sessionId) ?? new Set<string>();
  failed.add(command);
  failedSetupCommands.set(sessionId, failed);
}

export function hasFailedSetupCommand(sessionId: string, command: string): boolean {
  return failedSetupCommands.get(sessionId)?.has(command) ?? false;
}

/** Forget a session's failed setup commands, so a replacement VM runs them again. */
export function clearFailedSetupCommands(sessionId: string): void {
  failedSetupCommands.delete(sessionId);
}

/**
 * The setup completion marker is a convention shared with the repo templates
 * (`@internal/workspace`): `.mastra-sandbox/setup` beside the checkout,
 * containing a digest of the setup commands. Templates write it as their last
 * build step, so a sandbox booted from a warm image already carries it; the
 * start hook writes it after a successful runtime setup. It is a skip cache,
 * not a correctness mechanism: the setup command is assumed idempotent, and a
 * missing or mismatched marker only re-runs it.
 *
 * The working directory is the parent of the repo dir, which is also the
 * template's build cwd, so this is the file the template's marker step wrote.
 */
function markerShellPath(workdir: string): string {
  return `${path.posix.dirname(workdir)}/${SETUP_MARKER_PATH}`;
}

// Printed after the failure marker listing, so a listing the probe did not
// finish is never read.
const FAILED_MARKERS_LISTED = 'failed-markers-listed';

/**
 * Whether the setup marker matches, and the names of the session's failure
 * markers, in one command. The exit code is the marker check's alone. The
 * names count only when the listing finished, so a probe that fails reads as
 * no failures recorded and no setup command is skipped by mistake. A probe
 * that throws fails the start, as the marker check always has.
 */
async function probeSessionSetup(
  sandbox: WorkspaceSandbox,
  workdir: string,
  content: string,
): Promise<{ done: boolean; failedMarkers: Set<string> }> {
  // The marker sits beside the checkout, not inside it, so it can outlive a
  // removed checkout (a wiped local session dir, a recovered VM). Trust it
  // only when the checkout it describes exists and it names this command.
  const marker = markerShellPath(workdir);
  const failedDir = `${path.posix.dirname(workdir)}/${SESSION_FAILED_MARKER_DIR}`;
  const probe = await sandbox.executeCommand!(
    `for f in ${shellQuote(failedDir)}/*; do [ -f "$f" ] && printf '/%s\\n' "$(basename "$f")"; done; echo ${FAILED_MARKERS_LISTED}; ` +
      `test -d "${workdir}/.git" && test -f "${marker}" && [ "$(cat "${marker}")" = "${content}" ]`,
  );
  const lines = (probe.stdout ?? '').split('\n').map(line => line.trim());
  const listed = lines.includes(FAILED_MARKERS_LISTED);
  const failedMarkers = new Set(listed ? lines.filter(line => line.startsWith('/')).map(line => line.slice(1)) : []);
  return { done: probe.exitCode === 0, failedMarkers };
}

/** Write the done marker and remove the command's failure marker, in one command. */
async function writeMarker(
  sandbox: WorkspaceSandbox,
  workdir: string,
  content: string,
  failedKey: string,
): Promise<void> {
  // Best-effort: a missing marker only re-runs the idempotent setup later.
  const marker = markerShellPath(workdir);
  await sandbox.executeCommand!(
    `mkdir -p "$(dirname "${marker}")" && printf '%s' '${content}' > "${marker}"` +
      failedSetupMarkerRemoval(path.posix.dirname(workdir), failedKey),
  ).catch(() => {});
}

/**
 * Build the session setup hook, which factory attaches to the constructed
 * sandbox with `setOnStart`. Runs inside the sandbox start lifecycle on
 * every start, fresh VM or reconnect: materialize and checkout always run,
 * and the setup command runs unless the sandbox already carries the marker
 * for it (a warm template image, or an earlier successful start). Throwing
 * fails `start()` loudly; core treats onStart errors as fatal. A failure
 * marker the sandbox carries for the command is recorded before `run`, so
 * `hasFailedSetupCommand` answers for it in a process that never saw it fail.
 */
export function createSessionSetupHook(
  run: SessionSetupRun,
  sessionId: string,
  repoFullName: string,
  setupCommand: string | undefined,
): SandboxStartHook {
  // No command, no marker: nothing to gate.
  const marker = setupCommand?.trim() ? setupMarkerContent(setupCommand) : undefined;
  return async ({ sandbox }) => {
    if (!sandbox.executeCommand) {
      throw new Error(`Sandbox '${sandbox.id}' cannot run the session setup: no executeCommand implementation`);
    }
    // Resolved from the live instance (the hook runs inside `start()`, so the
    // VM is up) and memoized on the session entry for passive readers.
    const workdir = await resolveSessionWorkdir(sessionId, sandbox, repoFullName);
    // Probed before materialize so a wiped checkout reads as "not done" even
    // though materialize is about to restore it.
    const probe = marker
      ? await timedPhase('workspace.setup-marker', () => probeSessionSetup(sandbox, workdir, marker))
      : undefined;
    const setupDone = probe?.done ?? true;
    if (marker) {
      process.stderr.write(
        `[factory:setup] ${setupDone ? 'marker matches, skipping setup command' : 'no matching marker, setup command will run'} (${markerShellPath(workdir)})\n`,
      );
    }
    const root = path.posix.dirname(workdir);
    if (probe && !setupDone) restoreFailedSetupCommands(sessionId, [setupCommand!], probe.failedMarkers);
    await run(sandbox, workdir, {
      setupDone,
      markSetupDone: async () => {
        if (!marker) return;
        forgetFailedSetupCommand(sessionId, setupCommand!);
        await writeMarker(sandbox, workdir, marker, setupCommand!);
      },
      markSetupFailed: () => (marker ? writeFailedSetupMarker(sandbox, root, setupCommand!) : Promise.resolve()),
    });
  };
}

/**
 * Shell-quote one marker file's content. Marker contents are digests, but
 * the quoting keeps an edited command's digest from ever reaching the shell
 * unquoted.
 */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The probe's exit code for a setup command the environment build ran and saw fail. */
const SETUP_FAILED_IN_BUILD_EXIT_CODE = 3;

/**
 * The list-form marker probe. A repository's setup is `done` when its
 * checkout exists and the marker names this command. The template writes the
 * marker even when the command failed, because every step ran, and records
 * the repository in `setup-failed`: that is `failed-in-build`. Anything else,
 * including a probe that could not run, is `missing`.
 */
async function probeRepoSetup(
  sandbox: WorkspaceSandbox,
  root: string,
  repoDir: string,
  content: string,
): Promise<{ setup: 'done' | 'failed-in-build' | 'missing'; commit?: string }> {
  const marker = `${root}/${repoSetupMarkerPath(repoDir)}`;
  const failed = `${root}/${SETUP_FAILED_MARKER_PATH}`;
  // The checkout's commit rides along, read before the sync can move it.
  const probe = await sandbox.executeCommand!(
    `test -d "${root}/${repoDir}/.git" && test -f "${marker}" && [ "$(cat "${marker}")" = ${shellQuote(content)} ] || exit 1; git -C "${root}/${repoDir}" rev-parse HEAD 2>/dev/null; if grep -qxF -- ${shellQuote(repoDir)} "${failed}" 2>/dev/null; then exit ${SETUP_FAILED_IN_BUILD_EXIT_CODE}; fi`,
  );
  const sha = probe.stdout?.trim().split('\n')[0]?.trim();
  const commit = sha && /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
  const setup =
    probe.exitCode === 0 ? 'done' : probe.exitCode === SETUP_FAILED_IN_BUILD_EXIT_CODE ? 'failed-in-build' : 'missing';
  return { setup, ...(commit && setup !== 'missing' ? { commit } : {}) };
}

/**
 * The commit each checkout is on, in one command for every directory. A
 * directory git can't read is left out, and a command that can't run reads as
 * no commits at all.
 */
export async function readCheckoutHeads(
  sandbox: { executeCommand?: (command: string) => Promise<{ exitCode: number; stdout: string }> },
  dirs: string[],
): Promise<Map<string, string>> {
  const heads = new Map<string, string>();
  if (dirs.length === 0 || !sandbox.executeCommand) return heads;
  const script = dirs.map(dir => `git -C ${shellQuote(dir)} rev-parse HEAD 2>/dev/null || echo`).join('; ');
  const result = await sandbox.executeCommand(script).catch(() => undefined);
  if (!result || result.exitCode !== 0) return heads;
  const lines = result.stdout.split('\n');
  dirs.forEach((dir, index) => {
    const sha = lines[index]?.trim();
    if (sha && /^[0-9a-f]{40}$/.test(sha)) heads.set(dir, sha);
  });
  return heads;
}

/**
 * The repositories the environment build couldn't clone, with the end of
 * git's error for each, and the session's failed setup markers, in one
 * command for the whole workspace. A probe that can't run reads as no
 * failures, like the marker probes.
 */
async function probeCloneFailures(
  sandbox: WorkspaceSandbox,
  root: string,
): Promise<{ cloneFailures: Map<string, string>; failedSetups: Set<string> }> {
  const dir = `${root}/${CLONE_FAILED_MARKER_DIR}`;
  const failedDir = `${root}/${SESSION_FAILED_MARKER_DIR}`;
  // A failed setup marker prints as `/<name>`: no repository directory name holds a slash.
  const probe = await sandbox.executeCommand!(
    `for f in ${shellQuote(failedDir)}/*; do [ -f "$f" ] && printf '/%s\\n' "$(basename "$f")"; done; [ -d "${dir}" ] || exit 0; for f in "${dir}"/*; do case "$f" in *.err) continue;; esac; [ -f "$f" ] || continue; printf '%s\\t' "$(basename "$f")"; tail -c 1000 "$f" | base64 | tr -d '\\n'; echo; done`,
  ).catch(() => undefined);
  const cloneFailures = new Map<string, string>();
  const failedSetups = new Set<string>();
  if (probe?.exitCode !== 0) return { cloneFailures, failedSetups };
  for (const line of probe.stdout.split('\n')) {
    if (line.startsWith('/')) {
      failedSetups.add(line.slice(1).trim());
      continue;
    }
    const [repoDir, encoded] = line.split('\t');
    if (!repoDir || encoded === undefined) continue;
    cloneFailures.set(repoDir, Buffer.from(encoded, 'base64').toString('utf8').trim() || 'git exited with an error');
  }
  return { cloneFailures, failedSetups };
}

/**
 * Write a repository's marker, drop it from `setup-failed` and remove the
 * command's failure marker, in one command. Best-effort, like `writeMarker`.
 */
async function writeRepoMarker(
  sandbox: WorkspaceSandbox,
  root: string,
  repoDir: string,
  content: string,
  failedKey: string,
): Promise<void> {
  const marker = `${root}/${repoSetupMarkerPath(repoDir)}`;
  const failed = `${root}/${SETUP_FAILED_MARKER_PATH}`;
  await sandbox.executeCommand!(
    `mkdir -p "$(dirname "${marker}")" && printf '%s' ${shellQuote(content)} > "${marker}" && { test -f "${failed}" && { grep -vxF -- ${shellQuote(repoDir)} "${failed}" > "${failed}.tmp" || true; } && mv "${failed}.tmp" "${failed}" || true; }` +
      failedSetupMarkerRemoval(root, failedKey),
  ).catch(() => {});
}

async function workspaceMarkerMatches(sandbox: WorkspaceSandbox, root: string, content: string): Promise<boolean> {
  const marker = `${root}/${WORKSPACE_SETUP_MARKER_PATH}`;
  const probe = await sandbox.executeCommand!(
    `test -f "${marker}" && [ "$(cat "${marker}")" = ${shellQuote(content)} ]`,
  );
  return probe.exitCode === 0;
}

/** Write the workspace marker and remove the command's failure marker, in one command. */
async function writeWorkspaceMarker(
  sandbox: WorkspaceSandbox,
  root: string,
  content: string,
  failedKey: string,
): Promise<void> {
  const marker = `${root}/${WORKSPACE_SETUP_MARKER_PATH}`;
  await sandbox.executeCommand!(
    `mkdir -p "$(dirname "${marker}")" && printf '%s' ${shellQuote(content)} > "${marker}"` +
      failedSetupMarkerRemoval(root, failedKey),
  ).catch(() => {});
}

/**
 * The list-form start hook for a session whose factory has an environment:
 * the same lifecycle as `createSessionSetupHook`, with one gate per
 * repository plus one for the workspace setup command. The markers are the
 * ones the multi-repo templates write (`.mastra-sandbox/repos/<repoDir>`,
 * `.mastra-sandbox/workspace-setup`, `.mastra-sandbox/setup-failed`), all
 * under the workspace root, which is the parent of the primary repository's
 * directory: `resolveSessionWorkdir` keeps answering that directory so the
 * PR tools and passive readers see the primary checkout, and the root is
 * derived from it rather than probed twice.
 *
 * `repos` is in position order and must include the primary (`repoFullName`).
 * Failure markers the sandbox carries are recorded before `run`, like in
 * `createSessionSetupHook`.
 */
export function createEnvironmentSetupHook(
  run: SessionEnvironmentSetupRun,
  sessionId: string,
  repoFullName: string,
  environment: { repos: SessionEnvironmentRepository[]; workspaceSetupCommand?: string },
  options: { setupOnlyInBuild?: boolean } = {},
): SandboxStartHook {
  const workspaceCommand = environment.workspaceSetupCommand?.trim() ? environment.workspaceSetupCommand : undefined;
  const workspaceMarker = workspaceCommand ? setupMarkerContent(workspaceCommand) : undefined;
  return async ({ sandbox, outcome }) => {
    if (!sandbox.executeCommand) {
      throw new Error(`Sandbox '${sandbox.id}' cannot run the session setup: no executeCommand implementation`);
    }
    const workdir = await resolveSessionWorkdir(sessionId, sandbox, repoFullName);
    const root = path.posix.dirname(workdir);
    const repos: SessionEnvironmentRepositoryGate[] = [];
    const { cloneFailures, failedSetups } = await timedPhase('workspace.clone-failures', () =>
      probeCloneFailures(sandbox, root),
    );
    // The keys the boot records failures under: the session's own repository
    // by its bare command, the others prefixed with their slug. The boot finds
    // its own repository by link id, this hook by name. Both names come from
    // the same repository row and each appears once in the environment. If
    // they ever disagree, the read-back misses and the command runs again.
    const failedSetupKey = (repo: SessionEnvironmentRepository) =>
      repo.slug.toLowerCase() === repoFullName.toLowerCase() ? repo.setupCommand! : `${repo.slug}:${repo.setupCommand}`;
    restoreFailedSetupCommands(
      sessionId,
      [
        ...environment.repos.filter(repo => repo.setupCommand?.trim()).map(failedSetupKey),
        ...(workspaceCommand ? [`workspace:${workspaceCommand}`] : []),
      ],
      failedSetups,
    );
    for (const repo of environment.repos) {
      const repoDir = repositoryDirectoryName(repo.slug);
      const marker = repo.setupCommand?.trim() ? setupMarkerContent(repo.setupCommand) : undefined;
      const cloneFailedInBuild = cloneFailures.get(repoDir);
      if (cloneFailedInBuild !== undefined) {
        process.stderr.write(`[factory:setup] ${repo.slug}: couldn't be cloned in the environment build\n`);
        repos.push({
          ...repo,
          dir: `${root}/${repoDir}`,
          gate: {
            setupDone: false,
            cloneFailedInBuild,
            markSetupDone: () => Promise.resolve(),
            markSetupFailed: () => Promise.resolve(),
          },
        });
        continue;
      }
      const { setup, commit: startCommit } = marker
        ? await timedPhase(`workspace.setup-marker(${repoDir})`, () => probeRepoSetup(sandbox, root, repoDir, marker))
        : { setup: 'done' as const, commit: undefined };
      const setupDone = setup === 'done';
      const failedInBuild = setup === 'failed-in-build';
      const notBuilt = setup === 'missing' && options.setupOnlyInBuild === true;
      if (marker) {
        const outcome = setupDone
          ? 'marker matches, skipping setup command'
          : failedInBuild
            ? 'setup command failed in the environment build, not running it again'
            : notBuilt
              ? 'setup command is not in this environment build, leaving it to the next build'
              : 'no matching marker, setup command will run';
        process.stderr.write(`[factory:setup] ${repo.slug}: ${outcome} (${root}/${repoSetupMarkerPath(repoDir)})\n`);
      }
      repos.push({
        ...repo,
        dir: `${root}/${repoDir}`,
        gate: {
          setupDone,
          ...(failedInBuild ? { failedInBuild } : {}),
          ...(notBuilt ? { notBuilt } : {}),
          ...(startCommit ? { startCommit } : {}),
          markSetupDone: async () => {
            if (!marker) return;
            forgetFailedSetupCommand(sessionId, failedSetupKey(repo));
            await writeRepoMarker(sandbox, root, repoDir, marker, failedSetupKey(repo));
          },
          markSetupFailed: () =>
            marker ? writeFailedSetupMarker(sandbox, root, failedSetupKey(repo)) : Promise.resolve(),
        },
      });
    }
    const workspaceDone = workspaceMarker
      ? await timedPhase('workspace.setup-marker(workspace)', () =>
          workspaceMarkerMatches(sandbox, root, workspaceMarker),
        )
      : true;
    await run(sandbox, {
      root,
      repos,
      ...(outcome === 'created' ? { created: true } : {}),
      workspace: {
        setupDone: workspaceDone,
        ...(!workspaceDone && options.setupOnlyInBuild ? { notBuilt: true } : {}),
        markSetupDone: async () => {
          if (!workspaceMarker) return;
          forgetFailedSetupCommand(sessionId, `workspace:${workspaceCommand}`);
          await writeWorkspaceMarker(sandbox, root, workspaceMarker, `workspace:${workspaceCommand}`);
        },
        markSetupFailed: () =>
          workspaceCommand ? writeFailedSetupMarker(sandbox, root, `workspace:${workspaceCommand}`) : Promise.resolve(),
      },
    });
  };
}
