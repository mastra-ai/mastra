import type { MastraProject } from '@mastra/platform';
import { statusOf } from '../conversation.js';
import { RUNNING, shellQuote, startCodingRun, STEP_TIMEOUT_SECONDS, stopGroup } from './run-bridge.js';
import type { CodingEvent, CodingExec, CodingRun } from './run-bridge.js';

/** How the runner in the sandbox reaches Gateway inference. */
export interface CodingGateway {
  /** Gateway base URL, as `MASTRA_GATEWAY_URL`. */
  url: string;
  apiKey: string;
  /** Gateway model as `provider/model`. */
  model: string;
}

export interface CodingSessionOptions {
  project: Pick<MastraProject, 'createSandbox' | 'sandboxes'>;
  /** The environment new coding sandboxes are created in. */
  environmentId: string;
  gateway: CodingGateway;
  /** The `mastracode` version installed when the sandbox has none. Defaults to `latest`. */
  runnerVersion?: string;
  /** How often runs are read. Defaults to the bridge's interval. */
  pollMs?: number;
  /**
   * Where the sandbox's id is kept between sessions. A session reconnects to the saved sandbox, so
   * its install and clones carry over, and saves the id of any sandbox it creates. Without a store
   * each session creates its own.
   */
  sandboxStore?: {
    load(): Promise<string | undefined> | string | undefined;
    save(sandboxId: string): Promise<void> | void;
  };
}

/** A sandbox ready to code in. */
export interface CodingSandbox {
  sandboxId: string;
  home: string;
  runner: {
    version: string;
    /** Whether the runner asks before each tool (`--approvals-file`); older releases can't. */
    approvals: boolean;
    /** Whether this call installed it. */
    installed: boolean;
  };
}

export type CodingRepo =
  | { status: 'ready'; path: string; head: string; cloned: boolean }
  | {
      status: 'unavailable';
      /** `invalid`: refused before contacting anything. `auth`: the host wanted credentials it didn't get. */
      reason: 'invalid' | 'auth' | 'not_found' | 'failed';
      message: string;
    };

export class CodingSetupError extends Error {
  constructor(
    readonly code: 'runner_install_failed' | 'approvals_unsupported' | 'run_active' | 'sandbox_failed',
    message: string,
  ) {
    super(message);
    this.name = 'CodingSetupError';
  }
}

const PREFIX = '.mastra-workstation';
const INSTALL_TIMEOUT_SECONDS = 600;
const GIT_TIMEOUT_SECONDS = 300;

const PROVISION = `prefix="$HOME/${PREFIX}"
bin="$prefix/bin/mastracode"
if [ ! -x "$bin" ]; then
  npm install -g --prefix "$prefix" "mastracode@$RUNNER_VERSION" >&2 || exit 3
  echo installed=1
fi
printf 'home=%s\\n' "$HOME"
printf 'version=%s\\n' "$("$bin" --version 2>/dev/null | tail -n 1)"
if "$bin" --help 2>/dev/null | grep -q -- '--approvals-file'; then echo approvals=1; else echo approvals=0; fi`;

// The token reaches git only through the helper reading $GIT_TOKEN: never in argv, the remote URL,
// or .git/config (`-c` applies to this invocation only).
const PREPARE_REPO = `export GIT_TERMINAL_PROMPT=0
dest="$HOME/workspace/$REPO_NAME"
if [ -n "\${GIT_TOKEN:-}" ]; then
  set -- -c credential.helper= -c 'credential.helper=!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$GIT_TOKEN"; }; f'
else
  set -- -c credential.helper=
fi
if [ -d "$dest/.git" ]; then
  [ "$(git -C "$dest" remote get-url origin)" = "$REPO_URL" ] || { echo "$dest already holds a different repository" >&2; exit 5; }
  git "$@" -C "$dest" fetch --quiet origin || exit 4
  echo cloned=0
else
  mkdir -p "$HOME/workspace" && git "$@" clone --quiet -- "$REPO_URL" "$dest" || exit 4
  echo cloned=1
fi
printf 'path=%s\\nhead=%s\\n' "$dest" "$(git -C "$dest" rev-parse HEAD)"`;

// Live runs this session doesn't own (left by an earlier session, or another Workstation on the same
// sandbox) are reported, or stopped with STOP=1. Only a run stopped here loses its directory: any other
// may still be launching or have output its owner hasn't read, and the owner removes it.
const SWEEP = `${RUNNING}
for dir in "$RUN_ROOT"/*/; do
  [ -d "$dir" ] || continue
  pid=$(cat "$dir/pid" 2>/dev/null)
  [ -n "$pid" ] && running "$pid" g "$dir" || continue
  if [ "$STOP" = 1 ] && [ "$(${stopGroup('"$pid"', '"$dir"')} | tail -n 1)" = gone ]; then
    echo "stopped=$pid"
    rm -rf -- "$dir"
  else
    echo "live=$pid"
  fi
done`;

function fields(stdout: string): Record<string, string> {
  return Object.fromEntries(
    stdout
      .split('\n')
      .map(line => /^(\w+)=(.*)$/.exec(line))
      .filter((match): match is RegExpExecArray => match !== null)
      .map(match => [match[1]!, match[2]!]),
  );
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Coding sessions for one project: one sandbox, created on first use (or reconnected to through
 * `sandboxStore`) and reused, with Mastra Code installed in it. Credentials reach the sandbox only as environment for the
 * command that needs them; nothing writes them to the sandbox's filesystem, and each run's
 * directory is removed once the run ends.
 */
export class CodingSession {
  #sandbox?: CodingSandbox;
  #ensuring?: Promise<CodingSandbox>;
  /** Claimed before a start's first await, so two starts can't both launch. */
  #starting = false;
  #active?: CodingRun;

  constructor(private readonly options: CodingSessionOptions) {}

  /** The sandbox this session codes in, once it has one. */
  get sandbox(): CodingSandbox | undefined {
    return this.#sandbox;
  }

  /** The run in progress, if any. */
  get activeRun(): CodingRun | undefined {
    return this.#active;
  }

  /** Creates the coding sandbox, or reuses this session's, and makes sure Mastra Code is installed. */
  ensure(): Promise<CodingSandbox> {
    this.#ensuring ??= this.#ensure().finally(() => {
      this.#ensuring = undefined;
    });
    return this.#ensuring;
  }

  async #ensure(): Promise<CodingSandbox> {
    if (this.#sandbox) {
      try {
        return await this.#provision(this.#sandbox.sandboxId);
      } catch (error) {
        const status = statusOf(error);
        if (status !== 404 && status !== 410) throw error;
        this.#sandbox = undefined;
      }
    }
    let sandboxId: string | undefined;
    try {
      // No logical id: that's a checkpoint-recovery key, and a shared one would seed this sandbox
      // with another's files. A saved sandbox is reconnected to by its id instead; one that's gone
      // is replaced.
      const saved = await this.options.sandboxStore?.load();
      const sandbox = await this.options.project.createSandbox({
        environmentId: this.options.environmentId,
        ...(saved ? { sandboxId: saved, reattach: 'best-effort' as const } : {}),
      });
      sandboxId = sandbox.sandboxId;
      if (sandboxId && sandboxId !== saved) await this.options.sandboxStore?.save(sandboxId);
    } catch (error) {
      throw new CodingSetupError(
        'sandbox_failed',
        `Couldn't create a coding sandbox: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!sandboxId) throw new CodingSetupError('sandbox_failed', "The Platform didn't return the new sandbox's id.");
    return this.#provision(sandboxId);
  }

  async #provision(sandboxId: string): Promise<CodingSandbox> {
    const result = await this.#exec(sandboxId)(PROVISION, {
      env: { RUNNER_VERSION: this.options.runnerVersion ?? 'latest' },
      timeoutSeconds: INSTALL_TIMEOUT_SECONDS,
    });
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim().split('\n').slice(-3).join('\n');
      throw new CodingSetupError(
        'runner_install_failed',
        `Couldn't install Mastra Code in sandbox ${sandboxId}${detail ? `:\n${detail}` : '.'}`,
      );
    }
    const out = fields(result.stdout);
    this.#sandbox = {
      sandboxId,
      home: out.home ?? '',
      runner: { version: out.version || 'unknown', approvals: out.approvals === '1', installed: out.installed === '1' },
    };
    return this.#sandbox;
  }

  /**
   * Clones `url` into the sandbox's `~/workspace`, or fetches it when this sandbox already has it
   * (leaving the working tree alone). A repository that can't be reached is a state to show, not an
   * error: the result says why.
   */
  async prepareRepo({ url, gitToken }: { url: string; gitToken?: string }): Promise<CodingRepo> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { status: 'unavailable', reason: 'invalid', message: `${url} isn't a repository URL.` };
    }
    if (parsed.username || parsed.password)
      return {
        status: 'unavailable',
        reason: 'invalid',
        message: 'Pass the token separately; credentials in the repository URL would be stored in the clone.',
      };
    const plainHttp = parsed.protocol === 'http:' && LOOPBACK.has(parsed.hostname);
    if (parsed.protocol !== 'https:' && !plainHttp)
      return { status: 'unavailable', reason: 'invalid', message: 'Repositories are cloned over HTTPS.' };
    const name = (parsed.pathname.split('/').filter(Boolean).at(-1) ?? '')
      .replace(/\.git$/, '')
      .replace(/[^\w.-]/g, '');
    const { sandboxId } = await this.ensure();
    const result = await this.#exec(sandboxId)(PREPARE_REPO, {
      // A name of only dots would point the clone at the workspace or its parent.
      env: {
        REPO_URL: url,
        REPO_NAME: /^\.*$/.test(name) ? 'repo' : name,
        ...(gitToken ? { GIT_TOKEN: gitToken } : {}),
      },
      timeoutSeconds: GIT_TIMEOUT_SECONDS,
    });
    const out = fields(result.stdout);
    if (result.exitCode === 0 && out.path && out.head)
      return { status: 'ready', path: out.path, head: out.head, cloned: out.cloned === '1' };
    const stderr = gitToken ? result.stderr.replaceAll(gitToken, '[redacted]') : result.stderr;
    const message = stderr.trim().split('\n').slice(-2).join('\n') || `git exited with ${result.exitCode}`;
    const reason = /authentication failed|could not read username|terminal prompts disabled|\b40[13]\b/i.test(stderr)
      ? 'auth'
      : /not found|does not exist|\b404\b/i.test(stderr)
        ? 'not_found'
        : 'failed';
    return { status: 'unavailable', reason, message };
  }

  /**
   * Starts Mastra Code on `prompt` in `cwd`. Unless `autonomous`, every tool waits for
   * `respondApproval`; a runner too old to ask fails with `approvals_unsupported` rather than
   * running unasked. One run at a time.
   */
  async start({
    prompt,
    cwd,
    autonomous = false,
    gitToken,
  }: {
    prompt: string;
    cwd: string;
    autonomous?: boolean;
    gitToken?: string;
  }): Promise<CodingRun> {
    if (this.#active || this.#starting)
      throw new CodingSetupError('run_active', 'A coding run is already in progress. Stop it first.');
    this.#starting = true;
    try {
      return await this.#start({ prompt, cwd, autonomous, gitToken });
    } finally {
      this.#starting = false;
    }
  }

  async #start({
    prompt,
    cwd,
    autonomous,
    gitToken,
  }: {
    prompt: string;
    cwd: string;
    autonomous: boolean;
    gitToken?: string;
  }): Promise<CodingRun> {
    const sandbox = await this.ensure();
    if (!autonomous && !sandbox.runner.approvals)
      throw new CodingSetupError(
        'approvals_unsupported',
        `Mastra Code ${sandbox.runner.version} in this sandbox can't ask before each tool. ` +
          'Run it autonomously instead: it approves every tool, inside the sandbox only.',
      );
    const exec = this.#exec(sandbox.sandboxId);
    const runRoot = `${sandbox.home}/${PREFIX}/runs`;
    const { live } = await this.#sweep(exec, runRoot, false);
    if (live.length)
      throw new CodingSetupError(
        'run_active',
        `Mastra Code from an earlier session, or another Workstation, is still running in this sandbox ` +
          `(process ${live.join(', ')}). Stop it first, or wait for it to finish.`,
      );
    const { gateway } = this.options;
    const run = await startCodingRun({
      exec,
      prompt,
      cwd,
      runner: `"$HOME/${PREFIX}/bin/mastracode"`,
      runnerArgs: ['--model', `mastra/${gateway.model}`],
      env: { MASTRA_GATEWAY_URL: gateway.url, MASTRA_GATEWAY_VERSION: 'v2' },
      credentials: { MASTRA_GATEWAY_API_KEY: gateway.apiKey, ...(gitToken ? { GIT_TOKEN: gitToken } : {}) },
      autonomous,
      runRoot,
      ...(this.options.pollMs ? { pollMs: this.options.pollMs } : {}),
    });
    const ended = run.ended.then(async event => {
      if (event.reason === 'sandbox_lost') this.#sandbox = undefined;
      else await this.#removeRunDir(exec, `${runRoot}/${run.runId}`);
      if (this.#active === session) this.#active = undefined;
      return event;
    });
    const session: CodingRun = {
      runId: run.runId,
      respondApproval: (toolCallId, approved) => run.respondApproval(toolCallId, approved),
      abort: async () => {
        await run.abort();
        await ended;
      },
      detach: () => run.detach(),
      ended,
      [Symbol.asyncIterator]: (): AsyncIterator<CodingEvent> => run[Symbol.asyncIterator](),
    };
    this.#active = session;
    return session;
  }

  /** Stops the run in progress, if any. */
  async stop(): Promise<void> {
    await this.#active?.abort();
  }

  /**
   * Stops runs this session doesn't follow but the sandbox still runs: left by an earlier session,
   * or another Workstation's. Says which processes stopped and which are still running.
   */
  async stopLeftovers(): Promise<{ stopped: number[]; live: number[] }> {
    if (!this.#sandbox) return { stopped: [], live: [] };
    const exec = this.#exec(this.#sandbox.sandboxId);
    return this.#sweep(exec, `${this.#sandbox.home}/${PREFIX}/runs`, true);
  }

  async #sweep(exec: CodingExec, runRoot: string, stop: boolean): Promise<{ stopped: number[]; live: number[] }> {
    const result = await exec(SWEEP, {
      env: { RUN_ROOT: runRoot, STOP: stop ? '1' : '0' },
      timeoutSeconds: STEP_TIMEOUT_SECONDS * 2,
    });
    const pids = (key: string) =>
      [...result.stdout.matchAll(new RegExp(`^${key}=(\\d+)$`, 'gm'))].map(match => Number(match[1]));
    return { stopped: pids('stopped'), live: pids('live') };
  }

  /** What the agent printed can hold credentials it was given; the run's directory goes with the run. */
  async #removeRunDir(exec: CodingExec, dir: string) {
    try {
      await exec(`rm -rf -- ${shellQuote(dir)}`, { timeoutSeconds: STEP_TIMEOUT_SECONDS });
    } catch {
      // The run already ended; a sandbox that can't be reached now has nothing more to clean.
    }
  }

  #exec(sandboxId: string): CodingExec {
    return async (command, options = {}) => {
      const { exitCode, stdout, stderr } = await this.options.project.sandboxes.exec(sandboxId, command, options);
      return { exitCode, stdout, stderr };
    };
  }
}
