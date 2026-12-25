// A Sahara sandbox's disk as a Mastra workspace filesystem, through the
// install's file API: files are read, written whole, listed and deleted
// without a command. Making a directory, copying and moving have no file call,
// and are each one shell command in the sandbox.
import { createHash, randomBytes } from 'node:crypto';
import { posix } from 'node:path';

import type {
  CopyOptions,
  FileContent,
  FileEntry,
  FileStat,
  FilesystemInfo,
  ListOptions,
  ProviderStatus,
  ReadOptions,
  RemoveOptions,
  WriteOptions,
} from '@mastra/core/workspace';
import {
  DirectoryNotEmptyError,
  DirectoryNotFoundError,
  FileExistsError,
  FileNotFoundError,
  IsDirectoryError,
  MastraFilesystem,
  NotDirectoryError,
  StaleFileError,
  getMimeType,
} from '@mastra/core/workspace';
import type { FileList } from '@sahara-sh/client';

import { answered, quote } from './shared';
import type { SaharaSandbox } from './index';

// How many levels a recursive listing goes down when the caller names none.
//
// Contract, shapes: Mastra's own `LocalFilesystem` goes down 100 levels, and
// a listing here gives what that one would.
const DEFAULT_MAX_DEPTH = 100;

// What a file command's exit code says. Design, shapes: the adapter's own
// codes, which its shell lines and this table share.
const EXIT = {
  notFound: 3,
  isDirectory: 4,
  exists: 5,
  notDirectory: 6,
  noParent: 7,
} as const;

type Outcome = keyof typeof EXIT;

/**
 * A Sahara sandbox's disk, through the install's file API. Paths are absolute
 * paths in the sandbox, and a relative one is taken from the working
 * directory. Nothing confines them to a directory: the guest serves its whole
 * disk except `/proc`, `/sys` and `/dev`.
 *
 * It starts the sandbox, or resumes it, on first use; `destroy()` leaves the
 * sandbox as it is, since the sandbox owns the disk.
 */
export class SaharaFilesystem extends MastraFilesystem {
  readonly id: string;
  readonly name = 'SaharaFilesystem';
  readonly provider = 'sahara';
  status: ProviderStatus = 'ready';

  readonly #sandbox: SaharaSandbox;

  constructor(sandbox: SaharaSandbox) {
    super({ name: 'SaharaFilesystem' });
    this.#sandbox = sandbox;
    this.id = `${sandbox.id}-files`;
  }

  getInstructions(): string {
    return "The sandbox's own disk. Paths are absolute paths in the sandbox; a relative path starts from the directory commands run in.";
  }

  async getCommandCwd(): Promise<string> {
    return this.#sandbox.workingDirectory ?? '/root';
  }

  getInfo(): FilesystemInfo {
    return {
      id: this.id,
      name: this.name,
      provider: this.provider,
      status: this.status,
      metadata: {
        sandbox: this.#sandbox.id,
        ...(this.#sandbox.sandboxId !== undefined && { sandboxId: this.#sandbox.sandboxId }),
      },
    };
  }

  async readFile(path: string, options?: ReadOptions): Promise<string | Buffer> {
    const abs = this.#sandbox.resolve(path);
    let bytes: Uint8Array;
    try {
      bytes = await this.#call(id => this.#sandbox.client.readFile(id, abs));
    } catch (error) {
      if (answered(error, 'not_found', 'not_found')) {
        throw new FileNotFoundError(path);
      }
      // A directory cannot be read as a file, and the guest refuses it as it
      // refuses a path it does not serve: which it is, is read.
      if (answered(error, 'invalid_request') && (await this.#stat(abs))?.kind === 'directory') {
        throw new IsDirectoryError(path);
      }
      throw error;
    }
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return options?.encoding === undefined ? buffer : buffer.toString(options.encoding);
  }

  async writeFile(path: string, content: FileContent, options?: WriteOptions): Promise<void> {
    const abs = this.#sandbox.resolve(path);
    const bytes = bytesOf(content);
    if (options?.recursive === false) {
      await this.#parentIsDirectory(abs, path);
    }
    if (options?.overwrite === false) {
      await this.#create(abs, bytes, path, options.recursive !== false);
      return;
    }
    if (options?.expectedMtime !== undefined) {
      const expected = options.expectedMtime;
      const now = await this.#stat(abs);
      if (now === undefined) {
        await this.#create(abs, bytes, path, options.recursive !== false);
        return;
      }
      if (now.modified_ms !== expected.getTime()) {
        throw new StaleFileError(path, expected, new Date(now.modified_ms));
      }
      // The guest replaces the file only if it still holds what was read
      // here, so a write that comes between the check and this one is not
      // overwritten.
      const before = await this.#call(id => this.#sandbox.client.readFile(id, abs));
      const recheck = await this.#stat(abs);
      if (recheck === undefined || recheck.modified_ms !== expected.getTime()) {
        throw new StaleFileError(path, expected, new Date(recheck?.modified_ms ?? Date.now()));
      }
      const sent = { count: 0 };
      try {
        await this.#call(id => {
          sent.count++;
          return this.#sandbox.client.writeFile(id, abs, bytes, { replaces: sha256(before) });
        });
      } catch (error) {
        if (!answered(error, 'conflict')) {
          throw error;
        }
        // A write sent again after its answer was lost is refused, having been put in place.
        if (
          sent.count > 1 &&
          sha256(await this.#call(id => this.#sandbox.client.readFile(id, abs))) === sha256(bytes)
        ) {
          return;
        }
        const changed = await this.#stat(abs);
        throw new StaleFileError(path, expected, new Date(changed?.modified_ms ?? Date.now()));
      }
      return;
    }
    await this.put(abs, bytes, { parents: options?.recursive !== false, path });
  }

  /**
   * Make a file that is not there. It is written beside the file, then
   * linked into place: a link fails when the file is there, so no other
   * write can come between the check and it.
   */
  async #create(abs: string, bytes: Uint8Array, path: string, parents: boolean): Promise<void> {
    const beside = posix.join(posix.dirname(abs), `.${posix.basename(abs)}.sahara-${randomBytes(6).toString('hex')}`);
    await this.put(beside, bytes, { parents });
    try {
      await this.#run(`ln -T -- ${quote(beside)} ${quote(abs)} 2>/dev/null || exit ${EXIT.exists}`, path, {
        exists: () => new FileExistsError(path),
      });
    } finally {
      await this.#call(id => this.#sandbox.client.deleteFile(id, beside)).catch(() => undefined);
    }
  }

  /**
   * Append to a file, or make it. The bytes are written whole beside the file,
   * then one command appends them: a command is started under an id of its
   * own, which the guest answers from its record when it is sent again, so an
   * append whose answer was lost is not made twice, and appends that race,
   * even of the same bytes, are each made.
   */
  async appendFile(path: string, content: FileContent): Promise<void> {
    const abs = this.#sandbox.resolve(path);
    const beside = posix.join(posix.dirname(abs), `.${posix.basename(abs)}.sahara-${randomBytes(6).toString('hex')}`);
    await this.put(beside, bytesOf(content), { path });
    try {
      await this.#run(
        `if [ -d ${quote(abs)} ]; then exit ${EXIT.isDirectory}; fi; cat -- ${quote(beside)} >> ${quote(abs)}`,
        path,
        { isDirectory: () => new IsDirectoryError(path) },
      );
    } finally {
      await this.#call(id => this.#sandbox.client.deleteFile(id, beside)).catch(() => undefined);
    }
  }

  async deleteFile(path: string, options?: RemoveOptions): Promise<void> {
    const abs = this.#sandbox.resolve(path);
    const found = await this.#stat(abs);
    if (found === undefined) {
      if (options?.force === true) {
        return;
      }
      throw new FileNotFoundError(path);
    }
    if (found.kind === 'directory') {
      throw new IsDirectoryError(path);
    }
    // A delete whose answer was lost says, sent again, that nothing was
    // there: the file was seen above, so it was this delete that removed it.
    await this.#call(id => this.#sandbox.client.deleteFile(id, abs));
  }

  async copyFile(src: string, dest: string, options?: CopyOptions): Promise<void> {
    const from = this.#sandbox.resolve(src);
    const to = this.#sandbox.resolve(dest);
    const noClobber = options?.overwrite === false;
    // Beside the target: a copy is made there, then linked into place, which
    // fails when something is at the target, so none is overwritten.
    const beside = posix.join(posix.dirname(to), `.${posix.basename(to)}.sahara-${randomBytes(6).toString('hex')}`);
    const lines = [
      `s=${quote(from)}; d=${quote(to)}; t=${quote(beside)}`,
      `if [ ! -e "$s" ]; then exit ${EXIT.notFound}; fi`,
      options?.recursive === true ? '' : `if [ -d "$s" ]; then exit ${EXIT.isDirectory}; fi`,
      `mkdir -p -- ${quote(posix.dirname(to))}`,
      noClobber
        ? [
            // A directory is made at the target first, which fails when
            // anything is there; a file is linked into place.
            `if [ -d "$s" ]; then mkdir -- "$d" 2>/dev/null || exit ${EXIT.exists}; cp -a -- "$s/." "$d"; exit $?; fi`,
            `cp -p -- "$s" "$t" || { rm -f -- "$t"; exit 1; }`,
            `ln -T -- "$t" "$d" 2>/dev/null; r=$?; rm -f -- "$t"; if [ $r -ne 0 ]; then exit ${EXIT.exists}; fi`,
          ].join('\n')
        : options?.recursive === true
          ? `if [ -d "$s" ] && [ -d "$d" ]; then cp -a -- "$s/." "$d"; else cp -a -T -- "$s" "$d"; fi`
          : `cp -p -T -- "$s" "$d"`,
    ];
    await this.#run(lines.filter(line => line !== '').join('\n'), `${src} -> ${dest}`, {
      notFound: () => new FileNotFoundError(src),
      isDirectory: () => new IsDirectoryError(src),
      exists: () => new FileExistsError(dest),
    });
  }

  async moveFile(src: string, dest: string, options?: CopyOptions): Promise<void> {
    const from = this.#sandbox.resolve(src);
    const to = this.#sandbox.resolve(dest);
    const lines = [
      `s=${quote(from)}; d=${quote(to)}`,
      `if [ ! -e "$s" ] && [ ! -L "$s" ]; then exit ${EXIT.notFound}; fi`,
      `mkdir -p -- ${quote(posix.dirname(to))}`,
      options?.overwrite === false
        ? // A file is linked to its new name, which fails when something is
          // there, and then unlinked from its old one. A file that cannot be
          // linked there (another filesystem, or one with no hard links) and a
          // directory are moved with mv -n, which leaves them where they were
          // when the target is taken.
          [
            `if [ ! -d "$s" ] || [ -L "$s" ]; then if ln -T -- "$s" "$d" 2>/dev/null; then rm -f -- "$s"; exit 0; fi; if [ -e "$d" ] || [ -L "$d" ]; then exit ${EXIT.exists}; fi; fi`,
            `mv -n -T -- "$s" "$d"`,
            `if [ -e "$s" ] || [ -L "$s" ]; then exit ${EXIT.exists}; fi`,
          ].join('\n')
        : `mv -f -T -- "$s" "$d"`,
    ];
    await this.#run(lines.filter(line => line !== '').join('\n'), `${src} -> ${dest}`, {
      notFound: () => new FileNotFoundError(src),
      exists: () => new FileExistsError(dest),
    });
  }

  async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
    const abs = this.#sandbox.resolve(path);
    const recursive = options?.recursive ?? true;
    const lines = [
      `p=${quote(abs)}`,
      `if [ -d "$p" ]; then exit 0; fi`,
      `if [ -e "$p" ] || [ -L "$p" ]; then exit ${EXIT.exists}; fi`,
      recursive
        ? `mkdir -p -- "$p" 2>/dev/null || exit ${EXIT.notDirectory}`
        : `q=$(dirname -- "$p"); if [ ! -e "$q" ]; then exit ${EXIT.noParent}; fi; if [ ! -d "$q" ]; then exit ${EXIT.notDirectory}; fi; mkdir -- "$p"`,
    ];
    await this.#run(lines.join('\n'), path, {
      exists: () => new FileExistsError(path),
      noParent: () => new DirectoryNotFoundError(posix.dirname(path)),
      notDirectory: () => new NotDirectoryError(posix.dirname(path)),
    });
  }

  async rmdir(path: string, options?: RemoveOptions): Promise<void> {
    const abs = this.#sandbox.resolve(path);
    const found = await this.#stat(abs);
    if (found === undefined) {
      if (options?.force === true) {
        return;
      }
      throw new DirectoryNotFoundError(path);
    }
    if (found.kind !== 'directory') {
      throw new NotDirectoryError(path);
    }
    try {
      await this.#call(id =>
        this.#sandbox.client.deleteFile(id, abs, options?.recursive === true ? { recursive: true } : {}),
      );
    } catch (error) {
      if (answered(error, 'conflict')) {
        throw new DirectoryNotEmptyError(path);
      }
      throw error;
    }
  }

  async readdir(path: string, options?: ListOptions): Promise<FileEntry[]> {
    const abs = this.#sandbox.resolve(path);
    const depth = options?.recursive === true ? (options.maxDepth ?? DEFAULT_MAX_DEPTH) + 1 : 1;
    const entries: FileEntry[] = [];
    let cursor: string | undefined;
    do {
      let page: FileList;
      try {
        const at = cursor;
        page = await this.#call(id =>
          this.#sandbox.client.listFiles(id, abs, { depth, ...(at !== undefined && { cursor: at }) }),
        );
      } catch (error) {
        if (answered(error, 'not_found', 'not_found')) {
          throw new DirectoryNotFoundError(path);
        }
        throw error;
      }
      if (page.kind !== 'directory') {
        throw new NotDirectoryError(path);
      }
      for (const entry of page.entries) {
        const type = entry.kind === 'directory' ? 'directory' : 'file';
        if (type === 'file' && !hasExtension(entry.name, options?.extension)) {
          continue;
        }
        entries.push({
          name: entry.name,
          type,
          ...(entry.kind === 'file' && { size: entry.size }),
          ...(entry.kind === 'symlink' && {
            isSymlink: true,
            ...(typeof entry.target === 'string' && { symlinkTarget: entry.target }),
          }),
        });
      }
      cursor = page.cursor ?? undefined;
    } while (cursor !== undefined);
    return entries;
  }

  async exists(path: string): Promise<boolean> {
    return (await this.#stat(this.#sandbox.resolve(path))) !== undefined;
  }

  async stat(path: string): Promise<FileStat> {
    const abs = this.#sandbox.resolve(path);
    const found = await this.#stat(abs);
    if (found === undefined) {
      throw new FileNotFoundError(path);
    }
    // The guest keeps no time a file was made: the time it was last changed
    // stands for it.
    const modifiedAt = new Date(found.modified_ms);
    const directory = found.kind === 'directory';
    return {
      name: posix.basename(abs),
      path: abs,
      type: directory ? 'directory' : 'file',
      size: directory ? 0 : found.size,
      createdAt: modifiedAt,
      modifiedAt,
      ...(!directory && { mimeType: getMimeType(abs) }),
    };
  }

  /**
   * @internal Write a file whole, making its directory when the guest says it
   * is not there and `parents` is not false.
   */
  async put(
    abs: string,
    bytes: Uint8Array,
    options: { mode?: number; parents?: boolean; path?: string } = {},
  ): Promise<void> {
    const write = (): Promise<unknown> =>
      this.#call(id =>
        this.#sandbox.client.writeFile(id, abs, bytes, options.mode === undefined ? {} : { mode: options.mode }),
      );
    try {
      await write();
    } catch (error) {
      const path = options.path ?? abs;
      if (answered(error, 'not_found', 'not_found') && options.parents !== false) {
        await this.#run(`mkdir -p -- ${quote(posix.dirname(abs))} 2>/dev/null || exit ${EXIT.notDirectory}`, path, {
          notDirectory: () => new NotDirectoryError(posix.dirname(path)),
        });
        await write();
        return;
      }
      if (answered(error, 'invalid_request') && (await this.#stat(abs))?.kind === 'directory') {
        throw new IsDirectoryError(path);
      }
      throw error;
    }
  }

  /** What is at a path, resolved through links, or undefined when nothing is. */
  async #stat(abs: string): Promise<FileList | undefined> {
    try {
      return await this.#call(id => this.#sandbox.client.listFiles(id, abs, { depth: 0 }));
    } catch (error) {
      if (answered(error, 'not_found', 'not_found')) {
        return undefined;
      }
      throw error;
    }
  }

  async #parentIsDirectory(abs: string, path: string): Promise<void> {
    const parent = await this.#stat(posix.dirname(abs));
    if (parent === undefined) {
      throw new DirectoryNotFoundError(posix.dirname(path));
    }
    if (parent.kind !== 'directory') {
      throw new NotDirectoryError(posix.dirname(path));
    }
  }

  /** A file call to the sandbox, which starts it, or resumes it, first. */
  async #call<T>(call: (sandboxId: string) => Promise<T>): Promise<T> {
    await this.#sandbox.ensureRunning();
    return this.#sandbox.retryOnDead(() => this.#sandbox.reach(call));
  }

  /** Run a file command, and turn the adapter's exit codes into Mastra's errors. */
  async #run(script: string, subject: string, errors: Partial<Record<Outcome, () => Error>>): Promise<void> {
    await this.#sandbox.ensureRunning();
    // Its paths are whole, so it runs from the root, which is always there,
    // and not from the working directory, which may not be.
    const result = await this.#sandbox.executeCommand!(script, [], { cwd: '/' });
    if (result.exitCode === 0) {
      return;
    }
    for (const [outcome, code] of Object.entries(EXIT) as Array<[Outcome, number]>) {
      const error = errors[outcome];
      if (code === result.exitCode && error !== undefined) {
        throw error();
      }
    }
    throw new Error(`[SaharaFilesystem] ${subject}: exit ${result.exitCode}: ${result.stderr.trim()}`);
  }
}

function bytesOf(content: FileContent): Uint8Array {
  return typeof content === 'string' ? new TextEncoder().encode(content) : content;
}

function concat(first: Uint8Array, second: Uint8Array): Uint8Array {
  const whole = new Uint8Array(first.length + second.length);
  whole.set(first, 0);
  whole.set(second, first.length);
  return whole;
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function hasExtension(name: string, extension: ListOptions['extension']): boolean {
  if (extension === undefined) {
    return true;
  }
  const ext = posix.extname(name);
  return (Array.isArray(extension) ? extension : [extension]).some(wanted => wanted === ext || wanted === ext.slice(1));
}
