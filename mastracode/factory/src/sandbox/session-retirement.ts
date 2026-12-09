import type { FactorySandbox, WorkspaceSandbox } from '@mastra/core/workspace';

import {
  destroyDetachedSessionSandbox,
  releaseSessionSandbox,
  stopDetachedSessionSandbox,
} from '../integrations/github/sandbox-release.js';
import { DEFAULT_COMMAND_TIMEOUT_MS, runTeardownCommand } from '../integrations/github/sandbox.js';
import { factoryMetrics } from '../metrics/metrics.js';
import { clearSessionSandboxNote, peekSessionEnvironmentTeardown } from '../session/environment-state-processor.js';
import type {
  ProjectRepository,
  SourceControlSession,
  SourceControlStorageHandle,
} from '../storage/domains/source-control/base.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { requireExec } from './materialization.js';
import {
  boundedError,
  clearFailedSetupCommands,
  clearFailedSetupMarkers,
  dropFailedSetupMarkersOnNextStart,
  dropSessionSandboxAttachment,
  evictSessionSandbox,
  forgetSessionSandboxVmId,
  peekSessionSandbox,
} from './session-sandbox.js';
import { sandboxOwner, sessionSandboxCredentialMode } from './vault.js';

type WarningLogger = (message: string, details: Record<string, unknown>) => void;

export interface SessionRetirementCoordinatorOptions {
  invalidateSession?: (sessionId: string) => Promise<void> | void;
  /**
   * Unload the session from the controller once its sandbox is stopped or released, so its
   * in-memory state is freed. Must keep the thread, the row and the VM. Not called by
   * recreate or reset, which keep the session working.
   */
  unloadSession?: (sessionId: string) => Promise<unknown> | unknown;
  /**
   * The deploy's sandbox configuration. Used to destroy a deleted session's
   * VM by identity when this process never attached to it (after a restart,
   * or on another replica). Recreate uses it the same way.
   */
  sandbox?: FactorySandbox;
  warn?: WarningLogger;
  /** How long recreate waits on a started sandbox's lifecycle destroy before falling back. */
  destroyTimeoutMs?: number;
}

export interface RecreateSessionSandboxInput {
  sourceControl: SourceControlStorageHandle;
  orgId: string;
  sessionId: string;
}

export interface ReleasePreviousOwnerSandboxInput extends RecreateSessionSandboxInput {
  /** The user the released VM was built for. */
  previousOwnerId: string;
  /** The VM id the owner transfer cleared off the session. */
  sandboxId: string | null;
}

const DEFAULT_DESTROY_TIMEOUT_MS = 30_000;

/**
 * A provider error meaning the VM is already gone: 410, or a 404 the proxy
 * marks `not_found` (or leaves uncoded). A routing 404 with another code is
 * not proof the VM is gone.
 */
function isSandboxGoneError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { status, code } = error as { status?: unknown; code?: unknown };
  if (status === 410) return true;
  return status === 404 && (code === undefined || code === null || code === 'not_found');
}

export interface RetireSessionInput {
  sourceControl: SourceControlStorageHandle;
  /** When provided, deleting the session row also strips its work-item refs. */
  workItems?: Pick<WorkItemsStorage, 'clearSessionReferences'>;
  orgId: string;
  sessionId: string;
  deleteSession: boolean;
}

/**
 * Owns terminal and destructive session cleanup. Each session is serialized so
 * duplicate role bindings and competing deletion/transition requests cannot
 * run teardown concurrently.
 *
 * Sandbox identity is the session id: retirement stops (or, for deleted
 * sessions, destroys) the sandbox this process holds in the session memo.
 * Sessions opened on another replica (or before a restart) have no memo entry
 * here: a materialized one is stopped (or, when deleted, destroyed) by
 * identity through the configured sandbox. Providers such as E2B keep paused
 * VMs forever, so the row's deletion must never orphan one.
 */
export class SessionRetirementCoordinator {
  readonly #invalidateSession: NonNullable<SessionRetirementCoordinatorOptions['invalidateSession']>;
  readonly #unloadSession: NonNullable<SessionRetirementCoordinatorOptions['unloadSession']>;
  readonly #sandbox: FactorySandbox | undefined;
  readonly #warn: WarningLogger;
  readonly #destroyTimeoutMs: number;
  readonly #locks = new Map<string, Promise<unknown>>();

  constructor(options: SessionRetirementCoordinatorOptions = {}) {
    this.#invalidateSession = options.invalidateSession ?? (() => {});
    this.#unloadSession = options.unloadSession ?? (() => {});
    this.#sandbox = options.sandbox;
    this.#warn = options.warn ?? ((message, details) => console.warn(`[Mastra Factory] ${message}`, details));
    this.#destroyTimeoutMs = options.destroyTimeoutMs ?? DEFAULT_DESTROY_TIMEOUT_MS;
  }

  async retireSession(input: RetireSessionInput): Promise<void> {
    const retired = await this.#withSessionLock(input.sessionId, () => this.#retireSession(input));
    if (retired) factoryMetrics().count('sandbox', 'mastra_factory_sandbox_retired_total');
  }

  /**
   * Destroy a session's sandbox so its next message boots a fresh VM from the
   * template, keeping the session row, its conversation, and work-item refs.
   * Skips teardown commands, and works without a memo entry in this process
   * by destroying a detached instance built from the persisted `sandboxId`.
   * A destroy failure keeps the persisted id so a retry can reach the VM.
   */
  async recreateSessionSandbox(input: RecreateSessionSandboxInput): Promise<'recreated' | 'not-found'> {
    const result = await this.#withSessionLock(input.sessionId, () => this.#recreateSessionSandbox(input));
    if (result === 'recreated')
      factoryMetrics().count('sandbox', 'mastra_factory_sandbox_recreated_total', { kind: 'recreate' });
    return result;
  }

  /**
   * Destroy the VM a session ran for its previous owner, after an owner
   * transfer cleared its id off the session (so nothing resumes it as the new
   * owner). Only the instance built for the previous owner is evicted: one the
   * new owner built since the transfer runs a VM of their own. Without such an
   * instance in this process, the VM is destroyed by the id the transfer cleared.
   */
  async releasePreviousOwnerSandbox(input: ReleasePreviousOwnerSandboxInput): Promise<void> {
    await this.#withSessionLock(input.sessionId, async () => {
      const session = await input.sourceControl.sessions.getBySessionId(input.sessionId);
      if (!session || session.orgId !== input.orgId) return;
      // Read before invalidating, which drops the memo: the instance is destroyed itself, not by identity.
      const memo = peekSessionSandbox(session.id)?.sandbox;
      const previous = memo && sandboxOwner(memo, input.previousOwnerId) === input.previousOwnerId ? memo : undefined;
      const mode = await sessionSandboxCredentialMode(
        { ...session, userId: input.previousOwnerId, sandboxId: input.sandboxId },
        this.#sandbox,
      );
      if (mode !== 'vault' && (!previous || !('vault' in previous) || previous.vault !== true)) return;
      // Fences an in-flight start of the previous owner's instance.
      await this.#invalidate(session);
      if (previous) evictSessionSandbox(session.id);
      else if (!input.sandboxId) return;
      await this.#destroyForRecreate(
        { ...session, userId: input.previousOwnerId, sandboxId: input.sandboxId },
        previous,
      );
    });
  }

  /**
   * Replace the session's VM while keeping its sandbox instance, for the
   * session's own agent. A run holds the instance it started with until the
   * run ends, so recreate (which destroys the instance) would leave every
   * later command in that run failing. Here the VM is destroyed and the
   * instance is left `stopped` with no VM id, so the run's next command starts
   * a fresh VM and the start hook sets it up again.
   *
   * `not-here` means this process holds no instance for the session.
   */
  async resetSessionSandbox(input: RecreateSessionSandboxInput): Promise<'reset' | 'not-found' | 'not-here'> {
    const result = await this.#withSessionLock(input.sessionId, () => this.#resetSessionSandbox(input));
    if (result === 'reset')
      factoryMetrics().count('sandbox', 'mastra_factory_sandbox_recreated_total', { kind: 'reset' });
    return result;
  }

  /**
   * Stop a session's sandbox and keep everything else: the row, its files and
   * its work-item refs, so the session's next start resumes the same sandbox.
   * Unlike retirement no teardown command runs, because a resume does not
   * run setup again. Reaches the VM by identity when this process never
   * attached to it, and drops any read-only attachment so the next read
   * attaches to the VM as it is after the stop.
   */
  async stopSessionSandbox(input: Omit<RetireSessionInput, 'deleteSession' | 'workItems'>): Promise<void> {
    await this.#withSessionLock(input.sessionId, async () => {
      const session = await input.sourceControl.sessions.getBySessionId(input.sessionId);
      if (!session || session.orgId !== input.orgId) return;
      try {
        if (peekSessionSandbox(session.id)) await releaseSessionSandbox({ sessionId: session.id });
        else await this.#releaseDetachedSandbox({ ...input, deleteSession: false }, session);
      } finally {
        dropSessionSandboxAttachment(session.id);
        await this.#invalidate(session);
        await this.#unload(session);
      }
    });
  }

  async #withSessionLock<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(sessionId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(run);
    this.#locks.set(sessionId, current);
    try {
      return await current;
    } finally {
      if (this.#locks.get(sessionId) === current) this.#locks.delete(sessionId);
    }
  }

  async retireWorkItemSessions(options: {
    workItems: Pick<WorkItemsStorage, 'get'>;
    sourceControl: SourceControlStorageHandle;
    orgId: string;
    workItemId: string;
  }): Promise<void> {
    const item = await options.workItems.get({ orgId: options.orgId, id: options.workItemId });
    if (!item) return;
    const sessionIds = [...new Set(Object.values(item.sessions).map(session => session.sessionId))];
    await Promise.all(
      sessionIds.map(sessionId =>
        this.retireSession({
          sourceControl: options.sourceControl,
          orgId: options.orgId,
          sessionId,
          deleteSession: false,
        }),
      ),
    );
  }

  async retireProjectRepositorySessions(options: {
    sourceControl: SourceControlStorageHandle;
    workItems?: Pick<WorkItemsStorage, 'clearSessionReferences'>;
    orgId: string;
    projectRepositoryId: string;
  }): Promise<void> {
    const sessions = await options.sourceControl.sessions.listByProjectRepository({
      projectRepositoryId: options.projectRepositoryId,
    });
    await Promise.all(
      sessions.map(session =>
        this.retireSession({
          sourceControl: options.sourceControl,
          ...(options.workItems ? { workItems: options.workItems } : {}),
          orgId: options.orgId,
          sessionId: session.sessionId,
          deleteSession: true,
        }),
      ),
    );
  }

  /**
   * Resolves `true` when the session had a sandbox and releasing it
   * succeeded. Either way, drops the session's replaced-VM note and evicts
   * its instances in this process, including a read-only attachment the
   * detached release path would otherwise leave.
   */
  async #retireSession(input: RetireSessionInput): Promise<boolean> {
    const session = await input.sourceControl.sessions.getBySessionId(input.sessionId);
    if (!session || session.orgId !== input.orgId) return false;

    let released = false;
    try {
      released = await this.#teardownSessionSandbox(input, session);
    } finally {
      evictSessionSandbox(session.id);
      await this.#invalidate(session);
      await this.#unload(session);
      // The idle unload keeps the note; a retired session has no use for it.
      clearSessionSandboxNote(session.sessionId);

      if (input.deleteSession) {
        // Refs first: clearing again is a no-op, but refs on a deleted row would dangle forever.
        await input.workItems?.clearSessionReferences({ orgId: input.orgId, sessionId: input.sessionId });
        await input.sourceControl.sessions.delete(session.id);
      }
    }
    return released;
  }

  async #teardownSessionSandbox(input: RetireSessionInput, session: SourceControlSession): Promise<boolean> {
    const entry = peekSessionSandbox(session.id);
    if (!entry) return this.#releaseDetachedSandbox(input, session);

    // A session booted from its factory environment tears every repository
    // down in position order, each in its own directory; a failure is logged
    // and the next repository still runs.
    const environmentTeardown = peekSessionEnvironmentTeardown(session.sessionId);
    if (environmentTeardown.length > 0) {
      for (const repo of environmentTeardown) {
        try {
          await runTeardownCommand(requireExec(entry.sandbox), repo.dir, repo.command, {
            timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
          });
        } catch (error) {
          this.#warn('Factory teardown command failed', {
            orgId: session.orgId,
            sessionId: session.sessionId,
            projectRepositoryId: session.projectRepositoryId,
            repository: repo.slug,
            error: boundedError(error),
          });
        }
      }
      return this.#releaseSandbox(input, session);
    }

    let projectRepository: ProjectRepository | null | undefined;
    try {
      projectRepository = session.projectRepositoryId
        ? await input.sourceControl.projectRepositories.get({ orgId: input.orgId, id: session.projectRepositoryId })
        : null;
    } catch (error) {
      this.#warn('Factory repository settings could not be loaded for session retirement', {
        orgId: session.orgId,
        sessionId: session.sessionId,
        projectRepositoryId: session.projectRepositoryId,
        error: boundedError(error),
      });
    }

    // An unresolved workdir means the sandbox never started in this process:
    // nothing was set up, so there is nothing for a teardown command to undo.
    if (projectRepository?.teardownCommand && entry.workdir) {
      try {
        await runTeardownCommand(requireExec(entry.sandbox), entry.workdir, projectRepository.teardownCommand, {
          timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
        });
      } catch (error) {
        this.#warn('Factory teardown command failed', {
          orgId: session.orgId,
          sessionId: session.sessionId,
          projectRepositoryId: session.projectRepositoryId,
          error: boundedError(error),
        });
      }
    }

    return this.#releaseSandbox(input, session);
  }

  /**
   * Stop (or, for a deleted session, destroy) a session's VM that this
   * process never attached to. Only for sessions that materialized (a
   * persisted `sandboxId`): nothing is started, no teardown command runs —
   * the provider pauses or kills by identity. Resolves whether a sandbox was released.
   */
  async #releaseDetachedSandbox(input: RetireSessionInput, session: SourceControlSession): Promise<boolean> {
    if (!session.sandboxId || !this.#sandbox) return false;
    try {
      if (input.deleteSession) await destroyDetachedSessionSandbox({ sandbox: this.#sandbox, session });
      else await stopDetachedSessionSandbox({ sandbox: this.#sandbox, session });
      return true;
    } catch (error) {
      this.#warn(`Factory detached session sandbox ${input.deleteSession ? 'destroy' : 'stop'} failed`, {
        orgId: session.orgId,
        sessionId: session.sessionId,
        projectRepositoryId: session.projectRepositoryId,
        error: boundedError(error),
      });
      return false;
    }
  }

  /** Bump the session's workspace generation; a failing unregister is logged, never fatal. */
  async #invalidate(session: SourceControlSession): Promise<void> {
    try {
      await this.#invalidateSession(session.sessionId);
    } catch (error) {
      this.#warn('Factory session workspace cache invalidation failed', {
        orgId: session.orgId,
        sessionId: session.sessionId,
        projectRepositoryId: session.projectRepositoryId,
        error: boundedError(error),
      });
    }
  }

  /** Unload the session from this process's controller; a failure is logged, never fatal. */
  async #unload(session: SourceControlSession): Promise<void> {
    try {
      await this.#unloadSession(session.sessionId);
    } catch (error) {
      this.#warn('Factory session unload failed', {
        orgId: session.orgId,
        sessionId: session.sessionId,
        projectRepositoryId: session.projectRepositoryId,
        error: boundedError(error),
      });
    }
  }

  /**
   * Destroy the session's VM and its stored id, its failure markers (on the
   * next start when the sandbox is not running) and its replaced-VM note.
   */
  async #recreateSessionSandbox(input: RecreateSessionSandboxInput): Promise<'recreated' | 'not-found'> {
    const session = await input.sourceControl.sessions.getBySessionId(input.sessionId);
    if (!session || session.orgId !== input.orgId) return 'not-found';

    // Bump the generation first so an in-flight start hook for the old
    // instance throws instead of republishing its sandbox id.
    await this.#invalidate(session);
    const entry = peekSessionSandbox(session.id);
    evictSessionSandbox(session.id);
    // A local sandbox keeps its disk across a destroy, and a failure marker
    // left there would skip that setup command on the new sandbox for good.
    await this.#removeFailedSetupMarkers(session, entry);

    await this.#destroyForRecreate(session, entry?.sandbox);
    await input.sourceControl.sessions.setSandbox({ id: session.id, sandboxId: null, sandboxWorkdir: '' });

    // A resolve that ran between the eviction and clearing the id could have
    // built a fresh instance from the old `sandboxId`; drop it and fence it.
    evictSessionSandbox(session.id);
    await this.#invalidate(session);
    // The user asked for the new VM; a note about an earlier one is stale.
    clearSessionSandboxNote(session.sessionId);
    return 'recreated';
  }

  /**
   * Replace this process's VM for the session. Removes the failure markers of
   * a local sandbox first, and has its next start drop them again, then
   * forgets the failed setup commands, the VM id recorded against the old VM,
   * the replaced-VM note and any read-only attachment to the old VM.
   */
  async #resetSessionSandbox(input: RecreateSessionSandboxInput): Promise<'reset' | 'not-found' | 'not-here'> {
    const session = await input.sourceControl.sessions.getBySessionId(input.sessionId);
    if (!session || session.orgId !== input.orgId) return 'not-found';
    const entry = peekSessionSandbox(session.id);
    const sandbox = entry?.sandbox;
    if (!sandbox) return 'not-here';

    const resettable = sandbox as { _reset?: (options?: { timeoutMs?: number }) => Promise<void> };
    if (!resettable._reset) return 'not-here';
    // Only a sandbox that keeps its disk across a destroy, which today means
    // local, would read its markers back on the next start. A remote VM loses
    // them with the destroy, and Reset is the way out of a hung one, which
    // still reads `running` and would hold an `rm` until the bound.
    if (sandbox.provider === 'local') await this.#removeFailedSetupMarkers(session, entry);
    await resettable._reset({ timeoutMs: this.#destroyTimeoutMs });
    // `_reset` waits for a start still in flight, and its failing setup can
    // write a marker after the removal above, so the next start drops the
    // markers again whether or not that removal worked.
    if (sandbox.provider === 'local') dropFailedSetupMarkersOnNextStart(session.id);
    // The new VM runs setup from scratch, including commands that failed on the old one.
    clearFailedSetupCommands(session.id);
    // The user asked for the new VM, so its first start is not news to the agent.
    forgetSessionSandboxVmId(session.id);
    clearSessionSandboxNote(session.sessionId);
    // A read-only attachment would still point at the destroyed VM.
    // Constructing the session's instance dropped any earlier one; this
    // covers one made since.
    dropSessionSandboxAttachment(session.id);
    // Re-read: a start that settled while this reset waited may have stored a newer workdir.
    const latest = await input.sourceControl.sessions.getBySessionId(input.sessionId);
    await input.sourceControl.sessions.setSandbox({
      id: session.id,
      sandboxId: null,
      sandboxWorkdir: latest?.sandboxWorkdir ?? session.sandboxWorkdir ?? '',
    });
    return 'reset';
  }

  /**
   * Destroy the session's VM. `_destroy()` silently no-ops on a never-started
   * (`pending`) instance, so pending and detached instances call the
   * provider's `destroy()` directly; a started instance goes through the
   * lifecycle wrapper, bounded so a hung start can't hold the session lock.
   */
  async #destroyForRecreate(session: SourceControlSession, memo: WorkspaceSandbox | undefined): Promise<void> {
    const lifecycle = memo as { _destroy?: () => Promise<void> } | undefined;
    if (memo && memo.status !== 'pending' && lifecycle?._destroy) {
      const destroying = lifecycle._destroy.call(memo);
      if (await this.#settledWithin(destroying)) {
        memo.status = 'destroyed';
        return;
      }
      // Load-bearing: once the hung start settles, this destroy reaps any VM it
      // provisioned. Its rejection must never surface as unhandled.
      destroying.catch(error =>
        this.#warn('Factory sandbox destroy failed after recreate stopped waiting', {
          orgId: session.orgId,
          sessionId: session.sessionId,
          error: boundedError(error),
        }),
      );
      if (!this.#sandbox) {
        throw new Error(
          'Timed out destroying the session sandbox, and no sandbox provider is configured to retry by identity.',
        );
      }
      await this.#destroyDetachedForRecreate(this.#sandbox, session);
      memo.status = 'destroyed';
      return;
    }

    if (memo) {
      await this.#destroyDirectly(memo);
      memo.status = 'destroyed';
      return;
    }

    // No instance in this process (restart, or another replica opened it):
    // destroy through a never-started instance carrying the persisted id.
    // Unlike retirement, this runs without a `sandboxId` too: E2B and Docker
    // find the VM by session identity, and Platform's destroy no-ops safely.
    if (this.#sandbox) await this.#destroyDetachedForRecreate(this.#sandbox, session);
  }

  async #destroyDetachedForRecreate(sandbox: FactorySandbox, session: SourceControlSession): Promise<void> {
    try {
      await destroyDetachedSessionSandbox({ sandbox, session });
    } catch (error) {
      if (!isSandboxGoneError(error)) throw error;
    }
  }

  /**
   * Remove the session's failure markers now when its sandbox is running,
   * else on its next start. The old sandbox is never started for this.
   */
  async #removeFailedSetupMarkers(
    session: SourceControlSession,
    entry: ReturnType<typeof peekSessionSandbox>,
  ): Promise<void> {
    let removed = false;
    await this.#settledWithin(
      clearFailedSetupMarkers(entry).then(done => {
        removed = done;
      }),
    );
    if (!removed) dropFailedSetupMarkersOnNextStart(session.id);
  }

  /** True when the destroy finished in time; false on timeout. Gone-VM errors count as finished. */
  async #settledWithin(destroying: Promise<void>): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), this.#destroyTimeoutMs);
    });
    try {
      return await Promise.race([destroying.then(() => true as const), timedOut]);
    } catch (error) {
      if (isSandboxGoneError(error)) return true;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async #destroyDirectly(sandbox: WorkspaceSandbox): Promise<void> {
    try {
      await sandbox.destroy?.();
    } catch (error) {
      if (!isSandboxGoneError(error)) throw error;
    }
  }

  async #releaseSandbox(input: RetireSessionInput, session: SourceControlSession): Promise<boolean> {
    try {
      await releaseSessionSandbox({ sessionId: session.id, destroy: input.deleteSession });
      return true;
    } catch (error) {
      this.#warn('Factory session sandbox release failed', {
        orgId: session.orgId,
        sessionId: session.sessionId,
        projectRepositoryId: session.projectRepositoryId,
        error: boundedError(error),
      });
      return false;
    }
  }
}
