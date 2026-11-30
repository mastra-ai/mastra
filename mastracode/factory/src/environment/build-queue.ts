/**
 * Environment builds driven by a durable task queue instead of an in-process
 * workflow. Every trigger enqueues a `start` task; a started build enqueues a
 * delayed `check` task that re-enqueues itself until the build settles. Any
 * process can run any task: state lives on the project row and the provider.
 * The host supplies the queue (Cloud Tasks, a local stand-in) and the deps
 * for each project, so a sandbox can carry that project's credentials.
 */

import type { FactorySandboxBuild } from '@mastra/core/workspace';
import { listEnvironmentBuilds } from './build-history.js';
import type { ScheduleService } from './build-schedule.js';
import { checkEnvironmentBuild } from './build-workflow.js';
import type { EnvironmentBuildWorkflowResult } from './build-workflow.js';
import { MAX_BUILD_WAIT_MS, errorReason, runEnvironmentBuild } from './build.js';
import type { EnvironmentBuildDeps, EnvironmentBuildOutcome, EnvironmentBuildTrigger } from './build.js';
import type { EnvironmentHeads } from './heads.js';

export const DEFAULT_BUILD_CHECK_SECONDS = 15;
/** Wait before a `settings` start that found another run starting a build tries again. */
export const SETTINGS_RETRY_SECONDS = 30;

export type EnvironmentBuildTask =
  | {
      kind: 'start';
      projectId: string;
      trigger: EnvironmentBuildTrigger;
      /** Queued when a build settled: an unchanged result is that build, already watched to the end. */
      afterBuild?: true;
    }
  | {
      kind: 'check';
      projectId: string;
      buildId: string;
      templateId?: string;
      heads: EnvironmentHeads;
      startedAt: string;
    };

export interface EnvironmentBuildQueue {
  /** `name` dedupes: a second task with a live name is dropped. */
  enqueue(input: { task: EnvironmentBuildTask; name?: string; delaySeconds?: number }): Promise<void>;
}

export interface QueuedEnvironmentBuildsOptions {
  queue: EnvironmentBuildQueue;
  /** The build deps for one project, sandbox credentials included. */
  deps: (projectId: string) => Promise<EnvironmentBuildDeps>;
  checkSeconds?: number;
  maxWaitMs?: number;
  now?: () => Date;
  logger?: { info: (msg: string, meta?: Record<string, unknown>) => void };
  onSettled?: (projectId: string, result: EnvironmentBuildWorkflowResult) => void;
  /** The trigger a saved change starts; defaults to `settings`. A host that builds on an environment's first save answers `manual` before it has a template. */
  saveTrigger?: (projectId: string) => Promise<EnvironmentBuildTrigger | undefined>;
  /** Where build schedules live. The host fires due ones itself (a `start` with trigger `schedule`); without it, schedules are unavailable. */
  schedules?: ScheduleService;
}

export class QueuedEnvironmentBuilds {
  readonly #options: QueuedEnvironmentBuildsOptions;
  readonly scheduleAvailable: boolean;

  constructor(options: QueuedEnvironmentBuildsOptions) {
    this.#options = options;
    this.scheduleAvailable = Boolean(options.schedules);
  }

  schedules = (): ScheduleService | undefined => this.#options.schedules;

  /** A saved change builds when it moved the template inputs. */
  onEnvironmentSaved = (projectId: string): void => {
    void this.#enqueueSave(projectId);
  };

  onRepositoryPush = (projectId: string): void => {
    void this.#enqueueStart(projectId, 'push');
  };

  onSandboxCreated = (projectId: string): void => {
    void this.#enqueueStart(projectId, 'session');
  };

  /**
   * Queues a start for any trigger; the host picks `manual` for an environment's
   * first build. Rejects when the queue does, so a schedule fire is not recorded
   * without its task. `name` dedupes, e.g. one task per schedule occurrence.
   */
  enqueue = (projectId: string, trigger: EnvironmentBuildTrigger, options?: { name?: string }): Promise<void> =>
    this.#options.queue.enqueue({
      task: { kind: 'start', projectId, trigger },
      ...(options?.name ? { name: options.name } : {}),
    });

  /** Starts a build now and queues its first check; for routes that answer with the build id. */
  start = async (
    projectId: string,
    trigger: EnvironmentBuildTrigger,
    options?: { afterBuild?: boolean },
  ): Promise<EnvironmentBuildOutcome> => {
    const deps = await this.#options.deps(projectId);
    const outcome = await runEnvironmentBuild(deps, { projectId, trigger });
    // A recorded build is polled again when a replay finds it (still running,
    // or behind an unchanged settings save): a replay after its first check
    // failed to enqueue must not leave it unwatched. Checking a finished build
    // only reads its status.
    const polls =
      outcome.outcome === 'started' ||
      (outcome.outcome === 'skipped' &&
        (outcome.reason === 'in_progress' || (outcome.reason === 'unchanged' && !options?.afterBuild)));
    if (polls && outcome.buildId && outcome.heads) {
      await this.#enqueueCheck({
        kind: 'check',
        projectId,
        buildId: outcome.buildId,
        ...(outcome.templateId ? { templateId: outcome.templateId } : {}),
        heads: outcome.heads,
        startedAt: this.#now().toISOString(),
      });
    } else if (trigger === 'settings' && outcome.outcome === 'skipped' && outcome.reason === 'starting') {
      await this.#enqueueStart(projectId, 'settings', SETTINGS_RETRY_SECONDS);
    }
    return outcome;
  };

  /** Past builds, newest first; `undefined` when the project's sandbox keeps no history. */
  history = async (projectId: string): Promise<FactorySandboxBuild[] | undefined> =>
    listEnvironmentBuilds(await this.#options.deps(projectId), projectId);

  /** The worker entry: runs one queued task. */
  handle = async (task: EnvironmentBuildTask): Promise<void> => {
    if (task.kind === 'start') {
      await this.start(task.projectId, task.trigger, { afterBuild: task.afterBuild === true });
      return;
    }
    const deps = await this.#options.deps(task.projectId);
    const started = {
      outcome: 'started' as const,
      buildId: task.buildId,
      ...(task.templateId ? { templateId: task.templateId } : {}),
    };
    const checked = await checkEnvironmentBuild(deps, { projectId: task.projectId, heads: task.heads, started });
    if (checked.status === 'pending') {
      if (this.#now().getTime() - Date.parse(task.startedAt) < (this.#options.maxWaitMs ?? MAX_BUILD_WAIT_MS)) {
        await this.#enqueueCheck(task);
        return;
      }
      this.#settled(task.projectId, { ...started, status: 'unknown', reason: 'Build wait timed out.' });
      return;
    }
    this.#settled(task.projectId, checked);
  };

  #settled(projectId: string, result: EnvironmentBuildWorkflowResult) {
    this.#options.onSettled?.(projectId, result);
    // A save skipped against this build builds now if it moved the inputs.
    void this.#enqueueSave(projectId, { afterBuild: true });
  }

  #now() {
    return (this.#options.now ?? (() => new Date()))();
  }

  async #enqueueSave(projectId: string, options?: { afterBuild?: true }) {
    try {
      const trigger = this.#options.saveTrigger ? await this.#options.saveTrigger(projectId) : 'settings';
      if (trigger) await this.#enqueueStart(projectId, trigger, undefined, options);
    } catch (error) {
      this.#options.logger?.info('environment build enqueue failed', {
        factoryProjectId: projectId,
        reason: errorReason(error),
      });
    }
  }

  async #enqueueStart(
    projectId: string,
    trigger: EnvironmentBuildTrigger,
    delaySeconds?: number,
    options?: { afterBuild?: true },
  ) {
    try {
      await this.#options.queue.enqueue({
        task: { kind: 'start', projectId, trigger, ...options },
        ...(delaySeconds ? { delaySeconds } : {}),
      });
    } catch (error) {
      this.#options.logger?.info('environment build enqueue failed', {
        factoryProjectId: projectId,
        trigger,
        reason: errorReason(error),
      });
    }
  }

  async #enqueueCheck(task: Extract<EnvironmentBuildTask, { kind: 'check' }>) {
    await this.#options.queue.enqueue({
      task,
      delaySeconds: this.#options.checkSeconds ?? DEFAULT_BUILD_CHECK_SECONDS,
    });
  }
}
