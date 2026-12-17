import type { MastraProject } from '@mastra/platform';
import { statusOf } from '../conversation.js';
import { STEP_TIMEOUT_SECONDS } from './exec.js';

export interface EditorSandboxOptions {
  project: Pick<MastraProject, 'createSandbox' | 'sandboxes' | 'environments'>;
  /**
   * Where the sandbox's id is kept between sessions. A later session reconnects to the saved sandbox,
   * so its files carry over, and saves the id of any sandbox it creates. Without a store each session
   * creates its own.
   */
  sandboxStore?: {
    load(): Promise<string | undefined> | string | undefined;
    save(sandboxId: string): Promise<void> | void;
  };
}

/**
 * The project's editor sandbox: created on first use (or reconnected to through `sandboxStore`) in the
 * project's first non-production environment, and reused. One that's gone is replaced.
 */
export class EditorSandbox {
  #sandbox?: { sandboxId: string; home: string };
  #ensuring?: Promise<{ sandboxId: string; home: string } | undefined>;

  constructor(private readonly options: EditorSandboxOptions) {}

  /** The sandbox, once it has one. */
  get sandboxId(): string | undefined {
    return this.#sandbox?.sandboxId;
  }

  /**
   * The sandbox and where to start in it (its user's home), creating it when needed; `onStep` says
   * what that is doing. Undefined when the project has no environment to create one in. Concurrent
   * callers share one setup.
   */
  async workspace(onStep?: (step: string) => void): Promise<{ sandboxId: string; cwd: string } | undefined> {
    onStep?.(this.#sandbox ? 'Checking the sandbox…' : 'Preparing a sandbox for the editor…');
    this.#ensuring ??= this.#ensure().finally(() => {
      this.#ensuring = undefined;
    });
    const sandbox = await this.#ensuring;
    return sandbox && { sandboxId: sandbox.sandboxId, cwd: sandbox.home };
  }

  async #ensure(): Promise<{ sandboxId: string; home: string } | undefined> {
    if (this.#sandbox) {
      try {
        return await this.#home(this.#sandbox.sandboxId);
      } catch (error) {
        const status = statusOf(error);
        if (status !== 404 && status !== 410) throw error;
        this.#sandbox = undefined;
      }
    }
    const environments = await this.options.project.environments.list();
    // The editor prefers a non-production environment; a project with only production uses that.
    const environment = environments.find(env => env.type !== 'production') ?? environments[0];
    if (!environment) return undefined;
    // No logical id: that's a checkpoint-recovery key, and a shared one would seed this sandbox with
    // another's files. A saved sandbox is reconnected to by its id instead; one that's gone is replaced.
    const saved = await this.options.sandboxStore?.load();
    const { sandboxId } = await this.options.project.createSandbox({
      environmentId: environment.id,
      ...(saved ? { sandboxId: saved, reattach: 'best-effort' as const } : {}),
    });
    if (!sandboxId) throw new Error("The Platform didn't return the new sandbox's id.");
    if (sandboxId !== saved) await this.options.sandboxStore?.save(sandboxId);
    return this.#home(sandboxId);
  }

  async #home(sandboxId: string): Promise<{ sandboxId: string; home: string }> {
    const result = await this.options.project.sandboxes.exec(sandboxId, 'printf %s "$HOME"', {
      timeoutSeconds: STEP_TIMEOUT_SECONDS,
    });
    if (result.exitCode !== 0) throw new Error(`Couldn't reach sandbox ${sandboxId}: ${result.stderr.trim()}`);
    this.#sandbox = { sandboxId, home: result.stdout.trim() };
    return this.#sandbox;
  }
}
