import { randomUUID } from 'node:crypto';
import { shellQuote, STEP_TIMEOUT_SECONDS } from './exec.js';
import type { SandboxExec } from './exec.js';
import { TerminalPane } from './terminal-pane.js';
import type { PtySpawn } from './terminal-pane.js';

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
  if ! curl -fsSL -o "$stage.tar.gz" "$url"; then
    rm -rf "$stage" "$stage.tar.gz"; echo "Couldn't download $url" >&2; exit 4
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

/** The sandbox's Neovim, installing `release` when it has none; returns the binary's path. */
export async function installNvim(exec: SandboxExec, sandboxId: string, release: NvimRelease): Promise<string> {
  checkNvimRelease(release);
  const installed = await exec(INSTALL_NVIM, {
    env: {
      NVIM_VERSION: release.version,
      NVIM_SHA256_X86_64: release.sha256.x86_64,
      NVIM_SHA256_ARM64: release.sha256.arm64,
    },
    timeoutSeconds: INSTALL_TIMEOUT_SECONDS,
  });
  const nvim = /^nvim=(.+)$/m.exec(installed.stdout)?.[1];
  if (installed.exitCode !== 0 || !nvim) {
    const detail = installed.stderr.trim().split('\n').slice(-2).join('\n');
    throw new Error(`Couldn't install Neovim in sandbox ${sandboxId}${detail ? `: ${detail}` : '.'}`);
  }
  return nvim;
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
    const nvim = await installNvim(options.exec, options.sandboxId, options.nvim ?? NVIM_RELEASE);
    options.onStep?.('Connecting over SSH…');
    const socket = `/tmp/mastra-editor-${randomUUID().slice(0, 8)}.sock`;
    const command = `cd ${shellQuote(options.cwd)} 2>/dev/null || cd; exec ${shellQuote(nvim)} --listen ${shellQuote(socket)}`;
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
      `'vertical diffsplit ' . fnameescape(${vimString(base)})`,
      `'setlocal nomodifiable readonly'`,
      `'wincmd p'`,
    ]);
    await this.remote(`execute([${commands.join(', ')}])`);
    const counts = [...result.stdout.matchAll(/^count=(\d+)$/gm)];
    return { status: 'opened', files: Number(counts.at(-1)?.[1] ?? pairs.length), shown: pairs.length };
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
