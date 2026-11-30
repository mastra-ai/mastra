/**
 * Starts `factory-environment-build` runs on the booted `Mastra`. Every
 * trigger goes through a workflow run so the start decision and the poll are
 * recorded the same way whether a route, the scheduler or a webhook asked.
 */

import type { Mastra } from '@mastra/core/mastra';
import type { FactorySandboxContext } from '@mastra/core/workspace';
import type { RepositoryPushEvent } from '../integrations/base.js';
import type { FactoryProject } from '../storage/domains/projects/base.js';
import { probeSchedulesAvailable } from './build-schedule.js';
import type { ScheduleService } from './build-schedule.js';
import { createEnvironmentBuildWorkflow, ENVIRONMENT_BUILD_WORKFLOW_ID } from './build-workflow.js';
import type { EnvironmentBuildWorkflowOptions, EnvironmentBuildWorkflowResult } from './build-workflow.js';
import type { EnvironmentBuildDeps, EnvironmentBuildOutcome, EnvironmentBuildTrigger } from './build.js';
import {
  environmentBuildContextWithEnv,
  environmentBuildDebounced,
  errorReason,
  readEnvironmentBuildInputs,
  resolveEnvironmentHeads,
} from './build.js';
import { resolveProjectEnvironment } from './session-environment.js';

/** Longest wait between `settings` runs that find another process holding the build-start lease. */
const SETTINGS_RETRY_MAX_MS = 30_000;

export type StartEnvironmentBuild = (
  projectId: string,
  trigger: EnvironmentBuildTrigger,
) => Promise<EnvironmentBuildOutcome>;

export interface EnvironmentBuildRunnerOptions extends Omit<EnvironmentBuildWorkflowOptions, 'onStart' | 'onSettled'> {
  /** The booted instance; `undefined` until the host finished `finalize()`. */
  getMastra: () => Mastra | undefined;
  /** Tells a session that was waiting on a build how it ended; it wakes the session if it is idle. */
  notifySession?: (target: EnvironmentBuildWaiter, message: string) => Promise<unknown>;
  logger?: { info: (msg: string, meta?: Record<string, unknown>) => void };
}

/** What a read of a build's status or history hands the provider. */
export interface EnvironmentBuildReadContext {
  ctx: FactorySandboxContext;
  settings: Record<string, unknown>;
}

/** A session whose command was refused until the environment is built. */
export interface EnvironmentBuildWaiter {
  sessionId: string;
}

/**
 * Whether a session's sandbox may boot now: `refuse` is what its command fails
 * with while it waits on a build, `note` what the agent is told about the
 * build it boots from.
 */
export interface EnvironmentBuildDecision {
  refuse?: string;
  note?: string;
}

/** What a session's agent is told while its sandbox waits on an environment build. */
export const BUILD_MESSAGES = {
  /** No finished build and the first one is running: the command is refused until it ends. */
  building: "The sandbox can't start yet: the environment is being built. You'll be told when it finishes.",
  /** A saved change is being built: the command is refused until it ends. */
  rebuilding:
    "The sandbox can't start yet: the environment is being rebuilt with its latest saved change. You'll be told when it finishes.",
  /** No finished build and the last one failed: the command is refused, and the session waits on the next build. */
  failedRefusal: (reason: string) =>
    `The sandbox can't start because the environment build failed: ${reason}. It starts once a build succeeds, so tell the user what failed. You'll be told when a build finishes.`,
  /** Sent to a session that waited on a first build that failed. */
  failed: (reason: string) =>
    `The environment build failed: ${reason}. The sandbox starts once a build succeeds, so tell the user what failed.`,
  /** A saved change failed to build: the sandbox boots the previous build with this note, and waiting sessions are sent it. */
  previousBuild: (reason: string) =>
    `The environment's latest saved change failed to build, so this sandbox runs the previous build: ${reason}`,
  /** Sent to each session that waited on a build that finished. */
  finished: 'The environment build finished. Run the command again to start the sandbox.',
  /** The environment was saved again after this session set up its sandbox: the sandbox is set up again with it. */
  environmentChanged:
    'The environment changed while this session waited for its build. Run the command again to start the sandbox with the change.',
};

export class EnvironmentBuildRunner {
  readonly workflow;
  readonly #deps: EnvironmentBuildDeps;
  readonly #getMastra: () => Mastra | undefined;
  readonly #logger: EnvironmentBuildRunnerOptions['logger'];
  readonly #pending = new Map<string, (outcome: EnvironmentBuildOutcome) => void>();
  readonly #sleep: (ms: number) => Promise<void>;
  /** Projects with a saved change that a run of theirs skipped; that run's end builds it. */
  readonly #awaitingRun = new Set<string>();
  readonly #notifySession: EnvironmentBuildRunnerOptions['notifySession'];
  /** Sessions refused a sandbox until the project's build ends, by project. */
  readonly #waiting = new Map<string, Map<string, EnvironmentBuildWaiter & { rebuild: boolean }>>();
  /** Why the project's last build failed, while it has no finished build. Cleared by the next started build. */
  readonly #failed = new Map<string, string>();
  #scheduleAvailable = false;

  constructor(deps: EnvironmentBuildDeps, options: EnvironmentBuildRunnerOptions) {
    const { getMastra, logger, notifySession, ...workflowOptions } = options;
    this.#notifySession = notifySession;
    this.#deps = deps;
    this.#getMastra = getMastra;
    this.#logger = logger;
    this.#sleep = workflowOptions.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
    this.workflow = createEnvironmentBuildWorkflow(deps, {
      ...workflowOptions,
      onStart: (runId, outcome) => {
        this.#pending.get(runId)?.(outcome);
        this.#pending.delete(runId);
      },
      // Fires for every run of the registered workflow, scheduled ones included.
      // A started build always checks once more, since a save (here or in
      // another process) may have been skipped against it; a run that held the
      // lease without building hands back a save skipped meanwhile. A run that
      // was itself skipped against the lease or a running build hands back
      // nothing: the run it deferred to is still going.
      onSettled: (projectId, result) => {
        if (result.outcome === 'started') this.#buildEnded(projectId, result);
        if (result.outcome === 'started') {
          this.#awaitingRun.delete(projectId);
          this.onEnvironmentSaved(projectId);
          return;
        }
        if (result.outcome === 'skipped' && (result.reason === 'starting' || result.reason === 'in_progress')) return;
        if (this.#awaitingRun.delete(projectId)) this.onEnvironmentSaved(projectId);
      },
    });
  }

  /** The schedule service of the booted host, `undefined` before boot. */
  schedules(): ScheduleService | undefined {
    return this.#getMastra()?.schedules;
  }

  /** Whether the host's storage implements schedules; false until `probeSchedules()` ran. */
  get scheduleAvailable(): boolean {
    return this.#scheduleAvailable;
  }

  /** Probe once after the host booted; a storage without the domain disables the cron trigger. */
  async probeSchedules(): Promise<boolean> {
    const schedules = this.schedules();
    this.#scheduleAvailable = schedules ? await probeSchedulesAvailable(schedules) : false;
    return this.#scheduleAvailable;
  }

  /**
   * The context a status or history read hands the provider. Heads come from
   * the stored last attempt (the build being read was pinned to them), else
   * the active template, so a read never calls GitHub; before the first build
   * they are resolved live once.
   */
  async readContext(projectId: string): Promise<EnvironmentBuildReadContext | undefined> {
    const sourceControl = this.#deps.sourceControl;
    if (!sourceControl) return undefined;
    const project = await this.#deps.projects.getById({ id: projectId });
    if (!project) return undefined;
    const environment = await resolveProjectEnvironment(sourceControl.storage, project);
    const heads =
      project.lastBuildHeads ??
      project.activeTemplateHeads ??
      (await resolveEnvironmentHeads(sourceControl, project, environment));
    return {
      ctx: (
        await environmentBuildContextWithEnv(
          project,
          environment,
          heads,
          sourceControl.versionControl,
          this.#deps.sandboxEnvs,
        )
      ).ctx,
      settings: environment.settings,
    };
  }

  /**
   * A push to an environment repository's default branch starts a `push` run
   * when the project opted in; the run's debounce claim decides whether it
   * builds. Fire and forget: the webhook never waits on it.
   */
  readonly onRepositoryPush = (event: RepositoryPushEvent): void => {
    if (!event.projectRepository.inEnvironment) return;
    const branch = event.defaultBranch;
    if (event.ref !== `refs/heads/${branch}`) return;
    void this.#deps.projects
      .getById({ id: event.factoryProjectId })
      .then(project => (project?.buildOnPushEnabled ? this.start(project.id, 'push') : undefined))
      .catch((error: unknown) => {
        this.#logger?.info('environment build push hand-off failed', {
          factoryProjectId: event.factoryProjectId,
          reason: errorReason(error),
        });
      });
  };

  /**
   * A new sandbox created from the project's built template asks for a
   * `session` run, so the template follows the default branches without a
   * push event. The run builds only when a head moved since the last build and
   * no push or session build started inside the debounce window. The window is
   * checked here first, so a sandbox created inside it costs nothing. Fire and
   * forget: the session never waits on it.
   */
  readonly onSandboxCreated = (
    project: Pick<FactoryProject, 'id' | 'lastPushBuildAt' | 'buildPushDebounceMinutes'>,
  ): void => {
    if (environmentBuildDebounced(project, new Date())) return;
    void this.start(project.id, 'session');
  };

  /**
   * Decide whether a session's sandbox boots now. It boots from the finished
   * build when that build has the environment as saved now. With no finished
   * build, or one built before a saved change (settings, repositories, setup
   * commands, Build variables), it waits: a build starts unless one is running,
   * and the session is told how it ends. A build that already failed is not
   * retried here, since it would fail the same way; a session then boots the
   * previous build if there is one, else it is refused with the failure.
   */
  /** Whether this runner can build at all; without source control every build is unavailable. */
  get canBuild(): boolean {
    return Boolean(this.#deps.sandbox?.builds && this.#deps.sourceControl);
  }

  readonly awaitEnvironmentBuild = async (
    project: FactoryProject,
    waiter: EnvironmentBuildWaiter,
  ): Promise<EnvironmentBuildDecision> => {
    const rebuild = Boolean(project.activeTemplateHeads);
    if (rebuild && !(await this.#builtBeforeChange(project))) return {};
    const failed = this.#failed.get(project.id);
    const outcome = failed === undefined ? await this.start(project.id, 'manual') : undefined;
    if (outcome?.outcome === 'unavailable' || (outcome?.outcome === 'skipped' && outcome.reason === 'no_environment')) {
      return {};
    }
    const reason = failed ?? (outcome?.outcome === 'failed' ? outcome.reason : undefined);
    if (rebuild && reason !== undefined) {
      return {
        note: BUILD_MESSAGES.previousBuild(reason),
      };
    }
    const waiting = this.#waiting.get(project.id) ?? new Map<string, EnvironmentBuildWaiter & { rebuild: boolean }>();
    waiting.set(waiter.sessionId, { ...waiter, rebuild });
    this.#waiting.set(project.id, waiting);
    if (reason !== undefined) {
      return {
        refuse: BUILD_MESSAGES.failedRefusal(reason),
      };
    }
    return { refuse: rebuild ? BUILD_MESSAGES.rebuilding : BUILD_MESSAGES.building };
  };

  /** Whether the active build predates a saved change; a build pinned before its inputs were recorded never does. */
  async #builtBeforeChange(project: FactoryProject): Promise<boolean> {
    const sourceControl = this.#deps.sourceControl;
    if (!project.activeTemplateInputs || !sourceControl) return false;
    try {
      const { buildInputs } = await readEnvironmentBuildInputs(project, sourceControl, this.#deps.sandboxEnvs);
      return buildInputs !== project.activeTemplateInputs;
    } catch (error) {
      this.#logger?.info('environment inputs could not be read; booting the active build', {
        factoryProjectId: project.id,
        reason: errorReason(error),
      });
      return false;
    }
  }

  /** Tell every session waiting on the project's build how it ended. */
  #buildEnded(projectId: string, result: EnvironmentBuildWorkflowResult): void {
    const reason = result.reason ?? 'the build did not finish';
    if (result.status === 'ready') this.#failed.delete(projectId);
    else this.#failed.set(projectId, reason);
    const waiting = this.#waiting.get(projectId);
    this.#waiting.delete(projectId);
    if (!waiting || !this.#notifySession) return;
    for (const { rebuild, ...waiter } of waiting.values()) {
      const message =
        result.status === 'ready'
          ? BUILD_MESSAGES.finished
          : rebuild
            ? BUILD_MESSAGES.previousBuild(reason)
            : BUILD_MESSAGES.failed(reason);
      this.#notifySession(waiter, message).catch((error: unknown) => {
        this.#logger?.info('environment build waiter could not be told', {
          factoryProjectId: projectId,
          sessionId: waiter.sessionId,
          reason: errorReason(error),
        });
      });
    }
  }

  /**
   * A saved change to a project's environment (settings, setup commands,
   * repositories, Build variables) starts a `settings` run, which builds only
   * when the template inputs changed. A run skipped because another one
   * holds the build-start lease or its build is running (either may have read
   * the environment before this save) stays pending until that run is over.
   * A lease held by another process is retried, a second apart and doubling
   * up to `SETTINGS_RETRY_MAX_MS`, until it is released or lapses. Fire and
   * forget: the save never waits on it or fails because of it.
   */
  readonly onEnvironmentSaved = (projectId: string): void => {
    void (async () => {
      for (let delay = 1000; ; delay = Math.min(delay * 2, SETTINGS_RETRY_MAX_MS)) {
        const outcome = await this.start(projectId, 'settings');
        if (outcome.outcome !== 'skipped' || (outcome.reason !== 'starting' && outcome.reason !== 'in_progress')) {
          return;
        }
        this.#awaitingRun.add(projectId);
        if (outcome.reason === 'in_progress') return;
        await this.#sleep(delay);
        // A run of this process ended meanwhile and handed the save back.
        if (!this.#awaitingRun.has(projectId)) return;
      }
    })().catch((error: unknown) => {
      this.#logger?.info('environment build settings hand-off failed', {
        factoryProjectId: projectId,
        reason: errorReason(error),
      });
    });
  };

  /**
   * Start a run and resolve with the first step's answer; the poll step keeps
   * running in the background. Resolves `unavailable` before the host booted
   * or when the host never registered the workflow, and `failed` when the run
   * could not be created; a caller that already saved its own change must not
   * fail on the build it merely requested.
   */
  readonly start: StartEnvironmentBuild = async (projectId, trigger) => {
    const mastra = this.#getMastra();
    if (!mastra) return { outcome: 'unavailable', reason: 'not_ready' };
    let run: Awaited<ReturnType<typeof this.workflow.createRun>>;
    try {
      run = await mastra.getWorkflow(ENVIRONMENT_BUILD_WORKFLOW_ID).createRun();
    } catch (error) {
      const reason = errorReason(error);
      this.#logger?.info('environment build run could not be created', { factoryProjectId: projectId, reason });
      return mastra.listWorkflows()[ENVIRONMENT_BUILD_WORKFLOW_ID]
        ? { outcome: 'failed', reason }
        : { outcome: 'unavailable', reason: 'no_workflow' };
    }
    const outcome = new Promise<EnvironmentBuildOutcome>(resolve => this.#pending.set(run.runId, resolve));
    run
      .start({ inputData: { projectId, trigger } })
      .then(result => {
        if (result.status !== 'success') {
          this.#logger?.info('environment build run did not succeed', {
            factoryProjectId: projectId,
            runId: run.runId,
          });
        }
      })
      .catch((error: unknown) => {
        this.#logger?.info('environment build run threw', {
          factoryProjectId: projectId,
          runId: run.runId,
          reason: errorReason(error),
        });
      })
      .finally(() => {
        // A run that failed before its first step answered must not hang the caller.
        this.#pending.get(run.runId)?.({ outcome: 'failed', reason: 'The build run ended before it started a build.' });
        this.#pending.delete(run.runId);
      });
    // A started build replaces the failed one; its own end records how it went.
    return outcome.then(started => {
      if (started.outcome === 'started') this.#failed.delete(projectId);
      return started;
    });
  };
}
