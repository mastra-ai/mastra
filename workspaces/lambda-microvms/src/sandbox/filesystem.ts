/**
 * LambdaMicrovmFilesystem: the MicroVM's own files, through sandboxd's file API (one request per operation, bytes as a
 * raw body, never a shell command). Paths are absolute inside the VM; with `basePath`, relative paths resolve under it.
 */
import path from 'node:path/posix';
import {
  DirectoryNotEmptyError,
  DirectoryNotFoundError,
  FileExistsError,
  FileNotFoundError,
  getMimeType,
  IsDirectoryError,
  MastraFilesystem,
  NotDirectoryError,
  PermissionError,
  StaleFileError,
  UnsupportedGrepPatternError,
} from '@mastra/core/workspace';
import type {
  CopyOptions,
  FileContent,
  FileEntry,
  FileStat,
  FilesystemGrepOptions,
  FilesystemGrepResult,
  ListOptions,
  ProviderStatus,
  ReadOptions,
  RemoveOptions,
  WalkEntry,
  WalkOptions,
  WriteOptions,
} from '@mastra/core/workspace';
import { DEFAULT_REQUEST_MS, SandboxdError } from './endpoint';
import type { Endpoint } from './endpoint';
import type { LambdaMicrovmSandbox } from './index';

export interface LambdaMicrovmFilesystemOptions {
  sandbox: LambdaMicrovmSandbox;
  /** Relative paths resolve under this; absolute paths are used as they are. */
  basePath?: string;
  id?: string;
}

/**
 * A write's default time limit: 60 s plus 4 s per MiB, twice the time at the 0.5 MB/s that the endpoint of the smallest
 * MicroVM sustains (Lambda MicroVMs developer guide, "Networking": 2 MB/s per vCPU).
 */
const WRITE_MS_PER_MIB = 4_000;
/** A read's default: no total limit, but no more than this without a byte. */
const READ_IDLE_MS = 60_000;

/**
 * File extensions core's grep tool may search (`isTextFile` in @mastra/core's fs-utils, not exported). grep sends
 * sandboxd the ones this filesystem's own `isTextFile` accepts, so the VM skips the files the tool would drop. The
 * test "keeps the extensions core's grep searches" fails when core's set grows past this list.
 */
export const GREP_TEXT_EXTENSIONS = [
  '.md',
  '.txt',
  '.json',
  '.yaml',
  '.yml',
  '.js',
  '.mjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.java',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.sh',
  '.bash',
  '.zsh',
  '.html',
  '.htm',
  '.css',
  '.xml',
  '.toml',
  '.ini',
  '.env',
  '.csv',
  '.sql',
  '.graphql',
  '.gql',
  '.vue',
  '.svg',
  '.mdx',
  '.scss',
  '.sass',
  '.less',
  '.svelte',
  '.php',
  '.swift',
  '.kt',
  '.kts',
  '.dart',
  '.lua',
  '.r',
  '.tf',
  '.tfvars',
  '.sas',
  '.log',
  '.jsonl',
  '.erb',
  '.hbs',
  '.handlebars',
  '.haml',
  '.slim',
  '.ejs',
  '.mustache',
  '.jinja',
  '.j2',
  '.twig',
  '.cshtml',
  '.gemspec',
  '.lock',
  '.proto',
  '.gradle',
  '.properties',
];

/** core's NODE_MODULES test (gitignore.ts): node_modules is skipped unless the search itself points inside one. */
const NODE_MODULES = /(^|\/)node_modules(\/|$)/;
/** sandboxd fs ops that change something: not sent to a new VM once they may have run on the ended one. */
const MUTATING_OPS = new Set(['delete', 'copy', 'move', 'mkdir', 'rmdir']);

export class LambdaMicrovmFilesystem extends MastraFilesystem {
  readonly id: string;
  readonly name = 'LambdaMicrovmFilesystem';
  readonly provider = 'lambda-microvms';
  readonly basePath?: string;
  status: ProviderStatus = 'ready';
  readonly #sandbox: LambdaMicrovmSandbox;

  constructor(options: LambdaMicrovmFilesystemOptions) {
    super({ name: 'LambdaMicrovmFilesystem' });
    this.#sandbox = options.sandbox;
    this.basePath = options.basePath;
    this.id = options.id ?? `${options.sandbox.id}-filesystem`;
  }

  private abs(p: string): string {
    return path.normalize(path.isAbsolute(p) ? p : path.join(this.basePath ?? '/', p));
  }

  async getCommandCwd(): Promise<string | undefined> {
    return this.basePath;
  }

  /** One sandboxd call (retried once on a new VM when the VM had ended), with its errors as Mastra's filesystem errors. */
  private async call<T>(p: string, fn: (e: Endpoint) => Promise<T>, dirOp = false, onceOnly = false): Promise<T> {
    try {
      return await this.#sandbox.retryOnDead(fn, { onceOnly });
    } catch (e) {
      if (!(e instanceof SandboxdError)) throw e;
      switch (e.code) {
        case 'ENOENT':
          throw dirOp ? new DirectoryNotFoundError(p) : new FileNotFoundError(p);
        case 'EEXIST':
          throw new FileExistsError(p);
        case 'EISDIR':
          throw new IsDirectoryError(p);
        case 'ENOTDIR':
          throw new NotDirectoryError(p);
        case 'ENOTEMPTY':
          throw new DirectoryNotEmptyError(p);
        case 'EACCES':
        case 'EPERM':
        case 'EROFS':
          throw new PermissionError(p, e.message);
        default:
          throw e;
      }
    }
  }

  private op<T>(op: string, p: string, body: Record<string, unknown>, dirOp = false): Promise<T> {
    // A change is not sent to a new VM once it may have run on the ended one: a move or delete done there would fail
    // the second time on shared storage (a volume, a mount), or undo a newer change. Reads are retried.
    return this.call(p, e => e.json<T>('/v1/fs/op', { json: { op, ...body } }), dirOp, MUTATING_OPS.has(op));
  }

  async readFile(p: string, options?: ReadOptions): Promise<string | Buffer> {
    const at = this.abs(p);
    const bytes = Buffer.from(
      await this.call(at, async e => {
        const limit = this.#sandbox.fileTransferTimeoutMs;
        const res = await e.fetch('/v1/fs/file', {
          query: { path: at },
          ...(limit !== undefined ? { timeoutMs: limit } : { bodyIdleTimeoutMs: READ_IDLE_MS }),
        });
        return res.arrayBuffer();
      }),
    );
    if (options?.encoding) return bytes.toString(options.encoding);
    return this.isTextFile(at) ? bytes.toString('utf8') : bytes;
  }

  async writeFile(p: string, content: FileContent, options?: WriteOptions): Promise<void> {
    // (A whole write is repeatable on a new VM; a create is not: the second attempt would find the first's file.)
    const at = this.abs(p);
    if (options?.expectedMtime) {
      // Only a missing file skips the check (nothing to be stale against): any other failure stops the write.
      const now = await this.stat(at).catch((e: unknown) => {
        if (e instanceof FileNotFoundError) return undefined;
        throw e;
      });
      if (now && now.modifiedAt.getTime() !== options.expectedMtime.getTime()) {
        throw new StaleFileError(at, options.expectedMtime, now.modifiedAt);
      }
    }
    const mode = options?.overwrite === false ? 'create' : 'write';
    await this.call(
      at,
      e =>
        e.json('/v1/fs/file', {
          method: 'PUT',
          query: { path: at, mode, mkdir: options?.recursive === false ? undefined : 1 },
          raw: content,
          timeoutMs: this.writeTimeout(content),
        }),
      false,
      // Not sent to a new VM either when the caller guards against newer versions: the check ran once, before the
      // first attempt, and a second write could overwrite a version another writer made since.
      mode === 'create' || options?.expectedMtime !== undefined,
    );
  }

  async appendFile(p: string, content: FileContent): Promise<void> {
    const at = this.abs(p);
    // An append is not repeatable: one that may have reached an ended VM's sandboxd is not sent to the next VM (a volume
    // or a mount outlives the VM, and would get the bytes twice); its error goes to the caller instead.
    await this.call(
      at,
      e =>
        e.json('/v1/fs/file', {
          method: 'PUT',
          query: { path: at, mode: 'append', mkdir: 1 },
          raw: content,
          timeoutMs: this.writeTimeout(content),
        }),
      false,
      true,
    );
  }

  private writeTimeout(content: FileContent): number {
    const given = this.#sandbox.fileTransferTimeoutMs;
    if (given !== undefined) return given;
    const bytes = typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength;
    return DEFAULT_REQUEST_MS + Math.ceil((bytes / (1 << 20)) * WRITE_MS_PER_MIB);
  }

  async deleteFile(p: string, options?: RemoveOptions): Promise<void> {
    const at = this.abs(p);
    await this.op('delete', at, { path: at, force: options?.force === true });
  }

  async copyFile(src: string, dest: string, options?: CopyOptions): Promise<void> {
    await this.op('copy', this.abs(src), {
      src: this.abs(src),
      dest: this.abs(dest),
      overwrite: options?.overwrite !== false,
      recursive: options?.recursive === true,
    });
  }

  async moveFile(src: string, dest: string, options?: CopyOptions): Promise<void> {
    await this.op('move', this.abs(src), {
      src: this.abs(src),
      dest: this.abs(dest),
      overwrite: options?.overwrite !== false,
    });
  }

  async mkdir(p: string, options?: { recursive?: boolean }): Promise<void> {
    const at = this.abs(p);
    await this.op('mkdir', at, { path: at, recursive: options?.recursive !== false }, true);
  }

  async rmdir(p: string, options?: RemoveOptions): Promise<void> {
    const at = this.abs(p);
    await this.op(
      'rmdir',
      at,
      { path: at, recursive: options?.recursive === true, force: options?.force === true },
      true,
    );
  }

  async readdir(p: string, options?: ListOptions): Promise<FileEntry[]> {
    const at = this.abs(p);
    const { entries } = await this.op<{ entries: FileEntry[] }>(
      'readdir',
      at,
      { path: at, recursive: options?.recursive === true, maxDepth: options?.maxDepth },
      true,
    );
    if (options?.extension === undefined) return entries;
    const ext = (Array.isArray(options.extension) ? options.extension : [options.extension]).map(x =>
      x.startsWith('.') ? x : `.${x}`,
    );
    return entries.filter(x => x.type === 'directory' || ext.some(s => x.name.endsWith(s)));
  }

  async walk(p: string, options?: WalkOptions): Promise<WalkEntry[]> {
    const at = this.abs(p);
    const { entries } = await this.op<{ entries: WalkEntry[] }>(
      'walk',
      at,
      {
        path: at,
        maxDepth: options?.maxDepth,
        includeHidden: options?.includeHidden === true,
        includeGitignoreFiles: options?.includeGitignoreFiles === true,
        skipDirectoryNames: options?.skipDirectoryNames,
      },
      true,
    );
    return entries;
  }

  /**
   * sandboxd's own search: paths relative to `options.path`, 0-based UTF-16 columns, as FilesystemGrepResult wants.
   * It runs in a worker thread in the VM with a time limit, so a pattern that backtracks without end fails this call
   * (and core's grep tool falls back) without stalling the sandbox's other calls.
   *
   * Core's grep tool drops gitignored, `.git`, `node_modules` and non-text results on the host after this returns, but
   * passes its match limit here. So sandboxd skips the same files as it walks (see `grepFiles` in sandboxd), and the
   * limit is spent on results the tool keeps: a gitignored tree full of matches can't push out the one that counts.
   */
  async grep(options: FilesystemGrepOptions): Promise<FilesystemGrepResult[]> {
    const at = this.abs(options.path);
    const key = options.path.replace(/^\.\//, '').replace(/^\/+/, '');
    const filters = {
      textExtensions: GREP_TEXT_EXTENSIONS.filter(ext => this.isTextFile(`f${ext}`)),
      skipNodeModules: !NODE_MODULES.test(key),
      ignoreRoot: this.abs('.'),
    };
    try {
      const { results } = await this.call(at, e =>
        e.json<{ results: FilesystemGrepResult[] }>('/v1/fs/grep', { json: { ...options, ...filters, path: at } }),
      );
      return results;
    } catch (e) {
      if (e instanceof SandboxdError && e.code === 'EPATTERN') {
        throw new UnsupportedGrepPatternError(options.pattern, e.message);
      }
      throw e;
    }
  }

  async exists(p: string): Promise<boolean> {
    const at = this.abs(p);
    return (await this.op<{ exists: boolean }>('exists', at, { path: at })).exists;
  }

  async stat(p: string): Promise<FileStat> {
    const at = this.abs(p);
    const s = await this.op<{
      name: string;
      path: string;
      type: 'file' | 'directory';
      size: number;
      createdAt: string;
      modifiedAt: string;
    }>('stat', at, { path: at });
    // The media type from the name, as Mastra's local filesystem gives it: read_file sends images and PDFs to the model
    // as media only when it knows the type, and otherwise reads them as text.
    return {
      ...s,
      createdAt: new Date(s.createdAt),
      modifiedAt: new Date(s.modifiedAt),
      ...(s.type === 'file' ? { mimeType: getMimeType(s.path) } : {}),
    };
  }

  getInstructions(): string {
    return this.basePath
      ? `Files in the sandbox VM, rooted at ${this.basePath}.`
      : 'Files in the sandbox VM (absolute paths).';
  }
}
