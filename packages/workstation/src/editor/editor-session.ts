import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { shellQuote, STEP_TIMEOUT_SECONDS } from './exec.js';
import type { SandboxExec, SandboxExecResult } from './exec.js';
import { NVIM_PROFILE, PROFILE_OSC, profilePath } from './profile.js';
import { TerminalPane } from './terminal-pane.js';
import type { PtySpawn } from './terminal-pane.js';
import {
  INSTALL_USER_CONFIG,
  packNvimConfig,
  USER_CONFIG_APPNAME,
  USER_CONFIG_HOOK,
  USER_CONFIG_STATE,
} from './user-config.js';

/** A Vim string literal for any text. */
const vimString = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** A Neovim release for Linux, and the SHA-256 of each archive the editor may install from it. */
export interface NvimRelease {
  version: string;
  sha256: { x86_64: string; arm64: string };
}

/**
 * The release installed in a sandbox that has no Neovim. The digests are the `digest` GitHub's release API
 * publishes for each asset (`GET /repos/neovim/neovim/releases/tags/<version>`); take a new pin from there.
 */
export const NVIM_RELEASE: NvimRelease = {
  version: 'v0.13.0',
  sha256: {
    x86_64: 'c5729f72f4e1928b5a986237f6b9e0751471724734389c3d6110dab857a805a0',
    arm64: '2b7008f7f7dbf794b5d9e9a21422d629b4e46df98954b67eca1e0700c21f98b8',
  },
};

export interface EditorConnectRequest {
  sandboxId: string;
  /** The command to run in the sandbox, through the sandbox user's shell. */
  command: string;
  /** False for a run that carries data on stdin rather than a terminal session; true by default. */
  tty?: boolean;
  signal?: AbortSignal;
}

/** A process to run under the pane's PTY that ends up running `command` in the sandbox. */
export interface EditorLaunch {
  file: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Why the connection failed, when the process itself can only say it ended. */
  readonly failure?: string | undefined;
  close(): void;
}

/** Reaches the sandbox; `ssh` over a lease by default, replaceable for tests and other transports. */
export type EditorConnect = (request: EditorConnectRequest) => Promise<EditorLaunch>;

const INSTALL_TIMEOUT_SECONDS = 300;
const DIFF_FILES = 20;
const REMOTE_READY_MS = 10_000;

// The image's Neovim when it has one; otherwise an official release under ~/.mastra-workstation, one
// directory per version so a new pin reaches sandboxes that have an older install. Checked against its
// pinned digest (an empty pin never matches) and staged beside it, then moved in whole so an
// interrupted or tampered download never looks installed.
// Neovim and each `nvim --server` call create the log directory on start; in a fresh home they race, and
// a loser either leaves the editor on a "Press ENTER" prompt or writes nvim.log into its working
// directory. Made here, before any of them runs, it's never contended. This runs over exec, so it relies
// on exec and the SSH login being the same user with the same home, as driving Neovim over exec does.
export const INSTALL_NVIM = `mkdir -p "\${XDG_STATE_HOME:-$HOME/.local/state}/nvim/logs" 2>/dev/null
if command -v nvim >/dev/null 2>&1; then printf 'nvim=%s\\n' "$(command -v nvim)"; exit 0; fi
dir="$HOME/.mastra-workstation/nvim-$NVIM_VERSION"
if [ ! -x "$dir/bin/nvim" ]; then
  case "$(uname -m)" in
    x86_64|amd64) arch=x86_64; want="$NVIM_SHA256_X86_64" ;;
    aarch64|arm64) arch=arm64; want="$NVIM_SHA256_ARM64" ;;
    *) echo "No Neovim release for $(uname -m)" >&2; exit 3 ;;
  esac
  url="https://github.com/neovim/neovim/releases/download/$NVIM_VERSION/nvim-linux-$arch.tar.gz"
  stage="$dir.partial"
  rm -rf "$stage" "$stage.tar.gz" && mkdir -p "$stage" || exit 4
  if [ "$NVIM_ARCHIVE_STDIN" = 1 ]; then
    cat > "$stage.tar.gz" || { rm -rf "$stage" "$stage.tar.gz"; exit 4; }
  elif ! curl -fsSL -o "$stage.tar.gz" "$url"; then
    rm -rf "$stage" "$stage.tar.gz"; echo "Couldn't download $url" >&2; printf 'arch=%s\\n' "$arch"; exit 5
  fi
  if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$stage.tar.gz"); else got=$(shasum -a 256 "$stage.tar.gz"); fi
  got=\${got%% *}
  if [ -z "$want" ] || [ "$got" != "$want" ]; then
    rm -rf "$stage" "$stage.tar.gz"; echo "$url has SHA-256 $got, not the pinned $want" >&2; exit 4
  fi
  tar -xzf "$stage.tar.gz" -C "$stage" --strip-components=1 || { rm -rf "$stage" "$stage.tar.gz"; exit 4; }
  rm -f "$stage.tar.gz"
  rm -rf "$dir" && mv "$stage" "$dir" || exit 4
  echo installed=1
fi
printf 'nvim=%s\\n' "$dir/bin/nvim"`;

// The Workstation's profile (or the hook for a config of the user's own), written once per version beside the
// install and moved in whole.
const INSTALL_FILE = `f="$HOME/$FILE_PATH"
if [ ! -f "$f" ]; then
  mkdir -p "$(dirname "$f")" && printf '%s' "$CONTENT" > "$f.partial" && mv "$f.partial" "$f" || exit 4
fi
printf 'file=%s\\n' "$f"`;

/** Lines of a file the user asked the agent about, from the editor's `Ask`. */
export interface EditorAsk {
  /** Absolute path in the sandbox; undefined for a buffer with no file. */
  path?: string;
  cwd: string;
  startLine: number;
  endLine: number;
  filetype: string;
  text: string;
  /** The selection was longer than the profile sends. */
  truncated?: boolean;
}

/** An `ask` message from the profile, or undefined when the data isn't one. */
export function parseAsk(data: string): EditorAsk | undefined {
  const [kind, encoded] = data.split(';', 2);
  if (kind !== 'ask' || !encoded) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
  if (!value || typeof value !== 'object') return undefined;
  const ask = value as Record<string, unknown>;
  const line = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n > 0;
  if (!line(ask.startLine) || !line(ask.endLine) || typeof ask.text !== 'string' || typeof ask.cwd !== 'string')
    return undefined;
  return {
    ...(typeof ask.path === 'string' ? { path: ask.path } : {}),
    cwd: ask.cwd,
    startLine: ask.startLine as number,
    endLine: ask.endLine as number,
    filetype: typeof ask.filetype === 'string' ? ask.filetype : '',
    text: ask.text,
    ...(ask.truncated === true ? { truncated: true } : {}),
  };
}

/**
 * The prompt an `ask` leaves for the user to finish: the lines in a code fence, named by file and
 * `where` they are ("the project's sandbox"), and the notice that says so.
 */
export function askPrompt(ask: EditorAsk, where: string): { prompt: string; notice: string } {
  const file = ask.path ? relative(ask.cwd, ask.path) || ask.path : 'an unsaved buffer';
  const lines = ask.startLine === ask.endLine ? `line ${ask.startLine}` : `lines ${ask.startLine}-${ask.endLine}`;
  const fence = '`'.repeat(Math.max(3, ...[...ask.text.matchAll(/`+/g)].map(run => run[0].length + 1)));
  const prompt = [
    `About ${file}, ${lines}, in ${where}${ask.path ? ` (${ask.path})` : ''}:`,
    '',
    `${fence}${ask.filetype}`,
    ask.text,
    fence,
    ...(ask.truncated ? ['(The selection was longer; this is its start.)'] : []),
    '',
    '',
  ].join('\n');
  return { prompt, notice: `✦ ${lines} of ${basename(file)} are in the prompt; add your question` };
}

async function installFile(exec: SandboxExec, path: string, content: string): Promise<string> {
  const result = await exec(INSTALL_FILE, {
    env: { CONTENT: content, FILE_PATH: path },
    timeoutSeconds: STEP_TIMEOUT_SECONDS,
  });
  const written = /^file=(.+)$/m.exec(result.stdout)?.[1];
  if (result.exitCode !== 0 || !written) {
    throw new Error(`Couldn't write the editor's profile: ${result.stderr.trim() || `exit ${result.exitCode}`}`);
  }
  return written;
}

/**
 * Brings a config on this machine into the sandbox, unless it's already there unchanged, with the hook that runs
 * ahead of it. Returns the hook and the config home it went under, for `XDG_CONFIG_HOME`.
 */
async function installUserConfig(
  exec: SandboxExec,
  pipe: (command: string, stdin: Buffer) => Promise<SandboxExecResult>,
  dir: string,
): Promise<{ hook: string; base: string }> {
  const [packed, hook, state] = await Promise.all([
    packNvimConfig(dir),
    installFile(exec, hookPath(), USER_CONFIG_HOOK),
    exec(USER_CONFIG_STATE, { timeoutSeconds: STEP_TIMEOUT_SECONDS }),
  ]);
  const base = /^base=(.+)$/m.exec(state.stdout)?.[1];
  if (state.exitCode === 0 && base && /^digest=(.*)$/m.exec(state.stdout)?.[1] === packed.digest) return { hook, base };
  const result = await pipe(INSTALL_USER_CONFIG(packed.digest), packed.archive);
  const written = /^base=(.+)$/m.exec(result.stdout)?.[1];
  if (result.exitCode !== 0 || !written) {
    throw new Error(
      `Couldn't copy your Neovim config into the sandbox: ${result.stderr.trim() || `exit ${result.exitCode}`}`,
    );
  }
  return { hook, base: written };
}

/** Where the hook lives in the sandbox: one file per version, as for the profile. */
function hookPath(): string {
  const digest = createHash('sha256').update(USER_CONFIG_HOOK).digest('hex').slice(0, 12);
  return `.mastra-workstation/nvim-hook-${digest}.lua`;
}

// What changed under $DIR since HEAD, tracked or new, each with HEAD's copy (empty for a new file)
// under $OUT/<n>/ with the file's own name, so the base side gets the same syntax. Names are read
// unquoted so non-ASCII ones survive.
const DIFF = `cd "$DIR" 2>/dev/null || exit 3
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 4
rm -rf "$OUT" && mkdir -p "$OUT" || exit 5
n=0
{ git -c core.quotePath=false diff --name-only --relative HEAD; git -c core.quotePath=false ls-files --others --exclude-standard; } | sort -u | while IFS= read -r file; do
  n=$((n + 1))
  if [ "$n" -le "$LIMIT" ]; then
    mkdir -p "$OUT/$n"
    base="$OUT/$n/$(basename "$file")"
    git show "HEAD:./$file" > "$base" 2>/dev/null || : > "$base"
    printf 'file=%s/%s\\tbase=%s\\n' "$PWD" "$file" "$base"
  fi
  echo "count=$n"
done`;

export interface EditorSessionOptions {
  sandboxId: string;
  /** Where Neovim starts; the sandbox user's home when it's gone. */
  cwd: string;
  exec: SandboxExec;
  connect: EditorConnect;
  /** Starts the local `ssh` (or a stand-in) under a PTY; see `loadPty()`. */
  spawn: PtySpawn;
  cols: number;
  rows: number;
  /** The release to install in a sandbox without Neovim; `NVIM_RELEASE` by default. */
  nvim?: NvimRelease;
  /** Fetches the release here for a sandbox that can't download it; from GitHub by default. */
  nvimArchive?: NvimArchive;
  /** Which of the profile's palettes to paint with; dark by default. */
  theme?: 'dark' | 'light';
  /**
   * A Neovim config directory on this machine to run in place of the Workstation's profile. It's copied into the
   * sandbox (again whenever it changes) and runs under `NVIM_APPNAME=mastra-workstation-nvim`, with a hook ahead of
   * it for asking the agent.
   */
  config?: string;
  /** What opening is doing, for a status line (an install takes a while). */
  onStep?: (step: string) => void;
  signal?: AbortSignal;
}

const RELEASE_VERSION = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** Throws unless `release` names a release tag and a SHA-256 digest for each archive. */
export function checkNvimRelease(release: NvimRelease): void {
  if (!RELEASE_VERSION.test(release.version)) {
    throw new Error(`editor.nvim.version ${JSON.stringify(release.version)} isn't a Neovim release tag.`);
  }
  for (const arch of ['x86_64', 'arm64'] as const) {
    if (!SHA256.test(release.sha256[arch] ?? '')) {
      throw new Error(`editor.nvim.sha256.${arch} isn't a SHA-256 hex digest.`);
    }
  }
}

/** Runs `command` in a sandbox with `stdin` as its input, for data too big to put in an exec. */
export type SandboxPipe = (command: string, stdin: Buffer) => Promise<SandboxExecResult>;

/** The release's archive for a Linux arch, fetched on this machine. */
export type NvimArchive = (release: NvimRelease, arch: 'x86_64' | 'arm64') => Promise<Buffer>;

/** Where a release's archive for `arch` is published. */
export const nvimArchiveUrl = (release: NvimRelease, arch: 'x86_64' | 'arm64') =>
  `https://github.com/neovim/neovim/releases/download/${release.version}/nvim-linux-${arch}.tar.gz`;

/** Downloads the archive here, kept under `~/.cache` once it matches its pin. */
export const downloadNvimArchive: NvimArchive = async (release, arch) => {
  const cached = join(homedir(), '.cache', 'mastra-workstation', `nvim-${release.version}-linux-${arch}.tar.gz`);
  const saved = await readFile(cached).catch(() => undefined);
  if (saved && sha256(saved) === release.sha256[arch]) return saved;
  const url = nvimArchiveUrl(release, arch);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Couldn't download ${url}: ${response.status}`);
  const archive = Buffer.from(await response.arrayBuffer());
  if (sha256(archive) === release.sha256[arch]) {
    await mkdir(dirname(cached), { recursive: true });
    await writeFile(cached, archive).catch(() => undefined);
  }
  return archive;
};

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

/**
 * The sandbox's Neovim, installing `release` when it has none; returns the binary's path. A sandbox that
 * can't download the release (agent sandboxes don't reach GitHub) gets the archive from `carry`, fetched
 * on this machine and checked against the pin on both sides.
 */
export async function installNvim(
  exec: SandboxExec,
  sandboxId: string,
  release: NvimRelease,
  carry?: { pipe: SandboxPipe; archive: NvimArchive },
): Promise<string> {
  checkNvimRelease(release);
  const env = {
    NVIM_VERSION: release.version,
    NVIM_SHA256_X86_64: release.sha256.x86_64,
    NVIM_SHA256_ARM64: release.sha256.arm64,
  };
  let installed = await exec(INSTALL_NVIM, { env, timeoutSeconds: INSTALL_TIMEOUT_SECONDS });
  const arch = /^arch=(x86_64|arm64)$/m.exec(installed.stdout)?.[1] as 'x86_64' | 'arm64' | undefined;
  if (installed.exitCode === 5 && arch && carry) {
    const archive = await carry.archive(release, arch);
    const got = sha256(archive);
    if (got !== release.sha256[arch]) {
      throw new Error(`${nvimArchiveUrl(release, arch)} has SHA-256 ${got}, not the pinned ${release.sha256[arch]}`);
    }
    // The pin is checked above, so the values are safe to set in the command.
    const assign = Object.entries({ ...env, NVIM_ARCHIVE_STDIN: '1' })
      .map(([name, value]) => `${name}=${shellQuote(value)}`)
      .join(' ');
    installed = await carry.pipe(`${assign} sh -c ${shellQuote(INSTALL_NVIM)}`, archive);
  }
  const nvim = /^nvim=(.+)$/m.exec(installed.stdout)?.[1];
  if (installed.exitCode !== 0 || !nvim) {
    const detail = installed.stderr.trim().split('\n').slice(-2).join('\n');
    throw new Error(`Couldn't install Neovim in sandbox ${sandboxId}${detail ? `: ${detail}` : '.'}`);
  }
  return nvim;
}

/** Runs `command` over `connect` without a terminal, writing `stdin` to it. */
async function pipeTo(
  connect: EditorConnect,
  sandboxId: string,
  command: string,
  stdin: Buffer,
  signal?: AbortSignal,
): Promise<SandboxExecResult> {
  const launch = await connect({ sandboxId, command, tty: false, ...(signal ? { signal } : {}) });
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(launch.file, launch.args, {
        cwd: launch.cwd,
        env: { ...process.env, ...launch.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: INSTALL_TIMEOUT_SECONDS * 1000,
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout.on('data', chunk => stdout.push(chunk));
      child.stderr.on('data', chunk => stderr.push(chunk));
      // The far end may exit before reading it all; its exit code says what happened.
      child.stdin.on('error', () => undefined);
      child.stdin.end(stdin);
      child.on('error', reject);
      child.on('close', code => {
        const err = Buffer.concat(stderr).toString('utf8');
        resolve({
          exitCode: code,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: launch.failure && code !== 0 ? `${err}${launch.failure}` : err,
        });
      });
    });
  } finally {
    launch.close();
  }
}

export type EditorDiff =
  | { status: 'opened'; files: number; shown: number }
  | { status: 'clean' }
  | { status: 'unavailable'; message: string };

/**
 * Neovim in the sandbox, in a terminal pane. Started with `--listen`, so the Workstation drives it
 * through `nvim --server` over sandbox exec: opening files and diffs without typing into the buffer.
 */
export class EditorSession {
  readonly #launch: EditorLaunch;
  readonly #exec: SandboxExec;
  readonly #nvim: string;
  readonly #socket: string;
  #ready?: Promise<void>;

  private constructor(
    readonly sandboxId: string,
    readonly cwd: string,
    readonly pane: TerminalPane,
    launch: EditorLaunch,
    exec: SandboxExec,
    nvim: string,
    socket: string,
  ) {
    this.#launch = launch;
    this.#exec = exec;
    this.#nvim = nvim;
    this.#socket = socket;
  }

  static async open(options: EditorSessionOptions): Promise<EditorSession> {
    options.onStep?.('Checking for Neovim in the coding sandbox…');
    const pipe = (command: string, stdin: Buffer) =>
      pipeTo(options.connect, options.sandboxId, command, stdin, options.signal);
    const [nvim, startup] = await Promise.all([
      installNvim(options.exec, options.sandboxId, options.nvim ?? NVIM_RELEASE, {
        archive: async (release, arch) => {
          options.onStep?.(`Bringing Neovim ${release.version} in from this machine…`);
          return (options.nvimArchive ?? downloadNvimArchive)(release, arch);
        },
        pipe,
      }),
      // A config of the user's own runs as Neovim would run it, under its own name, with the hook ahead of it.
      options.config
        ? installUserConfig(options.exec, pipe, options.config).then(({ hook, base }) => ({
            env: ` NVIM_APPNAME=${USER_CONFIG_APPNAME} XDG_CONFIG_HOME=${shellQuote(base)} MASTRA_WORKSTATION_HOOK=${shellQuote(hook)}`,
            args: `--cmd ${shellQuote('lua dofile(vim.env.MASTRA_WORKSTATION_HOOK)')}`,
          }))
        : installFile(options.exec, profilePath(), NVIM_PROFILE).then(profile => ({
            env: '',
            args: `-u ${shellQuote(profile)}`,
          })),
    ]);
    options.onStep?.('Connecting over SSH…');
    const socket = `/tmp/mastra-editor-${randomUUID().slice(0, 8)}.sock`;
    const command = `cd ${shellQuote(options.cwd)} 2>/dev/null || cd; exec env MASTRA_WORKSTATION_THEME=${options.theme ?? 'dark'}${startup.env} ${shellQuote(nvim)} ${startup.args} --listen ${shellQuote(socket)}`;
    const launch = await options.connect({ sandboxId: options.sandboxId, command, signal: options.signal });
    let pane: TerminalPane;
    try {
      pane = new TerminalPane({
        spawn: options.spawn,
        file: launch.file,
        args: launch.args,
        cwd: launch.cwd,
        env: launch.env,
        cols: options.cols,
        rows: options.rows,
      });
    } catch (error) {
      launch.close();
      throw error;
    }
    pane.exited.then(() => launch.close());
    return new EditorSession(options.sandboxId, options.cwd, pane, launch, options.exec, nvim, socket);
  }

  /** Why the connection ended, when the transport knows more than the exit code. */
  get failure(): string | undefined {
    return this.#launch.failure;
  }

  /** Evaluates `expression` in the running Neovim and returns the result. */
  async remote(expression: string): Promise<string> {
    await (this.#ready ??= this.#waitReady().catch(error => {
      this.#ready = undefined;
      throw error;
    }));
    const result = await this.#send(expression);
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `nvim --server exited with ${result.exitCode}`);
    return result.stdout;
  }

  /** Opens a tab per file changed under `dir` since HEAD, each diffed against HEAD's copy. */
  async diff(dir: string): Promise<EditorDiff> {
    const result = await this.#exec(DIFF, {
      env: { DIR: dir, OUT: `${this.#socket}.diff`, LIMIT: String(DIFF_FILES) },
      timeoutSeconds: STEP_TIMEOUT_SECONDS,
    });
    if (result.exitCode === 3)
      return { status: 'unavailable', message: `Nothing to diff: ${dir} no longer exists in the sandbox.` };
    if (result.exitCode === 4)
      return { status: 'unavailable', message: `No base to diff against: ${dir} isn't a git repository.` };
    if (result.exitCode !== 0)
      return { status: 'unavailable', message: result.stderr.trim() || `The diff exited with ${result.exitCode}.` };
    const pairs = [...result.stdout.matchAll(/^file=(.*)\tbase=(.*)$/gm)].map(match => ({
      file: match[1]!,
      base: match[2]!,
    }));
    if (!pairs.length) return { status: 'clean' };
    const commands = pairs.flatMap(({ file, base }) => [
      `'tabedit ' . fnameescape(${vimString(file)})`,
      `'diffthis'`,
      `'leftabove vertical diffsplit ' . fnameescape(${vimString(base)})`,
      `'setlocal nomodifiable readonly'`,
      `'wincmd p'`,
    ]);
    await this.remote(`execute([${commands.join(', ')}])`);
    const counts = [...result.stdout.matchAll(/^count=(\d+)$/gm)];
    return { status: 'opened', files: Number(counts.at(-1)?.[1] ?? pairs.length), shown: pairs.length };
  }

  /** Called with each selection the user asks the agent about; returns an unsubscribe function. */
  onAsk(listener: (ask: EditorAsk) => void): () => void {
    return this.pane.onOsc(PROFILE_OSC, data => {
      const ask = parseAsk(data);
      if (ask) listener(ask);
    });
  }

  /** Ends Neovim and the connection. */
  dispose(): void {
    this.pane.dispose();
    this.#launch.close();
  }

  #send(expression: string) {
    return this.#exec(`"$NVIM" --server "$SOCKET" --remote-expr "$EXPRESSION"`, {
      env: { NVIM: this.#nvim, SOCKET: this.#socket, EXPRESSION: expression },
      timeoutSeconds: STEP_TIMEOUT_SECONDS,
    });
  }

  async #waitReady(): Promise<void> {
    const deadline = Date.now() + REMOTE_READY_MS;
    for (;;) {
      if (this.pane.exit) throw new Error('Neovim has exited.');
      const result = await this.#send('1');
      if (result.exitCode === 0) return;
      if (Date.now() > deadline) throw new Error("Neovim isn't answering on its socket.");
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
}
