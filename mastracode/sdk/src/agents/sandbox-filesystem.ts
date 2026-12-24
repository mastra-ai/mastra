/**
 * SandboxFilesystem
 *
 * A `WorkspaceFilesystem` that stores files inside a remote `MastraSandbox`
 * (e.g. a Railway VM) rather than on the server host. File operations are
 * implemented by shelling out through the sandbox's `executeCommand`, so the
 * agent's file tools and command tools share one VM and one view of the repo.
 * When the sandbox exposes its own `filesystem`, file operations use it
 * instead, which takes one round trip rather than several commands; grep and
 * walks still run as shell commands.
 *
 * Paths are workspace-relative (`/src/foo.ts`) and resolve under the sandbox
 * working directory (`basePath`). A traversal guard rejects any path that
 * escapes the workdir, mirroring `LocalFilesystem`'s contained mode.
 *
 * Reads/writes use base64 over the wire so binary content survives the shell.
 */

import { posix as posixPath } from 'node:path';
import type {
  CopyOptions,
  FileContent,
  FileEntry,
  FileStat,
  FilesystemGrepMatch,
  FilesystemGrepOptions,
  FilesystemGrepResult,
  FilesystemInfo,
  ListOptions,
  ProviderStatus,
  ReadOptions,
  RemoveOptions,
  WalkEntry,
  WalkOptions,
  WorkspaceFilesystem,
  WriteOptions,
} from '@mastra/core/workspace';
import {
  DirectoryNotFoundError,
  FileExistsError,
  FileNotFoundError,
  getMimeType,
  IsDirectoryError,
  LocalFilesystem,
  NotDirectoryError,
  UnsupportedGrepPatternError,
} from '@mastra/core/workspace';

/**
 * Sentinel exit codes used by guard clauses that run before the real command,
 * so shell failures can be mapped to typed filesystem errors.
 */
const EXIT_NOT_FOUND = 20;
const EXIT_IS_DIRECTORY = 21;
const EXIT_EXISTS = 22;
const EXIT_NOT_DIRECTORY = 23;

/** Minimal command result shape we depend on. */
export interface SandboxCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Minimal sandbox surface the filesystem needs. */
export interface SandboxExec {
  readonly id: string;
  /**
   * The sandbox's own file API, when it has one (`WorkspaceSandbox.filesystem`).
   * File operations go through it instead of shell commands.
   */
  readonly filesystem?: WorkspaceFilesystem;
  executeCommand(
    command: string,
    args?: string[],
    options?: { timeout?: number; maxRetainedBytes?: number },
  ): Promise<SandboxCommandResult>;
}

export interface SandboxFilesystemOptions {
  /** Live sandbox to run commands in. */
  sandbox: SandboxExec;
  /**
   * Absolute path inside the sandbox that is the workspace root — or a lazy
   * resolver for it. The resolver form exists for sandboxes whose workspace
   * root is only knowable once the VM is running (e.g. `$HOME/<repo>` under
   * a provider-chosen home dir): it is awaited on the first file operation
   * (which itself may lazily start the VM) and the result is memoized.
   */
  workdir: string | (() => Promise<string> | string);
  /** Optional stable id; defaults to a sandbox-derived id. */
  id?: string;
  /**
   * Check that symlinks don't lead outside the workdir when using the
   * sandbox's native filesystem. Off by default: native file APIs follow
   * symlinks, and inside a sandbox the agent can read anything with a command
   * anyway. Turn it on when files are served to someone other than the agent.
   *
   * Each path is checked once per instance, so keep such instances
   * short-lived. Without a native filesystem the shell path always checks.
   */
  verifySymlinks?: boolean;
  /**
   * Additional file extensions to treat as text, extending (not replacing) the
   * built-in set. Affects which files tools like `grep` will search. Values are
   * normalized like `LocalFilesystem`'s option, so `'sas'`, `'.sas'` and
   * `'.SAS'` are equivalent.
   */
  textExtensions?: string[];
}

type ContainmentCheck = 'target' | 'dest' | 'parent';

/** Default per-command deadline so a hung sandbox can't block file tools forever. */
const COMMAND_TIMEOUT_MS = 30_000;

/**
 * Explain why a native grep command failed so callers can tell a timeout or
 * broken toolchain apart from a pattern the engine cannot express.
 */
function describeGrepFailure(result: SandboxCommandResult): string {
  if (result.exitCode === 124) return `timed out after ${COMMAND_TIMEOUT_MS / 1000}s`;
  const stderrLine = result.stderr
    .split('\n')
    .map(line => line.trim())
    .find(Boolean);
  const detail = stderrLine ? `: ${stderrLine.length > 200 ? `${stderrLine.slice(0, 200)}…` : stderrLine}` : '';
  return `exit code ${result.exitCode}${detail}`;
}

/** Single-quote a string for safe POSIX shell interpolation. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

interface SearchTools {
  rg: boolean;
  gnuGrep: boolean;
  git: boolean;
  /** `grep -P` works, and so does `git grep -P` when git is present. */
  pcre: boolean;
}

/** One command that reports which search tools the sandbox has, one name per line. */
const SEARCH_TOOLS_PROBE =
  'command -v rg >/dev/null 2>&1 && echo rg; ' +
  "grep --version 2>/dev/null | head -n 1 | grep -q 'GNU grep' && echo gnu-grep; " +
  "printf 'a1\\n' | grep -qP '\\d(?=)' 2>/dev/null && echo grep-pcre; " +
  'if command -v git >/dev/null 2>&1; then echo git; ' +
  // git can be built without PCRE; check it on a throwaway repository.
  'd=$(mktemp -d 2>/dev/null) && { ' +
  "(cd \"$d\" && git init -q && printf 'a1\\n' >f && git grep -q --untracked -P -e '\\d(?=)') >/dev/null 2>&1 && echo git-pcre; " +
  'rm -rf "$d"; }; fi; true';

function isInsideNodeModules(path: string): boolean {
  return path.split('/').includes('node_modules');
}

/** Lines a grep engine printed for one file: matches plus surrounding context. */
interface GrepFileLines {
  matches: FilesystemGrepMatch[];
  linesByNumber: Map<number, string>;
}

function fileLines(files: Map<string, GrepFileLines>, filePath: string): GrepFileLines {
  let state = files.get(filePath);
  if (!state) {
    state = { matches: [], linesByNumber: new Map() };
    files.set(filePath, state);
  }
  return state;
}

/** Turn per-file lines into results relative to `abs`, attaching before/after context. */
function toGrepResults(files: Map<string, GrepFileLines>, abs: string, contextLines: number): FilesystemGrepResult[] {
  const results: FilesystemGrepResult[] = [];
  for (const [filePath, state] of files) {
    if (state.matches.length === 0) continue;
    const rel = posixPath.relative(abs, filePath) || posixPath.basename(filePath);
    const matches = state.matches.map(match => {
      if (contextLines <= 0) return match;
      const before: string[] = [];
      for (let n = match.line - 1; n >= Math.max(1, match.line - contextLines); n--) {
        const text = state.linesByNumber.get(n);
        if (text === undefined) break;
        before.unshift(text);
      }
      const after: string[] = [];
      for (let n = match.line + 1; n <= match.line + contextLines; n++) {
        const text = state.linesByNumber.get(n);
        if (text === undefined) break;
        after.push(text);
      }
      return { ...match, before, after };
    });
    results.push({ path: rel, matches });
  }
  return results;
}

function isFileContentString(content: FileContent): content is string {
  return typeof content === 'string';
}

function toBuffer(content: FileContent): Buffer {
  if (isFileContentString(content)) return Buffer.from(content, 'utf8');
  return Buffer.from(content);
}

export class SandboxFilesystem implements WorkspaceFilesystem {
  readonly id: string;
  readonly name = 'SandboxFilesystem';
  readonly provider = 'sandbox';
  status: ProviderStatus = 'ready';

  private readonly sandbox: SandboxExec;
  private readonly workdirSource: string | (() => Promise<string> | string);
  private resolvedBase?: string;
  private resolvingBase?: Promise<string>;
  private readonly verifySymlinks: boolean;
  /**
   * Classifies file names as text: the built-in extensions plus
   * `textExtensions`, normalized exactly as `LocalFilesystem` does. Only its
   * `isTextFile` is ever called; it never touches a file.
   */
  private readonly textClassifier: LocalFilesystem;
  /** `check:absolutePath` keys that passed while the entry existed. */
  private readonly verified = new Set<string>();

  constructor(options: SandboxFilesystemOptions) {
    this.sandbox = options.sandbox;
    this.workdirSource = options.workdir;
    this.verifySymlinks = options.verifySymlinks ?? false;
    this.textClassifier = new LocalFilesystem({ basePath: '/', textExtensions: options.textExtensions });
    if (typeof options.workdir === 'string') this.resolvedBase = options.workdir;
    // Include the workdir when known: one sandbox can back several
    // filesystems rooted at different checkouts, and each needs a distinct
    // id. Lazy-workdir callers pass an explicit id.
    this.id =
      options.id ??
      (typeof options.workdir === 'string'
        ? `sandbox-fs:${options.sandbox.id}:${options.workdir}`
        : `sandbox-fs:${options.sandbox.id}`);
  }

  /** The resolved workspace root; empty until a lazy workdir first resolves. */
  get basePath(): string {
    return this.resolvedBase ?? '';
  }

  /**
   * The sandbox directory shell commands default to: the same root file paths
   * resolve against, so a relative path means the same thing to a shell command
   * and to a file tool. Non-empty whenever the workspace root is known.
   */
  async getCommandCwd(): Promise<string | undefined> {
    return (await this.base()) || undefined;
  }

  /**
   * Whether tools like `grep` should treat a file as text: the built-in text
   * extensions plus any `textExtensions` passed to the constructor.
   */
  isTextFile(filename: string): boolean {
    return this.textClassifier.isTextFile(filename);
  }

  /** Await (and memoize) the workspace root, resolving a lazy workdir once. */
  private async base(): Promise<string> {
    if (this.resolvedBase) return this.resolvedBase;
    const source = this.workdirSource;
    if (typeof source === 'string') return (this.resolvedBase = source);
    this.resolvingBase ??= Promise.resolve()
      .then(source)
      .then(resolved => {
        if (!resolved) throw new Error('Sandbox workspace root resolution returned an empty path');
        return (this.resolvedBase = resolved);
      })
      .finally(() => {
        this.resolvingBase = undefined;
      });
    return this.resolvingBase;
  }

  // ── Path handling ──────────────────────────────────────────────────────

  /**
   * Resolve a workspace path to an absolute path inside the sandbox, enforcing
   * that it stays within the workdir. Awaits the workspace root first, which
   * for a lazy workdir may start the VM.
   */
  private async resolveAsync(inputPath: string): Promise<string> {
    return this.resolveAgainst(await this.base(), inputPath);
  }

  /**
   * Resolve a workspace path against a known base, enforcing that it stays
   * within the workdir.
   *
   * Accepts both workspace-relative paths (`src/foo.ts`, `/src/foo.ts`) and
   * absolute sandbox paths that already live under the workdir — the agent's
   * prompt advertises the workdir as its working directory, so tools are
   * routinely called with fully-qualified paths like `<workdir>/src/foo.ts`.
   */
  private resolveAgainst(basePath: string, inputPath: string): string {
    const base = posixPath.normalize(basePath);
    const normalizedInput = posixPath.normalize(inputPath);
    const rel =
      normalizedInput === base
        ? ''
        : normalizedInput.startsWith(`${base}/`)
          ? normalizedInput.slice(base.length + 1)
          : inputPath.startsWith('/')
            ? inputPath.slice(1)
            : inputPath;
    const resolved = posixPath.normalize(posixPath.join(base, rel));
    if (resolved !== base && !resolved.startsWith(`${base}/`)) {
      throw new Error(`Path escapes workspace root: ${inputPath}`);
    }
    return resolved;
  }

  /**
   * A miss on an absolute path outside the workdir (e.g. `/tmp/x/a.ts`) that
   * does exist at that real sandbox path: the agent meant the sandbox path,
   * but it was remapped under the workdir. Explain that instead of a bare
   * not-found. Undefined when the path is inside the workdir or doesn't exist.
   */
  private async outsideWorkdirNotFound(inputPath: string, abs: string): Promise<FileNotFoundError | undefined> {
    const base = posixPath.normalize(this.basePath);
    const normalized = posixPath.normalize(inputPath);
    if (!inputPath.startsWith('/') || normalized === base || normalized.startsWith(`${base}/`)) return undefined;
    const probe = await this.exec(`test -e ${shellQuote(normalized)}`).catch(() => undefined);
    if (probe?.exitCode !== 0) return undefined;
    const error = new FileNotFoundError(inputPath);
    error.message = `File not found: ${inputPath} (resolved to ${abs}). File tools only reach files under ${base}; absolute paths are workspace-relative. Put scratch worktrees under ${base}/.worktrees/.`;
    return error;
  }

  resolveAbsolutePath(inputPath: string): string | undefined {
    // Sync interface: a lazy workdir that has not resolved yet has no
    // absolute form to offer.
    if (!this.resolvedBase) return undefined;
    return this.resolveAgainst(this.resolvedBase, inputPath);
  }

  // ── Command helper ─────────────────────────────────────────────────────

  private async exec(script: string): Promise<SandboxCommandResult> {
    // File reads come back as base64 on stdout and listings/grep are parsed
    // line by line, so dropping the oldest output would corrupt results.
    return this.sandbox.executeCommand('sh', ['-c', script], {
      timeout: COMMAND_TIMEOUT_MS,
      maxRetainedBytes: Infinity,
    });
  }

  /**
   * Lexical guard catches `..` traversal, but a symlink inside the workdir can
   * still point outside it. After resolving a path that refers to an existing
   * entry, verify its realpath is still contained in the workdir.
   *
   * Canonicalization tries `realpath`, then `readlink -f` (GNU/busybox), then
   * `cd && pwd -P` for directories — covering GNU hosts, macOS/BSD, and
   * busybox. If the path exists but cannot be canonicalized we fail CLOSED:
   * returning without a check would let a symlink bypass containment.
   */
  private async assertContainedRealpath(abs: string, inputPath: string): Promise<boolean> {
    const result = await this.exec(
      [
        `p=${shellQuote(abs)}`,
        `if [ ! -e "$p" ] && [ ! -L "$p" ]; then exit ${EXIT_NOT_FOUND}; fi`,
        // The workdir itself may contain symlinked components (/tmp on macOS),
        // so canonicalize it as the comparison root.
        `root=$(cd ${shellQuote(this.basePath)} 2>/dev/null && pwd -P)`,
        `[ -n "$root" ] || exit 1`,
        `rp=$(realpath "$p" 2>/dev/null) || rp=$(readlink -f "$p" 2>/dev/null) || { [ -d "$p" ] && rp=$(cd "$p" 2>/dev/null && pwd -P); }`,
        `[ -n "$rp" ] || exit 1`,
        `printf '%s\\n%s' "$root" "$rp"`,
      ].join('\n'),
    );
    // Path doesn't exist yet: nothing to canonicalize (writes to a fresh leaf
    // are covered by assertContainedDest checking the parent directory).
    if (result.exitCode === EXIT_NOT_FOUND) return false;
    const [root, real] = result.stdout.split('\n').map(s => s.trim());
    if (result.exitCode !== 0 || !root || !real) {
      throw new Error(`Unable to verify path stays within workspace root: ${inputPath}`);
    }
    if (real !== root && !real.startsWith(`${root}/`)) {
      throw new Error(`Path escapes workspace root (symlink): ${inputPath}`);
    }
    return true;
  }

  /**
   * Guard for write destinations. The lexical guard catches `..`, but a symlink
   * inside the workdir can redirect a write outside it. For an existing target
   * we check its realpath; for a not-yet-existing target we check the realpath
   * of its nearest existing ancestor directory, since a symlinked parent is the
   * escape vector (e.g. `link -> /etc` then writing `link/passwd`).
   */
  private async assertContainedDest(abs: string, inputPath: string): Promise<boolean> {
    // First check the target itself (covers overwriting an existing symlink).
    const exists = await this.assertContainedRealpath(abs, inputPath);
    // Then check the parent directory's realpath; readlink -f resolves the
    // nearest existing ancestor when the leaf doesn't exist yet.
    const parent = posixPath.dirname(abs);
    if (parent && parent !== abs) {
      await this.assertContainedRealpath(parent, inputPath);
    }
    return exists;
  }

  /**
   * Before a native filesystem call, run the containment check the shell path
   * runs for that operation, when `verifySymlinks` is on. A pass is remembered
   * only for an entry that exists: a missing path may later appear as a
   * symlink that leads outside the workdir.
   */
  private async verifyNative(check: ContainmentCheck, abs: string, inputPath: string): Promise<void> {
    if (!this.verifySymlinks) return;
    const key = `${check}:${abs}`;
    if (this.verified.has(key)) return;
    const existed =
      check === 'dest'
        ? await this.assertContainedDest(abs, inputPath)
        : await this.assertContainedRealpath(check === 'parent' ? posixPath.dirname(abs) : abs, inputPath);
    if (existed) this.verified.add(key);
  }

  private async execOk(script: string, context: string): Promise<SandboxCommandResult> {
    const result = await this.exec(script);
    if (result.exitCode !== 0) {
      throw new Error(`${context} failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`);
    }
    return result;
  }

  // ── File operations ────────────────────────────────────────────────────

  async readFile(path: string, options?: ReadOptions): Promise<string | Buffer> {
    const abs = await this.resolveAsync(path);
    const native = this.sandbox.filesystem;
    if (native) {
      await this.verifyNative('target', abs, path);
      try {
        return await native.readFile(abs, options);
      } catch (error) {
        const isNotFound = error instanceof FileNotFoundError || (error as { code?: unknown })?.code === 'ENOENT';
        throw (isNotFound && (await this.outsideWorkdirNotFound(path, abs))) || error;
      }
    }
    await this.assertContainedRealpath(abs, path);
    // Guard clauses first: redirecting from a directory "succeeds" with empty
    // output on some shells, so classify before reading.
    const result = await this.exec(
      `if [ -d ${shellQuote(abs)} ]; then exit ${EXIT_IS_DIRECTORY}; elif [ ! -e ${shellQuote(abs)} ]; then exit ${EXIT_NOT_FOUND}; fi; base64 < ${shellQuote(abs)}`,
    );
    if (result.exitCode === EXIT_IS_DIRECTORY) throw new IsDirectoryError(path);
    if (result.exitCode === EXIT_NOT_FOUND) {
      throw (await this.outsideWorkdirNotFound(path, abs)) ?? new FileNotFoundError(path);
    }
    if (result.exitCode !== 0) {
      throw new Error(`readFile ${path} failed (exit ${result.exitCode}): ${result.stderr.trim()}`);
    }
    const buffer = Buffer.from(result.stdout.replace(/\s/g, ''), 'base64');
    if (options?.encoding) {
      return buffer.toString(options.encoding);
    }
    return buffer;
  }

  async writeFile(path: string, content: FileContent, options?: WriteOptions): Promise<void> {
    const abs = await this.resolveAsync(path);
    const native = this.sandbox.filesystem;
    if (native) {
      await this.verifyNative('dest', abs, path);
      return native.writeFile(abs, content, options);
    }
    await this.assertContainedDest(abs, path);
    const b64 = toBuffer(content).toString('base64');
    const dir = posixPath.dirname(abs);
    const mkdir = options?.recursive === false ? '' : `mkdir -p ${shellQuote(dir)} && `;
    if (options?.overwrite === false) {
      // `set -C` (noclobber) makes the redirect itself the exclusivity check —
      // no exists() pre-check that could race with a concurrent writer.
      const result = await this.exec(
        `${mkdir}{ (set -C; printf %s ${shellQuote(b64)} | base64 -d > ${shellQuote(abs)}) 2>/dev/null || { [ -e ${shellQuote(abs)} ] && exit ${EXIT_EXISTS} || exit 1; }; }`,
      );
      if (result.exitCode === EXIT_EXISTS) throw new FileExistsError(path);
      if (result.exitCode !== 0) {
        throw new Error(`writeFile ${path} failed (exit ${result.exitCode}): ${result.stderr.trim()}`);
      }
      return;
    }
    await this.execOk(`${mkdir}printf %s ${shellQuote(b64)} | base64 -d > ${shellQuote(abs)}`, `writeFile ${path}`);
  }

  async appendFile(path: string, content: FileContent): Promise<void> {
    const abs = await this.resolveAsync(path);
    const native = this.sandbox.filesystem;
    if (native) {
      await this.verifyNative('dest', abs, path);
      return native.appendFile(abs, content);
    }
    await this.assertContainedDest(abs, path);
    const b64 = toBuffer(content).toString('base64');
    await this.execOk(
      `mkdir -p ${shellQuote(posixPath.dirname(abs))} && printf %s ${shellQuote(b64)} | base64 -d >> ${shellQuote(abs)}`,
      `appendFile ${path}`,
    );
  }

  async deleteFile(path: string, options?: RemoveOptions): Promise<void> {
    const abs = await this.resolveAsync(path);
    const native = this.sandbox.filesystem;
    if (native) {
      await this.verifyNative('parent', abs, path);
      return native.deleteFile(abs, options);
    }
    // Contain the parent's realpath: deleting `link/file` where `link` points
    // outside the workdir must fail, while deleting a symlink entry itself
    // (which lives inside the workdir) stays allowed.
    await this.assertContainedRealpath(posixPath.dirname(abs), path);
    if (options?.force) {
      // `rm -f` already succeeds for a missing file, but still fails for
      // directories and permission errors — surface those.
      await this.execOk(`rm -f ${shellQuote(abs)}`, `deleteFile ${path}`);
      return;
    }
    const result = await this.exec(
      `if [ ! -e ${shellQuote(abs)} ]; then exit ${EXIT_NOT_FOUND}; fi; rm ${shellQuote(abs)}`,
    );
    if (result.exitCode === EXIT_NOT_FOUND) throw new FileNotFoundError(path);
    if (result.exitCode !== 0) {
      throw new Error(`deleteFile ${path} failed (exit ${result.exitCode}): ${result.stderr.trim()}`);
    }
  }

  async copyFile(src: string, dest: string, options?: CopyOptions): Promise<void> {
    const srcAbs = await this.resolveAsync(src);
    const destAbs = await this.resolveAsync(dest);
    const native = this.sandbox.filesystem;
    if (native) {
      await this.verifyNative('target', srcAbs, src);
      await this.verifyNative('dest', destAbs, dest);
      return native.copyFile(srcAbs, destAbs, options);
    }
    await this.assertContainedRealpath(srcAbs, src);
    await this.assertContainedDest(destAbs, dest);
    const recursive = options?.recursive ? '-r ' : '';
    if (options?.overwrite === false) {
      // Atomic no-clobber: directories claim the destination with an exclusive
      // mkdir; files copy to a temp name then hardlink into place (link(2)
      // fails if the destination exists). No racy exists() pre-check.
      const result = await this.exec(
        [
          `src=${shellQuote(srcAbs)}`,
          `dest=${shellQuote(destAbs)}`,
          `if [ ! -e "$src" ] && [ ! -L "$src" ]; then exit ${EXIT_NOT_FOUND}; fi`,
          `mkdir -p ${shellQuote(posixPath.dirname(destAbs))} || exit 1`,
          `if [ -d "$src" ]; then`,
          `  mkdir "$dest" 2>/dev/null || exit ${EXIT_EXISTS}`,
          `  cp -R "$src"/. "$dest"/`,
          `else`,
          `  tmp="$dest.__cptmp$$"`,
          `  cp "$src" "$tmp" || exit 1`,
          `  ln "$tmp" "$dest" 2>/dev/null || { rm -f "$tmp"; [ -e "$dest" ] && exit ${EXIT_EXISTS} || exit 1; }`,
          `  rm -f "$tmp"`,
          `fi`,
        ].join('\n'),
      );
      if (result.exitCode === EXIT_NOT_FOUND) throw new FileNotFoundError(src);
      if (result.exitCode === EXIT_EXISTS) throw new FileExistsError(dest);
      if (result.exitCode !== 0) {
        throw new Error(`copyFile ${src} -> ${dest} failed (exit ${result.exitCode}): ${result.stderr.trim()}`);
      }
      return;
    }
    const result = await this.exec(
      `if [ ! -e ${shellQuote(srcAbs)} ]; then exit ${EXIT_NOT_FOUND}; fi; mkdir -p ${shellQuote(posixPath.dirname(destAbs))} && cp ${recursive}${shellQuote(srcAbs)} ${shellQuote(destAbs)}`,
    );
    if (result.exitCode === EXIT_NOT_FOUND) throw new FileNotFoundError(src);
    if (result.exitCode !== 0) {
      throw new Error(`copyFile ${src} -> ${dest} failed (exit ${result.exitCode}): ${result.stderr.trim()}`);
    }
  }

  async moveFile(src: string, dest: string, options?: CopyOptions): Promise<void> {
    const srcAbs = await this.resolveAsync(src);
    const destAbs = await this.resolveAsync(dest);
    const native = this.sandbox.filesystem;
    if (native) {
      await this.verifyNative('target', srcAbs, src);
      await this.verifyNative('dest', destAbs, dest);
      return native.moveFile(srcAbs, destAbs, options);
    }
    await this.assertContainedRealpath(srcAbs, src);
    await this.assertContainedDest(destAbs, dest);
    if (options?.overwrite === false) {
      // `mv -n` exits 0 even when it skips, so detect a skipped move by the
      // source surviving. The no-clobber rename itself is atomic; no racy
      // exists() pre-check.
      const result = await this.exec(
        [
          `src=${shellQuote(srcAbs)}`,
          `dest=${shellQuote(destAbs)}`,
          `if [ ! -e "$src" ] && [ ! -L "$src" ]; then exit ${EXIT_NOT_FOUND}; fi`,
          `mkdir -p ${shellQuote(posixPath.dirname(destAbs))} || exit 1`,
          `mv -n "$src" "$dest" 2>/dev/null || exit 1`,
          `if [ -e "$src" ] || [ -L "$src" ]; then exit ${EXIT_EXISTS}; fi`,
        ].join('\n'),
      );
      if (result.exitCode === EXIT_NOT_FOUND) throw new FileNotFoundError(src);
      if (result.exitCode === EXIT_EXISTS) throw new FileExistsError(dest);
      if (result.exitCode !== 0) {
        throw new Error(`moveFile ${src} -> ${dest} failed (exit ${result.exitCode}): ${result.stderr.trim()}`);
      }
      return;
    }
    const result = await this.exec(
      `if [ ! -e ${shellQuote(srcAbs)} ]; then exit ${EXIT_NOT_FOUND}; fi; mkdir -p ${shellQuote(posixPath.dirname(destAbs))} && mv ${shellQuote(srcAbs)} ${shellQuote(destAbs)}`,
    );
    if (result.exitCode === EXIT_NOT_FOUND) throw new FileNotFoundError(src);
    if (result.exitCode !== 0) {
      throw new Error(`moveFile ${src} -> ${dest} failed (exit ${result.exitCode}): ${result.stderr.trim()}`);
    }
  }

  // ── Directory operations ───────────────────────────────────────────────

  async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
    const abs = await this.resolveAsync(path);
    const native = this.sandbox.filesystem;
    if (native) {
      await this.verifyNative('dest', abs, path);
      return native.mkdir(abs, options);
    }
    await this.assertContainedDest(abs, path);
    const flag = options?.recursive === false ? '' : '-p ';
    await this.execOk(`mkdir ${flag}${shellQuote(abs)}`, `mkdir ${path}`);
  }

  async rmdir(path: string, options?: RemoveOptions): Promise<void> {
    const abs = await this.resolveAsync(path);
    const native = this.sandbox.filesystem;
    if (native) {
      await this.verifyNative('parent', abs, path);
      return native.rmdir(abs, options);
    }
    // Same parent containment as deleteFile — `rm -r` through a symlinked
    // parent would otherwise delete outside the workspace.
    await this.assertContainedRealpath(posixPath.dirname(abs), path);
    if (options?.recursive) {
      const force = options?.force ? '-f ' : '';
      await this.execOk(`rm -r ${force}${shellQuote(abs)}`, `rmdir ${path}`);
      return;
    }
    const result = await this.exec(`rmdir ${shellQuote(abs)}`);
    if (result.exitCode !== 0 && !options?.force) {
      throw new Error(`Directory not empty or not found: ${path}`);
    }
  }

  async readdir(path: string, options?: ListOptions): Promise<FileEntry[]> {
    const abs = await this.resolveAsync(path);
    const native = this.sandbox.filesystem;
    if (native) {
      await this.verifyNative('target', abs, path);
      return native.readdir(abs, options);
    }
    await this.assertContainedRealpath(abs, path);
    if (options?.recursive) {
      // Recursive listing emitting "type\tpath". `find -printf` is GNU-only
      // (fails on macOS/BSD hosts backing a local sandbox), so classify each
      // entry with a portable shell loop instead.
      const result = await this.exec(
        `test -d ${shellQuote(abs)} && find ${shellQuote(abs)} -mindepth 1 ${options.maxDepth ? `-maxdepth ${Number(options.maxDepth)} ` : ''}2>/dev/null | while IFS= read -r f; do if [ -d "$f" ]; then printf 'd\\t%s\\n' "$f"; else printf 'f\\t%s\\n' "$f"; fi; done`,
      );
      if (result.exitCode !== 0) throw new Error(`Directory not found: ${path}`);
      return this.parseFindOutput(result.stdout, abs, options);
    }
    // Non-recursive: list with name + type via a portable loop. Use printf,
    // not echo — bash-as-/bin/sh (macOS local sandboxes) does not expand \t
    // in echo arguments.
    const result = await this.exec(
      `cd ${shellQuote(abs)} 2>/dev/null && for f in * .[!.]*; do [ -e "$f" ] || continue; if [ -d "$f" ]; then printf 'd\\t%s\\n' "$f"; else printf 'f\\t%s\\n' "$f"; fi; done`,
    );
    if (result.exitCode !== 0) throw new Error(`Directory not found: ${path}`);
    return this.parseListOutput(result.stdout, options);
  }

  private parseListOutput(stdout: string, options?: ListOptions): FileEntry[] {
    const entries: FileEntry[] = [];
    for (const line of stdout.split('\n')) {
      if (!line) continue;
      const tab = line.indexOf('\t');
      if (tab < 0) continue;
      const type = line.slice(0, tab) === 'd' ? 'directory' : 'file';
      const name = line.slice(tab + 1);
      if (!name || name === '.' || name === '..') continue;
      if (type === 'file' && !this.matchesExtension(name, options?.extension)) continue;
      entries.push({ name, type });
    }
    return entries;
  }

  private parseFindOutput(stdout: string, base: string, options?: ListOptions): FileEntry[] {
    const entries: FileEntry[] = [];
    for (const line of stdout.split('\n')) {
      if (!line) continue;
      const tab = line.indexOf('\t');
      if (tab < 0) continue;
      const type = line.slice(0, tab) === 'd' ? 'directory' : 'file';
      const fullPath = line.slice(tab + 1);
      const name = posixPath.relative(base, fullPath);
      if (!name) continue;
      if (type === 'file' && !this.matchesExtension(name, options?.extension)) continue;
      entries.push({ name, type });
    }
    return entries;
  }

  private matchesExtension(name: string, extension?: string | string[]): boolean {
    if (!extension) return true;
    const exts = Array.isArray(extension) ? extension : [extension];
    return exts.some(ext => name.endsWith(ext));
  }

  // ── Native walk / grep capabilities ────────────────────────────────────

  /**
   * Walk the tree in a single sandbox command instead of one readdir round
   * trip per directory. Uses `find` with a portable classification loop
   * (`find -printf` is GNU-only and fails on macOS/BSD hosts). `find` does
   * not follow symlinked directories by default, matching the host-side
   * walker's no-recursion-into-symlinks behavior.
   */
  async walk(path: string, options?: WalkOptions): Promise<WalkEntry[]> {
    const abs = await this.resolveAsync(path);
    await this.assertContainedRealpath(abs, path);
    const maxDepth =
      options?.maxDepth !== undefined && Number.isFinite(options.maxDepth)
        ? `-maxdepth ${Math.max(0, Math.floor(options.maxDepth))} `
        : '';
    // Prune hidden entries in-sandbox when not requested, so a huge hidden
    // tree (e.g. `.git`) doesn't inflate the response. `.gitignore` files
    // still come back when the caller applies them.
    const keepGitignore = options?.includeGitignoreFiles ? `! \\( -type f -name .gitignore \\) ` : '';
    const hiddenPrune = options?.includeHidden ? '' : `\\( -name '.*' ${keepGitignore}\\) -prune -o `;
    // Skip directories like node_modules entirely instead of listing them
    // only for the caller to filter them out.
    const skipNames = options?.skipDirectoryNames?.filter(Boolean) ?? [];
    const skipPrune = skipNames.length
      ? `\\( -type d \\( ${skipNames.map(name => `-name ${shellQuote(name)}`).join(' -o ')} \\) \\) -prune -o `
      : '';
    // Emit "flag\tpath[\ttarget]" — flag is d/f for regular entries, D/F for
    // symlinks (with the link target as a third field).
    const script =
      `root=${shellQuote(abs)}\n` +
      `[ -e "$root" ] || [ -L "$root" ] || exit ${EXIT_NOT_FOUND}\n` +
      `[ -d "$root" ] || exit ${EXIT_NOT_DIRECTORY}\n` +
      `find "$root" -mindepth 1 ${maxDepth}${hiddenPrune}${skipPrune}-print 2>/dev/null | while IFS= read -r f; do ` +
      `if [ -L "$f" ]; then if [ -d "$f" ]; then t=D; else t=F; fi; printf '%s\\t%s\\t%s\\n' "$t" "$f" "$(readlink "$f")"; ` +
      `elif [ -d "$f" ]; then printf 'd\\t%s\\n' "$f"; else printf 'f\\t%s\\n' "$f"; fi; done`;
    const result = await this.exec(script);
    if (result.exitCode === EXIT_NOT_FOUND) throw new DirectoryNotFoundError(path);
    if (result.exitCode === EXIT_NOT_DIRECTORY) throw new NotDirectoryError(path);
    if (result.exitCode !== 0) {
      throw new Error(`walk ${path} failed (exit ${result.exitCode}): ${result.stderr.trim()}`);
    }
    const entries: WalkEntry[] = [];
    for (const line of result.stdout.split('\n')) {
      if (!line) continue;
      const tab = line.indexOf('\t');
      if (tab < 0) continue;
      const flag = line.slice(0, tab);
      const isSymlink = flag === 'D' || flag === 'F';
      let fullPath = line.slice(tab + 1);
      let symlinkTarget: string | undefined;
      if (isSymlink) {
        const tab2 = fullPath.lastIndexOf('\t');
        if (tab2 >= 0) {
          symlinkTarget = fullPath.slice(tab2 + 1) || undefined;
          fullPath = fullPath.slice(0, tab2);
        }
      }
      const rel = posixPath.relative(abs, fullPath);
      if (!rel || rel.startsWith('..')) continue;
      entries.push({
        name: posixPath.basename(rel),
        type: flag === 'd' || flag === 'D' ? 'directory' : 'file',
        ...(isSymlink ? { isSymlink: true, ...(symlinkTarget ? { symlinkTarget } : {}) } : {}),
        path: rel,
      });
    }
    return entries;
  }

  /**
   * Content search executed inside the sandbox in one command, using the best
   * engine the sandbox has: ripgrep, then GNU grep (with git choosing files
   * inside repositories), then POSIX `grep -rnE`. Patterns the grep engines
   * can't express (PCRE-style classes, word boundaries, lookarounds,
   * non-greedy quantifiers) throw {@link UnsupportedGrepPatternError} so
   * callers use their host-side walk.
   *
   * ripgrep and GNU grep apply every `.gitignore` in the tree, relative to the
   * directory that holds it, and skip `node_modules` unless the search path
   * is inside one. Callers still apply their own hidden/glob filtering.
   */
  async grep(options: FilesystemGrepOptions): Promise<FilesystemGrepResult[]> {
    const abs = await this.resolveAsync(options.path);
    await this.assertContainedRealpath(abs, options.path);
    const tools = await this.searchTools();
    if (tools.rg) return this.grepWithRipgrep(abs, options);
    if (tools.gnuGrep) return this.grepWithGnuGrep(abs, options, tools);
    return this.grepWithPosixGrep(abs, options);
  }

  private toolsCheck: Promise<SearchTools> | undefined;

  private searchTools(): Promise<SearchTools> {
    const check = (this.toolsCheck ??= this.exec(SEARCH_TOOLS_PROBE).then(result => {
      if (result.exitCode !== 0) throw new Error(`search tool probe exited with ${result.exitCode}`);
      const found = new Set(result.stdout.split('\n').map(line => line.trim()));
      const git = found.has('git');
      return {
        rg: found.has('rg'),
        gnuGrep: found.has('gnu-grep'),
        git,
        pcre: found.has('grep-pcre') && (!git || found.has('git-pcre')),
      };
    }));
    // Only a successful probe is cached; a failed one (e.g. the sandbox wasn't
    // ready) is retried on the next search instead of pinning the slow path.
    return check.catch(() => {
      if (this.toolsCheck === check) this.toolsCheck = undefined;
      return { rg: false, gnuGrep: false, git: false, pcre: false };
    });
  }

  private async grepWithRipgrep(abs: string, options: FilesystemGrepOptions): Promise<FilesystemGrepResult[]> {
    const args = [
      // --no-require-git applies .gitignore files outside a git checkout too
      // (e.g. a multi-repo root). A path passed explicitly is searched even
      // when ignored, so targeting `dist/` or `node_modules/x` still works.
      'rg --json --hidden --no-require-git',
      // .git is filtered host-side too; exclude it here so its object files
      // don't inflate the response.
      `-g ${shellQuote('!.git/**')}`,
      isInsideNodeModules(abs) ? '' : `-g ${shellQuote('!**/node_modules/**')}`,
      options.caseSensitive ? '' : '-i',
      options.maxCountPerFile !== undefined ? `-m ${Math.max(1, Math.floor(options.maxCountPerFile))}` : '',
      options.contextLines ? `-C ${Math.max(0, Math.floor(options.contextLines))}` : '',
      `-e ${shellQuote(options.pattern)}`,
      shellQuote(abs),
    ]
      .filter(Boolean)
      .join(' ');
    const result = await this.exec(args);
    // rg exits 1 when there are no matches, 2 on any error. A bad pattern
    // produces no output at all, but a per-file error (e.g. an unreadable
    // file) also yields exit 2 while still emitting matches for every other
    // file. Keep those partial results; only treat "error with no matches"
    // as an unsupported pattern so the caller falls back to the host walk.
    if (result.exitCode === 1) return [];
    const results = this.parseRipgrepJson(result.stdout, abs, options);
    if (result.exitCode !== 0 && results.length === 0) {
      throw new UnsupportedGrepPatternError(options.pattern, describeGrepFailure(result));
    }
    return results;
  }

  private parseRipgrepJson(stdout: string, abs: string, options: FilesystemGrepOptions): FilesystemGrepResult[] {
    const files = new Map<string, GrepFileLines>();
    for (const line of stdout.split('\n')) {
      if (!line) continue;
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.type !== 'match' && event.type !== 'context') continue;
      const filePath: string | undefined = event.data?.path?.text;
      const lineNumber: number | undefined = event.data?.line_number;
      if (!filePath || !lineNumber) continue;
      const state = fileLines(files, filePath);
      const text: string = (event.data?.lines?.text ?? '').replace(/\r?\n$/, '');
      state.linesByNumber.set(lineNumber, text);
      if (event.type === 'match') {
        // rg submatch offsets are byte offsets into the line; convert to a
        // UTF-16 (JS string) index for the capability contract.
        const byteStart: number = event.data?.submatches?.[0]?.start ?? 0;
        const column = Buffer.from(text, 'utf8').subarray(0, byteStart).toString('utf8').length;
        state.matches.push({ line: lineNumber, column, text });
      }
    }
    return this.applyTotalCap(toGrepResults(files, abs, options.contextLines ?? 0), options.maxTotalMatches);
  }

  /**
   * Patterns whose meaning differs between POSIX ERE and JS RegExp. The grep
   * runs with ERE but match columns are recomputed with JS, so anything that
   * only one side understands (PCRE classes, lookarounds, lazy quantifiers,
   * POSIX bracket classes, GNU word anchors) must fall back to the host walk.
   */
  private static readonly ERE_UNSUPPORTED = /\\[dDwWsSbB<>]|\(\?|[*+?}]\?|\[:[a-z]+:\]/;

  /**
   * Escapes that `grep -P` (PCRE) and JS RegExp (without the `u` flag) both
   * accept but read differently, e.g. `\A` is "start of subject" in PCRE and
   * a literal `A` in JS, plus POSIX bracket classes. PCRE-only syntax that JS
   * rejects (inline flags, possessive quantifiers, atomic groups) already
   * fails the JS compile below.
   */
  private static readonly PCRE_UNSUPPORTED = /\\[AzZGKQEhHvVRXNCpPe]|\[:[a-z]+:\]/;

  /** Reject patterns grep can't run with the same meaning as JS; return the JS regex used for columns. */
  private static grepRegex(options: FilesystemGrepOptions, pcre = false): RegExp {
    if (
      pcre
        ? SandboxFilesystem.PCRE_UNSUPPORTED.test(options.pattern)
        : SandboxFilesystem.ERE_UNSUPPORTED.test(options.pattern)
    ) {
      throw new UnsupportedGrepPatternError(
        options.pattern,
        pcre ? 'grep -P reads this syntax differently from JavaScript' : 'POSIX ERE cannot express this syntax',
      );
    }
    try {
      return new RegExp(options.pattern, options.caseSensitive ? '' : 'i');
    } catch {
      throw new UnsupportedGrepPatternError(options.pattern, 'invalid regular expression');
    }
  }

  /**
   * GNU grep without ripgrep. Inside a git checkout, `git grep` picks the
   * files (tracked plus untracked, every `.gitignore` applied) and GNU grep
   * prints them with context. Outside a checkout (e.g. a multi-repo root),
   * each child repository is searched the same way and plain grep covers the
   * remaining files, skipping `node_modules`. `--null` ends each file name
   * with NUL, so match (`N:`) and context (`N-`) lines parse unambiguously.
   * When grep and git support it, patterns run as PCRE (`-P`), so `\d`,
   * `\w`, `\s`, `\b`, and lookarounds don't need the host walk.
   */
  private async grepWithGnuGrep(
    abs: string,
    options: FilesystemGrepOptions,
    tools: SearchTools,
  ): Promise<FilesystemGrepResult[]> {
    const hasGit = tools.git;
    const mode = tools.pcre ? '-P' : '-E';
    const jsRegex = SandboxFilesystem.grepRegex(options, tools.pcre);
    const contextLines = Math.max(0, Math.floor(options.contextLines ?? 0));
    const grepFlags = [
      `-HnI${mode.slice(1)} --null`,
      options.caseSensitive ? '' : '-i',
      options.maxCountPerFile !== undefined ? `-m ${Math.max(1, Math.floor(options.maxCountPerFile))}` : '',
      contextLines > 0 ? `-C ${contextLines}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    const skipNodeModules = !isInsideNodeModules(abs);
    const nodeModulesPathspec = skipNodeModules ? ` ${shellQuote(':(exclude,glob)**/node_modules/**')}` : '';
    const pruneNames = skipNodeModules ? '-name .git -o -name node_modules' : '-name .git';
    const script = [
      `pat=${shellQuote(options.pattern)}`,
      `root=${shellQuote(abs)}`,
      // xargs exit codes can't tell "no match" from "bad pattern"; check first.
      `grep ${mode} -e "$pat" </dev/null >/dev/null 2>&1`,
      'if [ $? -eq 2 ]; then echo "grep: invalid regular expression" >&2; exit 2; fi',
      'tmp=$(mktemp -d) || exit 1',
      `trap 'rm -rf "$tmp"' EXIT`,
      `search_files() { xargs -0 -r grep ${grepFlags} -e "$pat" -- 2>/dev/null; }`,
      // A line starting with NUL names the directory later paths are relative to.
      'search_repo() {',
      `  git -C "$1" grep -l -z -I --untracked ${options.caseSensitive ? '' : '-i '}${mode} -e "$pat" -- .${nodeModulesPathspec} >"$tmp/files" 2>/dev/null`,
      '  [ $? -gt 1 ] && return 1',
      `  printf '\\0%s\\n' "$1"`,
      '  (cd "$1" && search_files) <"$tmp/files"',
      '}',
      ...(hasGit
        ? [
            'if git -C "$root" rev-parse --is-inside-work-tree >/dev/null 2>&1 && ! git -C "$root" check-ignore -q . 2>/dev/null; then',
            '  search_repo "$root" && exit 0',
            'fi',
            `find "$root" -mindepth 1 -maxdepth 3 \\( ${skipNodeModules ? '-name node_modules -prune' : '-false'} \\) -o \\( -name .git -prune -print \\) >"$tmp/repos" 2>/dev/null`,
            ': >"$tmp/done"',
            'while IFS= read -r g; do',
            '  d=${g%/.git}',
            '  search_repo "$d" && printf \'%s\\n\' "$d" >>"$tmp/done"',
            'done <"$tmp/repos"',
            'set --',
            'while IFS= read -r d; do set -- "$@" -o -path "$d"; done <"$tmp/done"',
          ]
        : ['set --']),
      `printf '\\0%s\\n' "$root"`,
      `find "$root" -mindepth 1 \\( ${pruneNames} "$@" \\) -prune -o -type f -print0 2>/dev/null | search_files`,
      'exit 0',
    ].join('\n');
    const result = await this.exec(script);
    if (result.exitCode !== 0) {
      throw new UnsupportedGrepPatternError(options.pattern, describeGrepFailure(result));
    }
    const files = new Map<string, GrepFileLines>();
    let base = abs;
    for (const line of result.stdout.split('\n')) {
      if (!line || line === '--') continue;
      if (line.startsWith('\0')) {
        base = line.slice(1);
        continue;
      }
      const nul = line.indexOf('\0');
      if (nul <= 0) continue;
      const parsed = /^(\d+)([:-])(.*)$/s.exec(line.slice(nul + 1));
      if (!parsed) continue;
      const lineNumber = Number(parsed[1]);
      const text = parsed[3]!;
      const state = fileLines(files, posixPath.resolve(base, line.slice(0, nul)));
      state.linesByNumber.set(lineNumber, text);
      if (parsed[2] !== ':') continue;
      const column = jsRegex.exec(text)?.index;
      if (column === undefined) {
        throw new UnsupportedGrepPatternError(options.pattern, 'POSIX ERE and JS RegExp disagree on this pattern');
      }
      state.matches.push({ line: lineNumber, column, text });
    }
    return this.applyTotalCap(toGrepResults(files, abs, contextLines), options.maxTotalMatches);
  }

  private async grepWithPosixGrep(abs: string, options: FilesystemGrepOptions): Promise<FilesystemGrepResult[]> {
    const jsRegex = SandboxFilesystem.grepRegex(options);
    // Reconstructing per-match context from `grep -C` text output is not
    // reliable (separator lines are ambiguous); let the host walk handle it.
    if (options.contextLines) {
      throw new UnsupportedGrepPatternError(options.pattern, 'context lines are not supported by POSIX grep');
    }
    const args = [
      'grep -rnIE',
      // .git is filtered host-side too; skip it so object files are not scanned.
      '--exclude-dir=.git',
      options.caseSensitive ? '' : '-i',
      options.maxCountPerFile !== undefined ? `-m ${Math.max(1, Math.floor(options.maxCountPerFile))}` : '',
      '--',
      shellQuote(options.pattern),
      shellQuote(abs),
    ]
      .filter(Boolean)
      .join(' ');
    const result = await this.exec(args);
    if (result.exitCode === 1) return [];
    // Like rg, grep exits 2 on per-file errors (e.g. an unreadable file) while
    // still printing matches for the rest; keep those partial results.
    if (result.exitCode !== 0 && !(result.exitCode === 2 && result.stdout.trim())) {
      throw new UnsupportedGrepPatternError(options.pattern, describeGrepFailure(result));
    }
    // grep -n has no column output; recompute with the JS regex host-side so
    // columns are UTF-16 indices, consistent with the fallback implementation.
    const byFile = new Map<string, FilesystemGrepMatch[]>();
    for (const line of result.stdout.split('\n')) {
      if (!line) continue;
      const parsed = /^(.*?):(\d+):(.*)$/.exec(line);
      if (!parsed) continue;
      const rel = posixPath.relative(abs, parsed[1]!) || posixPath.basename(parsed[1]!);
      const text = parsed[3]!;
      const column = jsRegex.exec(text)?.index;
      // grep matched this line but the JS regex did not: the two dialects
      // disagree on this pattern, so the columns would be wrong. Fall back.
      if (column === undefined) {
        throw new UnsupportedGrepPatternError(options.pattern, 'POSIX ERE and JS RegExp disagree on this pattern');
      }
      let matches = byFile.get(rel);
      if (!matches) {
        matches = [];
        byFile.set(rel, matches);
      }
      matches.push({ line: Number(parsed[2]), column, text });
    }
    const results = [...byFile.entries()].map(([path, matches]) => ({ path, matches }));
    return this.applyTotalCap(results, options.maxTotalMatches);
  }

  private applyTotalCap(results: FilesystemGrepResult[], maxTotal?: number): FilesystemGrepResult[] {
    if (maxTotal === undefined) return results;
    const capped: FilesystemGrepResult[] = [];
    let total = 0;
    for (const file of results) {
      if (total >= maxTotal) break;
      const remaining = maxTotal - total;
      const matches = file.matches.slice(0, remaining);
      total += matches.length;
      capped.push({ path: file.path, matches });
    }
    return capped;
  }

  // ── Path / metadata ────────────────────────────────────────────────────

  async exists(path: string): Promise<boolean> {
    const abs = await this.resolveAsync(path);
    const native = this.sandbox.filesystem;
    if (native) return native.exists(abs);
    const result = await this.exec(`test -e ${shellQuote(abs)}`);
    return result.exitCode === 0;
  }

  async stat(path: string): Promise<FileStat> {
    const abs = await this.resolveAsync(path);
    const native = this.sandbox.filesystem;
    if (native) {
      await this.verifyNative('target', abs, path);
      let info: Awaited<ReturnType<typeof native.stat>>;
      try {
        info = await native.stat(abs);
      } catch (error) {
        const isNotFound = error instanceof FileNotFoundError || (error as { code?: unknown })?.code === 'ENOENT';
        throw (isNotFound && (await this.outsideWorkdirNotFound(path, abs))) || error;
      }
      return {
        ...info,
        name: posixPath.basename(abs),
        path: `/${posixPath.relative(this.basePath, abs)}`,
        mimeType: info.type === 'file' ? (info.mimeType ?? getMimeType(abs)) : info.mimeType,
      };
    }
    await this.assertContainedRealpath(abs, path);
    // GNU stat: %F=type, %s=size, %Y=mtime (epoch seconds), %W=birth (or -1).
    // BSD/macOS stat (local sandbox hosts) rejects `-c`; fall back to its
    // `-f` format with the same field order (%HT=type, %z=size, %m=mtime,
    // %B=birth). Delimit with `|` — neither stat interprets `\t` escapes in
    // its format string. `-L` reports the symlink target, like LocalFilesystem.
    const result = await this.exec(
      `stat -L -c '%F|%s|%Y|%W' ${shellQuote(abs)} 2>/dev/null || stat -L -f '%HT|%z|%m|%B' ${shellQuote(abs)}`,
    );
    if (result.exitCode !== 0) {
      throw (await this.outsideWorkdirNotFound(path, abs)) ?? new FileNotFoundError(path);
    }
    const [kind, sizeStr, mtimeStr, ctimeStr] = result.stdout.trim().split('|');
    const type = kind && kind.toLowerCase().includes('directory') ? 'directory' : 'file';
    const size = Number(sizeStr) || 0;
    const mtime = Number(mtimeStr) || 0;
    const ctime = Number(ctimeStr);
    return {
      name: posixPath.basename(abs),
      path: `/${posixPath.relative(this.basePath, abs)}`,
      type,
      size: type === 'directory' ? 0 : size,
      modifiedAt: new Date(mtime * 1000),
      createdAt: new Date((ctime > 0 ? ctime : mtime) * 1000),
      mimeType: type === 'file' ? getMimeType(abs) : undefined,
    };
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────

  async init(): Promise<void> {
    await this.execOk(`mkdir -p ${shellQuote(await this.base())}`, 'init workdir');
  }

  async destroy(): Promise<void> {
    // The sandbox lifecycle is owned by the caller; nothing to tear down here.
  }

  async isReady(): Promise<boolean> {
    const result = await this.exec(`test -d ${shellQuote(await this.base())}`);
    return result.exitCode === 0;
  }

  getInfo(): FilesystemInfo {
    return {
      id: this.id,
      name: this.name,
      provider: this.provider,
      status: this.status,
      metadata: { basePath: this.basePath, sandboxId: this.sandbox.id },
    };
  }

  getInstructions(): string {
    // A lazy root is unknown until the sandbox runs, and describing the workspace must not start it.
    // Leave it out even once known: changing the system prompt mid-run misses the provider's prompt cache.
    const root = typeof this.workdirSource === 'string' ? this.workdirSource : '';
    const location = root ? ` at ${root}` : '';
    const example = root ? `${root}/tmp/x` : 'tmp/x under the workspace root';
    const worktrees = root ? `${root}/.worktrees/` : '.worktrees/ in the workspace root';
    return `Files are stored in a remote sandbox${location}. Use absolute workspace paths like /src/index.ts. All reads, writes and commands run inside the same sandbox. Absolute paths are workspace-relative (/tmp/x resolves to ${example}), so file tools cannot reach files outside ${root || 'the workspace root'}. Create scratch git worktrees under ${worktrees}, then, in a pnpm monorepo, run \`pnpm install --prefer-offline --frozen-lockfile\` in the worktree and build the workspace packages you test against (with Turborepo: \`pnpm turbo build --filter="<package>^..."\`, which reuses the build cache).`;
  }
}
