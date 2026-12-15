import type { MastraProject, WorkstationCodingHost, WorkstationCodingTask } from '@mastra/platform';
import { EditedFiles } from '../editor/follow.js';
import type { CodingEvent, CodingRun } from './run-bridge.js';
import { CodingSession } from './session.js';
import type { CodingGateway, CodingSandbox, CodingSessionOptions } from './session.js';

/** One coding run as this session saw it. */
export interface CodingRunRecord {
  runId: string;
  task: string;
  repoUrl?: string;
  autonomous: boolean;
  status: 'running' | 'ended';
  /** Epoch milliseconds. */
  startedAt: number;
  endedAt?: number;
  /** The tail of what Mastra Code wrote, for the model and the transcript. */
  reported: string;
  /** Mastra Code's own verdict, once it gave one. */
  outcome?: { status: string; error?: string };
  /** How the run ended: `exited`, `stopped` or `sandbox_lost`. */
  ended?: { reason: string; exitCode: number | null; message?: string };
}

export interface CodingHostOptions {
  project: Pick<MastraProject, 'createSandbox' | 'sandboxes' | 'environments'>;
  /** The Gateway the runner calls, read when a run starts so it carries the current key. */
  gateway: () => CodingGateway;
  /** Every event of every run, as it arrives. */
  onEvent: (run: CodingRunRecord, event: CodingEvent) => void;
  /** What setup is doing before a run starts (an install takes a while); `undefined` once it's done. */
  onSetup?: (step: string | undefined) => void;
  session?: Partial<Pick<CodingSessionOptions, 'runnerVersion' | 'pollMs' | 'sandboxStore'>>;
}

const REPORTED_CHARACTERS = 2_000;

/**
 * Operator's coding host: one coding sandbox for the project, one run at a time. Runs report
 * through `onEvent`; approvals the run asks for are answered with `respondApproval`.
 */
export class CodingHost implements WorkstationCodingHost {
  #session?: Promise<CodingSession | undefined>;
  #sandbox?: CodingSandbox;
  /** Claimed before a start's first await, so a second start can't slip in during setup. */
  #starting = false;
  #active?: { record: CodingRunRecord; run: CodingRun };
  /** Where the latest run worked. */
  #cwd?: string;
  readonly #runs: CodingRunRecord[] = [];
  readonly #edited = new Set<(path: string) => void>();

  constructor(private readonly options: CodingHostOptions) {}

  get active(): CodingRunRecord | undefined {
    return this.#active?.record;
  }

  /** This session's runs, newest first. */
  get runs(): readonly CodingRunRecord[] {
    return this.#runs;
  }

  /** The coding sandbox, once a run has created or found it. */
  get sandboxId(): string | undefined {
    return this.#sandbox?.sandboxId;
  }

  /** The directory the latest run worked in, if there was one. */
  get runDirectory(): string | undefined {
    return this.#cwd;
  }

  /**
   * The coding sandbox, created and set up when needed (`onStep` says how far that got), and where to
   * work in it: the latest run's directory, or the sandbox user's home.
   */
  async workspace(onStep?: (step: string) => void): Promise<{ sandboxId: string; cwd: string } | undefined> {
    onStep?.(this.#sandbox ? 'Checking the coding sandbox…' : 'Preparing the coding sandbox and Mastra Code…');
    const session = await this.#ensureSession();
    if (!session) return undefined;
    const sandbox = await session.ensure();
    this.#sandbox = sandbox;
    return { sandboxId: sandbox.sandboxId, cwd: this.#cwd ?? sandbox.home };
  }

  /** Calls `listener` with each file a run edits (an absolute path in the sandbox); returns the unsubscribe. */
  onFileEdited(listener: (path: string) => void): () => void {
    this.#edited.add(listener);
    return () => this.#edited.delete(listener);
  }

  describe(): string {
    return this.#sandbox ? `the coding sandbox (${this.#sandbox.sandboxId})` : "the project's coding sandbox";
  }

  async start(task: WorkstationCodingTask): Promise<Record<string, unknown>> {
    if (this.#active)
      return { started: false, message: `Run ${this.#active.record.runId} is still in progress; stop it first.` };
    if (this.#starting) return { started: false, message: 'Another coding task is still starting; wait for it.' };
    this.#starting = true;
    const setup = this.options.onSetup ?? (() => {});
    try {
      return await this.#start(task, setup);
    } finally {
      this.#starting = false;
      setup(undefined);
    }
  }

  async #start(task: WorkstationCodingTask, setup: (step: string) => void): Promise<Record<string, unknown>> {
    setup(this.#sandbox ? 'Checking the coding sandbox…' : 'Preparing the coding sandbox and Mastra Code…');
    const session = await this.#ensureSession();
    if (!session) return { started: false, message: 'This project has no environment to create a coding sandbox in.' };
    const sandbox = await session.ensure();
    this.#sandbox = sandbox;
    let cwd = sandbox.home;
    let repo: Record<string, unknown> | undefined;
    if (task.repoUrl) {
      setup(`Fetching ${task.repoUrl}…`);
      const prepared = await session.prepareRepo({ url: task.repoUrl });
      if (prepared.status === 'unavailable')
        return {
          started: false,
          message: `Couldn't prepare ${task.repoUrl} (${prepared.reason}): ${prepared.message}`,
          reason: prepared.reason,
        };
      cwd = prepared.path;
      repo = { path: prepared.path, head: prepared.head, cloned: prepared.cloned };
    }
    setup('Starting Mastra Code…');
    const run = await session.start({ prompt: task.task, cwd, autonomous: task.autonomous });
    this.#cwd = cwd;
    const record: CodingRunRecord = {
      runId: run.runId,
      task: task.task,
      ...(task.repoUrl ? { repoUrl: task.repoUrl } : {}),
      autonomous: task.autonomous,
      status: 'running',
      startedAt: Date.now(),
      reported: '',
    };
    this.#runs.unshift(record);
    this.#active = { record, run };
    void this.#follow(record, run, new EditedFiles(cwd));
    return {
      started: true,
      runId: run.runId,
      sandboxId: sandbox.sandboxId,
      cwd,
      ...(repo ? { repo } : {}),
      runner: sandbox.runner.version,
      asksBeforeEachTool: !task.autonomous,
    };
  }

  async list(): Promise<Record<string, unknown>> {
    return {
      sandbox: this.#sandbox
        ? { sandboxId: this.#sandbox.sandboxId, runner: this.#sandbox.runner.version }
        : { sandboxId: null, note: 'No coding sandbox yet; the first coding task creates it.' },
      runs: this.#runs.map(run => ({ ...run })),
    };
  }

  async stop(): Promise<Record<string, unknown>> {
    const active = this.#active;
    if (!active) {
      const leftovers = await (await this.#session)?.stopLeftovers();
      if (leftovers?.live.length)
        return { stopped: false, message: `Couldn't stop Mastra Code (process ${leftovers.live.join(', ')}).` };
      if (leftovers?.stopped.length)
        return {
          stopped: true,
          message: `Stopped Mastra Code left running (process ${leftovers.stopped.join(', ')}).`,
        };
      return { stopped: false, message: 'No coding run is in progress.' };
    }
    await active.run.abort();
    const { reason, exitCode, message } = await active.run.ended;
    return { stopped: active.record.runId, ended: { reason, exitCode, ...(message ? { message } : {}) } };
  }

  /** Answers an approval the active run asked for; an answer for any other run can't land, and says so. */
  async respondApproval(runId: string, toolCallId: string, approved: boolean): Promise<void> {
    if (this.#active?.record.runId !== runId)
      throw new Error(`Run ${runId} isn't running, so it can't take an answer.`);
    await this.#active.run.respondApproval(toolCallId, approved);
  }

  /** Stops the active run; nothing is left waiting on an answer no one can give. */
  async dispose(): Promise<void> {
    const active = this.#active;
    if (!active) return;
    try {
      await active.run.abort();
    } catch (error) {
      // Nothing is left to show it, so stop following; the next session finds it and can stop it.
      active.run.detach();
      throw error;
    }
  }

  /** Stops following the active run without stopping it, for closing the app. */
  detach(): void {
    this.#active?.run.detach();
  }

  /** One session per host: concurrent callers share one lookup; a failed or empty one is retried. */
  #ensureSession(): Promise<CodingSession | undefined> {
    this.#session ??= this.#createSession().then(
      session => {
        // No environment yet: look again next time, as one may be created.
        if (!session) this.#session = undefined;
        return session;
      },
      error => {
        this.#session = undefined;
        throw error;
      },
    );
    return this.#session;
  }

  async #createSession(): Promise<CodingSession | undefined> {
    const environments = await this.options.project.environments.list();
    // Coding prefers a non-production environment; a project with only production codes there.
    const environment = environments.find(env => env.type !== 'production') ?? environments[0];
    if (!environment) return undefined;
    const gateway = this.options.gateway;
    return new CodingSession({
      project: this.options.project,
      environmentId: environment.id,
      // Read when each run starts, so a run always carries the key Operator holds then.
      get gateway() {
        return gateway();
      },
      ...this.options.session,
    });
  }

  async #follow(record: CodingRunRecord, run: CodingRun, edits: EditedFiles) {
    try {
      for await (const event of run) {
        // The run is only over once its directory is gone; until then a new one can't start.
        if (event.type === 'ended') {
          await run.ended.catch(() => undefined);
          if (this.#active?.record === record) this.#active = undefined;
        }
        if (event.type === 'text') record.reported = (record.reported + event.delta).slice(-REPORTED_CHARACTERS);
        else if (event.type === 'result') {
          record.outcome = { status: event.status, ...(event.error ? { error: event.error } : {}) };
          // A run that streamed nothing still reports its final answer.
          if (!record.reported) record.reported = event.text.slice(-REPORTED_CHARACTERS);
        } else if (event.type === 'ended') {
          record.status = 'ended';
          record.endedAt = Date.now();
          // The next task creates a new sandbox; until then there is none to name.
          if (event.reason === 'sandbox_lost') {
            this.#sandbox = undefined;
            this.#cwd = undefined;
          }
          record.ended = {
            reason: event.reason,
            exitCode: event.exitCode,
            ...(event.message ? { message: event.message } : {}),
          };
        }
        this.options.onEvent(record, event);
        const edited = edits.next(event);
        if (edited) for (const listener of this.#edited) listener(edited);
      }
    } finally {
      await run.ended.catch(() => undefined);
      if (record.status !== 'ended') {
        record.status = 'ended';
        record.endedAt = Date.now();
      }
      if (this.#active?.record === record) this.#active = undefined;
    }
  }
}
